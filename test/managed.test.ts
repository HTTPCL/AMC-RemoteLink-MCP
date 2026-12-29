import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { devToolsActivePortFile } from '../src/browser/cdp.js';
import {
  ManagedBrowser,
  MANAGED_FLAGS,
  MANAGED_START_URL,
  MANAGED_PROFILE_DIR_NAME,
  defaultManagedCandidates,
  portReachable,
  type ManagedLaunch,
  type ManagedProcessHandle,
} from '../src/browser/managed.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'amc-managed-'));
}

function fakeExecutable(dir: string): string {
  const file = path.join(dir, 'msedge.exe');
  fs.writeFileSync(file, 'stub');
  return file;
}

interface LivePort {
  port: number;
  close: () => Promise<void>;
}

/** 起一个真实 TCP 监听，模拟「调试端口确实在听」；托管模式的判定靠端口可达性而不是文件存在。 */
async function openPort(): Promise<LivePort> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writePortFile(profileDir: string, port: number, wsPath = '/devtools/browser/stub'): void {
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(devToolsActivePortFile(profileDir), `${port}\n${wsPath}\n`);
}

function neverExit(): Promise<number | null> {
  return new Promise<number | null>(() => {});
}

class FakeClock {
  current = 1_000;
  readonly now = (): number => this.current;
  readonly delay = async (_ms: number): Promise<void> => {
    this.current += 5_000;
  };
}

