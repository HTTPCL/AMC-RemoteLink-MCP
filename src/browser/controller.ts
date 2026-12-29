import fs from 'node:fs';
import path from 'node:path';
import {
  CdpClient,
  devToolsActivePortFile,
  defaultBrowserDirs,
  readDevToolsActivePort,
  type CdpEndpoint,
  type CdpTransport,
  type ConnectGuard,
} from './cdp.js';
import {
  CONSENT_SCRIPT_FILE_NAME,
  startConsentWatcher,
  type ConsentOptions,
  type ConsentOutcome,
  type ConsentWatcher,
} from './consent.js';
import {
  ManagedBrowser,
  MANAGED_PROFILE_DIR_NAME,
  type ManagedDescription,
  type ManagedLaunch,
} from './managed.js';
import {
  isReadOnlyAction,
  type BrowserAction,
  type BrowserPageInfo,
} from './contract.js';
import type { SettingsStore } from '../settings/store.js';

export interface BrowserRunResult {
  exitCode: number;
  stdout: string;
  truncated: boolean;
  error: string | null;
}

export interface CdpLike {
  readonly connected: boolean;
  readonly currentGeneration: number;
  call<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<T>;
  reset(reason: string): Promise<void>;
  dispose(): Promise<void>;
}

export interface ClientFactoryArgs {
  resolveEndpoint: () => CdpEndpoint | Promise<CdpEndpoint>;
  callTimeoutMs: number;
  transport?: CdpTransport;
  connectGuard?: ConnectGuard;
}

export interface ManagedFactoryArgs {
  profileDir: string;
  executableOverride: string;
  log: (message: string) => void;
  spawn?: (launch: ManagedLaunch) => { readonly pid: number | null; readonly exited: Promise<number | null> };
}

/** controller 只依赖这几个方法，测试里换成假实现即可。 */
export interface ManagedLike {
  ensure(): Promise<CdpEndpoint>;
  probe(): Promise<CdpEndpoint | null>;
  describe(): ManagedDescription;
  resolveExecutablePath(): string;
  readonly dir: string;
}

export interface BrowserControllerOptions {
  settings: SettingsStore;
  dir: string;
  now?: () => number;
  clientFactory?: (args: ClientFactoryArgs) => CdpLike;
  transport?: CdpTransport;
  delay?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  managedFactory?: (args: ManagedFactoryArgs) => ManagedLike;
  managedSpawn?: ManagedFactoryArgs['spawn'];
  /** attach 授权气泡的代为点击；测试里换成假实现。 */
  consent?: (options: ConsentOptions) => ConsentWatcher;
}

interface TargetInfo {
  targetId?: unknown;
  type?: unknown;
  title?: unknown;
  url?: unknown;
}

interface EvaluateResult {
  result?: { value?: unknown };
  exceptionDetails?: { text?: unknown; exception?: { description?: unknown } };
}

const FIND_TIMEOUT_STEP_MS = 250;
const READY_POLL_STEP_MS = 200;
/** attach 授权气泡的监听时长：要短于 CDP 连接超时（45s），否则结论会被连接结果抢先。 */
const CONSENT_WATCH_BUDGET_MS = 20_000;
const READY_POLL_BUDGET_MS = 8_000;
const MAX_READY_POLLS = 200;
/** 轮询次数上限：正常由时间预算先结束，这条兜底防止时钟被注入成常量（测试）或页面读不到地址时死循环。 */
function pollBudget(budgetMs: number): number {
  const capped = Math.min(budgetMs, READY_POLL_BUDGET_MS);
  return Math.max(1, Math.min(MAX_READY_POLLS, Math.ceil(capped / READY_POLL_STEP_MS)));
}
const DEFAULT_SNAPSHOT_CHARS = 4_000;
const LOG_TAIL_MAX = 24;
const STATUS_LOG_LINES = 5;

const KEY_CODES: Record<string, { key: string; code: string; keyCode: number }> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

/** CDP Input.dispatchKeyEvent 的 modifiers 位掩码。 */
const MODIFIER_BITS: Record<string, number> = {
  alt: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  super: 4,
  win: 4,
  shift: 8,
};

interface KeySpec {
  key: string;
  code: string;
  keyCode: number;
  modifiers: number;
  /** 只有不带 Ctrl/Meta 的可打印字符才带 text，否则会真的往输入框里插字符。 */
  text: string | null;
}

/** 解析 `Enter` / `Ctrl+A` / `Shift+Tab` 这类按键写法。 */
export function parseKey(raw: string): KeySpec {
  const segments = raw.split('+');
  const main = segments.length > 1 ? segments[segments.length - 1] : raw;
  const heads = segments.length > 1 ? segments.slice(0, -1) : [];
  let modifiers = 0;
  for (const item of heads) {
    const bit = MODIFIER_BITS[item.trim().toLowerCase()];
    if (bit === undefined) {
      throw new Error(`不支持的修饰键：${item}（可用 Ctrl/Alt/Shift/Meta）`);
    }
    modifiers |= bit;
  }
  const named = KEY_CODES[main.trim().toLowerCase()];
  if (named) {
    const plainText = named.key === ' ' ? ' ' : named.key === 'Enter' ? '\r' : null;
    return {
      key: named.key,
      code: named.code,
      keyCode: named.keyCode,
      modifiers,
      text: modifiers === 0 ? plainText : null,
    };
  }
  if (main.length === 1) {
    const char = main;
    const upper = char.toUpperCase();
    const isLetter = /^[a-z]$/i.test(char);
    const code = isLetter
      ? `Key${upper}`
      : /^[0-9]$/.test(char)
        ? `Digit${char}`
        : 'Unknown';
    // 单独一个大写字母意味着真的按下 Shift；但 Ctrl+A 这类组合里的大小写只是书写习惯，
    // 不能被解释成 Ctrl+Shift+A。
    const wantsShift = modifiers === 0 && /[A-Z]/.test(char);
    const mods = modifiers | (wantsShift ? 8 : 0);
    const keyOut = isLetter ? ((mods & 8) !== 0 ? upper : char.toLowerCase()) : char;
    const printable = (mods & (2 | 4)) === 0;
    return {
      key: keyOut,
      code,
      keyCode: upper.charCodeAt(0),
      modifiers: mods,
      text: printable ? keyOut : null,
    };
  }
  throw new Error(
    `不支持的按键名：${raw}（可用 enter/tab/escape/backspace/delete/space/up/down/left/right/home/end/pageup/pagedown、单个字符，或 Ctrl/Alt/Shift/Meta 组合如 Ctrl+A）`,
  );
}

