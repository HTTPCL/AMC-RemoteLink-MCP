import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderDetail, renderQueue, sourceLabel } from '../web/view.js';
import type { ApprovalItem } from '../src/model/approval.js';

function item(kind: ApprovalItem['kind'], id = 'aaaabbbb'): ApprovalItem {
  return {
    id,
    kind,
    agent: 'Trae CN',
    target: 'agent',
    title: '示例',
    lines: [{ label: '命令', text: 'uname -s' }],
    elevated: false,
    createdAt: 0,
    timeoutSeconds: 10,
    timeoutAction: 'auto-allow',
    approvalStatus: 'approved',
    decisionEvents: [],
    executionStatus: 'succeeded',
    execution: {
      startedAt: 0,
      finishedAt: 1,
      exitCode: 0,
      output: 'ok',
      outputTruncated: false,
      error: null,
    },
  };
}

test('sourceLabel 把 kind 归到四个拆分后的服务', () => {
  assert.equal(sourceLabel('exec'), '远程执行');
  assert.equal(sourceLabel('exec_batch'), '远程执行');
  assert.equal(sourceLabel('read'), '远程执行');
  assert.equal(sourceLabel('write'), '远程执行');
  assert.equal(sourceLabel('upload'), '远程执行');
  assert.equal(sourceLabel('download'), '远程执行');
  assert.equal(sourceLabel('browser'), '浏览器');
  assert.equal(sourceLabel('agent'), '子代理');
  assert.equal(sourceLabel('bridge'), '文件桥');
  assert.equal(sourceLabel('mystery'), '未知');
});

test('renderDetail 的元信息里显示来源', () => {
  const html = renderDetail(item('bridge'));
  assert.match(html, /<dt>来源<\/dt><dd>文件桥<\/dd>/);
  assert.match(renderDetail(item('exec')), /<dt>来源<\/dt><dd>远程执行<\/dd>/);
});

test('renderQueue 的列表项带来源标签', () => {
  const html = renderQueue({ pending: [item('browser', 'ccccdddd')], history: [item('agent', 'eeeeffff')] });
  assert.match(html, /<span class="item-source">浏览器<\/span>/);
  assert.match(html, /<span class="item-source">子代理<\/span>/);
});
