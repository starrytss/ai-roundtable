// 連線診斷：分開判斷「未安裝／版本不相容／未登入／尚未測試／測試通過／額度不足／測試失敗」，已安裝不等於可用
const { spawn } = require('child_process');
const { PROVIDERS, invocation, resolveExe, isApi, childEnv, foundEnv } = require('./providers');
const { APIS, listModels } = require('./api');
const { call, decode } = require('./runner');
const { classify } = require('./errors');

function quick(exe, args, env, ms = 15000) {
  return new Promise(res => {
    let out = Buffer.alloc(0), p;
    try { p = spawn(exe, args, { windowsHide: true, shell: false, env }); } catch { return res({ ok: false, out: '' }); }
    const t = setTimeout(() => { try { p.kill(); } catch {} }, ms);
    p.stdout.on('data', d => out = Buffer.concat([out, d])); p.stderr.on('data', d => out = Buffer.concat([out, d]));
    p.on('error', () => { clearTimeout(t); res({ ok: false, out: '' }); });
    p.on('close', code => { clearTimeout(t); res({ ok: code === 0, out: decode(out).trim() }); });
    p.stdin.on('error', () => {}); p.stdin.end();   // 不給輸入，避免等待輸入的程式卡住
  });
}

const NEXT = {
  not_installed: '按「安裝」會開一個視窗，先顯示安裝程式的來源網址，確認後才下載執行；完成後按「重新檢查」。',
  incompatible: '這個 CLI 版本太舊，缺少本程式需要的安全參數。請更新後再測試。',
  not_logged_in: '按「登入」會開一個視窗，照指示登入後再按「測試」。',
  untested: '已安裝，但還沒確認能正常回答。按「測試」會送出一句很短的測試問題。',
  ok: '測試通過。',
  quota: '這個帳號目前用量已滿或被暫時限制，稍後再測試，或先改用其他 AI。',
  failed: '測試沒有通過，請看錯誤說明。',
  no_key: '按「設定金鑰」貼上你的 API 金鑰，再按「測試」。',
  manual: '手動貼上模式：提問時會請你把提示貼到它的網站，再把回覆貼回來。',
};

// 官方程式目前用哪一種身分：訂閱帳號（plan）、API 金鑰或雲端帳號（api），看不出來就不猜
function accountOf(provider, out, home = require('os').homedir()) {
  if (provider === 'claude') { try { const j = JSON.parse(out); if (j.loggedIn) return /api_key|helper|console/i.test(j.authMethod || '') || (j.apiProvider && j.apiProvider !== 'firstParty') ? 'api' : /claude\.ai|oauth/i.test(j.authMethod || '') ? 'plan' : null; } catch {} return null; }
  if (provider === 'codex') return /using ChatGPT/i.test(out) ? 'plan' : /using an API key/i.test(out) ? 'api' : null;
  if (provider === 'gemini') { try { return /"modelProvider"\s*:\s*"gemini"/.test(require('fs').readFileSync(require('path').join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')) ? 'api' : null; } catch { return null; } }
  return null;
}

async function check(id, ai, last, { key = '' } = {}) {
  const r = { id, name: ai.name, provider: ai.provider, mode: ai.mode, via: isApi(ai) ? 'api' : ai.mode === 'manual' ? 'manual' : 'cli', account: null, ignoredEnv: [], installed: false, path: '', version: '', loggedIn: null, compatible: null, missingFlags: [], last: last || null };
  if (ai.mode === 'manual') return { ...r, status: 'manual', next: NEXT.manual };
  const P = PROVIDERS[ai.provider], env = childEnv(ai);
  if (isApi(ai)) {
    Object.assign(r, { installed: true, api: APIS[ai.provider].name, account: 'api', last: last && last.via === 'api' ? last : null });
    if (!key) return { ...r, status: 'no_key', next: NEXT.no_key };
    return { ...r, ...fromLast(r.last) };
  }
  if (last && last.via === 'api') last = r.last = null;   // 改用官方程式後，API 的測試結果不算數
  r[ai.useEnvKey ? 'usedEnv' : 'ignoredEnv'] = foundEnv(ai);
  const exeName = ai.provider === 'custom' ? (String(ai.cmd).match(/^"[^"]+"|^\S+/) || [''])[0].replace(/"/g, '') : P.exe;
  const x = exeName && resolveExe(exeName);
  if (!x) return { ...r, status: 'not_installed', next: NEXT.not_installed, exe: exeName };
  Object.assign(r, { installed: true, path: x.path, exe: exeName });
  const v = await quick(x.exe, [...x.pre, '--version'], env); { const ls = v.out.split(/\r?\n/).filter(Boolean); r.version = (ls.find(l => !/^warning/i.test(l) && /\d+\.\d+/.test(l)) || ls[0] || '').slice(0, 80); }
  const needs = P?.setup?.needs || [];
  if (needs.length) {
    const h = await quick(x.exe, [...x.pre, ...(P.setup.help || ['--help'])], env);
    r.missingFlags = needs.filter(f => !h.out.includes(f)); r.compatible = h.out ? !r.missingFlags.length : null;
    if (r.compatible === false) return { ...r, status: 'incompatible', next: NEXT.incompatible };
  }
  if (P?.setup?.status) {
    const s = await quick(x.exe, [...x.pre, ...P.setup.status], env);
    r.account = accountOf(ai.provider, s.out);
    r.loggedIn = s.ok && !/not logged in|"loggedIn":\s*false/i.test(s.out) ? true : (/not logged in|"loggedIn":\s*false/i.test(s.out) ? false : null);
    if (r.loggedIn === false) return { ...r, status: 'not_logged_in', next: NEXT.not_logged_in };
  }
  if (!r.account) r.account = accountOf(ai.provider, '');
  return { ...r, ...fromLast(last) };
}

function fromLast(last) {
  if (!last) return { status: 'untested', next: NEXT.untested };
  const status = last.ok ? 'ok' : last.kind === 'quota' ? 'quota' : last.kind === 'login' ? 'not_logged_in' : last.kind === 'incompatible' ? 'incompatible' : 'failed';
  return { status, next: status === 'failed' ? last.text : NEXT[status] };
}

// 實際送一句短問題；用「只用文字回答」的權限，不讓它使用工具
async function test(ai, { workdir, lang, key = '' } = {}) {
  const t0 = Date.now(), via = isApi(ai) ? 'api' : 'cli';
  try {
    const inv = invocation({ ...ai, level: 'text', apiWeb: false }, { workdir, key, lang });
    if (inv.missingKey) throw Object.assign(new Error('沒有金鑰'), { code: 'API', kind: 'apikey' });
    if (inv.api) await listModels(ai.provider, key);   // 先用免費的模型清單確認金鑰，金鑰不對就不送出問題
    if (inv.missing) throw Object.assign(new Error('找不到程式 ' + inv.missing), { code: 'ENOENT' });
    const r = await call(inv, require('./context').promptsFor(lang).connectionTest, { cwd: workdir, timeoutMs: 120000 });
    return { ok: true, via, at: Date.now(), ms: Date.now() - t0, text: `連線成功（${Math.round((Date.now() - t0) / 1000)} 秒）：${r.text.slice(0, 40)}`, rateLimit: r.rateLimit || null };
  } catch (e) { const k = classify(e); return { ok: false, via, at: Date.now(), kind: k.kind, text: k.text, raw: k.raw, action: k.action }; }
}

module.exports = { check, test, accountOf, NEXT };
