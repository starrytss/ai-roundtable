// 分析只使用本機模擬資料，不呼叫 AI 服務。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseAnalysis } = require('../app/lib/engine.js');
const { buildPayload, readSources } = require('../app/lib/context.js');
const { createParser } = require('../app/lib/parsers.js');

const answer = (ai, extra) => ({ id: ai, ai, round: 1, kind: 'answer', status: 'ok', text: 'Option A', ...extra });
const read = (url, extra) => ({ type: 'tool', phase: 'end', kind: 'web', url, ...extra });
const parse = (turn, data, names = {}) => parseAnalysis(JSON.stringify(data), turn, names);

test('agreement and disagreement need two distinct successful speakers, and claims cannot invent a speaker', () => {
  const turn = {
    ids: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
    steps: [
      answer('a'), answer('a', { round: 2 }), answer('b', { superseded: true }), answer('b', { status: 'error' }),
      answer('c', { status: 'error', superseded: true }), answer('c', { retryOf: 'old' }),
      answer('d', { userSkipped: true }), answer('e', { text: '  ' }), answer('f', { stale: true }),
      answer('g', { kind: 'summary' }), answer('h', { kind: 'analysis' }), answer('outside'),
    ],
  };
  const by = ['A', ' Alpha ', 'id:a', 'b', 'id:c', 'd', 'e', 'f', 'g', 'h', 'outside', 'invented', null];
  const result = parse(turn, {
    consensus: [null, { point: 'Shared', by }, { point: 'No quorum', by: ['a', 'Alpha', 'b'] }],
    disagreements: [
      { point: 'Timeline', positions: by.map(by => ({ by, stance: by === 'id:c' ? 'later' : 'now' })) },
      { point: 'Only one seat', positions: [{ by: 'a', stance: 'yes' }, { by: 'Alpha', stance: 'no' }, null] },
    ],
    claims: [null, { claim: 'A', by }, { claim: 'B', by: ['b'], status: 'supported' }],
  }, { a: 'Alpha', b: 'Beta', c: 'Gamma' });
  assert.deepEqual(result.consensus, [{ point: 'Shared', by: ['Alpha', 'Gamma'], reason: '' }]);
  assert.deepEqual(result.disagreements.map(d => d.positions.map(p => p.by)), [['Alpha', 'Gamma']]);
  assert.deepEqual(result.claims.map(c => c.by), [['Alpha', 'Gamma'], []]);
  assert.equal(result.claims[1].status, 'unverified');
  assert.match(result.claims[1].check, /找不到/);
  assert.equal(result.warnings.length, 2, 'one warning per issue, regardless of repeated bad entries');
});

test('same-name speakers must be identified by seat, including when one of them failed', () => {
  const turn = { ids: ['claude', 'seat1', 'seat2'], steps: [answer('claude'), answer('seat1'), answer('seat2', { status: 'error' })] };
  const names = { claude: 'Claude', seat1: 'Claude', seat2: 'Claude' };
  const data = {
    consensus: [{ point: 'Ambiguous', by: ['Claude', 'seat1'] }, { point: 'Identified', by: ['id:claude', 'seat1'] }],
    claims: [{ claim: 'Who?', by: ['Claude', 'id:seat2'] }],
  };
  const a = parse(turn, data, names);
  assert.deepEqual(a.consensus.map(x => x.by), [['Claude (claude)', 'Claude (seat1)']]);
  assert.deepEqual(a.claims[0].by, []);
  for (const lang of ['en', 'zh-TW']) {
    const p = buildPayload({ kind: 'analysis', turn: { ...turn, lang, q: 'Plan?' }, names, project: {}, chat: {}, ai: { provider: 'claude', mode: 'auto' }, aiId: 'claude' }).prompt;
    assert.match(p, /id:claude \| Claude/);
    assert.match(p, /id:seat1 \| Claude/);
    assert.doesNotMatch(p, /id:seat2/);
  }
});

test('a recorded URL preserves path case, slash, scheme and query. Failed, superseded, search and analysis events do not count', () => {
  const url = 'https://example.com/Item?x=One';
  const turn = { ids: ['a'], steps: [
    answer('a', { events: [read(url), read('https://example.com/failed', { error: true }), read('https://example.com/search', { kind: 'search' }),
      read('https://example.com/start', { phase: 'start' }), read('file:///x'), read('https://example.com/' + 'x'.repeat(480))] }),
    answer('a', { events: [read('https://example.com/old')], superseded: true }),
    answer('a', { kind: 'analysis', events: [read('https://example.com/analyst')] }),
  ] };
  const urls = [
    'https://EXAMPLE.com/Item?x=One#part', 'https://example.com/item?x=One', 'https://example.com/Item?x=one',
    'https://example.com/Item', 'http://example.com/Item?x=One', 'https://example.com/Item/?x=One', 'javascript:alert(1)',
  ];
  const a = parse(turn, { claims: urls.map(u => ({ claim: u, by: ['a'], sources: [u], status: 'supported' })) });
  assert.deepEqual(a.sources.map(x => x.url), [url]);
  assert.deepEqual(a.claims.map(c => c.status), ['supported', 'cited', 'cited', 'cited', 'cited', 'cited', 'unverified']);
  assert.deepEqual(a.claims.flatMap(c => c.readHits), [urls[0]]);
  assert.deepEqual(a.claims.at(-1).sources, []);
});

test('Claude URLs require a matching successful result even if calls finish out of order', () => {
  const p = createParser('claude');
  const call = id => ({ type: 'tool_use', name: 'WebFetch', id, input: { url: 'https://example.com/' + id } });
  const result = (id, error) => ({ type: 'tool_result', tool_use_id: id, is_error: error });
  const events = p.push(JSON.stringify({ type: 'assistant', message: { content: [call('a'), call('b'), call('c')] } }) + '\n');
  events.push(...p.push(JSON.stringify({ type: 'user', message: { content: [result('b'), result('unknown'), result('a', true)] } }) + '\n'));
  assert.deepEqual(readSources({ steps: [answer('claude', { events })] }).map(x => x.url), ['https://example.com/b']);
});

test('older Claude logs require one pending WebFetch and a successful result', () => {
  const url = 'https://example.com/read', start = read(url, { phase: 'start', name: 'WebFetch' });
  const end = { phase: 'end', error: false };
  const sources = (...events) => readSources({ steps: [answer('claude', { events })] }).map(x => x.url);
  assert.deepEqual(sources(start, end), [url]);
  assert.deepEqual(sources(start, { ...end, error: true }), []);
  assert.deepEqual(sources(start, start, end, end), []);
  assert.deepEqual(sources(start), []);
});
