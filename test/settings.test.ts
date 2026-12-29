import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, isRestartRequired } from '../src/settings/schema.js';
import { SettingsStore } from '../src/settings/store.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'amc-'));
}

test('默认值：60/auto-deny/10/60/120/262144', () => {
  assert.equal(DEFAULTS.timeout.timeoutSeconds, 60);
  assert.equal(DEFAULTS.timeout.timeoutAction, 'auto-deny');
  assert.equal(DEFAULTS.timeout.timeoutWarnSeconds, 10);
  assert.equal(DEFAULTS.agent.agentWaitSeconds, 60);
  assert.equal(DEFAULTS.exec.commandTimeoutSeconds, 120);
  assert.equal(DEFAULTS.exec.outputLimitBytes, 262144);
  assert.equal(Object.isFrozen(DEFAULTS), true);
  assert.equal(Object.isFrozen(DEFAULTS.timeout), true);
});

test('日志设置：默认 info/20，非法级别与越界条数被拒绝', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  assert.deepEqual(store.get().log, { level: 'info', maxFiles: 20 });
  assert.deepEqual(await store.update({ log: { level: 'debug', maxFiles: 5 } }), { applied: 'hot' });
  assert.equal(store.get().log.level, 'debug');
  await assert.rejects(
    store.update({ log: { level: 'verbose' } } as never),
    /log\.level must be one of debug\|info\|warn\|error/,
  );
  await assert.rejects(store.update({ log: { maxFiles: 1 } }), /log\.maxFiles must be >= 2/);
  await assert.rejects(store.update({ log: { maxFiles: 201 } }), /log\.maxFiles must be <= 200/);
});

test('browser.mode 默认 managed；枚举与托管可执行文件路径校验', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  assert.equal(store.get().browser.mode, 'managed', '默认走托管模式：不弹浏览器授权框');
  assert.deepEqual(await store.update({ browser: { mode: 'attach' } }), { applied: 'hot' });
  assert.equal(store.get().browser.mode, 'attach');
  await assert.rejects(
    store.update({ browser: { mode: 'auto' } } as never),
    /invalid settings: browser\.mode must be one of attach\|managed/,
  );
  await assert.rejects(
    store.update({ browser: { managedExecutable: 'C:\\x\ny' } }),
    /browser\.managedExecutable must not contain newline/,
  );
  await assert.rejects(
    store.update({ browser: { managedExecutable: 'a'.repeat(501) } }),
    /browser\.managedExecutable must be <= 500 characters/,
  );
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  await store.update({ browser: { managedExecutable: edge } });
  const again = new SettingsStore(dir);
  await again.load();
  assert.equal(again.get().browser.managedExecutable, edge);
  assert.equal(again.get().browser.mode, 'attach');
  assert.equal(again.get().browser.userDataDir, '');
});

test('update 持久化，重新 load 后仍在', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  await store.update({ sound: { volume: 42 } });
  const again = new SettingsStore(dir);
  await again.load();
  assert.equal(again.get().sound.volume, 42);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(onDisk.sound.volume, 42);
});

test('改 port 返回 applied:"restart"；改音量返回 "hot"', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  assert.deepEqual(await store.update({ service: { port: 46000 } }), { applied: 'restart' });
  assert.deepEqual(await store.update({ sound: { volume: 55 } }), { applied: 'hot' });
  assert.equal(isRestartRequired({ service: { autostart: true } }), true);
  assert.equal(isRestartRequired({ sound: { volume: 1 } }), false);
});

test('非法：timeoutSeconds > agentWaitSeconds → 抛错且不写入', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  const file = path.join(dir, 'settings.json');
  const before = fs.readFileSync(file, 'utf8');
  await assert.rejects(store.update({ timeout: { timeoutSeconds: 120 } }), /invalid settings/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(store.get().timeout.timeoutSeconds, 60);
});

test('timeoutWarnSeconds 被收敛到 [0, timeoutSeconds]', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  await store.update({ timeout: { timeoutSeconds: 30, timeoutWarnSeconds: 100 } });
  assert.equal(store.get().timeout.timeoutWarnSeconds, 30);
  await store.update({ timeout: { timeoutWarnSeconds: -5 } });
  assert.equal(store.get().timeout.timeoutWarnSeconds, 0);
});

