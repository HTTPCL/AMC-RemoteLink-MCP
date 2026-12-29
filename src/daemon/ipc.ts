import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  ApprovalQueue,
  ApprovalRequest,
  DecisionResult,
  ExecutionPatch,
} from './queue.js';
import type { TicketManager } from './auth.js';
import type { BrowserAction, BrowserCallResult } from '../browser/contract.js';
import type { BrowserController } from '../browser/controller.js';
import { runGatedBrowserCall } from './browser_gate.js';
import type { BridgeAction, BridgeCallResult } from './bridge_gate.js';
import { runBridgeCall } from './bridge_gate.js';
import type { BridgeManager } from '../bridge/manager.js';
import { nullLogger, type Logger } from '../log/logger.js';

export interface IpcClient {
  submit(req: ApprovalRequest): Promise<DecisionResult>;
  reportExecution(id: string, patch: ExecutionPatch): Promise<void>;
  extend(id: string): Promise<{ ok: boolean; waitedMs: number }>;
  newTicket(): Promise<string>;
  browserCall(req: ApprovalRequest, action: BrowserAction): Promise<BrowserCallResult>;
  bridgeCall(req: ApprovalRequest, action: BridgeAction): Promise<BridgeCallResult>;
  isOpen(): boolean;
  close(): void;
}

interface HandshakeMessage {
  token?: unknown;
}

type RequestType =
  | 'submit'
  | 'reportExecution'
  | 'extend'
  | 'newTicket'
  | 'browserCall'
  | 'bridgeCall';

const MAX_LINE_BYTES = 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 10_000;

interface RequestMessage {
  type?: unknown;
  reqId?: unknown;
  id?: unknown;
  req?: unknown;
  patch?: unknown;
  action?: unknown;
}

type ResponseMessage =
  | { reqId: unknown; ok: true; result: unknown }
  | { reqId: unknown; ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeLine(socket: net.Socket, payload: unknown): void {
  if (socket.destroyed || !socket.writable) {
    return;
  }
  socket.write(`${JSON.stringify(payload)}\n`);
}

function warn(message: string): void {
  process.stderr.write(`amc-remotelink: ${message}\n`);
}

function rotateTicket(ticketManager: TicketManager, dir: string): string {
  const ticket = ticketManager.rotate();
  const file = path.join(dir, 'first-run.ticket');
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, ticket, 'utf8');
  fs.renameSync(tmp, file);
  return ticket;
}

async function dispatch(
  message: RequestMessage,
  queue: ApprovalQueue,
  ticketManager: TicketManager,
  dir: string,
  browser: BrowserController | undefined,
  bridge: BridgeManager | undefined,
): Promise<unknown> {
  switch (message.type as RequestType) {
    case 'submit': {
      if (!isPlainObject(message.req)) {
        throw new Error('缺少 req 字段');
      }
      return await queue.create(message.req as unknown as ApprovalRequest);
    }
    case 'browserCall': {
      if (!isPlainObject(message.req)) {
        throw new Error('缺少 req 字段');
      }
      if (!isPlainObject(message.action)) {
        throw new Error('缺少 action 字段');
      }
      if (!browser) {
        throw new Error('浏览器控制未启用（browser.enabled 为 false 或 daemon 版本过旧）');
      }
      return await runGatedBrowserCall({
        queue,
        controller: browser,
        req: message.req as unknown as ApprovalRequest,
        action: message.action as unknown as BrowserAction,
      });
    }
    case 'bridgeCall': {
      if (!isPlainObject(message.req)) {
        throw new Error('缺少 req 字段');
      }
      if (!isPlainObject(message.action)) {
        throw new Error('缺少 action 字段');
      }
      if (!bridge) {
        throw new Error('文件桥未启用（daemon 版本过旧，请重新构建并重启 daemon）');
      }
      return await runBridgeCall({
        queue,
        manager: bridge,
        req: message.req as unknown as ApprovalRequest,
        action: message.action as unknown as BridgeAction,
      });
    }
    case 'reportExecution': {
      if (typeof message.id !== 'string') {
        throw new Error('缺少 id 字段');
      }
      if (!isPlainObject(message.patch)) {
        throw new Error('缺少 patch 字段');
      }
      await queue.reportExecution(message.id, message.patch as unknown as ExecutionPatch);
      return null;
    }
    case 'extend': {
      if (typeof message.id !== 'string') {
        throw new Error('缺少 id 字段');
      }
      return await queue.extendWait(message.id);
    }
    case 'newTicket': {
      return rotateTicket(ticketManager, dir);
    }
    default:
      throw new Error(`未知的消息类型：${String(message.type)}`);
  }
}

