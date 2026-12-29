import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { devToolsActivePortFile, readDevToolsActivePort, type CdpEndpoint } from './cdp.js';

/**
 * 托管模式：由 daemon 自己拉起一个独立的浏览器实例。
 *
 * 为什么要这么做：日常使用的 Edge/Chrome 对**每一条** CDP 连接都会弹「允许外部应用
 * 完全控制此浏览器」确认框（Chrome/Edge 144+ 的行为，且无法持久化授权），
 * 于是每次 daemon 重连都要人点一次。自己拉起的实例把调试端口写在独立 profile 里，
 * 连接时不弹任何框，审批闸门完全收敛到 RemoteLink 审批台。
 *
 * 代价：托管实例用的是独立 profile，日常浏览器的登录态不再复用，需要在那个窗口里
 * 重新登录一次（登录态会留在 profile 里，之后一直可用）。
 */

/** 实测必须用 `--remote-debugging-port=0`：固定端口会 LISTENING 但不写 DevToolsActivePort，也不回 WS 握手。 */
export const MANAGED_FLAGS = [
  '--remote-debugging-port=0',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-sync',
  '--no-service-autorun',
] as const;

export const MANAGED_START_URL = 'about:blank';
export const MANAGED_PROFILE_DIR_NAME = 'browser-profile';

const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 800;
const DEFAULT_POLL_MS = 200;
/** 子进程退出后，再给它一点时间确认「确实是别人占用了 profile」而不是单纯启动慢。 */
const EARLY_EXIT_GRACE_MS = 3_000;

export interface ManagedLaunch {
  executable: string;
  args: string[];
}

export interface ManagedProcessHandle {
  readonly pid: number | null;
  /** 进程退出码；无法判定（例如 spawn 自身报错）时为 null。 */
  readonly exited: Promise<number | null>;
}

export type ManagedSpawner = (launch: ManagedLaunch) => ManagedProcessHandle;

export interface ManagedBrowserOptions {
  profileDir: string;
  /** browser.managedExecutable 的绝对路径覆盖。 */
  executableOverride?: string;
  /** 返回候选可执行文件路径（测试注入；默认按系统安装位置探测）。 */
  candidates?: () => string[];
  spawn?: ManagedSpawner;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  startTimeoutMs?: number;
  probeTimeoutMs?: number;
  pollMs?: number;
}

export interface ManagedDescription {
  /** 本 daemon 进程拉起的实例 pid；没有拉起过则为 null。 */
  pid: number | null;
  executable: string | null;
  profileDir: string;
  /** 是否由本 daemon 拉起（false = 只连上了一个已经跑着的托管实例）。 */
  spawnedByDaemon: boolean;
}

export function defaultManagedCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === 'win32') {
    const pf = env.ProgramFiles?.trim() || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)']?.trim() || 'C:\\Program Files (x86)';
    // Edge 在 64 位系统上装在 Program Files (x86)，优先它；再退到 Chrome。
    return [
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ];
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  return [
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** TCP 可达性探针：DevToolsActivePort 里的端口可能是浏览器退出后留下的陈旧值。 */
export function portReachable(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (value: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => done(true));
    socket.on('timeout', () => done(false));
    socket.on('error', () => done(false));
  });
}

const defaultSpawner: ManagedSpawner = (launch) => {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(launch.executable, launch.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch (error) {
    return { pid: null, exited: Promise.resolve(null) };
  }
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(typeof code === 'number' ? code : null));
    child.once('error', () => resolve(null));
  });
  child.unref();
  return { pid: typeof child.pid === 'number' ? child.pid : null, exited };
};

export class ManagedBrowser {
  private readonly profileDir: string;
  private readonly executableOverride: string;
  private readonly candidates: () => string[];
  private readonly spawnFn: ManagedSpawner;
  private readonly now: () => number;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  private readonly startTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly pollMs: number;
  private pid: number | null = null;
  private usedExecutable: string | null = null;
  private starting: Promise<CdpEndpoint> | null = null;

  constructor(options: ManagedBrowserOptions) {
    this.profileDir = options.profileDir;
    this.executableOverride = (options.executableOverride ?? '').trim();
    this.candidates = options.candidates ?? (() => defaultManagedCandidates());
    this.spawnFn = options.spawn ?? defaultSpawner;
    this.now = options.now ?? Date.now;
    this.delay = options.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.log = options.log ?? (() => {});
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  }

