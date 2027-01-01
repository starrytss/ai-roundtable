// API 連接：各家的要求格式、回應解析、錯誤說明、金鑰保管，以及訂閱與 API 分得清楚；全部對本機模擬服務測試
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { startFakeApi, GOOD } from './fake-api.mjs';
const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const { runApi, listModels, cleanKey, APIS } = require('../app/lib/api.js');
const { classify } = require('../app/lib/errors.js');
const { invocation, guarantee, needsAck, capabilities, levelOf, childEnv, KEY_ENV } = require('../app/lib/providers.js');
const { openStore, migrate } = require('../app/lib/store.js');
const { resolvePaths } = require('../app/lib/paths.js');
const { createEngine } = require('../app/lib/engine.js');
const { imageMode } = require('../app/lib/context.js');
const diagnose = require('../app/lib/diagnose.js');

const FAKE = path.join(here, 'fake-cli.mjs');
process.env.RT_FAKE_CLI = JSON.stringify({ claude: [process.execPath, FAKE, 'claude'], codex: [process.execPath, FAKE, 'codex'], agy: [process.execPath, FAKE, 'gemini'] });
process.env.RT_FAKE_RULES = '{}';
const xor = b => Buffer.from(b.map(x => x ^ 0x5a));
const fake = await startFakeApi();
process.env.RT_FAKE_API = fake.url;
test.after(() => fake.close());
const ai = (provider, x = {}) => ({ name: provider, provider, mode: 'auto', via: 'api', level: 'web', ...x });
const inv = (provider, x, o) => invocation(ai(provider, x), { workdir: '.', key: GOOD, ...o });
const last = () => fake.calls.at(-1);
const ALL = Object.keys(APIS);

function setup(tweak = () => {}, protector = { protect: xor, unprotect: xor }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-api-')); process.env.RT_FAKE_LOG = path.join(root, 'calls.jsonl');
  const paths = resolvePaths({ appDir: root, dataDir: path.join(root, 'data') }), store = openStore(paths, { protector });
  store.db.settings.lang = 'zh-TW'; tweak(store.db.settings, store);
  const p = store.db.projects[0]; p.chats.push({ id: 'chat000001', title: '', updated: 0, turns: [] });
  return { store, paths, engine: createEngine({ store }), pid: p.id, cid: 'chat000001', turn: () => p.chats[0].turns.at(-1), cli: () => fs.existsSync(process.env.RT_FAKE_LOG) ? fs.readFileSync(process.env.RT_FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse) : [] };
}

test('every provider: the key travels only in its header, the answer, search record, sources and usage come back', async () => {
  for (const p of ALL) {
    fake.rules[p] = 'ok';
    const ev = [], r = await runApi(inv(p), '測試問題', { onEvent: e => ev.push(e) }), c = last();
    assert.match(r.text, new RegExp(`^${p} API 第1輪的回答`), p); assert.ok(!r.text.includes('�'));
    assert.match(r.text, /來源：\n- \[來源頁\]\(https:\/\/example\.com\/cite\)/, p);
    assert.ok(r.events.some(e => e.kind === 'search' && e.query === '測試查詢'), p); assert.ok(r.usage.output_tokens > 0);
    assert.ok(!c.url.includes(GOOD) && !JSON.stringify(c.body).includes(GOOD), 'never in the address or body');
    assert.equal(c.prompt, '測試問題');
  }
  const h = fake.calls.find(c => c.provider === 'claude');
  assert.equal(h.headers['anthropic-version'], '2026-10-21'); assert.equal(h.body.model, 'claude-opus-5-6');
  for (const k of ['temperature', 'top_p', 'top_k', 'thinking', 'tool_choice']) assert.ok(!(k in h.body), k);
  for (const p of ['codex', 'grok', 'muse']) assert.equal(fake.calls.find(c => c.provider === p).body.store, false, 'asks the service not to keep the conversation');
});

