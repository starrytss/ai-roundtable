// 共用工具與狀態
export const $ = s => document.querySelector(s);
export const $$ = s => [...document.querySelectorAll(s)];
const TOKEN = document.querySelector('meta[name=rt-token]')?.content || '';   // 伺服器每次啟動換一組，只有這個視窗拿得到
export const tokenParam = () => 't=' + TOKEN;

export async function api(u, b) {
  const r = await fetch(u, { headers: { 'X-RT-Token': TOKEN }, ...(b === undefined ? {} : { method: 'POST', body: JSON.stringify(b) }) });
  if (r.status === 403) { location.reload(); return new Promise(() => {}); }   // 伺服器重開過，token 已換
  return r.json();
}
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const S = { D: { projects: [], settings: { ais: {} }, levels: [] }, pid: localStorage.pid, cid: localStorage.cid, chat: null, run: null, offset: 0, pref: {} };
try { S.pref = JSON.parse(localStorage.pref || '{}'); } catch {}
// 引文是對話內容。留在目前的輸入區，不把原文另存到瀏覽器偏好。
export const savePref = () => {
  const { quote, ...preferences } = S.pref;
  localStorage.pref = JSON.stringify(preferences);
};
if (S.pref.quote) savePref();   // 目前視窗保留舊版暫存的引用

export const AVI = { chatgpt: 'G', claude: 'C', gemini: '✦', grok: 'X', muse: 'M' };
const BRAND = { codex: 'chatgpt', claude: 'claude', gemini: 'gemini', grok: 'grok', muse: 'muse' };   // 多加的席位用同一家的顏色
export const P = () => S.D.projects.find(p => p.id === S.pid);
export const ai = id => S.D.settings.ais[id] || { name: id, mode: 'manual' };
export const col = id => `var(--${id in AVI ? id : BRAND[ai(id).provider] || 'grok'})`;
export const av = id => `<span class="av" style="--c:${col(id)}">${AVI[id] || esc((ai(id).name || '?')[0])}</span>`;
export const secs = ms => (ms < 60000 ? Math.round(ms / 1000) + ' 秒' : Math.floor(ms / 60000) + ' 分 ' + Math.round((ms % 60000) / 1000) + ' 秒');
export function when(ts) { const d = new Date(ts), n = new Date(); return d.toDateString() === n.toDateString() ? d.toTimeString().slice(0, 5) : `${d.getMonth() + 1}/${d.getDate()}`; }
export function toast(t, ms = 2200) { const e = $('#toast'); e.textContent = t; if (e.showPopover) { if (e.matches(':popover-open')) e.hidePopover(); e.showPopover(); }   /* 顯示在對話框上面 */ e.classList.add('on'); clearTimeout(e._t); e._t = setTimeout(() => { e.classList.remove('on'); setTimeout(() => { if (!e.classList.contains('on') && e.hidePopover && e.matches(':popover-open')) e.hidePopover(); }, 300); }, ms); }
export const copy = async (t, msg) => { await navigator.clipboard.writeText(t || ''); toast(msg || '已複製'); };

export const GUARANTEE = { enforced: ['enforced', '權限已限制'], partial: ['partial', '部分限制'], none: ['none', '無法限制'], manual: ['manual', '手動貼上'] };
export const badge = g => { const [c, t] = GUARANTEE[g?.level] || GUARANTEE.manual; return `<span class="badge ${c}">${t}</span>`; };
export const STATUS = { done: '完成', partial: '部分完成', failed: '失敗', stopped: '已中止', interrupted: '已中斷', running: '進行中', waiting: '等待中' };
export function reasonText(r) {
  const n = id => esc(ai(id).name);
  return ({
    all_failed: '所有 AI 都沒有成功回答', stopped: '你按了中止', time_limit: '超過整場討論的時間上限，已自動停止', interrupted: '程式在討論中被關閉', pending: '還有步驟沒有執行',
    answer_failed: `${n(r.ai)} 第 ${r.round} 輪失敗：${esc(r.text)}`, answer_skipped: `${n(r.ai)} 第 ${r.round} 輪被略過`,
    last_round_empty: `第 ${r.round} 輪沒有成功的回答`, no_summary: '沒有產生主持人總結', summary_failed: `主持人 ${n(r.ai)} 總結失敗：${esc(r.text)}`,
  })[r.code] || esc(r.code);
}
// 小圖示：和工具列同一組線條
const ICO = {
  relay: '<path d="M4 12h12M12 6l6 6-6 6"/><circle cx="4" cy="12" r="1.5"/>', clip: '<path d="m20 11.5-8.2 8.2a5 5 0 0 1-7.1-7.1l8.6-8.6a3.4 3.4 0 0 1 4.8 4.8l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8"/>',
  brief: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4h6v3H9zM9 11h6M9 15h4"/>', team: '<circle cx="9" cy="8" r="3"/><circle cx="17" cy="9" r="2.4"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0M14.5 18.5a4 4 0 0 1 6.5-3.2"/>',
  image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="m21 16-5-5-9 8"/>', quote: '<path d="M5 6h14v9H11l-4 4v-4H5z"/>', copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>',
  down: '<path d="m6 9 6 6 6-6"/>', discuss: '<path d="M4 5h11v8H9l-3 3v-3H4z"/><path d="M18 9h2v8h-2v3l-3-3h-4"/>', debate: '<path d="M12 4v16M7 20h10M4 8h16M4 8l-2 6h5zM20 8l-3 6h5z"/>', brainstorm: '<path d="M9 18h6M10 21h4M8 14a6 6 0 1 1 8 0c-.8.7-1 1.300-1 2H9c0-.7-.2-1.300-1-2z"/>', review: '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.500-4.500M8.500 11l2 2 3-3.500"/>',
};
export const ico = n => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICO[n] || ''}</svg>`;
// 目前的連接方式：官方程式、API 或手動貼上
export const viaOf = a => (a.mode !== 'auto' ? 'manual' : a.via === 'api' ? 'api' : 'cli');
// 工具事件 → 文字（只顯示真的回報的動作）
export function evText(e) {
  const k = { search: '搜尋', web: '讀取網頁', read: '讀取檔案', write: '寫入檔案', exec: '執行指令', tool: '使用工具' }[e.kind] || '使用工具';
  const what = e.query || e.url || e.path || e.command || (e.domains || []).join('、') || e.name || '';
  return `${k}${what ? '：' + what : ''}`;
}
