import {
  filterItems,
  hasTerms,
  highlightHtml,
  matchSnippet,
  parseSearchTerms,
} from './search.js';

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

const CLASSES = {
  pending: 'pending',
  approved: 'ok',
  denied: 'no',
  ai_approved: 'auto',
  timeout_auto_allow: 'auto',
  timeout_auto_deny: 'auto',
  not_processed: 'muted',
  late_approved: 'muted',
  late_denied: 'muted',
};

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

export function resultLabel(status) {
  return LABELS[status] ?? String(status);
}

/** 请求来自哪个拆分后的 MCP 服务（按 kind 归类，见 src/mcp/profiles.ts）。 */
export function sourceLabel(kind) {
  switch (kind) {
    case 'exec':
    case 'exec_batch':
    case 'read':
    case 'write':
    case 'upload':
    case 'download':
      return '远程执行';
    case 'browser':
      return '浏览器';
    case 'agent':
      return '子代理';
    case 'bridge':
      return '文件桥';
    default:
      return '未知';
  }
}

export function resultClass(status) {
  return CLASSES[status] ?? 'muted';
}

export function shortId(id) {
  return String(id ?? '').slice(0, 8);
}

export function formatTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    return '—';
  }
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function linesHtml(lines, include = []) {
  return lines
    .map(
      (line) =>
        `<div class="line"><span class="label">${highlightHtml(line.label, include)}</span>` +
        `<span class="text">${highlightHtml(line.text, include)}</span></div>`,
    )
    .join('');
}

/**
 * 从审批的 context（新条目）或 lines（旧历史条目）提取来源位置、主机、agent 与模型，
 * 用于在审批台区分「本机 codex」「服务器 agent」以及各自使用的模型。
 */
function cleanMeta(value) {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim().slice(0, 120) : '';
}

function labelField(sourceLine, label) {
  const match = new RegExp(`${label}\\s+([^\\s（(）);；·]+)`).exec(sourceLine);
  return match ? match[1].trim() : '';
}

export function originMeta(item) {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const ctx = item.context && typeof item.context === 'object' ? item.context : {};
  const lines = Array.isArray(item.lines) ? item.lines : [];
  const byLabel = (...labels) => {
    for (const label of labels) {
      const found = lines.find((line) => line && line.label === label);
      if (found && typeof found.text === 'string' && found.text.trim().length > 0) {
        return found.text.trim();
      }
    }
    return '';
  };
  const sourceLine = byLabel('来源');
  let location = cleanMeta(ctx.location).replace(/（经文件桥）\s*$/, '').trim();
  if (!location) {
    const serverLike =
      lines.some((line) => line && typeof line.text === 'string' && line.text.includes('服务器')) ||
      /agent\s*的/.test(String(item.title ?? ''));
    location = serverLike ? '服务器 agent' : '本机';
  }
  let host = cleanMeta(ctx.host);
  if (host.toLowerCase() === 'agent-files') {
    host = '';
  }
  const hostFromLine = labelField(sourceLine, '主机');
  if (!host && hostFromLine && hostFromLine.toLowerCase() !== 'agent-files') {
    host = hostFromLine;
  }
  if (!host && location.includes('服务器')) {
    host = 'agent';
  }
  let agent = cleanMeta(ctx.agent);
  if (agent.toLowerCase() === 'remote') {
    agent = '';
  }
  if (!agent) {
    agent = cleanMeta(item.agent);
  }
  let model = cleanMeta(ctx.model) || labelField(sourceLine, '模型');
  const subagentModel = cleanMeta(ctx.subagentModel);
  return { location, host, agent, model, subagentModel };
}

