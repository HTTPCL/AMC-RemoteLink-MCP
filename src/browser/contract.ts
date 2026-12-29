import type { ApprovalLine } from '../model/approval.js';

export type BrowserNavigateMode = 'url' | 'back' | 'forward' | 'reload';

export type BrowserAction =
  | { type: 'status' }
  | { type: 'pages' }
  | { type: 'open'; url: string }
  | { type: 'navigate'; mode: BrowserNavigateMode; url?: string; pageId?: number }
  | { type: 'snapshot'; pageId?: number; maxChars?: number }
  | { type: 'screenshot'; pageId?: number; format?: 'png' | 'jpeg' | 'webp'; fullPage?: boolean }
  | { type: 'click'; pageId?: number; selector: string }
  | { type: 'type'; pageId?: number; selector: string; text: string; submit?: boolean }
  | { type: 'press'; pageId?: number; key: string }
  | { type: 'evaluate'; pageId?: number; expression: string }
  | { type: 'wait'; pageId?: number; selector?: string; text?: string; timeoutMs?: number }
  | { type: 'close'; pageId: number };

export type BrowserActionType = BrowserAction['type'];

export interface BrowserPageInfo {
  pageId: number;
  targetId: string;
  title: string;
  url: string;
  isDefault: boolean;
}

export interface BrowserCallResult {
  gated: boolean;
  status: 'approved' | 'denied' | 'ai_approved' | 'timeout_auto_allow' | 'timeout_auto_deny' | 'not_processed';
  reason?: string | null;
  exitCode?: number;
  stdout?: string;
  truncated?: boolean;
  error?: string | null;
}

const READ_ONLY_TYPES: ReadonlySet<BrowserActionType> = new Set<BrowserActionType>([
  'status',
  'pages',
  'snapshot',
  'screenshot',
  'wait',
]);

const TOOL_TYPES: Record<string, BrowserActionType> = {
  browser_status: 'status',
  browser_pages: 'pages',
  browser_open: 'open',
  browser_navigate: 'navigate',
  browser_snapshot: 'snapshot',
  browser_screenshot: 'screenshot',
  browser_click: 'click',
  browser_type: 'type',
  browser_press: 'press',
  browser_evaluate: 'evaluate',
  browser_wait: 'wait',
  browser_close: 'close',
};

const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'file:', 'about:']);

const MAX_TEXT_CHARS = 20000;
const MAX_EXPRESSION_CHARS = 20000;
const MAX_SELECTOR_CHARS = 2000;
const MAX_WAIT_MS = 120_000;

function invalid(message: string): Error {
  return new Error(`参数非法：${message}`);
}

function readString(args: Record<string, unknown>, key: string, max?: number): string {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw invalid(`缺少 ${key}`);
  }
  if (/[\u0000]/.test(value)) {
    throw invalid(`${key} 不得包含 NUL`);
  }
  if (max !== undefined && value.length > max) {
    throw invalid(`${key} 长度不得超过 ${max}`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = args[key];
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw invalid(`${key} 必须是字符串`);
  }
  if (/[\u0000]/.test(value)) {
    throw invalid(`${key} 不得包含 NUL`);
  }
  if (value.length > max) {
    throw invalid(`${key} 长度不得超过 ${max}`);
  }
  return value;
}

function optionalPageId(args: Record<string, unknown>): number | undefined {
  const value = args.page_id;
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalid('page_id 必须是 >= 1 的整数');
  }
  return value;
}

function requirePageId(args: Record<string, unknown>): number {
  const value = optionalPageId(args);
  if (value === undefined) {
    throw invalid('缺少 page_id（可先用 browser_pages 查看标签页编号）');
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw invalid(`${key} 必须是布尔值`);
  }
  return value;
}

function optionalNumber(
  args: Record<string, unknown>,
  key: string,
  bounds: { min: number; max: number },
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < bounds.min || value > bounds.max) {
    throw invalid(`${key} 必须在 ${bounds.min}..${bounds.max} 之间`);
  }
  return value;
}

function checkUrl(value: string, key: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw invalid(`${key} 不是合法 URL：${value}`);
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw invalid(
      `${key} 只允许 http/https/file/about 协议，收到 ${parsed.protocol}（浏览器内部页面与 javascript: 不可自动化）`,
    );
  }
  if (/[\r\n\u0000]/.test(value)) {
    throw invalid(`${key} 不得包含换行`);
  }
  return value;
}

