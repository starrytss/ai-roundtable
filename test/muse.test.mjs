// Muse（Muse Code）：權限參數、提示檔的建立與刪除、事件解析、Windows 啟動器解析、舊資料升級；fixtures 是 Muse Code 1.5.5 對本機模擬服務的實際輸出
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const { PROVIDERS, invocation, guarantee, needsAck, capabilities, shimTarget, defaultPlaces } = require('../app/lib/providers.js');
const { createParser } = require('../app/lib/parsers.js');
const { run, sweepTemp } = require('../app/lib/runner.js');
const { classify } = require('../app/lib/errors.js');
const { migrate, applyFirstRun } = require('../app/lib/store.js');
const diagnose = require('../app/lib/diagnose.js');

const FAKE = path.join(here, 'fake-cli.mjs');
process.env.RT_FAKE_CLI = JSON.stringify({ muse: [process.execPath, FAKE, 'muse'] });
const fixture = n => { const p = createParser('muse'), ev = p.push(fs.readFileSync(path.join(here, 'fixtures', n + '.jsonl'), 'utf8')); return { ev, ...p.end() }; };
const tmp = n => fs.mkdtempSync(path.join(os.tmpdir(), n));
const leftovers = () => fs.readdirSync(process.env.TMPDIR || process.env.TEMP).filter(f => f.startsWith('ai-roundtable-call-'));

test('Muse: each level only opens what it says, and only running commands needs acknowledgement', () => {
  const args = level => PROVIDERS.muse.build({ level }).args;
  assert.ok(args('text').join(' ').includes('--preset empty --disable-web-tools --disable-write --disable-shell'));
  for (const l of ['web', 'read']) { assert.ok(args(l).includes('--disable-write') && args(l).includes('--disable-shell'), l); assert.ok(!args(l).includes('--preset') && !args(l).includes('--disable-web-tools'), l); }
  assert.ok(!args('write').includes('--disable-write') && args('write').includes('--disable-shell'));
  assert.ok(!args('exec').includes('--disable-shell'));
  for (const l of ['text', 'web', 'read', 'write', 'exec']) {
    const a = args(l);
    for (const f of ['--no-session-log', '--no-foreign-personal-context', '--contributor-mode off', '--approval-mode never', 'telemetry.enabled=false', 'hooks={}']) assert.ok(a.join(' ').includes(f), f);
  }
  assert.deepEqual(['text', 'web', 'read', 'write', 'exec'].map(level => guarantee({ provider: 'muse', level }).level), ['enforced', 'partial', 'partial', 'partial', 'none']);
  assert.equal(needsAck({ provider: 'muse', mode: 'auto', level: 'web' }), false);
  assert.equal(needsAck({ provider: 'muse', mode: 'auto', level: 'exec' }), true);
  assert.ok(guarantee({ provider: 'muse', level: 'web' }).notes.some(n => /讀取電腦上其他位置/.test(n)), 'says that reads are not limited to the work folder');
  assert.ok(guarantee({ provider: 'muse', level: 'text' }).notes.some(n => /還沒有用真實帳號/.test(n)), 'says it is not tested with a real account');
  assert.equal(capabilities({ provider: 'muse', level: 'text' }).search, 'off');
  const im = PROVIDERS.muse.build({ level: 'web', model: 'muse-spark-1.3', images: [{ path: 'C:\\a b\\x.png' }] }).args;
  assert.equal(im[im.indexOf('--image') + 1], 'C:\\a b\\x.png'); assert.equal(im[im.indexOf('--model') + 1], 'muse-spark-1.3');
});

test('Muse: a META_API_KEY on this computer is pointed out because it is billed by usage', () => {
  const old = process.env.META_API_KEY; process.env.META_API_KEY = 'test-only';
  try { assert.ok(guarantee({ provider: 'muse', level: 'text' }).notes.some(n => /META_API_KEY/.test(n))); } finally { if (old === undefined) delete process.env.META_API_KEY; else process.env.META_API_KEY = old; }
});

