import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  formatSseEvent,
  isAllowedProxyPath,
  normalizePairCodeInput,
  proxyRequestTimeoutKind,
  type ProxyRequest,
  type ProxyResponse,
  type RelayEvent,
} from './protocol.js';

const BASE_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const ONLINE_WINDOW_MS = 45_000;
const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIR_RATE_WINDOW_MS = 60_000;
const PAIR_RATE_MAX = 20;
const MAX_QUEUED_REQUESTS = 64;
const MAX_WAITERS = 8;
const MAX_ADMIN_BODY = 16 * 1024;
const MAX_RESPONSE_BODY = 4 * 1024 * 1024;

interface DeviceRecord {
  id: string;
  name: string;
  secretHash: string;
  createdAt: number;
  lastSeenAt: number;
}

interface PhoneRecord {
  id: string;
  deviceId: string;
  name: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
}

interface GatewayState {
  version: 1;
  devices: DeviceRecord[];
  phones: PhoneRecord[];
}

interface SseClient {
  res: http.ServerResponse;
  phoneId: string;
}

interface PullWaiter {
  deliver: (job: ProxyRequest | null) => void;
}

interface DeviceRuntime {
  queue: ProxyRequest[];
  waiters: PullWaiter[];
  online: boolean;
  sse: Set<SseClient>;
}

interface PendingJob {
  deviceId: string;
  finish: (response: ProxyResponse | null) => void;
}

interface PairCodeEntry {
  deviceId: string;
  expiresAt: number;
}

export interface GatewayLog {
  (message: string, meta?: Record<string, unknown>): void;
}

export interface GatewayOptions {
  dataFile: string;
  adminToken: string;
  publicUrl?: string;
  pullWaitMs?: number;
  requestTimeoutMs?: number;
  longRequestTimeoutMs?: number;
  sseHeartbeatMs?: number;
  statusCheckMs?: number;
  pairTtlMs?: number;
  now?: () => number;
  log?: GatewayLog;
}

export interface GatewayHandle {
  server: http.Server;
  listen(port?: number, host?: string): Promise<{ port: number; host: string }>;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeEqualStrings(a: string, b: string): boolean {
  const left = crypto.createHash('sha256').update(a, 'utf8').digest();
  const right = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

function safeEqualHash(secret: string, expectedHash: string): boolean {
  const actual = Buffer.from(sha256Hex(secret), 'hex');
  if (!/^[0-9a-f]{64}$/i.test(expectedHash)) {
    return false;
  }
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function parseBearer(req: http.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function parseCredential(header: string | undefined, prefix: 'dev' | 'ph'): { id: string; secret: string } | null {
  if (typeof header !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) {
    return null;
  }
  const raw = match[1];
  const marker = `${prefix}_`;
  if (!raw.startsWith(marker)) {
    return null;
  }
  const rest = raw.slice(marker.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot === rest.length - 1) {
    return null;
  }
  return { id: rest.slice(0, dot), secret: rest.slice(dot + 1) };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...BASE_HEADERS,
  });
  res.end(text);
}

function writeSse(res: http.ServerResponse, event: string, data: string): boolean {
  if (res.writableEnded || res.destroyed) {
    return false;
  }
  try {
    res.write(formatSseEvent(event, data));
    return true;
  } catch {
    return false;
  }
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) {
        return;
      }
      size += chunk.length;
      if (size > limit) {
        done = true;
        req.resume();
        reject(new HttpError(413, '请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) {
        return;
      }
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error: Error) => {
      if (done) {
        return;
      }
      done = true;
      reject(error);
    });
  });
}