test('text-only level sends no tools; images go along as image content', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-img-')), file = path.join(dir, 'a.png'); fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex'));
  for (const p of ALL) {
    await runApi(inv(p, { apiWeb: false }, { images: [{ path: file, mime: 'image/png' }] }), 'x');
    assert.equal(last().body.tools, undefined, p); assert.ok(JSON.stringify(last().body).includes('iVBORw0KGgo='), p);
    assert.equal(imageMode(ai(p)), 'direct');
  }
});

test('errors say what to do next and never contain the key', async () => {
  for (const p of ALL) {
    const e = await runApi(inv(p, {}, { key: 'sk-wrong-key-abcdefghijkl' }), 'x').catch(x => x), k = classify(e);
    assert.equal(k.kind, 'apikey', p + ' ' + e.message); assert.equal(k.action, 'settings'); assert.ok(!k.raw.includes('abcdefghijkl'), k.raw);
    for (const [rule, kind] of [['quota', 'quota'], ['billing', 'billing'], ['nomodel', 'model'], ['busy', 'server'], ['refusal', 'refusal']]) {
      fake.rules[p] = rule; assert.equal(classify(await runApi(inv(p), 'x').catch(x => x)).kind, p === 'gemini' && kind === 'billing' ? 'quota' : kind, `${p} ${rule}`);   // Gemini 的用量與餘額用同一句話，分不出來
    }
    fake.rules[p] = 'hang';
    assert.equal(classify(await runApi(inv(p), 'x', { timeoutMs: 150 }).catch(x => x)).kind, 'timeout');
    const ac = new AbortController(); setTimeout(() => ac.abort(), 50);
    assert.equal(classify(await runApi(inv(p), 'x', { signal: ac.signal }).catch(x => x)).kind, 'abort');
    fake.rules[p] = 'ok';
  }
  fake.rules.codex = 'cut'; assert.equal(classify(await runApi(inv('codex'), 'x').catch(x => x)).kind, 'network', 'a broken stream is not taken as a finished answer'); fake.rules.codex = 'ok';
});

test('Claude continues after a pause with the same content; Meta works without the store option; a cut-off answer is marked', async () => {
  fake.rules.claude = 'pause'; const r = await runApi(inv('claude'), 'x');
  assert.match(r.text, /回答/); assert.equal(last().body.messages[1].role, 'assistant'); assert.equal(last().body.messages[1].content[0].signature, 'sig'); assert.deepEqual(last().body.messages[1].content[1].input, { query: '測試查詢' });
  fake.rules.claude = 'long'; assert.match((await runApi(inv('claude'), 'x')).text, /長度上限/); fake.rules.claude = 'ok';
  fake.rules.muse = 'nostore'; await runApi(inv('muse'), 'x'); assert.equal(last().body.store, undefined); fake.rules.muse = 'ok';
});

test('model list keeps chat models only and doubles as a free key check', async () => {
  assert.deepEqual((await listModels('codex', GOOD)).map(m => m.id), ['gpt-6.3-astra']);
  assert.deepEqual((await listModels('gemini', GOOD)).map(m => m.id), ['gemini-3.8-flash']);
  assert.deepEqual((await listModels('muse', GOOD)).map(m => m.id), ['muse-spark-1.3']);
  await assert.rejects(listModels('claude', 'sk-wrong-key-abcdefghijkl'), e => classify(e).kind === 'apikey');
  assert.equal(cleanKey('  "sk-abcdefghijklmnop" \n'), 'sk-abcdefghijklmnop'); assert.equal(cleanKey('我的金鑰 sk-abc'), ''); assert.equal(cleanKey('short'), '');
});