  get dir(): string {
    return this.profileDir;
  }

  describe(): ManagedDescription {
    return {
      pid: this.pid,
      executable: this.usedExecutable,
      profileDir: this.profileDir,
      spawnedByDaemon: this.pid !== null,
    };
  }

  /** 只探测，不启动：文件存在且端口真的有人 listen 才算活着。 */
  async probe(): Promise<CdpEndpoint | null> {
    const file = devToolsActivePortFile(this.profileDir);
    if (!fs.existsSync(file)) {
      return null;
    }
    let endpoint: CdpEndpoint;
    try {
      endpoint = readDevToolsActivePort(file);
    } catch (error) {
      this.log(`托管浏览器 DevToolsActivePort 读取失败：${messageOf(error)}`);
      return null;
    }
    if (endpoint.port === 0) {
      return null;
    }
    return (await portReachable(endpoint.port, this.probeTimeoutMs)) ? endpoint : null;
  }

  /** 拿到可用的调试入口；实例没在跑就拉起来。并发调用共享同一次启动。 */
  async ensure(): Promise<CdpEndpoint> {
    const live = await this.probe();
    if (live !== null) {
      return live;
    }
    if (this.starting === null) {
      const attempt = this.launchAndProbe().finally(() => {
        this.starting = null;
      });
      this.starting = attempt;
      attempt.catch(() => {});
    }
    return await this.starting;
  }

  private executableChoices(): string[] {
    if (this.executableOverride.length > 0) {
      return [this.executableOverride];
    }
    return this.candidates();
  }

  /** 供设置页/状态展示：确认覆盖路径是否真的存在。 */
  resolveExecutablePath(): string {
    for (const candidate of this.executableChoices()) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return '';
  }

  private async launchAndProbe(): Promise<CdpEndpoint> {
    const choices = this.executableChoices();
    let executable = '';
    for (const candidate of choices) {
      if (fs.existsSync(candidate)) {
        executable = candidate;
        break;
      }
    }
    if (executable === '') {
      throw new Error(
        this.executableOverride.length > 0
          ? `browser.managedExecutable 指向的文件不存在：${this.executableOverride}`
          : `没有找到可用的浏览器可执行文件。已尝试：\n${choices.join(
              '\n',
            )}\n请在审批台设置里把 browser.managedExecutable 指到 msedge.exe / chrome.exe 的完整路径。`,
      );
    }
    fs.mkdirSync(this.profileDir, { recursive: true });
    const args = [`--user-data-dir=${this.profileDir}`, ...MANAGED_FLAGS, MANAGED_START_URL];
    let exitCode: number | null = null;
    let exited = false;
    const handle = this.spawnFn({ executable, args });
    void handle.exited.then((code) => {
      exited = true;
      exitCode = code;
    });
    this.pid = handle.pid;
    this.usedExecutable = executable;
    const startedAt = this.now();
    const deadline = startedAt + this.startTimeoutMs;
    for (;;) {
      const live = await this.probe();
      if (live !== null) {
        return live;
      }
      if (exited && this.now() >= startedAt + EARLY_EXIT_GRACE_MS) {
        throw new Error(
          `托管浏览器进程已退出${exitCode === null ? '' : `（退出码 ${exitCode}）`
          }，而 ${devToolsActivePortFile(this.profileDir)} 始终没有出现。` +
            '多半是同一个 profile 已经有一个没开调试端口的实例在跑：请在任务管理器里结束全部 msedge.exe / chrome.exe 后重试' +
            `，或删除目录 ${this.profileDir}（会丢失托管登录态）让 daemon 重新拉起。`,
        );
      }
      if (this.now() >= deadline) {
        throw new Error(
          `等待托管浏览器写出 DevToolsActivePort 超时（${this.startTimeoutMs}ms）。` +
            `可执行文件：${executable}；profile：${this.profileDir}。` +
            '可以在设置里改 browser.managedExecutable 指定另一个浏览器。',
        );
      }
      await this.delay(this.pollMs);
    }
  }
}
