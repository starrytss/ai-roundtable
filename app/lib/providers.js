// 各家 CLI 的串接設定：權限等級 → CLI 自己支援並強制的參數；提示一律走標準輸入，不放在命令列參數
// guarantee：enforced = 由 CLI 強制；partial = 部分由 CLI 強制（notes 寫清楚哪裡不行）；none = 無法限制，只能在提示裡要求
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process');
const { APIS } = require('./api');

const LEVELS = ['text', 'web', 'read', 'write', 'exec'];
const LEVEL_LABEL = { text: '只用文字回答', web: '可搜尋與讀網頁', read: '可讀取工作資料夾', write: '可寫入工作資料夾', exec: '可執行指令' };
const atLeast = (level, min) => LEVELS.indexOf(level) >= LEVELS.indexOf(min);

// ---------- 連接方式：官方程式（用你登入的帳號）、API 金鑰、手動貼上 ----------
const isApi = ai => ai.mode === 'auto' && ai.via === 'api' && !!APIS[ai.provider];
// API 沒有檔案與指令工具，只分能不能上網；官方程式的權限設定另外保留，切換回去時照舊
const levelOf = ai => (isApi(ai) ? (ai.apiWeb === false ? 'text' : 'web') : ai.level || 'web');

// 這些環境變數會讓官方程式改用 API 金鑰或雲端帳號付費，而不是你登入的訂閱；呼叫時預設拿掉
const KEY_ENV = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_PROFILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  grok: ['XAI_API_KEY'],
  muse: ['META_API_KEY', 'MODEL_API_KEY'],
};
const dropEnv = ai => (ai.useEnvKey ? [] : KEY_ENV[ai.provider] || []);
// Windows 的環境變數名稱不分大小寫
function childEnv(ai, extra = {}, env = process.env) {
  const drop = new Set(dropEnv(ai));
  return { ...Object.fromEntries(Object.entries(env).filter(([k]) => !drop.has(k.toUpperCase()))), ...extra };
}
const foundEnv = (ai, env = process.env) => { const has = new Set(Object.keys(env).filter(k => env[k]).map(k => k.toUpperCase())); return (KEY_ENV[ai.provider] || []).filter(k => has.has(k)); };