test('API connection cannot reach files or commands, whatever level was set before', () => {
  for (const p of ALL) for (const level of ['web', 'read', 'write', 'exec']) {
    const a = ai(p, { level }); assert.equal(levelOf(a), 'web'); assert.equal(levelOf({ ...a, via: 'cli' }), level, 'switching back keeps the old level'); assert.equal(guarantee(a).level, 'enforced'); assert.equal(needsAck(a), false);
    assert.deepEqual([capabilities(a).files, capabilities(a).exec], ['no', 'no']);
  }
  assert.equal(levelOf({ provider: 'claude', mode: 'auto', level: 'write' }), 'write', 'the official program keeps its own level');
  assert.equal(levelOf(ai('claude', { mode: 'manual', level: 'write' })), 'write');
});

test('a mixed table: official program and API in one discussion; only API calls are counted as billed by usage', async () => {
  const s = setup((st, store) => { st.ais.chatgpt.via = 'api'; store.keys.set('codex', GOOD); });
  const req = { pid: s.pid, cid: s.cid, q: '問題', ids: ['claude', 'chatgpt'], mod: 'chatgpt', rounds: 2 }, pv = s.engine.preview(req);
  assert.equal(pv.problem, null); assert.deepEqual([pv.estimate.auto, pv.estimate.api], [5, 3]); assert.equal(pv.recipients.find(r => r.ai === 'chatgpt').via, 'api');
  await s.engine.start(req).done;
  assert.equal(s.turn().status, 'done'); assert.match(s.turn().summary, /codex API 第sum輪/);
  assert.deepEqual(s.cli().map(c => c.provider), ['claude', 'claude']);
  assert.deepEqual(s.turn().steps.map(x => x.via).sort(), ['api', 'api', 'api', 'cli', 'cli']);
  assert.match(fake.calls.filter(c => c.round === '2').at(-1).prompt, /claude 第1輪的回答/, 'the API AI reads the other answers');
  assert.match(last().prompt, /不要讀寫檔案/);
});

test('another round requires confirmation for the current API call count, including the moderator', async () => {
  const s = setup((st, store) => { st.ais.chatgpt.via = 'api'; store.keys.set('codex', GOOD); });
  const req = { pid: s.pid, cid: s.cid, q: '問題', ids: ['claude', 'chatgpt'], mod: 'chatgpt', rounds: 1 };
  await s.engine.start(req).done;
  const more = { pid: s.pid, cid: s.cid, turnId: s.turn().id };
  const n = fake.calls.length, steps = s.turn().steps.length;
  for (const confirmedApi of [undefined, 0, 1]) {
    assert.throws(() => s.engine.more({ ...more, confirmedApi }), e => e.code === 'confirm_api');
  }
  assert.deepEqual([s.turn().rounds, s.turn().steps.length, fake.calls.length], [1, steps, n]);
  await s.engine.more({ ...more, confirmedApi: 2 }).done;
  assert.deepEqual([s.turn().rounds, s.turn().steps.length, fake.calls.length], [2, steps + 3, n + 2]);
});

test('retrying a CLI answer also requires consent for the paid moderator, before any changes', async () => {
  const s = setup((st, store) => { st.ais.chatgpt.via = 'api'; store.keys.set('codex', GOOD); });
  process.env.RT_FAKE_RULES = JSON.stringify({ claude: 'fail' });
  try {
    await s.engine.start({ pid: s.pid, cid: s.cid, q: '重試', ids: ['claude', 'chatgpt'], mod: 'chatgpt', rounds: 1 }).done;
  } finally { process.env.RT_FAKE_RULES = '{}'; }
  const t = s.turn(), base = { pid: s.pid, cid: s.cid, turnId: t.id };
  const req = { ...base, stepIds: [t.steps.find(x => x.ai === 'claude').id] };
  const before = JSON.stringify(t), n = fake.calls.length, cli = s.cli().length;
  assert.throws(() => s.engine.retry(req), e => e.code === 'confirm_api' && e.estimate.total === 2 && e.estimate.api === 1 && e.estimate.summary === 1);
  assert.throws(() => s.engine.retry({ ...base, summary: true }), e => e.code === 'confirm_api' && e.estimate.total === 1);
  assert.throws(() => s.engine.analyze({ ...base, ai: 'chatgpt' }), e => e.code === 'confirm_api');
  assert.deepEqual([JSON.stringify(t), fake.calls.length, s.cli().length], [before, n, cli]);
  await s.engine.retry({ ...req, confirmedApi: 1 }).done;
  assert.deepEqual([t.status, fake.calls.length - n, s.cli().length - cli, last().round], ['done', 1, 1, 'sum']);
  await s.engine.analyze({ ...base, ai: 'chatgpt', confirmedApi: 1 }).done;
  assert.equal(fake.calls.length - n, 2);
});

