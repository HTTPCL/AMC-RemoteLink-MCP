import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONSENT_BUTTON_PATTERN,
  CONSENT_MAX_BUTTON_DISTANCE_PX,
  CONSENT_SCRIPT_FILE_NAME,
  CONSENT_TEXT_PATTERN,
  consentCommand,
  consentScriptSource,
  decodeConsoleBytes,
  ensureConsentScript,
  startConsentWatcher,
  type ConsentChild,
  type ConsentOutcome,
} from '../src/browser/consent.js';

interface FakeChild {
  child: ConsentChild;
  emit: (value: Record<string, unknown>) => void;
  emitRaw: (chunk: string) => void;
  emitErr: (chunk: string) => void;
  close: (code?: number | null) => void;
  fail: (error: Error) => void;
  kills: () => number;
}

function fakeChild(): FakeChild {
  let onData: (chunk: string) => void = () => {};
  let onErrData: (chunk: string) => void = () => {};
  let onClose: (code: number | null) => void = () => {};
  let onError: (error: Error) => void = () => {};
  let killed = 0;
  const child: ConsentChild = {
    onData: (listener) => {
      onData = listener;
    },
    onErrData: (listener) => {
      onErrData = listener;
    },
    onClose: (listener) => {
      onClose = listener;
    },
    onError: (listener) => {
      onError = listener;
    },
    kill: () => {
      killed += 1;
    },
  };
  return {
    child,
    emit: (value) => onData(JSON.stringify(value) + '\n'),
    emitRaw: (chunk) => onData(chunk),
    emitErr: (chunk) => onErrData(chunk),
    close: (code = 0) => onClose(code),
    fail: (error) => onError(error),
    kills: () => killed,
  };
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'amc-consent-'));
}

async function settle(watcher: { outcome: Promise<ConsentOutcome> }): Promise<ConsentOutcome> {
  return await watcher.outcome;
}

test('非 Windows 不尝试代为点击，也不启动监听', async () => {
  let started = 0;
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'darwin',
    spawnPs: () => {
      started += 1;
      return fakeChild().child;
    },
  });
  const outcome = await settle(watcher);
  assert.equal(started, 0);
  assert.equal(outcome.attempted, false);
  assert.equal(outcome.clicked, false);
  assert.match(outcome.detail, /不是 Windows/);
});

test('命中授权气泡并按下「允许」时，回报已自动点掉并杀掉监听', async () => {
  const fake = fakeChild();
  const logs: string[] = [];
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    log: (message) => logs.push(message),
    spawnPs: () => fake.child,
  });
  fake.emit({
    ev: 'CLICKED',
    proc: 'msedge',
    pid: 4321,
    title: '新标签页 - Microsoft Edge',
    button: '允许',
    text: '要允许外部应用完全控制此浏览器吗？',
  });
  const outcome = await settle(watcher);
  assert.equal(outcome.clicked, true);
  assert.match(outcome.detail, /已自动按下「允许」/);
  assert.match(outcome.detail, /要允许外部应用完全控制此浏览器吗？/);
  assert.equal(fake.kills(), 1, '点成功后应立即结束监听进程');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /授权自动同意：/);
});

test('看到气泡但没点到按钮时，明确要人补一次', async () => {
  const fake = fakeChild();
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    spawnPs: () => fake.child,
  });
  fake.emit({ ev: 'dialog-seen', proc: 'msedge', pid: 1, title: 'x', text: '远程调试' });
  fake.close();
  const outcome = await settle(watcher);
  assert.equal(outcome.attempted, true);
  assert.equal(outcome.clicked, false);
  assert.match(outcome.detail, /看到了授权气泡.*请手动点一次/);
});

test('按钮离文案太远时放弃点击，避免误点网页里的「允许」', async () => {
  const fake = fakeChild();
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    spawnPs: () => fake.child,
  });
  fake.emit({
    ev: 'too-far',
    proc: 'msedge',
    pid: 1,
    text: '是否允许远程调试?',
    button: '允许',
    distance: 980,
  });
  const outcome = await settle(watcher);
  assert.equal(outcome.clicked, false);
  assert.match(outcome.detail, /离文案 980 像素，超过 240 像素的安全距离/);
  assert.match(outcome.detail, /不敢点/);
  assert.equal(fake.kills(), 1);
});

test('拿不到气泡位置时也不点', async () => {
  const fake = fakeChild();
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    spawnPs: () => fake.child,
  });
  fake.emit({ ev: 'no-anchor', proc: 'msedge', pid: 1, title: 'x', text: '是否允许远程调试?' });
  const outcome = await settle(watcher);
  assert.equal(outcome.clicked, false);
  assert.match(outcome.detail, /拿不到它的位置/);
});

