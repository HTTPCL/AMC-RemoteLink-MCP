import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  PROFILE_NAMES,
  parseProfileSelection,
  profileOfTool,
  selectTools,
} from '../src/mcp/profiles.js';
import { ALL_TOOLS, buildMcpServer, type McpServerOptions } from '../src/mcp/server.js';
import type { ToolDeps } from '../src/mcp/tools.js';

test('每个工具都恰好落在一个 profile 里', () => {
  const counts: Record<string, number> = { remote: 0, browser: 0, agent: 0, bridge: 0 };
  for (const tool of ALL_TOOLS) {
    counts[profileOfTool(tool.name)] += 1;
  }
  assert.ok(counts.remote >= 8, `remote=${counts.remote}`);
  assert.ok(counts.browser >= 12, `browser=${counts.browser}`);
  assert.ok(counts.agent >= 3, `agent=${counts.agent}`);
  assert.ok(counts.bridge >= 3, `bridge=${counts.bridge}`);
  const union = PROFILE_NAMES.flatMap((name) => selectTools(ALL_TOOLS, [name]));
  assert.equal(union.length, ALL_TOOLS.length);
  assert.deepEqual(
    union.map((tool) => tool.name).sort(),
    ALL_TOOLS.map((tool) => tool.name).sort(),
  );
});

test('profileOfTool 按前缀归类', () => {
  assert.equal(profileOfTool('ping'), 'remote');
  assert.equal(profileOfTool('remote_read'), 'remote');
  assert.equal(profileOfTool('browser_click'), 'browser');
  assert.equal(profileOfTool('agent_run'), 'agent');
  assert.equal(profileOfTool('bridge_status'), 'bridge');
  assert.throws(() => profileOfTool('unknown_tool'), /没有对应的 profile/);
});

test('parseProfileSelection：默认全开、支持逗号与重复、all 覆盖一切', () => {
  assert.equal(parseProfileSelection([]), null);
  assert.deepEqual(parseProfileSelection(['--profile', 'browser']), ['browser']);
  assert.deepEqual(parseProfileSelection(['--profile', 'remote,browser']), ['remote', 'browser']);
  assert.deepEqual(parseProfileSelection(['--profile', 'agent', '--profile', 'bridge']), [
    'agent',
    'bridge',
  ]);
  assert.deepEqual(parseProfileSelection(['--profile', 'browser,browser']), ['browser']);
  assert.equal(parseProfileSelection(['--profile', 'all']), null);
  assert.equal(parseProfileSelection(['--profile', 'browser,all']), null);
});

test('parseProfileSelection：缺值、空值、未知值都直接拒绝', () => {
  assert.throws(() => parseProfileSelection(['--profile']), /需要一个取值/);
  assert.throws(() => parseProfileSelection(['--profile', '--daemon']), /需要一个取值/);
  assert.throws(() => parseProfileSelection(['--profile', ',']), /不能为空/);
  assert.throws(() => parseProfileSelection(['--profile', 'browsers']), /未知的 profile/);
});

function fakeDeps(): ToolDeps {
  return {
    client: {
      submit: async () => ({ status: 'approved' }),
      reportExecution: async () => {},
      extend: async () => ({ ok: true, waitedMs: 0 }),
      newTicket: async () => 'ticket',
      browserCall: async () => ({ gated: false, status: 'approved', exitCode: 0, stdout: 'ok' }),
      bridgeCall: async () => ({ gated: false, status: 'approved', exitCode: 0, stdout: 'ok' }),
      isOpen: () => true,
      close: () => {},
    },
    settings: { get: () => ({}) } as unknown as ToolDeps['settings'],
    agent: 'tester',
  };
}

async function connect(profiles: McpServerOptions) {
  const server = buildMcpServer(fakeDeps(), profiles);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'profile-probe', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const close = async () => {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  };
  return { server, client, close };
}

test('--profile browser 只暴露 browser_*，越界调用被拒绝', async () => {
  const { client, close } = await connect({ profiles: ['browser'] });
  try {
    const listed = await client.listTools();
    assert.ok(listed.tools.length >= 12);
    assert.ok(listed.tools.every((tool) => tool.name.startsWith('browser_')));

    const denied = await client.callTool({ name: 'remote_exec', arguments: {} });
    assert.equal(denied.isError, true);
    const parts = (denied.content ?? []) as Array<{ type?: string; text?: string }>;
    const text = parts.map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('');
    assert.match(text, /不提供 remote_exec/);

    const ok = await client.callTool({ name: 'browser_status', arguments: {} });
    assert.notEqual(ok.isError, true);
  } finally {
    await close();
  }
});

test('不传 profile 时仍是全量工具（向后兼容）', async () => {
  const { client, close } = await connect({});
  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, ALL_TOOLS.length);
  } finally {
    await close();
  }
});
