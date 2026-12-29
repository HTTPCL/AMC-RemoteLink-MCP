import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IpcClient } from '../src/daemon/ipc.js';
import type { SettingsStore } from '../src/settings/store.js';
import { createResilientClient, type Backend } from '../src/mcp/client.js';

interface FakeState {
  open: boolean;
  submitted: string[];
}

function makeBackend(state: FakeState): Backend {
  const client: IpcClient = {
    submit: async (req) => {
      if (!state.open) {
        throw new Error('IPC 连接已关闭');
      }
      state.submitted.push(req.title);
      return { status: 'approved' };
    },
    reportExecution: async () => {},
    extend: async () => ({ ok: true, waitedMs: 0 }),
    newTicket: async () => 'ticket',
    browserCall: async () => ({ gated: false, status: 'approved' }),
    bridgeCall: async () => ({ gated: false, status: 'approved' }),
    isOpen: () => state.open,
    close: () => {
      state.open = false;
    },
  };
  return { client, port: 45917, ipcPort: 45918 };
}

test('首次调用按需连接，连接正常时不重复连接', async () => {
  let connects = 0;
  const state: FakeState = { open: true, submitted: [] };
  const client = createResilientClient({
    dir: 'unused',
    settings: {} as SettingsStore,
    connectBackend: async () => {
      connects += 1;
      return makeBackend(state);
    },
  });
  assert.equal(client.isOpen(), false);
  await client.submit({ title: 'a' } as never);
  await client.submit({ title: 'b' } as never);
  assert.equal(connects, 1);
  assert.deepEqual(state.submitted, ['a', 'b']);
  assert.equal(client.isOpen(), true);
});

test('连接断开后下一次调用自动重连', async () => {
  let connects = 0;
  const states: FakeState[] = [];
  const client = createResilientClient({
    dir: 'unused',
    settings: {} as SettingsStore,
    connectBackend: async () => {
      connects += 1;
      const state: FakeState = { open: true, submitted: [] };
      states.push(state);
      return makeBackend(state);
    },
  });
  await client.submit({ title: 'a' } as never);
  states[0].open = false;
  await client.submit({ title: 'b' } as never);
  assert.equal(connects, 2);
  assert.deepEqual(states[1].submitted, ['b']);
});

test('并发重连只建立一条连接', async () => {
  let connects = 0;
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const states: FakeState[] = [];
  const client = createResilientClient({
    dir: 'unused',
    settings: {} as SettingsStore,
    connectBackend: async () => {
      connects += 1;
      const state: FakeState = { open: true, submitted: [] };
      states.push(state);
      if (connects > 1) {
        await gate;
      }
      return makeBackend(state);
    },
  });
  await client.ensure();
  states[0].open = false;
  const first = client.submit({ title: 'x' } as never);
  const second = client.submit({ title: 'y' } as never);
  await new Promise((resolve) => setTimeout(resolve, 20));
  release!();
  await Promise.all([first, second]);
  assert.equal(connects, 2);
  assert.deepEqual(states[1].submitted.sort(), ['x', 'y']);
});

test('close 后下一次调用重新连接', async () => {
  let connects = 0;
  const client = createResilientClient({
    dir: 'unused',
    settings: {} as SettingsStore,
    connectBackend: async () => {
      connects += 1;
      return makeBackend({ open: true, submitted: [] });
    },
  });
  await client.ensure();
  client.close();
  assert.equal(client.isOpen(), false);
  await client.ensure();
  assert.equal(connects, 2);
});

test('连接失败会抛出，且下一次调用可重试', async () => {
  let connects = 0;
  const client = createResilientClient({
    dir: 'unused',
    settings: {} as SettingsStore,
    connectBackend: async () => {
      connects += 1;
      if (connects === 1) {
        throw new Error('daemon 未启动');
      }
      return makeBackend({ open: true, submitted: [] });
    },
  });
  await assert.rejects(client.ensure(), /daemon 未启动/);
  await client.ensure();
  assert.equal(connects, 2);
});
