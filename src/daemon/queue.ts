import {
  assertLegalCombination,
  type AiReviewInfo,
  type ApprovalContext,
  type ApprovalItem,
  type ApprovalLine,
  type ExecutionStatus,
} from '../model/approval.js';
import type { HistoryStore } from '../history/store.js';
import type { SettingsStore } from '../settings/store.js';
import { nullLogger, type Logger } from '../log/logger.js';
import type { AiReviewOutcome } from './ai_review.js';

export interface ApprovalAiReviewer {
  review(item: ApprovalItem): Promise<AiReviewOutcome>;
}

export type DecisionResult =
  | { status: 'approved' }
  | { status: 'denied'; reason: string | null }
  | { status: 'ai_approved' }
  | { status: 'timeout_auto_allow' }
  | { status: 'timeout_auto_deny' }
  | { status: 'not_processed' };

export interface ApprovalRequest {
  clientId: string;
  kind: ApprovalItem['kind'];
  agent: string;
  context?: ApprovalContext;
  target: string;
  title: string;
  lines: ApprovalLine[];
  elevated: boolean;
}

export type QueueEvent = { type: 'created' | 'warn' | 'attention' | 'resolved'; item: ApprovalItem };

export interface ExecutionPatch {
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

interface TimerHandle {
  cancel: () => void;
}

interface Entry {
  item: ApprovalItem;
  settled: boolean;
  resolve: (result: DecisionResult) => void;
  warnSeconds: number;
  agentWaitDeadline: number;
  extendedCount: number;
  timers: TimerHandle[];
  agentTimer: TimerHandle | null;
}

export interface ApprovalQueueOptions {
  settings: SettingsStore;
  history: HistoryStore;
  onChange: (event: QueueEvent) => void;
  reviewer?: ApprovalAiReviewer;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  log?: Logger;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function defaultSetTimer(fn: () => void, ms: number): TimerHandle {
  const handle = setTimeout(() => {
    void Promise.resolve()
      .then(fn)
      .catch((error: unknown) => {
        process.stderr.write(`amc-remotelink: 定时器回调失败: ${String(error)}\n`);
      });
  }, ms);
  return { cancel: () => clearTimeout(handle) };
}

export class ApprovalQueue {
  private readonly settings: SettingsStore;
  private readonly history: HistoryStore;
  private readonly onChange: (event: QueueEvent) => void;
  private readonly reviewer: ApprovalAiReviewer | undefined;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  private readonly log: Logger;
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(event: QueueEvent) => void>();

  constructor(opts: ApprovalQueueOptions) {
    this.settings = opts.settings;
    this.history = opts.history;
    this.onChange = opts.onChange;
    this.reviewer = opts.reviewer;
    this.now = opts.now ?? (() => Date.now());
    this.setTimer = opts.setTimer ?? defaultSetTimer;
    this.log = opts.log ?? nullLogger;
  }