/** 从审批明细里提取 agent 任务的来源/模型信息，兼容旧历史条目的字段名。 */
export function agentMeta(item) {
  if (item?.kind !== 'agent') {
    return null;
  }
  if (item.agentTask && typeof item.agentTask === 'object') {
    return {
      location: cleanMeta(item.agentTask.location),
      model: cleanMeta(item.agentTask.model),
      role: cleanMeta(item.agentTask.role),
    };
  }
  const lines = Array.isArray(item.lines) ? item.lines : [];
  const ctx = item.context && typeof item.context === 'object' ? item.context : {};
  const byLabel = (...labels) => {
    for (const label of labels) {
      const found = lines.find((line) => line && line.label === label);
      if (found && typeof found.text === 'string' && found.text.trim().length > 0) {
        return found.text.trim();
      }
    }
    return '';
  };
  const location =
    byLabel('执行位置', '远端目标') ||
    cleanMeta(ctx.location) ||
    (item.target ? `远端 ${item.target}` : '本机');
  const model = byLabel('模型') || cleanMeta(ctx.subagentModel);
  const role = byLabel('子代理角色', 'Agent') || cleanMeta(ctx.role);
  return {
    location,
    model,
    role,
  };
}

function renderSnippet(text, include) {
  const raw = String(text ?? '');
  const head = raw.startsWith('…') ? '…' : '';
  const tail = raw.endsWith('…') ? '…' : '';
  const body = raw.replace(/^…/, '').replace(/…$/, '');
  return `${head}${highlightHtml(body, include)}${tail}`;
}

function originTags(origin, include = []) {
  if (!origin) {
    return [];
  }
  const tags = [];
  const push = (key, label, value) => {
    if (value) {
      tags.push(`<span class="tag origin-${key}">${label}：${highlightHtml(value, include)}</span>`);
    }
  };
  push('location', '位置', origin.location);
  if (origin.host) {
    push('host', '主机', origin.host);
  }
  if (origin.agent) {
    push('agent', 'Agent', origin.agent);
  }
  if (origin.model) {
    push('model', '模型', origin.model);
  }
  return tags;
}

function originLine(origin, include = []) {
  if (!origin) {
    return '';
  }
  const parts = [origin.location];
  if (origin.host) {
    parts.push(origin.host);
  }
  if (origin.model) {
    parts.push(`模型 ${origin.model}`);
  }
  return highlightHtml(parts.join(' · '), include);
}

function itemHtml(item, terms = { include: [], exclude: [] }, searching = false, snippets = null) {
  const status = item.approvalStatus;
  const include = searching ? terms.include : [];
  const titleHit = include.some((word) =>
    String(item.title ?? '')
      .toLowerCase()
      .includes(word),
  );
  const serverSnippet = snippets?.[item.id];
  const snippet =
    searching && !titleHit
      ? serverSnippet
        ? renderSnippet(serverSnippet, include)
        : matchSnippet(item, terms)
      : '';
  const meta = agentMeta(item);
  const origin = originMeta(item);
  const agentTag =
    meta && (meta.location || meta.model)
      ? `<span class="item-agent-tag">${escapeHtml(meta.location)}${
          meta.model ? ` · ${escapeHtml(meta.model)}` : ''
        }</span>`
      : origin && (origin.location === '服务器 agent' || origin.host || origin.model)
        ? `<span class="item-agent-tag">${originLine(origin, include)}</span>`
        : '';
  return (
    `<li class="item ${resultClass(status)}" data-id="${escapeHtml(item.id)}"` +
    ` role="button" tabindex="0" title="${escapeHtml(item.id)}">` +
    `<span class="item-id">${escapeHtml(shortId(item.id))}</span>` +
    `<span class="item-title">${highlightHtml(item.title, include)}</span>` +
    `<span class="item-agent"><span class="item-source">${escapeHtml(sourceLabel(item.kind))}</span>${escapeHtml(item.agent)}</span>` +
    `<span class="badge ${resultClass(status)}">${escapeHtml(resultLabel(status))}</span>` +
    (agentTag || snippet
      ? `<span class="item-extra">${agentTag}${
          snippet ? `<span class="item-match">${snippet}</span>` : ''
        }</span>`
      : '') +
    '</li>'
  );
}

