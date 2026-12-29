import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

/**
 * 本地文件桥的 HTTP 端：只绑 127.0.0.1，接口与服务器上的 agent-file-bridge MCP 保持一致
 * （/health、/list、/file/*），并补充分块断点续传传输（Range/HEAD、/upload/*、/hash）。
 */

export const BRIDGE_DEFAULT_PORT = 8765;
export const BRIDGE_DEFAULT_HOST = '127.0.0.1';
export const BRIDGE_MAX_BYTES = 16 * 1024 * 1024;
export const BRIDGE_MAX_TRANSFER_BYTES = 4 * 1024 * 1024 * 1024;
export const BRIDGE_MAX_CHUNK_BYTES = 64 * 1024 * 1024;
export const BRIDGE_DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

export interface BridgeRequestEntry {
  at: number;
  method: string;
  path: string;
  status: number;
  bytes: number;
  ms: number;
}

export interface FileBridgeOptions {
  root: string;
  port?: number;
  maxBytes?: number;
  maxTransferBytes?: number;
  maxChunkBytes?: number;
  uploadDir?: string;
  onRequest?: (entry: BridgeRequestEntry) => void;
  now?: () => number;
}

export interface FileBridge {
  port: number;
  root: string;
  close: () => Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly payload?: unknown,
  ) {
    super(message);
  }
}

interface UploadMeta {
  uploadId: string;
  target: string;
  size: number;
  sha256: string | null;
  received: number;
  partPath: string;
  createdAt: number;
  updatedAt: number;
}

interface UploadSession {
  meta: UploadMeta;
  lock: Promise<void>;
}

function sendText(res: http.ServerResponse, code: number, text: string): void {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(code, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

function sendJson(res: http.ServerResponse, code: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

function insideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function nearestExisting(target: string): string {
  let current = target;
  for (;;) {
    if (fs.existsSync(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
}

/** 解析后不得越出根目录；最近一个存在的祖先（含自身）按真实路径再复核一次符号链接。 */
function resolveInsideRoot(root: string, rawPath: string): string {
  if (rawPath.includes('\u0000')) {
    throw new HttpError(400, '路径不得包含 NUL');
  }
  const cleaned = rawPath.replace(/^[/\\]+/, '');
  const candidate = path.resolve(root, cleaned);
  if (!insideRoot(root, candidate)) {
    throw new HttpError(400, '路径越界');
  }
  const existing = nearestExisting(candidate);
  try {
    const real = fs.realpathSync(existing);
    if (!insideRoot(root, real)) {
      throw new HttpError(400, '路径越界（符号链接指向根目录之外）');
    }
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }
  }
  try {
    return fs.realpathSync(candidate);
  } catch {
    return candidate;
  }
}

function decodeUrlPath(rawRel: string): string {
  try {
    return decodeURIComponent(rawRel);
  } catch {
    throw new HttpError(400, '路径编码非法');
  }
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) {
        return;
      }
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new HttpError(413, `内容超过上限 ${limit} 字节`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => reject(error));
  });
}

function relativePath(root: string, target: string): string {
  const rel = path.relative(root, target);
  return rel.split(path.sep).join('/');
}

function displayPath(root: string, target: string): string {
  const rel = path.relative(root, target);
  if (rel === '') {
    return '.';
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return target;
  }
  return rel.split(path.sep).join('/');
}

function fileEtag(info: fs.Stats): string {
  return `"${info.size}-${Math.floor(info.mtimeMs)}"`;
}

type RangeResult = { start: number; end: number } | 'invalid' | 'unsatisfiable';

function parseRange(header: string, size: number): RangeResult {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) {
    return 'invalid';
  }
  const rawStart = match[1];
  const rawEnd = match[2];
  if (rawStart === '' && rawEnd === '') {
    return 'invalid';
  }
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return 'invalid';
    }
    if (size === 0) {
      return 'unsatisfiable';
    }
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0) {
    return 'invalid';
  }
  if (start >= size) {
    return 'unsatisfiable';
  }
  if (rawEnd === '') {
    return { start, end: size - 1 };
  }
  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) {
    return 'invalid';
  }
  return { start, end: Math.min(end, size - 1) };
}