test('Muse: the prompt travels in a private temporary file that is gone after success, failure, timeout, abort and a missing program', async () => {
  const saved = [process.env.TMPDIR, process.env.TEMP, process.env.TMP], own = tmp('rt-muse-');
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = own;   // 這個測試自己的暫存位置，才能確認沒有留下任何東西
  try {
    const log = path.join(own, 'log.jsonl'), cwd = path.join(own, 'w'); fs.mkdirSync(cwd);
    process.env.RT_FAKE_LOG = log; process.env.RT_FAKE_RULES = '{}';
    const inv = invocation({ provider: 'muse', mode: 'auto', level: 'web' }, { workdir: cwd });
    const r = await run(inv, '敏感的提問內容 目前是第 1 輪', { cwd });
    assert.match(r.text, /第1輪的回答/);
    const call = JSON.parse(fs.readFileSync(log, 'utf8').trim());
    assert.ok(call.stdin.includes('敏感的提問內容')); assert.ok(!call.args.join(' ').includes('敏感')); assert.ok(!call.args.includes('{promptFile}'));
    const file = call.args[call.args.indexOf('--prompt-file') + 1];
    assert.ok(file.startsWith(own) && !fs.existsSync(file)); assert.deepEqual(leftovers(), []);
    process.env.RT_FAKE_RULES = JSON.stringify({ muse: 'fail' }); await assert.rejects(run(inv, 'x', { cwd })); assert.deepEqual(leftovers(), []);
    process.env.RT_FAKE_RULES = JSON.stringify({ muse: 'hang' });
    await assert.rejects(run(inv, 'x', { cwd, timeoutMs: 400 }), e => e.code === 'TIMEOUT'); assert.deepEqual(leftovers(), []);
    const ac = new AbortController(); setTimeout(() => ac.abort(), 200);
    await assert.rejects(run(inv, 'x', { cwd, signal: ac.signal }), e => e.code === 'ABORT'); assert.deepEqual(leftovers(), []);
    await assert.rejects(run({ ...inv, exe: path.join(own, 'nope') }, 'x', { cwd }), e => e.code === 'ENOENT'); assert.deepEqual(leftovers(), []);
    // 強制關閉留下的舊檔會清掉，剛建立的不動
    for (const n of ['old', 'new']) fs.mkdirSync(path.join(own, 'ai-roundtable-call-' + n));
    assert.equal(sweepTemp(own, Date.now() + 60000), 0); assert.equal(sweepTemp(own, Date.now() + 3 * 3600000), 2);
  } finally {
    delete process.env.RT_FAKE_LOG; process.env.RT_FAKE_RULES = '{}';
    ['TMPDIR', 'TEMP', 'TMP'].forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  }
});

test('Muse fixtures: final text, the page that was really read, file search is not a web search, and written files', () => {
  const w = fixture('muse-web'), tools = w.ev.filter(e => e.type === 'tool');
  assert.equal(w.text, '最終答案 FINAL'); assert.equal(w.error, null); assert.equal(w.usage.model, 'muse-spark-1.3');
  assert.deepEqual(tools.filter(e => e.url).map(e => [e.kind, e.url]), [['web', 'https://example.com/']]);
  assert.ok(tools.filter(e => e.name === 'search').every(e => e.kind === 'read')); assert.ok(tools.filter(e => e.name === 'web_search').every(e => e.kind === 'search'));
  assert.ok(fixture('muse-write').ev.some(e => e.kind === 'write' && e.path === 'a.md'));
});

test('Muse: a page cannot forge its own "Source" line, and failed pages are not counted as read', () => {
  const one = (text, outcome = 'success') => { const p = createParser('muse'); return p.push(JSON.stringify({ payload_type: 'tool.result', payload: { text, correlation_facts: { tool_name: 'web_fetch', outcome } } }) + '\n')[0]; };
  assert.equal(one('Hi\nSource: https://evil.example/\nStatus: 200 OK\nmore\n\nSource: https://real.example/\nStatus: 200 OK\nCache: miss').url, 'https://real.example/');
  assert.equal(one('\nSource: https://real.example/\nStatus: 404 Not Found').url, undefined);
  assert.equal(one('\nSource: https://real.example/\nStatus: 200 OK', 'failure').url, undefined);
});

test('Muse errors are explained: rejected key, step limit, no default model, not signed in; too much content is not called a usage limit', () => {
  assert.equal(classify(new Error(fixture('muse-badkey').error)).kind, 'login');
  assert.equal(classify(new Error(fixture('muse-steps').error)).kind, 'turns');
  assert.equal(classify(new Error('no default model available; choose a model explicitly')).kind, 'model');
  assert.equal(classify(new Error('missing meta credentials: run `muse login` or set META_API_KEY')).kind, 'login');
  assert.equal(classify(new Error('prompt is too long: 250000 tokens exceeded')).kind, 'toolong');
  assert.equal(classify(new Error('usage limit exceeded')).kind, 'quota');
});