test('a stopped turn blocks one-step actions and counts all pending calls once on retry', async () => {
  const s = setup((st, store) => { st.ais.chatgpt.via = 'api'; store.keys.set('codex', GOOD); });
  const t = { id: 'turn000001', q: '測試', mode: 'discuss', rounds: 2, ids: ['claude', 'chatgpt'], mod: 'chatgpt',
    status: 'stopped', stopped: true, steps: [
      { id: '1', kind: 'answer', ai: 'chatgpt', round: 1, status: 'ok', text: '成功' },
      { id: '2', kind: 'answer', ai: 'claude', round: 1, status: 'stopped' },
      { id: '3', kind: 'answer', ai: 'claude', round: 2, status: 'pending' },
      { id: '4', kind: 'answer', ai: 'chatgpt', round: 2, status: 'pending' },
      { id: '5', kind: 'summary', ai: 'chatgpt', status: 'pending' },
    ] };
  s.store.db.projects[0].chats[0].turns.push(t);
  const base = { pid: s.pid, cid: s.cid, turnId: t.id }, before = JSON.stringify(t), n = fake.calls.length;
  for (const fn of [() => s.engine.analyze({ ...base, ai: 'claude' }), () => s.engine.retry({ ...base, summary: true }), () => s.engine.more({ ...base, confirmedApi: 2 })]) {
    assert.throws(fn, e => e.code === 'resume_first');
  }
  const retry = { ...base, stepIds: ['2', '2'] };
  assert.throws(() => s.engine.retry({ ...retry, confirmedApi: 1 }), e => e.code === 'confirm_api' && e.estimate.api === 2 && e.estimate.total === 4);
  assert.throws(() => s.engine.resume(base), e => e.code === 'confirm_api' && e.estimate.api === 2 && e.estimate.total === 3);
  assert.deepEqual([JSON.stringify(t), fake.calls.length, s.cli().length], [before, n, 0]);
  await s.engine.retry({ ...retry, confirmedApi: 2 }).done;
  assert.deepEqual([fake.calls.length - n, s.cli().length, t.status], [2, 2, 'done']);
});

test('interrupted API answers and the pending moderator require consent together on resume', async () => {
  const s = setup((st, store) => { st.ais.chatgpt.via = 'api'; store.keys.set('codex', GOOD); });
  const t = { id: 'turn000001', q: '測試', mode: 'discuss', rounds: 1, ids: ['claude', 'chatgpt'], mod: 'chatgpt',
    status: 'interrupted', steps: [
      { id: '1', kind: 'answer', ai: 'claude', round: 1, status: 'ok', text: '成功' },
      { id: '2', kind: 'answer', ai: 'chatgpt', round: 1, status: 'interrupted' },
      { id: '3', kind: 'summary', ai: 'chatgpt', status: 'pending' },
    ] };
  s.store.db.projects[0].chats[0].turns.push(t);
  const req = { pid: s.pid, cid: s.cid, turnId: t.id }, before = JSON.stringify(t), n = fake.calls.length;
  assert.throws(() => s.engine.retry({ ...req, stepIds: ['2'] }), e => e.code === 'resume_first');
  assert.throws(() => s.engine.analyze({ ...req, ai: 'claude' }), e => e.code === 'resume_first');
  assert.throws(() => s.engine.resume(req), e => e.code === 'confirm' && e.estimate.api === 2 && e.estimate.total === 2);
  assert.throws(() => s.engine.resume({ ...req, resend: true }), e => e.code === 'confirm_api');
  assert.equal(JSON.stringify(t), before);
  await s.engine.resume({ ...req, resend: true, confirmedApi: 2 }).done;
  assert.deepEqual([fake.calls.length - n, s.cli().length, t.status], [2, 0, 'done']);
});

