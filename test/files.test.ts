import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_TEXT_BYTES,
  PREVIEW_LIMIT_BYTES,
  assertReadableText,
  assertWritableText,
  buildBatchLines,
  buildFileLines,
  buildReadCommand,
  buildReadCommandPosix,
  buildScpArgs,
  buildWriteCommand,
  buildWriteCommandPosix,
  defaultStdinRunner,
  downloadFile,
  formatBytes,
  readFileRemote,
  transfer,
  uploadFile,
  writeFileRemote,
} from '../src/remote/files.js';
import type { RemoteTarget } from '../src/targets.js';

const target: RemoteTarget = { name: 'home', host: 'home.example.com' };

test('upload：显示源、目标、是否覆盖、大小', () => {
  const lines = buildFileLines({
    kind: 'upload',
    src: 'E:\\build\\app.zip',
    dst: 'C:\\Users\\me\\app.zip',
    sizeBytes: 9000,
    overwrite: true,
  });
  assert.deepEqual(lines, [
    { label: '源路径', text: 'E:\\build\\app.zip' },
    { label: '目标路径', text: 'C:\\Users\\me\\app.zip' },
    { label: '覆盖', text: '是' },
    { label: '大小', text: '8.8 KiB' },
  ]);
});

test('download：显示远端源、本地目标、是否覆盖、大小', () => {
  const lines = buildFileLines({
    kind: 'download',
    src: 'C:\\logs\\app.log',
    dst: 'E:\\logs\\app.log',
    sizeBytes: 1024,
    overwrite: false,
  });
  assert.equal(lines[0].label, '源路径');
  assert.equal(lines[0].text, 'C:\\logs\\app.log');
  assert.equal(lines[1].label, '目标路径');
  assert.equal(lines[2].text, '否');
  assert.equal(lines[3].text, '1.0 KiB');
});

test('write：>4KB 内容只显示摘要与字节数', () => {
  const lines = buildFileLines({
    kind: 'write',
    dst: 'E:\\a.txt',
    sizeBytes: 9000,
    preview: 'line1',
  });
  const summary = lines.find((line) => line.label === '内容摘要');
  assert.ok(summary);
  assert.match(summary.text, /9000/);
  assert.equal(PREVIEW_LIMIT_BYTES, 4096);
  const preview = lines.find((line) => line.label === '内容预览');
  assert.equal(preview?.text, 'line1');
});

test('write：小内容显示完整预览', () => {
  const lines = buildFileLines({
    kind: 'write',
    dst: 'E:\\a.txt',
    sizeBytes: 12,
    preview: 'hello world\n',
  });
  assert.equal(lines.find((line) => line.label === '内容摘要'), undefined);
  assert.equal(lines.find((line) => line.label === '内容预览')?.text, 'hello world\n');
  assert.equal(lines.find((line) => line.label === '大小')?.text, '12 B');
});

test('read：显示路径与大小（大文件不显示哈希）', () => {
  const lines = buildFileLines({ kind: 'read', dst: 'C:\\data\\big.bin', sizeBytes: 5_000_000 });
  assert.deepEqual(lines, [
    { label: '目标路径', text: 'C:\\data\\big.bin' },
    { label: '大小', text: '4.8 MiB' },
  ]);
  assert.equal(lines.some((line) => /hash|哈希/i.test(line.label)), false);
});

test('buildBatchLines：每步产出"命令/预期结果"两行并标注步号', () => {
  const lines = buildBatchLines([
    { command: 'hostname', expect: 'example-host' },
    { command: 'whoami', expect: 'system' },
  ]);
  assert.equal(lines.length, 4);
  assert.deepEqual(lines[0], { label: '步骤 1 · 命令', text: 'hostname' });
  assert.deepEqual(lines[1], { label: '步骤 1 · 预期结果', text: 'example-host' });
  assert.match(lines[0].label, /步骤 1/);
  assert.match(lines[2].label, /步骤 2/);
});

test('buildBatchLines 对 20 步仍返回全部 40 行（绝不折叠）', () => {
  const steps = Array.from({ length: 20 }, (_, index) => ({
    command: `c${index}`,
    expect: `e${index}`,
  }));
  assert.equal(buildBatchLines(steps).length, 40);
});

test('formatBytes 输出人类可读单位', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KiB');
  assert.equal(formatBytes(5_000_000), '4.8 MiB');
  assert.equal(formatBytes(-5), '0 B');
});

