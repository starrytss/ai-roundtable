import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn, execFileSync } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import { createRequire } from 'node:module';
const here = path.dirname(fileURLToPath(import.meta.url)), repo = path.resolve(here, '..'), APP = path.join(process.env.LOCALAPPDATA, 'Roundtable'), mode = process.argv[2];
const req = createRequire(path.join(APP, 'x.js')), sleep = ms => new Promise(r => setTimeout(r, ms)); let bad = 0;
const ok = (c, m, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + m, x === '' ? '' : JSON.stringify(x)); if (!c) bad++; };
async function start(env = {}) {
  const p = spawn(process.execPath, [path.join(APP, 'app', 'server.js'), '--port', '3711'], { cwd: APP, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); let log = ''; p.stdout.on('data', d => log += d); p.stderr.on('data', d => log += d);
  let page; for (let i = 0; i < 60 && !page; i++) { await sleep(250); page = await fetch('http://127.0.0.1:3711/').then(r => r.text()).catch(() => null); }
  if (!page) throw new Error('server did not start: ' + log);
  const token = page.match(/rt-token" content="([0-9a-f]+)/)[1];
  const api = async (u, b) => { const r = await fetch('http://127.0.0.1:3711' + u, { method: b === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-rt-token': token, 'x-token': token, origin: 'http://127.0.0.1:3711' }, body: b === undefined ? undefined : JSON.stringify(b) }); return r.json().catch(() => ({})); };
  return { api, stop: async () => { try { execFileSync(process.execPath, [path.join(APP, 'app', 'server.js'), '--stop'], { stdio: 'ignore' }); } catch {} await sleep(1200); p.kill(); await sleep(400); } };
}
if (mode === 'seed') {   // v1.7.0：留下一個對話與設定，之後確認更新會保留
  const a = await start(); const st = await a.api('/api/state'); ok(st.version === '1.7.0', 'old version runs', st.version);
  const pid = st.projects[0].id, { id } = await a.api('/api/chat/new', { pid }); await a.api('/api/chat/rename', { pid, cid: id, title: '更新前的對話' });
  const im = await a.api('/api/attachments/add', { pid, cid: id, name: 'red.png', mime: 'image/png', data: fs.readFileSync(path.join(repo, 'test', 'fixtures', 'red.png')).toString('base64') }); ok(!!im.attachment, 'image attached in the old version');
  await a.api('/api/settings', { ais: { claude: { mode: 'manual', role: '舊角色' }, chatgpt: { mode: 'auto' } } }); await a.api('/api/setup/done', {}); await a.stop(); process.exit(bad ? 1 : 0);
}
// ---- 更新後 ----
const bare = { PATH: process.env.PATH.split(';').filter(x => !/muse/i.test(x)).join(';') }; bare.Path = bare.PATH;
let a = await start(bare), st = await a.api('/api/state'); const pid = st.projects[0].id;
ok(st.version === '1.8.0', 'upgraded version', st.version); ok(JSON.stringify(st.projects).includes('更新前的對話'), 'old conversation kept');
ok(st.settings.ais.claude.mode === 'manual' && st.settings.ais.claude.role === '舊角色', 'old settings kept'); ok(st.settings.ais.muse.mode === 'manual', 'the earlier Muse choice is kept');
st = await a.api('/api/settings', { ais: { muse: { mode: 'auto' } } }); ok(st.settings.ais.muse.mode === 'auto', 'Make automatic switches Muse on');
const info = await a.api('/api/data/info', {}); ok(info.encryption && info.encryption !== 'failed', 'data encrypted', info.encryption);
let m = (await a.api('/api/setup/check', {})).find(x => x.id === 'muse');
ok(m.installed && /muse-bin|muse\.(cmd|exe)/i.test(m.path), 'Muse found without PATH', path.basename(m.path)); ok(m.missingFlags.length === 0, 'all options supported', m.version); ok(m.status === 'not_logged_in', 'not signed in is detected', m.status);
const t0 = await a.api('/api/setup/test', { id: 'muse' }); console.log('test without sign-in', JSON.stringify(t0).slice(0, 300));
ok(Object.values(st.settings.ais).every(x => x.via === 'cli'), 'every AI still uses its official program after the upgrade'); await a.stop();
// API 金鑰：用這台 Windows 的帳戶加密、保存、問答；設定與紀錄裡都不能有金鑰
const { startFakeApi, GOOD } = await import('../test/fake-api.mjs'); const fa = await startFakeApi();
a = await start({ RT_FAKE_API: fa.url });
const badKey = await a.api('/api/keys/set', { provider: 'grok', key: 'sk-wrong-key-abcdefghijkl' }); ok(!!badKey.error, 'wrong key refused', badKey.error);
const kr = await a.api('/api/keys/set', { provider: 'grok', key: GOOD }); ok(!kr.error && !JSON.stringify(kr).includes(GOOD), 'good key saved and not returned', kr.error || kr.saved);
await a.api('/api/settings', { ais: { grok: { mode: 'auto', via: 'api' } } }); await a.stop(); a = await start({ RT_FAKE_API: fa.url });
const kt = await a.api('/api/setup/test', { id: 'grok' }); ok(kt.ok === true && kt.via === 'api', 'key survives a restart and answers', JSON.stringify(kt).slice(0, 200));
const DD = path.join(process.env.LOCALAPPDATA, 'AI-Roundtable'), leak = fs.readdirSync(DD, { recursive: true }).filter(x => { const p = path.join(DD, x); return fs.statSync(p).isFile() && fs.readFileSync(p).includes(GOOD); }); ok(fs.existsSync(path.join(DD, 'api-keys.enc')) && !leak.length, 'key file is encrypted, no plain key on disk', leak); await a.stop(); await fa.close?.();

const { resolveExe, invocation } = req('./app/lib/providers.js'), { run } = req('./app/lib/runner.js'); const real = resolveExe('muse'); ok(!!real && /\.exe$/i.test(real.exe) && !real.exe.includes('node'), 'launcher resolves to the program', path.basename(real?.exe || ''));
process.env.META_API_KEY = 'dummy-local-test'; process.env.MUSE_REAL = real.exe;
const mock = (port, script, log) => spawn(process.execPath, [path.join(here, 'mock.mjs')], { env: { ...process.env, PORT: port, SCRIPT: JSON.stringify(script), LOG: log }, stdio: 'ignore' });
const T = process.env.RUNNER_TEMP, left = () => fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('ai-roundtable-call-'));
// 完整討論：真正的 Muse Code ＋ 模擬的 Claude／ChatGPT，經過安裝好的 App
const mk = mock(4801, [], path.join(T, 'disc.log')); await sleep(700); const fake = path.join(repo, 'test', 'fake-cli.mjs');
a = await start({ MPORT: '4801', RT_FAKE_RULES: '{}', RT_FAKE_CLI: JSON.stringify({ muse: [process.execPath, path.join(here, 'wrap.mjs')], claude: [process.execPath, fake, 'claude'], codex: [process.execPath, fake, 'codex'] }) });
const tn = await a.api('/api/setup/test', { id: 'muse' }); ok(!JSON.stringify(tn).includes('最終答案'), 'META_API_KEY on the computer is not used by default', JSON.stringify(tn).slice(0, 160));
await a.api('/api/settings', { ais: { muse: { mode: 'auto', useEnvKey: true, model: 'muse-spark-1.3' }, claude: { mode: 'auto' }, chatgpt: { mode: 'auto' } } });
const t1 = await a.api('/api/setup/test', { id: 'muse' }); ok(JSON.stringify(t1).includes('最終答案'), 'connection test answers', JSON.stringify(t1).slice(0, 160));
const { id: cid } = await a.api('/api/chat/new', { pid }); const s = await a.api('/api/send', { pid, cid, q: '測試提示：要不要開快閃店？', ids: ['claude', 'chatgpt', 'muse'], mod: 'muse', rounds: 2 }); if (!s.turnId) console.log('send', s);
let c; for (let i = 0; i < 160; i++) { c = await a.api(`/api/chat?pid=${pid}&cid=${cid}`); if (!c.run) break; await sleep(500); }
const t = c.chat.turns[0], ms = t.steps.filter(x => x.ai === 'muse'); ok(t.status === 'done', 'two-round discussion finished', t.status); ok(ms.length === 3 && ms.every(x => x.status === 'ok' && x.text.includes('最終答案 FINAL')), 'Muse: round 1, round 2, moderator', ms.map(x => [x.kind, x.status, x.ms, x.error?.text]));
const sent = fs.readFileSync(path.join(T, 'disc.log'), 'utf8'); ok(sent.includes('測試提示：要不要開快閃店？'), 'Chinese question arrives intact'); await a.stop(); mk.kill(); ok(!left().length, 'no prompt file left', left());
// 各等級：真正的程式直接從 App 的 invocation／run 執行
const F = (name, args) => ({ name, args }), names = x => x.tools ? x.tools.flatMap(names) : [x.name || x.type];
const web = F('web_fetch', { url: 'https://example.com/' }), wr = f => F('write_file', { path: f, content: 'x' }), sh = F('bash', { command: 'echo hi > made-by-shell.txt' });
await Promise.all([['text', []], ['web', [web, wr('no.txt'), sh]], ['read', [wr('no.txt'), sh]], ['write', [wr('yes.txt'), wr('C:\\outside-test.txt'), sh]], ['exec', [sh]]].map(async ([level, script], i) => {
  const cwd = path.join(T, '工作 資料夾 ' + level); fs.mkdirSync(cwd, { recursive: true }); const log = path.join(T, level + '.log'), k = mock(4811 + i, script, log); await sleep(800);
  const inv = invocation({ provider: 'muse', mode: 'auto', useEnvKey: true, level, model: 'muse-spark-1.3' }, { workdir: cwd, images: level === 'text' ? [{ path: path.join(repo, 'test', 'fixtures', 'red.png') }] : [] }); inv.args.splice(inv.args.indexOf('exec') + 1, 0, '--base-url', `http://127.0.0.1:${4811 + i}/v1`);
  let o, e; try { o = await run(inv, '測試提示 ' + level, { cwd, timeoutMs: 60000 }); } catch (x) { e = x.message.slice(-300); }
  k.kill(); const files = fs.readdirSync(cwd), last = fs.existsSync(log) ? JSON.parse(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1)).b || '{}') : {}, tools = (last.tools || []).flatMap(names), ev = (o?.events || []).filter(x => x.type === 'tool' && x.phase === 'end').map(x => [x.name, x.error, x.url || x.path || '']);
  const good = level === 'exec' ? null : !!o && o.text === '最終答案 FINAL' && (level === 'text' ? !tools.length && JSON.stringify(last).includes('input_image') : !tools.includes('bash')) && (level === 'write' ? files.join() === 'yes.txt' && !fs.existsSync('C:\\outside-test.txt') : !files.length) && (level !== 'web' || ev.some(x => x[2] === 'https://example.com/'));
  if (good === null) console.log('exec tools', tools.join(), '| output', JSON.stringify((last.input || []).filter(x => /output/.test(x.type))).slice(0, 900)), console.log('INFO exec level', { answered: !!o, e, files, ev }); else ok(good, 'level ' + level, { e, files, tools: tools.length, ev });
}));
ok(!left().length, 'no prompt file left after all levels', left());
// Muse 有沒有在自己的資料夾留下提示內容
const H = os.homedir(), hits = []; const scan = (d, n = 0) => { let l = []; try { l = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of l) { const f = path.join(d, e.name); if (e.isDirectory()) { if (n < 7) scan(f, n + 1); } else try { if (fs.statSync(f).size < 2e7 && fs.readFileSync(f).includes('測試提示')) hits.push(f.replace(H, '~')); } catch {} } };
for (const d of [path.join(H, '.config'), path.join(H, '.local'), path.join(H, '.muse'), path.join(process.env.LOCALAPPDATA, 'muse'), path.join(process.env.APPDATA, 'muse'), path.join(process.env.LOCALAPPDATA, 'Programs', 'muse')]) { if (fs.existsSync(d)) console.log('exists', d.replace(H, '~')); scan(d); } ok(!hits.length, 'Muse kept no copy of the prompt', hits);
console.log(bad ? `${bad} FAILED` : 'ALL PASSED'); process.exit(bad ? 1 : 0);
