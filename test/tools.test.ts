import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcClient } from '../src/daemon/ipc.js';
import type { DecisionResult, ExecutionPatch } from '../src/daemon/queue.js';
import type { BrowserCallResult } from '../src/browser/contract.js';
import type { SettingsStore } from '../src/settings/store.js';
import { callTool, fitForIpc, type ToolDeps, type ToolOutcome } from '../src/mcp/tools.js';

function makeSettings(batchContinueOnFailure = false): SettingsStore {
  return {
    get: () => ({
      exec: {
        commandTimeoutSeconds: 2,
        outputLimitBytes: 1000,
        batchContinueOnFailure,
      },
      opencode: {
        binary: 'opencode',
        defaultModel: 'oc/deepseek-flash',
        defaultAgent: 'build',
        timeoutSeconds: 600,
        outputLimitBytes: 262144,
      },
    }),
  } as unknown as SettingsStore;
}

interface Call {
  type: 'submit' | 'report' | 'browser';
  id?: string;
  req?: Record<string, unknown>;
  patch?: ExecutionPatch;
  action?: unknown;
}

function makeDeps(
  decision: DecisionResult,
  opts: { batchContinueOnFailure?: boolean; browserResult?: BrowserCallResult } = {},
): { deps: ToolDeps; calls: Call[] } {
  const calls: Call[] = [];
  const client: IpcClient = {
    submit: async (req) => {
      calls.push({ type: 'submit', req: req as unknown as Record<string, unknown> });
      return decision;
    },
    reportExecution: async (id, patch) => {
      calls.push({ type: 'report', id, patch });
    },
    extend: async () => ({ ok: true, waitedMs: 0 }),
    newTicket: async () => 'ticket',
    browserCall: async (req, action) => {
      calls.push({ type: 'browser', req: req as unknown as Record<string, unknown>, action });
      return (
        opts.browserResult ?? {
          gated: true,
          status: decision.status === 'not_processed' ? 'not_processed' : decision.status,
          reason: decision.status === 'denied' ? decision.reason : null,
        }
      );
    },
    close: () => {},
    isOpen: () => true,
    bridgeCall: async (req, action) => {
      calls.push({ type: 'submit', req: req as unknown as Record<string, unknown> });
      return { gated: true, status: decision.status, exitCode: 0 };
    },
  };
  return {
    deps: {
      client,
      settings: makeSettings(opts.batchContinueOnFailure === true),
      agent: 'tester',
      newId: () => 'cid-1',
      now: () => 1000,
    },
    calls,
  };
}

test('拒绝 → 返回 denied + reason，且 runner 未被调用', async () => {
  const { deps, calls } = makeDeps({ status: 'denied', reason: '不允许' });
  let ran = false;
  deps.run = async () => {
    ran = true;
    return { code: 0, stdout: '', stderr: '' };
  };
  const out = (await callTool(deps, 'remote_exec', {
    target: 'home',
    command: 'hostname',
    expected_result: 'home',
  })) as ToolOutcome;
  assert.equal(out.status, 'denied');
  assert.equal(out.reason, '不允许');
  assert.equal(ran, false);
  assert.equal(calls.filter((call) => call.type === 'report').length, 0);
});

test('允许 → 返回 approved + exitCode + stdout，并两次回写', async () => {
  const { deps, calls } = makeDeps({ status: 'approved' });
  let commandArg = '';
  deps.run = async (_cmd, args) => {
    commandArg = args.at(-1) ?? '';
    return { code: 0, stdout: 'ok', stderr: '' };
  };
  const out = (await callTool(deps, 'remote_exec', {
    target: 'home',
    command: 'hostname',
    expected_result: 'home',
  })) as ToolOutcome;

  assert.equal(out.status, 'approved');
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout, 'ok');
  assert.equal(out.error, null);
  assert.ok(commandArg.endsWith('hostname'));

  const reports = calls.filter((call) => call.type === 'report');
  assert.equal(reports.length, 2);
  assert.equal(reports[0].id, 'cid-1');
  assert.equal(reports[1].id, 'cid-1');
  assert.equal(reports[0].patch?.executionStatus, 'running');
  assert.equal(reports[0].patch?.execution.startedAt, 1000);
  assert.equal(reports[1].patch?.executionStatus, 'succeeded');
  assert.equal(reports[1].patch?.execution.output, 'ok');
});