test('analysis on an API seat disables search even when normal answers can use the web', async () => {
  const s = setup((st, store) => {
    Object.assign(st.ais.chatgpt, { via: 'api', apiWeb: true });
    store.keys.set('codex', GOOD);
  });
  await s.engine.start({ pid: s.pid, cid: s.cid, q: '問題', ids: ['chatgpt'], rounds: 1 }).done;
  assert.ok(last().body.tools.length);
  await s.engine.analyze({ pid: s.pid, cid: s.cid, turnId: s.turn().id, ai: 'chatgpt', confirmedApi: 1 }).done;
  assert.equal(last().body.tools, undefined);
  assert.equal(s.store.db.settings.ais.chatgpt.apiWeb, true);
});

test('API without a key stops before anything is sent', () => {
  const s = setup(st => { st.ais.claude.via = 'api'; }), n = fake.calls.length;
  assert.throws(() => s.engine.start({ pid: s.pid, cid: s.cid, q: 'x', ids: ['claude', 'chatgpt'], rounds: 1 }), e => e.code === 'nokey' && e.ai === 'claude');
  assert.equal(fake.calls.length, n); assert.equal(s.cli().length, 0);
});

test('official programs use the signed-in account: API key variables on the computer are left out unless chosen', async () => {
  const old = { ...process.env }; for (const k of KEY_ENV.claude) delete process.env[k]; for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY']) process.env[k] = 'test-only';
  try {
    const s = setup(); await s.engine.start({ pid: s.pid, cid: s.cid, q: 'x', ids: ['claude', 'chatgpt'], mod: 'claude', rounds: 1 }).done;
    assert.ok(!s.cli().find(c => c.provider === 'claude').keyEnv.includes('ANTHROPIC_API_KEY'));
    assert.ok(!s.cli().find(c => c.provider === 'codex').keyEnv.some(k => /OPENAI|CODEX/.test(k)));
    const k = setup(st => { st.ais.claude.useEnvKey = true; }); await k.engine.start({ pid: k.pid, cid: k.cid, q: 'x', ids: ['claude'], rounds: 1 }).done;
    assert.ok(k.cli()[0].keyEnv.includes('ANTHROPIC_API_KEY'));
    const c = await diagnose.check('claude', { name: 'C', provider: 'claude', mode: 'auto' }); assert.deepEqual(c.ignoredEnv, ['ANTHROPIC_API_KEY']);
  } finally { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; Object.assign(process.env, old); }
  for (const [p, names] of Object.entries(KEY_ENV)) for (const n of names) assert.equal(childEnv({ provider: p }, {}, { [n.toLowerCase()]: 'x' })[n.toLowerCase()], undefined, 'Windows ignores case');
});

test('the check tells a plan from an API key by what the official program reports', () => {
  assert.equal(diagnose.accountOf('claude', '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'), 'plan');
  assert.equal(diagnose.accountOf('claude', '{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}'), 'api');
  assert.equal(diagnose.accountOf('claude', '{"loggedIn":true}'), null);
  assert.equal(diagnose.accountOf('codex', 'Logged in using ChatGPT'), 'plan'); assert.equal(diagnose.accountOf('codex', 'Logged in using an API key - sk-***'), 'api');
});