/**
 * 渲染左侧队列。传 query / terms 时按关键词过滤并高亮；
 * matchIds 为服务端全文搜索（含执行输出）命中的条目 ID 集合。
 */
export function renderQueue(state, options = {}) {
  const pending = Array.isArray(state?.pending) ? state.pending : [];
  const history = Array.isArray(state?.history) ? state.history : [];
  const terms = options.terms ?? parseSearchTerms(options.query ?? '');
  const searching = hasTerms(terms);
  const matchIds =
    options.matchIds instanceof Set
      ? options.matchIds
      : Array.isArray(options.matchIds)
        ? new Set(options.matchIds)
        : null;
  const snippets = options.snippets ?? null;
  const visiblePending = searching || matchIds ? filterItems(pending, terms, matchIds) : pending;
  const visibleHistory = searching || matchIds ? filterItems(history, terms, matchIds) : history;
  const count = (shown, total) =>
    searching ? `${shown}<span class="count-total"> / ${total}</span>` : `${shown}`;
  const renderItem = (item) => itemHtml(item, terms, searching, snippets);
  const historyTotal = Number.isFinite(options.historyTotal)
    ? Math.max(options.historyTotal, history.length)
    : history.length;
  const more =
    !searching && historyTotal > history.length
      ? `<button id="load-more-history" type="button" class="load-more">加载更多（已显示 ${history.length} / 共 ${historyTotal}）</button>`
      : '';
  return (
    `<section class="panel"><h2>待审批 <span class="count">${count(visiblePending.length, pending.length)}</span></h2>` +
    (visiblePending.length === 0
      ? `<p class="empty">${searching ? '没有匹配的待审批条目' : '暂无待审批条目'}</p>`
      : `<ul class="items">${visiblePending.map(renderItem).join('')}</ul>`) +
    '</section>' +
    `<section class="panel"><h2>历史 <span class="count">${count(visibleHistory.length, historyTotal)}</span></h2>` +
    (visibleHistory.length === 0
      ? `<p class="empty">${searching ? '没有匹配的历史条目' : '暂无历史'}</p>`
      : `<ul class="items">${visibleHistory.map(renderItem).join('')}</ul>`) +
    more +
    '</section>'
  );
}

function formatAiDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return '';
  }
  if (ms < 1000) {
    return `${Math.round(ms)} 毫秒`;
  }
  return `${(ms / 1000).toFixed(1)} 秒`;
}

export function aiReviewSummary(ai) {
  if (!ai || typeof ai !== 'object') {
    return '';
  }
  const risk = ai.risk ? `风险 ${String(ai.risk).toUpperCase()}` : '';
  const duration = formatAiDuration(ai.durationMs);
  const meta = [risk, duration ? `耗时 ${duration}` : ''].filter(Boolean).join('，');
  const metaText = meta ? `（${meta}）` : '';
  const durationText = duration ? `（耗时 ${duration}）` : '';
  const reason = ai.reason ? `：${ai.reason}` : '';
  switch (ai.status) {
    case 'reviewing':
      return 'AI 审核中…';
    case 'allowed':
      return `AI 已放行${metaText}${reason}`;
    case 'flagged':
      return `AI 认为需人工确认${metaText}${reason}`;
    case 'error':
      return `AI 审核失败${durationText}，需人工确认：${ai.error || '未知错误'}`;
    case 'skipped':
      return `AI 审核未完成${durationText}${reason}`;
    default:
      return String(ai.status);
  }
}