function streamFile(
  res: http.ServerResponse,
  target: string,
  status: number,
  headers: Record<string, string>,
  range?: { start: number; end: number },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(target, range ? { start: range.start, end: range.end } : undefined);
    let opened = false;
    const done = (): void => resolve();
    res.once('finish', done);
    res.once('close', done);
    stream.once('error', (error) => {
      if (!opened) {
        res.removeListener('finish', done);
        res.removeListener('close', done);
        reject(error);
        return;
      }
      res.destroy();
      resolve();
    });
    stream.once('open', () => {
      opened = true;
      res.writeHead(status, headers);
      stream.pipe(res);
    });
  });
}

async function sha256File(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(file);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

export async function createFileBridge(options: FileBridgeOptions): Promise<FileBridge> {
  const root = fs.realpathSync(path.resolve(options.root));
  const stat = fs.statSync(root);
  if (!stat.isDirectory()) {
    throw new Error(`文件桥根目录不是目录：${root}`);
  }
  const maxBytes = options.maxBytes ?? BRIDGE_MAX_BYTES;
  const maxTransferBytes = options.maxTransferBytes ?? BRIDGE_MAX_TRANSFER_BYTES;
  const maxChunkBytes = options.maxChunkBytes ?? BRIDGE_MAX_CHUNK_BYTES;
  const now = options.now ?? Date.now;
  const port = options.port ?? BRIDGE_DEFAULT_PORT;
  const uploadDir = options.uploadDir ?? path.join(os.tmpdir(), 'amc-remotelink-uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const sessions = new Map<string, UploadSession>();

  const metaFile = (uploadId: string): string => path.join(uploadDir, `${uploadId}.json`);

  const persistMeta = async (meta: UploadMeta): Promise<void> => {
    const file = metaFile(meta.uploadId);
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(meta), 'utf8');
    await fsp.rename(tmp, file);
  };

  const dropSession = async (session: UploadSession, unlinkPart: boolean): Promise<void> => {
    sessions.delete(session.meta.uploadId);
    if (unlinkPart) {
      await fsp.unlink(session.meta.partPath).catch(() => undefined);
    }
    await fsp.unlink(metaFile(session.meta.uploadId)).catch(() => undefined);
  };

  const loadSessions = async (): Promise<void> => {
    let names: string[];
    try {
      names = await fsp.readdir(uploadDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) {
        continue;
      }
      const full = path.join(uploadDir, name);
      try {
        const raw = JSON.parse(await fsp.readFile(full, 'utf8')) as Partial<UploadMeta>;
        if (
          typeof raw.uploadId !== 'string' ||
          typeof raw.target !== 'string' ||
          typeof raw.partPath !== 'string' ||
          typeof raw.size !== 'number' ||
          typeof raw.received !== 'number'
        ) {
          await fsp.unlink(full).catch(() => undefined);
          continue;
        }
        const partInfo = await fsp.stat(raw.partPath).catch(() => null);
        const expired = now() - Number(raw.updatedAt ?? 0) > UPLOAD_TTL_MS;
        if (partInfo === null || !partInfo.isFile() || partInfo.size > raw.size || expired) {
          await fsp.unlink(raw.partPath).catch(() => undefined);
          await fsp.unlink(full).catch(() => undefined);
          continue;
        }
        if (!insideRoot(root, raw.target)) {
          await fsp.unlink(raw.partPath).catch(() => undefined);
          await fsp.unlink(full).catch(() => undefined);
          continue;
        }
        const meta: UploadMeta = {
          uploadId: raw.uploadId,
          target: raw.target,
          size: raw.size,
          sha256: typeof raw.sha256 === 'string' ? raw.sha256 : null,
          received: partInfo.size,
          partPath: raw.partPath,
          createdAt: Number(raw.createdAt ?? now()),
          updatedAt: Number(raw.updatedAt ?? now()),
        };
        sessions.set(meta.uploadId, { meta, lock: Promise.resolve() });
      } catch {
        await fsp.unlink(full).catch(() => undefined);
      }
    }
  };

  const runLocked = async <T>(session: UploadSession, fn: () => Promise<T>): Promise<T> => {
    const previous = session.lock;
    let release: () => void = () => undefined;
    session.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  await loadSessions();

  const parseInitBody = (raw: unknown): { path: string; size: number; sha256: string | null; overwrite: boolean } => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new HttpError(400, '请求体必须是 JSON 对象');
    }
    const body = raw as Record<string, unknown>;
    if (typeof body.path !== 'string' || body.path.trim() === '') {
      throw new HttpError(400, '缺少 path');
    }
    if (typeof body.size !== 'number' || !Number.isSafeInteger(body.size) || body.size < 0) {
      throw new HttpError(400, 'size 必须是非负整数');
    }
    if (body.size > maxTransferBytes) {
      throw new HttpError(413, `文件大小 ${body.size} 字节，超过传输上限 ${maxTransferBytes} 字节`);
    }
    let sha256: string | null = null;
    if (body.sha256 !== undefined && body.sha256 !== null && body.sha256 !== '') {
      if (typeof body.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(body.sha256)) {
        throw new HttpError(400, 'sha256 必须是 64 位十六进制字符串');
      }
      sha256 = body.sha256.toLowerCase();
    }
    return {
      path: body.path.trim(),
      size: body.size,
      sha256,
      overwrite: body.overwrite !== false,
    };
  };

  const handleUploadInit = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const rawBody = await readBody(req, 64 * 1024);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new HttpError(400, '请求体不是合法 JSON');
    }
    const init = parseInitBody(parsed);
    const target = resolveInsideRoot(root, init.path);
    const existingStat = await fsp.stat(target).catch(() => null);
    if (existingStat !== null && existingStat.isDirectory()) {
      throw new HttpError(400, '目标路径是目录');
    }
    if (init.size === 0) {
      if (existingStat !== null && !init.overwrite) {
        throw new HttpError(409, '目标文件已存在且 overwrite=false');
      }
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.${crypto.randomUUID()}.tmp`;
      await fsp.writeFile(tmp, Buffer.alloc(0));
      await fsp.rename(tmp, target);
      sendJson(res, 200, {
        uploadId: crypto.randomUUID(),
        received: 0,
        size: 0,
        complete: true,
        sha256: crypto.createHash('sha256').update('').digest('hex'),
        path: displayPath(root, target),
        chunkSize: BRIDGE_DEFAULT_CHUNK_BYTES,
        maxChunkBytes,
      });
      return;
    }
    for (const session of sessions.values()) {
      const meta = session.meta;
      if (
        meta.target === target &&
        meta.size === init.size &&
        meta.sha256 === init.sha256 &&
        fs.existsSync(meta.partPath)
      ) {
        const info = await fsp.stat(meta.partPath);
        if (info.size <= meta.size) {
          if (meta.received !== info.size) {
            meta.received = info.size;
            meta.updatedAt = now();
            await persistMeta(meta);
          }
          sendJson(res, 200, {
            uploadId: meta.uploadId,
            received: meta.received,
            size: meta.size,
            complete: false,
            chunkSize: BRIDGE_DEFAULT_CHUNK_BYTES,
            maxChunkBytes,
          });
          return;
        }
        await dropSession(session, true);
      }
    }
    if (existingStat !== null && !init.overwrite) {
      throw new HttpError(409, '目标文件已存在且 overwrite=false');
    }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const uploadId = crypto.randomUUID();
    const partPath = path.join(path.dirname(target), `.${path.basename(target)}.${uploadId.slice(0, 8)}.amc-part`);
    await fsp.writeFile(partPath, Buffer.alloc(0));
    const meta: UploadMeta = {
      uploadId,
      target,
      size: init.size,
      sha256: init.sha256,
      received: 0,
      partPath,
      createdAt: now(),
      updatedAt: now(),
    };
    await persistMeta(meta);
    sessions.set(uploadId, { meta, lock: Promise.resolve() });
    sendJson(res, 200, {
      uploadId,
      received: 0,
      size: meta.size,
      complete: false,
      chunkSize: BRIDGE_DEFAULT_CHUNK_BYTES,
      maxChunkBytes,
    });
  };

  const findSession = (uploadId: string): UploadSession | undefined => sessions.get(uploadId);

  const handleUploadItem = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    uploadId: string,
    method: string,
  ): Promise<void> => {
    const session = findSession(uploadId);
    if (session === undefined) {
      if (method === 'PUT' || method === 'DELETE' || method === 'GET') {
        throw new HttpError(404, '上传会话不存在或已过期', { error: 'UPLOAD_NOT_FOUND' });
      }
      throw new HttpError(405, '只支持 GET / PUT / DELETE');
    }
    if (method === 'GET') {
      sendJson(res, 200, {
        uploadId,
        received: session.meta.received,
        size: session.meta.size,
        complete: false,
      });
      return;
    }
    if (method === 'DELETE') {
      await runLocked(session, async () => {
        await dropSession(session, true);
      });
      sendJson(res, 200, { aborted: true, uploadId });
      return;
    }
    if (method !== 'PUT') {
      throw new HttpError(405, '只支持 GET / PUT / DELETE');
    }
    const offsetRaw = url.searchParams.get('offset');
    if (offsetRaw === null || !/^\d+$/.test(offsetRaw)) {
      throw new HttpError(400, '缺少或非法的 offset 参数');
    }
    const offset = Number(offsetRaw);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new HttpError(400, 'offset 非法');
    }
    const body = await readBody(req, maxChunkBytes);
    await runLocked(session, async () => {
      const meta = session.meta;
      if (!sessions.has(uploadId)) {
        throw new HttpError(404, '上传会话不存在或已过期', { error: 'UPLOAD_NOT_FOUND' });
      }
      if (offset !== meta.received) {
        throw new HttpError(409, `offset 不匹配：当前已接收 ${meta.received} 字节`, {
          error: 'OFFSET_MISMATCH',
          received: meta.received,
          size: meta.size,
        });
      }
      if (offset + body.length > meta.size) {
        throw new HttpError(400, `分块越过文件末尾（offset ${offset} + ${body.length} > ${meta.size}）`);
      }
      let handle: fsp.FileHandle | null = null;
      try {
        handle = await fsp.open(meta.partPath, 'r+');
        if (body.length > 0) {
          await handle.write(body, 0, body.length, offset);
        }
        await handle.sync();
      } finally {
        await handle?.close().catch(() => undefined);
      }
      meta.received = offset + body.length;
      meta.updatedAt = now();
      if (meta.received < meta.size) {
        await persistMeta(meta);
        sendJson(res, 200, {
          uploadId,
          received: meta.received,
          size: meta.size,
          complete: false,
        });
        return;
      }
      const actual = await sha256File(meta.partPath);
      if (meta.sha256 !== null && actual !== meta.sha256) {
        await dropSession(session, true);
        throw new HttpError(
          422,
          `SHA-256 校验失败：期望 ${meta.sha256}，实际 ${actual}`,
          { error: 'SHA256_MISMATCH', expected: meta.sha256, actual },
        );
      }
      await fsp.rename(meta.partPath, meta.target);
      await fsp.unlink(metaFile(uploadId)).catch(() => undefined);
      sessions.delete(uploadId);
      sendJson(res, 200, {
        uploadId,
        received: meta.size,
        size: meta.size,
        complete: true,
        sha256: actual,
        path: displayPath(root, meta.target),
      });
    });
  };

  const handle = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';

    if (url.pathname === '/health') {
      sendText(res, 200, 'OK');
      return;
    }

    if (url.pathname === '/list') {
      if (method !== 'GET') {
        throw new HttpError(405, '只支持 GET');
      }
      const target = resolveInsideRoot(root, url.searchParams.get('path') ?? '.');
      const info = await fsp.stat(target);
      if (!info.isDirectory()) {
        throw new HttpError(404, 'NOT_A_DIRECTORY');
      }
      const names = await fsp.readdir(target);
      const items = [];
      for (const name of names.sort()) {
        const full = path.join(target, name);
        let itemStat: fs.Stats;
        try {
          itemStat = await fsp.stat(full);
        } catch {
          continue;
        }
        items.push({
          name,
          path: relativePath(root, full),
          is_dir: itemStat.isDirectory(),
          size: itemStat.isFile() ? itemStat.size : 0,
        });
      }
      sendJson(res, 200, items);
      return;
    }

    if (url.pathname === '/hash') {
      if (method !== 'GET') {
        throw new HttpError(405, '只支持 GET');
      }
      const target = resolveInsideRoot(root, url.searchParams.get('path') ?? '.');
      const info = await fsp.stat(target).catch(() => null);
      if (info === null) {
        sendJson(res, 200, { exists: false, path: displayPath(root, target) });
        return;
      }
      if (!info.isFile()) {
        throw new HttpError(400, '路径不是文件');
      }
      if (info.size > maxTransferBytes) {
        throw new HttpError(413, `文件 ${info.size} 字节，超过上限 ${maxTransferBytes} 字节`);
      }
      sendJson(res, 200, {
        exists: true,
        type: 'file',
        path: displayPath(root, target),
        size: info.size,
        mtime: info.mtime.toISOString(),
        etag: fileEtag(info),
        sha256: await sha256File(target),
      });
      return;
    }

    if (url.pathname === '/upload/init') {
      if (method !== 'POST') {
        throw new HttpError(405, '只支持 POST');
      }
      await handleUploadInit(req, res);
      return;
    }

    if (url.pathname.startsWith('/upload/')) {
      let uploadId: string;
      try {
        uploadId = decodeURIComponent(url.pathname.slice('/upload/'.length));
      } catch {
        throw new HttpError(400, '上传会话 ID 编码非法');
      }
      await handleUploadItem(req, res, url, uploadId, method);
      return;
    }

    if (!url.pathname.startsWith('/file/')) {
      throw new HttpError(404, 'UNKNOWN_PATH');
    }

    const target = resolveInsideRoot(root, decodeUrlPath(url.pathname.slice('/file/'.length)));

    if (method === 'HEAD') {
      let info: fs.Stats;
      try {
        info = await fsp.stat(target);
      } catch {
        throw new HttpError(404, 'NOT_FOUND');
      }
      if (!info.isFile()) {
        throw new HttpError(404, 'NOT_FOUND');
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(info.size),
        'Accept-Ranges': 'bytes',
        ETag: fileEtag(info),
      });
      res.end();
      return;
    }

    if (method === 'GET') {
      let info: fs.Stats;
      try {
        info = await fsp.stat(target);
      } catch {
        throw new HttpError(404, 'NOT_FOUND');
      }
      if (!info.isFile()) {
        throw new HttpError(404, 'NOT_FOUND');
      }
      const etag = fileEtag(info);
      const rangeHeader = req.headers.range;
      if (typeof rangeHeader === 'string' && rangeHeader.trim() !== '') {
        if (info.size > maxTransferBytes) {
          throw new HttpError(413, `文件 ${info.size} 字节，超过传输上限 ${maxTransferBytes} 字节`);
        }
        const parsedRange = parseRange(rangeHeader, info.size);
        if (parsedRange === 'unsatisfiable') {
          const body = Buffer.from('范围不可满足', 'utf8');
          res.writeHead(416, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Length': String(body.length),
            'Content-Range': `bytes */${info.size}`,
            'Accept-Ranges': 'bytes',
          });
          res.end(body);
          return;
        }
        if (parsedRange === 'invalid') {
          throw new HttpError(416, 'Range 请求头非法');
        }
        const length = parsedRange.end - parsedRange.start + 1;
        await streamFile(
          res,
          target,
          206,
          {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(length),
            'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${info.size}`,
            'Accept-Ranges': 'bytes',
            ETag: etag,
          },
          parsedRange,
        );
        return;
      }
      if (info.size > maxBytes) {
        throw new HttpError(413, `文件 ${info.size} 字节，超过上限 ${maxBytes} 字节`);
      }
      await streamFile(res, target, 200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(info.size),
        'Accept-Ranges': 'bytes',
        ETag: etag,
      });
      return;
    }

    if (method === 'PUT') {
      const body = await readBody(req, maxBytes);
      const parent = path.dirname(target);
      await fsp.mkdir(parent, { recursive: true });
      const tmp = `${target}.${crypto.randomUUID()}.tmp`;
      try {
        await fsp.writeFile(tmp, body);
        await fsp.rename(tmp, target);
      } catch (error) {
        await fsp.unlink(tmp).catch(() => undefined);
        throw error;
      }
      sendText(res, 200, 'OK');
      return;
    }

    throw new HttpError(405, '只支持 GET / HEAD / PUT');
  };

  const server = http.createServer((req, res) => {
    const startedAt = now();
    const method = req.method ?? '';
    const url = req.url ?? '';
    const record = (status: number, bytes: number): void => {
      options.onRequest?.({
        at: startedAt,
        method,
        path: url,
        status,
        bytes,
        ms: now() - startedAt,
      });
    };
    handle(req, res).then(
      () => record(res.statusCode, Number(res.getHeader('Content-Length') ?? 0)),
      (error: unknown) => {
        if (res.headersSent) {
          res.destroy();
          record(res.statusCode, 0);
          return;
        }
        if (error instanceof HttpError) {
          if (error.payload !== undefined) {
            sendJson(res, error.statusCode, error.payload);
          } else {
            sendText(res, error.statusCode, error.message);
          }
          const bytes =
            error.payload !== undefined
              ? Buffer.byteLength(JSON.stringify(error.payload), 'utf8')
              : Buffer.byteLength(error.message, 'utf8');
          record(error.statusCode, bytes);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        sendText(res, 500, message);
        record(500, Buffer.byteLength(message, 'utf8'));
      },
    );
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, BRIDGE_DEFAULT_HOST, () => {
      server.removeListener('error', onError);
      server.on('error', () => undefined);
      resolve();
    });
  });

  const address = server.address();
  const actualPort =
    typeof address === 'object' && address !== null ? address.port : port;

  return {
    port: actualPort,
    root,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