test('not_processed → 返回 not_processed 且 runner 未被调用', async () => {
  const { deps } = makeDeps({ status: 'not_processed' });
  let ran = false;
  deps.run = async () => {
    ran = true;
    return { code: 0, stdout: '', stderr: '' };
  };
  const out = (await callTool(deps, 'remote_exec', {
    target: 'home',
    command: 'hostname',
    expected_result: 'home',
  })) as ToolOutcome;
  assert.equal(out.status, 'not_processed');
  assert.equal(ran, false);
});

test('批量第 2 步失败（默认停止）→ 第 3 步 skipped', async () => {
  const { deps } = makeDeps({ status: 'approved' });
  deps.run = async (_cmd, args) => {
    const command = args.at(-1) ?? '';
    if (command.includes('cmd-b')) {
      return { code: 1, stdout: '', stderr: 'boom' };
    }
    return { code: 0, stdout: 'ok', stderr: '' };
  };
  const out = (await callTool(deps, 'remote_exec_batch', {
    target: 'home',
    steps: [
      { command: 'cmd-a', expected_result: 'a' },
      { command: 'cmd-b', expected_result: 'b' },
      { command: 'cmd-c', expected_result: 'c' },
    ],
  })) as ToolOutcome;

  assert.equal(out.exitCode, 1);
  assert.deepEqual(out.steps, [
    { index: 0, status: 'succeeded', exitCode: 0 },
    { index: 1, status: 'failed', exitCode: 1 },
    { index: 2, status: 'skipped', exitCode: null },
  ]);
});

test('batchContinueOnFailure=true → 失败后继续执行第 3 步', async () => {
  const { deps } = makeDeps({ status: 'approved' }, { batchContinueOnFailure: true });
  const seen: string[] = [];
  deps.run = async (_cmd, args) => {
    const command = args.at(-1) ?? '';
    seen.push(command);
    if (command.includes('cmd-b')) {
      return { code: 1, stdout: '', stderr: 'boom' };
    }
    return { code: 0, stdout: 'ok', stderr: '' };
  };
  const out = (await callTool(deps, 'remote_exec_batch', {
    target: 'home',
    steps: [
      { command: 'cmd-a', expected_result: 'a' },
      { command: 'cmd-b', expected_result: 'b' },
      { command: 'cmd-c', expected_result: 'c' },
    ],
  })) as ToolOutcome;

  assert.equal(seen.length, 3);
  assert.equal(out.steps?.[2].status, 'succeeded');
  assert.equal(out.exitCode, 1);
});

test('执行超时 → exitCode=-1 且 error 记入结果', async () => {
  const { deps, calls } = makeDeps({ status: 'approved' });
  deps.run = async () => {
    throw new Error('执行超时');
  };
  const out = (await callTool(deps, 'remote_exec', {
    target: 'home',
    command: 'Start-Sleep 100',
    expected_result: '无',
  })) as ToolOutcome;

  assert.equal(out.exitCode, -1);
  assert.equal(out.error, '执行超时');
  const report = calls.filter((call) => call.type === 'report').at(-1);
  assert.equal(report?.patch?.executionStatus, 'failed');
  assert.equal(report?.patch?.execution.error, '执行超时');
});

test('daemon 不可用 → 工具报错且 runner 未被调用', async () => {
  const { deps } = makeDeps({ status: 'approved' });
  deps.client.submit = async () => {
    throw new Error('IPC 连接已关闭');
  };
  let ran = false;
  deps.run = async () => {
    ran = true;
    return { code: 0, stdout: '', stderr: '' };
  };
  await assert.rejects(
    callTool(deps, 'remote_exec', {
      target: 'home',
      command: 'hostname',
      expected_result: 'home',
    }),
    /IPC 连接已关闭/,
  );
  assert.equal(ran, false);
});