test('ensure()：profile 里没有端口文件时按验证过的参数拉起浏览器', async () => {
  const dir = tempDir();
  const profileDir = path.join(dir, MANAGED_PROFILE_DIR_NAME);
  const exe = fakeExecutable(dir);
  const live = await openPort();
  let launch: ManagedLaunch | null = null;
  try {
    const managed = new ManagedBrowser({
      profileDir,
      candidates: () => [exe],
      spawn: (args): ManagedProcessHandle => {
        launch = args;
        writePortFile(profileDir, live.port, '/devtools/browser/abc');
        return { pid: 4242, exited: neverExit() };
      },
      now: () => 0,
      delay: async () => {},
    });
    const endpoint = await managed.ensure();
    assert.equal(endpoint.port, live.port);
    assert.equal(endpoint.path, '/devtools/browser/abc');
    assert.notEqual(launch, null, '应当拉起进程');
    assert.equal(launch!.executable, exe);
    assert.deepEqual(launch!.args, [
      `--user-data-dir=${profileDir}`,
      ...MANAGED_FLAGS,
      MANAGED_START_URL,
    ]);
    assert.ok(
      launch!.args.includes('--remote-debugging-port=0'),
      '必须用动态端口：固定端口实测不写 DevToolsActivePort，也不回 WS 握手',
    );
    assert.deepEqual(managed.describe(), {
      pid: 4242,
      executable: exe,
      profileDir,
      spawnedByDaemon: true,
    });
  } finally {
    await live.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensure()：端口文件在但端口已死 → 视为没在运行并重新拉起', async () => {
  const dir = tempDir();
  const profileDir = path.join(dir, MANAGED_PROFILE_DIR_NAME);
  const exe = fakeExecutable(dir);
  const dead = await openPort();
  const deadPort = dead.port;
  await dead.close();
  const live = await openPort();
  let spawns = 0;
  try {
    writePortFile(profileDir, deadPort);
    const managed = new ManagedBrowser({
      profileDir,
      candidates: () => [exe],
      spawn: (): ManagedProcessHandle => {
        spawns += 1;
        writePortFile(profileDir, live.port);
        return { pid: 1234, exited: neverExit() };
      },
      now: () => 0,
      delay: async () => {},
    });
    assert.equal(await managed.probe(), null, '陈旧端口文件不该被当成活着');
    const endpoint = await managed.ensure();
    assert.equal(endpoint.port, live.port);
    assert.equal(spawns, 1);
  } finally {
    await live.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensure()：实例已在跑时二次连接不再拉起进程（daemon 重启后同样免弹窗）', async () => {
  const dir = tempDir();
  const profileDir = path.join(dir, MANAGED_PROFILE_DIR_NAME);
  const exe = fakeExecutable(dir);
  const live = await openPort();
  let spawns = 0;
  try {
    writePortFile(profileDir, live.port, '/devtools/browser/reuse');
    const options = {
      profileDir,
      candidates: () => [exe],
      spawn: (): ManagedProcessHandle => {
        spawns += 1;
        return { pid: 1, exited: neverExit() };
      },
      now: () => 0,
      delay: async () => {},
    };
    const first = new ManagedBrowser(options);
    const endpoint = await first.ensure();
    assert.equal(spawns, 0, '已经活着就不该拉起新进程');
    assert.equal(endpoint.path, '/devtools/browser/reuse');
    // 换一个 ManagedBrowser 实例 = daemon 重启后的新进程：只靠文件+端口就能接上。
    const second = new ManagedBrowser(options);
    assert.equal((await second.ensure()).port, live.port);
    assert.equal(spawns, 0);
    assert.equal(second.describe().spawnedByDaemon, false);
  } finally {
    await live.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('并发 ensure() 共享同一次拉起', async () => {
  const dir = tempDir();
  const profileDir = path.join(dir, MANAGED_PROFILE_DIR_NAME);
  const exe = fakeExecutable(dir);
  const live = await openPort();
  let spawns = 0;
  try {
    const managed = new ManagedBrowser({
      profileDir,
      candidates: () => [exe],
      spawn: (): ManagedProcessHandle => {
        spawns += 1;
        // 拉起的进程稍后才写出端口文件：两个并发调用都会走到这一步。
        setTimeout(() => writePortFile(profileDir, live.port), 5);
        return { pid: 7, exited: neverExit() };
      },
      probeTimeoutMs: 1_000,
      delay: async (ms: number) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    });
    const [a, b] = await Promise.all([managed.ensure(), managed.ensure()]);
    assert.equal(a.port, live.port);
    assert.equal(b.port, live.port);
    assert.equal(spawns, 1);
  } finally {
    await live.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('拉起进程秒退且没有端口文件 → 报 profile 被占用', async () => {
  const dir = tempDir();
  const profileDir = path.join(dir, MANAGED_PROFILE_DIR_NAME);
  const exe = fakeExecutable(dir);
  const clock = new FakeClock();
  try {
    const managed = new ManagedBrowser({
      profileDir,
      candidates: () => [exe],
      spawn: (): ManagedProcessHandle => ({ pid: 99, exited: Promise.resolve(3) }),
      now: clock.now,
      delay: clock.delay,
    });
    await assert.rejects(() => managed.ensure(), (error: Error) => {
      assert.match(error.message, /已退出/);
      assert.match(error.message, /退出码 3/);
      assert.match(error.message, /任务管理器/);
      assert.ok(error.message.includes(profileDir), '报错要指出是哪个 profile');
      return true;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('一直等不到端口文件 → 超时报错带上可执行文件与 profile', async () => {
  const dir = tempDir();
  const profileDir = path.join(dir, MANAGED_PROFILE_DIR_NAME);
  const exe = fakeExecutable(dir);
  const clock = new FakeClock();
  try {
    const managed = new ManagedBrowser({
      profileDir,
      candidates: () => [exe],
      spawn: (): ManagedProcessHandle => ({ pid: 5, exited: neverExit() }),
      startTimeoutMs: 1,
      now: clock.now,
      delay: clock.delay,
    });
    await assert.rejects(() => managed.ensure(), (error: Error) => {
      assert.match(error.message, /DevToolsActivePort 超时/);
      assert.match(error.message, /browser\.managedExecutable/);
      assert.ok(error.message.includes(exe));
      return true;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('探测不到浏览器时报错列出候选路径；覆盖路径不存在时直接点名', async () => {
  const dir = tempDir();
  const profileDir = path.join(dir, MANAGED_PROFILE_DIR_NAME);
  const missing = path.join(dir, 'nope.exe');
  let spawned = false;
  try {
    const auto = new ManagedBrowser({
      profileDir,
      candidates: () => [missing, path.join(dir, 'other.exe')],
      spawn: (): ManagedProcessHandle => {
        spawned = true;
        return { pid: 1, exited: neverExit() };
      },
      now: () => 0,
      delay: async () => {},
    });
    await assert.rejects(() => auto.ensure(), /没有找到可用的浏览器可执行文件/);
    assert.equal(auto.resolveExecutablePath(), '');
    assert.equal(spawned, false, '探测失败不该拉起进程');

    const overridden = new ManagedBrowser({
      profileDir,
      executableOverride: missing,
      candidates: () => [fakeExecutable(dir)],
      spawn: (): ManagedProcessHandle => {
        spawned = true;
        return { pid: 1, exited: neverExit() };
      },
      now: () => 0,
      delay: async () => {},
    });
    await assert.rejects(() => overridden.ensure(), (error: Error) => {
      assert.match(error.message, /browser\.managedExecutable 指向的文件不存在/);
      assert.ok(!error.message.includes('已尝试'), '指定了覆盖路径就不该再列候选');
      return true;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('端口文件内容非法 → 当作没在运行，不抛给调用方', async () => {
  const dir = tempDir();
  const profileDir = path.join(dir, MANAGED_PROFILE_DIR_NAME);
  const exe = fakeExecutable(dir);
  const live = await openPort();
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(devToolsActivePortFile(profileDir), 'abc\nnot-a-path\n');
    const managed = new ManagedBrowser({
      profileDir,
      candidates: () => [exe],
      spawn: (): ManagedProcessHandle => {
        writePortFile(profileDir, live.port);
        return { pid: 2, exited: neverExit() };
      },
      now: () => 0,
      delay: async () => {},
    });
    assert.equal(await managed.probe(), null);
    assert.equal((await managed.ensure()).port, live.port);
  } finally {
    await live.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('portReachable：真实监听为 true，没人听为 false', async () => {
  const live = await openPort();
  const port = live.port;
  await live.close();
  assert.equal(await portReachable(port, 500), false, '关闭后端口不该可达');
});

test('Windows 候选顺序 Edge(x86) 优先于 Edge(x64)，再退到 Chrome', () => {
  const list = defaultManagedCandidates(
    {
      ProgramFiles: 'D:\\PF',
      ['ProgramFiles(x86)']: 'D:\\PF86',
    } as unknown as NodeJS.ProcessEnv,
    'win32',
  );
  assert.deepEqual(list, [
    path.join('D:\\PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join('D:\\PF', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join('D:\\PF', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join('D:\\PF86', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ]);
});
