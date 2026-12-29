import { randomUUID } from 'node:crypto';
import type { BridgeManager } from '../bridge/manager.js';
import { formatBridgeStatus } from '../bridge/manager.js';
import type { ApprovalQueue, ApprovalRequest, DecisionResult } from './queue.js';

export type BridgeAction =
  | { type: 'status' }
  | { type: 'start'; root: string; target: string }
  | { type: 'stop' };

export interface BridgeCallResult {
  gated: boolean;
  status: DecisionResult['status'];
  reason?: string | null;
  exitCode?: number;
  stdout?: string;
  error?: string | null;
}

export interface BridgeGateOptions {
  queue: ApprovalQueue;
  manager: BridgeManager;
  req: ApprovalRequest;
  action: BridgeAction;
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

/**
 * 文件桥的唯一执行入口：状态查询免审批；启动/停止走审批，
 * 批准后才由 daemon 拉起或关闭本地 HTTP 服务与反向隧道，结果回写历史。
 */
export async function runBridgeCall(opts: BridgeGateOptions): Promise<BridgeCallResult> {
  const { queue, manager, req, action } = opts;
  const now = opts.now ?? Date.now;

  if (action.type === 'status') {
    return {
      gated: false,
      status: 'approved',
      exitCode: 0,
      stdout: formatBridgeStatus(manager.status()),
    };
  }

  if (action.type === 'start' && manager.matches(action.root, action.target)) {
    return {
      gated: false,
      status: 'approved',
      exitCode: 0,
      stdout: `${formatBridgeStatus(manager.status())}\n（同一根目录与目标已在运行，未重复申请）`,
    };
  }

  if (action.type === 'stop' && !manager.isRunning()) {
    return {
      gated: false,
      status: 'approved',
      exitCode: 0,
      stdout: '文件桥本来就没在运行。',
    };
  }

  const clientId = req.clientId.length > 0 ? req.clientId : opts.newId?.() ?? randomUUID();
  const decision = await queue.create({ ...req, clientId });
  if (!isApproved(decision)) {
    const result: BridgeCallResult = { gated: true, status: decision.status };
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

  let exitCode = 0;
  let output = '';
  let failure: string | null = null;
  try {
    if (action.type === 'start') {
      output = formatBridgeStatus(
        await manager.start({ root: action.root, target: action.target }),
      );
    } else {
      await manager.stop();
      output = '文件桥已停止。';
    }
  } catch (error) {
    exitCode = 1;
    failure = error instanceof Error ? error.message : String(error);
  }

  try {
    await queue.reportExecution(clientId, {
      executionStatus: exitCode === 0 ? 'succeeded' : 'failed',
      execution: {
        startedAt,
        finishedAt: now(),
        exitCode,
        output: output.length > 0 ? output : null,
        outputTruncated: false,
        error: failure,
      },
    });
  } catch (error) {
    warn(`文件桥执行结果回写失败：${error instanceof Error ? error.message : String(error)}`);
  }

  return {
    gated: true,
    status: decision.status,
    exitCode,
    stdout: output,
    error: failure,
  };
}