// ---------- 找到實際的執行檔（不經過 cmd.exe）----------
// 有些官方安裝程式放的是 .cmd 啟動器：npm 的指向 .js，Muse Code 的旁邊有版本檔與 muse-bin-<版本>.exe。都換成直接執行真正的程式
function shimTarget(shim) {
  let text = ''; try { text = fs.readFileSync(shim, 'utf8'); } catch { return null; }
  const js = (text.match(/"%dp0%\\([^"]+\.js)"/) || [])[1];
  if (js) return { exe: process.execPath, pre: [path.join(path.dirname(shim), js)], path: shim };
  const name = path.basename(shim).replace(/\.cmd$/i, '');
  let ver = ''; try { ver = fs.readFileSync(path.join(path.dirname(shim), `.${name}-version`), 'utf8').trim(); } catch {}
  if (!/^\d+\.\d+\.\d+-R\d+(\.\d+)?$/.test(ver)) return null;
  const exe = path.join(path.dirname(shim), `${name}-bin-${ver}.exe`);
  return fs.existsSync(exe) ? { exe, pre: [], path: shim } : null;
}
// 剛裝好的程式還不在這個視窗的 PATH 裡：再找一次各家官方安裝程式的預設位置，不必重開 AI圓桌會議
function defaultPlaces(name, env = process.env) {
  const dirs = { claude: [env.USERPROFILE, '.local', 'bin'], codex: [env.APPDATA, 'npm'], agy: [env.LOCALAPPDATA, 'agy', 'bin'], grok: [env.USERPROFILE, '.grok', 'bin'], muse: [env.MUSE_INSTALL_DIR || (env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'muse'))] }[name];
  return dirs && dirs[0] ? ['.exe', '.cmd'].map(x => path.join(...dirs, name + x)).filter(p => fs.existsSync(p)) : [];
}
const exeCache = new Map();
function resolveExe(name) {
  const fake = process.env.RT_FAKE_CLI && JSON.parse(process.env.RT_FAKE_CLI)[name];   // 測試用：指向模擬 CLI
  if (fake) return { exe: fake[0], pre: fake.slice(1), path: fake.join(' ') };
  const hit = exeCache.get(name); if (hit && Date.now() - hit.at < 60000) return hit.v;
  let v = null;
  if (/^[\w.-]+$/.test(name)) {
    const r = process.platform === 'win32'
      ? spawnSync('where.exe', [name], { encoding: 'utf8', windowsHide: true })
      : spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
    const list = String(r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (process.platform === 'win32' && !list.length) list.push(...defaultPlaces(name));
    const exe = list.find(p => /\.exe$/i.test(p)) || (process.platform !== 'win32' && list[0]);
    if (exe) v = { exe, pre: [], path: exe };
    else for (const shim of list.filter(p => /\.cmd$/i.test(p))) if ((v = shimTarget(shim))) break;
  }
  if (v) exeCache.set(name, { v, at: Date.now() }); else exeCache.delete(name);   // 找不到時不記住，裝好後按「重新檢查」就看得到
  return v;
}

// Codex 有 --ignore-user-config 時不會讀使用者設定；保留使用者在 config.toml 選的模型
function codexUserModel(home = os.homedir()) {
  try { return (fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'), 'utf8').match(/^model\s*=\s*"([^"]+)"/m) || [])[1] || ''; } catch { return ''; }
}

const CLAUDE_TOOLS = { text: [], web: ['WebSearch', 'WebFetch'], read: ['WebSearch', 'WebFetch', 'Read', 'Glob', 'Grep'], write: ['WebSearch', 'WebFetch', 'Read', 'Glob', 'Grep', 'Write', 'Edit'], exec: ['WebSearch', 'WebFetch', 'Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', 'PowerShell'] };

const PROVIDERS = {
  claude: {
    name: 'Claude Code', exe: 'claude', parser: 'claude', image: 'direct', imageNote: '圖片直接附在訊息裡（實測可看圖，不需要開工具）',
    models: () => ['opus', 'sonnet', 'haiku', 'fable'], modelNote: '可填別名或完整模型名稱；能用哪些模型依你的方案而定',
    guarantee(level) {
      if (level === 'exec') return { level: 'none', notes: ['Bash／PowerShell 指令沒有沙盒，可以存取整台電腦'] };
      const notes = ['工具清單由 Claude Code 的 --tools 強制，檔案工具限制在工作資料夾（--restricted）', '不載入你的 CLAUDE.md、外掛、hooks 與 MCP（--safe-mode）'];
      if (level !== 'text') notes.push('搜尋與讀網頁會連到外部網站');
      return { level: 'enforced', notes };
    },
    build({ level, model, isolate = true, reduceTraffic = true, images = [] }) {
      const tools = CLAUDE_TOOLS[level] || [];
      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--strict-mcp-config', '--no-session-persistence',
        '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--max-turns', '12', '--tools', tools.join(','),
        '--settings', JSON.stringify({ permissions: { blockReadsOutsideWorkingDirectories: true } })];
      if (tools.length) args.push('--allowedTools', tools.join(','));
      if (isolate) args.push('--safe-mode');
      if (model) args.push('--model', model);
      const env = reduceTraffic ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } : {};
      if (!images.length) return { args, env, input: p => p };
      // 有圖片：改用 stream-json 輸入，圖片以 base64 內容區塊放在同一則訊息裡（不經過命令列參數）
      args.push('--input-format', 'stream-json');
      return { args, env, input: p => JSON.stringify({ type: 'user', message: { role: 'user', content: [
        ...images.map(im => ({ type: 'image', source: { type: 'base64', media_type: im.mime, data: fs.readFileSync(im.path).toString('base64') } })), { type: 'text', text: p }] } }) + '\n' };
    },
    setup: { status: ['auth', 'status'], login: 'claude auth login', logout: 'claude auth logout', install: 'irm https://claude.ai/install.ps1 | iex', page: 'https://code.claude.com/docs/en/setup', needs: ['--restricted', '--safe-mode', '--tools', 'stream-json'] },
    records: ['登入資料：%USERPROFILE%\\.claude 與 %USERPROFILE%\\.claude.json', '本程式加上 --no-session-persistence，不會在 %USERPROFILE%\\.claude\\projects 留下對話紀錄'],
  },
  codex: {
    name: 'Codex CLI', exe: 'codex', parser: 'codex', image: 'direct', imageNote: '用 Codex 的 --image 參數附上圖片（實測可看圖）',
    models: () => [codexUserModel()].filter(Boolean), modelNote: 'Codex 沒有列出模型的指令；留空會沿用你 config.toml 裡選的模型',
    guarantee(level) {
      const notes = [];
      if (atLeast(level, 'write')) notes.push('寫入限制在工作資料夾（Codex workspace-write 沙盒強制），沙盒內指令預設不能連網');
      else notes.push('唯讀沙盒由 Codex 強制：不能寫檔');
      notes.push('Codex 仍可讀取電腦上的檔案並執行唯讀指令，本程式無法完全關閉');
      if (level === 'text') notes.push('「只用文字回答」只能在提示中要求');
      notes.push('不載入你的 config.toml（通知程式、外掛），只沿用你選的模型');
      return { level: 'partial', notes };
    },
    build({ level, workdir, model, isolate = true, images = [] }) {
      const args = [];
      if (atLeast(level, 'web')) args.push('--search');
      args.push('exec', '--json', '--ephemeral', '--skip-git-repo-check', '-s', atLeast(level, 'write') ? 'workspace-write' : 'read-only', '-C', workdir);
      if (isolate) args.push('--ignore-user-config');
      const m = model || (isolate ? codexUserModel() : '');
      if (m) args.push('-m', m);
      for (const im of images) args.push(`--image=${im.path}`);   // 用 = 的寫法，避免多值參數吃掉後面的 -
      args.push('-');
      return { args, env: {}, input: p => p };
    },
    setup: { status: ['login', 'status'], help: ['exec', '--help'], login: 'codex login', logout: 'codex logout', install: 'npm install -g @openai/codex', page: 'https://developers.openai.com/codex/cli', needs: ['--ignore-user-config', '--ephemeral', '--json'] },
    records: ['登入資料：%USERPROFILE%\\.codex\\auth.json', '本程式加上 --ephemeral，不會在 %USERPROFILE%\\.codex\\sessions 留下對話紀錄'],
  },
  gemini: {
    name: 'Antigravity CLI', exe: 'agy', parser: 'agy', image: 'tool', imageNote: '不接受直接附圖；圖片會放進工作資料夾，由它用自己的讀檔工具打開（實測可看圖）',
    models: async () => (await listAgyModels()), modelNote: '清單來自 agy models，依你的帳號而定',
    guarantee() {
      return { level: 'none', notes: ['實測 agy 1.4.7 在非互動模式下會直接在工作資料夾內外寫檔、不會詢問，本程式無法限制', '它也有執行指令與操作瀏覽器的工具；權限只能在提示中要求', '需要你確認了解這個風險，才會自動呼叫'] };
    },
    build({ model }) {
      const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', '--sandbox'];
      if (model) args.push('--model', model);
      args.push('--print=');
      return { args, env: {}, input: p => JSON.stringify({ event: 'user', message: { role: 'user', content: p } }) + '\n' };
    },
    setup: { login: 'agy', install: 'irm https://antigravity.google/cli/install.ps1 | iex', page: 'https://antigravity.google/docs/cli/features/', needs: ['--input-format', '--disable-slash-commands'] },
    records: ['Antigravity 會在 %USERPROFILE%\\.gemini\\antigravity-cli 保存自己的對話紀錄（conversations、conversation_summaries.db），本程式無法關閉'],
  },
  grok: {
    name: 'Grok CLI', exe: 'grok', parser: 'text', image: 'none', imageNote: '尚未驗證能否看圖，只會收到文字', models: () => [], modelNote: '尚未驗證', argvPrompt: true, untested: true,
    guarantee() { return { level: 'none', notes: ['尚未實測，權限與資料保存方式未驗證', '這個 CLI 只能把提示放在命令列參數，其他程式可能看得到'] }; },
    build() { return { args: ['-p', '{prompt}'], env: {}, input: () => '' }; },
    setup: { login: 'grok', install: 'irm https://x.ai/cli/install.ps1 | iex' },
    records: ['未驗證'],
  },
  // Muse Code 1.5.5：參數、權限與事件格式用官方程式（Windows 與 Linux 版）加本機模擬服務確認過；還沒有用真實帳號測試
  muse: {
    name: 'Muse Code', exe: 'muse', parser: 'muse', beta: true, image: 'direct', imageNote: '用 Muse Code 的 --image 參數附上圖片（已確認圖片會送出，還沒用真實帳號測試看圖結果）',
    models: () => ['muse-spark-1.3', 'muse-spark-1.2', 'muse-spark-1.1'], modelNote: '留空會用 Muse Code 的預設模型；如果顯示沒有預設模型，請在這裡填一個。能用哪些模型依你的方案而定',
    guarantee(level) {
      const notes = ['還沒有用真實帳號測試；權限是在 Windows 上用 Muse Code 1.5.5 加模擬服務確認的'];
      if (level === 'text') notes.push('不提供任何工具（由 Muse Code 的 --preset empty 強制）：不能上網、讀寫檔案或執行指令');
      else {
        notes.push('Muse 可以讀取電腦上其他位置的檔案，不限於工作資料夾，本程式無法關閉');
        if (level === 'exec') notes.push('在 Windows 上要先完成 Muse Code 自己的沙盒設定，否則指令會失敗；沙盒的效果還沒有驗證，請當成可以存取整台電腦');
        else notes.push(level === 'write' ? '寫入限制在工作資料夾與系統暫存資料夾，不能執行指令（由 Muse Code 強制）' : '不能寫檔、不能執行指令（由 Muse Code 強制）');
      }
      notes.push('不載入你的 Muse hooks 與個人記憶；你自己的 Muse AGENTS.md 仍會一起送出');
      return { level: level === 'exec' ? 'none' : level === 'text' ? 'enforced' : 'partial', notes };
    },
    // Muse Code 不從標準輸入讀提示：提示寫進只有這個帳號能讀的暫存檔，呼叫結束就刪除（{promptFile}、{tempDir} 由 runner 換成實際路徑）
    build({ level, model, images = [] }) {
      const args = ['exec', '--json', '--no-session-log', '--no-foreign-personal-context', '--disable-reminders', '--disable-request-user-input', '--contributor-mode', 'off',
        '--approval-mode', 'never', '--max-model-steps', '16', '-c', 'telemetry.enabled=false', '-c', 'hooks={}'];
      if (level === 'text') args.push('--preset', 'empty', '--disable-web-tools');
      if (!atLeast(level, 'write')) args.push('--disable-write');
      if (level !== 'exec') args.push('--disable-shell');
      if (model) args.push('--model', model);
      for (const im of images) args.push('--image', im.path);
      args.push('--prompt-file', '{promptFile}');
      return { args, env: { XDG_DATA_HOME: '{tempDir}' }, input: () => '', promptFile: true };
    },
    setup: { status: ['usage'], help: ['exec', '--help'], login: 'muse login', logout: 'muse logout', install: 'irm https://dev.meta.ai/install.ps1 | iex', page: 'https://dev.meta.ai/docs/muse-code', needs: ['--prompt-file', '--preset', '--disable-write', '--disable-shell', '--disable-web-tools', '--no-session-log', '--contributor-mode'] },
    records: ['登入資料：%USERPROFILE%\\.config\\muse\\auth.json', '本程式加上 --no-session-log，並把 Muse 的資料放在呼叫後就刪除的暫存資料夾，不留下對話紀錄', '每次呼叫都關閉 Contributor mode（同意 Meta 用內容訓練模型的選項）'],
  },
  custom: {
    name: '自訂指令', parser: 'text', image: 'none', imageNote: '無法驗證能否看圖，只會收到文字', models: () => [], modelNote: '',
    guarantee() { return { level: 'none', notes: ['自訂指令的權限與資料保存方式無法驗證'] }; },
    build({ cmd }) {
      const parts = (String(cmd).match(/"[^"]*"|\S+/g) || []).map(a => a.replace(/^"|"$/g, ''));
      return { exe: parts[0], args: parts.slice(1), env: {}, input: p => (parts.includes('{prompt}') ? '' : p) };
    },
    setup: {}, records: ['未驗證'],
  },
};

// 回傳一次呼叫需要的一切；argv 裡的 {prompt} 只有 grok 與自訂指令會用到
function invocation(ai, { workdir, reduceTraffic = true, images = [], key = '', lang }) {
  const P = PROVIDERS[ai.provider]; if (!P) throw new Error('不支援的 AI 類型：' + ai.provider);
  if (isApi(ai)) return { api: true, provider: ai.provider, key, model: ai.apiModel || APIS[ai.provider].model, web: levelOf(ai) === 'web', images, lang, missingKey: !key };
  const b = P.build({ level: ai.level || 'web', workdir, model: ai.model, isolate: ai.isolate !== false, reduceTraffic, cmd: ai.cmd, images: P.image === 'direct' ? images : [] });
  const name = b.exe || P.exe, r = resolveExe(name);
  if (!r) return { missing: name };
  return { exe: r.exe, args: [...r.pre, ...b.args], env: b.env, baseEnv: () => childEnv(ai), input: b.input, parser: P.parser, promptFile: !!b.promptFile, argvPrompt: !!P.argvPrompt || b.args.includes('{prompt}'), exePath: r.path };
}
function guarantee(ai) {
  if (!isApi(ai)) return (PROVIDERS[ai.provider] || PROVIDERS.custom).guarantee(ai.level || 'web');
  const notes = ['直接呼叫官方 API，沒有任何工具碰得到你的電腦：不能讀寫檔案，也不能執行指令'];
  if (levelOf(ai) === 'web') notes.push('搜尋與讀網頁在這家公司的伺服器上進行，可能另外計費');
  notes.push('費用由你的 API 帳號依用量支付，和訂閱方案分開');
  return { level: 'enforced', notes };
}
const API_RECORDS = ['API 金鑰加密存在這台電腦，不會放進備份與匯出檔', '對話內容依這家公司的 API 條款處理'];
const needsAck = ai => ai.mode === 'auto' && guarantee(ai).level === 'none' && !ai.ack;

// agy models 的輸出：每行「模型代號<Tab>顯示名稱」；結果快取 10 分鐘
let agyCache = null;
function listAgyModels() {
  if (agyCache && Date.now() - agyCache.at < 600000) return Promise.resolve(agyCache.list);
  const x = resolveExe('agy'); if (!x) return Promise.resolve([]);
  return new Promise(res => {
    const { execFile } = require('child_process');
    execFile(x.exe, [...x.pre, 'models'], { timeout: 30000, windowsHide: true }, (e, out) => {
      const list = String(out || '').split(/\r?\n/).map(l => l.split('\t')).filter(p => p.length >= 2 && /^[\w.-]+$/.test(p[0])).map(([id, name]) => ({ id, name }));
      if (list.length) agyCache = { list, at: Date.now() };
      res(list);
    });
  });
}
// 能力表：文字、圖片、搜尋、檔案、指令；依 CLI 實測與權限設定，不假設每個帳號都能用
function capabilities(ai) {
  const P = PROVIDERS[ai.provider] || PROVIDERS.custom, lv = ai.level || 'web', manual = ai.mode === 'manual';
  if (manual) return { text: 'yes', image: 'manual', search: 'manual', files: 'no', exec: 'no' };
  if (isApi(ai)) return { text: 'yes', image: 'direct', search: levelOf(ai) === 'web' ? 'yes' : 'off', files: 'no', exec: 'no' };
  const unverified = P.untested || ai.provider === 'custom';
  if (!unverified && P.guarantee(lv).level === 'none' && ai.provider === 'gemini') return { text: 'yes', image: P.image, search: 'yes', files: 'uncontrolled', exec: 'uncontrolled' };   // 實測無法限制
  return { text: 'yes', image: unverified ? 'unknown' : P.image === 'none' ? 'no' : P.image,
    search: unverified ? 'unknown' : atLeast(lv, 'web') ? 'yes' : 'off', files: unverified ? 'unknown' : atLeast(lv, 'write') ? 'write' : atLeast(lv, ai.provider === 'muse' ? 'web' : 'read') ? 'read' : 'off',
    exec: unverified ? 'unknown' : lv === 'exec' ? 'yes' : 'off' };
}

module.exports = { PROVIDERS, LEVELS, LEVEL_LABEL, resolveExe, shimTarget, defaultPlaces, invocation, guarantee, needsAck, codexUserModel, atLeast, capabilities, listAgyModels, isApi, levelOf, childEnv, foundEnv, KEY_ENV, API_RECORDS };