test('buildScpArgs 上传/下载方向与 BatchMode', () => {
  assert.deepEqual(buildScpArgs(target, 'E:\\a.txt', 'C:\\a.txt', 'up'), [
    '-q',
    '-o',
    'BatchMode=yes',
    '--',
    'E:\\a.txt',
    'home:C:\\a.txt',
  ]);
  assert.deepEqual(buildScpArgs(target, 'C:\\a.txt', 'E:\\a.txt', 'down'), [
    '-q',
    '-o',
    'BatchMode=yes',
    '--',
    'home:E:\\a.txt',
    'C:\\a.txt',
  ]);
});

test('PowerShell 路径引用会转义单引号', () => {
  const readCommand = buildReadCommand("C:\\it's\\a.txt");
  assert.ok(
    readCommand.includes("Get-Content -Raw -LiteralPath 'C:\\it''s\\a.txt' -Encoding UTF8"),
  );
  assert.ok(readCommand.includes('[Console]::OpenStandardOutput()'));
  assert.ok(readCommand.includes('[Text.Encoding]::UTF8.GetBytes'));
  assert.ok(readCommand.includes('$null -ne $c'));
  const writeCommand = buildWriteCommand("C:\\it's\\a.txt");
  assert.ok(writeCommand.includes("[IO.File]::WriteAllText('C:\\it''s\\a.txt'"));
  assert.ok(writeCommand.includes('[Console]::OpenStandardInput()'));
  assert.ok(writeCommand.includes('[Text.Encoding]::UTF8.GetString'));
  assert.throws(() => buildReadCommand('a\nb'), /换行/);
  assert.throws(() => buildWriteCommand('a\nb'), /换行/);
  assert.throws(() => buildReadCommand('a\u0000b'), /NUL/);
});

test('assertWritableText 拒绝超过 1 MiB 的文本', () => {
  assert.doesNotThrow(() => assertWritableText('a'.repeat(MAX_TEXT_BYTES)));
  assert.throws(() => assertWritableText('a'.repeat(MAX_TEXT_BYTES + 1)), /1\.0 MiB/);
});

test('assertReadableText 拒绝二进制内容', () => {
  assert.doesNotThrow(() => assertReadableText('plain text'));
  assert.throws(() => assertReadableText('a\u0000b'), /二进制/);
});