test('点击成功时把距离一起写进结论，便于事后核对', async () => {
  const fake = fakeChild();
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    spawnPs: () => fake.child,
  });
  fake.emit({ ev: 'CLICKED', button: '允许', text: '是否允许远程调试?', distance: 62 });
  const outcome = await settle(watcher);
  assert.equal(outcome.clicked, true);
  assert.match(outcome.detail, /已自动按下「允许」/);
  assert.match(outcome.detail, /距离 62 像素/);
});

test('压根没出现气泡时，说明可能是调试开关没开', async () => {
  const fake = fakeChild();
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    budgetMs: 5_000,
    spawnPs: () => fake.child,
  });
  fake.emit({ ev: 'none' });
  fake.close();
  const outcome = await settle(watcher);
  assert.equal(outcome.clicked, false);
  assert.match(outcome.detail, /5 秒内没发现授权气泡/);
  assert.match(outcome.detail, /edge:\/\/inspect/);
});

test('UI Automation 查询失败会如实报出来', async () => {
  const fake = fakeChild();
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    spawnPs: () => fake.child,
  });
  fake.emit({ ev: 'root-error', msg: '找不到桌面根元素' });
  const outcome = await settle(watcher);
  assert.match(outcome.detail, /UI Automation 查询失败：找不到桌面根元素/);
  assert.equal(fake.kills(), 1);
});

test('JSON 被拆成多个 chunk 也能拼回来', async () => {
  const fake = fakeChild();
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    spawnPs: () => fake.child,
  });
  const line = JSON.stringify({ ev: 'CLICKED', button: 'Allow', text: 'Allow remote debugging' });
  fake.emitRaw(line.slice(0, 18));
  fake.emitRaw(line.slice(18) + '\n');
  const outcome = await settle(watcher);
  assert.equal(outcome.clicked, true);
  assert.match(outcome.detail, /已自动按下「Allow」/);
});

test('脚本退出前最后一行没换行符也要算数', async () => {
  const fake = fakeChild();
  const logs: string[] = [];
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    log: (message) => logs.push(message),
    spawnPs: () => fake.child,
  });
  // PowerShell 直接退出时，管道里可能只剩这一行、末尾没有 \n
  fake.emitRaw(BOM + JSON.stringify({ ev: 'CLICKED', button: '允许', text: '是否允许远程调试?', distance: 146 }));
  fake.close(0);
  const outcome = await settle(watcher);
  assert.equal(outcome.clicked, true, '最后一行也得解析出来，不能当成没点');
  assert.match(outcome.detail, /已自动按下「允许」/);
  assert.match(outcome.detail, /距离 146 像素/);
});

test('看不懂的行要留一行日志，不要静默吞掉', async () => {
  const fake = fakeChild();
  const logs: string[] = [];
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    log: (message) => logs.push(message),
    spawnPs: () => fake.child,
  });
  fake.emitRaw('不是 JSON 的一行输出\n');
  fake.close(0);
  await settle(watcher);
  assert.ok(logs.some((line) => line.includes('不认识的一行')));
});

test('监听已有结果后不会被人工关闭覆盖', async () => {
  const fake = fakeChild();
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    spawnPs: () => fake.child,
  });
  fake.emit({ ev: 'CLICKED', button: '允许', text: '远程调试' });
  const outcome = await settle(watcher);
  fake.close();
  assert.equal(outcome.clicked, true, 'close 不应把已点掉的结论改成失败');
});

test('连接先有结果时 cancel 结束结论，但不杀进程，等迟到的回执', async () => {
  const fake = fakeChild();
  const logs: string[] = [];
  const updates: ConsentOutcome[] = [];
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    log: (message) => logs.push(message),
    onUpdate: (outcome) => updates.push(outcome),
    spawnPs: () => fake.child,
  });
  watcher.cancel();
  const outcome = await settle(watcher);
  assert.equal(outcome.clicked, false);
  assert.match(outcome.detail, /连接已有结果，停止授权监听/);
  assert.equal(updates.length, 0, 'cancel 自己不算升级');
  assert.equal(fake.kills(), 0, 'cancel 不该马上杀监听，否则点没点成永远看不到');
  fake.emit({ ev: 'CLICKED', button: '允许', text: '是否允许远程调试?', distance: 146 });
  assert.equal(fake.kills(), 1, '补记完回执就可以收工了');
  assert.equal(logs.filter((line) => line.includes('补记')).length, 1);
  assert.match(logs.at(-1) ?? '', /连接先完成，仍确认已自动按下「允许」/);
  // 状态里的「上次授权监听」必须跟着改成已点掉，否则看的人会白跑一趟去手点
  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.clicked, true);
  assert.match(updates[0]?.detail ?? '', /已自动按下「允许」/);
  assert.match(updates[0]?.detail ?? '', /回执晚于连接结果/);
  fake.emit({ ev: 'CLICKED', button: '允许', text: '是否允许远程调试?' });
  assert.equal(logs.filter((line) => line.includes('补记')).length, 1, '补记只写一次');
  assert.equal(updates.length, 1, '升级也只给一次');
});

