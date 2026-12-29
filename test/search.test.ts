import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ApprovalItem, ApprovalItemSummary } from '../src/model/approval.js';
import { parseSearchTerms, searchItems, searchWithSnippets } from '../src/daemon/search.js';
import {
  filterItems,
  highlightHtml,
  itemMatches,
  matchSnippet,
  parseSearchTerms as parseClientTerms,
} from '../web/search.js';
import { renderQueue } from '../web/view.js';

function sampleItem(overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    id: '01234567-89ab-cdef-0123-456789abcdef',
    kind: 'exec',
    agent: 'opencode',
    target: 'home',
    title: 'home：Get-ChildItem C:\\logs',
    lines: [
      { label: '命令', text: 'Get-ChildItem C:\\logs' },
      { label: '预期结果', text: '列出日志目录' },
    ],
    elevated: false,
    createdAt: 1_760_000_000_000,
    timeoutSeconds: 60,
    timeoutAction: 'auto-deny',
    approvalStatus: 'approved',
    decisionEvents: [],
    executionStatus: 'succeeded',
    execution: {
      startedAt: 1,
      finishedAt: 2,
      exitCode: 0,
      output: 'app.log 2026-12-24 ERROR disk full',
      outputTruncated: false,
      error: null,
    },
    ...overrides,
  };
}

function summary(item: ApprovalItem): ApprovalItemSummary {
  const { output: _output, ...execution } = item.execution;
  return { ...item, execution };
}

test('parseSearchTerms 支持多词 AND、短语与 - 排除（前后端规则一致）', () => {
  const query = '  "disk full" ERROR -app.log  ';
  const expected = { include: ['disk full', 'error'], exclude: ['app.log'] };
  assert.deepEqual(parseSearchTerms(query), expected);
  assert.deepEqual(parseClientTerms(query), expected);
  assert.deepEqual(parseSearchTerms(''), { include: [], exclude: [] });
  assert.deepEqual(parseClientTerms('   '), { include: [], exclude: [] });
});

test('parseSearchTerms 限制查询长度与词数，避免过长输入', () => {
  const long = Array.from({ length: 40 }, (_, i) => `w${i}`).join(' ');
  const parsed = parseSearchTerms(long);
  assert.equal(parsed.include.length, 12);
  assert.equal(parseSearchTerms('a'.repeat(500)).include[0].length, 200);
});

test('searchItems 可搜输出、命令、标题、目标、中文状态与错误', () => {
  const a = sampleItem();
  const b = sampleItem({
    id: '22222222-2222-2222-2222-222222222222',
    title: 'agent：rm -rf /tmp/build',
    lines: [
      { label: '命令', text: 'rm -rf /tmp/build' },
      { label: '预期结果', text: '清理构建目录' },
    ],
    kind: 'read',
    target: 'agent',
    agent: 'claude-code',
    approvalStatus: 'denied',
    executionStatus: 'skipped',
    execution: {
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      output: null,
      outputTruncated: false,
      error: 'permission denied',
    },
  });
  const items = [a, b];

  assert.deepEqual(searchItems(items, 'disk full'), [a.id]);
  assert.deepEqual(searchItems(items, 'Get-ChildItem'), [a.id]);
  assert.deepEqual(searchItems(items, '用户拒绝'), [b.id]);
  assert.deepEqual(searchItems(items, 'permission denied'), [b.id]);
  assert.deepEqual(searchItems(items, 'CLAUDE-CODE 远程执行'), [b.id]);
  assert.deepEqual(searchItems(items, 'ERROR -app.log'), []);
  assert.deepEqual(searchItems(items, 'ERROR -claude-code'), [a.id]);
  assert.deepEqual(searchItems(items, ' '), []);
});

test('searchItems 返回条数受 limit 限制', () => {
  const items = Array.from({ length: 5 }, (_, i) =>
    sampleItem({ id: `id-${i}`, title: `common-${i}` }),
  );
  assert.equal(searchItems(items, 'common', 3).length, 3);
});

test('前端 filterItems 结合服务端 matchIds 覆盖 summary 缺失的输出', () => {
  const a = summary(sampleItem());
  const b = summary(
    sampleItem({
      id: '22222222-2222-2222-2222-222222222222',
      title: '其他任务',
      lines: [{ label: '命令', text: 'whoami' }],
    }),
  );
  const terms = parseClientTerms('disk full');
  assert.equal(itemMatches(a, terms), false);
  assert.deepEqual(filterItems([a, b], terms), []);
  assert.deepEqual(filterItems([a, b], terms, new Set([a.id])), [a]);
  assert.deepEqual(filterItems([a, b], parseClientTerms('')), [a, b]);
});

test('highlightHtml 高亮命中并安全转义 HTML', () => {
  assert.equal(
    highlightHtml('<script>error</script>', ['error']),
    '&lt;script&gt;<mark class="hit">error</mark>&lt;/script&gt;',
  );
  assert.equal(highlightHtml('hello', []), 'hello');
  assert.equal(highlightHtml('HELLO World', ['hello']), '<mark class="hit">HELLO</mark> World');
});

test('matchSnippet 给出命中上下文，支持短语与多词', () => {
  const phrase = matchSnippet(sampleItem(), parseClientTerms('"disk full"'));
  assert.match(phrase, /ERROR <mark class="hit">disk full<\/mark>/);

  const multi = matchSnippet(sampleItem(), parseClientTerms('ERROR disk'));
  assert.match(multi, /<mark class="hit">ERROR<\/mark>/);
  assert.match(multi, /<mark class="hit">disk<\/mark>/);
});

test('searchWithSnippets 返回输出中的命中摘要', () => {
  const a = sampleItem();
  const b = sampleItem({ id: 'other-id', title: '无关任务', lines: [], execution: { ...a.execution, output: null } });
  const result = searchWithSnippets([a, b], 'disk full');
  assert.deepEqual(result.ids, [a.id]);
  assert.match(result.snippets[a.id], /ERROR disk full/);
  assert.equal(result.snippets[b.id], undefined);
});

test('renderQueue 搜索时过滤、计数并高亮标题/命中片段', () => {
  const a = summary(sampleItem());
  const b = summary(
    sampleItem({
      id: '22222222-2222-2222-2222-222222222222',
      title: 'agent：whoami',
      lines: [{ label: '命令', text: 'whoami' }],
    }),
  );

  const filtered = renderQueue({ pending: [a], history: [b] }, { query: 'Get-ChildItem' });
  assert.match(filtered, /待审批 <span class="count">1<span class="count-total"> \/ 1<\/span>/);
  assert.match(filtered, /历史 <span class="count">0<span class="count-total"> \/ 1<\/span>/);
  assert.match(filtered, /没有匹配的历史条目/);
  assert.match(filtered, /<mark class="hit">Get-ChildItem<\/mark>/);
  assert.ok(!filtered.includes('whoami'));

  const byOutput = renderQueue(
    { pending: [], history: [a, b] },
    {
      query: 'disk full',
      matchIds: new Set([a.id]),
      snippets: { [a.id]: '…app.log 2026-12-24 ERROR disk full' },
    },
  );
  assert.match(byOutput, /class="item-match">/);
  assert.match(byOutput, /<mark class="hit">disk<\/mark>/);
  assert.ok(!byOutput.includes('22222222-2222-2222-2222-222222222222'));
});
