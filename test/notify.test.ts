import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildRepeatPlan,
  builtinToneNames,
  clampGain,
  playSound,
  shouldBlinkTitle,
  stopSound,
} from '../web/notify.js';

test('buildRepeatPlan: 3 次 / 350ms → [0, 350, 700]', () => {
  assert.deepEqual(buildRepeatPlan({ times: 3, intervalMs: 350 }), [0, 350, 700]);
});

test('buildRepeatPlan: loop=true 且 timeoutSeconds=60 → 覆盖区间且不超过 100 点', () => {
  const plan = buildRepeatPlan({ loop: true, intervalMs: 350, timeoutSeconds: 60 });
  assert.ok(plan.length > 0);
  assert.ok(plan.length <= 100);
  assert.ok(plan[plan.length - 1] < 60_000);
  assert.equal(plan[0], 0);
});

test('buildRepeatPlan: 超过 100 个时间点会被上限截断', () => {
  const plan = buildRepeatPlan({ loop: true, intervalMs: 10, timeoutSeconds: 600 });
  assert.equal(plan.length, 100);
  assert.equal(plan[plan.length - 1], 990);
});

test('buildRepeatPlan: loop 且 timeoutSeconds=0 使用 60s 兜底', () => {
  const plan = buildRepeatPlan({ loop: true, intervalMs: 1000, timeoutSeconds: 0 });
  assert.equal(plan.length, 60);
});

test('clampGain 越界收敛到 [0,1]', () => {
  assert.equal(clampGain(-1), 0);
  assert.equal(clampGain(0.4), 0.4);
  assert.equal(clampGain(2), 1);
  assert.equal(clampGain(Number.NaN), 0);
});

test('shouldBlinkTitle 仅在开关开且页面隐藏时为真', () => {
  assert.equal(shouldBlinkTitle({ blinkTitle: true }, { hidden: true }), true);
  assert.equal(shouldBlinkTitle({ blinkTitle: true }, { hidden: false }), false);
  assert.equal(shouldBlinkTitle({ blinkTitle: false }, { hidden: true }), false);
});

test('builtinToneNames 返回内置音色', () => {
  assert.deepEqual(builtinToneNames(), ['default', 'chime', 'alarm']);
});

function fakeContext() {
  const state = { starts: 0 };
  const context = {
    state: 'running',
    currentTime: 0,
    destination: {},
    createOscillator() {
      return {
        type: 'sine',
        frequency: { value: 0 },
        connect(node: unknown) {
          return node;
        },
        start() {
          state.starts += 1;
        },
        stop() {},
      };
    },
    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {
          return this;
        },
      };
    },
  };
  return { context, state };
}

test('stopSound 取消尚未触发的重复音', async () => {
  const { context, state } = fakeContext();
  playSound({ times: 3, intervalMs: 40, volume: 50 }, { context });
  await new Promise((resolve) => setTimeout(resolve, 5));
  stopSound();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(state.starts, 1);
});

test('loop 音由 stopSound 停止', async () => {
  const { context, state } = fakeContext();
  playSound({ loop: true, intervalMs: 100, volume: 50 }, { context });
  await new Promise((resolve) => setTimeout(resolve, 250));
  stopSound();
  const afterStop = state.starts;
  assert.ok(afterStop >= 3);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(state.starts, afterStop);
});

test('新的 playSound 会替换上一个未结束的循环音', async () => {
  const { context, state } = fakeContext();
  playSound({ loop: true, intervalMs: 100, volume: 50 }, { context });
  await new Promise((resolve) => setTimeout(resolve, 30));
  playSound({ times: 1, intervalMs: 100, volume: 50 }, { context });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const afterRestart = state.starts;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(state.starts, afterRestart);
});
