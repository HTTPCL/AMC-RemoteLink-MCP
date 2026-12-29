import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLocalAgentCommand,
  buildRemoteAgentCommand,
  formatAgentError,
  runAgent,
  runRemoteAgent,
} from '../src/agent/opencode.js';

test('解析 opencode 真实 error 事件（含 ref）', () => {
  const text = formatAgentError({
    type: 'error',
    error: {
      name: 'UnknownError',
      data: { message: 'Model not found: oc/4.1F', ref: 'err_80763677' },
    },
  });
  assert.equal(text, 'UnknownError: Model not found: oc/4.1F（ref err_80763677）');
});

test('error 事件缺少 data 时回退到 message / 通用文案', () => {
  assert.equal(
    formatAgentError({ type: 'error', error: { name: 'APIError', message: 'rate limited' } }),
    'APIError: rate limited',
  );
  assert.equal(
    formatAgentError({ type: 'error', error: { name: 'UnknownError' } }),
    'UnknownError: （opencode 未提供错误详情）',
  );
  assert.equal(formatAgentError({ type: 'error' }), 'Error: （opencode 未提供错误详情）');
});

test('非 error 事件返回 null', () => {
  assert.equal(formatAgentError({ type: 'text', part: { text: 'hi' } }), null);
  assert.equal(formatAgentError({ type: 'step_finish', part: {} }), null);
});

test('prompt 超过 24 KiB 直接拒绝且不启动进程', async () => {
  const result = await runAgent({
    binary: 'amc-opencode-binary-that-does-not-exist',
    model: 'm',
    agent: 'build',
    cwd: '',
    prompt: 'x'.repeat(25 * 1024),
    timeoutMs: 1000,
    auto: true,
    outputLimit: 1000,
  });
  assert.equal(result.exitCode, -1);
  assert.equal(result.timedOut, false);
  assert.match(result.errors[0] ?? '', /prompt 过长（25600 字节）/);
});

test('远端 agent 的 prompt 超限同样在启动 ssh 前拒绝', async () => {
  const result = await runRemoteAgent({
    target: 'agent',
    model: 'oc/deepseek-flash',
    agent: 'build',
    cwd: '',
    prompt: 'x'.repeat(25 * 1024),
    timeoutMs: 1000,
    auto: true,
    outputLimit: 1000,
  });
  assert.equal(result.exitCode, -1);
  assert.match(result.errors[0] ?? '', /prompt 过长/);
});

test('buildLocalAgentCommand 保持本机 opencode 参数（含 --dir）', () => {
  const spec = buildLocalAgentCommand({
    binary: 'opencode.exe',
    model: 'oc/deepseek-flash',
    agent: 'build',
    cwd: 'E:\\work',
    prompt: 'hi',
    timeoutMs: 1000,
    sessionId: 'ses_1',
    auto: true,
    outputLimit: 1000,
  });
  assert.equal(spec.command, 'opencode.exe');
  assert.equal(spec.cwd, 'E:\\work');
  assert.deepEqual(spec.args, [
    'run',
    '--format',
    'json',
    '-m',
    'oc/deepseek-flash',
    '--agent',
    'build',
    '--dir',
    'E:\\work',
    '-s',
    'ses_1',
    '--auto',
    'hi',
  ]);
});

test('buildRemoteAgentCommand：ssh 到目标、cd 后再跑 opencode，prompt 单引号转义', () => {
  const spec = buildRemoteAgentCommand({
    target: 'agent',
    model: 'gptzzz/gpt-6.2-sol',
    agent: 'build',
    cwd: '/root/work',
    prompt: "只回复OK，不要解释 '引号'",
    timeoutMs: 1000,
    sessionId: 'ses_1',
    auto: true,
    outputLimit: 1000,
  });
  assert.equal(spec.command, 'ssh');
  assert.equal(spec.args[0], '-o');
  assert.equal(spec.args[1], 'BatchMode=yes');
  assert.equal(spec.args[2], '--');
  assert.equal(spec.args[3], 'agent');
  assert.equal(
    spec.args[4],
    "cd -- '/root/work' && exec 'opencode' run --format json -m 'gptzzz/gpt-6.2-sol' --agent 'build' -s 'ses_1' --auto '只回复OK，不要解释 '\\''引号'\\'''",
  );
});

test('buildRemoteAgentCommand：省略 model 时不带 -m，交给远端默认', () => {
  const spec = buildRemoteAgentCommand({
    target: 'agent',
    model: '',
    agent: '',
    cwd: '',
    prompt: 'p',
    timeoutMs: 1000,
    auto: true,
    outputLimit: 1000,
  });
  assert.equal(spec.args[4], "exec 'opencode' run --format json --auto 'p'");
});

test('buildRemoteAgentCommand：路径含换行或 NUL 直接拒绝', () => {
  assert.throws(
    () =>
      buildRemoteAgentCommand({
        target: 'agent',
        model: '',
        agent: '',
        cwd: '/root/a\nb',
        prompt: 'p',
        timeoutMs: 1000,
        auto: true,
        outputLimit: 1000,
      }),
    /换行/,
  );
});
