import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../src/settings/schema.js';
import {
  escapeHtml,
  getValue,
  groupSettings,
  isDisabled,
  patchFor,
  policyOf,
} from '../web/settings.js';

test('groupSettings：port/autostart 归 restart，其余归 hot', () => {
  const groups = groupSettings(DEFAULTS);
  assert.deepEqual(
    groups.restart.map((field) => field.key),
    ['service.port', 'service.autostart'],
  );
  assert.ok(groups.hot.some((field) => field.key === 'sound.volume'));
  assert.ok(!groups.hot.some((field) => field.key.startsWith('service.')));
});

test('预设不包含 service 字段', () => {
  const policy = policyOf(DEFAULTS);
  assert.equal('service' in policy, false);
  assert.equal(policy.timeout.timeoutSeconds, DEFAULTS.timeout.timeoutSeconds);
});

test('AI 自动审核 6 个字段归入 hot 分组且能取到默认值', () => {
  const groups = groupSettings(DEFAULTS);
  const keys = groups.hot.map((field) => field.key).filter((key) => key.startsWith('aiReview.'));
  assert.deepEqual(keys, [
    'aiReview.enabled',
    'aiReview.baseUrl',
    'aiReview.apiKey',
    'aiReview.model',
    'aiReview.timeoutSeconds',
    'aiReview.rules',
  ]);
  const apiKey = groups.hot.find((field) => field.key === 'aiReview.apiKey');
  assert.equal(apiKey?.control, 'password');
  const rules = groups.hot.find((field) => field.key === 'aiReview.rules');
  assert.equal(rules?.control, 'textarea');
  assert.equal(groups.restart.some((field) => field.key.startsWith('aiReview.')), false);
});

test('policyOf 不包含 aiReview（避免 API Key 进入预设）', () => {
  const policy = policyOf(DEFAULTS) as Record<string, unknown>;
  assert.equal('aiReview' in policy, false);
});

test('isDisabled：timeoutSeconds=0 时 warn 字段被禁用', () => {
  assert.equal(
    isDisabled('timeout.timeoutWarnSeconds', {
      ...DEFAULTS,
      timeout: { ...DEFAULTS.timeout, timeoutSeconds: 0 },
    }),
    true,
  );
  assert.equal(isDisabled('timeout.timeoutWarnSeconds', DEFAULTS), false);
  assert.equal(isDisabled('timeout.timeoutSeconds', DEFAULTS), false);
});

test('分组内每个 key 都能在 DEFAULTS 取到值', () => {
  const groups = groupSettings(DEFAULTS);
  for (const field of [...groups.hot, ...groups.restart]) {
    assert.notEqual(getValue(DEFAULTS, field.key), undefined, field.key);
  }
});

test('escapeHtml 转义注入字符', () => {
  assert.equal(
    escapeHtml('<img src=x onerror="a">'),
    '&lt;img src=x onerror=&quot;a&quot;&gt;',
  );
  assert.equal(escapeHtml("'"), '&#39;');
});

test('patchFor 生成嵌套 patch', () => {
  assert.deepEqual(patchFor('sound.volume', 40), { sound: { volume: 40 } });
  assert.deepEqual(patchFor('service.port', 45917), { service: { port: 45917 } });
});