test('timeoutSeconds=0 时不收敛 warn（保留原值）', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  await store.update({ timeout: { timeoutSeconds: 0, timeoutWarnSeconds: 50 } });
  assert.equal(store.get().timeout.timeoutSeconds, 0);
  assert.equal(store.get().timeout.timeoutWarnSeconds, 50);
});

test('预设不含 service，applyPreset 永远返回 hot', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  await store.savePreset('夜间', DEFAULTS);
  const presets = store.listPresets();
  assert.equal(presets.length, 1);
  assert.equal(presets[0].name, '夜间');
  const policy = presets[0].policy as Record<string, unknown>;
  assert.equal('service' in policy, false);
  assert.equal((policy.timeout as { timeoutAction: string }).timeoutAction, 'auto-deny');
  assert.deepEqual(await store.applyPreset('夜间'), { applied: 'hot' });
  const again = new SettingsStore(dir);
  await again.load();
  assert.equal(again.listPresets()[0].name, '夜间');
  assert.equal('service' in (again.listPresets()[0].policy as Record<string, unknown>), false);
});

test('key 持久化且 rotateKey 后改变', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  const k1 = store.getKey();
  assert.match(k1, /^[0-9a-f]{64}$/);
  const again = new SettingsStore(dir);
  await again.load();
  assert.equal(again.getKey(), k1);
  const k2 = await store.rotateKey();
  assert.match(k2, /^[0-9a-f]{64}$/);
  assert.notEqual(k2, k1);
  const third = new SettingsStore(dir);
  await third.load();
  assert.equal(third.getKey(), k2);
});

test('结构校验：update({sound:null}) / update({timeout:null}) 抛 invalid settings 且文件零改动', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  const file = path.join(dir, 'settings.json');
  const before = fs.readFileSync(file, 'utf8');
  await assert.rejects(store.update({ sound: null } as any), /invalid settings/);
  await assert.rejects(store.update({ timeout: null } as any), /invalid settings/);
  await assert.rejects(store.update({ service: null } as any), /invalid settings/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(store.get().sound.volume, DEFAULTS.sound.volume);
  assert.equal(store.get().timeout.timeoutSeconds, DEFAULTS.timeout.timeoutSeconds);
  assert.equal(store.get().service.port, DEFAULTS.service.port);
});

test('数值域：volume=999、agentWaitSeconds=10、port=-1 均被拒绝且不写入', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  const file = path.join(dir, 'settings.json');
  const before = fs.readFileSync(file, 'utf8');
  await assert.rejects(store.update({ sound: { volume: 999 } }), /invalid settings/);
  await assert.rejects(store.update({ agent: { agentWaitSeconds: 10 } }), /invalid settings/);
  await assert.rejects(store.update({ service: { port: -1 } }), /invalid settings/);
  await assert.rejects(store.update({ exec: { outputLimitBytes: -1 } }), /invalid settings/);
  await assert.rejects(store.update({ timeout: { timeoutSeconds: -5 } }), /invalid settings/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(store.get().sound.volume, DEFAULTS.sound.volume);
  assert.equal(store.get().agent.agentWaitSeconds, DEFAULTS.agent.agentWaitSeconds);
  assert.equal(store.get().service.port, DEFAULTS.service.port);
});

test('损坏的 settings.json：load 备份为 settings.json.corrupt-* 并用 DEFAULTS 重建', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{ this is not json', 'utf8');
  const store = new SettingsStore(dir);
  const origWrite = process.stderr.write;
  const chunks: string[] = [];
  (process.stderr as any).write = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await store.load();
  } finally {
    (process.stderr as any).write = origWrite;
  }
  assert.ok(chunks.join('').length > 0, 'load 应向 stderr 告警');
  assert.deepEqual(store.get().sound, DEFAULTS.sound);
  assert.deepEqual(store.get().timeout, DEFAULTS.timeout);
  const backup = fs.readdirSync(dir).find((n) => n.startsWith('settings.json.corrupt-'));
  assert.ok(backup, '应存在 settings.json.corrupt-* 备份');
  assert.equal(fs.readFileSync(path.join(dir, backup!), 'utf8'), '{ this is not json');
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.timeout.timeoutSeconds, DEFAULTS.timeout.timeoutSeconds);
  assert.match(onDisk.key, /^[0-9a-f]{64}$/);
});

