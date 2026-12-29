import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_OUTPUT_LIMIT,
  PS_PREAMBLE,
  defaultRunner,
  runRemote,
  truncateOutput,
  type Runner,
} from '../src/remote/exec.js';
import { buildElevatedCommand } from '../src/remote/elevated.js';
import { buildSshArgs } from '../src/remote/ssh.js';
import { stripSshNotices } from '../src/remote/exec.js';
import { listTargets } from '../src/targets.js';

test('truncateOutput 保留头尾并在中间标注省略字节数', () => {
  const input = 'A'.repeat(10) + '中'.repeat(300_000) + 'TAIL_ERROR';
  const { text, truncated } = truncateOutput(input, 262_144);
  assert.equal(truncated, true);
  assert.ok(text.startsWith('A'.repeat(10)));
  assert.ok(text.endsWith('TAIL_ERROR'));
  assert.match(text, /省略 \d+ 字节/);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 262_144);
});

test('truncateOutput 不改写未超限文本', () => {
  const { text, truncated } = truncateOutput('hello', 10);
  assert.equal(truncated, false);
  assert.equal(text, 'hello');
});

test('默认上限与输出设置一致', () => {
  assert.equal(DEFAULT_OUTPUT_LIMIT, 262_144);
});

test('truncateOutput 按 UTF-8 字节计且不产生替换字符', () => {
  const { text, truncated } = truncateOutput('中'.repeat(100_000), 1_000);
  assert.equal(truncated, true);
  assert.equal(text.includes('\uFFFD'), false);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 1_000);
});

test('truncateOutput 对 4 字节字符同样安全', () => {
  const { text } = truncateOutput('😀'.repeat(2_000), 64);
  assert.equal(text.includes('\uFFFD'), false);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 64);
});

test('truncateOutput 在极小或负数上限下仍不超过字节数', () => {
  assert.deepEqual(truncateOutput('hello', 0), { text: '', truncated: true });
  assert.equal(Buffer.byteLength(truncateOutput('hello', -1).text, 'utf8'), 0);
  assert.ok(Buffer.byteLength(truncateOutput('中'.repeat(100), 20).text, 'utf8') <= 20);
});

test('buildSshArgs 精确顺序与转义', () => {
  assert.deepEqual(buildSshArgs({ target: 'home', command: 'Get-Date' }), [
    '-o',
    'BatchMode=yes',
    '--',
    'home',
    `${PS_PREAMBLE}Get-Date`,
  ]);
});

