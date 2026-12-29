import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  CdpClient,
  devToolsActivePortFile,
  readDevToolsActivePort,
  defaultBrowserDirs,
} from '../src/browser/cdp.js';
import {
  BrowserController,
  parseKey,
  type CdpLike,
  type ClientFactoryArgs,
  type ManagedFactoryArgs,
  type ManagedLike,
} from '../src/browser/controller.js';
import { MANAGED_PROFILE_DIR_NAME } from '../src/browser/managed.js';
import type { ConsentOptions, ConsentOutcome } from '../src/browser/consent.js';
import {
  browserApprovalInfo,
  isBrowserTool,
  isReadOnlyTool,
  normalizeBrowserAction,
  type BrowserAction,
} from '../src/browser/contract.js';
import { runGatedBrowserCall } from '../src/daemon/browser_gate.js';
import { startIpcServer, connectIpc, type IpcClient } from '../src/daemon/ipc.js';
import { ApprovalQueue, type ApprovalRequest } from '../src/daemon/queue.js';
import { createTicketManager } from '../src/daemon/auth.js';
import { HistoryStore } from '../src/history/store.js';
import { SettingsStore } from '../src/settings/store.js';
import type { DecisionResult } from '../src/daemon/queue.js';
import { callTool, type ToolDeps, type ToolOutcome } from '../src/mcp/tools.js';
import type { IpcClient as IpcClientType } from '../src/daemon/ipc.js';

interface CdpCall {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

class FakeCdp implements CdpLike {
  calls: CdpCall[] = [];
  connected = true;
  currentGeneration = 1;
  constructor(private readonly respond: (call: CdpCall) => unknown) {}

  async call<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const call: CdpCall = { method, params, sessionId };
    this.calls.push(call);
    return this.respond(call) as T;
  }

  async reset(): Promise<void> {
    this.connected = false;
  }

  async dispose(): Promise<void> {
    this.connected = false;
  }

  byMethod(method: string): CdpCall[] {
    return this.calls.filter((call) => call.method === method);
  }
}

function tempDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'amc-browser-'));
}

function settingsStub(
  browser: Partial<{
    enabled: boolean;
    mode: 'attach' | 'managed';
    userDataDir: string;
    managedExecutable: string;
    readRequiresApproval: boolean;
    autoAcceptConsent: boolean;
    actionTimeoutSeconds: number;
  }> = {},
): SettingsStore {
  return {
    get: () => ({
      exec: { commandTimeoutSeconds: 5, outputLimitBytes: 100_000, batchContinueOnFailure: false },
      browser: {
        enabled: true,
        mode: 'attach',
        userDataDir: '',
        managedExecutable: '',
        readRequiresApproval: false,
        autoAcceptConsent: true,
        actionTimeoutSeconds: 30,
        ...browser,
      },
    }),
  } as unknown as SettingsStore;
}

function makeController(
  respond: (call: CdpCall) => unknown,
  browser: Partial<{
    enabled: boolean;
    mode: 'attach' | 'managed';
    userDataDir: string;
    managedExecutable: string;
    readRequiresApproval: boolean;
    autoAcceptConsent: boolean;
    actionTimeoutSeconds: number;
  }> = {},
): { controller: BrowserController; cdp: FakeCdp; dir: string } {
  const dir = tempDataDir();
  const cdp = new FakeCdp(respond);
  const controller = new BrowserController({
    settings: settingsStub(browser),
    dir,
    clientFactory: () => cdp,
    delay: async () => {},
    now: () => 1_700_000_000_000,
  });
  return { controller, cdp, dir };
}

const pageTargets = [
  { targetId: 't1', type: 'page', title: '首页', url: 'https://example.com/' },
  { targetId: 't2', type: 'page', title: '订单', url: 'https://example.com/orders' },
  { targetId: 't3', type: 'page', title: '', url: 'devtools://devtools/bundled/insight.html' },
  { targetId: 't4', type: 'iframe', title: '', url: 'https://example.com/x' },
];

function pagesRespond(expression: (expr: string) => unknown = () => null) {
  return (call: CdpCall): unknown => {
    if (call.method === 'Target.getTargets') {
      return { targetInfos: pageTargets };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: `s-${String(call.params.targetId)}` };
    }
    if (call.method === 'Runtime.evaluate') {
      return { result: { value: expression(String(call.params.expression)) } };
    }
    return {};
  };
}