export function startIpcServer(opts: {
  dir: string;
  port: number;
  token: string;
  queue: ApprovalQueue;
  ticketManager: TicketManager;
  onClientChange: (n: number) => void;
  browser?: BrowserController;
  bridge?: BridgeManager;
  log?: Logger;
}): Promise<{ port: number; close: () => Promise<void> }> {
  if (typeof opts.token !== 'string' || opts.token.length === 0) {
    throw new Error('IPC token 不能为空');
  }
  const log = opts.log ?? nullLogger;
  const sockets = new Set<net.Socket>();
  let clientCount = 0;

  const notifyClientChange = (n: number): void => {
    try {
      opts.onClientChange(n);
    } catch (error) {
      warn(`onClientChange 回调抛错：${toErrorMessage(error)}`);
    }
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    let registered = false;

    const acceptHandshake = (line: string): boolean => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        socket.destroy();
        return false;
      }
      if (!isPlainObject(parsed) || (parsed as HandshakeMessage).token !== opts.token) {
        log.warn('IPC 握手失败，已断开连接', { remote: socket.remoteAddress ?? null });
        socket.destroy();
        return false;
      }
      return true;
    };

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.indexOf('\n') < 0) {
        if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
          log.warn('IPC 单行超过上限，已断开连接');
          socket.destroy();
        }
        return;
      }
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (line.length === 0) {
          continue;
        }
        if (!registered) {
          if (!acceptHandshake(line)) {
            return;
          }
          registered = true;
          clientCount += 1;
          log.info('IPC 客户端已连接', { clients: clientCount });
          notifyClientChange(clientCount);
          writeLine(socket, { type: 'ready' });
          continue;
        }
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          warn('IPC 收到非法 JSON，已忽略');
          continue;
        }
        const reqId = isPlainObject(message) ? message.reqId : undefined;
        void dispatch(
          message as RequestMessage,
          opts.queue,
          opts.ticketManager,
          opts.dir,
          opts.browser,
          opts.bridge,
        ).then(
          (result) => {
            writeLine(socket, { reqId, ok: true, result } satisfies ResponseMessage);
          },
          (error: unknown) => {
            log.warn('IPC 请求失败', { reqId: reqId ?? null, error: toErrorMessage(error) });
            writeLine(socket, { reqId, ok: false, error: toErrorMessage(error) } satisfies ResponseMessage);
          },
        );
      }
      if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
        log.warn('IPC 单行超过上限，已断开连接');
        socket.destroy();
      }
    });

    socket.on('error', () => {
      socket.destroy();
    });

    socket.on('close', () => {
      sockets.delete(socket);
      if (registered) {
        registered = false;
        clientCount -= 1;
        log.info('IPC 客户端断开', { clients: clientCount });
        notifyClientChange(clientCount);
      }
    });
  });

  const close = async (): Promise<void> => {
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return new Promise((resolve, reject) => {
    const onListenError = (error: Error): void => {
      reject(error);
    };
    server.once('error', onListenError);
    server.listen(opts.port, '127.0.0.1', () => {
      server.removeListener('error', onListenError);
      server.on('error', (error: Error) => {
        warn(`IPC 服务端错误：${error.message}`);
        log.error('IPC 服务端错误', error);
      });
      const address = server.address();
      const port = isPlainObject(address) && typeof address.port === 'number'
        ? address.port
        : opts.port;
      log.info('IPC 服务已监听', { port });
      resolve({ port, close });
    });
  });
}

export async function connectIpc(ipcPort: number, token: string): Promise<IpcClient> {
  const socket = net.connect({ port: ipcPort, host: '127.0.0.1' });
  socket.setEncoding('utf8');

  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', (error: Error) => reject(error));
  });
  socket.on('error', () => {});

  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let seq = 0;
  let buffer = '';
  let ready = false;
  let readyResolve: () => void = () => {};
  let readyReject: (error: Error) => void = () => {};
  const readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  readyPromise.catch(() => {});
  const handshakeTimer = setTimeout(() => {
    if (!ready) {
      readyReject(new Error('IPC 握手超时'));
      socket.destroy();
    }
  }, HANDSHAKE_TIMEOUT_MS);
  handshakeTimer.unref?.();
  readyPromise.then(
    () => clearTimeout(handshakeTimer),
    () => clearTimeout(handshakeTimer),
  );

  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (line.length === 0) {
        continue;
      }
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isPlainObject(message)) {
        continue;
      }
      if (!ready && message.type === 'ready') {
        ready = true;
        readyResolve();
        continue;
      }
      if (message.reqId === undefined) {
        continue;
      }
      const entry = pending.get(String(message.reqId));
      if (!entry) {
        continue;
      }
      pending.delete(String(message.reqId));
      if (message.ok === true) {
        entry.resolve(message.result);
      } else {
        entry.reject(new Error(typeof message.error === 'string' ? message.error : 'IPC 请求失败'));
      }
    }
  });

  socket.on('close', () => {
    const error = new Error('IPC 连接已关闭');
    for (const entry of pending.values()) {
      entry.reject(error);
    }
    pending.clear();
    if (!ready) {
      readyReject(error);
    }
  });

  socket.write(`${JSON.stringify({ token })}\n`);
  await readyPromise;

  const request = (type: RequestType, payload: Record<string, unknown>): Promise<unknown> => {
    seq += 1;
    const reqId = seq;
    return new Promise<unknown>((resolve, reject) => {
      const line = `${JSON.stringify({ type, reqId, ...payload })}\n`;
      if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES - 1024) {
        reject(
          new Error(
            `请求过大：单条 IPC 消息上限约 ${MAX_LINE_BYTES} 字节，请减少命令长度或分批提交`,
          ),
        );
        return;
      }
      pending.set(String(reqId), { resolve, reject });
      if (socket.destroyed) {
        pending.delete(String(reqId));
        reject(new Error('IPC 连接已关闭'));
        return;
      }
      socket.write(line);
    });
  };

  return {
    submit: (req) => request('submit', { req }) as Promise<DecisionResult>,
    reportExecution: async (id, patch) => {
      await request('reportExecution', { id, patch });
    },
    extend: (id) =>
      request('extend', { id }) as Promise<{ ok: boolean; waitedMs: number }>,
    newTicket: () => request('newTicket', {}) as Promise<string>,
    browserCall: (req, action) =>
      request('browserCall', { req, action }) as Promise<BrowserCallResult>,
    bridgeCall: (req, action) =>
      request('bridgeCall', { req, action }) as Promise<BridgeCallResult>,
    isOpen: () => !socket.destroyed,
    close: () => {
      socket.destroy();
    },
  };
}
