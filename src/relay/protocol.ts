/** 手机中继（gateway ↔ 本机连接器）共用的协议定义与校验。 */

export interface ProxyRequest {
  id: string;
  method: 'GET' | 'POST';
  path: string;
  contentType: string;
  body: string;
}

export interface ProxyResponse {
  status: number;
  contentType?: string;
  body: string;
}

export interface RelayEvent {
  event: string;
  data: string;
}

export const RELAY_MAX_REQUEST_BODY = 512 * 1024;
export const RELAY_MAX_RESPONSE_BODY = 4 * 1024 * 1024;
export const RELAY_MAX_EVENT_BODY = 1024 * 1024;

const HISTORY_ID_PATH = /^\/api\/history\/[A-Za-z0-9_-]{1,80}$/;

const ALLOWED_GET_PATHS = new Set([
  '/api/state',
  '/api/history',
  '/api/settings',
  '/api/settings/schema',
]);

const ALLOWED_POST_PATHS = new Set([
  '/api/decide',
  '/api/extend',
  '/api/daemon/stop',
  '/api/settings',
  '/api/ai-review/models',
  '/api/ai-review/test',
  '/api/presets',
  '/api/key/rotate',
]);

/** 只有白名单内的审批台接口允许经中继访问；永不转发 /api/sse-token 等内部接口。 */
export function isAllowedProxyPath(method: string, pathname: string): boolean {
  if (method === 'GET') {
    return ALLOWED_GET_PATHS.has(pathname) || HISTORY_ID_PATH.test(pathname);
  }
  if (method === 'POST') {
    return ALLOWED_POST_PATHS.has(pathname);
  }
  return false;
}

/** 需要长时间等待的 AI 接口单独放宽超时。 */
export function proxyRequestTimeoutKind(pathname: string): 'long' | 'normal' {
  return pathname === '/api/ai-review/models' || pathname === '/api/ai-review/test' ? 'long' : 'normal';
}

export function formatSseEvent(event: string, data: string): string {
  const safeEvent = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(event) ? event : 'message';
  const lines = data.split(/\r?\n/);
  return `event: ${safeEvent}\n${lines.map((line) => `data: ${line}`).join('\n')}\n\n`;
}

export interface ParsedSseEvent {
  event: string;
  data: string;
}

/** 解析单个 SSE 事件块（不含末尾空行）。 */
export function parseSseBlock(block: string): ParsedSseEvent | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (rawLine.length === 0 || rawLine.startsWith(':')) {
      continue;
    }
    const colon = rawLine.indexOf(':');
    const field = colon < 0 ? rawLine : rawLine.slice(0, colon);
    let value = colon < 0 ? '' : rawLine.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      event = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0) {
    return null;
  }
  return { event, data: dataLines.join('\n') };
}

/** 从流式文本缓冲中切出完整 SSE 事件；返回剩余未完成部分。 */
export function drainSseBuffer(buffer: string): { events: ParsedSseEvent[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const events: ParsedSseEvent[] = [];
  let rest = normalized;
  for (;;) {
    const index = rest.indexOf('\n\n');
    if (index < 0) {
      break;
    }
    const block = rest.slice(0, index);
    rest = rest.slice(index + 2);
    const parsed = parseSseBlock(block);
    if (parsed) {
      events.push(parsed);
    }
  }
  return { events, rest };
}

export function normalizePairCodeInput(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
}