test('remote_exec 的审批行包含命令、预期结果、工作目录与提权', async () => {
  const { deps, calls } = makeDeps({ status: 'denied', reason: null });
  const out = (await callTool(deps, 'remote_exec', {
    target: 'home',
    command: 'Get-Process',
    expected_result: '进程列表',
    cwd: 'C:\\work',
    elevated: true,
  })) as ToolOutcome;
  assert.equal(out.status, 'denied');

  const lines = calls[0].req?.lines as Array<{ label: string; text: string }>;
  assert.deepEqual(lines, [
    { label: '命令', text: 'Get-Process' },
    { label: '预期结果', text: '进程列表' },
    { label: '工作目录', text: 'C:\\work' },
    { label: '提权', text: '是（管理员）' },
  ]);
});

test('remote_read 的审批行只含目标路径', async () => {
  const { deps, calls } = makeDeps({ status: 'denied', reason: null });
  await callTool(deps, 'remote_read', { target: 'home', remote_path: 'C:\\a.txt' });
  const lines = calls[0].req?.lines as Array<{ label: string; text: string }>;
  assert.deepEqual(lines, [{ label: '目标路径', text: 'C:\\a.txt' }]);
});

test('remote_write 的审批行包含大小与预览，执行走 stdin', async () => {
  const { deps, calls } = makeDeps({ status: 'approved' });
  let stdin = '';
  deps.stdinRun = async (_cmd, _args, _timeout, input) => {
    stdin = input;
    return { code: 0, stdout: '', stderr: '' };
  };
  const out = (await callTool(deps, 'remote_write', {
    target: 'home',
    remote_path: 'C:\\a.txt',
    content: 'hello',
  })) as ToolOutcome;
  assert.equal(out.exitCode, 0);
  assert.equal(stdin, 'hello');
  const lines = calls[0].req?.lines as Array<{ label: string; text: string }>;
  assert.equal(lines.find((line) => line.label === '大小')?.text, '5 B');
  assert.equal(lines.find((line) => line.label === '内容预览')?.text, 'hello');
});

