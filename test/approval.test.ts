import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isLegalCombination,
  assertLegalCombination,
  type ApprovalItem,
  type ApprovalStatus,
  type ExecutionStatus,
} from '../src/model/approval.js';

const APPROVAL_STATUSES: ApprovalStatus[] = [
  'pending',
  'approved',
  'denied',
  'ai_approved',
  'timeout_auto_allow',
  'timeout_auto_deny',
  'not_processed',
  'late_approved',
  'late_denied',
];

const EXECUTION_STATUSES: ExecutionStatus[] = [
  'not_started',
  'running',
  'succeeded',
  'failed',
  'skipped',
];

const LEGAL: Record<ApprovalStatus, ExecutionStatus[]> = {
  pending: ['not_started'],
  approved: ['not_started', 'running', 'succeeded', 'failed'],
  denied: ['skipped'],
  ai_approved: ['not_started', 'running', 'succeeded', 'failed'],
  timeout_auto_allow: ['not_started', 'running', 'succeeded', 'failed'],
  timeout_auto_deny: ['skipped'],
  not_processed: ['skipped'],
  late_approved: ['not_started'],
  late_denied: ['not_started'],
};

function makeItem(approvalStatus: ApprovalStatus, executionStatus: ExecutionStatus): ApprovalItem {
  return {
    id: 'a1',
    kind: 'exec',
    agent: 'agent-1',
    target: 'host-1',
    title: '测试命令',
    lines: [{ label: '命令', text: 'echo hi' }],
    elevated: false,
    createdAt: 0,
    timeoutSeconds: 60,
    timeoutAction: 'auto-deny',
    approvalStatus,
    decisionEvents: [],
    executionStatus,
    execution: {
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      output: null,
      outputTruncated: false,
      error: null,
    },
  };
}

test('approved 可走 not_started/running/succeeded/failed', () => {
  assert.equal(isLegalCombination('approved', 'not_started'), true);
  assert.equal(isLegalCombination('approved', 'running'), true);
  assert.equal(isLegalCombination('approved', 'succeeded'), true);
  assert.equal(isLegalCombination('approved', 'failed'), true);
});

test('approved+skipped 非法；denied+succeeded 非法', () => {
  assert.equal(isLegalCombination('approved', 'skipped'), false);
  assert.equal(isLegalCombination('denied', 'succeeded'), false);
  assert.throws(() => assertLegalCombination(makeItem('approved', 'skipped')));
  assert.throws(() => assertLegalCombination(makeItem('denied', 'succeeded')));
});

test('late_approved 只允许 not_started（不允许 running）', () => {
  assert.equal(isLegalCombination('late_approved', 'not_started'), true);
  assert.equal(isLegalCombination('late_approved', 'running'), false);
});

test('ai_approved 与 approved 同样允许执行链路', () => {
  assert.equal(isLegalCombination('ai_approved', 'not_started'), true);
  assert.equal(isLegalCombination('ai_approved', 'running'), true);
  assert.equal(isLegalCombination('ai_approved', 'succeeded'), true);
  assert.equal(isLegalCombination('ai_approved', 'failed'), true);
  assert.equal(isLegalCombination('ai_approved', 'skipped'), false);
});

test('45 个组合逐一断言：与期望表一致，表外组合全部为 false', () => {
  for (const a of APPROVAL_STATUSES) {
    for (const e of EXECUTION_STATUSES) {
      const expected = LEGAL[a].includes(e);
      assert.equal(
        isLegalCombination(a, e),
        expected,
        `isLegalCombination(${a}, ${e}) 应为 ${expected}`,
      );
    }
  }
});

test('assertLegalCombination 对合法组合不抛、对非法组合抛 illegal status combination', () => {
  for (const a of APPROVAL_STATUSES) {
    for (const e of EXECUTION_STATUSES) {
      const item = makeItem(a, e);
      if (LEGAL[a].includes(e)) {
        assert.doesNotThrow(() => assertLegalCombination(item));
      } else {
        assert.throws(() => assertLegalCombination(item), /illegal status combination/);
      }
    }
  }
});

test('表外状态返回 false 而不崩溃（含原型链键）', () => {
  assert.equal(isLegalCombination('bogus' as ApprovalStatus, 'skipped'), false);
  assert.equal(isLegalCombination('toString' as ApprovalStatus, 'skipped'), false);
  assert.equal(isLegalCombination('constructor' as ApprovalStatus, 'skipped'), false);
  assert.equal(isLegalCombination('pending', 'bogus' as ExecutionStatus), false);
  assert.equal(isLegalCombination('bogus' as ApprovalStatus, 'bogus' as ExecutionStatus), false);
  assert.throws(
    () => assertLegalCombination({ approvalStatus: 'bogus', executionStatus: 'skipped' } as unknown as ApprovalItem),
    /illegal status combination/,
  );
});
