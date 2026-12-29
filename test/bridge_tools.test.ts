import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callTool, type ToolDeps } from '../src/mcp/tools.js';
import type { BridgeAction, BridgeCallResult } from '../src/daemon/bridge_gate.js';
import type { ApprovalRequest } from '../src/daemon/queue.js';

function makeDeps(result: BridgeCallResult): {
  deps: ToolDeps;
  calls: Array<{ req: ApprovalRequest; action: BridgeAction }>;
} {
  const calls: Array<{ req: ApprovalRequest; action: BridgeAction }> = [];
  const deps: ToolDeps = {
    client: {
      submit: async () => ({ status: 'approved' }),
      reportExecution: async () => {},
      extend: async () => ({ ok: true, waitedMs: 0 }),
      newTicket: async () => 'ticket',
      browserCall: async () => ({ gated: false, status: 'approved' }),
      bridgeCall: async (req, action) => {
        calls.push({ req, action });
        return result;
      },
      isOpen: () => true,
      close: () => {},
    },
    settings: { get: () => ({}) } as unknown as ToolDeps['settings'],
    agent: 'tester',
    newId: () => 'cid-1',
  };
  return { deps, calls };
}

test('MCP 侧：bridge_start 生成审批卡并透传动作', async () => {
  const { deps, calls } = makeDeps({
    gated: true,
    status: 'approved',
    exitCode: 0,
    stdout: 'ok',
  });
  const result = await callTool(deps, 'bridge_start', {
    root: 'E:\\work',
    target: 'agent',
    expected_result: '让远端 agent 读写本地源码',
  });
  assert.deepEqual(result, { status: 'approved', exitCode: 0, stdout: 'ok' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].req.kind, 'bridge');
  assert.equal(calls[0].req.target, 'agent');
  assert.equal(calls[0].req.agent, 'tester');
  assert.deepEqual(calls[0].action, { type: 'start', root: 'E:\\work', target: 'agent' });
  assert.deepEqual(
    calls[0].req.lines.map((line) => line.label),
    ['动作', '根目录', '远端目标', '隧道', '风险', '预期结果'],
  );
  assert.equal(calls[0].req.lines[1].text, 'E:\\work');
  assert.equal(calls[0].req.lines[3].text, '127.0.0.1:8765 → agent:127.0.0.1:8765');
  assert.match(calls[0].req.lines[4].text, /可读写根目录下所有文件/);
});

test('MCP 侧：bridge_start 缺 expected_result 直接报错，不进 IPC', async () => {
  const { deps, calls } = makeDeps({ gated: true, status: 'approved' });
  await assert.rejects(
    callTool(deps, 'bridge_start', { root: 'E:\\work', target: 'agent' }),
    /缺少参数 expected_result/,
  );
  assert.equal(calls.length, 0);
});

test('MCP 侧：bridge_status 免 expected_result，bridge_stop 需要', async () => {
  const { deps, calls } = makeDeps({
    gated: false,
    status: 'approved',
    exitCode: 0,
    stdout: '状态',
  });
  const status = await callTool(deps, 'bridge_status', {});
  assert.deepEqual(status, { status: 'approved', exitCode: 0, stdout: '状态' });
  assert.deepEqual(calls[0].action, { type: 'status' });

  await assert.rejects(callTool(deps, 'bridge_stop', {}), /缺少参数 expected_result/);
  await callTool(deps, 'bridge_stop', { expected_result: '用完就关' });
  assert.deepEqual(calls[1].action, { type: 'stop' });
  assert.equal(calls[1].req.lines[0].label, '动作');
});

test('MCP 侧：bridge 工具返回被拒时不带 exitCode', async () => {
  const { deps } = makeDeps({ gated: true, status: 'denied', reason: '不同意' });
  const result = await callTool(deps, 'bridge_stop', { expected_result: '关掉' });
  assert.deepEqual(result, { status: 'denied', reason: '不同意' });
});
