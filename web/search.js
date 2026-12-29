/**
 * 审批台搜索的纯逻辑（无 DOM 依赖，可在 Node 里直接测试）。
 * 支持空格分隔的多关键词 AND、双引号短语、- 排除词；
 * 可搜索标题、ID、Agent、目标、来源、状态、审批明细、执行输出与错误。
 */

const MAX_QUERY_CHARS = 200;
const MAX_TERMS = 12;
const MAX_SNIPPET_CHARS = 110;

const ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

const LABELS = {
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

const SOURCES = {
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

export function parseSearchTerms(raw) {
  const text = String(raw ?? '').trim().slice(0, MAX_QUERY_CHARS);
  const include = [];
  const exclude = [];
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

export function hasTerms(terms) {
  return Boolean(terms && (terms.include.length > 0 || terms.exclude.length > 0));
}

export function matchesTerms(text, terms) {
  if (!hasTerms(terms)) {
    return true;
  }
  const haystack = String(text ?? '').toLowerCase();
  return (
    terms.include.every((word) => haystack.includes(word)) &&
    terms.exclude.every((word) => !haystack.includes(word))
  );
}

function aiSummary(ai) {
  if (!ai || typeof ai !== 'object') {
    return '';
  }
  return [ai.status, ai.risk, ai.reason, ai.error].filter(Boolean).join(' ');
}

export function itemSearchText(item) {
  if (!item || typeof item !== 'object') {
    return '';
  }
  const parts = [
    item.id,
    item.title,
    item.agent,
    item.target,
    item.kind,
    SOURCES[item.kind] ?? '',
    LABELS[item.approvalStatus] ?? item.approvalStatus,
    item.executionStatus,
  ];
  const ctx = item.context;
  if (ctx && typeof ctx === 'object') {
    parts.push(ctx.location, ctx.host, ctx.agent, ctx.model, ctx.subagentModel);
  }
  if (Array.isArray(item.lines)) {
    for (const line of item.lines) {
      if (line && typeof line === 'object') {
        parts.push(line.label, line.text);
      }
    }
  }
  const execution = item.execution;
  if (execution && typeof execution === 'object') {
    parts.push(execution.error, execution.output, execution.exitCode);
  }
  parts.push(aiSummary(item.aiReview));
  return parts.filter((part) => part !== undefined && part !== null).join('\n').toLowerCase();
}

export function itemMatches(item, terms) {
  return matchesTerms(itemSearchText(item), terms);
}

/** matchIds 来自服务端全文搜索（含执行输出），用于覆盖前端 summary 里没有的 output。 */
export function filterItems(items, terms, matchIds = null) {
  const list = Array.isArray(items) ? items : [];
  if (!hasTerms(terms) && !matchIds) {
    return list;
  }
  return list.filter(
    (item) =>
      itemMatches(item, terms) ||
      (matchIds !== null && typeof matchIds.has === 'function' && matchIds.has(item.id)),
  );
}

/** 先按原文定位命中区间、再逐段转义，确保高亮不会破坏 HTML 转义。 */
export function highlightHtml(value, includeTerms) {
  const raw = String(value ?? '');
  const words = Array.isArray(includeTerms) ? includeTerms : [];
  if (words.length === 0) {
    return escapeHtml(raw);
  }
  const lower = raw.toLowerCase();
  const ranges = [];
  for (const word of words) {
    if (!word) {
      continue;
    }
    let from = 0;
    while (from < lower.length) {
      const at = lower.indexOf(word, from);
      if (at < 0) {
        break;
      }
      ranges.push([at, at + word.length]);
      from = at + word.length;
    }
  }
  if (ranges.length === 0) {
    return escapeHtml(raw);
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push([range[0], range[1]]);
    }
  }
  let out = '';
  let pos = 0;
  for (const [start, end] of merged) {
    out += escapeHtml(raw.slice(pos, start));
    out += `<mark class="hit">${escapeHtml(raw.slice(start, end))}</mark>`;
    pos = end;
  }
  out += escapeHtml(raw.slice(pos));
  return out;
}

/** 当命中不在标题上时，给出一段命中上下文，帮助用户知道为什么匹配。 */
export function matchSnippet(item, terms, maxChars = MAX_SNIPPET_CHARS) {
  const words = terms?.include ?? [];
  if (words.length === 0) {
    return '';
  }
  const fields = [];
  if (Array.isArray(item?.lines)) {
    for (const line of item.lines) {
      if (line && typeof line === 'object' && line.text) {
        fields.push(`${line.label}: ${line.text}`);
      }
    }
  }
  const execution = item?.execution;
  if (execution && typeof execution === 'object') {
    if (execution.error) {
      fields.push(`错误: ${execution.error}`);
    }
    if (execution.output) {
      fields.push(String(execution.output));
    }
  }
  const flatFields = fields.map((field) => String(field).replace(/\s+/g, ' ').trim());
  // 优先取包含全部关键词的字段，否则退回包含首个词的字段。
  const target =
    flatFields.find((field) => words.every((word) => field.toLowerCase().includes(word))) ??
    flatFields.find((field) => field.toLowerCase().includes(words[0]));
  if (!target) {
    return '';
  }
  const lower = target.toLowerCase();
  let end = 0;
  for (const word of words) {
    end = Math.max(end, lower.lastIndexOf(word) + word.length);
  }
  const start = Math.max(0, end - maxChars);
  const sliceEnd = Math.min(target.length, Math.max(end + 24, start + maxChars));
  const slice = target.slice(start, sliceEnd);
  return `${start > 0 ? '…' : ''}${highlightHtml(slice, words)}${sliceEnd < target.length ? '…' : ''}`;
}