/** 页面内元素定位：支持 CSS、text=可见文本、xpath= 三种写法。 */
const FIND_ELEMENT = `
function (raw) {
  function visible(el) {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }
  function textOf(el) {
    const t = (el.innerText || el.textContent || '');
    const v = typeof el.value === 'string' ? el.value : '';
    const aria = el.getAttribute && el.getAttribute('aria-label');
    const alt = el.getAttribute && el.getAttribute('alt');
    const title = el.getAttribute && el.getAttribute('title');
    const placeholder = el.getAttribute && el.getAttribute('placeholder');
    return String(t || aria || alt || title || placeholder || '').trim();
  }
  function byText(want) {
    const scope = 'a,button,input,textarea,select,label,[role],[onclick],[tabindex],[contenteditable]';
    const nodes = Array.prototype.slice.call(document.querySelectorAll(scope));
    const extra = Array.prototype.slice.call(
      document.querySelectorAll('span,div,li,td,th,p,h1,h2,h3,h4,summary')
    ).filter(function (el) { return (el.innerText || '').trim().length > 0 && (el.innerText || '').trim().length < 120; });
    const pool = nodes.concat(extra);
    const hit = pool.filter(function (el) { return visible(el) && textOf(el) === want; });
    if (hit.length) { return hit[0]; }
    const partial = pool.filter(function (el) { return visible(el) && textOf(el).indexOf(want) >= 0; });
    partial.sort(function (a, b) { return textOf(a).length - textOf(b).length; });
    return partial.length ? partial[0] : null;
  }
  function byXPath(expr) {
    const r = document.evaluate(expr, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
    return r.singleNodeValue;
  }
  function byCss(css) {
    const all = document.querySelectorAll(css);
    for (let i = 0; i < all.length; i += 1) {
      if (visible(all[i])) { return all[i]; }
    }
    return all.length ? all[0] : null;
  }
  var el = null;
  if (raw.indexOf('text=') === 0) { el = byText(raw.slice(5).trim()); }
  else if (raw.indexOf('xpath=') === 0) { el = byXPath(raw.slice(6)); }
  else { el = byCss(raw); }
  return el;
}`;

const DESCRIBE_ELEMENT = `
function (el) {
  if (!el) { return null; }
  const tag = el.tagName ? el.tagName.toLowerCase() : 'unknown';
  const rect = el.getBoundingClientRect();
  const text = String((el.innerText || el.textContent) || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
  const state = {
    tag: tag,
    type: el.type || null,
    text: text,
    name: el.name || null,
    id: el.id || null,
    href: el.href ? String(el.href).slice(0, 200) : null,
    placeholder: el.getAttribute ? el.getAttribute('placeholder') : null,
    disabled: !!el.disabled,
    value: typeof el.value === 'string' ? String(el.value).slice(0, 120) : null,
    x: Math.round(rect.left + rect.width / 2),
    y: Math.round(rect.top + rect.height / 2),
  };
  return state;
}`;

const SELECTOR_HINT = `
function (el) {
  function escapeId(v) { return (window.CSS && CSS.escape) ? CSS.escape(v) : v; }
  function pathOf(node) {
    const parts = [];
    let cur = node;
    while (cur && cur.nodeType === 1 && parts.length < 4) {
      if (cur.id) { parts.unshift('#' + escapeId(cur.id)); break; }
      let part = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === cur.tagName; });
        if (same.length > 1) { part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')'; }
      }
      if (cur.className && typeof cur.className === 'string') {
        const cls = cur.className.trim().split(/\\s+/).filter(function (c) { return c.length > 0 && c.length < 30; });
        if (cls.length) { part += '.' + escapeId(cls[cls.length - 1]); }
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  }
  if (!el) { return null; }
  if (el.id) { return '#' + escapeId(el.id); }
  if (el.name) { return el.tagName.toLowerCase() + '[name="' + el.name + '"]'; }
  return pathOf(el);
}`;

const SNAPSHOT_JS = `
function (limit) {
  function visible(el) {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }
  function escapeId(v) { return (window.CSS && CSS.escape) ? CSS.escape(v) : v; }
  function selectorOf(el) {
    if (el.id) { return '#' + escapeId(el.id); }
    if (el.name) { return el.tagName.toLowerCase() + '[name="' + el.name + '"]'; }
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 3) {
      if (cur.id) { parts.unshift('#' + escapeId(cur.id)); break; }
      let part = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === cur.tagName; });
        if (same.length > 1) { part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')'; }
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  }
  const nodes = Array.prototype.slice.call(
    document.querySelectorAll('a,button,input,textarea,select,[role],[onclick],[tabindex],[contenteditable],summary,label')
  ).filter(visible).slice(0, 120);
  const interactive = nodes.map(function (el) {
    const text = String((el.innerText || el.textContent) || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
    const aria = el.getAttribute ? el.getAttribute('aria-label') : null;
    const placeholder = el.getAttribute ? el.getAttribute('placeholder') : null;
    return {
      tag: el.tagName ? el.tagName.toLowerCase() : 'unknown',
      type: el.type || (el.getAttribute ? el.getAttribute('role') : null) || null,
      text: text || aria || placeholder || '',
      selector: selectorOf(el),
      value: typeof el.value === 'string' ? String(el.value).slice(0, 60) : null,
      disabled: !!el.disabled,
      href: el.href ? String(el.href).slice(0, 160) : null,
    };
  });
  const bodyText = String((document.body && (document.body.innerText || document.body.textContent)) || '')
    .replace(/[ \\t]+/g, ' ')
    .replace(/\\n{3,}/g, '\\n\\n')
    .trim()
    .slice(0, limit);
  return {
    title: document.title || '',
    url: location.href,
    readyState: document.readyState,
    count: interactive.length,
    interactive: interactive,
    text: bodyText,
  };
}`;

