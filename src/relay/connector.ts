import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Logger } from '../log/logger.js';
import { nullLogger } from '../log/logger.js';
import {
  drainSseBuffer,
  isAllowedProxyPath,
  proxyRequestTimeoutKind,
  type ProxyRequest,
  type ProxyResponse,
  type RelayEvent,
} from './protocol.js';

export const RELAY_CONFIG_FILE = 'relay.json';

export interface RelayConfig {
  url: string;
  credential: string;
  enabled?: boolean;
}

export class RelayHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+/i.test(trimmed)) {
    throw new Error('中继地址必须以 http:// 或 https:// 开头');
  }
  return trimmed;
}

function validateConfig(raw: unknown): RelayConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('中继配置格式不正确');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.url !== 'string' || typeof obj.credential !== 'string') {
    throw new Error('中继配置缺少 url 或 credential');
  }
  const url = normalizeUrl(obj.url);
  const credential = obj.credential.trim();
  if (!/^dev_[A-Za-z0-9_]+\.[A-Za-z0-9_-]+$/.test(credential)) {
    throw new Error('设备凭据格式不正确（应形如 dev_<设备id>.<密钥>）');
  }
  return {
    url,
    credential,
    enabled: obj.enabled === false ? false : true,
  };
}

export function readRelayConfig(dir: string): RelayConfig | null {
  const file = path.join(dir, RELAY_CONFIG_FILE);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  try {
    return validateConfig(parsed);
  } catch {
    return null;
  }
}

export function writeRelayConfig(dir: string, config: RelayConfig): RelayConfig {
  const normalized = validateConfig(config);
  const file = path.join(dir, RELAY_CONFIG_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows 上忽略
  }
  return normalized;
}

export function disableRelayConfig(dir: string): boolean {
  const current = readRelayConfig(dir);
  if (!current) {
    return false;
  }
  writeRelayConfig(dir, { ...current, enabled: false });
  return true;
}