test('remote_upload 使用本地文件大小并在 scp 失败时抛错路径', async () => {
  const { deps, calls } = makeDeps({ status: 'approved' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-tools-'));
  const local = path.join(dir, 'a.txt');
  fs.writeFileSync(local, 'hello', 'utf8');
  try {
    let scpArgs: string[] = [];
    deps.scpRun = async (args) => {
      scpArgs = args;
      return { code: 1, stdout: '', stderr: 'denied' };
    };
    const out = (await callTool(deps, 'remote_upload', {
      target: 'home',
      local_path: local,
      remote_path: 'C:\\a.txt',
    })) as ToolOutcome;
    assert.equal(out.exitCode, 1);
    assert.equal(out.error, 'denied');
    assert.deepEqual(scpArgs, [
      '-q',
      '-o',
      'BatchMode=yes',
      '--',
      local,
      'home:C:\\a.txt',
    ]);
    const lines = calls[0].req?.lines as Array<{ label: string; text: string }>;
    assert.equal(lines.find((line) => line.label === '大小')?.text, '5 B');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('timeout_auto_allow 同样执行；timeout_auto_deny 不执行', async () => {
  for (const decision of [
    { status: 'timeout_auto_allow' as const },
    { status: 'timeout_auto_deny' as const },
  ]) {
    const { deps, calls } = makeDeps(decision);
    let ran = false;
    deps.run = async () => {
      ran = true;
      return { code: 0, stdout: 'ok', stderr: '' };
    };
    const out = (await callTool(deps, 'remote_exec', {
      target: 'home',
      command: 'hostname',
      expected_result: 'home',
    })) as ToolOutcome;
    assert.equal(out.status, decision.status);
    if (decision.status === 'timeout_auto_allow') {
      assert.equal(ran, true);
      assert.equal(out.exitCode, 0);
      assert.equal(calls.filter((call) => call.type === 'report').length, 2);
    } else {
      assert.equal(ran, false);
      assert.equal(calls.filter((call) => call.type === 'report').length, 0);
    }
  }
});

test('终态 reportExecution 抛错时仍返回执行结果', async () => {
  const { deps } = makeDeps({ status: 'approved' });
  let reports = 0;
  deps.client.reportExecution = async () => {
    reports += 1;
    if (reports === 2) {
      throw new Error('IPC 连接已关闭');
    }
  };
  deps.run = async () => ({ code: 0, stdout: 'ok', stderr: '' });
  const out = (await callTool(deps, 'remote_exec', {
    target: 'home',
    command: 'hostname',
    expected_result: 'home',
  })) as ToolOutcome;
  assert.equal(out.status, 'approved');
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout, 'ok');
});

test('批量整批超时 → 剩余步骤 failed/skipped', async () => {
  const { deps } = makeDeps({ status: 'approved' });
  let clock = 1000;
  deps.now = () => clock;
  deps.run = async () => {
    clock += 1500;
    return { code: 0, stdout: 'ok', stderr: '' };
  };
  const out = (await callTool(deps, 'remote_exec_batch', {
    target: 'home',
    timeout_ms: 100,
    steps: [
      { command: 'cmd-a', expected_result: 'a' },
      { command: 'cmd-b', expected_result: 'b' },
      { command: 'cmd-c', expected_result: 'c' },
    ],
  })) as ToolOutcome;
  assert.deepEqual(out.steps, [
    { index: 0, status: 'succeeded', exitCode: 0 },
    { index: 1, status: 'failed', exitCode: -1 },
    { index: 2, status: 'skipped', exitCode: null },
  ]);
  assert.equal(out.error, '整批执行超时');
  assert.equal(out.exitCode, -1);
});

test('remote_download 展示源/目标/覆盖并保持 scp 方向', async () => {
  const { deps, calls } = makeDeps({ status: 'approved' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-tools-'));
  const local = path.join(dir, 'a.txt');
  fs.writeFileSync(local, 'old', 'utf8');
  try {
    let scpArgs: string[] = [];
    deps.scpRun = async (args) => {
      scpArgs = args;
      return { code: 0, stdout: '', stderr: '' };
    };
    const out = (await callTool(deps, 'remote_download', {
      target: 'home',
      remote_path: 'C:\\a.txt',
      local_path: local,
    })) as ToolOutcome;
    assert.equal(out.exitCode, 0);
    assert.deepEqual(scpArgs, [
      '-q',
      '-o',
      'BatchMode=yes',
      '--',
      'home:C:\\a.txt',
      local,
    ]);
    const lines = calls[0].req?.lines as Array<{ label: string; text: string }>;
    assert.deepEqual(lines, [
      { label: '源路径', text: 'C:\\a.txt' },
      { label: '目标路径', text: local },
      { label: '覆盖', text: '是' },
      { label: '大小', text: '未知' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload 本地文件不存在时大小显示未知', async () => {
  const { deps, calls } = makeDeps({ status: 'denied', reason: null });
  await callTool(deps, 'remote_upload', {
    target: 'home',
    local_path: 'E:\\missing\\a.txt',
    remote_path: 'C:\\a.txt',
  });
  const lines = calls[0].req?.lines as Array<{ label: string; text: string }>;
  assert.equal(lines.find((line) => line.label === '大小')?.text, '未知');
});

test('参数边界：cwd 换行、空 steps、非法 timeout、超长 timeout 均被拒绝', async () => {
  const { deps } = makeDeps({ status: 'approved' });
  await assert.rejects(
    callTool(deps, 'remote_exec', {
      target: 'home',
      command: 'hostname',
      expected_result: 'home',
      cwd: 'a\nb',
    }),
    /工作目录不得包含换行或 NUL/,
  );
  await assert.rejects(
    callTool(deps, 'remote_exec_batch', { target: 'home', steps: [] }),
    /steps 不得为空/,
  );
  await assert.rejects(
    callTool(deps, 'remote_exec', {
      target: 'home',
      command: 'hostname',
      expected_result: 'home',
      timeout_ms: 0,
    }),
    /必须是正数/,
  );
  await assert.rejects(
    callTool(deps, 'remote_exec', {
      target: 'home',
      command: 'hostname',
      expected_result: 'home',
      timeout_ms: 86_400_001,
    }),
    /不得超过/,
  );
});

test('审批前的文件路径校验拒绝换行', async () => {
  const { deps, calls } = makeDeps({ status: 'approved' });
  await assert.rejects(
    callTool(deps, 'remote_read', { target: 'home', remote_path: 'C:\\a\nb.txt' }),
    /远端路径不得包含换行或 NUL/,
  );
  assert.equal(calls.length, 0);
});

test('fitForIpc 按 JSON 转义后的字节预算收敛', () => {
  const raw = '\u0001'.repeat(300_000);
  const fit = fitForIpc(raw, 100 * 1024);
  assert.equal(fit.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(fit.text), 'utf8') <= 100 * 1024);

  const small = 'hello';
  assert.deepEqual(fitForIpc(small, 1024), { text: 'hello', truncated: false });
});

test('target 含换行时在提交审批前被拒绝', async () => {
  const { deps, calls } = makeDeps({ status: 'approved' });
  await assert.rejects(
    callTool(deps, 'remote_exec', {
      target: 'a\nb',
      command: 'hostname',
      expected_result: 'home',
    }),
    /目标不得包含换行或 NUL/,
  );
  assert.equal(calls.length, 0);
});

test('agent_run 的 timeout_ms 低于 10000 时在提交审批前被拒绝', async () => {
  const { deps, calls } = makeDeps({ status: 'approved' });
  await assert.rejects(
    callTool(deps, 'agent_run', {
      prompt: '只回复 OK',
      expected_result: '回复 OK',
      timeout_ms: 5000,
    }),
    /timeout_ms 不能小于 10000（当前 5000，单位是毫秒）/,
  );
  assert.equal(calls.length, 0);
});

test('agent_run 的 timeout_ms 超过上限时被拒绝', async () => {
  const { deps, calls } = makeDeps({ status: 'approved' });
  await assert.rejects(
    callTool(deps, 'agent_run', {
      prompt: '只回复 OK',
      expected_result: '回复 OK',
      timeout_ms: 24 * 60 * 60 * 1000 + 1,
    }),
    /不得超过 86400000/,
  );
  assert.equal(calls.length, 0);
});

test('agent_run 审批条目标明本机/远端位置、模型与子代理角色', async () => {
  const { deps, calls } = makeDeps({ status: 'denied', reason: 'stop' });
  await callTool(deps, 'agent_run', {
    prompt: '只回复 OK',
    expected_result: '回复 OK',
  });
  const req = calls.find((call) => call.type === 'submit')?.req;
  const context = req?.context as Record<string, unknown> | undefined;
  assert.equal(context?.location, '本机');
  assert.equal(context?.subagentModel, 'oc/deepseek-flash');
  assert.match(String(req?.title), /^本机 opencode · oc\/deepseek-flash/);
  const lines = req?.lines as { label: string; text: string }[];
  assert.equal(lines.find((line) => line.label === '执行位置')?.text, '本机');
  assert.equal(lines.find((line) => line.label === '模型')?.text, 'oc/deepseek-flash');
  assert.equal(lines.find((line) => line.label === '子代理角色')?.text, 'build');
  assert.ok(lines.find((line) => line.label === '工作目录'));
});

test('agent_run 远端目标时审批条目标明远端服务器与模型', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-agent-remote-'));
  const sshDir = path.join(dir, '.ssh');
  fs.mkdirSync(sshDir);
  fs.writeFileSync(path.join(sshDir, 'config'), 'Host agent\n  HostName 10.0.0.9\n  # amc-shell: posix\n');
  const homedir = mock.method(os, 'homedir', () => dir);
  try {
    const { deps, calls } = makeDeps({ status: 'denied', reason: 'stop' });
    await callTool(deps, 'agent_run', {
      prompt: '只回复 OK',
      expected_result: '回复 OK',
      target: 'agent',
      model: 'oc/remote-model',
    });
    const req = calls.find((call) => call.type === 'submit')?.req;
    assert.match(String(req?.title), /^远端 agent opencode · oc\/remote-model/);
    const lines = req?.lines as { label: string; text: string }[];
    assert.equal(lines.find((line) => line.label === '执行位置')?.text, '远端服务器 agent');
    assert.equal(lines.find((line) => line.label === '模型')?.text, 'oc/remote-model');
  } finally {
    homedir.mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bridge_start 审批条目的发起方使用当前 agent 标识', async () => {
  const { deps, calls } = makeDeps({ status: 'denied', reason: 'stop' });
  await callTool(deps, 'bridge_start', {
    root: 'C:\\work',
    target: 'agent',
    expected_result: '供远端读写',
  });
  const req = calls.find((call) => call.type === 'submit')?.req;
  assert.equal(req?.agent, 'tester');
  assert.equal(req?.kind, 'bridge');
});
