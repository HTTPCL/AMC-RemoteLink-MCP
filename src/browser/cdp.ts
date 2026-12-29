import fs from 'node:fs';
import path from 'node:path';

export interface CdpEndpoint {
  port: number;
  path: string;
}

export interface CdpSocket {
  send(text: string): void;
  close(): void;
}

export interface CdpSocketHandlers {
  onMessage(text: string): void;
  onClose(reason: string): void;
}

export type CdpTransport = (
  url: string,
  timeoutMs: number,
  handlers: CdpSocketHandlers,
) => Promise<CdpSocket>;

export interface BrowserDirCandidate {
  label: string;
  dir: string;
}

const DEFAULT_CALL_TIMEOUT_MS = 30_000;
/** 首连时 Edge 会弹「允许外部应用控制此浏览器」确认框，超时得给人留出点击时间。 */
const DEFAULT_CONNECT_TIMEOUT_MS = 45_000;

/** 未配置 userDataDir 时，daemon 按此顺序探测 DevToolsActivePort（Edge 优先）。 */
export function defaultBrowserDirs(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): BrowserDirCandidate[] {
  const home = env.HOME ?? env.USERPROFILE ?? '';
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim() || (home ? path.join(home, 'AppData', 'Local') : '');
    if (!local) {
      return [];
    }
    return [
      { label: 'Edge', dir: path.join(local, 'Microsoft', 'Edge', 'User Data') },
      { label: 'Chrome', dir: path.join(local, 'Google', 'Chrome', 'User Data') },
    ];
  }
  if (platform === 'darwin') {
    return [
      { label: 'Edge', dir: path.join(home, 'Library', 'Application Support', 'Microsoft Edge') },
      { label: 'Chrome', dir: path.join(home, 'Library', 'Application Support', 'Google', 'Chrome') },
    ];
  }
  return [
    { label: 'Edge', dir: path.join(home, '.config', 'microsoft-edge') },
    { label: 'Chrome', dir: path.join(home, '.config', 'google-chrome') },
  ];
}

export function devToolsActivePortFile(userDataDir: string): string {
  return path.join(userDataDir, 'DevToolsActivePort');
}

export function readDevToolsActivePort(file: string): CdpEndpoint {
  if (!fs.existsSync(file)) {
    throw new Error(
      `未找到 DevToolsActivePort（${file}）。请在浏览器地址栏打开 edge://inspect/#remote-debugging（Chrome 是 chrome://inspect/#remote-debugging），勾选「Allow remote debugging for this browser instance」，并允许浏览器弹出的远程调试确认。`,
    );
  }
  const text = fs.readFileSync(file, 'utf8');
  const [portLine, pathLine] = text.split(/\r?\n/);
  const port = Number(String(portLine ?? '').trim());
  const wsPath = String(pathLine ?? '').trim();
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`DevToolsActivePort 端口非法：${portLine}`);
  }
  if (!wsPath.startsWith('/')) {
    throw new Error(`DevToolsActivePort 路径非法：${pathLine}`);
  }
  return { port, path: wsPath };
}

function webSocketCtor(): (new (url: string) => unknown) | undefined {
  const value = (globalThis as Record<string, unknown>).WebSocket;
  return typeof value === 'function' ? (value as new (url: string) => unknown) : undefined;
}

interface LooseWebSocket {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown; message?: string }) => void): void;
}

/** Node 22+ 内置 WebSocket，无需任何第三方依赖。 */
export const websocketTransport: CdpTransport = (url, timeoutMs, handlers) => {
  const Ctor = webSocketCtor();
  if (!Ctor) {
    return Promise.reject(
      new Error('当前 Node 运行时没有全局 WebSocket（浏览器控制需要 Node 22 及以上）'),
    );
  }
  return new Promise<CdpSocket>((resolve, reject) => {
    let settled = false;
    let raw: unknown;
    try {
      raw = new Ctor(url);
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const socket = raw as LooseWebSocket;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        socket.close();
      } catch {
        // 忽略：关闭失败不影响超时结论
      }
      reject(
        new Error(
          `连接浏览器调试端口超时（${timeoutMs}ms）——若 Edge 弹出了「允许外部应用完全控制此浏览器」的确认框，请点「允许」后重试`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();
    const fail = (message: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(new Error(message));
    };
    const win = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        send: (text: string) => {
          socket.send(text);
        },
        close: () => {
          try {
            socket.close();
          } catch {
            // 忽略重复关闭
          }
        },
      });
    };
    socket.addEventListener('open', win);
    socket.addEventListener('message', (event) => {
      const data = (event as { data?: unknown }).data;
      if (typeof data === 'string') {
        handlers.onMessage(data);
      }
    });
    socket.addEventListener('error', (event) => {
      const detail = String((event as { message?: unknown }).message ?? 'WebSocket 错误');
      handlers.onClose(`浏览器调试连接错误：${detail}`);
      fail(`无法连接浏览器调试端口：${detail}`);
    });
    socket.addEventListener('close', () => {
      handlers.onClose('浏览器已关闭调试连接（可能在 edge://inspect 里撤了授权或浏览器退出）');
      fail('浏览器已关闭调试连接');
    });
    if (socket.readyState === 1) {
      win();
    }
  });
};

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const CONNECTION_MARKERS = [
  '连接已关闭',
  '连接已重置',
  'daemon 正在退出',
  '发送 CDP 命令失败',
  '无法连接浏览器调试端口',
  '已关闭调试连接',
  '调试连接错误',
  'WebSocket',
];