test('load 幂等：文件已是最新时第二次 load 不重写（mtime 不变）', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'settings.json');
  const store = new SettingsStore(dir);
  await store.load();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const beforeMtime = fs.statSync(file).mtimeMs;
  const beforeText = fs.readFileSync(file, 'utf8');
  await store.load();
  assert.equal(fs.statSync(file).mtimeMs, beforeMtime);
  assert.equal(fs.readFileSync(file, 'utf8'), beforeText);
});

test('边界：customAudio 允许 null / 对象；未知顶层键被拒且不写入', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  assert.deepEqual(await store.update({ sound: { customAudio: null } }), { applied: 'hot' });
  assert.equal(store.get().sound.customAudio, null);
  assert.deepEqual(
    await store.update({ sound: { customAudio: { id: 'a', name: 'b' } } }),
    { applied: 'hot' },
  );
  assert.deepEqual(store.get().sound.customAudio, { id: 'a', name: 'b' });
  const file = path.join(dir, 'settings.json');
  const before = fs.readFileSync(file, 'utf8');
  await assert.rejects(store.update({ unknownTop: 1 } as any), /invalid settings/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('load 丢弃非法字段并回退默认值，未知字段被清掉', async () => {
  const dir = tmpDir();
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({
      sound: { volume: 'LOUD', enabled: 'yes', bogus: 1 },
      timeout: { timeoutSeconds: -999, timeoutAction: 'weird' },
      service: { port: 0 },
    }),
    'utf8',
  );
  const store = new SettingsStore(dir);
  await store.load();
  const settings = store.get();
  assert.equal(settings.sound.volume, DEFAULTS.sound.volume);
  assert.equal(settings.sound.enabled, DEFAULTS.sound.enabled);
  assert.equal('bogus' in settings.sound, false);
  assert.equal(settings.timeout.timeoutSeconds, DEFAULTS.timeout.timeoutSeconds);
  assert.equal(settings.timeout.timeoutAction, DEFAULTS.timeout.timeoutAction);
  assert.equal(settings.service.port, DEFAULTS.service.port);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal('bogus' in onDisk.sound, false);
  assert.equal(onDisk.service.port, DEFAULTS.service.port);
});

test('get 返回深拷贝：外部修改不会污染内存状态', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  const first = store.get();
  first.sound.volume = 1;
  first.service.port = 1;
  assert.equal(store.get().sound.volume, DEFAULTS.sound.volume);
  assert.equal(store.get().service.port, DEFAULTS.service.port);
});

test('并发 update 全部串行落盘，最终包含最后一次写入', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => store.update({ sound: { volume: i } })),
  );
  assert.equal(store.get().sound.volume, 19);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(onDisk.sound.volume, 19);
});

test('savePreset 拒绝空名与超长名；setDefaultPreset 拒绝不存在的预设', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  await assert.rejects(store.savePreset('   ', store.get()), /preset name/);
  await assert.rejects(store.savePreset('x'.repeat(101), store.get()), /preset name/);
  await assert.rejects(store.setDefaultPreset('missing'), /preset not found/);
});

test('aiReview 默认值与热更新持久化', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  assert.deepEqual(store.get().aiReview, {
    enabled: false,
    baseUrl: '',
    apiKey: '',
    model: '',
    timeoutSeconds: 30,
    rules: '',
  });
  assert.deepEqual(
    await store.update({
      aiReview: {
        enabled: true,
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test-key',
        model: 'gpt-test',
        timeoutSeconds: 45,
        rules: '禁止删除生产数据',
      },
    }),
    { applied: 'hot' },
  );
  const again = new SettingsStore(dir);
  await again.load();
  assert.equal(again.get().aiReview.enabled, true);
  assert.equal(again.get().aiReview.baseUrl, 'https://api.example.com/v1');
  assert.equal(again.get().aiReview.apiKey, 'sk-test-key');
  assert.equal(again.get().aiReview.model, 'gpt-test');
  assert.equal(again.get().aiReview.timeoutSeconds, 45);
  assert.equal(again.get().aiReview.rules, '禁止删除生产数据');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(onDisk.aiReview.model, 'gpt-test');
});