test('监听预算被夹在 1 秒到 60 秒之间', async () => {
  const budgets: number[] = [];
  const fakes: FakeChild[] = [];
  const spawnPs = (_script: string, budgetMs: number) => {
    budgets.push(budgetMs);
    const fake = fakeChild();
    fakes.push(fake);
    return fake.child;
  };
  for (const budgetMs of [10, 20_000, 10 * 60_000]) {
    const watcher = startConsentWatcher({ dir: tempDir(), platform: 'win32', budgetMs, spawnPs });
    // 必须在 startConsentWatcher 返回后再关：监听器是同步注册的，提前 close 会让结论永远等不到。
    fakes[fakes.length - 1]?.close();
    await settle(watcher);
  }
  assert.deepEqual(budgets, [1_000, 20_000, 60_000]);
});

test('监听进程起不来时如实降级', async () => {
  const fake = fakeChild();
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    spawnPs: () => fake.child,
  });
  fake.fail(new Error('EACCES: powershell 被组策略拦住'));
  const outcome = await settle(watcher);
  assert.equal(outcome.attempted, false);
  assert.match(outcome.detail, /授权监听进程启动失败：EACCES/);
});

test('脚本非零退出时把退出码和报错摘要说清楚，不要假装没弹气泡', async () => {
  const fake = fakeChild();
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    spawnPs: () => fake.child,
  });
  fake.emitErr('无法加载文件 consent-watcher.ps1，因为在此系统上禁止运行脚本。');
  fake.close(1);
  const outcome = await settle(watcher);
  assert.equal(outcome.attempted, false);
  assert.equal(outcome.clicked, false);
  assert.match(outcome.detail, /授权监听脚本没跑完（退出码 1）/);
  assert.match(outcome.detail, /禁止运行脚本/);
});

test('已经看到气泡时，即使脚本非零退出也按「请手动点一次」收口', async () => {
  const fake = fakeChild();
  const watcher = startConsentWatcher({
    dir: tempDir(),
    platform: 'win32',
    spawnPs: () => fake.child,
  });
  fake.emit({ ev: 'dialog-seen', proc: 'msedge', pid: 1, title: 'x', text: '远程调试' });
  fake.emitErr('后面的轮次炸了');
  fake.close(2);
  const outcome = await settle(watcher);
  assert.equal(outcome.attempted, true);
  assert.match(outcome.detail, /看到了授权气泡，但没能按下「允许」/);
});

const BOM = String.fromCharCode(0xfeff);
function stripBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text;
}

test('脚本落盘可复用，内容变化才覆盖', () => {
  const dir = tempDir();
  const file = path.join(dir, CONSENT_SCRIPT_FILE_NAME);
  const first = ensureConsentScript(dir);
  assert.equal(first, file);
  // Windows PowerShell 5.1 读无 BOM 的 UTF-8 会按 GBK 解码，中文正则会烂掉，所以必须带 BOM。
  assert.deepEqual([...fs.readFileSync(file).subarray(0, 3)], [0xef, 0xbb, 0xbf], '脚本要带 UTF-8 BOM');
  assert.equal(stripBom(fs.readFileSync(file, 'utf8')), consentScriptSource());
  const mtime = fs.statSync(file).mtimeMs;
  assert.equal(ensureConsentScript(dir), file, '第二次不该换路径');
  assert.equal(fs.statSync(file).mtimeMs, mtime, '内容没变就不该重写');
  fs.writeFileSync(file, '旧版本', 'utf8');
  ensureConsentScript(dir);
  assert.equal(stripBom(fs.readFileSync(file, 'utf8')), consentScriptSource(), '内容变了要覆盖回最新版');
  // 老版本落盘没带 BOM：内容一样也必须重写，否则 PowerShell 5.1 会把中文正则读成乱码。
  fs.writeFileSync(file, consentScriptSource(), 'utf8');
  assert.deepEqual([...fs.readFileSync(file).subarray(0, 3)], [0x23, 0x20, 0xe7], '先造一个无 BOM 的旧文件');
  ensureConsentScript(dir);
  assert.deepEqual(
    [...fs.readFileSync(file).subarray(0, 3)],
    [0xef, 0xbb, 0xbf],
    '无 BOM 的旧脚本要被补写回带 BOM 的版本',
  );
});