function checkMode(value: unknown): BrowserNavigateMode {
  if (value === undefined || value === null) {
    return 'url';
  }
  if (value !== 'url' && value !== 'back' && value !== 'forward' && value !== 'reload') {
    throw invalid('mode 必须是 url|back|forward|reload');
  }
  return value;
}

function checkFormat(value: unknown): 'png' | 'jpeg' | 'webp' | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (value !== 'png' && value !== 'jpeg' && value !== 'webp') {
    throw invalid('format 必须是 png|jpeg|webp');
  }
  return value;
}

export function isBrowserTool(name: string): boolean {
  return name.startsWith('browser_') && TOOL_TYPES[name] !== undefined;
}

export function isReadOnlyTool(name: string): boolean {
  const type = TOOL_TYPES[name];
  return type !== undefined && READ_ONLY_TYPES.has(type);
}

export function isReadOnlyAction(action: BrowserAction): boolean {
  return READ_ONLY_TYPES.has(action.type);
}

export function normalizeBrowserAction(
  name: string,
  args: Record<string, unknown>,
): BrowserAction {
  const type = TOOL_TYPES[name];
  if (type === undefined) {
    throw new Error(`未知浏览器工具：${name}`);
  }
  switch (type) {
    case 'status':
      return { type: 'status' };
    case 'pages':
      return { type: 'pages' };
    case 'open':
      return { type: 'open', url: checkUrl(readString(args, 'url', MAX_SELECTOR_CHARS), 'url') };
    case 'navigate': {
      const mode = checkMode(args.mode);
      const url = optionalString(args, 'url', MAX_SELECTOR_CHARS);
      if (mode === 'url' && url === undefined) {
        throw invalid('mode=url 时必须提供 url');
      }
      const action: BrowserAction & { mode: BrowserNavigateMode } = { type: 'navigate', mode };
      if (url !== undefined) {
        action.url = checkUrl(url, 'url');
      }
      const pageId = optionalPageId(args);
      if (pageId !== undefined) {
        action.pageId = pageId;
      }
      return action;
    }
    case 'snapshot': {
      const action: BrowserAction = { type: 'snapshot' };
      const pageId = optionalPageId(args);
      if (pageId !== undefined) {
        action.pageId = pageId;
      }
      const maxChars = optionalNumber(args, 'max_chars', { min: 200, max: 200_000 });
      if (maxChars !== undefined) {
        action.maxChars = maxChars;
      }
      return action;
    }
    case 'screenshot': {
      const action: BrowserAction = { type: 'screenshot' };
      const pageId = optionalPageId(args);
      if (pageId !== undefined) {
        action.pageId = pageId;
      }
      const format = checkFormat(args.format);
      if (format !== undefined) {
        action.format = format;
      }
      const fullPage = optionalBoolean(args, 'full_page');
      if (fullPage !== undefined) {
        action.fullPage = fullPage;
      }
      return action;
    }
    case 'click': {
      const action: BrowserAction = {
        type: 'click',
        selector: readString(args, 'selector', MAX_SELECTOR_CHARS),
      };
      const pageId = optionalPageId(args);
      if (pageId !== undefined) {
        action.pageId = pageId;
      }
      return action;
    }
    case 'type': {
      const text = args.text;
      if (typeof text !== 'string') {
        throw invalid('缺少 text（可以是空字符串，用于清空输入框）');
      }
      if (text.length > MAX_TEXT_CHARS) {
        throw invalid(`text 长度不得超过 ${MAX_TEXT_CHARS}`);
      }
      const action: BrowserAction = {
        type: 'type',
        selector: readString(args, 'selector', MAX_SELECTOR_CHARS),
        text,
      };
      const pageId = optionalPageId(args);
      if (pageId !== undefined) {
        action.pageId = pageId;
      }
      const submit = optionalBoolean(args, 'submit');
      if (submit !== undefined) {
        action.submit = submit;
      }
      return action;
    }
    case 'press': {
      const action: BrowserAction = { type: 'press', key: readString(args, 'key', 40) };
      const pageId = optionalPageId(args);
      if (pageId !== undefined) {
        action.pageId = pageId;
      }
      return action;
    }
    case 'evaluate': {
      const action: BrowserAction = {
        type: 'evaluate',
        expression: readString(args, 'expression', MAX_EXPRESSION_CHARS),
      };
      const pageId = optionalPageId(args);
      if (pageId !== undefined) {
        action.pageId = pageId;
      }
      return action;
    }
    case 'wait': {
      const selector = optionalString(args, 'selector', MAX_SELECTOR_CHARS);
      const text = optionalString(args, 'text', 500);
      if (selector === undefined && text === undefined) {
        throw invalid('browser_wait 需要 selector 或 text 至少一个');
      }
      const action: BrowserAction = {
        type: 'wait',
        timeoutMs: optionalNumber(args, 'timeout_ms', { min: 100, max: MAX_WAIT_MS }) ?? 10_000,
      };
      if (selector !== undefined) {
        action.selector = selector;
      }
      if (text !== undefined) {
        action.text = text;
      }
      const pageId = optionalPageId(args);
      if (pageId !== undefined) {
        action.pageId = pageId;
      }
      return action;
    }
    case 'close':
      return { type: 'close', pageId: requirePageId(args) };
    default:
      throw new Error(`未知浏览器工具：${name}`);
  }
}

