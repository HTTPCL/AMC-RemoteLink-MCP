import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { main } from '../src/index.js';
import { dataDir } from '../src/config/paths.js';

test('main 对 --help 返回 0', async () => {
  assert.equal(await main(['--help']), 0);
});
test('dataDir 指向 AMC-RemoteLink-MCP', () => {
  assert.match(dataDir(), /AMC-RemoteLink-MCP/);
});
test('dataDir 在 LOCALAPPDATA 缺失时仍返回绝对路径', () => {
  const previous = process.env.LOCALAPPDATA;
  delete process.env.LOCALAPPDATA;
  try {
    const dir = dataDir();
    assert.equal(path.isAbsolute(dir), true);
    assert.match(dir, /AMC-RemoteLink-MCP$/);
  } finally {
    if (previous !== undefined) {
      process.env.LOCALAPPDATA = previous;
    }
  }
});