  subscribe(listener: (event: QueueEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async create(req: ApprovalRequest): Promise<DecisionResult> {
    if (this.entries.has(req.clientId)) {
      throw new Error(`重复的 clientId：${req.clientId}`);
    }
    const settings = this.settings.get();
    const now = this.now();
    const aiEnabled = settings.aiReview.enabled;
    const aiModel = settings.aiReview.model.trim() || null;
    const item: ApprovalItem = {
      id: req.clientId,
      kind: req.kind,
      agent: req.agent,
      ...(req.context ? { context: clone(req.context) } : {}),
      target: req.target,
      title: req.title,
      lines: clone(req.lines),
      elevated: req.elevated,
      createdAt: now,
      timeoutSeconds: settings.timeout.timeoutSeconds,
      timeoutAction: settings.timeout.timeoutAction,
      approvalStatus: 'pending',
      decisionEvents: [],
      ...(aiEnabled
        ? {
            aiReview: {
              status: 'reviewing' as const,
              risk: null,
              reason: null,
              model: aiModel,
              startedAt: now,
              at: null,
              durationMs: null,
              error: null,
            },
          }
        : {}),
      executionStatus: 'not_started',
      execution: {
        startedAt: null,
        finishedAt: null,
        exitCode: null,
        output: null,
        outputTruncated: false,
        error: null,
      },
    };
    const entry: Entry = {
      item,
      settled: false,
      resolve: () => {},
      warnSeconds: settings.timeout.timeoutWarnSeconds,
      agentWaitDeadline: now + settings.agent.agentWaitSeconds * 1000,
      extendedCount: 0,
      timers: [],
      agentTimer: null,
    };
    this.entries.set(item.id, entry);
    try {
      await this.history.append(item);
    } catch (error) {
      this.entries.delete(item.id);
      throw error;
    }
    const promise = new Promise<DecisionResult>((resolve) => {
      entry.resolve = resolve;
    });
    this.scheduleTimers(entry);
    this.emit({ type: 'created', item: clone(item) });
    this.log.info('审批创建', {
      id: item.id,
      kind: item.kind,
      agent: item.agent,
      target: item.target,
      title: item.title,
      timeoutSeconds: item.timeoutSeconds,
      timeoutAction: item.timeoutAction,
      agentWaitSeconds: settings.agent.agentWaitSeconds,
      aiReview: aiEnabled,
    });
    if (aiEnabled) {
      void this.runAiReview(entry);
    }
    return promise;
  }

  async decide(
    id: string,
    decision: 'allow' | 'deny',
    reason: string | null,
    actor: 'user' | 'late_user',
  ): Promise<{ ok: boolean; alreadyDecided: boolean }> {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error(`未知的审批条目：${id}`);
    }
    if (entry.item.approvalStatus === 'pending') {
      if (entry.item.aiReview?.status === 'reviewing') {
        const at = this.now();
        entry.item.aiReview = {
          ...entry.item.aiReview,
          status: 'skipped',
          reason: '用户已手动处理，未等待 AI 审核结果',
          at,
          durationMs: this.aiElapsedMs(entry.item.aiReview, at),
        };
      }
      if (decision === 'allow') {
        entry.item.approvalStatus = 'approved';
        entry.item.executionStatus = 'not_started';
      } else {
        entry.item.approvalStatus = 'denied';
        entry.item.executionStatus = 'skipped';
      }
      entry.item.decisionEvents.push({ at: this.now(), actor, decision, reason });
      try {
        await this.record(entry);
      } catch (error) {
        this.warn(`决策落盘失败：${String(error)}`);
      } finally {
        this.log.info('审批决策', { id, decision, actor, reason });
        this.settle(entry, decision === 'allow' ? { status: 'approved' } : { status: 'denied', reason });
      }
      return { ok: true, alreadyDecided: false };
    }
    if (entry.item.approvalStatus === 'not_processed') {
      entry.item.approvalStatus = decision === 'allow' ? 'late_approved' : 'late_denied';
      entry.item.executionStatus = 'not_started';
      entry.item.decisionEvents.push({ at: this.now(), actor: 'late_user', decision, reason });
      try {
        await this.record(entry);
      } catch (error) {
        this.warn(`延迟决策落盘失败：${String(error)}`);
      }
      this.log.warn('agent 离开后的迟到决策，永不执行', { id, decision, actor });
      return { ok: false, alreadyDecided: true };
    }
    return { ok: false, alreadyDecided: true };
  }

  async reportExecution(id: string, patch: ExecutionPatch): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error(`未知的审批条目：${id}`);
    }
    const candidate: ApprovalItem = {
      ...entry.item,
      executionStatus: patch.executionStatus,
      execution: { ...entry.item.execution, ...patch.execution },
    };
    assertLegalCombination(candidate);
    entry.item.executionStatus = candidate.executionStatus;
    entry.item.execution = candidate.execution;
    if (!this.history.get(id)) {
      this.warn(`执行结果未能写入历史：条目已不在 history（${id}）`);
    }
    await this.history.update(id, {
      executionStatus: candidate.executionStatus,
      execution: candidate.execution,
    });
    this.emit({ type: 'resolved', item: clone(entry.item) });
    this.log.debug('执行状态回写', {
      id,
      status: patch.executionStatus,
      exitCode: patch.execution.exitCode,
      outputBytes: patch.execution.output === null ? 0 : Buffer.byteLength(patch.execution.output, 'utf8'),
      error: patch.execution.error === null ? null : patch.execution.error.slice(0, 200),
    });
    this.trim();
  }

  list(): ApprovalItem[] {
    return [...this.entries.values()].reverse().map((entry) => clone(entry.item));
  }

  get(id: string): ApprovalItem | undefined {
    const entry = this.entries.get(id);
    return entry ? clone(entry.item) : undefined;
  }

  pendingCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.item.approvalStatus === 'pending') {
        count += 1;
      }
    }
    return count;
  }

  async extendWait(id: string): Promise<{ ok: boolean; waitedMs: number }> {
    const entry = this.entries.get(id);
    if (!entry || entry.settled || entry.item.approvalStatus !== 'pending') {
      return { ok: false, waitedMs: 0 };
    }
    const agent = this.settings.get().agent;
    if (entry.extendedCount >= agent.extendMax) {
      return { ok: false, waitedMs: 0 };
    }
    entry.extendedCount += 1;
    entry.agentWaitDeadline += agent.extendSeconds * 1000;
    if (entry.agentTimer) {
      entry.agentTimer.cancel();
    }
    const ms = Math.max(0, entry.agentWaitDeadline - this.now());
    const handle = this.setTimer(() => this.onAgentWait(entry), ms);
    entry.timers.push(handle);
    entry.agentTimer = handle;
    return { ok: true, waitedMs: ms };
  }

  private scheduleTimers(entry: Entry): void {
    // AI 审核进行中不计用户时间：暂不启动用户超时/预警，只挂 agentWait。
    // AI 放行则直接结束；AI 转人工后从审核结束时刻起重新计满用户超时窗口。
    if (entry.item.aiReview?.status !== 'reviewing') {
      this.armUserTimers(entry);
    }
    this.armAgentWait(entry);
  }

  private armUserTimers(entry: Entry, options: { skipImmediateWarn?: boolean } = {}): void {
    const timeoutSeconds = entry.item.timeoutSeconds;
    if (timeoutSeconds <= 0) {
      return;
    }
    this.arm(entry, timeoutSeconds * 1000, () => this.onTimeout(entry));
    const warnSeconds = Math.min(entry.warnSeconds, timeoutSeconds);
    const warnDelayMs = Math.max(0, (timeoutSeconds - warnSeconds) * 1000);
    if (warnSeconds > 0 && (!options.skipImmediateWarn || warnDelayMs > 0)) {
      this.arm(entry, warnDelayMs, () => this.onWarn(entry));
    }
  }

  private aiElapsedMs(ai: AiReviewInfo | null | undefined, now: number): number | null {
    if (!ai || ai.startedAt == null) {
      return null;
    }
    return Math.max(0, now - ai.startedAt);
  }

  private arm(entry: Entry, ms: number, fn: () => void): void {
    entry.timers.push(this.setTimer(fn, Math.max(0, ms)));
  }

  private armAgentWait(entry: Entry): void {
    const ms = Math.max(0, entry.agentWaitDeadline - this.now());
    const handle = this.setTimer(() => this.onAgentWait(entry), ms);
    entry.timers.push(handle);
    entry.agentTimer = handle;
  }

  private async onTimeout(entry: Entry): Promise<void> {
    if (entry.settled || entry.item.approvalStatus !== 'pending') {
      return;
    }
    const allow = entry.item.timeoutAction === 'auto-allow';
    entry.item.approvalStatus = allow ? 'timeout_auto_allow' : 'timeout_auto_deny';
    entry.item.executionStatus = allow ? 'not_started' : 'skipped';
    entry.item.decisionEvents.push({
      at: this.now(),
      actor: 'timeout',
      decision: allow ? 'allow' : 'deny',
      reason: null,
    });
    try {
      await this.record(entry);
    } catch (error) {
      this.warn(`超时落盘失败：${String(error)}`);
    } finally {
      this.log.info('审批超时', { id: entry.item.id, autoAllow: allow });
      this.settle(entry, allow ? { status: 'timeout_auto_allow' } : { status: 'timeout_auto_deny' });
    }
  }

  private onWarn(entry: Entry): void {
    if (entry.settled || entry.item.approvalStatus !== 'pending') {
      return;
    }
    this.emit({ type: 'warn', item: clone(entry.item) });
  }

  private async onAgentWait(entry: Entry): Promise<void> {
    if (entry.settled || entry.item.approvalStatus !== 'pending') {
      return;
    }
    entry.item.approvalStatus = 'not_processed';
    entry.item.executionStatus = 'skipped';
    if (entry.item.aiReview?.status === 'reviewing') {
      const at = this.now();
      entry.item.aiReview = {
        ...entry.item.aiReview,
        status: 'skipped',
        reason: '等待窗口结束前 AI 审核未完成',
        at,
        durationMs: this.aiElapsedMs(entry.item.aiReview, at),
      };
    }
    this.cancelAll(entry);
    try {
      await this.record(entry);
    } catch (error) {
      this.warn(`agent 离开落盘失败：${String(error)}`);
    } finally {
      this.log.warn('agent 等待超时，审批未处理', { id: entry.item.id });
      this.settle(entry, { status: 'not_processed' });
    }
  }

  private async runAiReview(entry: Entry): Promise<void> {
    const snapshot = clone(entry.item);
    let outcome: AiReviewOutcome;
    try {
      outcome = this.reviewer
        ? await this.reviewer.review(snapshot)
        : { ok: false, error: '未配置 AI 审核器', durationMs: 0 };
    } catch (error) {
      outcome = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: 0,
      };
    }
    if (entry.settled || entry.item.approvalStatus !== 'pending') {
      return;
    }
    const at = this.now();
    const model = entry.item.aiReview?.model ?? null;
    const startedAt = entry.item.aiReview?.startedAt ?? null;
    const durationMs =
      Number.isFinite(outcome.durationMs) && outcome.durationMs >= 0
        ? Math.round(outcome.durationMs)
        : this.aiElapsedMs(entry.item.aiReview, at);
    if (outcome.ok && outcome.decision === 'allow') {
      entry.item.approvalStatus = 'ai_approved';
      entry.item.executionStatus = 'not_started';
      entry.item.aiReview = {
        status: 'allowed',
        risk: outcome.risk,
        reason: outcome.reason || null,
        model: outcome.model ?? model,
        startedAt,
        at,
        durationMs,
        error: null,
      };
      entry.item.decisionEvents.push({
        at,
        actor: 'ai',
        decision: 'allow',
        reason: outcome.reason || null,
      });
      this.log.info('AI 审核放行', {
        id: entry.item.id,
        kind: entry.item.kind,
        risk: outcome.risk,
        reason: outcome.reason,
        durationMs: outcome.durationMs,
      });
      try {
        await this.record(entry);
      } catch (error) {
        this.warn(`AI 审核落盘失败：${String(error)}`);
      } finally {
        this.settle(entry, { status: 'ai_approved' });
      }
      return;
    }

    if (outcome.ok) {
      entry.item.aiReview = {
        status: 'flagged',
        risk: outcome.risk,
        reason: outcome.reason || null,
        model: outcome.model ?? model,
        startedAt,
        at,
        durationMs,
        error: null,
      };
      this.log.info('AI 审核转人工', {
        id: entry.item.id,
        kind: entry.item.kind,
        risk: outcome.risk,
        reason: outcome.reason,
        durationMs: outcome.durationMs,
      });
    } else {
      entry.item.aiReview = {
        status: 'error',
        risk: null,
        reason: null,
        model,
        startedAt,
        at,
        durationMs,
        error: outcome.error,
      };
      this.log.warn('AI 审核失败，转人工', {
        id: entry.item.id,
        kind: entry.item.kind,
        error: outcome.error,
        durationMs: outcome.durationMs,
      });
    }
    // AI 审核期间的耗时不计入用户时间：从审核结束（at）开始重新计满用户超时窗口。
    // skipImmediateWarn：attention 已触发提醒，避免 timeoutWarnSeconds=timeoutSeconds 时 0ms 重复响铃。
    this.armUserTimers(entry, { skipImmediateWarn: true });
    try {
      await this.record(entry, 'attention');
    } catch (error) {
      this.warn(`AI 审核转人工落盘失败：${String(error)}`);
      this.emit({ type: 'attention', item: clone(entry.item) });
    }
  }

  private async record(entry: Entry, eventType: QueueEvent['type'] = 'resolved'): Promise<void> {
    const { item } = entry;
    const patch: Partial<ApprovalItem> = {
      approvalStatus: item.approvalStatus,
      executionStatus: item.executionStatus,
      decisionEvents: item.decisionEvents,
    };
    if (item.aiReview) {
      patch.aiReview = item.aiReview;
    }
    await this.history.update(item.id, patch);
    this.emit({ type: eventType, item: clone(item) });
  }

  private settle(entry: Entry, result: DecisionResult): void {
    if (entry.settled) {
      return;
    }
    entry.settled = true;
    this.cancelAll(entry);
    entry.resolve(result);
    this.trim();
  }

  private isDrained(entry: Entry): boolean {
    if (!entry.settled) {
      return false;
    }
    const status = entry.item.approvalStatus;
    if (status === 'late_approved' || status === 'late_denied') {
      return true;
    }
    const execution = entry.item.executionStatus;
    return execution === 'succeeded' || execution === 'failed' || execution === 'skipped';
  }

  private trim(): void {
    const maxItems = this.settings.get().history.maxItems;
    if (!Number.isFinite(maxItems) || maxItems < 1) {
      return;
    }
    const drained: string[] = [];
    for (const [id, entry] of this.entries) {
      if (this.isDrained(entry)) {
        drained.push(id);
      }
    }
    if (drained.length <= maxItems) {
      return;
    }
    for (const id of drained.slice(0, drained.length - maxItems)) {
      this.entries.delete(id);
    }
  }

  private warn(message: string): void {
    process.stderr.write(`amc-remotelink: ${message}\n`);
    this.log.error(message);
  }

  private emit(event: QueueEvent): void {
    try {
      this.onChange(event);
    } catch (error) {
      this.warn(`变更通知回调失败：${String(error)}`);
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.warn(`变更监听器失败：${String(error)}`);
      }
    }
  }

  private cancelAll(entry: Entry): void {
    for (const timer of entry.timers) {
      timer.cancel();
    }
    entry.timers = [];
    entry.agentTimer = null;
  }
}
