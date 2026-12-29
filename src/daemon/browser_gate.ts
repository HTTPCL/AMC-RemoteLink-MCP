import { randomUUID } from 'node:crypto';
import type { BrowserAction, BrowserCallResult } from '../browser/contract.js';
import type { BrowserController } from '../browser/controller.js';
import { fitForIpc } from '../remote/exec.js';
import type { ApprovalQueue, ApprovalRequest, DecisionResult } from './queue.js';

const REPORT_OUTPUT_LIMIT = 700 * 1024;
const REPORT_ERROR_LIMIT = 100 * 1024;

export interface BrowserGateOptions {
  queue: ApprovalQueue;
  controller: BrowserController;
  req: ApprovalRequest;
  action: BrowserAction;
  now?: () => number;
  newId?: () => string;
}

function isApproved(decision: DecisionResult): boolean {
  return (
    decision.status === 'approved' ||
    decision.status === 'ai_approved' ||
    decision.status === 'timeout_auto_allow'
  );
}

function warn(message: string): void {
  process.stderr.write(`amc-remotelink: ${message}\n`);
}

function errorText(error: string | null, budget: number): string | null {
  if (error === null) {
    return null;
  }
  return fitForIpc(error, budget).text;
}

/**
 * 浏览器动作的唯一执行入口：daemon 内先过审批（只读动作可免审），
 * 再用常驻 CDP 连接执行，并把结果回写审批历史。
 */
export async function runGatedBrowserCall(opts: BrowserGateOptions): Promise<BrowserCallResult> {
  const { queue, controller, req, action } = opts;
  const now = opts.now ?? Date.now;

  if (!controller.requiresApproval(action)) {
    const result = await controller.execute(action);
    const fit = fitForIpc(result.stdout, Math.min(controller.outputLimit(), REPORT_OUTPUT_LIMIT));
    return {
      gated: false,
      status: 'approved',
      exitCode: result.exitCode,
      stdout: fit.text,
      truncated: result.truncated || fit.truncated,
      error: errorText(result.error, REPORT_ERROR_LIMIT),
    };
  }

  const clientId = req.clientId.length > 0 ? req.clientId : opts.newId?.() ?? randomUUID();
  const decision = await queue.create({ ...req, clientId });
  if (!isApproved(decision)) {
    const result: BrowserCallResult = { gated: true, status: decision.status };
    if (decision.status === 'denied') {
      result.reason = decision.reason;
    }
    return result;
  }

  const startedAt = now();
  await queue.reportExecution(clientId, {
    executionStatus: 'running',
    execution: {
      startedAt,
      finishedAt: null,
      exitCode: null,
      output: null,
      outputTruncated: false,
      error: null,
    },
  });

  const result = await controller.execute(action);
  const fit = fitForIpc(result.stdout, Math.min(controller.outputLimit(), REPORT_OUTPUT_LIMIT));
  const failure = errorText(result.error, REPORT_ERROR_LIMIT);
  try {
    await queue.reportExecution(clientId, {
      executionStatus: result.exitCode === 0 ? 'succeeded' : 'failed',
      execution: {
        startedAt,
        finishedAt: now(),
        exitCode: result.exitCode,
        output: fit.text,
        outputTruncated: result.truncated || fit.truncated,
        error: failure,
      },
    });
  } catch (error) {
    warn(`浏览器执行结果回写失败：${error instanceof Error ? error.message : String(error)}`);
  }

  return {
    gated: true,
    status: decision.status,
    exitCode: result.exitCode,
    stdout: fit.text,
    truncated: result.truncated || fit.truncated,
    error: failure,
  };
}