test('readDevToolsActivePort 解析端口与 ws 路径', () => {
  const dir = tempDataDir();
  const file = devToolsActivePortFile(dir);
  fs.writeFileSync(file, '9222\n/devtools/browser/abc-123', 'utf8');
  assert.deepEqual(readDevToolsActivePort(file), { port: 9222, path: '/devtools/browser/abc-123' });
  fs.writeFileSync(file, '0\n/devtools/browser/abc-123', 'utf8');
  assert.throws(() => readDevToolsActivePort(file), /端口非法/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readDevToolsActivePort 缺文件时提示 edge://inspect 授权', () => {
  const file = path.join(tempDataDir(), 'DevToolsActivePort');
  assert.throws(() => readDevToolsActivePort(file), (error: Error) => {
    return error.message.includes('DevToolsActivePort') && error.message.includes('remote-debugging');
  });
});

test('defaultBrowserDirs 优先 Edge，其次 Chrome', () => {
  const dirs = defaultBrowserDirs({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'win32');
  assert.equal(dirs[0].label, 'Edge');
  assert.equal(dirs[0].dir, path.join('C:\\Users\\me\\AppData\\Local', 'Microsoft', 'Edge', 'User Data'));
  assert.equal(dirs[1].label, 'Chrome');
});

test('CdpClient：浏览器在握手阶段就断开时只报错，不踩 TDZ 崩溃', async () => {
  const client = new CdpClient({
    resolveEndpoint: () => ({ port: 9222, path: '/devtools/browser/abc' }),
    transport: (_url, _timeoutMs, handlers) => {
      // 真实 Edge 撤授权/拒绝时，close 事件会在 transport 的 promise resolve 之前派发
      handlers.onClose('浏览器已关闭调试连接');
      return Promise.reject(new Error('无法连接浏览器调试端口：模拟被拒'));
    },
  });
  await assert.rejects(client.call('Browser.getVersion'), /无法连接浏览器调试端口/);
  assert.equal(client.connected, false);
  assert.equal(client.currentGeneration, 0);
});

test('CdpClient：出站信封只有 id/method/params/sessionId 四个键', async () => {
  const sent: string[] = [];
  const client = new CdpClient({
    resolveEndpoint: () => ({ port: 9222, path: '/devtools/browser/abc' }),
    transport: (_url, _timeoutMs, handlers) => {
      const socket = {
        send: (text: string) => {
          sent.push(text);
          const msg = JSON.parse(text) as { id: number };
          handlers.onMessage(JSON.stringify({ id: msg.id, result: { targetId: 'T1' } }));
        },
        close: () => {},
      };
      return Promise.resolve(socket);
    },
  });
  await client.call('Target.attachToTarget', { targetId: 'T1', flatten: true }, 'session-9');
  assert.deepEqual(JSON.parse(sent[0] ?? '{}'), {
    id: 1,
    method: 'Target.attachToTarget',
    params: { targetId: 'T1', flatten: true },
    sessionId: 'session-9',
  });
});

test('CdpClient：连上之后断开仍会清理 pending 并让下次调用重连', async () => {
  const sockets: Array<{ send: (text: string) => void; close: () => void }> = [];
  const peers: Array<(reason: string) => void> = [];
  let handshakes = 0;
  const client = new CdpClient({
    resolveEndpoint: () => ({ port: 9222, path: '/devtools/browser/abc' }),
    callTimeoutMs: 1000,
    transport: (_url, _timeoutMs, handlers) => {
      handshakes += 1;
      peers.push(handlers.onClose);
      const socket = {
        send: (text: string) => {
          const msg = JSON.parse(text) as { id?: number; method?: string };
          if (msg.id !== undefined) {
            handlers.onMessage(
              JSON.stringify({ id: msg.id, result: { method: msg.method, take: handshakes } }),
            );
          }
        },
        close: () => {},
      };
      sockets.push(socket);
      return Promise.resolve(socket);
    },
  });
  const first = await client.call('Browser.getVersion');
  assert.deepEqual(first, { method: 'Browser.getVersion', take: 1 });
  assert.equal(client.connected, true);
  assert.equal(client.currentGeneration, 1);

  peers[peers.length - 1]?.('浏览器已关闭调试连接');
  assert.equal(client.connected, false);

  const second = await client.call('Browser.getVersion');
  assert.deepEqual(second, { method: 'Browser.getVersion', take: 2 });
  assert.equal(client.currentGeneration, 2);
});

test('normalizeBrowserAction 校验参数与协议白名单', () => {
  assert.deepEqual(normalizeBrowserAction('browser_status', {}), { type: 'status' });
  assert.deepEqual(normalizeBrowserAction('browser_open', { url: 'https://a.test/' }), {
    type: 'open',
    url: 'https://a.test/',
  });
  assert.throws(
    () => normalizeBrowserAction('browser_open', { url: 'javascript:alert(1)' }),
    /只允许 http\/https\/file\/about/,
  );
  assert.throws(() => normalizeBrowserAction('browser_close', {}), /缺少 page_id/);
  assert.throws(() => normalizeBrowserAction('browser_navigate', { mode: 'side' }), /mode/);
  assert.throws(() => normalizeBrowserAction('browser_navigate', { mode: 'url' }), /必须提供 url/);
  assert.throws(() => normalizeBrowserAction('browser_wait', {}), /selector 或 text/);
  assert.deepEqual(normalizeBrowserAction('browser_wait', { text: '完成' }), {
    type: 'wait',
    text: '完成',
    timeoutMs: 10_000,
  });
  assert.deepEqual(normalizeBrowserAction('browser_type', { selector: '#q', text: '' }), {
    type: 'type',
    selector: '#q',
    text: '',
  });
  assert.throws(
    () => normalizeBrowserAction('browser_click', { selector: 'a'.repeat(2001) }),
    /长度不得超过/,
  );
});

test('browserApprovalInfo 把关键参数摊平成审批行', () => {
  const info = browserApprovalInfo({ type: 'click', selector: '#pay', pageId: 2 });
  assert.match(info.title, /^浏览器：点击/);
  const flat = info.lines.map((line) => `${line.label}=${line.text}`).join('|');
  assert.match(flat, /选择器=#pay/);
  assert.match(flat, /页 2/);
  const closed = browserApprovalInfo({ type: 'close', pageId: 3 });
  assert.match(
    closed.lines.map((line) => `${line.label}=${line.text}`).join('|'),
    /标签页编号=3/,
  );
});

test('只读工具免审批、变更工具必须审批', () => {
  assert.equal(isReadOnlyTool('browser_pages'), true);
  assert.equal(isReadOnlyTool('browser_wait'), true);
  assert.equal(isReadOnlyTool('browser_click'), false);
  assert.equal(isBrowserTool('browser_nope'), false);
  assert.equal(isBrowserTool('remote_exec'), false);
  const { controller } = makeController(pagesRespond());
  assert.equal(controller.requiresApproval({ type: 'snapshot' }), false);
  assert.equal(controller.requiresApproval({ type: 'evaluate', expression: '1' }), true);
  const strict = makeController(pagesRespond(), { readRequiresApproval: true });
  assert.equal(strict.controller.requiresApproval({ type: 'snapshot' }), true);
});

test('browser_pages 忽略 devtools 标签并标出默认页', async () => {
  const { controller } = makeController(pagesRespond());
  const result = await controller.execute({ type: 'pages' });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /\[1\] 首页/);
  assert.match(result.stdout, /\[2\] 订单/);
  assert.doesNotMatch(result.stdout, /devtools/);
  assert.match(result.stdout, /→ \[1\]/);
  assert.equal(result.stdout.includes('标签页 2 个'), true);
});

test('browser_click 命中与未命中都给出可读结论', async () => {
  const hit = makeController(
    pagesRespond((expression) => {
      if (expression.includes('scrollIntoView')) {
        return {
          ok: true,
          element: { tag: 'button', type: 'submit', text: '提交订单' },
          selector: '#pay',
        };
      }
      if (expression.includes('document.title')) {
        return { title: '订单已提交', url: 'https://example.com/done' };
      }
      return null;
    }),
  );
  const result = await hit.controller.execute({ type: 'click', selector: '#pay' });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /已点击：button:submit「提交订单」/);
  assert.match(result.stdout, /选择器 #pay/);
  assert.match(result.stdout, /https:\/\/example.com\/done/);
  const attached = hit.cdp.byMethod('Target.attachToTarget');
  assert.equal(attached.length, 1);
  assert.equal(attached[0].params.targetId, 't1');

  const miss = makeController(pagesRespond(() => ({ ok: false, reason: 'not_found' })));
  const failed = await miss.controller.execute({ type: 'click', selector: '#ghost' });
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stdout, /点击失败：未找到元素/);
});

test('browser_snapshot 渲染元素清单与正文', async () => {
  const { controller } = makeController(
    pagesRespond(() => ({
      title: '后台',
      url: 'https://admin.test/',
      readyState: 'complete',
      count: 2,
      interactive: [
        { tag: 'input', type: 'text', text: '', selector: '#kw', value: null, disabled: false, href: null },
        { tag: 'button', type: null, text: '查询', selector: 'form > button', value: null, disabled: true, href: null },
      ],
      text: '欢迎回来',
    })),
  );
  const result = await controller.execute({ type: 'snapshot', maxChars: 3000 });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /页面 \[1\]：后台/);
  assert.match(result.stdout, /\[2\] button 「查询」.*disabled/);
  assert.match(result.stdout, /正文（最多 3000 字）：\n欢迎回来/);
});

