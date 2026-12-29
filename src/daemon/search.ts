import type { ApprovalItem } from '../model/approval.js';

/**
 * 审批台全文搜索（服务端）：与 web/search.js 保持同一套分词与匹配规则，
 * 额外支持执行输出（execution.output）与错误信息（execution.error），
 * 因为 /api/state 下发的 summary 不含输出内容。
 */

const MAX_QUERY_CHARS = 200;
const MAX_TERMS = 12;
const MAX_IDS = 200;

const STATUS_LABELS: Record<string, string> = {
  pending: '待审批',
  approved: '用户同意',
  denied: '用户拒绝',
  ai_approved: 'AI 审核通过',
  timeout_auto_allow: '超时自动同意',
  timeout_auto_deny: '超时自动拒绝',
  not_processed: '未在等待窗口内处理',
  late_approved: '迟到决定',
  late_denied: '迟到决定',
};

const SOURCE_LABELS: Record<string, string> = {
  exec: '远程执行',
  exec_batch: '远程执行',
  read: '远程执行',
  write: '远程执行',
  upload: '远程执行',
  download: '远程执行',
  browser: '浏览器',
  agent: '子代理',
  bridge: '文件桥',
};

export interface SearchTerms {
  include: string[];
  exclude: string[];
}

export function parseSearchTerms(raw: string): SearchTerms {
  const text = String(raw ?? '').trim().slice(0, MAX_QUERY_CHARS);
  const include: string[] = [];
  const exclude: string[] = [];
  if (!text) {
    return { include, exclude };
  }
  const re = /-?"[^"]*"|-?\S+/g;
  for (const token of text.match(re) ?? []) {
    const negative = token.startsWith('-');
    let word = negative ? token.slice(1) : token;
    if (word.length >= 2 && word.startsWith('"') && word.endsWith('"')) {
      word = word.slice(1, -1);
    }
    word = word.toLowerCase().trim();
    if (!word) {
      continue;
    }
    (negative ? exclude : include).push(word);
    if (include.length + exclude.length >= MAX_TERMS) {
      break;
    }
  }
  return { include, exclude };
}

export function hasTerms(terms: SearchTerms): boolean {
  return terms.include.length > 0 || terms.exclude.length > 0;
}

export function buildSearchText(item: ApprovalItem): string {
  const parts: unknown[] = [
    item.id,
    item.title,
    item.agent,
    item.target,
    item.kind,
    SOURCE_LABELS[item.kind] ?? '',
    STATUS_LABELS[item.approvalStatus] ?? item.approvalStatus,
    item.executionStatus,
  ];
  if (item.context) {
    const ctx = item.context;
    parts.push(ctx.location, ctx.host, ctx.agent, ctx.model, ctx.subagentModel);
  }
  for (const line of Array.isArray(item.lines) ? item.lines : []) {
    parts.push(line?.label, line?.text);
  }
  const execution = item.execution;
  if (execution) {
    parts.push(execution.output, execution.error, execution.exitCode);
  }
  if (item.aiReview) {
    const ai = item.aiReview;
    parts.push(ai.status, ai.risk, ai.reason, ai.error);
  }
  return parts.filter((part) => part !== undefined && part !== null).join('\n').toLowerCase();
}

/** 返回匹配条目的 ID（按传入顺序，最多 MAX_IDS 条）；空查询返回空数组。 */
export function searchItems(items: ApprovalItem[], raw: string, limit = MAX_IDS): string[] {
  return searchWithSnippets(items, raw, limit).ids;
}

const SNIPPET_CHARS = 110;

/** 在明细/错误/输出中截取一段包含全部关键词的纯文本，供前端高亮显示。 */
export function extractSnippet(item: ApprovalItem, words: string[]): string {
  if (words.length === 0) {
    return '';
  }
  const fields: string[] = [];
  for (const line of Array.isArray(item.lines) ? item.lines : []) {
    if (line?.text) {
      fields.push(`${line.label}: ${line.text}`);
    }
  }
  const execution = item.execution;
  if (execution?.error) {
    fields.push(`错误: ${execution.error}`);
  }
  if (execution?.output) {
    fields.push(String(execution.output));
  }
  const findField = (predicate: (lower: string) => number) => {
    for (const field of fields) {
      const at = predicate(field.toLowerCase());
      if (at >= 0) {
        return { field: field.replace(/\s+/g, ' ').trim(), at };
      }
    }
    return null;
  };
  // 优先选包含全部关键词的字段；否则退回包含首个词的字段。
  const all =
    findField((lower) =>
      words.every((word) => lower.includes(word)) ? lower.indexOf(words[0]) : -1,
    ) ?? findField((lower) => lower.indexOf(words[0]));
  if (!all) {
    return '';
  }
  const flat = all.field.toLowerCase();
  let end = 0;
  for (const word of words) {
    const at = flat.lastIndexOf(word);
    if (at >= 0) {
      end = Math.max(end, at + word.length);
    }
  }
  const start = Math.max(0, end - SNIPPET_CHARS);
  const sliceEnd = Math.min(all.field.length, Math.max(end + 24, start + SNIPPET_CHARS));
  const prefix = start > 0 ? '…' : '';
  const suffix = sliceEnd < all.field.length ? '…' : '';
  return `${prefix}${all.field.slice(start, sliceEnd)}${suffix}`;
}

export interface SearchResult {
  ids: string[];
  snippets: Record<string, string>;
}

/** 返回匹配 ID 及每个条目的一行命中摘要（覆盖 /api/state 不含 output 的情况）。 */
export function searchWithSnippets(items: ApprovalItem[], raw: string, limit = MAX_IDS): SearchResult {
  const terms = parseSearchTerms(raw);
  if (!hasTerms(terms)) {
    return { ids: [], snippets: {} };
  }
  const cap = Math.max(0, Math.min(Math.trunc(limit), MAX_IDS));
  const ids: string[] = [];
  const snippets: Record<string, string> = {};
  for (const item of items) {
    const haystack = buildSearchText(item);
    if (
      terms.include.every((word) => haystack.includes(word)) &&
      terms.exclude.every((word) => !haystack.includes(word))
    ) {
      ids.push(item.id);
      snippets[item.id] = extractSnippet(item, terms.include);
      if (ids.length >= cap) {
        break;
      }
    }
  }
  return { ids, snippets };
}