test('aiReview 非法字段被拒绝且不写入', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  const file = path.join(dir, 'settings.json');
  const before = fs.readFileSync(file, 'utf8');
  await assert.rejects(
    store.update({ aiReview: { baseUrl: 'ftp://example.com/v1' } }),
    /aiReview\.baseUrl must start with http:\/\/ or https:\/\//,
  );
  await assert.rejects(
    store.update({ aiReview: { baseUrl: 'https://a\nb' } }),
    /aiReview\.baseUrl must not contain newline/,
  );
  await assert.rejects(
    store.update({ aiReview: { apiKey: 'sk\nkey' } }),
    /aiReview\.apiKey must not contain newline/,
  );
  await assert.rejects(
    store.update({ aiReview: { model: 'gpt\nx' } }),
    /aiReview\.model must not contain newline/,
  );
  await assert.rejects(
    store.update({ aiReview: { baseUrl: `https://${'a'.repeat(500)}` } }),
    /aiReview\.baseUrl must be <= 500 characters/,
  );
  await assert.rejects(
    store.update({ aiReview: { timeoutSeconds: 0 } }),
    /aiReview\.timeoutSeconds must be >= 1/,
  );
  await assert.rejects(
    store.update({ aiReview: { timeoutSeconds: 301 } }),
    /aiReview\.timeoutSeconds must be <= 300/,
  );
  await assert.rejects(
    store.update({ aiReview: { timeoutSeconds: 1.5 } }),
    /aiReview\.timeoutSeconds must be an integer/,
  );
  await assert.rejects(
    store.update({ aiReview: { rules: 'x'.repeat(4001) } }),
    /aiReview\.rules must be <= 4000 characters/,
  );
  await assert.rejects(
    store.update({ aiReview: { enabled: 'yes' } } as never),
    /aiReview\.enabled must be a boolean/,
  );
  await assert.rejects(
    store.update({ aiReview: { unknownField: 1 } } as never),
    /unknown key "aiReview\.unknownField"/,
  );
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(store.get().aiReview, DEFAULTS.aiReview);
});

test('预设不含 aiReview（含 API Key）；应用预设不会改动 aiReview', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  await store.update({
    aiReview: { enabled: true, baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret', model: 'gpt-test' },
    sound: { volume: 10 },
  });
  await store.savePreset('我的预设', store.get());
  await store.savePreset('默认', DEFAULTS);
  const saved = store.listPresets().find((preset) => preset.name === '我的预设');
  assert.ok(saved);
  const policy = saved!.policy as Record<string, unknown>;
  assert.equal('aiReview' in policy, false);
  assert.equal('service' in policy, false);
  await store.update({ sound: { volume: 90 } });
  await store.applyPreset('我的预设');
  assert.equal(store.get().sound.volume, 10);
  assert.equal(store.get().aiReview.enabled, true);
  assert.equal(store.get().aiReview.apiKey, 'sk-secret');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(JSON.stringify(onDisk.presets).includes('sk-secret'), false);
});

test('旧 settings.json 无 aiReview → load 补齐默认值；非法 aiReview 字段回退默认并告警', async () => {
  const dir = tmpDir();
  const store = new SettingsStore(dir);
  await store.load();
  await store.update({ sound: { volume: 33 } });
  const file = path.join(dir, 'settings.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete raw.aiReview;
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8');

  const oldStore = new SettingsStore(dir);
  await oldStore.load();
  assert.deepEqual(oldStore.get().aiReview, DEFAULTS.aiReview);
  assert.equal(oldStore.get().sound.volume, 33);

  raw.aiReview = {
    enabled: 'yes',
    baseUrl: 'ftp://bad',
    apiKey: 'sk-ok',
    model: 123,
    timeoutSeconds: 999,
    rules: '正常规则',
    bogus: true,
  };
  raw.sound = { ...raw.sound, volume: 44 };
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8');
  const chunks: string[] = [];
  const origWrite = process.stderr.write;
  (process.stderr as any).write = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  let fixed: SettingsStore;
  try {
    fixed = new SettingsStore(dir);
    await fixed.load();
  } finally {
    (process.stderr as any).write = origWrite;
  }
  const ai = fixed!.get().aiReview;
  assert.equal(ai.enabled, false);
  assert.equal(ai.baseUrl, '');
  assert.equal(ai.apiKey, 'sk-ok');
  assert.equal(ai.model, '');
  assert.equal(ai.timeoutSeconds, 30);
  assert.equal(ai.rules, '正常规则');
  assert.equal('bogus' in (ai as unknown as Record<string, unknown>), false);
  assert.ok(chunks.join('').length > 0, '非法字段应告警');
});