test('browser_screenshot 落盘并返回路径（不走 IPC 传大图）', async () => {
  const dir = tempDataDir();
  const cdp = new FakeCdp((call) => {
    if (call.method === 'Target.getTargets') {
      return { targetInfos: pageTargets };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: 's1' };
    }
    if (call.method === 'Page.captureScreenshot') {
      return { data: Buffer.from('fake-image-bytes', 'utf8').toString('base64') };
    }
    return {};
  });
  const owned = new BrowserController({
    settings: settingsStub(),
    dir,
    clientFactory: () => cdp,
    delay: async () => {},
  });
  const result = await owned.execute({ type: 'screenshot', pageId: 2, format: 'webp' });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /截图已保存：/);
  const saved = /截图已保存：(.+?)（/.exec(result.stdout);
  assert.ok(saved, '输出里应有文件路径');
  assert.equal(fs.existsSync(saved[1]), true);
  assert.equal(fs.readFileSync(saved[1], 'utf8'), 'fake-image-bytes');
  assert.equal(saved[1].endsWith('.webp'), true);
  assert.equal(path.dirname(saved[1]), path.join(dir, 'screenshots'));
});

test('browser_navigate 用历史条目后退，无历史时明确失败', async () => {
  const withHistory = new FakeCdp((call) => {
    if (call.method === 'Target.getTargets') {
      return { targetInfos: pageTargets };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: 's1' };
    }
    if (call.method === 'Page.getNavigationHistory') {
      return { currentIndex: 1, entries: [{ id: 11 }, { id: 22 }, { id: 33 }] };
    }
    if (call.method === 'Runtime.evaluate') {
      const expression = String(call.params.expression);
      if (expression === 'document.readyState') {
        return { result: { value: 'complete' } };
      }
      return { result: { value: { title: '上一页', url: 'https://example.com/prev' } } };
    }
    return {};
  });
  const controller = new BrowserController({
    settings: settingsStub(),
    dir: tempDataDir(),
    clientFactory: () => withHistory,
    delay: async () => {},
  });
  const back = await controller.execute({ type: 'navigate', mode: 'back' });
  assert.equal(back.exitCode, 0);
  const navigate = withHistory.byMethod('Page.navigateToHistoryEntry');
  assert.equal(navigate.length, 1);
  assert.equal(navigate[0].params.entryId, 11);

  const atStart = new FakeCdp((call) => {
    if (call.method === 'Target.getTargets') {
      return { targetInfos: pageTargets };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: 's1' };
    }
    if (call.method === 'Page.getNavigationHistory') {
      return { currentIndex: 0, entries: [{ id: 11 }] };
    }
    return {};
  });
  const second = new BrowserController({
    settings: settingsStub(),
    dir: tempDataDir(),
    clientFactory: () => atStart,
    delay: async () => {},
  });
  const failed = await second.execute({ type: 'navigate', mode: 'back' });
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stdout, /没有可后退的历史记录/);
});

test('browser_open 记录默认页，close 必须显式编号并清理默认页', async () => {
  const cdp = new FakeCdp((call) => {
    if (call.method === 'Target.getTargets') {
      return { targetInfos: pageTargets };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: 's1' };
    }
    if (call.method === 'Target.createTarget') {
      return { targetId: 't9' };
    }
    if (call.method === 'Runtime.evaluate') {
      return { result: { value: call.params.expression === 'document.readyState' ? 'complete' : {} } };
    }
    return {};
  });
  const dir = tempDataDir();
  const owned = new BrowserController({
    settings: settingsStub(),
    dir,
    clientFactory: () => cdp,
    delay: async () => {},
  });
  const opened = await owned.execute({ type: 'open', url: 'https://example.com/new' });
  assert.equal(opened.exitCode, 0);
  assert.match(opened.stdout, /已打开新标签页/);
  assert.equal(cdp.byMethod('Target.createTarget')[0].params.url, 'https://example.com/new');
  // 新建的 t9 不在原始列表里 → 编号显示为 ?
  assert.match(opened.stdout, /编号：\?/);

  const closed = await owned.execute({ type: 'close', pageId: 1 });
  assert.equal(closed.exitCode, 0);
  assert.equal(cdp.byMethod('Target.closeTarget')[0].params.targetId, 't1');

  const missing = await owned.execute({ type: 'close', pageId: 99 });
  assert.equal(missing.exitCode, -1);
  assert.match(missing.error ?? '', /找不到编号 99/);
});

test('browser_status 汇报目录、连接代数与审批策略', async () => {
  const dir = tempDataDir();
  fs.writeFileSync(devToolsActivePortFile(dir), '9333\n/devtools/browser/status', 'utf8');
  const cdp = new FakeCdp((call) => {
    if (call.method === 'Target.getTargets') {
      return { targetInfos: pageTargets };
    }
    if (call.method === 'Browser.getVersion') {
      return { product: 'Edg/156.0.4314.58' };
    }
    return {};
  });
  const controller = new BrowserController({
    settings: settingsStub({ userDataDir: dir }),
    dir: tempDataDir(),
    clientFactory: () => cdp,
    delay: async () => {},
  });
  const result = await controller.execute({ type: 'status' });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /浏览器：Edg\/156/);
  assert.match(result.stdout, /127\.0\.0\.1:9333\/devtools\/browser\/status/);
  assert.match(result.stdout, /只读操作是否需审批：否/);
  assert.match(result.stdout, /标签页：2 个/);
});

test('browser.enabled=false 时动作直接失败并提示设置项', async () => {
  const { controller } = makeController(pagesRespond(), { enabled: false });
  const result = await controller.execute({ type: 'pages' });
  assert.equal(result.exitCode, -1);
  assert.match(result.error ?? '', /browser\.enabled/);
});