export function maskCredential(credential: string): string {
  const dot = credential.indexOf('.');
  if (dot < 0) {
    return '***';
  }
  return `${credential.slice(0, dot + 1)}***`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function linkSignal(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error('请求超时'));
  }, timeoutMs);
  const onAbort = (): void => {
    controller.abort(external?.reason);
  };
  if (external) {
    if (external.aborted) {
      onAbort();
    } else {
      external.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class GatewayClient {
  private readonly baseUrl: string;

  constructor(
    config: { url: string; credential: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = normalizeUrl(config.url);
    this.credential = config.credential;
  }

  private readonly credential: string;

  private async request(
    method: 'GET' | 'POST',
    pathname: string,
    body: unknown,
    timeoutMs: number,
    external?: AbortSignal,
  ): Promise<{ status: number; text: string }> {
    const { signal, cleanup } = linkSignal(timeoutMs, external);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.credential}`,
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
        signal,
      });
      const text = await response.text();
      return { status: response.status, text };
    } finally {
      cleanup();
    }
  }

  private async requestJson<T>(
    method: 'GET' | 'POST',
    pathname: string,
    body: unknown,
    timeoutMs = 15_000,
    external?: AbortSignal,
  ): Promise<T> {
    const { status, text } = await this.request(method, pathname, body, timeoutMs, external);
    let data: unknown = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (status < 200 || status >= 300) {
      const detail =
        typeof (data as { error?: unknown } | null)?.error === 'string'
          ? (data as { error: string }).error
          : `HTTP ${status}`;
      throw new RelayHttpError(status, detail);
    }
    return data as T;
  }

  async pull(waitMs = 25_000, external?: AbortSignal): Promise<ProxyRequest | null> {
    const data = await this.requestJson<{ request?: ProxyRequest | null }>(
      'POST',
      '/relay/pull',
      { waitMs },
      waitMs + 15_000,
      external,
    );
    return data?.request ?? null;
  }

  async respond(id: string, response: ProxyResponse): Promise<void> {
    await this.requestJson('POST', '/relay/response', {
      id,
      status: response.status,
      contentType: response.contentType,
      body: response.body,
    }, 30_000);
  }

  async emitEvents(events: RelayEvent[]): Promise<void> {
    await this.requestJson('POST', '/relay/events', { events }, 15_000);
  }

  async heartbeat(): Promise<{ ok: boolean; time: number; queued: number }> {
    return this.requestJson('POST', '/relay/heartbeat', {}, 10_000);
  }

  async createPairCode(ttlSeconds?: number): Promise<{
    code: string;
    expiresAt: number;
    url: string;
    deviceId: string;
  }> {
    return this.requestJson('POST', '/relay/pair-code', ttlSeconds ? { ttlSeconds } : {}, 10_000);
  }

  async listPhones(): Promise<Array<Record<string, unknown>>> {
    const data = await this.requestJson<{ phones?: Array<Record<string, unknown>> }>(
      'GET',
      '/relay/phones',
      undefined,
      10_000,
    );
    return Array.isArray(data?.phones) ? data.phones : [];
  }

  async revokePhone(id: string): Promise<void> {
    await this.requestJson('POST', '/relay/phones/revoke', { id }, 10_000);
  }

  async status(): Promise<{
    ok: boolean;
    time: number;
    online: boolean;
    queued: number;
    phones: number;
  }> {
    return this.requestJson('GET', '/relay/status', undefined, 10_000);
  }
}

export async function forwardToLocalDaemon(opts: {
  port: number;
  key: string;
  request: ProxyRequest;
  fetchImpl?: typeof fetch;
}): Promise<ProxyResponse> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const { port, key, request } = opts;
  if (!isAllowedProxyPath(request.method, request.path)) {
    return {
      status: 403,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ error: '该接口不允许通过中继访问' }),
    };
  }
  const headers: Record<string, string> = { Cookie: `amc=${key}` };
  if (request.method === 'POST') {
    headers['Content-Type'] = 'application/json';
    headers['X-AMC'] = '1';
  }
  const timeoutMs = proxyRequestTimeoutKind(request.path) === 'long' ? 320_000 : 90_000;
  const { signal, cleanup } = linkSignal(timeoutMs);
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}${request.path}`, {
      method: request.method,
      headers,
      body: request.method === 'POST' ? request.body : undefined,
      signal,
    });
    const text = await response.text();
    return {
      status: response.status,
      contentType: response.headers.get('content-type') ?? 'application/json; charset=utf-8',
      body: text,
    };
  } catch (error) {
    return {
      status: 502,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ error: `电脑端转发失败：${errorMessage(error)}` }),
    };
  } finally {
    cleanup();
  }
}

export interface RelayConnectorOptions {
  config: RelayConfig;
  port: number;
  dir: string;
  getKey: () => string;
  log?: Logger;
  fetchImpl?: typeof fetch;
  workers?: number;
  pullWaitMs?: number;
}

export class RelayConnector {
  private readonly client: GatewayClient;
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly workers: number;
  private readonly pullWaitMs: number;
  private readonly abort = new AbortController();
  private readonly loops: Promise<void>[] = [];
  private started = false;
  private stopped = false;
  private connected = false;
  private lastWarnAt = 0;

  constructor(private readonly options: RelayConnectorOptions) {
    this.client = new GatewayClient(options.config, options.fetchImpl ?? fetch);
    this.log = options.log ?? nullLogger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.workers = Math.max(1, Math.min(6, options.workers ?? 3));
    this.pullWaitMs = options.pullWaitMs ?? 25_000;
  }

  isStarted(): boolean {
    return this.started && !this.stopped;
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    for (let i = 0; i < this.workers; i += 1) {
      this.loops.push(this.pullLoop());
    }
    this.loops.push(this.heartbeatLoop());
    this.loops.push(this.sseLoop());
    this.log.info('手机中继连接器已启动', { url: this.options.config.url, workers: this.workers });
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.abort.abort();
    await Promise.allSettled(this.loops);
    this.log.info('手机中继连接器已停止');
  }

  private markConnected(): void {
    if (!this.connected) {
      this.connected = true;
      this.log.info('已连接到手机中继网关', { url: this.options.config.url });
    }
  }

