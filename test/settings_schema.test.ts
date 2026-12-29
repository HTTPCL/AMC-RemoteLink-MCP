import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { settingsFormSchema } from '../src/settings/form_schema.js';
import { SettingsStore } from '../src/settings/store.js';

function valueAt(source: Record<string, unknown>, key: string): unknown {
  return key.split('.').reduce<unknown>((value, part) => {
    if (value && typeof value === 'object') {
      return (value as Record<string, unknown>)[part];
    }
    return undefined;
  }, source);
}

test('settingsFormSchema：覆盖全部设置字段且键名唯一', () => {
  const groups = settingsFormSchema();
  const keys = groups.flatMap((group) => group.fields.map((field) => field.key));
  assert.equal(new Set(keys).size, keys.length, '字段键不能重复');
  assert.equal(keys.length, 44);
  for (const expected of [
    'sound.enabled',
    'window.desktopNotification',
    'timeout.timeoutAction',
    'agent.extendMax',
    'exec.outputLimitBytes',
    'browser.mode',
    'appearance.theme',
    'history.maxItems',
    'opencode.defaultModel',
    'log.level',
    'service.port',
    'service.autostart',
    'aiReview.enabled',
    'aiReview.baseUrl',
    'aiReview.apiKey',
    'aiReview.model',
    'aiReview.timeoutSeconds',
    'aiReview.rules',
  ]) {
    assert.ok(keys.includes(expected), `缺少字段 ${expected}`);
  }
  for (const group of groups) {
    assert.ok(group.id.length > 0 && group.title.length > 0);
    for (const field of group.fields) {
      assert.ok(field.label.length > 0, `${field.key} 缺少 label`);
      if (field.control === 'select') {
        assert.ok(Array.isArray(field.options) && field.options.length >= 2, `${field.key} 缺少选项`);
      }
    }
  }
  const service = groups.find((group) => group.id === 'service');
  assert.equal(service?.restartRequired, true);
});

test('settingsFormSchema：默认设置可按 schema 原样保存', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-settings-schema-'));
  const store = new SettingsStore(dir);
  await store.load();
  const defaults = store.get() as unknown as Record<string, unknown>;
  const patch: Record<string, Record<string, unknown>> = {};
  for (const group of settingsFormSchema()) {
    for (const field of group.fields) {
      const [section, name] = field.key.split('.');
      patch[section] = patch[section] ?? {};
      patch[section][name] = valueAt(defaults, field.key);
    }
  }
  const result = await store.update(patch as never);
  assert.equal(result.applied, 'hot');
});