test('parseKey 解析命名键、单字符与组合键', () => {
  assert.deepEqual(parseKey('Enter'), {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    modifiers: 0,
    text: '\r',
  });
  assert.deepEqual(parseKey('a'), { key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0, text: 'a' });
  assert.deepEqual(parseKey('Ctrl+A'), {
    key: 'a',
    code: 'KeyA',
    keyCode: 65,
    modifiers: 2,
    text: null,
  });
  assert.deepEqual(parseKey('shift+tab'), {
    key: 'Tab',
    code: 'Tab',
    keyCode: 9,
    modifiers: 8,
    text: null,
  });
  assert.deepEqual(parseKey('3'), { key: '3', code: 'Digit3', keyCode: 51, modifiers: 0, text: '3' });
  assert.deepEqual(parseKey('A'), { key: 'A', code: 'KeyA', keyCode: 65, modifiers: 8, text: 'A' });
  assert.deepEqual(parseKey('Shift+a'), {
    key: 'A',
    code: 'KeyA',
    keyCode: 65,
    modifiers: 8,
    text: 'A',
  });
  assert.deepEqual(parseKey('Meta+C'), {
    key: 'c',
    code: 'KeyC',
    keyCode: 67,
    modifiers: 4,
    text: null,
  });
  assert.throws(() => parseKey('Ctrl+Alt'), /不支持的按键名/);
  assert.throws(() => parseKey('Hyper+A'), /不支持的修饰键/);
});

test('browser_press 将组合键的 modifiers 送进 CDP，Ctrl 组合不带 text', async () => {
  const { controller, cdp } = makeController(pagesRespond());
  const result = await controller.execute({ type: 'press', key: 'Ctrl+A' });
  assert.equal(result.exitCode, 0);
  const events = cdp.byMethod('Input.dispatchKeyEvent').map((call) => call.params);
  assert.equal(events.length, 2);
  assert.equal(events[0]?.type, 'keyDown');
  assert.equal(events[0]?.key, 'a');
  assert.equal(events[0]?.code, 'KeyA');
  assert.equal(events[0]?.modifiers, 2);
  assert.equal('text' in (events[0] ?? {}), false);
  assert.equal(events[1]?.type, 'keyUp');
});

test('evaluate 抛错被包成页面执行出错', async () => {
  const dir = tempDataDir();
  const cdp = new FakeCdp((call) => {
    if (call.method === 'Target.getTargets') {
      return { targetInfos: pageTargets };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: 's1' };
    }
    if (call.method === 'Runtime.evaluate') {
      return { exceptionDetails: { exception: { description: 'ReferenceError: x is not defined' } } };
    }
    return {};
  });
  const controller = new BrowserController({
    settings: settingsStub(),
    dir,
    clientFactory: () => cdp,
    delay: async () => {},
  });
  const result = await controller.execute({ type: 'evaluate', expression: 'x' });
  assert.equal(result.exitCode, -1);
  assert.match(result.error ?? '', /页面执行出错：ReferenceError/);
});

function fakeQueue(decision: DecisionResult): {
  queue: ApprovalQueue;
  created: ApprovalRequest[];
  patches: { status: string; exitCode: number | null }[];
} {
  const created: ApprovalRequest[] = [];
  const patches: { status: string; exitCode: number | null }[] = [];
  const queue = {
    async create(req: ApprovalRequest) {
      created.push(req);
      return decision;
    },
    async reportExecution(_id: string, patch: { executionStatus: string; execution: { exitCode: number | null } }) {
      patches.push({ status: patch.executionStatus, exitCode: patch.execution.exitCode });
    },
  } as unknown as ApprovalQueue;
  return { queue, created, patches };
}

function stubController(result: {
  requiresApproval: boolean;
  run: { exitCode: number; stdout: string; truncated: boolean; error: string | null };
}): { controller: BrowserController; counter: { n: number } } {
  const counter = { n: 0 };
  const controller = {
    requiresApproval: () => result.requiresApproval,
    outputLimit: () => 5000,
    execute: async () => {
      counter.n += 1;
      return result.run;
    },
  } as unknown as BrowserController;
  return { controller, counter };
}

const baseReq: ApprovalRequest = {
  clientId: 'cid-browser',
  kind: 'browser',
  agent: 'tester',
  target: '本机浏览器',
  title: '浏览器：点击 #pay',
  lines: [{ label: '动作', text: '点击 #pay' }],
  elevated: false,
};

test('gate：只读动作不进审批队列，直接执行', async () => {
  const { queue, created, patches } = fakeQueue({ status: 'denied', reason: '不该被用到' });
  const { controller, counter } = stubController({
    requiresApproval: false,
    run: { exitCode: 0, stdout: '标签页 2 个', truncated: false, error: null },
  });
  const result = await runGatedBrowserCall({
    queue,
    controller,
    req: baseReq,
    action: { type: 'pages' },
  });
  assert.equal(result.gated, false);
  assert.equal(result.status, 'approved');
  assert.equal(result.stdout, '标签页 2 个');
  assert.equal(created.length, 0);
  assert.equal(patches.length, 0);
  assert.equal(counter.n, 1);
});

test('gate：拒绝 → 不执行浏览器动作', async () => {
  const { queue, created, patches } = fakeQueue({ status: 'denied', reason: '别碰我的网银' });
  const { controller, counter } = stubController({
    requiresApproval: true,
    run: { exitCode: 0, stdout: '', truncated: false, error: null },
  });
  const result = await runGatedBrowserCall({
    queue,
    controller,
    req: baseReq,
    action: { type: 'click', selector: '#pay' },
  });
  assert.equal(result.gated, true);
  assert.equal(result.status, 'denied');
  assert.equal(result.reason, '别碰我的网银');
  assert.equal(result.stdout, undefined);
  assert.equal(counter.n, 0);
  assert.equal(created.length, 1);
  assert.equal(patches.length, 0);
});

test('gate：批准 → 先记 running 再记 succeeded，输出受预算约束', async () => {
  const { queue, patches } = fakeQueue({ status: 'approved' });
  const long = '结'.repeat(4000);
  const { controller } = stubController({
    requiresApproval: true,
    run: { exitCode: 0, stdout: long, truncated: false, error: null },
  });
  const result = await runGatedBrowserCall({
    queue,
    controller,
    req: baseReq,
    action: { type: 'click', selector: '#pay' },
    now: () => 1_700_000_000_000,
  });
  assert.deepEqual(
    patches.map((patch) => patch.status),
    ['running', 'succeeded'],
  );
  assert.equal(patches[1].exitCode, 0);
  assert.equal(result.status, 'approved');
  assert.equal(result.truncated, true);
  assert.ok((result.stdout ?? '').length < long.length);
});

test('gate：执行失败 → history 记 failed 且带 error', async () => {
  const { queue, patches } = fakeQueue({ status: 'timeout_auto_allow' });
  const { controller } = stubController({
    requiresApproval: true,
    run: { exitCode: -1, stdout: '', truncated: false, error: '连不上浏览器' },
  });
  const result = await runGatedBrowserCall({
    queue,
    controller,
    req: baseReq,
    action: { type: 'press', key: 'enter' },
  });
  assert.equal(patches[1].status, 'failed');
  assert.equal(result.status, 'timeout_auto_allow');
  assert.equal(result.error, '连不上浏览器');
  assert.equal(result.exitCode, -1);
});