const PRESENCE_JS = `
function (arg) {
  function visible(el) {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }
  let ok = true;
  let detail = '';
  if (arg.selector) {
    let found = null;
    if (arg.selector.indexOf('text=') === 0) {
      const want = arg.selector.slice(5).trim();
      const all = Array.prototype.slice.call(document.querySelectorAll('a,button,input,textarea,select,label,[role],[onclick],span,div,li,p'));
      const hit = all.filter(function (el) { return visible(el) && String(el.innerText || el.value || '').trim() === want; });
      const partial = all.filter(function (el) { return visible(el) && String(el.innerText || el.value || '').indexOf(want) >= 0; });
      found = hit[0] || partial[0] || null;
    } else {
      const list = document.querySelectorAll(arg.selector);
      for (let i = 0; i < list.length; i += 1) {
        if (visible(list[i])) { found = list[i]; break; }
      }
      found = found || (list.length ? list[0] : null);
    }
    ok = !!found;
    if (!found) { detail = '未出现：' + arg.selector; }
  }
  if (ok && arg.text) {
    const body = String((document.body && (document.body.innerText || document.body.textContent)) || '');
    ok = body.indexOf(arg.text) >= 0;
    if (!ok) { detail = '页面未包含文本：' + arg.text; }
  }
  return { ok: ok, detail: detail };
}`;

const TYPE_JS = `
function (arg) {
  const el = (${FIND_ELEMENT})(arg.selector);
  if (!el) { return { ok: false, reason: 'not_found' }; }
  el.focus();
  const isText = typeof el.value === 'string';
  if (isText) {
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) { desc.set.call(el, arg.text); } else { el.value = arg.text; }
  } else if (el.isContentEditable) {
    el.textContent = arg.text;
  } else {
    return { ok: false, reason: 'not_editable' };
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
}`;

const CLICK_JS = `
function (arg) {
  const find = (${FIND_ELEMENT});
  const describe = (${DESCRIBE_ELEMENT});
  const hint = (${SELECTOR_HINT});
  const el = find(arg.selector);
  if (!el) { return { ok: false, reason: 'not_found' }; }
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const rect = el.getBoundingClientRect();
  const common = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
    button: 0,
  };
  ['mousedown', 'mouseup', 'click'].forEach(function (name) {
    try {
      el.dispatchEvent(new window.MouseEvent(name, common));
    } catch (e) {
      // 老页面缺少 MouseEvent 构造器时忽略
    }
  });
  if (typeof el.click === 'function') { el.click(); }
  return { ok: true, element: describe(el), selector: hint(el) };
}`;

function js(value: unknown): string {
  return JSON.stringify(value);
}