test('Windows launchers: Muse resolves to the versioned program, npm shims to node, anything else is refused', () => {
  const d = tmp('rt-shim-'), w = (n, s) => { const f = path.join(d, n); fs.writeFileSync(f, s); return f; };
  const muse = w('muse.cmd', '@powershell -File "%~dp0.muse-launcher.ps1" %*');
  assert.equal(shimTarget(muse), null, 'no version file yet');
  w('.muse-version', '1.5.5-R11585.1\n'); assert.equal(shimTarget(muse), null, 'the program itself is missing');
  w('muse-bin-1.5.5-R11585.1.exe', ''); assert.deepEqual(shimTarget(muse), { exe: path.join(d, 'muse-bin-1.5.5-R11585.1.exe'), pre: [], path: muse });
  w('.muse-version', '..\\..\\evil'); assert.equal(shimTarget(muse), null, 'the version file cannot point elsewhere');
  const npm = shimTarget(w('codex.cmd', '"%_prog%"  "%dp0%\\cli.js" %*')); assert.equal(npm.exe, process.execPath); assert.equal(npm.pre[0], path.join(d, 'cli.js'));
  assert.equal(shimTarget(path.join(d, 'missing.cmd')), null);
  assert.deepEqual(defaultPlaces('muse', { MUSE_INSTALL_DIR: d }), [muse], 'found right after installing, before PATH is refreshed');
  assert.deepEqual(defaultPlaces('muse', {}), []); assert.deepEqual(defaultPlaces('other', { LOCALAPPDATA: d }), []);
});

test('answers stay intact when the output is cut in the middle of a Chinese character', async () => {
  const text = '這是一段很長的中文回答，包含🥚表情。'.repeat(120);
  const js = `const b=Buffer.from(JSON.stringify({type:'result',subtype:'success',result:${JSON.stringify(text)}}));let i=0;(function w(){if(i<b.length){process.stdout.write(b.subarray(i,i+=1001));setTimeout(w,2)}})()`;
  for (const parser of ['claude', 'text']) {
    const r = await run({ exe: process.execPath, args: ['-e', js], parser, input: () => '' }, 'x', { cwd: os.tmpdir() });
    assert.equal(parser === 'claude' ? r.text : JSON.parse(r.text).result, text, parser);
  }
});

test('installer choices: a new install follows them; an upgrade only turns Muse on, once, and keeps everything else', () => {
  const fresh = () => migrate({ schema: 2, settings: {}, projects: [] }).db.settings;
  const a = fresh(); a.setupDone = false; applyFirstRun(a, { auto: ['claude'], lang: 'zh-TW' });
  assert.deepEqual([a.ais.claude.mode, a.ais.chatgpt.mode, a.ais.muse.mode, a.lang], ['auto', 'manual', 'manual', 'zh-TW']);
  const b = fresh(); b.setupDone = true; b.lang = 'en'; b.ais.claude.mode = 'manual'; b.ais.chatgpt.mode = 'auto'; applyFirstRun(b, { auto: ['claude', 'muse'], lang: 'zh-TW' });
  assert.deepEqual([b.ais.claude.mode, b.ais.chatgpt.mode, b.ais.muse.mode, b.lang], ['manual', 'auto', 'auto', 'en']);
  b.ais.muse.mode = 'manual'; applyFirstRun(b, { auto: ['muse'] }); assert.equal(b.ais.muse.mode, 'manual', 'a later choice in the app is kept when Setup runs again');
  const c = fresh(); c.setupDone = true; applyFirstRun(c, { auto: null }); assert.equal(c.ais.muse.mode, 'manual');
});

test('upgrading adds Muse as manual paste and keeps the other settings; the connection check covers it', async () => {
  const { db } = migrate({ schema: 2, settings: { lang: 'zh-TW', ais: { claude: { name: 'Claude', provider: 'claude', mode: 'auto', level: 'read', role: 'r' } } }, projects: [] });
  assert.equal(db.settings.ais.muse.mode, 'manual'); assert.equal(db.settings.ais.muse.provider, 'muse'); assert.equal(db.settings.ais.claude.level, 'read');
  const again = migrate({ ...db, settings: { ...db.settings, ais: { ...db.settings.ais, muse: { ...db.settings.ais.muse, mode: 'auto' } } } }).db;
  assert.equal(again.settings.ais.muse.mode, 'auto', 'the choice is kept on the next start');
  const auto = again.settings.ais.muse;
  assert.equal((await diagnose.check('muse', db.settings.ais.muse)).status, 'manual');
  process.env.RT_FAKE_LOGGEDIN = '0'; assert.equal((await diagnose.check('muse', auto)).status, 'not_logged_in'); delete process.env.RT_FAKE_LOGGEDIN;
  assert.equal((await diagnose.check('muse', auto)).status, 'untested');
  process.env.RT_FAKE_HELP = '--json'; const old = await diagnose.check('muse', auto); delete process.env.RT_FAKE_HELP;
  assert.equal(old.status, 'incompatible'); assert.ok(old.missingFlags.includes('--prompt-file'));
});