test('MCP 侧：browser_click 缺 expected_result 直接报错，齐全时进 IPC 并回传结论', async () => {
  const calls: { req: ApprovalRequest; action: BrowserAction }[] = [];
  const client: IpcClientType = {
    submit: async () => ({ status: 'approved' }),
    reportExecution: async () => {},
    extend: async () => ({ ok: true, waitedMs: 0 }),
    newTicket: async () => 'ticket',
    browserCall: async (req, action) => {
      calls.push({ req, action });
      return {
        gated: true,
        status: 'approved',
        exitCode: 0,
        stdout: '已点击：button「提交」',
        truncated: false,
        error: null,
      };
    },
    bridgeCall: async () => ({ gated: false, status: 'approved' }),
    close: () => {},
    isOpen: () => true,
  };
  const deps: ToolDeps = {
    client,
    settings: settingsStub(),
    agent: 'claude-code',
    newId: () => 'cid-x',
  };
  await assert.rejects(
    callTool(deps, 'browser_click', { selector: '#pay' }),
    /缺少参数 expected_result/,
  );
  const outcome = (await callTool(deps, 'browser_click', {
    selector: '#pay',
    expected_result: '进入收银台',
    page_id: 2,
  })) as ToolOutcome;
  assert.equal(outcome.status, 'approved');
  assert.equal(outcome.stdout, '已点击：button「提交」');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].req.kind, 'browser');
  assert.equal(calls[0].req.agent, 'claude-code');
  assert.equal(calls[0].req.clientId, 'cid-x');
  assert.deepEqual(calls[0].action, { type: 'click', selector: '#pay', pageId: 2 });
  const labels = calls[0].req.lines.map((line) => line.label);
  assert.deepEqual(labels, ['动作', '选择器', '预期结果']);

  const statusOutcome = (await callTool(deps, 'browser_status', {})) as ToolOutcome;
  assert.equal(statusOutcome.exitCode, 0);
  const last = calls[calls.length - 1];
  assert.deepEqual(last.action, { type: 'status' });
  assert.equal(last.req.lines.some((line) => line.label === '预期结果'), true);
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
}

test('IPC 往返：browserCall 走真实队列，审批卡片能看到动作与预期', async () => {
  const dir = tempDataDir();
  const settings = new SettingsStore(dir);
  await settings.load();
  const history = {
    async append() {},
    async update() {},
    list: () => [],
    get: () => undefined,
  } as unknown as HistoryStore;
  const queue = new ApprovalQueue({ settings, history, onChange: () => {} });
  const cdp = new FakeCdp((call) => {
    if (call.method === 'Target.getTargets') {
      return { targetInfos: pageTargets };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: 's1' };
    }
    if (call.method === 'Runtime.evaluate') {
      return {
        result: {
          value: String(call.params.expression).includes('scrollIntoView')
            ? { ok: true, element: { tag: 'a', text: '登录' }, selector: 'a.login' }
            : { title: '登录页', url: 'https://example.com/login' },
        },
      };
    }
    return {};
  });
  const controller = new BrowserController({
    settings,
    dir,
    clientFactory: () => cdp,
    delay: async () => {},
  });
  const port = await freePort();
  const server = await startIpcServer({
    dir,
    port,
    token: 'tok',
    queue,
    ticketManager: createTicketManager('ticket'),
    onClientChange: () => {},
    browser: controller,
  });
  const client: IpcClient = await connectIpc(port, 'tok');
  try {
    const readonly = await client.browserCall({ ...baseReq, clientId: 'ro-1' }, { type: 'pages' });
    assert.equal(readonly.gated, false);
    assert.match(readonly.stdout ?? '', /首页/);

    const clickAction: BrowserAction = { type: 'click', selector: 'a.login', pageId: 1 };
    const info = browserApprovalInfo(clickAction);
    const clickReq: ApprovalRequest = {
      ...baseReq,
      clientId: 'gate-1',
      title: info.title,
      lines: [...info.lines, { label: '预期结果', text: '进入登录页' }],
    };
    const pending = client.browserCall(clickReq, clickAction);
    pending.catch(() => {});
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (queue.get('gate-1')) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const item = queue.get('gate-1');
    assert.ok(item, '审批条目应存在');
    assert.equal(item.kind, 'browser');
    assert.equal(item.target, '本机浏览器');
    assert.equal(item.title, '浏览器：点击 a.login（页 1）');
    assert.deepEqual(
      item.lines.map((line) => line.label),
      ['动作', '选择器', '预期结果'],
    );
    assert.equal(item.lines[0].text, '点击 a.login（页 1）');
    assert.equal(item.lines[2].text, '进入登录页');
    await queue.decide('gate-1', 'allow', null, 'user');
    const decided = await pending;
    assert.equal(decided.gated, true);
    assert.equal(decided.status, 'approved');
    assert.match(decided.stdout ?? '', /已点击：a「登录」/);
    assert.equal(queue.get('gate-1')?.executionStatus, 'succeeded');
  } finally {
    client.close();
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CdpClient 会等待异步 resolveEndpoint（托管模式要先拉起浏览器再连）', async () => {
  interface StubSocket {
    url: string;
    sent: string[];
    listeners: Record<string, (event: unknown) => void>;
    emit(type: string, event?: unknown): void;
    close(): void;
  }
  const sockets: StubSocket[] = [];
  let endpointResolved = false;
  const client = new CdpClient({
    resolveEndpoint: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      endpointResolved = true;
      return { port: 1234, path: '/devtools/browser/slow' };
    },
    transport: (url, _timeoutMs, handlers) =>
      new Promise((resolve, reject) => {
        const socket: StubSocket = {
          url,
          sent: [],
          listeners: {},
          emit: (type, event) => socket.listeners[type]?.(event ?? {}),
          close: () => {},
        };
        socket.listeners.message = (event) =>
          handlers.onMessage(String((event as { data?: unknown }).data));
        socket.listeners.close = () => handlers.onClose('连接已关闭');
        socket.listeners.error = (event) => reject(new Error((event as { message?: string }).message));
        sockets.push(socket);
        resolve({
          send: (text: string) => {
            socket.sent.push(text);
            socket.emit('open');
          },
          close: () => socket.close(),
        });
      }),
    callTimeoutMs: 500,
  });
  const call = client.call<{ product?: string }>('Browser.getVersion');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sockets.length, 1, '端点解析完才会建立连接');
  const socket = sockets[0];
  assert.equal(endpointResolved, true, '建连前必须已经解析出调试入口');
  assert.equal(socket.url, 'ws://127.0.0.1:1234/devtools/browser/slow');
  socket.emit('message', {
    data: JSON.stringify({ id: Number(JSON.parse(socket.sent[0]).id), result: { product: 'Edg/156' } }),
  });
  assert.deepEqual(await call, { product: 'Edg/156' });
  await client.dispose();
});

