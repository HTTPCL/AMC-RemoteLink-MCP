import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ApprovalItem, ApprovalItemSummary } from '../src/model/approval.js';
import { deriveAgentTask, summaryContext } from '../src/model/origin.js';
import {
  agentMeta,
  originMeta,
  aiReviewSummary,
  formatTime,
  renderDetail,
  renderQueue,
  resultClass,
  resultLabel,
  shortId,
} from '../web/view.js';

const ID = '01234567-89ab-cdef-0123-456789abcdef';

function sampleItem(overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    id: ID,
    kind: 'exec',
    agent: 'claude-code',
    target: 'home',
    title: 'home：hostname',
    lines: [
      { label: '命令', text: 'hostname' },
      { label: '预期结果', text: 'example-host' },
    ],
    elevated: false,
    createdAt: 1_760_000_000_000,
    timeoutSeconds: 60,
    timeoutAction: 'auto-deny',
    approvalStatus: 'pending',
    decisionEvents: [],
    executionStatus: 'not_started',
    execution: {
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      output: null,
      outputTruncated: false,
      error: null,
    },
    ...overrides,
  };
}

function summary(item: ApprovalItem): ApprovalItemSummary {
  const { execution, lines: _lines, ...rest } = item;
  const { output: _output, ...executionRest } = execution;
  const agentTask = deriveAgentTask(item);
  return {
    ...rest,
    context: summaryContext(item),
    agentTask: agentTask ?? undefined,
    execution: executionRest,
  };
}

test('resultLabel 覆盖 9 个状态且中文正确', () => {
  assert.equal(resultLabel('pending'), '待审批');
  assert.equal(resultLabel('approved'), '用户同意');
  assert.equal(resultLabel('denied'), '用户拒绝');
  assert.equal(resultLabel('ai_approved'), 'AI 审核通过');
  assert.equal(resultLabel('timeout_auto_allow'), '超时自动同意');
  assert.equal(resultLabel('timeout_auto_deny'), '超时自动拒绝');
  assert.equal(resultLabel('not_processed'), '未在等待窗口内处理');
  assert.equal(resultLabel('late_approved'), '迟到决定');
  assert.equal(resultLabel('late_denied'), '迟到决定');
});

test('resultClass 映射配色类名', () => {
  assert.equal(resultClass('pending'), 'pending');
  assert.equal(resultClass('approved'), 'ok');
  assert.equal(resultClass('denied'), 'no');
  assert.equal(resultClass('ai_approved'), 'auto');
  assert.equal(resultClass('timeout_auto_allow'), 'auto');
  assert.equal(resultClass('timeout_auto_deny'), 'auto');
  assert.equal(resultClass('not_processed'), 'muted');
  assert.equal(resultClass('late_approved'), 'muted');
});

test('aiReviewSummary 覆盖审核中/已放行/需人工确认/失败/未完成', () => {
  assert.equal(aiReviewSummary(null), '');
  assert.equal(aiReviewSummary(undefined), '');
  assert.match(
    aiReviewSummary({
      status: 'reviewing',
      risk: null,
      reason: null,
      model: null,
      at: null,
      error: null,
    }),
    /审核中/,
  );
  assert.equal(
    aiReviewSummary({
      status: 'allowed',
      risk: 'low',
      reason: '只读命令',
      model: 'gpt-test',
      at: 1,
      error: null,
    }),
    'AI 已放行（风险 LOW）：只读命令',
  );
  assert.equal(
    aiReviewSummary({
      status: 'flagged',
      risk: 'high',
      reason: '删除目录',
      model: 'gpt-test',
      at: 1,
      error: null,
    }),
    'AI 认为需人工确认（风险 HIGH）：删除目录',
  );
  assert.equal(
    aiReviewSummary({
      status: 'error',
      risk: null,
      reason: null,
      model: null,
      at: 1,
      error: 'HTTP 401',
    }),
    'AI 审核失败，需人工确认：HTTP 401',
  );
  assert.match(
    aiReviewSummary({
      status: 'skipped',
      risk: null,
      reason: '用户已手动处理',
      model: null,
      at: 1,
      error: null,
    }),
    /AI 审核未完成：用户已手动处理/,
  );
});

