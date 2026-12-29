import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTicketManager } from '../src/daemon/auth.js';

test('P1: TTL 内 consume 为 true，命中即废', () => {
  let now = 1_000;
  const manager = createTicketManager('ticket-a', 1_000, () => now);
  assert.equal(manager.consume('wrong'), false);
  assert.equal(manager.consume('ticket-a'), true, 'TTL 内可消费');
  assert.equal(manager.consume('ticket-a'), false, '消费一次后即废');
});

test('P1: 超过 TTL 后 consume 为 false（视为已废）', () => {
  let now = 1_000;
  const manager = createTicketManager('ticket-a', 1_000, () => now);
  now = 2_000;
  assert.equal(manager.consume('ticket-a'), false, '到期即拒');
  assert.equal(manager.consume('ticket-a'), false, '过期后始终拒');
  assert.equal(manager.current(), 'ticket-a', 'current 过期仍返回字符串');
});

test('P1: rotate() 重置过期窗口（过期 → rotate → 可用）', () => {
  let now = 1_000;
  const manager = createTicketManager('ticket-a', 1_000, () => now);
  now = 5_000;
  assert.equal(manager.consume('ticket-a'), false, '旧票已过期');
  const fresh = manager.rotate();
  assert.equal(manager.consume(fresh), true, 'rotate 重置窗口后可消费');
  now = 5_999;
  const fresh2 = manager.rotate();
  assert.equal(manager.consume(fresh2), true, 'rotate 后窗口自当前时刻重算');
});

test('P1: 兼容两参调用（initial, ttlMs）', () => {
  let now = 0;
  const manager = createTicketManager('ticket-a', 500, () => now);
  now = 499;
  assert.equal(manager.consume('ticket-a'), true);
});
