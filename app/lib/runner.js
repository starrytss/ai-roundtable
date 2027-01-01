// 執行一次 CLI：不經過 shell、提示走標準輸入、逾時與中止會結束整個程序樹
const fs = require('fs'), os = require('os'), path = require('path');
const { spawn, execFile } = require('child_process');
const { createParser } = require('./parsers');
const { runApi } = require('./api');

const decode = b => { const u = b.toString('utf8'); if (!u.includes('�')) return u; try { return new TextDecoder('big5').decode(b); } catch { return u; } };
// 串流輸出：只在換行處切開再解碼。中文一個字有 3 個位元組，直接解碼每一塊會把切在中間的字變成亂碼
function lineDecoder() {
  let rest = Buffer.alloc(0);
  return {
    push(d) { const b = rest.length ? Buffer.concat([rest, d]) : d, i = b.lastIndexOf(10); rest = b.subarray(i + 1); return i < 0 ? '' : decode(b.subarray(0, i + 1)); },
    end() { const s = decode(rest); rest = Buffer.alloc(0); return s; },
  };
}
// 只能從檔案讀提示的 CLI：放在這個帳號專用的暫存資料夾，呼叫結束就整個刪除
const TMP = 'ai-roundtable-call-';
function makeTemp(prompt) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), TMP)), file = path.join(dir, 'prompt.txt');
  fs.writeFileSync(file, prompt, { mode: 0o600 });
  return { dir, file };
}
const dropTemp = t => { if (t) try { fs.rmSync(t.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {} };
// 程式被強制關閉時可能留下的提示檔，下次開啟時清掉；兩小時內的不動，可能還在使用
function sweepTemp(dir = os.tmpdir(), now = Date.now()) {
  let n = 0; try { for (const f of fs.readdirSync(dir)) if (f.startsWith(TMP) && now - fs.statSync(path.join(dir, f)).mtimeMs > 7200000) { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); n++; } } catch {}
  return n;
}
function killTree(p) {
  if (!p || p.exitCode !== null) return;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else p.kill('SIGKILL');
}
// 錯誤訊息裡如果夾帶了提示原文，只留前面的說明，避免把對話內容寫進錯誤紀錄
function scrub(msg, prompt) {
  let m = String(msg || '');
  for (const probe of [prompt.slice(0, 40), prompt.slice(-40)]) {
    if (probe.length >= 20) { const i = m.indexOf(probe); if (i >= 0) m = m.slice(0, i) + '…（已移除提示內容）'; }
  }
  return m.slice(-600);
}

function run(inv, prompt, { cwd, timeoutMs = 600000, signal, onEvent = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    let temp = null;
    try { if (inv.promptFile) temp = makeTemp(prompt); } catch (e) { return reject(Object.assign(new Error('無法建立暫存檔：' + e.message), { code: e.code })); }
    const fill = a => (a === '{promptFile}' && temp ? temp.file : a === '{tempDir}' && temp ? temp.dir : a === '{prompt}' && inv.argvPrompt ? prompt : a);
    const args = inv.args.map(fill), env = Object.fromEntries(Object.entries(inv.env || {}).map(([k, v]) => [k, fill(v)]));
    const parser = createParser(inv.parser), events = [], t0 = Date.now();
    let p, done = false, why = null;
    try { p = spawn(inv.exe, args, { cwd, env: { ...(inv.baseEnv ? inv.baseEnv() : process.env), ...env }, windowsHide: true, shell: false }); }
    catch (e) { dropTemp(temp); return reject(Object.assign(new Error(e.message), { code: e.code })); }
    const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); dropTemp(temp); signal?.removeEventListener?.('abort', onAbort); err ? reject(err) : resolve(val); };
    const timer = setTimeout(() => { why = 'timeout'; killTree(p); }, timeoutMs);
    const onAbort = () => { why = 'abort'; killTree(p); };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort); }
    const err = [];
    p.on('error', e => finish(Object.assign(new Error(e.code === 'ENOENT' ? `找不到程式 ${inv.exe}` : e.message), { code: e.code })));
    const lines = lineDecoder();
    const feed = s => {
      if (s) for (const ev of parser.push(s)) { ev.t = Date.now() - t0; if (events.length < 300 && ev.type !== 'text') events.push(ev); onEvent(ev); }
    };
    p.stdout.on('data', d => feed(lines.push(d)));
    p.stderr.on('data', d => err.push(d));
    p.on('close', code => {
      feed(lines.end());
      const r = parser.end(), stderr = decode(Buffer.concat(err)).trim();
      if (why === 'timeout') return finish(Object.assign(new Error(`逾時（${Math.round(timeoutMs / 60000) || 1} 分鐘）`), { code: 'TIMEOUT' }));
      if (why === 'abort') return finish(Object.assign(new Error('已中止'), { code: 'ABORT' }));
      if (code === 0 && r.text && !r.error) return finish(null, { text: r.text, usage: r.usage, rateLimit: r.rateLimit, events, ms: Date.now() - t0 });
      finish(Object.assign(new Error(scrub(r.error || stderr || (inv.parser === 'text' ? r.text : '') || `結束碼 ${code}`, prompt)), { code: 'EXIT', exitCode: code, rateLimit: r.rateLimit }));
    });
    p.stdin.on('error', () => {});
    p.stdin.end(inv.argvPrompt || inv.promptFile ? '' : inv.input(prompt));
  });
}

// 依連接方式執行：官方程式或 API，回傳格式相同
const call = (inv, prompt, opt) => (inv.api ? runApi(inv, prompt, opt) : run(inv, prompt, opt));

module.exports = { run, call, sweepTemp, killTree, scrub, decode };