test('aiReviewSummary 单独显示 AI 审核耗时', () => {
  assert.equal(
    aiReviewSummary({
      status: 'allowed',
      risk: 'low',
      reason: '只读命令',
      model: 'gpt-test',
      at: 1,
      durationMs: 20,
      error: null,
    }),
    'AI 已放行（风险 LOW，耗时 20 毫秒）：只读命令',
  );
  assert.equal(
    aiReviewSummary({
      status: 'flagged',
      risk: 'high',
      reason: '删除目录',
      model: 'gpt-test',
      at: 1,
      durationMs: 1500,
      error: null,
    }),
    'AI 认为需人工确认（风险 HIGH，耗时 1.5 秒）：删除目录',
  );
  assert.equal(
    aiReviewSummary({
      status: 'error',
      risk: null,
      reason: null,
      model: null,
      at: 1,
      durationMs: 2500,
      error: 'HTTP 500',
    }),
    'AI 审核失败（耗时 2.5 秒），需人工确认：HTTP 500',
  );
  assert.equal(
    aiReviewSummary({
      status: 'skipped',
      risk: null,
      reason: '用户已手动处理',
      model: null,
      at: 1,
      durationMs: 300,
      error: null,
    }),
    'AI 审核未完成（耗时 300 毫秒）：用户已手动处理',
  );
});