test('脚本带上了允许按钮与授权文案两个匹配条件', () => {
  const source = consentScriptSource();
  assert.ok(source.includes(CONSENT_BUTTON_PATTERN));
  assert.ok(source.includes(CONSENT_TEXT_PATTERN));
  assert.match(source, /param\(\[int\]\$BudgetMs/);
  assert.match(source, /UIAutomationClient/);
  assert.match(source, /InvokePattern/);
  // 距离闸门：气泡是长在浏览器窗口里的，不能只按按钮名字挑第一个
  assert.match(source, new RegExp(`\\$MaxDistancePx = ${CONSENT_MAX_BUTTON_DISTANCE_PX}`));
  assert.ok(source.includes("'too-far'"));
  assert.ok(source.includes("'no-anchor'"));
  // PowerShell 单引号字符串里的反引号不参与转义，别把 TS 模板的字面量带进去
  assert.doesNotMatch(source, /\\\$\{/);
});

test('匹配条件认得 Edge 156 的真气泡，也不会认下同一窗口里的其他「允许」', () => {
  const text = new RegExp(CONSENT_TEXT_PATTERN, 'i');
  const btn = new RegExp(CONSENT_BUTTON_PATTERN, 'i');
  assert.ok(text.test('是否允许远程调试?'));
  assert.ok(
    text.test('某个外部应用希望完全控制此 Microsoft Edge 会话以对其进行调试。这包括访问已保存的数据、Cookie 和站点数据，以及能够导航到任何 URL。'),
  );
  assert.ok(btn.test('允许'));
  assert.ok(!btn.test('在“设置”中关闭'), '气泡自带的设置入口不是批准按钮');
  assert.ok(!btn.test('取消'));
});

test('按钮匹配只认「允许」，不会顺手批准网页权限弹窗', () => {
  const re = new RegExp(CONSENT_BUTTON_PATTERN, 'i');
  assert.ok(re.test('允许'));
  assert.ok(re.test('  Allow  '));
  assert.ok(!re.test('暂时允许'), '网页权限弹窗的「暂时允许」不该被点');
  assert.ok(!re.test('允许此站点发送通知'));
  assert.ok(!re.test('拒绝'));
  const text = new RegExp(CONSENT_TEXT_PATTERN, 'i');
  assert.ok(text.test('要允许外部应用完全控制此浏览器吗？'));
  assert.ok(text.test('Allow remote debugging for this browser instance'));
  assert.ok(!text.test('本站点想要获取你的位置信息'));
});

test('调用脚本的命令先强制 UTF-8，再按预算跑脚本', () => {
  const cmd = consentCommand('C:\\Users\\me\\consent-watcher.ps1', 20_000);
  assert.match(cmd, /\[Console\]::OutputEncoding\s*=\s*\[Text\.UTF8Encoding\]::new\(\)/);
  assert.ok(cmd.includes('& \'C:\\Users\\me\\consent-watcher.ps1\' -BudgetMs 20000'), cmd);
  // 预算不是整数也要夹紧成 PowerShell 能绑定的整数
  assert.match(consentCommand('a.ps1', 1234.9), /-BudgetMs 1234$/);
});

test('路径里的单引号按 PowerShell 规则转义，不会被拼成命令注入', () => {
  const cmd = consentCommand("C:\\tmp\\o'brien\\x.ps1", 5000);
  assert.ok(cmd.includes("'C:\\tmp\\o''brien\\x.ps1'"), cmd);
});

test('脚本输出优先按 UTF-8 解，退回 GBK 时中文也不乱码', () => {
  const utf8 = Buffer.from('已自动按下「允许」', 'utf8');
  assert.equal(decodeConsoleBytes(utf8), '已自动按下「允许」');
  // Windows PowerShell 5.1 没改代码页时按 GBK 往外写，「允许」的 GBK 码是 D4CA D0ED
  const gbk = Buffer.from([0xd4, 0xca, 0xd0, 0xed]);
  assert.equal(decodeConsoleBytes(gbk), '允许');
  // 两种都解不出来的脏字节也别抛，退回 utf8 替换符
  assert.doesNotThrow(() => decodeConsoleBytes(Buffer.from([0xff, 0xfe, 0x00, 0x01])));
});
