import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApprovalItem, ApprovalItemSummary } from '../model/approval.js';
import type { ApprovalQueue, QueueEvent } from './queue.js';
import type { SettingsStore } from '../settings/store.js';
import type { HistoryStore } from '../history/store.js';
import type { TicketManager } from './auth.js';
import { consumeSseToken, isAllowedOriginHost, newSseToken } from './auth.js';
import { nullLogger, type Logger } from '../log/logger.js';
import { fetchAiModels, testAiReview } from './ai_review.js';
import { settingsFormSchema } from '../settings/form_schema.js';
import { searchWithSnippets } from './search.js';
import { deriveAgentTask, summaryContext } from '../model/origin.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_ROOT = path.join(MODULE_DIR, '..', '..', 'web');
const MAX_BODY_BYTES = 1024 * 1024;
const HEARTBEAT_MS = 20000;

const STATIC_FILES: Record<string, string> = {
  '/app.js': 'app.js',
  '/style.css': 'style.css',
  '/view.js': 'view.js',
  '/search.js': 'search.js',
  '/settings.html': 'settings.html',
  '/settings.js': 'settings.js',
  '/notify.js': 'notify.js',
  '/guide.html': 'guide.html',
};

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

export interface HttpServerOptions {
  dir: string;
  port: number;
  queue: ApprovalQueue;
  settings: SettingsStore;
  history: HistoryStore;
  ticketManager: TicketManager;
  webRoot?: string;
  onStop?: () => void;
  log?: Logger;
}

interface Ctx extends HttpServerOptions {
  webRoot: string;
  sseClients: Set<http.ServerResponse>;
  log: Logger;
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(text);
}

function sendText(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(text);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) {
    return out;
  }
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) {
      continue;
    }
    const key = part.slice(0, index).trim();
    if (key.length === 0) {
      continue;
    }
    out[key] = part.slice(index + 1).trim();
  }
  return out;
}

function hasCookieAuth(req: http.IncomingMessage, key: string): boolean {
  return parseCookies(req.headers.cookie).amc === key;
}

function isAuthed(req: http.IncomingMessage, key: string): boolean {
  if (!key) {
    return false;
  }
  if (hasCookieAuth(req, key)) {
    return true;
  }
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') {
    return false;
  }
  const separator = auth.indexOf(' ');
  if (separator < 0) {
    return false;
  }
  if (auth.slice(0, separator).toLowerCase() !== 'bearer') {
    return false;
  }
  return auth.slice(separator + 1) === key;
}

function isJsonContentType(req: http.IncomingMessage): boolean {
  const raw = req.headers['content-type'];
  if (typeof raw !== 'string') {
    return false;
  }
  return raw.split(';')[0].trim().toLowerCase() === 'application/json';
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) {
        return;
      }
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        overflow = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      if (overflow) {
        reject(new Error('请求体过大'));
        return;
      }
      if (size === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', (error: Error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toSummary(item: ApprovalItem): ApprovalItemSummary {
  const { output: _output, ...execution } = item.execution;
  const { lines: _lines, ...rest } = item;
  const agentTask = deriveAgentTask(item);
  return {
    ...rest,
    context: summaryContext(item),
    execution,
    ...(agentTask ? { agentTask } : {}),
  };
}

function historyLimitOf(url: URL, total: number): number {
  const raw = url.searchParams.get('historyLimit');
  if (raw === 'all') {
    return total;
  }
  const n = Number(raw ?? 50);
  if (!Number.isFinite(n) || n <= 0) {
    return Math.min(50, total);
  }
  return Math.min(2000, Math.floor(n), total);
}

