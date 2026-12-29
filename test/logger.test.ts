import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createLogger,
  formatLocalTime,
  listLogFiles,
  nullLogger,
  parseLogLevel,
  tailLines,
  type LogLevel,
} from '../src/log/logger.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'amc-log-'));
}

test('parseLogLevel 只接受四个级别', () => {
  assert.equal(parseLogLevel('debug'), 'debug');
  assert.equal(parseLogLevel('WARN'), null);
  assert.equal(parseLogLevel('verbose'), null);
  assert.equal(parseLogLevel(undefined), null);
});

test('formatLocalTime 输出带时区偏移的 ISO 风格时间', () => {
  const text = formatLocalTime(new Date(2026, 0, 2, 3, 4, 5, 6));
  assert.match(text, /^2026-01-02T03:04:05\.006[+-]\d{2}:\d{2}$/);
});

test('按级别过滤并写入自己角色的当日文件', () => {
  const dir = tempDir();
  const log = createLogger({ dir, role: 'mcp', level: 'warn' });
  log.debug('marker-debug');
  log.info('marker-info');
  log.warn('marker-warn');
  log.error('marker-error');
  const text = fs.readFileSync(log.currentFile(), 'utf8');
  assert.equal(text.includes('marker-debug'), false);
  assert.equal(text.includes('marker-info'), false);
  assert.equal(text.includes('marker-warn'), true);
  assert.equal(text.includes('marker-error'), true);
  assert.match(path.basename(log.currentFile()), /^mcp-\d{8}\.log$/);
  assert.ok(text.includes(`[${process.pid}]`));
});

test('级别回调热更新后立即生效', () => {
  const dir = tempDir();
  let level: LogLevel = 'error';
  const log = createLogger({ dir, role: 'mcp', level: () => level });
  log.warn('marker-warn');
  level = 'debug';
  log.debug('marker-debug');
  const text = fs.readFileSync(log.currentFile(), 'utf8');
  assert.equal(text.includes('marker-warn'), false);
  assert.equal(text.includes('marker-debug'), true);
});

test('跨天切换文件并按 maxFiles 淘汰旧文件', () => {
  const dir = tempDir();
  let now = new Date(2026, 0, 1, 10, 0, 0);
  const log = createLogger({
    dir,
    role: 'daemon',
    level: 'info',
    maxFiles: 2,
    now: () => now,
  });
  log.info('day1');
  now = new Date(2026, 0, 2, 10, 0, 0);
  log.info('day2');
  now = new Date(2026, 0, 3, 10, 0, 0);
  log.info('day3');
  const files = listLogFiles(dir, 'daemon').map((file) => path.basename(file.path));
  assert.deepEqual(files.sort(), ['daemon-20260102.log', 'daemon-20260103.log']);
});

test('循环引用与超长字符串不会抛错', () => {
  const dir = tempDir();
  const log = createLogger({ dir, role: 'cli', level: 'debug' });
  const circular: Record<string, unknown> = { name: 'x' };
  circular.self = circular;
  circular.big = 'a'.repeat(50_000);
  assert.doesNotThrow(() => log.info('circular', circular));
  const text = fs.readFileSync(log.currentFile(), 'utf8');
  assert.ok(text.includes('[Circular]'));
  assert.ok(text.includes('…(50000)'));
  assert.ok(text.length < 10_000);
});

test('目录不可写时静默失败且不影响调用方', () => {
  const dir = tempDir();
  const blocker = path.join(dir, 'blocked');
  fs.writeFileSync(blocker, 'not a directory');
  const log = createLogger({ dir: blocker, role: 'mcp' });
  assert.doesNotThrow(() => log.error('should not throw', new Error('boom')));
});

test('tailLines 返回末尾若干行并忽略结尾换行', () => {
  const dir = tempDir();
  const file = path.join(dir, 'a.log');
  fs.writeFileSync(file, 'l1\nl2\nl3\n', 'utf8');
  assert.deepEqual(tailLines(file, 2), ['l2', 'l3']);
  assert.deepEqual(tailLines(file, 100), ['l1', 'l2', 'l3']);
  assert.deepEqual(tailLines(path.join(dir, 'missing.log'), 2), []);
});

test('listLogFiles 按角色过滤且最新在前', () => {
  const dir = tempDir();
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'mcp-20260101.log'), 'a');
  fs.writeFileSync(path.join(logs, 'daemon-20260102.log'), 'b');
  const past = new Date(2020, 0, 1);
  fs.utimesSync(path.join(logs, 'mcp-20260101.log'), past, past);
  assert.equal(listLogFiles(dir).length, 2);
  const onlyMcp = listLogFiles(dir, 'mcp');
  assert.equal(onlyMcp.length, 1);
  assert.ok(onlyMcp[0].path.endsWith('mcp-20260101.log'));
  assert.ok(listLogFiles(dir)[0].path.endsWith('daemon-20260102.log'));
});

test('nullLogger 不产生副作用', () => {
  assert.doesNotThrow(() => {
    nullLogger.debug('a');
    nullLogger.info('b');
    nullLogger.warn('c');
    nullLogger.error('d');
  });
  assert.equal(nullLogger.currentFile(), '');
});