test('transfer 使用注入 runner，透传超时', async () => {
  const calls: Array<{ args: string[]; timeoutMs: number }> = [];
  const result = await transfer(target, 'E:\\a.txt', 'C:\\a.txt', 'up', {
    timeoutMs: 1234,
    run: async (args, timeoutMs) => {
      calls.push({ args, timeoutMs });
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].timeoutMs, 1234);
  assert.equal(calls[0].args[0], '-q');
});

test('readFileRemote 成功返回文本，失败抛错，二进制抛错', async () => {
  const ok = await readFileRemote(target, 'C:\\a.txt', {
    run: async () => ({ code: 0, stdout: 'hello', stderr: '' }),
  });
  assert.equal(ok, 'hello');

  await assert.rejects(
    readFileRemote(target, 'C:\\a.txt', {
      run: async () => ({ code: 1, stdout: '', stderr: 'no such file' }),
    }),
    /读取失败.*no such file/,
  );

  await assert.rejects(
    readFileRemote(target, 'C:\\a.bin', {
      run: async () => ({ code: 0, stdout: 'a\u0000b', stderr: '' }),
    }),
    /二进制/,
  );
});

test('writeFileRemote 通过 stdin 写入并校验大小', async () => {
  const calls: Array<{ args: string[]; timeoutMs: number; stdin: string }> = [];
  await writeFileRemote(target, 'C:\\a.txt', 'hello', {
    run: async (cmd, args, timeoutMs, stdin) => {
      assert.equal(cmd, 'ssh');
      calls.push({ args, timeoutMs, stdin });
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].stdin, 'hello');
  assert.ok(calls[0].args.at(-1)?.includes('[Console]::OpenStandardInput()'));

  await assert.rejects(
    writeFileRemote(target, 'C:\\a.txt', 'a'.repeat(MAX_TEXT_BYTES + 1), {
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
    }),
    /1\.0 MiB/,
  );
});

test('upload 缺省覆盖/大小时显示未知', () => {
  const lines = buildFileLines({ kind: 'upload', src: 'a', dst: 'b' });
  assert.deepEqual(lines, [
    { label: '源路径', text: 'a' },
    { label: '目标路径', text: 'b' },
    { label: '覆盖', text: '未知' },
    { label: '大小', text: '未知' },
  ]);
});

test('write 预览超过 4096 字节时截断并标注', () => {
  const lines = buildFileLines({ kind: 'write', dst: 'a', preview: '中'.repeat(5000) });
  const summary = lines.find((line) => line.label === '内容摘要');
  assert.ok(summary);
  assert.match(summary.text, /截断/);
  const preview = lines.find((line) => line.label === '内容预览');
  assert.ok(preview);
  assert.ok(Buffer.byteLength(preview.text, 'utf8') <= PREVIEW_LIMIT_BYTES);
});

test('uploadFile 参数方向正确，失败时抛错', async () => {
  const calls: string[][] = [];
  await uploadFile(target, 'E:\\local.txt', 'C:\\remote.txt', {
    run: async (args) => {
      calls.push(args);
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.deepEqual(calls[0], [
    '-q',
    '-o',
    'BatchMode=yes',
    '--',
    'E:\\local.txt',
    'home:C:\\remote.txt',
  ]);

  await assert.rejects(
    uploadFile(target, 'E:\\local.txt', 'C:\\remote.txt', {
      run: async () => ({ code: 1, stdout: '', stderr: 'denied' }),
    }),
    /上传失败.*denied/,
  );
});

test('downloadFile 参数方向正确，失败时抛错', async () => {
  const calls: string[][] = [];
  await downloadFile(target, 'C:\\remote.txt', 'E:\\local.txt', {
    run: async (args) => {
      calls.push(args);
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.deepEqual(calls[0], [
    '-q',
    '-o',
    'BatchMode=yes',
    '--',
    'home:C:\\remote.txt',
    'E:\\local.txt',
  ]);

  await assert.rejects(
    downloadFile(target, 'C:\\remote.txt', 'E:\\local.txt', {
      run: async () => ({ code: 1, stdout: '', stderr: 'denied' }),
    }),
    /下载失败.*denied/,
  );
});

test('readFileRemote 超过 1 MiB 抛错', async () => {
  await assert.rejects(
    readFileRemote(target, 'C:\\big.txt', {
      run: async () => ({ code: 0, stdout: 'x'.repeat(MAX_TEXT_BYTES + 1), stderr: '' }),
    }),
    /超过 1\.0 MiB/,
  );
});

test('readFileRemote 对真实截断的大文件抛错（2 MiB / 多字节）', async () => {
  await assert.rejects(
    readFileRemote(target, 'C:\\big.txt', {
      run: async () => ({ code: 0, stdout: 'x'.repeat(2 * 1024 * 1024), stderr: '' }),
    }),
    /超过 1\.0 MiB/,
  );
  await assert.rejects(
    readFileRemote(target, 'C:\\big.txt', {
      run: async () => ({ code: 0, stdout: '中'.repeat(600_000), stderr: '' }),
    }),
    /超过 1\.0 MiB/,
  );
});

test('defaultStdinRunner 超时后返回执行超时', async () => {
  const result = await defaultStdinRunner(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 5000)'],
    50,
    '',
  );
  assert.equal(result.code, -1);
  assert.match(result.stderr, /执行超时/);
});

test('POSIX 读：cat -- 单引号转义，命令不带 PowerShell 前缀', async () => {
  assert.equal(buildReadCommandPosix('/home/me/a.txt'), "cat -- '/home/me/a.txt'");
  assert.equal(buildReadCommandPosix("/tmp/it's.txt"), "cat -- '/tmp/it'\\''s.txt'");
  assert.throws(() => buildReadCommandPosix('a\nb'), /换行/);

  const calls: string[][] = [];
  const text = await readFileRemote(target, '/home/me/a.txt', {
    shell: 'posix',
    run: async (_cmd, args) => {
      calls.push(args);
      return { code: 0, stdout: 'hello', stderr: '' };
    },
  });
  assert.equal(text, 'hello');
  assert.equal(calls[0].at(-1), "cat -- '/home/me/a.txt'");
});

test('POSIX 写：cat > 单引号转义，stdin 原样写入', async () => {
  assert.equal(buildWriteCommandPosix('/home/me/a.txt'), "cat > '/home/me/a.txt'");
  assert.throws(() => buildWriteCommandPosix('a\nb'), /换行/);

  const calls: Array<{ args: string[]; stdin: string }> = [];
  await writeFileRemote(target, '/home/me/a.txt', 'hello', {
    shell: 'posix',
    run: async (_cmd, args, _timeout, stdin) => {
      calls.push({ args, stdin });
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(calls[0].stdin, 'hello');
  assert.equal(calls[0].args.at(-1), "cat > '/home/me/a.txt'");
});
