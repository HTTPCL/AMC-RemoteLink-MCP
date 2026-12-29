import type { AgentTaskInfo, ApprovalContext, ApprovalItem } from './approval.js';

export interface OriginInfo {
  location: string;
  host: string;
  agent: string;
  model: string;
  subagentModel: string;
}

const HOST_PLACEHOLDERS = new Set(['agent-files']);
const AGENT_PLACEHOLDERS = new Set(['remote']);

function clean(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim().slice(0, 120) : '';
}

function normalizeLocation(value: unknown): string {
  return clean(value).replace(/（经文件桥）\s*$/, '').trim();
}

function byLabel(lines: ApprovalItem['lines'], ...labels: string[]): string {
  for (const label of labels) {
    const found = lines.find((line) => line && line.label === label);
    if (found && typeof found.text === 'string' && found.text.trim().length > 0) {
      return found.text.trim();
    }
  }
  return '';
}

function isServerLike(title: string, lines: ApprovalItem['lines']): boolean {
  return (
    lines.some((line) => line && typeof line.text === 'string' && line.text.includes('服务器')) ||
    /agent\s*的/.test(title)
  );
}

function parseLabeledField(sourceLine: string, label: string): string {
  const match = new RegExp(`${label}\\s+([^\\s（(）);；·]+)`).exec(sourceLine);
  return match ? match[1].trim() : '';
}

/**
 * 统一整理审批来源信息：结构化 context 优先，缺失或占位值时回退到
 * 明细里的「来源」行与 title，保证历史条目在列表摘要被裁剪 lines 后仍能显示。
 */
export function deriveOrigin(
  item: Pick<ApprovalItem, 'context'> &
    Partial<Pick<ApprovalItem, 'lines' | 'agent' | 'title' | 'kind' | 'target'>>,
): OriginInfo {
  const ctx = item.context ?? {};
  const lines = Array.isArray(item.lines) ? item.lines : [];
  const sourceLine = byLabel(lines, '来源');

  let location = normalizeLocation(ctx.location);
  if (!location) {
    location = isServerLike(clean(item.title), lines) ? '服务器 agent' : '本机';
  }

  let host = clean(ctx.host);
  if (HOST_PLACEHOLDERS.has(host.toLowerCase())) {
    host = '';
  }
  if (!host) {
    const parsed = parseLabeledField(sourceLine, '主机');
    if (parsed && !HOST_PLACEHOLDERS.has(parsed.toLowerCase())) {
      host = parsed;
    }
  }
  if (!host && location.includes('服务器')) {
    host = 'agent';
  }

  let agent = clean(ctx.agent);
  if (AGENT_PLACEHOLDERS.has(agent.toLowerCase())) {
    agent = '';
  }
  if (!agent) {
    agent = clean(item.agent);
  }

  let model = clean(ctx.model);
  if (!model) {
    model = parseLabeledField(sourceLine, '模型');
  }

  return {
    location,
    host,
    agent,
    model,
    subagentModel: clean(ctx.subagentModel),
  };
}

/** 生成可放进摘要的 context；即使原条目只有旧式 lines，也能保留来源标签。 */
export function summaryContext(
  item: Pick<ApprovalItem, 'context'> &
    Partial<Pick<ApprovalItem, 'lines' | 'agent' | 'title' | 'kind' | 'target'>>,
): ApprovalContext {
  const origin = deriveOrigin(item);
  const ctx: ApprovalContext = {};
  if (origin.location) ctx.location = origin.location;
  if (origin.host) ctx.host = origin.host;
  if (origin.agent) ctx.agent = origin.agent;
  if (origin.model) ctx.model = origin.model;
  if (origin.subagentModel) ctx.subagentModel = origin.subagentModel;
  const role = clean(item.context?.role);
  if (role) ctx.role = role;
  return ctx;
}

/** agent_run 条目的执行位置/模型/角色；摘要裁剪 lines 后仍可从 context 恢复。 */
export function deriveAgentTask(
  item: Pick<ApprovalItem, 'context'> &
    Partial<Pick<ApprovalItem, 'lines' | 'kind' | 'target'>>,
): AgentTaskInfo | null {
  if (item.kind !== 'agent') {
    return null;
  }
  const lines = Array.isArray(item.lines) ? item.lines : [];
  const ctx = item.context ?? {};
  const location =
    byLabel(lines, '执行位置', '远端目标') ||
    normalizeLocation(ctx.location) ||
    (item.target ? `远端 ${item.target}` : '本机');
  const model = byLabel(lines, '模型') || clean(ctx.subagentModel);
  const role = byLabel(lines, '子代理角色', 'Agent') || clean(ctx.role);
  return { location, model, role };
}