function managedStub(endpoint: { port: number; path: string }, profileDir: string): {
  managed: ManagedLike;
  stats: { ensure: number };
} {
  const stats = { ensure: 0 };
  const managed: ManagedLike = {
    ensure: async () => {
      stats.ensure += 1;
      return endpoint;
    },
    probe: async () => endpoint,
    describe: () => ({
      pid: 4242,
      executable: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      profileDir,
      spawnedByDaemon: true,
    }),
    resolveExecutablePath: () => 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    dir: profileDir,
  };
  return { managed, stats };
}

test('托管模式：调试入口只来自托管实例，不读日常浏览器目录', async () => {
  const dir = tempDataDir();
  const profileDir = path.join(dir, MANAGED_PROFILE_DIR_NAME);
  const endpoint = { port: 10812, path: '/devtools/browser/managed' };
  const { managed, stats } = managedStub(endpoint, profileDir);
  const cdp = new FakeCdp((call) =>
    call.method === 'Target.getTargets' ? { targetInfos: pageTargets } : {},
  );
  const seen = { factoryArgs: null as ManagedFactoryArgs | null, resolve: null as ClientFactoryArgs['resolveEndpoint'] | null };
  const controller = new BrowserController({
    settings: settingsStub({ mode: 'managed', userDataDir: 'Z:\\接管模式才读的目录' }),
    dir,
    clientFactory: (args) => {
      seen.resolve = args.resolveEndpoint;
      return cdp;
    },
    managedFactory: (args) => {
      seen.factoryArgs = args;
      return managed;
    },
    delay: async () => {},
    now: () => 1_700_000_000_000,
  });

  const status = await controller.execute({ type: 'status' });
  assert.equal(status.exitCode, 0, status.error ?? '');
  assert.match(status.stdout, /连接模式：托管/);
  assert.match(status.stdout, /不弹浏览器授权框/);
  assert.ok(status.stdout.includes(profileDir), '状态里要能看到托管 profile 路径');
  assert.match(status.stdout, /pid 4242/);
  assert.match(status.stdout, /调试入口：托管实例 127\.0\.0\.1:10812\/devtools\/browser\/managed/);
  assert.match(status.stdout, /托管模式无需浏览器授权/);
  assert.doesNotMatch(status.stdout, /接管模式才读的目录/, '托管模式不该展示/使用 userDataDir');
  assert.equal(stats.ensure, 1, 'status 解析入口时拉起/探测一次');
  assert.ok(seen.factoryArgs, 'managedFactory 应当被调用');
  assert.equal(seen.factoryArgs.profileDir, profileDir);
  assert.equal(seen.factoryArgs.executableOverride, '');

  assert.ok(seen.resolve, 'clientFactory 应当被调用');
  const resolveEndpoint = seen.resolve;
  const resolved = await resolveEndpoint();
  assert.deepEqual(resolved, endpoint, 'CDP 客户端拿到的必须是托管实例的入口');
  assert.equal(stats.ensure, 2);

  // 托管模式下 attach 的报错分支完全不参与：即使 userDataDir 不存在也照常工作。
  const pages = await controller.execute({ type: 'pages' });
  assert.equal(pages.exitCode, 0, pages.error ?? '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('browser_open 会等新标签真正提交目标地址再报告', async () => {
  const dir = tempDataDir();
  let hrefChecks = 0;
  const cdp = new FakeCdp((call) => {
    if (call.method === 'Target.createTarget') {
      return { targetId: 't9' };
    }
    if (call.method === 'Target.getTargets') {
      // 目标元数据会先于文档更新：地址没落地前标签页列表里已经是目标 URL，页面自身还是 about:blank。
      const landed = hrefChecks >= 3;
      return {
        targetInfos: [
          { targetId: 't1', type: 'page', title: '首页', url: 'https://example.com/' },
          {
            targetId: 't9',
            type: 'page',
            title: landed ? 'Example Domain' : '',
            url: landed ? 'https://www.example.com/' : 'about:blank',
          },
        ],
      };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: 's9' };
    }
    if (call.method === 'Runtime.evaluate') {
      const expression = String(call.params.expression);
      if (expression === 'location.href') {
        hrefChecks += 1;
        return { result: { value: hrefChecks >= 3 ? 'https://www.example.com/' : 'about:blank' } };
      }
      if (expression.includes('readyState')) {
        return { result: { value: 'complete' } };
      }
      return { result: { value: {} } };
    }
    return {};
  });
  const controller = new BrowserController({
    settings: settingsStub(),
    dir,
    clientFactory: () => cdp,
    delay: async () => {},
    now: () => 1_700_000_000_000,
  });
  const opened = await controller.execute({ type: 'open', url: 'https://example.com/' });
  assert.equal(opened.exitCode, 0, opened.error ?? '');
  assert.match(opened.stdout, /实际落地：https:\/\/www\.example\.com\//);
  assert.match(opened.stdout, /标题：Example Domain/);
  assert.match(opened.stdout, /状态：complete/);
  const readyChecks = cdp.calls.filter(
    (call) => call.method === 'Runtime.evaluate' && String(call.params.expression).includes('readyState'),
  );
  assert.equal(readyChecks.length, 1, '应先等地址落地，再只查一次 readyState');
  assert.ok(hrefChecks >= 3, '没有轮询页面自身的 location.href 就读页面状态');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('attach ↔ managed 切换会重建 CDP 连接', async () => {
  const dir = tempDataDir();
  const browser: Record<string, unknown> = {
    enabled: true,
    mode: 'attach',
    userDataDir: '',
    managedExecutable: '',
    readRequiresApproval: false,
    actionTimeoutSeconds: 30,
  };
  const settings = {
    get: () => ({
      exec: { commandTimeoutSeconds: 5, outputLimitBytes: 100_000, batchContinueOnFailure: false },
      browser,
    }),
  } as unknown as SettingsStore;
  const { managed } = managedStub({ port: 10812, path: '/devtools/browser/m' }, path.join(dir, MANAGED_PROFILE_DIR_NAME));
  const made: FakeCdp[] = [];
  const controller = new BrowserController({
    settings,
    dir,
    clientFactory: () => {
      const cdp = new FakeCdp((call) =>
        call.method === 'Target.getTargets' ? { targetInfos: pageTargets } : {},
      );
      made.push(cdp);
      return cdp;
    },
    managedFactory: () => managed,
    delay: async () => {},
    now: () => 1_700_000_000_000,
  });
  assert.equal((await controller.execute({ type: 'pages' })).exitCode, 0);
  assert.equal(made.length, 1);
  browser.mode = 'managed';
  assert.equal((await controller.execute({ type: 'pages' })).exitCode, 0);
  assert.equal(made.length, 2, '换了连接模式必须新建连接，不能继续用旧实例的 socket');
  assert.equal(made[0].connected, false, '旧连接应被释放');
  assert.equal((await controller.execute({ type: 'pages' })).exitCode, 0);
  assert.equal(made.length, 2, '同一种模式内复用连接');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('标签页编号按首次出现顺序稳定分配，不随 CDP 返回顺序漂移', async () => {
  const dir = tempDataDir();
  let listCalls = 0;
  const cdp = new FakeCdp((call) => {
    if (call.method === 'Target.getTargets') {
      listCalls += 1;
      const infos = [
        { targetId: 't1', type: 'page', title: '首页', url: 'https://example.com/' },
        { targetId: 't2', type: 'page', title: '订单', url: 'https://example.com/orders' },
      ];
      return { targetInfos: listCalls === 1 ? infos : [...infos].reverse() };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: 's1' };
    }
    return {};
  });
  const controller = new BrowserController({
    settings: settingsStub(),
    dir,
    clientFactory: () => cdp,
    delay: async () => {},
    now: () => 1_700_000_000_000,
  });
  const first = await controller.execute({ type: 'pages' });
  const second = await controller.execute({ type: 'pages' });
  assert.equal(first.exitCode, 0);
  assert.match(first.stdout, /\[1\] 首页/);
  assert.match(second.stdout, /\[1\] 首页/, 'CDP 换了顺序，编号不能跟着换');
  assert.match(second.stdout, /\[2\] 订单/);
  assert.ok(listCalls >= 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('browser_navigate 只读回自己导航的那个标签页，不看位置编号', async () => {
  const dir = tempDataDir();
  let hrefReads = 0;
  const cdp = new FakeCdp((call) => {
    if (call.method === 'Target.getTargets') {
      // 位置 [1] 是别的标签页：只要读回时按编号重查一次，就会读到 about:blank 并报错误结论。
      return {
        targetInfos: [
          { targetId: 't9', type: 'page', title: '', url: 'about:blank' },
          { targetId: 't2', type: 'page', title: 'Example Domain', url: 'https://example.com/' },
        ],
      };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: `s-${String(call.params.targetId)}` };
    }
    if (call.method === 'Runtime.evaluate') {
      const expression = String(call.params.expression);
      if (expression === 'location.href') {
        hrefReads += 1;
        return { result: { value: hrefReads === 1 ? 'https://example.com/' : 'https://example.com/x' } };
      }
      if (expression === 'document.readyState') {
        return { result: { value: 'complete' } };
      }
      return { result: { value: { title: '新页', url: 'https://example.com/x' } } };
    }
    if (call.method === 'Page.getNavigationHistory') {
      return { currentIndex: 0, entries: [{ id: 11 }] };
    }
    return {};
  });
  const controller = new BrowserController({
    settings: settingsStub(),
    dir,
    clientFactory: () => cdp,
    delay: async () => {},
    now: () => 1_700_000_000_000,
  });
  const nav = await controller.execute({ type: 'navigate', mode: 'url', url: 'https://example.com/x', pageId: 2 });
  assert.equal(nav.exitCode, 0, nav.error ?? nav.stdout);
  assert.match(nav.stdout, /导航完成（url）：https:\/\/example\.com\/x/);
  assert.doesNotMatch(nav.stdout, /⚠/);
  assert.equal(cdp.byMethod('Page.navigate')[0].sessionId, 's-t2');
  const reads = cdp.calls.filter((call) => call.method === 'Runtime.evaluate');
  assert.ok(reads.every((call) => call.sessionId === 's-t2'), '读回地址不能漂到别的标签页');
  assert.ok(hrefReads >= 2, '没有轮询页面自报的地址');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('导航后地址与目标不一致时，结论里明说而不是假装完成', async () => {
  const dir = tempDataDir();
  const cdp = new FakeCdp((call) => {
    if (call.method === 'Target.getTargets') {
      return { targetInfos: pageTargets };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: 's1' };
    }
    if (call.method === 'Runtime.evaluate') {
      const expression = String(call.params.expression);
      if (expression === 'location.href') {
        return { result: { value: 'about:blank' } };
      }
      if (expression === 'document.readyState') {
        return { result: { value: 'complete' } };
      }
      return { result: { value: { title: '', url: 'about:blank' } } };
    }
    return {};
  });
  const controller = new BrowserController({
    settings: settingsStub(),
    dir,
    clientFactory: () => cdp,
    delay: async () => {},
    now: () => 1_700_000_000_000,
  });
  const nav = await controller.execute({ type: 'navigate', mode: 'url', url: 'https://example.com/deep', pageId: 1 });
  assert.equal(nav.exitCode, 0);
  assert.match(nav.stdout, /⚠ 页面自报地址是 about:blank/);
  assert.match(nav.stdout, /和要求的是? ?https:\/\/example\.com\/deep/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('默认标签页消失会记进日志，并由 browser_status 吐出最近日志', async () => {
  const dir = tempDataDir();
  let alive = true;
  const cdp = new FakeCdp((call) => {
    if (call.method === 'Target.getTargets') {
      const infos = alive
        ? [
            { targetId: 't1', type: 'page', title: '首页', url: 'https://example.com/' },
            { targetId: 't2', type: 'page', title: '订单', url: 'https://example.com/orders' },
          ]
        : [{ targetId: 't2', type: 'page', title: '订单', url: 'https://example.com/orders' }];
      return { targetInfos: infos };
    }
    if (call.method === 'Target.attachToTarget') {
      return { sessionId: 's1' };
    }
    if (call.method === 'Runtime.evaluate') {
      const expression = String(call.params.expression);
      if (expression === 'document.readyState') {
        return { result: { value: 'complete' } };
      }
      return { result: { value: { title: '订单', url: 'https://example.com/orders' } } };
    }
    if (call.method === 'Browser.getVersion') {
      return { product: 'Edg/156.0.0.0' };
    }
    return {};
  });
  const logs: string[] = [];
  const controller = new BrowserController({
    settings: settingsStub(),
    dir,
    clientFactory: () => cdp,
    delay: async () => {},
    now: () => 1_700_000_000_000,
    log: (message) => {
      logs.push(message);
    },
  });
  // 先把默认页定在 t1，再让 t1 消失（模拟浏览器重启或标签被关）。
  const first = await controller.execute({ type: 'navigate', mode: 'url', url: 'https://example.com/', pageId: 1 });
  assert.equal(first.exitCode, 0);
  alive = false;
  const after = await controller.execute({ type: 'navigate', mode: 'reload' });
  assert.equal(after.exitCode, 0);
  assert.ok(
    logs.some((line) => line.includes('默认标签页 t1 已经不在了')),
    logs.join('\n'),
  );

  const status = await controller.execute({ type: 'status' });
  assert.match(status.stdout, /最近浏览器日志/);
  assert.match(status.stdout, /· .*默认标签页 t1 已经不在了/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('attach + 开关打开才挂授权代点，结论会进 browser_status', async () => {
  const dir = tempDataDir();
  const dataDir = tempDataDir();
  fs.writeFileSync(devToolsActivePortFile(dir), '9334\n/devtools/browser/consent', 'utf8');
  const consentCalls: ConsentOptions[] = [];
  const settle: Array<(value: ConsentOutcome) => void> = [];
  // 结论是异步 Promise，状态读的是回填后的字段，等多几个微任务轮次让它落地
  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  };
  let args: ClientFactoryArgs | null = null;
  const cdp = new FakeCdp((call) =>
    call.method === 'Target.getTargets'
      ? { targetInfos: pageTargets }
      : call.method === 'Browser.getVersion'
        ? { product: 'Edg/156.0.4314.58' }
        : {},
  );
  const controller = new BrowserController({
    settings: settingsStub({ userDataDir: dir, autoAcceptConsent: true }),
    dir: dataDir,
    clientFactory: (factoryArgs) => {
      args = factoryArgs;
      return cdp;
    },
    consent: (options) => {
      consentCalls.push(options);
      return {
        cancel: () => {},
        outcome: new Promise<ConsentOutcome>((resolve) => {
          settle.push(resolve);
        }),
      };
    },
    delay: async () => {},
  });

  const status = await controller.execute({ type: 'status' });
  assert.equal(status.exitCode, 0, status.error ?? '');
  assert.match(status.stdout, /授权自动同意：开/);
  assert.match(status.stdout, /重连时由 daemon 代点「允许」/);
  const guard = (args as ClientFactoryArgs | null)?.connectGuard;
  assert.equal(typeof guard, 'function', 'attach 且开关打开时必须传 connectGuard');
  assert.equal(consentCalls.length, 0, '没发起连接之前不该起监听');

  const handle = guard?.({ port: 9334, path: '/devtools/browser/consent' });
  assert.equal(consentCalls.length, 1, 'guard 调用即起授权监听');
  assert.equal(consentCalls[0].dir, dataDir, '脚本要落在 daemon 数据目录');
  assert.equal(consentCalls[0].budgetMs, 20_000, '监听预算要短于 CDP 连接超时，否则结论会被连接结果抢先');
  assert.equal(typeof handle?.cancel, 'function');
  handle?.cancel();

  settle[0]?.({ attempted: true, clicked: false, detail: '连接已有结果，停止授权监听' });
  await flush();
  const pending = await controller.execute({ type: 'status' });
  assert.match(pending.stdout, /上次授权监听：未点掉｜连接已有结果/);

  // 迟到回执走 onUpdate：那行必须从「未点掉」升级成「已自动点掉」，否则人会白跑一趟去手点
  const onUpdate = consentCalls[0].onUpdate;
  assert.equal(typeof onUpdate, 'function', '要能把迟到的结论回填进状态');
  onUpdate?.({
    attempted: true,
    clicked: true,
    detail: '已自动按下「允许」（命中文案：是否允许远程调试?，距离 146 像素，回执晚于连接结果）',
  });
  await flush();
  const after = await controller.execute({ type: 'status' });
  assert.match(after.stdout, /上次授权监听：已自动点掉｜已自动按下「允许」/);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('开关关掉或切托管模式就不代点，状态文案如实说明', async () => {
  const dir = tempDataDir();
  fs.writeFileSync(devToolsActivePortFile(dir), '9335\n/devtools/browser/noconsent', 'utf8');
  let consentUsed = 0;
  const build = (browser: Parameters<typeof settingsStub>[0]) => {
    let args: ClientFactoryArgs | null = null;
    const controller = new BrowserController({
      settings: settingsStub(browser),
      dir: tempDataDir(),
      clientFactory: (factoryArgs) => {
        args = factoryArgs;
        return new FakeCdp((call) =>
          call.method === 'Target.getTargets' ? { targetInfos: pageTargets } : {},
        );
      },
      consent: (options) => {
        consentUsed += 1;
        return { cancel: () => {}, outcome: Promise.resolve({ attempted: false, clicked: false, detail: '不该被调用' }) };
      },
      delay: async () => {},
    });
    return { controller, argsRef: () => args };
  };

  const off = build({ userDataDir: dir, autoAcceptConsent: false });
  const offStatus = await off.controller.execute({ type: 'status' });
  assert.equal(offStatus.exitCode, 0, offStatus.error ?? '');
  assert.match(offStatus.stdout, /授权自动同意：关/);
  assert.match(offStatus.stdout, /重连需人工点一次「允许」/);
  assert.equal(off.argsRef()?.connectGuard, undefined, '开关关了不该挂 guard');

  const managedDir = tempDataDir();
  const profileDir = path.join(managedDir, MANAGED_PROFILE_DIR_NAME);
  const { managed } = managedStub({ port: 10899, path: '/devtools/browser/m' }, profileDir);
  let managedArgs: ClientFactoryArgs | null = null;
  const managedController = new BrowserController({
    settings: settingsStub({ mode: 'managed' }),
    dir: managedDir,
    clientFactory: (factoryArgs) => {
      managedArgs = factoryArgs;
      return new FakeCdp((call) =>
        call.method === 'Target.getTargets' ? { targetInfos: pageTargets } : {},
      );
    },
    consent: (options) => {
      consentUsed += 1;
      return { cancel: () => {}, outcome: Promise.resolve({ attempted: false, clicked: false, detail: '不该被调用' }) };
    },
    managedFactory: () => managed,
    delay: async () => {},
  });
  const managedStatus = await managedController.execute({ type: 'status' });
  assert.equal(managedStatus.exitCode, 0, managedStatus.error ?? '');
  assert.equal((managedArgs as ClientFactoryArgs | null)?.connectGuard, undefined, '托管模式压根不弹气泡，不该挂 guard');
  assert.equal(consentUsed, 0, '两种情况下都不该起授权监听');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(managedDir, { recursive: true, force: true });
});