  private markDisconnected(error: unknown): void {
    if (this.connected) {
      this.connected = false;
      this.log.warn('手机中继网关连接断开，正在重试', { error: errorMessage(error) });
      return;
    }
    const at = Date.now();
    if (at - this.lastWarnAt >= 60_000) {
      this.lastWarnAt = at;
      this.log.warn('手机中继网关不可用，稍后重试', { error: errorMessage(error) });
    }
  }

  private async pullLoop(): Promise<void> {
    let backoff = 1000;
    while (!this.stopped) {
      try {
        const request = await this.client.pull(this.pullWaitMs, this.abort.signal);
        backoff = 1000;
        this.markConnected();
        if (request) {
          await this.handleRequest(request);
        }
      } catch (error) {
        if (this.stopped) {
          break;
        }
        this.markDisconnected(error);
        await sleep(backoff, this.abort.signal);
        backoff = Math.min(10_000, backoff * 2);
      }
    }
  }

  private async heartbeatLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.client.heartbeat();
        this.markConnected();
      } catch (error) {
        if (this.stopped) {
          break;
        }
        this.markDisconnected(error);
      }
      await sleep(15_000, this.abort.signal);
    }
  }

  private async handleRequest(request: ProxyRequest): Promise<void> {
    if (
      typeof request !== 'object' ||
      request === null ||
      typeof request.id !== 'string' ||
      (request.method !== 'GET' && request.method !== 'POST') ||
      typeof request.path !== 'string'
    ) {
      return;
    }
    const startedAt = Date.now();
    let response: ProxyResponse;
    try {
      response = await forwardToLocalDaemon({
        port: this.options.port,
        key: this.options.getKey(),
        request,
        fetchImpl: this.fetchImpl,
      });
    } catch (error) {
      response = {
        status: 500,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: `电脑端处理失败：${errorMessage(error)}` }),
      };
    }
    try {
      await this.client.respond(request.id, response);
      this.log.debug('已回传中继请求', {
        method: request.method,
        path: request.path,
        status: response.status,
        ms: Date.now() - startedAt,
      });
    } catch (error) {
      this.log.debug('回传中继响应失败', { id: request.id, error: errorMessage(error) });
    }
  }

  private async sseLoop(): Promise<void> {
    let backoff = 1500;
    while (!this.stopped) {
      try {
        const key = this.options.getKey();
        const tokenResponse = await this.fetchImpl(`http://127.0.0.1:${this.options.port}/api/sse-token`, {
          method: 'POST',
          headers: {
            Cookie: `amc=${key}`,
            'X-AMC': '1',
            'Content-Type': 'application/json',
          },
          body: '{}',
          signal: this.abort.signal,
        });
        if (!tokenResponse.ok) {
          throw new Error(`获取事件令牌失败：HTTP ${tokenResponse.status}`);
        }
        const tokenData = (await tokenResponse.json()) as { token?: unknown };
        if (typeof tokenData?.token !== 'string') {
          throw new Error('事件令牌缺失');
        }
        const response = await this.fetchImpl(
          `http://127.0.0.1:${this.options.port}/events?token=${encodeURIComponent(tokenData.token)}`,
          {
            headers: { Cookie: `amc=${key}`, Accept: 'text/event-stream' },
            signal: this.abort.signal,
          },
        );
        if (!response.ok || !response.body) {
          throw new Error(`连接本机事件流失败：HTTP ${response.status}`);
        }
        backoff = 1500;
        this.log.debug('已连接本机审批台事件流');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const { events, rest } = drainSseBuffer(buffer);
          buffer = rest;
          for (const event of events) {
            if (event.event === 'heartbeat') {
              continue;
            }
            void this.client.emitEvents([{ event: event.event, data: event.data }]).catch((error: unknown) => {
              this.log.debug('推送审批台事件到网关失败', { error: errorMessage(error) });
            });
          }
        }
      } catch (error) {
        if (this.stopped) {
          break;
        }
        this.log.debug('本机事件流中断，准备重连', { error: errorMessage(error) });
      }
      await sleep(backoff, this.abort.signal);
      backoff = Math.min(10_000, Math.round(backoff * 1.6));
    }
  }
}