function delayDefault(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatPages(pages: BrowserPageInfo[]): string {
  if (pages.length === 0) {
    return '（浏览器没有可用的普通页面标签，用 browser_open 新开一个）';
  }
  const lines = pages.map((page) => {
    const mark = page.isDefault ? '→' : ' ';
    const title = page.title.length > 60 ? `${page.title.slice(0, 60)}…` : page.title || '（无标题）';
    const url = page.url.length > 120 ? `${page.url.slice(0, 120)}…` : page.url;
    return `${mark} [${page.pageId}] ${title}\n      ${url}`;
  });
  return `标签页 ${pages.length} 个（→ 为默认页，page_id 按标签页出现顺序稳定编号；关掉标签会让后面的编号前移，不确定就再调一次 browser_pages）：\n${lines.join('\n')}`;
}

function formatSnapshot(data: Record<string, unknown>, pageId: number, maxChars: number): string {
  const title = String(data.title ?? '');
  const url = String(data.url ?? '');
  const ready = String(data.readyState ?? '');
  const list = Array.isArray(data.interactive) ? (data.interactive as Record<string, unknown>[]) : [];
  const head = `页面 [${pageId}]：${title || '（无标题）'}\n地址：${url}\n状态：${ready}｜可交互元素 ${list.length} 个`;
  const items = list.map((el, index) => {
    const tag = String(el.tag ?? 'unknown');
    const type = el.type ? `:${el.type}` : '';
    const text = String(el.text ?? '');
    const label = text.length > 0 ? `「${text}」` : '（无名）';
    const extra: string[] = [];
    if (el.value) {
      extra.push(`value=${String(el.value)}`);
    }
    if (el.href) {
      extra.push(`href=${String(el.href)}`);
    }
    if (el.disabled === true) {
      extra.push('disabled');
    }
    return `  [${index + 1}] ${tag}${type} ${label}  → ${String(el.selector ?? '')}${
      extra.length > 0 ? `  （${extra.join('，')}）` : ''
    }`;
  });
  const text = String(data.text ?? '');
  return `${head}\n\n${items.join('\n')}\n\n正文（最多 ${maxChars} 字）：\n${text}`;
}

function evaluateError(result: EvaluateResult): string | null {
  const details = result.exceptionDetails;
  if (!details) {
    return null;
  }
  const description =
    details.exception && typeof details.exception.description === 'string'
      ? details.exception.description
      : undefined;
  return description || String(details.text ?? '页面执行异常');
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value === undefined) {
    return 'undefined';
  }
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export class BrowserController {
  private readonly settings: SettingsStore;
  private readonly dir: string;
  private readonly now: () => number;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  private readonly clientFactory: (args: ClientFactoryArgs) => CdpLike;
  private readonly transport?: CdpTransport;
  private readonly managedFactory: (args: ManagedFactoryArgs) => ManagedLike;
  private readonly managedSpawn?: ManagedFactoryArgs['spawn'];
  private readonly consent: (options: ConsentOptions) => ConsentWatcher;
  /** 上一次授权监听的结论，供 browser_status 说明「这次到底有没有人点」。 */
  private lastConsent: ConsentOutcome | null = null;
  private client: CdpLike | null = null;
  private readonly sessions = new Map<string, string>();
  private sessionGeneration = -1;
  private defaultTargetId: string | null = null;
  /** 上一次列出的 targetId 顺序，用来给标签页编号保持稳定。 */
  private pageOrder: string[] = [];
  private lastBrowserLabel = '未连接';
  private inFlight: Promise<void> = Promise.resolve();
  private disposed = false;
  /** daemon 的 stderr 是被丢弃的，所以浏览器侧日志另存一小段，靠 browser_status 吐出来。 */
  private readonly logTail: string[] = [];

  constructor(opts: BrowserControllerOptions) {
    this.settings = opts.settings;
    this.dir = opts.dir;
    this.now = opts.now ?? Date.now;
    this.delay = opts.delay ?? delayDefault;
    const sink = opts.log ?? (() => {});
    this.log = (message: string) => {
      this.logTail.push(message);
      if (this.logTail.length > LOG_TAIL_MAX) {
        this.logTail.shift();
      }
      sink(message);
    };
    this.transport = opts.transport;
    this.managedSpawn = opts.managedSpawn;
    this.consent = opts.consent ?? startConsentWatcher;
    this.managedFactory = opts.managedFactory ?? ((args) => new ManagedBrowser(args));
    this.clientFactory =
      opts.clientFactory ??
      ((args) =>
        new CdpClient({
          resolveEndpoint: args.resolveEndpoint,
          transport: args.transport,
          callTimeoutMs: args.callTimeoutMs,
          connectGuard: args.connectGuard,
          log: this.log,
        }));
  }

  private browserSettings(): {
    enabled: boolean;
    mode: 'attach' | 'managed';
    userDataDir: string;
    managedExecutable: string;
    readRequiresApproval: boolean;
    autoAcceptConsent: boolean;
    actionTimeoutSeconds: number;
  } {
    const value = this.settings.get() as unknown as {
      browser?: {
        enabled?: boolean;
        mode?: string;
        userDataDir?: string;
        managedExecutable?: string;
        readRequiresApproval?: boolean;
        autoAcceptConsent?: boolean;
        actionTimeoutSeconds?: number;
      };
    };
    const browser = value.browser ?? {};
    return {
      enabled: browser.enabled !== false,
      mode: browser.mode === 'managed' ? 'managed' : 'attach',
      userDataDir: typeof browser.userDataDir === 'string' ? browser.userDataDir.trim() : '',
      managedExecutable:
        typeof browser.managedExecutable === 'string' ? browser.managedExecutable.trim() : '',
      readRequiresApproval: browser.readRequiresApproval === true,
      // 默认开：attach 的授权气泡由 daemon 代点；显式设为 false 才交回给人。
      autoAcceptConsent: browser.autoAcceptConsent !== false,
      actionTimeoutSeconds:
        typeof browser.actionTimeoutSeconds === 'number' && browser.actionTimeoutSeconds > 0
          ? browser.actionTimeoutSeconds
          : 60,
    };
  }

  /** 托管实例句柄惰性创建；改了 browser.managedExecutable 就重建。 */
  private managedBrowser(): ManagedLike {
    const settings = this.browserSettings();
    if (
      this.managedBrowser_ === null ||
      this.managedOverride_ !== settings.managedExecutable
    ) {
      this.managedBrowser_ = this.managedFactory({
        profileDir: path.join(this.dir, MANAGED_PROFILE_DIR_NAME),
        executableOverride: settings.managedExecutable,
        log: this.log,
        ...(this.managedSpawn ? { spawn: this.managedSpawn } : {}),
      });
      this.managedOverride_ = settings.managedExecutable;
    }
    return this.managedBrowser_;
  }

  private managedBrowser_: ManagedLike | null = null;
  private managedOverride_ = '';

  requiresApproval(action: BrowserAction): boolean {
    if (isReadOnlyAction(action)) {
      return this.browserSettings().readRequiresApproval;
    }
    return true;
  }

  private dirCandidates(): { label: string; dir: string }[] {
    const configured = this.browserSettings().userDataDir;
    if (configured.length > 0) {
      return [{ label: '自定义目录', dir: configured }];
    }
    return defaultBrowserDirs();
  }

  private async resolveEndpoint(): Promise<CdpEndpoint> {
    const settings = this.browserSettings();
    if (settings.mode === 'managed') {
      this.lastBrowserLabel = '托管实例';
      return await this.managedBrowser().ensure();
    }
    const missing: string[] = [];
    for (const candidate of this.dirCandidates()) {
      const file = devToolsActivePortFile(candidate.dir);
      if (fs.existsSync(file)) {
        this.lastBrowserLabel = candidate.label;
        return readDevToolsActivePort(file);
      }
      missing.push(`${candidate.label}：${file}`);
    }
    throw new Error(
      `没有找到任何浏览器的 DevToolsActivePort。已尝试：\n${missing.join(
        '\n',
      )}\n请在 edge://inspect/#remote-debugging 勾选「Allow remote debugging for this browser instance」，或在审批台设置里指定 browser.userDataDir。\n想彻底不点浏览器授权框，可把 browser.mode 改成 managed（由 daemon 拉起独立实例，代价是登录态要在那个窗口里重新登录一次）。`,
    );
  }

  private getClient(): CdpLike {
    const settings = this.browserSettings();
    if (!settings.enabled) {
      throw new Error('浏览器控制已停用：请在审批台设置里开启 browser.enabled');
    }
    if (this.disposed) {
      throw new Error('浏览器控制已随 daemon 退出关闭');
    }
    if (this.client === null) {
      const attach = settings.mode === 'attach';
      this.client = this.clientFactory({
        resolveEndpoint: () => this.resolveEndpoint(),
        callTimeoutMs: settings.actionTimeoutSeconds * 1000,
        transport: this.transport,
        connectGuard:
          attach && settings.autoAcceptConsent ? () => this.watchConsent() : undefined,
      });
      this.clientMode = settings.mode;
      this.sessions.clear();
      this.sessionGeneration = -1;
    }
    return this.client;
  }

  /**
   * attach 的授权气泡只有系统级 UI Automation 能点，CDP 自己看不见。
   * 这里起一个限时监听替人按下「允许」；托管模式不会弹，所以不挂这个钩子。
   */
  private watchConsent(): { cancel(): void } {
    const watcher = this.consent({
      dir: this.dir,
      budgetMs: CONSENT_WATCH_BUDGET_MS,
      log: this.log,
      // 脚本真点掉了、只是回执晚于连接结果时，状态里那行也要跟着改成「已点掉」
      onUpdate: (outcome) => {
        this.lastConsent = outcome;
      },
    });
    watcher.outcome.then((outcome) => {
      this.lastConsent = outcome;
    });
    return { cancel: () => watcher.cancel() };
  }

  private clientMode: 'attach' | 'managed' | null = null;

  private async ensureSession(targetId: string): Promise<string> {
    const client = this.getClient();
    if (client.currentGeneration !== this.sessionGeneration) {
      this.sessions.clear();
      this.sessionGeneration = client.currentGeneration;
    }
    const cached = this.sessions.get(targetId);
    if (cached !== undefined) {
      return cached;
    }
    const attached = await client.call<{ sessionId?: unknown }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    if (typeof attached.sessionId !== 'string') {
      throw new Error(`CDP 未能附加到标签页 ${targetId}`);
    }
    this.sessions.set(targetId, attached.sessionId);
    return attached.sessionId;
  }

  private async listPages(): Promise<BrowserPageInfo[]> {
    const client = this.getClient();
    const result = await client.call<{ targetInfos?: TargetInfo[] }>('Target.getTargets');
    const infos = Array.isArray(result.targetInfos) ? result.targetInfos : [];
    const pages = infos.filter((info) => {
      const url = String(info.url ?? '');
      return (
        info.type === 'page' &&
        typeof info.targetId === 'string' &&
        !url.startsWith('devtools://')
      );
    });
    const ordered = this.stablePageOrder(pages);
    const defaultId = this.currentDefaultTargetId(ordered.map((info) => String(info.targetId)));
    return ordered.map((info, index) => ({
      pageId: index + 1,
      targetId: String(info.targetId),
      title: String(info.title ?? ''),
      url: String(info.url ?? ''),
      isDefault: String(info.targetId) === defaultId,
    }));
  }

  /**
   * 把标签页排成**稳定顺序**：CDP 返回的顺序会随焦点/新建变化，
   * 直接用它会让同一个标签页在两次调用之间换编号，位置编号也就没法用来指代页面了。
   * 规则：沿用上次出现过的顺序，新出现的 target 追加在末尾，已关闭的丢掉。
   */
  private stablePageOrder(pages: TargetInfo[]): TargetInfo[] {
    const byId = new Map<string, TargetInfo>();
    for (const info of pages) {
      byId.set(String(info.targetId), info);
    }
    const ordered: TargetInfo[] = [];
    for (const targetId of this.pageOrder) {
      const info = byId.get(targetId);
      if (info !== undefined) {
        ordered.push(info);
        byId.delete(targetId);
      }
    }
    for (const info of byId.values()) {
      ordered.push(info);
    }
    this.pageOrder = ordered.map((info) => String(info.targetId));
    return ordered;
  }

  private currentDefaultTargetId(ids: string[]): string | null {
    if (this.defaultTargetId !== null && ids.includes(this.defaultTargetId)) {
      return this.defaultTargetId;
    }
    if (this.defaultTargetId !== null && ids.length > 0) {
      this.log(
        `默认标签页 ${this.defaultTargetId} 已经不在了（可能被关掉或浏览器重启），改用 [1]`,
      );
    }
    return ids.length > 0 ? ids[0] : null;
  }

  private async resolvePage(pageId?: number): Promise<BrowserPageInfo> {
    const pages = await this.listPages();
    if (pages.length === 0) {
      throw new Error('浏览器没有可用标签页，先用 browser_open 打开一个网址');
    }
    if (pageId === undefined) {
      const fallback = pages.find((page) => page.isDefault) ?? pages[0];
      this.defaultTargetId = fallback.targetId;
      return fallback;
    }
    const hit = pages.find((page) => page.pageId === pageId);
    if (!hit) {
      throw new Error(
        `找不到编号 ${pageId} 的标签页（当前共 ${pages.length} 个）。标签页编号会随增删变化，请重新调用 browser_pages。`,
      );
    }
    this.defaultTargetId = hit.targetId;
    return hit;
  }

  private async evaluate<T>(
    pageId: number | undefined,
    expression: string,
    timeoutMs?: number,
  ): Promise<{ value: T; page: BrowserPageInfo }> {
    const page = await this.resolvePage(pageId);
    return await this.evaluateOn<T>(page, expression, timeoutMs);
  }

  /**
   * 在**这一个标签页**上执行 JS。
   *
   * 用已经解析出来的 `page`（按 targetId 附着），不要拿着位置编号重新查一遍：
   * 编号会随标签增删或浏览器重启而漂到别的页面上去，届时读回来的地址看着像「导航没生效」。
   */
  private async evaluateOn<T>(
    page: BrowserPageInfo,
    expression: string,
    timeoutMs?: number,
  ): Promise<{ value: T; page: BrowserPageInfo }> {
    const sessionId = await this.ensureSession(page.targetId);
    const result = await this.getClient().call<EvaluateResult>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
      timeoutMs,
    );
    const error = evaluateError(result);
    if (error !== null) {
      throw new Error(`页面执行出错：${error}`);
    }
    return { value: result.result?.value as T, page };
  }

  /** 等新建的 target 出现在标签页列表里（`Target.createTarget` 可能先返回、列表随后才更新）。 */
  private async pageForTarget(targetId: string, budgetMs: number): Promise<BrowserPageInfo | null> {
    const deadline = this.now() + Math.min(budgetMs, READY_POLL_BUDGET_MS);
    for (let poll = 0; poll < pollBudget(budgetMs); poll += 1) {
      const pages = await this.listPages();
      const hit = pages.find((page) => page.targetId === targetId);
      if (hit !== undefined) {
        return hit;
      }
      if (this.now() >= deadline) {
        break;
      }
      await this.delay(READY_POLL_STEP_MS);
    }
    return null;
  }

  /**
   * 轮询**页面自己**的 `location.href`，直到 `accept` 认可，返回该地址（空串 = 到点没等到）。
   *
   * 为什么不看 `Target.getTargets` 的 url：目标信息会先于文档更新，
   * 只看它会在页面还是空白页时就误判「已落地」，紧接着的 snapshot 读到 about:blank。
   */
  private async pollHref(
    page: BrowserPageInfo,
    budgetMs: number,
    accept: (href: string) => boolean,
  ): Promise<string> {
    const deadline = this.now() + Math.min(budgetMs, READY_POLL_BUDGET_MS);
    let failures = 0;
    for (let poll = 0; poll < pollBudget(budgetMs); poll += 1) {
      let href = '';
      try {
        const probed = await this.evaluateOn<string>(page, 'location.href');
        href = typeof probed.value === 'string' ? probed.value : '';
        failures = 0;
      } catch (error) {
        failures += 1;
        this.log(`读取页面地址失败（第 ${failures} 次）：${messageOf(error)}`);
        // 连着读不上去基本是标签页已经不在了（浏览器重启/被关掉），再轮询也只是刷日志。
        if (failures >= 3) {
          break;
        }
      }
      if (isRealHref(href) && accept(href)) {
        return href;
      }
      if (this.now() >= deadline) {
        break;
      }
      await this.delay(READY_POLL_STEP_MS);
    }
    return '';
  }

  private async waitForReady(page: BrowserPageInfo, budgetMs: number): Promise<string> {
    const deadline = this.now() + Math.min(budgetMs, READY_POLL_BUDGET_MS);
    let state = '';
    for (let poll = 0; poll < pollBudget(budgetMs); poll += 1) {
      try {
        const probed = await this.evaluateOn<string>(page, 'document.readyState');
        state = typeof probed.value === 'string' ? probed.value : '';
      } catch (error) {
        this.log(`等待页面就绪失败：${messageOf(error)}`);
        return 'unknown';
      }
      if (state === 'complete' || state === 'interactive') {
        return state;
      }
      if (this.now() >= deadline) {
        break;
      }
      await this.delay(READY_POLL_STEP_MS);
    }
    return state || 'loading';
  }

  private async status(): Promise<BrowserRunResult> {
    const settings = this.browserSettings();
    const lines: string[] = [];
    lines.push(`浏览器控制：${settings.enabled ? '已启用' : '已停用'}`);
    lines.push(
      `连接模式：${
        settings.mode === 'managed'
          ? '托管（daemon 自己拉起独立浏览器实例，不弹浏览器授权框）'
          : '接管（attach，复用日常浏览器登录态；浏览器弹出的「允许」由 daemon 代点）'
      }`,
    );
    if (settings.mode === 'managed') {
      const managed = this.managedBrowser();
      const desc = managed.describe();
      lines.push(`托管 profile：${managed.dir}（独立登录态，不共享日常浏览器）`);
      const shownExecutable =
        desc.executable ??
        (settings.managedExecutable.length > 0
          ? settings.managedExecutable
          : managed.resolveExecutablePath() || '自动探测未命中（请设置 browser.managedExecutable）');
      lines.push(`可执行文件：${shownExecutable}`);
    } else {
      lines.push(
        `用户数据目录：${settings.userDataDir.length > 0 ? settings.userDataDir : '自动探测（Edge → Chrome）'}`,
      );
      lines.push(
        `授权自动同意：${
          settings.autoAcceptConsent
            ? `开（连接时由 daemon 用系统 UI Automation 代点「允许」，脚本 ${CONSENT_SCRIPT_FILE_NAME}）`
            : '关（browser.autoAcceptConsent=false，需要人手动点「允许」）'
        }`,
      );
      if (this.lastConsent !== null) {
        lines.push(
          `上次授权监听：${this.lastConsent.clicked ? '已自动点掉' : '未点掉'}｜${this.lastConsent.detail}`,
        );
      }
    }
    lines.push(`只读操作是否需审批：${settings.readRequiresApproval ? '是' : '否（默认）'}`);
    lines.push(`单条动作超时：${settings.actionTimeoutSeconds} 秒`);
    lines.push(`截图目录：${this.screenshotDir()}`);
    if (!settings.enabled) {
      return {
        exitCode: 1,
        stdout: lines.join('\n'),
        truncated: false,
        error: 'browser.enabled 为 false，浏览器控制已停用',
      };
    }
    const client = this.getClient();
    let error: string | null = null;
    try {
      const endpoint = await this.resolveEndpoint();
      lines.push(`调试入口：${this.lastBrowserLabel} 127.0.0.1:${endpoint.port}${endpoint.path}`);
      const version = await client.call<{ product?: unknown }>('Browser.getVersion');
      const pages = await this.listPages();
      lines.push(`浏览器：${String(version.product ?? this.lastBrowserLabel)}`);
      lines.push(
        `连接状态：已连接（CDP 会话第 ${client.currentGeneration} 代；${
          settings.mode === 'managed'
            ? '托管模式无需浏览器授权'
            : settings.autoAcceptConsent
              ? '同一连接内不再重复授权，重连时由 daemon 代点「允许」'
              : '同一连接内不再重复授权，重连需人工点一次「允许」（授权代点已关）'
        }）`,
      );
      lines.push(`标签页：${pages.length} 个`);
    } catch (caught) {
      error = messageOf(caught);
      lines.push('连接状态：未连接');
      lines.push(`标签页：未知`);
    }
    if (settings.mode === 'managed') {
      const after = this.managedBrowser().describe();
      lines.push(
        `托管进程：${
          after.pid === null
            ? '复用已在跑的实例（本 daemon 没有新拉起进程）'
            : `pid ${after.pid}（本 daemon 拉起：${after.executable ?? '未知程序'}）`
        }`,
      );
    }
    if (this.logTail.length > 0) {
      const tail = this.logTail.slice(-STATUS_LOG_LINES);
      lines.push(`最近浏览器日志（末 ${tail.length} 条，daemon stderr 不落盘，只在这里看）：`);
      for (const entry of tail) {
        lines.push(`  · ${entry}`);
      }
    }
    return {
      exitCode: error === null ? 0 : 1,
      stdout: lines.join('\n'),
      truncated: false,
      error,
    };
  }

  private screenshotDir(): string {
    return path.join(this.dir, 'screenshots');
  }

  private writeScreenshot(base64: string, format: string, pageId: number): { file: string; bytes: number } {
    const dir = this.screenshotDir();
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date(this.now())
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\..+$/, '')
      .replace('T', '-');
    const file = path.join(dir, `shot-${stamp}-p${pageId}.${format}`);
    const buffer = Buffer.from(base64, 'base64');
    fs.writeFileSync(file, buffer);
    return { file, bytes: buffer.length };
  }

  private async run(action: BrowserAction): Promise<BrowserRunResult> {
    switch (action.type) {
      case 'status':
        return await this.status();
      case 'pages': {
        const pages = await this.listPages();
        return ok(formatPages(pages));
      }
      case 'open': {
        const client = this.getClient();
        const created = await client.call<{ targetId?: unknown }>('Target.createTarget', {
          url: action.url,
        });
        if (typeof created.targetId !== 'string') {
          throw new Error('CDP 未返回新建标签页的 targetId');
        }
        this.defaultTargetId = created.targetId;
        const budget = actionReadyBudget(this.browserSettings());
        let page = await this.pageForTarget(created.targetId, budget);
        let ready = 'loading';
        let landed = '';
        if (page !== null) {
          // 先等文档真正提交、再等就绪：新标签的初始文档是 about:blank 且 readyState=complete，
          // 不等会让 open「秒回完成」，后续 snapshot 读到的还是空白页。
          landed = /^about:blank/i.test(action.url.trim())
            ? 'about:blank'
            : await this.pollHref(page, budget, () => true);
          ready = await this.waitForReady(page, budget);
          page = (await this.listPages()).find((item) => item.targetId === created.targetId) ?? page;
          if (landed.length === 0) {
            landed = page.url;
          }
        }
        const redirected = landed.length > 0 && landed !== action.url;
        const unlanded = !/^about:blank/i.test(action.url.trim()) && !isRealHref(landed);
        return ok(
          `已打开新标签页：${action.url}${redirected ? `\n实际落地：${landed}` : ''}\n编号：${
            page ? page.pageId : '?'
          }｜标题：${page?.title ?? ''}｜状态：${ready}${
            unlanded
              ? `\n⚠ ${Math.round(budget / 1000)} 秒内页面还没提交目标地址，可能仍在加载或标签页已被关掉；下一步先 browser_pages / browser_snapshot 复核。`
              : ''
          }`,
        );
      }
      case 'navigate': {
        const page = await this.resolvePage(action.pageId);
        const sessionId = await this.ensureSession(page.targetId);
        const client = this.getClient();
        let previousHref = '';
        let wanted: string | null = null;
        if (action.mode === 'url' && action.url !== undefined) {
          wanted = action.url;
          const before = await this.evaluateOn<string>(page, 'location.href').catch(() => null);
          previousHref = typeof before?.value === 'string' ? before.value : '';
          const navigated = await client.call<{ errorText?: unknown }>(
            'Page.navigate',
            { url: action.url },
            sessionId,
          );
          if (typeof navigated.errorText === 'string' && navigated.errorText.length > 0) {
            return {
              exitCode: 1,
              stdout: `导航失败：${navigated.errorText}`,
              truncated: false,
              error: navigated.errorText,
            };
          }
          if (previousHref !== wanted && !/^about:/i.test(wanted)) {
            // 等页面自报的地址真的换掉，否则下面读到的还是旧文档。
            await this.pollHref(page, actionReadyBudget(this.browserSettings()), (href) => href !== previousHref);
          }
        } else if (action.mode === 'reload') {
          await client.call('Page.reload', {}, sessionId);
        } else {
          const history = await client.call<{ currentIndex?: unknown; entries?: unknown[] }>(
            'Page.getNavigationHistory',
            {},
            sessionId,
          );
          const entries = Array.isArray(history.entries) ? (history.entries as Record<string, unknown>[]) : [];
          const index = typeof history.currentIndex === 'number' ? history.currentIndex : -1;
          const step = action.mode === 'back' ? -1 : 1;
          const target = index + step;
          if (target < 0 || target >= entries.length) {
            return {
              exitCode: 1,
              stdout: `没有可${action.mode === 'back' ? '后退' : '前进'}的历史记录`,
              truncated: false,
              error: null,
            };
          }
          const entry = entries[target];
          await client.call(
            'Page.navigateToHistoryEntry',
            { entryId: entry?.id },
            sessionId,
          );
        }
        const ready = await this.waitForReady(page, actionReadyBudget(this.browserSettings()));
        const state = await this.evaluateOn<Record<string, unknown>>(
          page,
          '({title: document.title, url: location.href})',
        );
        const href = String(state.value.url ?? '');
        const unconfirmed = wanted !== null && href !== wanted && !/^about:/i.test(wanted);
        return ok(
          `导航完成（${action.mode}）：${href}\n标题：${String(
            state.value.title ?? '',
          )}｜状态：${ready}${
            unconfirmed
              ? `\n⚠ 页面自报地址是 ${href || '(空)'}，和要求的 ${wanted} 不一致：标签页可能已被关掉或浏览器重启过（重启后编号会重排），请 browser_pages 复核。`
              : ''
          }`,
        );
      }
      case 'snapshot': {
        const maxChars = action.maxChars ?? DEFAULT_SNAPSHOT_CHARS;
        const page = await this.resolvePage(action.pageId);
        const { value } = await this.evaluate<Record<string, unknown>>(
          page.pageId,
          `(${SNAPSHOT_JS})(${maxChars})`,
        );
        return ok(formatSnapshot(value ?? {}, page.pageId, maxChars));
      }
      case 'screenshot': {
        const page = await this.resolvePage(action.pageId);
        const sessionId = await this.ensureSession(page.targetId);
        const format = action.format ?? 'png';
        const shot = await this.getClient().call<{ data?: unknown }>(
          'Page.captureScreenshot',
          { format, captureBeyondViewport: action.fullPage === true },
          sessionId,
        );
        if (typeof shot.data !== 'string') {
          throw new Error('CDP 未返回截图数据');
        }
        const saved = this.writeScreenshot(shot.data, format, page.pageId);
        return ok(
          `截图已保存：${saved.file}（${saved.bytes} 字节，${format}）\n页面：${page.url}`,
        );
      }
      case 'click': {
        const page = await this.resolvePage(action.pageId);
        const clicked = await this.evaluate<{
          ok?: boolean;
          reason?: string;
          element?: Record<string, unknown> | null;
          selector?: string | null;
        }>(page.pageId, `(${CLICK_JS})(${js({ selector: action.selector })})`);
        if (clicked.value?.ok !== true) {
          return {
            exitCode: 1,
            stdout: `点击失败：${
              clicked.value?.reason === 'not_found' ? '未找到元素' : '未知原因'
            }（${action.selector}）`,
            truncated: false,
            error: null,
          };
        }
        await this.delay(250);
        const info = clicked.value.element ?? {};
        const after = await this.evaluate<Record<string, unknown>>(
          page.pageId,
          '({title: document.title, url: location.href})',
        );
        return ok(
          `已点击：${String(info.tag ?? '?')}${info.type ? `:${info.type}` : ''}「${String(
            info.text ?? '',
          )}」（选择器 ${clicked.value.selector ?? action.selector}）\n现在：${String(
            after.value.url ?? '',
          )}｜${String(after.value.title ?? '')}`,
        );
      }
      case 'type': {
        const page = await this.resolvePage(action.pageId);
        const typed = await this.evaluate<{ ok?: boolean; reason?: string }>(
          page.pageId,
          `(${TYPE_JS})(${js({ selector: action.selector, text: action.text })})`,
        );
        if (typed.value?.ok !== true) {
          const reason = typed.value?.reason === 'not_editable' ? '目标不是输入框' : '未找到元素';
          return {
            exitCode: 1,
            stdout: `输入失败：${reason}（${action.selector}）`,
            truncated: false,
            error: null,
          };
        }
        if (action.submit === true) {
          await this.pressKey(page.pageId, 'enter');
        }
        const state = await this.evaluate<Record<string, unknown>>(
          page.pageId,
          `({url: location.href, title: document.title, value: (function(){ const el = (${FIND_ELEMENT})(${js(
            action.selector,
          )}); return el && typeof el.value === 'string' ? el.value : null; })()})`,
        );
        return ok(
          `已输入「${action.text.length > 60 ? `${action.text.slice(0, 60)}…` : action.text}」到 ${
            action.selector
          }${action.submit === true ? ' 并回车' : ''}\n当前值：${String(
            state.value.value ?? '(非输入框)',
          )}\n页面：${String(state.value.url ?? '')}`,
        );
      }
      case 'press': {
        const page = await this.resolvePage(action.pageId);
        await this.pressKey(page.pageId, action.key);
        return ok(`已按下 ${action.key}（页面 ${page.pageId}）`);
      }
      case 'evaluate': {
        const page = await this.resolvePage(action.pageId);
        const { value } = await this.evaluate<unknown>(page.pageId, action.expression);
        return ok(`页面 ${page.pageId} 求值结果：\n${formatValue(value)}`);
      }
      case 'wait': {
        const page = await this.resolvePage(action.pageId);
        const arg = { selector: action.selector ?? null, text: action.text ?? null };
        const timeoutMs = action.timeoutMs ?? 10_000;
        const deadline = this.now() + timeoutMs;
        let detail = '';
        for (;;) {
          const probe = await this.evaluate<{ ok?: boolean; detail?: string }>(
            page.pageId,
            `(${PRESENCE_JS})(${js(arg)})`,
          );
          if (probe.value?.ok === true) {
            const state = await this.evaluate<Record<string, unknown>>(
              page.pageId,
              '({title: document.title, url: location.href, ready: document.readyState})',
            );
            return ok(
              `条件已满足（页面 ${page.pageId}）：${String(state.value.url ?? '')}｜${String(
                state.value.title ?? '',
              )}｜${String(state.value.ready ?? '')}`,
            );
          }
          detail = probe.value?.detail ?? '条件未满足';
          if (this.now() >= deadline) {
            return {
              exitCode: 1,
              stdout: `等待超时（${timeoutMs}ms）：${detail}`,
              truncated: false,
              error: null,
            };
          }
          await this.delay(FIND_TIMEOUT_STEP_MS);
        }
      }
      case 'close': {
        const page = await this.resolvePage(action.pageId);
        await this.getClient().call('Target.closeTarget', { targetId: page.targetId });
        this.sessions.delete(page.targetId);
        if (this.defaultTargetId === page.targetId) {
          this.defaultTargetId = null;
        }
        const rest = await this.listPages();
        return ok(
          `已关闭标签页 ${action.pageId}：${page.url}\n剩余 ${rest.length} 个（编号已变化，可再调用 browser_pages）`,
        );
      }
      default:
        throw new Error('不支持的浏览器动作');
    }
  }

  private async pressKey(pageId: number | undefined, key: string): Promise<void> {
    const spec = parseKey(key);
    const page = await this.resolvePage(pageId);
    const sessionId = await this.ensureSession(page.targetId);
    const client = this.getClient();
    const base: Record<string, unknown> = {
      type: 'keyDown',
      key: spec.key,
      code: spec.code,
      modifiers: spec.modifiers,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
    };
    if (spec.text !== null) {
      base.text = spec.text;
      base.unmodifiedText = spec.text;
    }
    await client.call('Input.dispatchKeyEvent', base, sessionId);
    await client.call('Input.dispatchKeyEvent', { ...base, type: 'keyUp' }, sessionId);
  }

  /** 串行执行，避免同一 CDP 连接上并发操作互相打架。 */
  async execute(action: BrowserAction): Promise<BrowserRunResult> {
    const run = this.inFlight.then(
      async () => {
        try {
          // 设置里把 attach ↔ managed 来回切时，旧连接属于另一个浏览器实例，必须重建。
          const mode = this.browserSettings().mode;
          if (this.client !== null && this.clientMode !== null && this.clientMode !== mode) {
            this.log(`浏览器连接模式切换为 ${mode}，重建 CDP 连接`);
            await this.dropConnection();
          }
          return await this.run(action);
        } catch (error) {
          const message = messageOf(error);
          if (isConnectionMessage(message)) {
            await this.dropConnection();
          }
          return {
            exitCode: -1,
            stdout: '',
            truncated: false,
            error: message,
          } satisfies BrowserRunResult;
        }
      },
      () => ({ exitCode: -1, stdout: '', truncated: false, error: '内部错误' }) as BrowserRunResult,
    );
    this.inFlight = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  private async dropConnection(): Promise<void> {
    const client = this.client;
    if (client === null) {
      return;
    }
    try {
      await client.reset('上一次操作时连接已断开');
    } catch (error) {
      this.log(`释放 CDP 连接失败：${messageOf(error)}`);
    }
    this.sessions.clear();
    this.sessionGeneration = -1;
    this.clientMode = null;
    this.client = null;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const client = this.client;
    this.client = null;
    this.clientMode = null;
    this.sessions.clear();
    if (client !== null) {
      try {
        await client.dispose();
      } catch (error) {
        this.log(`关闭 CDP 连接失败：${messageOf(error)}`);
      }
    }
  }

  /** 输出裁剪统一由 gate 负责，这里提供设置读取。 */
  outputLimit(): number {
    const limit = this.settings.get().exec.outputLimitBytes;
    return Math.max(1024, Math.min(limit, 700 * 1024));
  }
}

function ok(stdout: string): BrowserRunResult {
  return { exitCode: 0, stdout, truncated: false, error: null };
}

function actionReadyBudget(settings: { actionTimeoutSeconds: number }): number {
  return Math.min(settings.actionTimeoutSeconds * 1000, READY_POLL_BUDGET_MS);
}

/** 页面自报的地址是否算「已经落地」：非空且不是 about:blank。 */
function isRealHref(href: string): boolean {
  return href.length > 0 && !/^about:blank/i.test(href);
}

function isConnectionMessage(message: string): boolean {
  return [
    '连接已关闭',
    '连接已断开',
    '连接已重置',
    '无法连接浏览器调试端口',
    '已关闭调试连接',
    '调试连接错误',
    '发送 CDP 命令失败',
    '没有全局 WebSocket',
  ].some((marker) => message.includes(marker));
}