export function renderDetail(item, options = {}) {
  const status = item.approvalStatus;
  const execution = item.execution ?? {};
  const lines = Array.isArray(item.lines) ? item.lines : [];
  const include = Array.isArray(options.highlight) ? options.highlight : [];
  const rows = linesHtml(lines, include);
  const aiLine = item.aiReview
    ? `<div class="line"><span class="label">AI 审核</span><span class="text">${highlightHtml(
        aiReviewSummary(item.aiReview),
        include,
      )}</span></div>`
    : '';
  const body =
    lines.length > 12
      ? `<details open><summary>共 ${lines.length} 行（可折叠）</summary>${rows}</details>`
      : rows;

  const output =
    execution.output === null || execution.output === undefined
      ? '<p class="placeholder">（执行中/无输出）</p>'
      : `<pre class="output">${highlightHtml(execution.output, include)}</pre>`;

  const meta = agentMeta(item);
  const origin = originMeta(item);
  const originTagsHtml = originTags(origin, include);
  const agentRows =
    meta && (meta.location || meta.model || meta.role)
      ? `<div class="agent-meta"><span class="tag">${escapeHtml(meta.location || '未知位置')}</span>` +
        (meta.model ? `<span class="tag">模型：${highlightHtml(meta.model, include)}</span>` : '') +
        (meta.role ? `<span class="tag">子代理：${escapeHtml(meta.role)}</span>` : '') +
        '</div>'
      : originTagsHtml.length > 0 && (origin.location === '服务器 agent' || origin.host || origin.model)
        ? `<div class="agent-meta">${originTagsHtml.join('')}</div>`
        : '';

  const extendMax = Number.isInteger(options.extendMax) ? options.extendMax : 3;
  const extendUsed = Number.isInteger(options.extendUsed) ? options.extendUsed : 0;
  const extendDisabled = extendUsed >= extendMax;

  const actions =
    status === 'pending'
      ? '<div class="actions">' +
        '<button type="button" class="btn allow" data-action="allow">允许</button>' +
        '<button type="button" class="btn deny" data-action="deny">拒绝</button>' +
        `<button type="button" class="btn extend" data-action="extend"${
          extendDisabled ? ' disabled' : ''
        }>再等一会儿${extendDisabled ? '（已达上限）' : ''}</button>` +
        '</div>'
      : '';

  return (
    `<article class="detail ${resultClass(status)}" data-id="${escapeHtml(item.id)}">` +
    '<header class="detail-header">' +
    `<h2>${highlightHtml(item.title, include)}</h2>` +
    `<span class="badge ${resultClass(status)}">${escapeHtml(resultLabel(status))}</span>` +
    '</header>' +
    agentRows +
    '<dl class="meta">' +
    `<div><dt>条目</dt><dd title="${escapeHtml(item.id)}">${escapeHtml(shortId(item.id))}</dd></div>` +
    `<div><dt>Agent</dt><dd>${highlightHtml(item.agent, include)}</dd></div>` +
    `<div><dt>来源</dt><dd>${escapeHtml(sourceLabel(item.kind))}</dd></div>` +
    `<div><dt>目标</dt><dd>${highlightHtml(item.target, include)}</dd></div>` +
    `<div><dt>创建</dt><dd>${escapeHtml(formatTime(item.createdAt))}</dd></div>` +
    `<div><dt>执行</dt><dd>${escapeHtml(executionStatusLabel(item.executionStatus))}` +
    `${execution.exitCode === null || execution.exitCode === undefined ? '' : `（退出码 ${escapeHtml(execution.exitCode)}）`}` +
    '</dd></div>' +
    '</dl>' +
    `<div class="lines">${body}${aiLine}</div>` +
    output +
    (execution.error
      ? `<p class="error">${highlightHtml(execution.error, include)}</p>`
      : '') +
    actions +
    '</article>'
  );
}

function executionStatusLabel(status) {
  switch (status) {
    case 'not_started':
      return '未开始';
    case 'running':
      return '执行中';
    case 'succeeded':
      return '成功';
    case 'failed':
      return '失败';
    case 'skipped':
      return '已跳过';
    default:
      return String(status ?? '—');
  }
}