function serveStatic(res: http.ServerResponse, webRoot: string, fileName: string): boolean {
  if (path.basename(fileName) !== fileName) {
    sendText(res, 400, '非法的文件名');
    return false;
  }
  const file = path.join(webRoot, fileName);
  let data: Buffer;
  try {
    data = fs.readFileSync(file);
  } catch {
    return false;
  }
  res.writeHead(200, {
    'Content-Type': CONTENT_TYPES[path.extname(fileName)] ?? 'application/octet-stream',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(data);
  return true;
}

function broadcast(ctx: Ctx, event: string, data: unknown): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of ctx.sseClients) {
    try {
      client.write(payload);
    } catch {
    }
  }
}

function sseEventName(type: QueueEvent['type']): string {
  if (type === 'created') {
    return 'approval-created';
  }
  if (type === 'warn') {
    return 'approval-warn';
  }
  if (type === 'attention') {
    return 'approval-attention';
  }
  return 'approval-resolved';
}

function openSse(req: http.IncomingMessage, res: http.ServerResponse, ctx: Ctx): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    ...SECURITY_HEADERS,
  });
  res.write(': connected\n\n');
  ctx.sseClients.add(res);
  ctx.log.debug('审批台已连接', { sseClients: ctx.sseClients.size });
  req.on('close', () => {
    ctx.sseClients.delete(res);
    ctx.log.debug('审批台已断开', { sseClients: ctx.sseClients.size });
  });
}

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, ctx: Ctx, url: URL): Promise<void> {
  const { pathname } = url;
  const method = req.method ?? 'GET';
  const key = ctx.settings.getKey();

  if (method === 'GET') {
    if (pathname === '/api/state') {
      const pending = ctx.queue
        .list()
        .filter((item) => item.approvalStatus === 'pending')
        .map(toSummary);
      const pendingIds = new Set(pending.map((item) => item.id));
      const allHistory = ctx.history
        .list()
        .filter((item) => !pendingIds.has(item.id))
        .map(toSummary);
      const limit = historyLimitOf(url, allHistory.length);
      sendJson(res, 200, {
        pending,
        history: allHistory.slice(0, limit),
        historyTotal: allHistory.length,
        historyLimit: limit,
      });
      return;
    }
    if (pathname === '/api/search') {
      const q = url.searchParams.get('q') ?? '';
      const seen = new Set<string>();
      const items = [...ctx.queue.list(), ...ctx.history.list()].filter((item) => {
        if (seen.has(item.id)) {
          return false;
        }
        seen.add(item.id);
        return true;
      });
      sendJson(res, 200, searchWithSnippets(items, q));
      return;
    }
    if (pathname === '/api/history') {
      const all = ctx.history.list().map(toSummary);
      const limit = historyLimitOf(url, all.length);
      sendJson(res, 200, all.slice(0, limit));
      return;
    }
    if (pathname.startsWith('/api/history/')) {
      let id: string;
      try {
        id = decodeURIComponent(pathname.slice('/api/history/'.length));
      } catch {
        sendJson(res, 400, { error: '非法的 id 编码' });
        return;
      }
      const item = ctx.queue.get(id) ?? ctx.history.get(id);
      if (!item) {
        sendJson(res, 404, { error: '未找到该条目' });
        return;
      }
      sendJson(res, 200, item);
      return;
    }
    if (pathname === '/api/settings') {
      sendJson(res, 200, {
        settings: ctx.settings.get(),
        presets: ctx.settings.listPresets(),
        defaultPreset: ctx.settings.getDefaultPreset(),
      });
      return;
    }
    if (pathname === '/api/settings/schema') {
      sendJson(res, 200, { groups: settingsFormSchema() });
      return;
    }
    sendJson(res, 404, { error: '未知的接口' });
    return;
  }

  if (method !== 'POST') {
    sendJson(res, 405, { error: '方法不允许' });
    return;
  }

  if (req.headers['x-amc'] !== '1' || !isJsonContentType(req)) {
    sendJson(res, 403, { error: '缺少 X-AMC 头或 Content-Type 不是 application/json' });
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: '请求体不合法' });
    return;
  }

  if (pathname === '/api/sse-token') {
    sendJson(res, 200, { token: newSseToken() });
    return;
  }
  if (pathname === '/api/decide') {
    if (!isPlainObject(body) || typeof body.id !== 'string' || (body.decision !== 'allow' && body.decision !== 'deny')) {
      sendJson(res, 400, { error: '缺少 id 或 decision' });
      return;
    }
    const reason = typeof body.reason === 'string' ? body.reason : null;
    try {
      const result = await ctx.queue.decide(body.id, body.decision, reason, 'user');
      sendJson(res, 200, result);
    } catch (error) {
      sendJson(res, 404, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (pathname === '/api/extend') {
    if (!isPlainObject(body) || typeof body.id !== 'string') {
      sendJson(res, 400, { error: '缺少 id' });
      return;
    }
    sendJson(res, 200, await ctx.queue.extendWait(body.id));
    return;
  }
  if (pathname === '/api/daemon/stop') {
    if (ctx.queue.pendingCount() > 0) {
      ctx.log.warn('拒绝停服：仍有待审批条目', { pending: ctx.queue.pendingCount() });
      sendJson(res, 409, { error: '存在待审批条目，拒绝停服' });
      return;
    }
    ctx.log.info('收到停服请求');
    sendJson(res, 200, { ok: true });
    ctx.onStop?.();
    return;
  }
  if (pathname === '/api/settings') {
    try {
      const result = await ctx.settings.update(body as never);
      const next = ctx.settings.get();
      await ctx.history.prune(next.history.maxItems, next.history.dropOutput);
      broadcast(ctx, 'settings-changed', { settings: next });
      ctx.log.info('设置已更新', { applied: result.applied });
      sendJson(res, 200, { ...result, settings: next });
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (pathname === '/api/ai-review/models' || pathname === '/api/ai-review/test') {
    const payload = isPlainObject(body) ? body : {};
    const stored = ctx.settings.get().aiReview;
    const timeoutRaw = payload.timeoutSeconds;
    const timeoutSeconds =
      typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw)
        ? timeoutRaw
        : stored.timeoutSeconds;
    const cfg = {
      ...stored,
      baseUrl: typeof payload.baseUrl === 'string' ? payload.baseUrl : stored.baseUrl,
      apiKey: typeof payload.apiKey === 'string' ? payload.apiKey : stored.apiKey,
      model: typeof payload.model === 'string' ? payload.model : stored.model,
      timeoutSeconds,
      rules: typeof payload.rules === 'string' ? payload.rules : stored.rules,
    };
    if (pathname === '/api/ai-review/models') {
      const result = await fetchAiModels(cfg);
      ctx.log.info('获取 AI 模型列表', {
        ok: result.ok,
        count: result.ok ? result.models.length : 0,
        durationMs: result.durationMs,
      });
      sendJson(res, 200, result);
    } else {
      const result = await testAiReview(cfg);
      ctx.log.info('AI 审核测试完成', {
        ok: result.ok,
        durationMs: result.durationMs,
        model: cfg.model.trim(),
      });
      sendJson(res, 200, result);
    }
    return;
  }
  if (pathname === '/api/presets') {
    const payload = isPlainObject(body) ? body : {};
    const action = payload.action;
    const name = payload.name;
    if (typeof name !== 'string' || name.length === 0) {
      sendJson(res, 400, { error: '缺少预设名' });
      return;
    }
    try {
      if (action === 'save') {
        await ctx.settings.savePreset(name, payload.policy as never);
      } else if (action === 'delete') {
        await ctx.settings.deletePreset(name);
      } else if (action === 'apply') {
        await ctx.settings.applyPreset(name);
        const next = ctx.settings.get();
        await ctx.history.prune(next.history.maxItems, next.history.dropOutput);
        broadcast(ctx, 'settings-changed', { settings: next });
      } else if (action === 'default') {
        await ctx.settings.setDefaultPreset(name);
      } else {
        sendJson(res, 400, { error: '未知的预设操作' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        presets: ctx.settings.listPresets(),
        defaultPreset: ctx.settings.getDefaultPreset(),
      });
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (pathname === '/api/key/rotate') {
    await ctx.settings.rotateKey();
    for (const client of ctx.sseClients) {
      try {
        client.end();
      } catch {
      }
    }
    ctx.sseClients.clear();
    const ticket = ctx.ticketManager.rotate();
    fs.writeFileSync(path.join(ctx.dir, 'first-run.ticket'), ticket, 'utf8');
    ctx.log.info('访问密钥已轮换，已断开所有审批台连接');
    sendJson(res, 200, { ok: true });
    return;
  }
  sendJson(res, 404, { error: '未知的接口' });
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse, ctx: Ctx): Promise<void> {
  if (!isAllowedOriginHost(req)) {
    sendJson(res, 403, { error: 'Origin 或 Host 不被允许' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = req.method ?? 'GET';
  const { pathname } = url;
  const key = ctx.settings.getKey();

  if (method === 'GET') {
    const file = STATIC_FILES[pathname];
    if (file) {
      if (!serveStatic(res, ctx.webRoot, file)) {
        sendJson(res, 404, { error: '未找到资源' });
      }
      return;
    }
    if (pathname === '/') {
      const ticket = url.searchParams.get('ticket');
      if (ticket !== null) {
        if (ctx.ticketManager.consume(ticket)) {
          res.writeHead(302, {
            'Set-Cookie': `amc=${key}; HttpOnly; SameSite=Strict; Path=/`,
            Location: '/',
            ...SECURITY_HEADERS,
          });
          res.end();
          return;
        }
        if (!serveStatic(res, ctx.webRoot, 'guide.html')) {
          sendJson(res, 404, { error: '未找到资源' });
        }
        return;
      }
      if (isAuthed(req, key) && serveStatic(res, ctx.webRoot, 'index.html')) {
        return;
      }
      if (!serveStatic(res, ctx.webRoot, 'guide.html')) {
        sendJson(res, 404, { error: '未找到资源' });
      }
      return;
    }
    if (pathname === '/events') {
      if (!hasCookieAuth(req, key) || !consumeSseToken(url.searchParams.get('token'))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      openSse(req, res, ctx);
      return;
    }
  }

  if (pathname.startsWith('/api/')) {
    if (!isAuthed(req, key)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }
    if (method !== 'GET' && method !== 'POST') {
      sendJson(res, 405, { error: '方法不允许' });
      return;
    }
    await handleApi(req, res, ctx, url);
    return;
  }

  sendJson(res, 404, { error: '未找到资源' });
}

export async function createHttpServer(opts: HttpServerOptions): Promise<http.Server> {
  const ctx: Ctx = {
    ...opts,
    webRoot: opts.webRoot ?? DEFAULT_WEB_ROOT,
    sseClients: new Set(),
    log: opts.log ?? nullLogger,
  };

  const unsubscribe = ctx.queue.subscribe((event) => {
    broadcast(ctx, sseEventName(event.type), toSummary(event.item));
  });

  const heartbeat = setInterval(() => {
    broadcast(ctx, 'heartbeat', { at: Date.now() });
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  const server = http.createServer((req, res) => {
    void handleRequest(req, res, ctx).catch((error: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: '内部错误' });
      }
      ctx.log.error('HTTP 请求处理失败', {
        method: req.method,
        url: req.url,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });

  const cleanup = (): void => {
    clearInterval(heartbeat);
    unsubscribe();
    for (const client of ctx.sseClients) {
      try {
        client.end();
      } catch {
      }
    }
    ctx.sseClients.clear();
  };

  const baseClose = server.close.bind(server);
  server.close = ((callback?: (err?: Error) => void) => {
    cleanup();
    return baseClose(callback);
  }) as typeof server.close;

  server.on('close', cleanup);

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      cleanup();
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(opts.port, '127.0.0.1');
  });
  ctx.log.info('审批台 HTTP 服务已监听', { port: opts.port });
  return server;
}