test('runRemote 拼出带 PS_PREAMBLE 的 ssh 命令', async () => {
  const calls: Array<{ cmd: string; args: string[]; timeoutMs: number }> = [];
  const result = await runRemote({
    target: 'home',
    command: 'Get-Date',
    timeoutMs: 5000,
    elevated: false,
    run: async (cmd, args, timeoutMs) => {
      calls.push({ cmd, args, timeoutMs });
      return { code: 0, stdout: 'ok', stderr: '' };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'ok');
  assert.equal(result.truncated, false);
  assert.equal(result.error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'ssh');
  assert.equal(calls[0].timeoutMs, 5000);
  assert.ok(calls[0].args.includes('home'));
  assert.ok(calls[0].args.includes('BatchMode=yes'));
  const commandArg = calls[0].args[calls[0].args.length - 1];
  assert.ok(commandArg.startsWith(PS_PREAMBLE));
  assert.ok(commandArg.endsWith('Get-Date'));
});

test('runner 抛执行超时错误 → exitCode=-1 且 error 为执行超时', async () => {
  const result = await runRemote({
    target: 'home',
    command: 'Start-Sleep 10',
    timeoutMs: 10,
    elevated: false,
    run: async () => {
      throw new Error('执行超时');
    },
  });
  assert.equal(result.exitCode, -1);
  assert.equal(result.error, '执行超时');
  assert.equal(result.stdout, '');
});

test('elevated=true 走计划任务路径（清理旧结果、try/finally、含 schtasks /Run）', async () => {
  let captured = '';
  const result = await runRemote({
    target: 'home',
    command: "Write-Output 'hi'",
    timeoutMs: 5000,
    elevated: true,
    run: async (_cmd, args) => {
      captured = args[args.length - 1];
      return { code: 0, stdout: 'hi', stderr: '' };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.match(captured, /schtasks \/Run/);
  assert.match(captured, /schtasks \/Create/);
  assert.match(captured, /job\.exit/);

  const cleanupIndex = captured.indexOf("Remove-Item -LiteralPath (Join-Path $d 'job.exit')");
  const runIndex = captured.indexOf('schtasks /Run');
  assert.ok(cleanupIndex >= 0, '应在执行前清理旧 job.exit');
  assert.ok(cleanupIndex < runIndex, '清理必须发生在 schtasks /Run 之前');

  const decoded = [...captured.matchAll(/FromBase64String\('([^']+)'\)/g)]
    .map((match) => Buffer.from(match[1], 'base64').toString('utf8'))
    .join('\n');
  assert.ok(decoded.includes("Write-Output 'hi'"));
  assert.ok(decoded.includes('try {'));
  assert.ok(decoded.includes('catch'));
  assert.ok(decoded.includes('finally'));
  assert.ok(decoded.includes('Set-Content'));
});

test('buildElevatedCommand runs the elevated task in a non-interactive logon', () => {
  const command = buildElevatedCommand('Get-Date');
  assert.match(command, /powershell -NoProfile -NonInteractive -ExecutionPolicy/);
  assert.match(command, /schtasks \/Create[^;]*\/RL HIGHEST \/NP \/F/);
});

test('buildElevatedCommand 默认使用唯一 jobId，避免并发冲突', () => {
  const first = buildElevatedCommand('Get-Date');
  const second = buildElevatedCommand('Get-Date');
  assert.notEqual(first, second);
  assert.match(first, /RemoteCmdElevated-[0-9a-f]{10}/);
  assert.match(first, /AMC-RemoteLink\\[0-9a-f]{10}/);
});

test('非 0 退出码把 stderr 写入 error', async () => {
  const result = await runRemote({
    target: 'home',
    command: 'exit 2',
    timeoutMs: 1000,
    elevated: false,
    run: async () => ({ code: 2, stdout: '', stderr: 'boom' }),
  });
  assert.equal(result.exitCode, 2);
  assert.equal(result.error, 'boom');
});

test('runRemote 过滤 SSH 的 Permanently added 无害提示，保留真实错误', async () => {
  const notice =
    "Warning: Permanently added '[203.0.113.10]:39924' (ED25519) to the list of known hosts.";
  const result = await runRemote({
    target: 'ubuntu-hk',
    command: 'exit 2',
    timeoutMs: 1000,
    elevated: false,
    run: async () => ({ code: 2, stdout: '', stderr: `${notice}\nboom` }),
  });
  assert.equal(result.exitCode, 2);
  assert.equal(result.stderr, 'boom');
  assert.equal(result.error, 'boom');
  assert.equal(stripSshNotices(notice), '');
});

test('runRemote 过滤 systemd-run 的 Running as unit 无害提示', async () => {
  const notice =
    'Running as unit: vkp-row-1225.service; invocation ID: 85538532e45b474e97da12597cc3b037';
  const result = await runRemote({
    target: 'ubuntu-hk',
    command: 'true',
    timeoutMs: 1000,
    elevated: false,
    run: async () => ({ code: 0, stdout: 'ok', stderr: `${notice}\n` }),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.error, null);
  assert.equal(result.stderr, '');
  assert.equal(stripSshNotices('cat: /etc/timezone: No such file or directory'), '');
});

test('runRemote 截断超长 stdout 与 stderr', async () => {
  const result = await runRemote({
    target: 'home',
    command: 'big',
    timeoutMs: 1000,
    elevated: false,
    outputLimit: 200,
    run: async () => ({ code: 1, stdout: 'x'.repeat(1000), stderr: 'y'.repeat(1000) }),
  });
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 200);
  assert.ok(Buffer.byteLength(result.stderr, 'utf8') <= 200);
});

test('runRemote 的 runner 抛非超时错误时原样回传', async () => {
  const runner: Runner = async () => {
    throw new Error('ssh: 连接被拒绝');
  };
  const result = await runRemote({
    target: 'home',
    command: 'x',
    timeoutMs: 1000,
    elevated: false,
    run: runner,
  });
  assert.equal(result.exitCode, -1);
  assert.equal(result.error, 'ssh: 连接被拒绝');
});

test('defaultRunner 在超时后拒绝并标记执行超时', async () => {
  await assert.rejects(
    defaultRunner(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], 100),
    /执行超时/,
  );
});

test('defaultRunner 在输出超过缓冲上限时给出明确错误', async () => {
  await assert.rejects(
    defaultRunner(
      process.execPath,
      ['-e', "process.stdout.write('x'.repeat(8 * 1024 * 1024))"],
      5000,
    ),
    /输出过大/,
  );
});

test('listTargets 跟随 Include（相对 ~/.ssh、~ 展开、glob、防循环、保留 Host 块）', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-include-'));
  const sshDir = path.join(base, '.ssh');
  const confDir = path.join(sshDir, 'conf.d');
  fs.mkdirSync(confDir, { recursive: true });
  fs.writeFileSync(
    path.join(sshDir, 'config'),
    [
      'Host base',
      '  HostName base.example.com',
      'Include extra.conf',
      'Include conf.d/*.conf',
      'Include ~/common.conf',
      'Include config',
      'Host saved',
      '  Include saved.conf',
      '  HostName saved.example.com',
      'Host after',
      '  HostName after.example.com',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(sshDir, 'extra.conf'),
    'Host extra\n  HostName extra.example.com',
    'utf8',
  );
  fs.writeFileSync(
    path.join(sshDir, 'saved.conf'),
    'Host nested\n  HostName nested.example.com',
    'utf8',
  );
  fs.writeFileSync(
    path.join(confDir, 'a.conf'),
    'Host fromglob\n  HostName glob.example.com',
    'utf8',
  );
  fs.writeFileSync(
    path.join(base, 'common.conf'),
    'Host common\n  HostName common.example.com',
    'utf8',
  );
  const previous = process.env.USERPROFILE;
  process.env.USERPROFILE = base;
  try {
    const targets = await listTargets();
    assert.deepEqual(targets, [
      { name: 'base', host: 'base.example.com' },
      { name: 'extra', host: 'extra.example.com' },
      { name: 'fromglob', host: 'glob.example.com' },
      { name: 'common', host: 'common.example.com' },
      { name: 'saved', host: 'saved.example.com' },
      { name: 'nested', host: 'nested.example.com' },
      { name: 'after', host: 'after.example.com' },
    ]);
  } finally {
    if (previous === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = previous;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('提权路径带截止时间、结束并删除计划任务、清理临时目录', () => {
  const command = buildElevatedCommand('Get-Date', { jobId: 'abc123', timeoutMs: 5000 });
  assert.match(command, /AddMilliseconds\(5000\)/);
  assert.match(command, /schtasks \/End \/TN 'RemoteCmdElevated-abc123'/);
  assert.match(command, /schtasks \/Delete \/TN 'RemoteCmdElevated-abc123' \/F/);
  assert.match(command, /Remove-Item -LiteralPath \$d -Recurse -Force/);
  assert.match(command, /超时（5 秒）/);
});

test('POSIX 目标的 ssh 命令不带 PowerShell 前缀', () => {
  assert.deepEqual(buildSshArgs({ target: 'agent', command: 'uname -s', shell: 'posix' }), [
    '-o',
    'BatchMode=yes',
    '--',
    'agent',
    'uname -s',
  ]);
});

test('runRemote 对 POSIX 目标原样传命令，提权直接拒绝', async () => {
  const calls: string[][] = [];
  const result = await runRemote({
    target: 'agent',
    command: 'uname -s',
    timeoutMs: 5000,
    elevated: false,
    shell: 'posix',
    run: async (_cmd, args) => {
      calls.push(args);
      return { code: 0, stdout: 'Linux', stderr: '' };
    },
  });
  assert.equal(result.stdout, 'Linux');
  assert.equal(calls[0][calls[0].length - 1], 'uname -s');

  const elevated = await runRemote({
    target: 'agent',
    command: 'uname -s',
    timeoutMs: 5000,
    elevated: true,
    shell: 'posix',
    run: async () => {
      throw new Error('不应执行');
    },
  });
  assert.equal(elevated.exitCode, -1);
  assert.match(elevated.error ?? '', /POSIX 目标不支持提权执行/);
});

test('listTargets 读取 Host 块里的 # amc-shell 标记', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-targets-'));
  const file = path.join(dir, 'config');
  fs.writeFileSync(
    file,
    [
      'Host agent 198.51.100.20',
      '  HostName 198.51.100.20',
      '  # amc-shell: posix',
      '',
      'Host home',
      '  HostName 203.0.113.10',
      '  # 注释里的其它内容不影响判断',
      '',
      'Host forced',
      '  HostName forced.example.com',
      '  # amc-shell = powershell',
    ].join('\n'),
    'utf8',
  );
  try {
    const targets = await listTargets(file);
    assert.deepEqual(
      targets.map((target) => [target.name, target.shell]),
      [
        ['agent', 'posix'],
        ['198.51.100.20', 'posix'],
        ['home', undefined],
        ['forced', 'powershell'],
      ],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('提权执行的 ssh 超时包含清理宽限，非提权保持原值', async () => {
  let elevatedTimeout = 0;
  await runRemote({
    target: 'host',
    command: 'Get-Date',
    timeoutMs: 5000,
    elevated: true,
    run: async (_cmd, _args, timeoutMs) => {
      elevatedTimeout = timeoutMs;
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(elevatedTimeout, 20_000);
  let plainTimeout = 0;
  await runRemote({
    target: 'host',
    command: 'Get-Date',
    timeoutMs: 5000,
    elevated: false,
    run: async (_cmd, _args, timeoutMs) => {
      plainTimeout = timeoutMs;
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(plainTimeout, 5000);
});