export function isConnectionError(error: unknown): boolean {
  const message = messageOf(error);
  return CONNECTION_MARKERS.some((marker) => message.includes(marker));
}

/** 连接尝试的旁路钩子：在 WS 升级发起前启动，结束（成功/失败/取消）后由调用方 cancel。 */
export interface ConnectGuardHandle {
  cancel(): void;
}

export type ConnectGuard = (endpoint: CdpEndpoint) => ConnectGuardHandle | undefined;

export interface CdpClientOptions {
  /**
   * 每次新建连接时解析入口（浏览器重启后端口与路径都会变）。
   * 托管模式下这里要拉进程并轮询端口，所以允许返回 Promise。
   */
  resolveEndpoint: () => CdpEndpoint | Promise<CdpEndpoint>;
  transport?: CdpTransport;
  callTimeoutMs?: number;
  connectTimeoutMs?: number;
  /**
   * attach 模式下浏览器会弹「允许外部应用完全控制此浏览器」，CDP 自己点不到它；
   * 钩子用来在升级发起的同时起一个系统级监听（见 browser/consent.ts）。
   */
  connectGuard?: ConnectGuard;
  log?: (message: string) => void;
}

export class CdpClient {
  private readonly transport: CdpTransport;
  private readonly callTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly log: (message: string) => void;
  private socket: CdpSocket | null = null;
  private connecting: Promise<CdpSocket> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private generation = 0;

  constructor(private readonly options: CdpClientOptions) {
    this.transport = options.transport ?? websocketTransport;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.log = options.log ?? (() => {});
  }

  get connected(): boolean {
    return this.socket !== null;
  }

  /** 每次成功建立连接自增；controller 用它判断会话缓存是否失效。 */
  get currentGeneration(): number {
    return this.generation;
  }

  private async openSocket(): Promise<CdpSocket> {
    const endpoint = await this.options.resolveEndpoint();
    const url = `ws://127.0.0.1:${endpoint.port}${endpoint.path}`;
    // transport 可能在 promise 还没 resolve 之前就派发 error/close（例如浏览器侧拒绝连接）。
    // 此时直接引用 openSocket 里 await 出来的 socket 会踩中 TDZ，未捕获异常会把 daemon 整个带崩，
    // 所以用 opened 作为「连接是否真的建立过」的闸门。
    let opened: CdpSocket | null = null;
    // 授权气泡是在 WS 升级请求到达浏览器之后才出现的，所以监听必须先起、且不能挡住连接。
    const guard = this.options.connectGuard?.(endpoint);
    let socket: CdpSocket;
    try {
      socket = await this.transport(url, this.connectTimeoutMs, {
        onMessage: (text: string) => {
          try {
            this.handleText(text);
          } catch (error) {
            this.log(`处理 CDP 消息失败：${messageOf(error)}`);
          }
        },
        onClose: (reason: string) => {
          if (opened === null) {
            return;
          }
          if (this.socket === opened) {
            this.dropSocket(reason);
          }
        },
      });
    } finally {
      guard?.cancel();
    }
    opened = socket;
    this.generation += 1;
    this.socket = socket;
    return socket;
  }

  private async ensureSocket(): Promise<CdpSocket> {
    if (this.socket !== null) {
      return this.socket;
    }
    if (this.connecting === null) {
      const attempt = this.openSocket().finally(() => {
        this.connecting = null;
      });
      this.connecting = attempt;
      attempt.catch(() => {});
    }
    return await this.connecting;
  }

  private dropSocket(reason: string): void {
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    const error = new Error(reason);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  /** 发送 CDP 命令；连接类错误自动重连一次。 */
  async call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.sendOnce<T>(method, params, sessionId, timeoutMs);
      } catch (error) {
        if (!isConnectionError(error) || attempt === 1) {
          throw error;
        }
        this.log(`CDP 连接失效，重连后重试一次：${messageOf(error)}`);
      }
    }
    throw new Error('CDP 调用失败');
  }

  private async sendOnce<T>(
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined,
    timeoutMs: number | undefined,
  ): Promise<T> {
    const socket = await this.ensureSocket();
    const id = this.nextId;
    this.nextId += 1;
    // CDP 信封只允许 id/method/sessionId/params 四个键，参数必须嵌在 params 里，
    // 浏览器会直接拒绝多带其它字段的消息。
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId !== undefined) {
      payload.sessionId = sessionId;
    }
    const budget = timeoutMs ?? this.callTimeoutMs;
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) {
          return;
        }
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时（${budget}ms）`));
      }, budget);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        method,
      });
      try {
        socket.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`发送 CDP 命令失败：${messageOf(error)}`));
      }
    });
  }

  /** 解析 CDP 响应（事件消息忽略）。 */
  handleText(text: string): void {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      this.log('忽略非法 JSON 的 CDP 消息');
      return;
    }
    if (!isPlainObject(message) || typeof message.id !== 'number') {
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) {
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error !== undefined) {
      const error = isPlainObject(message.error) ? message.error : {};
      const detail = typeof error.message === 'string' ? error.message : JSON.stringify(error);
      entry.reject(new Error(`CDP ${entry.method} 失败：${detail}`));
      return;
    }
    entry.resolve(message.result);
  }

  async reset(reason: string): Promise<void> {
    this.dropSocket(reason);
  }

  async dispose(): Promise<void> {
    await this.reset('daemon 正在退出');
  }
}