test('keys are encrypted in their own file and stay out of data, backups and exports', () => {
  const s = setup((st, store) => store.keys.set('claude', GOOD)), file = path.join(s.paths.dataDir, 'api-keys.enc');
  assert.ok(fs.existsSync(file)); s.store.backup('manual'); s.store.setEncryption(false); s.store.backup('manual');
  for (const f of fs.readdirSync(s.paths.dataDir, { recursive: true }).map(f => path.join(s.paths.dataDir, f)).filter(f => fs.statSync(f).isFile())) assert.ok(!fs.readFileSync(f).includes(GOOD), f);
  assert.ok(!s.store.exportData().includes(GOOD));
  const again = openStore(s.paths, { protector: { protect: xor, unprotect: xor } });
  assert.equal(again.keys.get('claude'), GOOD); assert.deepEqual([again.keys.view().claude.tail, again.keys.view().claude.key], ['abcd', undefined]);
  again.keys.remove('claude'); assert.ok(!fs.existsSync(file)); assert.equal(again.keys.get('claude'), '');
});

test('when this computer cannot encrypt, the key is kept in memory only', () => {
  const bad = () => { throw new Error('no dpapi'); }, s = setup((st, store) => store.keys.set('grok', GOOD), { protect: bad, unprotect: bad });
  assert.equal(s.store.keys.get('grok'), GOOD); assert.equal(s.store.keys.view().grok.saved, false); assert.ok(!fs.existsSync(path.join(s.paths.dataDir, 'api-keys.enc')));
});

test('older data keeps using the official programs after the update', () => {
  const { db } = migrate({ schema: 2, settings: { ais: { claude: { provider: 'claude', mode: 'auto', name: 'Claude', level: 'write' } } }, projects: [] });
  const a = db.settings.ais.claude; assert.notEqual(a.via, 'api'); assert.equal(levelOf(a), 'write'); assert.ok(!invocation(a, { workdir: '.' }).api);
});

test('local API: a wrong key is refused, a good one is saved, and the page never receives it', async () => {
  const { main } = require('../app/server.js'), dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-srvkey-'));
  const app = await main({ port: 0, dataDir, open: false, protector: { protect: xor, unprotect: xor }, exitOnQuit: false }), base = `http://127.0.0.1:${app.port}`;
  const token = (await (await fetch(base)).text()).match(/rt-token" content="([0-9a-f]+)"/)[1];
  const api = async (u, b) => (await fetch(base + u, { headers: { 'X-RT-Token': token }, ...(b ? { method: 'POST', body: JSON.stringify(b) } : {}) })).json();
  try {
    assert.match((await api('/api/keys/set', { provider: 'codex', key: 'sk-wrong-key-abcdefghijkl' })).error, /金鑰不能用/);
    assert.match((await api('/api/keys/set', { provider: 'custom', key: GOOD })).error, /不支援/);
    const r = await api('/api/keys/set', { provider: 'codex', key: GOOD }); assert.deepEqual(r.models.map(m => m.id), ['gpt-6.3-astra']); assert.ok(!JSON.stringify(r).includes(GOOD));
    await api('/api/settings', { ais: { chatgpt: { via: 'api', mode: 'auto' } } });
    const st = await api('/api/state'); assert.equal(st.settings.ais.chatgpt.via, 'api'); assert.equal(st.apiKeys.codex.tail, 'abcd'); assert.ok(!JSON.stringify(st).includes(GOOD));
    const t = await api('/api/setup/test', { id: 'chatgpt' }); assert.ok(t.ok, t.text); assert.equal(t.via, 'api');
    const c = (await api('/api/setup/check', {})).find(x => x.id === 'chatgpt'); assert.equal(c.status, 'ok'); assert.equal(c.account, 'api');
    await api('/api/keys/remove', { provider: 'codex' }); assert.equal((await api('/api/setup/check', {})).find(x => x.id === 'chatgpt').status, 'no_key');
  } finally { app.quit(); }
});