const ACTION_LABELS: Record<BrowserActionType, string> = {
  status: '查询浏览器连接状态',
  pages: '列出标签页',
  open: '新建标签页并打开',
  navigate: '页面导航',
  snapshot: '读取页面结构',
  screenshot: '截图',
  click: '点击元素',
  type: '输入文本',
  press: '按键',
  evaluate: '执行 JS',
  wait: '等待条件',
  close: '关闭标签页',
};

const NAVIGATE_LABELS: Record<BrowserNavigateMode, string> = {
  url: '导航到',
  back: '后退',
  forward: '前进',
  reload: '重新加载',
};

function truncate(value: string, max = 120): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function describeAction(action: BrowserAction): string {
  switch (action.type) {
    case 'status':
    case 'pages':
      return ACTION_LABELS[action.type];
    case 'open':
      return `新建标签页：${truncate(action.url)}`;
    case 'navigate':
      if (action.mode === 'url') {
        return `导航：${truncate(action.url ?? '')}`;
      }
      return `${NAVIGATE_LABELS[action.mode]}${action.pageId !== undefined ? `（页 ${action.pageId}）` : ''}`;
    case 'snapshot':
      return `读取页面结构${action.pageId !== undefined ? `（页 ${action.pageId}）` : ''}`;
    case 'screenshot':
      return `截图${action.fullPage === true ? '（整页）' : ''}${action.pageId !== undefined ? `（页 ${action.pageId}）` : ''}`;
    case 'click':
      return `点击 ${truncate(action.selector)}${action.pageId !== undefined ? `（页 ${action.pageId}）` : ''}`;
    case 'type':
      return `在 ${truncate(action.selector)} 输入「${truncate(action.text, 80) || '（空）'}」${
        action.submit === true ? ' 并回车' : ''
      }${action.pageId !== undefined ? `（页 ${action.pageId}）` : ''}`;
    case 'press':
      return `按下 ${action.key}${action.pageId !== undefined ? `（页 ${action.pageId}）` : ''}`;
    case 'evaluate':
      return `执行 JS：${truncate(action.expression, 100)}`;
    case 'wait':
      return `等待 ${action.selector !== undefined ? `选择器 ${truncate(action.selector)}` : ''}${
        action.text !== undefined ? `文本「${truncate(action.text, 60)}」` : ''
      }（最长 ${Math.round((action.timeoutMs ?? 0) / 1000)} 秒）`;
    case 'close':
      return `关闭标签页 ${action.pageId}`;
    default:
      return '浏览器操作';
  }
}

export function browserTargetLabel(): string {
  return '本机浏览器';
}

export function browserApprovalInfo(action: BrowserAction): { title: string; lines: ApprovalLine[] } {
  const summary = describeAction(action);
  const lines: ApprovalLine[] = [{ label: '动作', text: summary }];
  const url = action.type === 'open' ? action.url : action.type === 'navigate' ? action.url : undefined;
  if (url !== undefined) {
    lines.push({ label: '目标地址', text: url });
  }
  if (action.type === 'type') {
    lines.push({ label: '选择器', text: action.selector });
    lines.push({ label: '输入内容', text: action.text.length > 0 ? action.text : '（清空）' });
  }
  if (action.type === 'click') {
    lines.push({ label: '选择器', text: action.selector });
  }
  if (action.type === 'evaluate') {
    lines.push({ label: '表达式', text: action.expression });
  }
  if (action.type === 'close') {
    lines.push({ label: '标签页编号', text: String(action.pageId) });
  }
  return { title: `浏览器：${truncate(summary, 60)}`, lines };
}