async function readJsonObject(req: http.IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const text = await readBody(req, limit);
  if (text.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

function loadState(file: string): GatewayState {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<GatewayState>;
    const devices = Array.isArray(raw.devices)
      ? raw.devices.filter(
          (item): item is DeviceRecord =>
            typeof item === 'object' &&
            item !== null &&
            typeof item.id === 'string' &&
            typeof item.name === 'string' &&
            typeof item.secretHash === 'string',
        )
      : [];
    const phones = Array.isArray(raw.phones)
      ? raw.phones.filter(
          (item): item is PhoneRecord =>
            typeof item === 'object' &&
            item !== null &&
            typeof item.id === 'string' &&
            typeof item.deviceId === 'string' &&
            typeof item.name === 'string' &&
            typeof item.tokenHash === 'string',
        )
      : [];
    return {
      version: 1,
      devices: devices.map((item) => ({
        ...item,
        createdAt: Number(item.createdAt) || 0,
        lastSeenAt: Number(item.lastSeenAt) || 0,
      })),
      phones: phones.map((item) => ({
        ...item,
        createdAt: Number(item.createdAt) || 0,
        lastSeenAt: Number(item.lastSeenAt) || 0,
        revokedAt: typeof item.revokedAt === 'number' ? item.revokedAt : null,
      })),
    };
  } catch {
    return { version: 1, devices: [], phones: [] };
  }
}

function saveState(file: string, state: GatewayState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function generatePairCode(): string {
  let raw = '';
  for (let i = 0; i < 8; i += 1) {
    raw += PAIR_ALPHABET[crypto.randomInt(0, PAIR_ALPHABET.length)];
  }
  return raw;
}

function formatPairCode(raw: string): string {
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function publicDevice(device: DeviceRecord): Record<string, unknown> {
  return { id: device.id, name: device.name, createdAt: device.createdAt };
}

function publicPhone(phone: PhoneRecord): Record<string, unknown> {
  return {
    id: phone.id,
    name: phone.name,
    createdAt: phone.createdAt,
    lastSeenAt: phone.lastSeenAt,
    revokedAt: phone.revokedAt,
  };
}

function sanitizeContentType(value: unknown): string {
  if (typeof value === 'string' && /^[\w.+-]+\/[\w.+-]+(?:;\s*[A-Za-z0-9_=."+-]+)*$/.test(value)) {
    return value;
  }
  return 'application/json; charset=utf-8';
}

export function createGateway(options: GatewayOptions): GatewayHandle {
  const now = options.now ?? Date.now;
  const log: GatewayLog = options.log ?? (() => {});
  const publicUrl = (options.publicUrl ?? 'https://relay.example.com').replace(/\/+$/, '');
  const pullWaitMs = options.pullWaitMs ?? 25_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  const longRequestTimeoutMs = options.longRequestTimeoutMs ?? 330_000;
  const sseHeartbeatMs = options.sseHeartbeatMs ?? 15_000;
  const statusCheckMs = options.statusCheckMs ?? 5_000;
  const pairTtlMs = options.pairTtlMs ?? 5 * 60_000;

  const state = loadState(options.dataFile);
  const runtimes = new Map<string, DeviceRuntime>();
  const pendingJobs = new Map<string, PendingJob>();
  const pairCodes = new Map<string, PairCodeEntry>();
  const pairAttempts = new Map<string, { count: number; resetAt: number }>();
  let dirty = false;

  const persistNow = (): void => {
    dirty = false;
    try {
      saveState(options.dataFile, state);
    } catch (error) {
      log('保存状态失败', { error: error instanceof Error ? error.message : String(error) });
    }
  };

  const getRuntime = (deviceId: string): DeviceRuntime => {
    let runtime = runtimes.get(deviceId);
    if (!runtime) {
      const device = findDevice(deviceId);
      runtime = {
        queue: [],
        waiters: [],
        online: device ? now() - device.lastSeenAt <= ONLINE_WINDOW_MS : false,
        sse: new Set(),
      };
      runtimes.set(deviceId, runtime);
    }
    return runtime;
  };

  const findDevice = (id: string): DeviceRecord | undefined => state.devices.find((item) => item.id === id);
  const findPhone = (id: string): PhoneRecord | undefined => state.phones.find((item) => item.id === id);

  const isOnline = (device: DeviceRecord): boolean => now() - device.lastSeenAt <= ONLINE_WINDOW_MS;

  const broadcast = (deviceId: string, event: string, data: string): number => {
    const runtime = getRuntime(deviceId);
    let delivered = 0;
    for (const client of [...runtime.sse]) {
      if (!writeSse(client.res, event, data)) {
        runtime.sse.delete(client);
        continue;
      }
      delivered += 1;
    }
    return delivered;
  };

  const broadcastDeviceStatus = (device: DeviceRecord, runtime: DeviceRuntime): void => {
    if (runtime.sse.size === 0) {
      return;
    }
    broadcast(
      device.id,
      'device-status',
      JSON.stringify({ online: runtime.online, lastSeenAt: device.lastSeenAt, at: now() }),
    );
  };

  const markSeen = (device: DeviceRecord): void => {
    device.lastSeenAt = now();
    dirty = true;
    const runtime = getRuntime(device.id);
    if (!runtime.online) {
      runtime.online = true;
      broadcastDeviceStatus(device, runtime);
      log('设备连接器上线', { deviceId: device.id });
    }
  };

  const requireDevice = (req: http.IncomingMessage): DeviceRecord => {
    const parsed = parseCredential(req.headers.authorization, 'dev');
    if (!parsed) {
      throw new HttpError(401, 'unauthorized');
    }
    const device = findDevice(parsed.id);
    if (!device || !safeEqualHash(parsed.secret, device.secretHash)) {
      throw new HttpError(401, 'unauthorized');
    }
    return device;
  };

  const requirePhone = (req: http.IncomingMessage): { phone: PhoneRecord; device: DeviceRecord } => {
    const parsed = parseCredential(req.headers.authorization, 'ph');
    if (!parsed) {
      throw new HttpError(401, 'unauthorized');
    }
    const phone = findPhone(parsed.id);
    if (!phone || phone.revokedAt !== null || !safeEqualHash(parsed.secret, phone.tokenHash)) {
      throw new HttpError(401, 'unauthorized');
    }
    const device = findDevice(phone.deviceId);
    if (!device) {
      throw new HttpError(401, 'unauthorized');
    }
    phone.lastSeenAt = now();
    dirty = true;
    return { phone, device };
  };

  const requireAdmin = (req: http.IncomingMessage): void => {
    const token = parseBearer(req);
    if (!token || options.adminToken.length === 0 || !safeEqualStrings(token, options.adminToken)) {
      throw new HttpError(401, 'unauthorized');
    }
  };

  const closePhoneStreams = (phoneId: string): void => {
    for (const [deviceId, runtime] of runtimes) {
      for (const client of [...runtime.sse]) {
        if (client.phoneId !== phoneId) {
          continue;
        }
        runtime.sse.delete(client);
        try {
          client.res.end();
        } catch {
          // ignore
        }
      }
      if (runtime.sse.size === 0) {
        void deviceId;
      }
    }
  };

  const closeDeviceStreams = (deviceId: string): void => {
    const runtime = runtimes.get(deviceId);
    if (!runtime) {
      return;
    }
    for (const client of [...runtime.sse]) {
      runtime.sse.delete(client);
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    for (const waiter of runtime.waiters.splice(0)) {
      waiter.deliver(null);
    }
    for (const job of [...runtime.queue]) {
      pendingJobs.get(job.id)?.finish(null);
    }
    runtime.queue.length = 0;
  };

  const allowPairAttempt = (ip: string): boolean => {
    const at = now();
    for (const [key, entry] of pairAttempts) {
      if (at >= entry.resetAt) {
        pairAttempts.delete(key);
      }
    }
    const current = pairAttempts.get(ip);
    if (!current) {
      pairAttempts.set(ip, { count: 1, resetAt: at + PAIR_RATE_WINDOW_MS });
      return true;
    }
    if (current.count >= PAIR_RATE_MAX) {
      return false;
    }
    current.count += 1;
    return true;
  };

  const handlePair = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const ip = req.socket.remoteAddress ?? 'unknown';
    if (!allowPairAttempt(ip)) {
      throw new HttpError(429, '尝试过于频繁，请稍后再试');
    }
    const body = await readJsonObject(req, MAX_ADMIN_BODY);
    const code = normalizePairCodeInput(typeof body.code === 'string' ? body.code : '');
    if (code.length === 0) {
      throw new HttpError(400, '缺少配对码');
    }
    const entry = pairCodes.get(code);
    if (!entry || entry.expiresAt <= now()) {
      pairCodes.delete(code);
      throw new HttpError(403, '配对码无效或已过期');
    }
    const device = findDevice(entry.deviceId);
    pairCodes.delete(code);
    if (!device) {
      throw new HttpError(403, '设备不存在');
    }
    const rawName = typeof body.name === 'string' ? body.name.trim().slice(0, 40) : '';
    const name = rawName.length > 0 ? rawName : 'Android 手机';
    const phoneId = `p_${crypto.randomBytes(6).toString('hex')}`;
    const secret = crypto.randomBytes(32).toString('base64url');
    const phone: PhoneRecord = {
      id: phoneId,
      deviceId: device.id,
      name,
      tokenHash: sha256Hex(secret),
      createdAt: now(),
      lastSeenAt: now(),
      revokedAt: null,
    };
    state.phones.push(phone);
    persistNow();
    log('手机配对成功', { phoneId, deviceId: device.id, name });
    sendJson(res, 200, {
      token: `ph_${phoneId}.${secret}`,
      phone: { id: phoneId, name },
      device: { id: device.id, name: device.name },
    });
  };

  const handleProxy = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    pathname: string,
  ): Promise<void> => {
    if (method !== 'GET' && method !== 'POST') {
      throw new HttpError(405, '方法不允许');
    }
    const { device } = requirePhone(req);
    if (!isAllowedProxyPath(method, pathname)) {
      throw new HttpError(403, '该接口不允许通过中继访问');
    }
    let body = '';
    let contentType = '';
    if (method === 'POST') {
      const header = req.headers['content-type'];
      const rawType = Array.isArray(header) ? header[0] : header;
      if (typeof rawType !== 'string' || !/^application\/json\b/i.test(rawType)) {
        throw new HttpError(415, 'Content-Type 必须为 application/json');
      }
      contentType = 'application/json';
      body = await readBody(req, 512 * 1024);
      if (body.trim().length === 0) {
        body = '{}';
      } else {
        try {
          JSON.parse(body);
        } catch {
          throw new HttpError(400, '请求体不是合法 JSON');
        }
      }
    }
    if (!isOnline(device)) {
      throw new HttpError(503, '电脑端连接器离线，请确认电脑已开机并运行 AMC RemoteLink');
    }
    const runtime = getRuntime(device.id);
    if (runtime.queue.length >= MAX_QUEUED_REQUESTS) {
      throw new HttpError(429, '排队请求过多，请稍后再试');
    }
    const job: ProxyRequest = {
      id: `q_${crypto.randomBytes(8).toString('hex')}`,
      method: method as 'GET' | 'POST',
      path: pathname,
      contentType,
      body,
    };
    const timeoutMs =
      proxyRequestTimeoutKind(pathname) === 'long' ? longRequestTimeoutMs : requestTimeoutMs;
    const response = await new Promise<ProxyResponse | null>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        finish(null);
      }, timeoutMs);
      function finish(value: ProxyResponse | null): void {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        pendingJobs.delete(job.id);
        const index = runtime.queue.indexOf(job);
        if (index >= 0) {
          runtime.queue.splice(index, 1);
        }
        resolve(value);
      }
      pendingJobs.set(job.id, { deviceId: device.id, finish });
      res.once('close', () => {
        finish(null);
      });
      const waiter = runtime.waiters.shift();
      if (waiter) {
        waiter.deliver(job);
      } else {
        runtime.queue.push(job);
      }
    });
    if (response === null) {
      sendJson(res, 504, { error: '电脑端响应超时' });
      return;
    }
    if (res.writableEnded || res.destroyed) {
      return;
    }
    res.writeHead(response.status, {
      'Content-Type': sanitizeContentType(response.contentType),
      'Cache-Control': 'no-store',
      ...BASE_HEADERS,
    });
    res.end(response.body);
  };

  const handlePull = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    device: DeviceRecord,
  ): Promise<void> => {
    const body = await readJsonObject(req, 4096);
    const rawWait = typeof body.waitMs === 'number' && Number.isFinite(body.waitMs) ? body.waitMs : pullWaitMs;
    const waitMs = Math.max(1000, Math.min(pullWaitMs, Math.round(rawWait)));
    const runtime = getRuntime(device.id);
    markSeen(device);
    if (runtime.queue.length > 0) {
      const job = runtime.queue.shift()!;
      sendJson(res, 200, { request: job });
      return;
    }
    if (runtime.waiters.length >= MAX_WAITERS) {
      throw new HttpError(429, '长轮询连接过多');
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        complete(null);
      }, waitMs);
      const waiter: PullWaiter = {
        deliver: (job) => {
          complete(job);
        },
      };
      function complete(job: ProxyRequest | null): void {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        const index = runtime.waiters.indexOf(waiter);
        if (index >= 0) {
          runtime.waiters.splice(index, 1);
        }
        sendJson(res, 200, { request: job });
        resolve();
      }
      runtime.waiters.push(waiter);
      res.once('close', () => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        const index = runtime.waiters.indexOf(waiter);
        if (index >= 0) {
          runtime.waiters.splice(index, 1);
        }
        resolve();
      });
    });
  };

  const handleRelay = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    pathname: string,
  ): Promise<void> => {
    const device = requireDevice(req);
    const runtime = getRuntime(device.id);

    if (pathname === '/relay/pull' && method === 'POST') {
      await handlePull(req, res, device);
      return;
    }
    if (pathname === '/relay/response' && method === 'POST') {
      markSeen(device);
      const body = await readJsonObject(req, MAX_RESPONSE_BODY);
      if (
        typeof body.id !== 'string' ||
        typeof body.status !== 'number' ||
        !Number.isInteger(body.status) ||
        body.status < 100 ||
        body.status > 599 ||
        typeof body.body !== 'string' ||
        body.body.length > MAX_RESPONSE_BODY
      ) {
        throw new HttpError(400, '响应格式不正确');
      }
      const job = pendingJobs.get(body.id);
      if (!job || job.deviceId !== device.id) {
        throw new HttpError(404, '未找到对应请求（可能已超时）');
      }
      job.finish({ status: body.status, contentType: body.contentType as string | undefined, body: body.body });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/relay/events' && method === 'POST') {
      markSeen(device);
      const body = await readJsonObject(req, 1024 * 1024);
      const list = Array.isArray(body.events) ? body.events : null;
      if (!list || list.length > 100) {
        throw new HttpError(400, 'events 格式不正确');
      }
      const events: RelayEvent[] = [];
      for (const item of list) {
        if (
          typeof item !== 'object' ||
          item === null ||
          typeof (item as Record<string, unknown>).event !== 'string' ||
          typeof (item as Record<string, unknown>).data !== 'string'
        ) {
          throw new HttpError(400, 'events 格式不正确');
        }
        const event = (item as Record<string, unknown>).event as string;
        const data = (item as Record<string, unknown>).data as string;
        if (!/^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(event) || data.length > 1024 * 1024) {
          throw new HttpError(400, 'events 格式不正确');
        }
        events.push({ event, data });
      }
      let delivered = 0;
      for (const event of events) {
        delivered += broadcast(device.id, event.event, event.data);
      }
      sendJson(res, 200, { ok: true, delivered });
      return;
    }
    if (pathname === '/relay/heartbeat' && method === 'POST') {
      markSeen(device);
      sendJson(res, 200, { ok: true, time: now(), queued: runtime.queue.length });
      return;
    }
    if (pathname === '/relay/pair-code' && method === 'POST') {
      const body = await readJsonObject(req, 4096);
      const rawTtl = typeof body.ttlSeconds === 'number' && Number.isFinite(body.ttlSeconds) ? body.ttlSeconds : 0;
      const ttlMs = rawTtl > 0 ? Math.max(60_000, Math.min(600_000, rawTtl * 1000)) : Math.min(pairTtlMs, 600_000);
      const at = now();
      for (const [code, entry] of pairCodes) {
        if (entry.expiresAt <= at) {
          pairCodes.delete(code);
        }
      }
      let raw = generatePairCode();
      while (pairCodes.has(raw)) {
        raw = generatePairCode();
      }
      const expiresAt = at + ttlMs;
      pairCodes.set(raw, { deviceId: device.id, expiresAt });
      log('已生成手机配对码', { deviceId: device.id, expiresAt });
      sendJson(res, 200, { code: formatPairCode(raw), expiresAt, url: publicUrl, deviceId: device.id });
      return;
    }
    if (pathname === '/relay/phones' && method === 'GET') {
      sendJson(res, 200, {
        phones: state.phones.filter((item) => item.deviceId === device.id).map(publicPhone),
      });
      return;
    }
    if (pathname === '/relay/phones/revoke' && method === 'POST') {
      const body = await readJsonObject(req, 4096);
      if (typeof body.id !== 'string') {
        throw new HttpError(400, '缺少手机 id');
      }
      const phone = findPhone(body.id);
      if (!phone || phone.deviceId !== device.id) {
        throw new HttpError(404, '未找到该手机');
      }
      if (phone.revokedAt === null) {
        phone.revokedAt = now();
        persistNow();
      }
      closePhoneStreams(phone.id);
      log('已吊销手机配对', { phoneId: phone.id, deviceId: device.id });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/relay/status' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        time: now(),
        online: isOnline(device),
        queued: runtime.queue.length,
        phones: state.phones.filter((item) => item.deviceId === device.id && item.revokedAt === null).length,
      });
      return;
    }
    throw new HttpError(404, '未知的中继接口');
  };

  const handleAdmin = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    pathname: string,
  ): Promise<void> => {
    requireAdmin(req);
    if (pathname === '/admin/devices' && method === 'POST') {
      const body = await readJsonObject(req, MAX_ADMIN_BODY);
      const rawName = typeof body.name === 'string' ? body.name.trim().slice(0, 60) : '';
      const name = rawName.length > 0 ? rawName : '未命名设备';
      const id = `d_${crypto.randomBytes(6).toString('hex')}`;
      const secret = crypto.randomBytes(32).toString('base64url');
      const device: DeviceRecord = {
        id,
        name,
        secretHash: sha256Hex(secret),
        createdAt: now(),
        lastSeenAt: 0,
      };
      state.devices.push(device);
      persistNow();
      log('已创建设备', { deviceId: id, name });
      sendJson(res, 201, { device: publicDevice(device), credential: `dev_${id}.${secret}` });
      return;
    }
    if (pathname === '/admin/devices' && method === 'GET') {
      sendJson(res, 200, {
        devices: state.devices.map((device) => ({
          ...publicDevice(device),
          lastSeenAt: device.lastSeenAt,
          online: isOnline(device),
          phones: state.phones.filter((item) => item.deviceId === device.id && item.revokedAt === null).length,
        })),
      });
      return;
    }
    if (pathname === '/admin/devices/delete' && method === 'POST') {
      const body = await readJsonObject(req, MAX_ADMIN_BODY);
      const id = typeof body.id === 'string' ? body.id : '';
      const index = state.devices.findIndex((item) => item.id === id);
      if (index < 0) {
        throw new HttpError(404, '未找到该设备');
      }
      state.devices.splice(index, 1);
      state.phones = state.phones.filter((item) => item.deviceId !== id);
      persistNow();
      closeDeviceStreams(id);
      log('已删除设备', { deviceId: id });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/admin/status' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        time: now(),
        devices: state.devices.length,
        onlineDevices: state.devices.filter((item) => isOnline(item)).length,
        phones: state.phones.filter((item) => item.revokedAt === null).length,
      });
      return;
    }
    throw new HttpError(404, '未知的管理接口');
  };

  const handleEvents = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const { phone, device } = requirePhone(req);
    const runtime = getRuntime(device.id);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...BASE_HEADERS,
    });
    res.write('retry: 3000\n\n');
    const client: SseClient = { res, phoneId: phone.id };
    runtime.sse.add(client);
    writeSse(
      res,
      'hello',
      JSON.stringify({ online: isOnline(device), lastSeenAt: device.lastSeenAt, time: now() }),
    );
    res.on('close', () => {
      runtime.sse.delete(client);
    });
    log('手机已订阅事件流', { phoneId: phone.id, deviceId: device.id, sseClients: runtime.sse.size });
  };

  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true, service: 'amc-relay-gateway', time: now() });
        return;
      }
      if (pathname === '/admin' || pathname.startsWith('/admin/')) {
        await handleAdmin(req, res, method, pathname);
        return;
      }
      if (pathname.startsWith('/relay/')) {
        await handleRelay(req, res, method, pathname);
        return;
      }
      if (pathname === '/api/auth/pair' && method === 'POST') {
        await handlePair(req, res);
        return;
      }
      if (pathname === '/api/auth/me' && method === 'GET') {
        const { phone, device } = requirePhone(req);
        sendJson(res, 200, {
          phone: { id: phone.id, name: phone.name, createdAt: phone.createdAt },
          device: {
            id: device.id,
            name: device.name,
            online: isOnline(device),
            lastSeenAt: device.lastSeenAt,
          },
          gateway: { time: now(), url: publicUrl },
        });
        return;
      }
      if (pathname === '/api/auth/logout' && method === 'POST') {
        const { phone } = requirePhone(req);
        if (phone.revokedAt === null) {
          phone.revokedAt = now();
          persistNow();
        }
        closePhoneStreams(phone.id);
        log('手机主动退出配对', { phoneId: phone.id });
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname === '/api/events' && method === 'GET') {
        handleEvents(req, res);
        return;
      }
      if (pathname === '/api/relay/status' && method === 'GET') {
        const { device } = requirePhone(req);
        const runtime = getRuntime(device.id);
        sendJson(res, 200, {
          device: {
            id: device.id,
            name: device.name,
            online: isOnline(device),
            lastSeenAt: device.lastSeenAt,
          },
          queued: runtime.queue.length,
          pending: [...pendingJobs.values()].filter((job) => job.deviceId === device.id).length,
          sseClients: runtime.sse.size,
          time: now(),
        });
        return;
      }
      if (pathname.startsWith('/api/')) {
        await handleProxy(req, res, method, pathname);
        return;
      }
      sendJson(res, 404, { error: '未找到接口' });
    })().catch((error: unknown) => {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      log('请求处理失败', { error: error instanceof Error ? error.message : String(error) });
      sendJson(res, 500, { error: '内部错误' });
    });
  };

  const server = http.createServer((req, res) => {
    handler(req, res);
  });

  const heartbeatTimer = setInterval(() => {
    const at = now();
    for (const runtime of runtimes.values()) {
      for (const client of [...runtime.sse]) {
        if (!writeSse(client.res, 'heartbeat', JSON.stringify({ at }))) {
          runtime.sse.delete(client);
        }
      }
    }
  }, sseHeartbeatMs);
  heartbeatTimer.unref?.();

  const statusTimer = setInterval(() => {
    for (const device of state.devices) {
      const runtime = getRuntime(device.id);
      const online = isOnline(device);
      if (runtime.online !== online) {
        runtime.online = online;
        broadcastDeviceStatus(device, runtime);
        log(online ? '设备连接器上线' : '设备连接器离线', { deviceId: device.id });
      }
    }
  }, statusCheckMs);
  statusTimer.unref?.();

  const dirtyTimer = setInterval(() => {
    if (dirty) {
      persistNow();
    }
  }, 15_000);
  dirtyTimer.unref?.();

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    clearInterval(heartbeatTimer);
    clearInterval(statusTimer);
    clearInterval(dirtyTimer);
    for (const runtime of runtimes.values()) {
      for (const client of [...runtime.sse]) {
        try {
          client.res.end();
        } catch {
          // ignore
        }
      }
      runtime.sse.clear();
      for (const waiter of runtime.waiters.splice(0)) {
        waiter.deliver(null);
      }
    }
    for (const job of [...pendingJobs.values()]) {
      job.finish({ status: 503, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ error: '网关关闭' }) });
    }
    pendingJobs.clear();
    if (dirty) {
      persistNow();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  };

  const handle: GatewayHandle = {
    server,
    listen(port = 0, host = '127.0.0.1'): Promise<{ port: number; host: string }> {
      return new Promise((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address();
          if (address && typeof address === 'object') {
            resolve({ port: address.port, host: address.address });
          } else {
            resolve({ port, host });
          }
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    close,
  };
  return handle;
}
