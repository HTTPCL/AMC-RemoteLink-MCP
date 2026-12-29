export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'ai_approved'
  | 'timeout_auto_allow'
  | 'timeout_auto_deny'
  | 'not_processed'
  | 'late_approved'
  | 'late_denied';

export type ExecutionStatus = 'not_started' | 'running' | 'succeeded' | 'failed' | 'skipped';

export type AiReviewStatus = 'reviewing' | 'allowed' | 'flagged' | 'error' | 'skipped';

export type AiReviewRisk = 'low' | 'medium' | 'high';

export interface AiReviewInfo {
  status: AiReviewStatus;
  risk: AiReviewRisk | null;
  reason: string | null;
  model: string | null;
  /** AI 开始审核的时间 */
  startedAt?: number | null;
  /** AI 审核完成的时间 */
  at: number | null;
  /** AI 审核单独计时（毫秒），不计入用户审批等待时间 */
  durationMs?: number | null;
  error: string | null;
}

export interface ApprovalLine {
  label: string;
  text: string;
}

/** 审批来源的机器/agent/模型信息，用于在审批台区分本机与服务器上的 agent。 */
export interface ApprovalContext {
  /** 来源位置，如「本机」「服务器 agent」 */
  location?: string;
  /** 主机名或服务器标识 */
  host?: string;
  /** 发起方 agent 名（codex / claude-code 等） */
  agent?: string;
  /** 发起方使用的模型（如 gpt-6.2-sol） */
  model?: string;
  /** 子代理模型（agent_run 时 opencode 用的模型） */
  subagentModel?: string;
  /** 子代理角色（agent_run 时 opencode 的 agent 名） */
  role?: string;
}

/** 摘要中保留的 agent_run 元信息（lines 被裁剪后列表仍可显示）。 */
export interface AgentTaskInfo {
  location: string;
  model: string;
  role: string;
}

export interface ApprovalItem {
  id: string;
  kind:
    | 'exec'
    | 'exec_batch'
    | 'read'
    | 'write'
    | 'upload'
    | 'download'
    | 'browser'
    | 'agent'
    | 'bridge';
  agent: string;
  context?: ApprovalContext;
  target: string;
  title: string;
  lines: ApprovalLine[];
  elevated: boolean;
  createdAt: number;
  timeoutSeconds: number;
  timeoutAction: 'auto-allow' | 'auto-deny';
  approvalStatus: ApprovalStatus;
  decisionEvents: {
    at: number;
    actor: 'user' | 'timeout' | 'late_user' | 'ai';
    decision: 'allow' | 'deny';
    reason: string | null;
  }[];
  aiReview?: AiReviewInfo | null;
  executionStatus: ExecutionStatus;
  execution: {
    startedAt: number | null;
    finishedAt: number | null;
    exitCode: number | null;
    output: string | null;
    outputTruncated: boolean;
    error: string | null;
  };
}

export type ApprovalItemSummary = Omit<ApprovalItem, 'execution' | 'lines'> & {
  execution: Omit<ApprovalItem['execution'], 'output'>;
  agentTask?: AgentTaskInfo;
};

const LEGAL_COMBINATIONS: Record<ApprovalStatus, readonly ExecutionStatus[]> = Object.assign(
  Object.create(null) as Record<ApprovalStatus, readonly ExecutionStatus[]>,
  {
    pending: ['not_started'],
    approved: ['not_started', 'running', 'succeeded', 'failed'],
    denied: ['skipped'],
    ai_approved: ['not_started', 'running', 'succeeded', 'failed'],
    timeout_auto_allow: ['not_started', 'running', 'succeeded', 'failed'],
    timeout_auto_deny: ['skipped'],
    not_processed: ['skipped'],
    late_approved: ['not_started'],
    late_denied: ['not_started'],
  } satisfies Record<ApprovalStatus, readonly ExecutionStatus[]>,
);

export function isLegalCombination(a: ApprovalStatus, e: ExecutionStatus): boolean {
  const row = LEGAL_COMBINATIONS[a];
  return Array.isArray(row) && row.includes(e);
}

export function assertLegalCombination(item: ApprovalItem): void {
  if (!isLegalCombination(item.approvalStatus, item.executionStatus)) {
    throw new Error(
      `illegal status combination: ${item.approvalStatus} + ${item.executionStatus}`,
    );
  }
}