test('renderDetail 在存在 aiReview 时展示 AI 审核行（并转义），缺省时不渲染', () => {
  const withAi = renderDetail(
    sampleItem({
      aiReview: {
        status: 'flagged',
        risk: 'high',
        reason: '<script>x</script>',
        model: 'gpt-test',
        at: 1,
        error: null,
      },
    }),
  );
  assert.match(withAi, /AI 审核<\/span>/);
  assert.match(withAi, /AI 认为需人工确认/);
  assert.ok(!withAi.includes('<script>x</script>'));
  assert.match(withAi, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.equal((withAi.match(/class="line"/g) ?? []).length, 3);

  const legacy = renderDetail(sampleItem());
  assert.equal(legacy.includes('AI 审核'), false);
  assert.equal((legacy.match(/class="line"/g) ?? []).length, 2);
});

test('renderDetail 输出命令与预期结果两行', () => {
  const html = renderDetail(sampleItem());
  assert.match(html, /hostname/);
  assert.match(html, /example-host/);
  assert.equal((html.match(/class="line"/g) ?? []).length, 2);
});

test('renderQueue 用 resultClass 决定配色类名', () => {
  const approved = summary(
    sampleItem({ approvalStatus: 'approved', executionStatus: 'not_started' }),
  );
  const denied = summary(
    sampleItem({ approvalStatus: 'denied', executionStatus: 'skipped' }),
  );
  const html = renderQueue({ pending: [], history: [approved, denied] });
  assert.match(html, /class="item ok"/);
  assert.match(html, /class="badge ok">用户同意/);
  assert.match(html, /class="item no"/);
  assert.match(html, /class="badge no">用户拒绝/);
});

test('renderQueue 显示 8 位短 id，title 为完整 UUID', () => {
  const html = renderQueue({ pending: [summary(sampleItem())], history: [] });
  assert.match(html, /class="item pending"[^>]*title="01234567-89ab-cdef-0123-456789abcdef"/);
  assert.match(html, /class="item-id">01234567</);
  assert.equal(shortId(ID), '01234567');
});

test('renderDetail 渲染多步 batch（4 个"步骤 N"标签）', () => {
  const html = renderDetail(
    sampleItem({
      kind: 'exec_batch',
      lines: [
        { label: '步骤 1 · 命令', text: 'hostname' },
        { label: '步骤 1 · 预期结果', text: 'example-host' },
        { label: '步骤 2 · 命令', text: 'whoami' },
        { label: '步骤 2 · 预期结果', text: 'system' },
      ],
    }),
  );
  assert.equal((html.match(/步骤 \d/g) ?? []).length, 4);
});

test('renderDetail 对 12 步：24 个"步骤 N"全在 DOM 中且默认展开', () => {
  const lines = Array.from({ length: 12 }, (_, i) => [
    { label: `步骤 ${i + 1} · 命令`, text: `c${i}` },
    { label: `步骤 ${i + 1} · 预期结果`, text: `e${i}` },
  ]).flat();
  const html = renderDetail(sampleItem({ kind: 'exec_batch', lines }));
  assert.equal((html.match(/步骤 \d+/g) ?? []).length, 24);
  assert.match(html, /<details[^>]*open/);
});

test('renderDetail 对缺失 output 显示占位且不抛错', () => {
  const html = renderDetail(sampleItem());
  assert.match(html, /（执行中\/无输出）/);
});

test('renderDetail 转义命令中的 HTML', () => {
  const html = renderDetail(
    sampleItem({
      lines: [{ label: '命令', text: '<script>alert(1)</script>' }],
    }),
  );
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('转义覆盖标题、agent、目标、输出、错误与属性上下文', () => {
  const payload = '"><img src=x onerror=alert(1)>';
  const item = sampleItem({
    title: payload,
    agent: payload,
    target: payload,
    executionStatus: 'failed',
    execution: {
      startedAt: 1,
      finishedAt: 2,
      exitCode: 1,
      output: '<b>out</b>',
      outputTruncated: false,
      error: '<i>err</i>',
    },
  });
  const detail = renderDetail(item);
  assert.ok(!detail.includes(payload));
  assert.ok(!detail.includes('<b>out</b>'));
  assert.ok(!detail.includes('<i>err</i>'));
  assert.match(detail, /&lt;b&gt;out&lt;\/b&gt;/);
  assert.match(detail, /&lt;i&gt;err&lt;\/i&gt;/);
  assert.match(detail, /&lt;img src=x onerror=alert\(1\)&gt;/);

  const queue = renderQueue({ pending: [summary(item)], history: [] });
  assert.ok(!queue.includes(payload));
  assert.match(queue, /role="button" tabindex="0"/);
});

test('renderDetail 仅 pending 显示操作按钮，extend 达上限置灰', () => {
  const pending = renderDetail(sampleItem(), { extendMax: 2, extendUsed: 2 });
  assert.match(pending, /data-action="allow"/);
  assert.match(pending, /data-action="deny"/);
  assert.match(pending, /data-action="extend" disabled/);

  const approved = renderDetail(
    sampleItem({ approvalStatus: 'approved', executionStatus: 'succeeded' }),
  );
  assert.ok(!approved.includes('data-action="allow"'));
});

test('formatTime 处理空值与非法值', () => {
  assert.equal(formatTime(null), '—');
  assert.equal(formatTime(Number.NaN), '—');
  assert.match(formatTime(1_760_000_000_000), /2025|2026/);
});

test('renderDetail 在 highlight 下高亮标题、明细、输出与错误且转义', () => {
  const html = renderDetail(
    sampleItem({
      title: 'home：Get-Content <app>.log',
      lines: [{ label: '命令', text: 'grep ERROR app.log' }],
      executionStatus: 'failed',
      execution: {
        startedAt: 1,
        finishedAt: 2,
        exitCode: 1,
        output: 'ERROR: <disk> full',
        outputTruncated: false,
        error: 'ERROR fatal',
      },
    }),
    { highlight: ['error', 'app'] },
  );
  assert.ok(!html.includes('<app>'));
  assert.ok(!html.includes('<disk>'));
  assert.match(html, /<mark class="hit">ERROR<\/mark>/);
  assert.match(html, /&lt;<mark class="hit">app<\/mark>&gt;\.log/);
  assert.match(html, /&lt;disk&gt;/);
});

test('agentMeta 与列表/详情显示执行位置、模型与子代理角色', () => {
  const item = summary(
    sampleItem({
      kind: 'agent',
      title: '远端 agent opencode · oc/deepseek-flash：只回复 OK',
      lines: [
        { label: '执行位置', text: '远端服务器 agent' },
        { label: '模型', text: 'oc/deepseek-flash' },
        { label: '子代理角色', text: 'build' },
      ],
    }),
  );
  assert.deepEqual(agentMeta(item), {
    location: '远端服务器 agent',
    model: 'oc/deepseek-flash',
    role: 'build',
  });
  const queue = renderQueue({ pending: [item], history: [] });
  assert.match(queue, /class="item-agent-tag">远端服务器 agent · oc\/deepseek-flash/);
  const detail = renderDetail(item);
  assert.match(detail, /class="agent-meta">/);
  assert.match(detail, /模型：oc\/deepseek-flash/);
  assert.match(detail, /子代理：build/);
  assert.equal(agentMeta(summary(sampleItem())), null);
});

test('agentMeta 兼容旧历史条目字段（远端目标 / Agent）', () => {
  const item = summary(
    sampleItem({
      kind: 'agent',
      lines: [
        { label: '远端目标', text: 'server-a' },
        { label: '模型', text: 'oc/old-model' },
        { label: 'Agent', text: 'plan' },
      ],
    }),
  );
  assert.deepEqual(agentMeta(item), {
    location: 'server-a',
    model: 'oc/old-model',
    role: 'plan',
  });
});

test('originMeta 显示服务器与本机来源、主机与模型，并在列表/详情渲染', () => {
  const serverItem = summary(
    sampleItem({
      agent: 'codex',
      lines: [{ label: '来源', text: 'agent 服务器上的 Codex（经文件桥 MCP）' }],
      context: {
        location: '服务器 agent',
        host: 'agent',
        agent: 'codex',
        model: 'gpt-6.2-sol',
      },
    }),
  );
  assert.deepEqual(originMeta(serverItem), {
    location: '服务器 agent',
    host: 'agent',
    agent: 'codex',
    model: 'gpt-6.2-sol',
    subagentModel: '',
  });
  const queue = renderQueue({ pending: [], history: [serverItem] });
  assert.match(queue, /服务器 agent · agent · 模型 gpt-6\.2-sol/);
  const detail = renderDetail(serverItem);
  assert.match(detail, /位置：服务器 agent/);
  assert.match(detail, /主机：agent/);
  assert.match(detail, /模型：gpt-6\.2-sol/);

  const localItem = summary(sampleItem({ context: { location: '本机', host: 'DESKTOP-1', agent: 'claude-code' } }));
  assert.equal(originMeta(localItem)?.location, '本机');
  assert.equal(renderQueue({ pending: [localItem], history: [] }).includes('服务器 agent'), false);

  const legacyServer = summary(
    sampleItem({
      lines: [{ label: '来源', text: 'agent 服务器上的 Codex（经文件桥 MCP）（主机 agent · 模型 gpt-6.2-sol）' }],
    }),
  );
  const legacy = originMeta(legacyServer);
  assert.equal(legacy?.host, 'agent');
  assert.equal(legacy?.model, 'gpt-6.2-sol');
});

test('摘要丢失 lines 时仍从结构化 context 显示来源与模型', () => {
  const item = summary(
    sampleItem({
      kind: 'bridge',
      agent: 'codex',
      context: {
        location: '服务器 agent',
        host: 'agent',
        agent: 'codex',
        model: 'gpt-6.3-astra',
      },
    }),
  );
  assert.equal('lines' in item, false);
  assert.deepEqual(originMeta(item), {
    location: '服务器 agent',
    host: 'agent',
    agent: 'codex',
    model: 'gpt-6.3-astra',
    subagentModel: '',
  });
  const html = renderDetail(item);
  assert.match(html, /位置：服务器 agent/);
  assert.match(html, /主机：agent/);
  assert.match(html, /Agent：codex/);
  assert.match(html, /模型：gpt-6\.3-astra/);
});

test('旧桥占位 context 会被修正为真实来源信息', () => {
  const detail = sampleItem({
    kind: 'bridge',
    agent: 'codex',
    context: {
      location: '服务器 agent（经文件桥）',
      host: 'agent-files',
      agent: 'remote',
      model: '',
    },
    lines: [
      {
        label: '来源',
        text: 'agent 服务器上的 Codex（经文件桥 MCP）（主机 agent-files；来源信息未经认证，请以实际操作内容为准）',
      },
    ],
  });
  const meta = originMeta(detail);
  assert.equal(meta?.location, '服务器 agent');
  assert.equal(meta?.host, 'agent');
  assert.equal(meta?.agent, 'codex');
  // 摘要路径由服务端补齐 context
  const item = summary(detail);
  assert.equal(item.context?.host, 'agent');
  assert.equal(item.context?.agent, 'codex');
  const html = renderDetail(detail);
  assert.match(html, /位置：服务器 agent/);
  assert.match(html, /主机：agent/);
  assert.match(html, /Agent：codex/);
});

test('agent 摘要丢失 lines 时仍保留执行位置/模型/角色', () => {
  const remote = summary(
    sampleItem({
      kind: 'agent',
      target: 'agent',
      context: {
        location: '远端服务器 agent',
        subagentModel: 'oc/deepseek-flash',
        role: 'build',
      },
      lines: [
        { label: '执行位置', text: '远端服务器 agent' },
        { label: '模型', text: 'oc/deepseek-flash' },
        { label: '子代理角色', text: 'build' },
      ],
    }),
  );
  assert.equal('lines' in remote, false);
  assert.deepEqual(agentMeta(remote), {
    location: '远端服务器 agent',
    model: 'oc/deepseek-flash',
    role: 'build',
  });
  const html = renderQueue({ pending: [], history: [remote] });
  assert.match(html, /远端服务器 agent · oc\/deepseek-flash/);
});
