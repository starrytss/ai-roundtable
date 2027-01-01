// 對話框：傳送內容預覽、AI 設定與權限、連線檢查、隱私與資料、工作資料夾、專案
import { $, S, api, esc, ai, av, toast, savePref, badge, P, when, ico, viaOf } from './core.js';
import { req, mentioned, refreshCheck, renderComposer } from './composer.js';
import { capsHtml, loadModels, deleteSeat, imageLabel } from './phase4.js';
import { tr } from './i18n.js';

const LABEL = { instructions: '專案說明', memory: '專案記憶', history: '先前對話摘要', skills: '技能內容（轉述給沒有安裝的 AI）', references: '參考網址', others: '其他 AI 的回答（第 2 輪起）' };

/* ---------- 這次會傳送的內容 ---------- */
let previewSeq = 0;

// 同一位 AI 提案和主持時會收到不同提示。接力也依棒次分開，不以人名合併。
function previewChoices(pv, shareAnswers) {
  if (pv.stagePreviews) return pv.stagePreviews.map((st, i) => ({
    seat: pv.recipients.find(r => r.ai === st.ai), payload: st.payload, label: `第 ${i + 1} 棒`, role: st.role,
    note: !i || st.input === 'question' ? '' : st.input === 'all' ? '執行時會加入前面各棒的成果。' : '執行時會加入上一棒的成果。',
  }));
  return [
    ...pv.recipients.filter(r => r.answer).map(seat => ({
      seat, payload: seat.answer, label: pv.solo ? '單獨聊天' : '第 1 輪', role: seat.role,
      note: pv.solo ? '' : shareAnswers
        ? '第 2 輪起會交換上一輪的回答，可能轉述只分享給某一席的資料。主持人會收到最後一輪的回答。'
        : '主持人仍會收到最後一輪的回答，其中可能提及只分享給某一席的資料。',
    })),
    ...pv.recipients.filter(r => r.summary).map(seat => ({
      seat, payload: seat.summary, label: '主持總結', note: '主持時會加入最後一輪的回答，內容和字數可能改變。',
    })),
  ];
}

function previewContent({ seat: r, payload: p, note, role }, redact) {
  const level = S.D.levels.find(l => l.key === r.level)?.label || '';
  const sections = p.sections.map(s => {
    if (!s.included || !s.sent) return `<div class="pv-skip small">${esc(s.label)} · <span>不附上</span></div>`;
    const sources = s.sources?.map(x => x.title || `${x.name} (${ai(x.from).name} · ${x.file})`);
    return `<details class="sec" ${s.key === 'question' ? 'open' : ''}><summary>${esc(s.label)}<span class="who">${s.sent} 字</span></summary>
      ${sources?.length ? `<div class="small pv-note"><span>本機來源</span> · <span data-notr>${esc(sources.join(' · '))}</span></div>` : ''}
      <pre>${esc(s.preview)}</pre>${s.sent > s.preview.length ? '<div class="small pv-note">這裡只顯示開頭，請展開完整提示查看全文。</div>' : ''}</details>`;
  }).join('');
  const masked = [...new Map(p.findings.map(f => [f.placeholder, f])).values()];
  const maskNote = !redact ? '<div class="notice bad">已關閉遮蔽，請檢查原文。</div>' : masked.length
    ? `<details class="small pv-note"><summary>已遮蔽 ${masked.length} 項敏感資訊</summary>
      ${masked.map(f => `<div data-notr>${esc(f.preview)} → ${esc(f.placeholder)}</div>`).join('')}</details>`
    : '<div class="small pv-note">目前沒有偵測到敏感資訊（偵測是規則比對，不保證找到全部）。</div>';
  return `<div class="prow"><div class="hd">${av(r.ai)}<b data-notr>${esc(r.name)}</b>
    ${role ? `<span data-notr>${esc(role)}</span>` : ''}${r.outside ? '<span>只主持</span>' : ''}
    ${r.via === 'manual' ? '<span class="small">手動貼上</span>' : `${r.via === 'api' ? '<span class="badge partial">API 金鑰，依用量計費</span>' : badge(r.guarantee)}<span class="small">${esc(level)}</span>`}
    ${r.image ? `<span class="small">圖片：<b>${esc(imageLabel(r.image))}</b></span>` : ''}</div>
    ${r.missing ? `<div class="small">找不到程式 ${esc(r.missing)}</div>` : ''}
    <ul class="notes">${(r.guarantee?.notes || []).map(n => `<li>${esc(n)}</li>`).join('')}</ul></div>
    ${note ? `<div class="small pv-note">${note}</div>` : ''}
    ${maskNote}
    ${p.omitted.map(o => `<div class="notice">${esc(o.label)} · ${esc(o.text)}</div>`).join('')}
    ${p.overBudget ? '<div class="notice">提示超過字數預算，可縮短問題或附件。</div>' : ''}
    ${sections}
    <details class="sec pv-prompt"><summary>完整提示<span class="who">${p.chars} 字</span></summary><pre>${esc(p.prompt)}</pre></details>`;
}

export async function openPreview(onConfirm, index = 0) {
  const dlg = $('#dlgPreview'), body = $('#pvBody'), send = $('#pvSend'), seq = ++previewSeq;
  const q = $('#q').value.trim(), focused = dlg.open && document.activeElement;
  const restore = focused?.dataset?.inc ? `[data-inc="${focused.dataset.inc}"]` : focused?.id === 'pvRedact' ? '#pvRedact' : null;
  send.disabled = true;
  $('#pvFoot').textContent = '';
  if (!dlg.open) { body.innerHTML = '<div class="shimmer"></div><div class="shimmer"></div>'; dlg.showModal(); }
  const request = req({ q: q || tr('（尚未輸入問題）'), detailed: true });
  const pv = await api('/api/preview', request).catch(() => ({ error: '無法載入預覽，請關閉後再試。' }));
  if (!dlg.open || seq !== previewSeq) return;
  if (pv.error) { body.innerHTML = `<div class="notice bad">${esc(pv.error)}</div>`; return; }
  const inc = { instructions: true, memory: true, history: true, skills: false, references: true, others: true, ...request.include };
  const multiRound = !pv.solo && !pv.stagePreviews && request.rounds > 1;
  const views = previewChoices(pv, multiRound && inc.others), e = pv.estimate;
  const options = Object.entries(LABEL).filter(([k]) => (k !== 'others' || multiRound) && (k !== 'skills' || !pv.stagePreviews));
  body.innerHTML = `${pv.problem ? `<div class="notice bad">${esc(pv.problem.text)}</div>` : !q ? '<div class="notice">請先輸入問題</div>' : ''}
    ${pv.stagePreviews && mentioned(q).length ? '<div class="notice">分工接力依棒次傳送，@ 點名不適用。</div>' : ''}
    <label>要附上的內容</label><div class="row2">${options.map(([k, l]) => `<label class="sk"><input type="checkbox" data-inc="${k}" ${inc[k] ? 'checked' : ''}> ${l}</label>`).join('')}</div>
    <label class="sk"><input type="checkbox" id="pvRedact" ${pv.redact ? 'checked' : ''}> 送出前遮蔽敏感資訊（Email、電話、身分證、卡號、金鑰、密碼）</label>
    ${pv.redact && pv.recipients.some(r => r.image) ? '<div class="small">遮蔽只適用於提示文字，請自行檢查圖片中的敏感資訊。</div>' : ''}
    <label id="pvSeats">接收者與權限</label>
    <div class="seg pv-seats" role="group" aria-labelledby="pvSeats">${views.map((v, i) =>
      `<button type="button" data-pv="${i}" aria-controls="pvDetail"><b data-notr>${esc(v.seat.name)}</b><span>${v.label}</span></button>`).join('')}</div>
    <div id="pvDetail"></div>`;
  const show = i => {
    index = views[i] ? i : 0;
    body.querySelectorAll('[data-pv]').forEach(b => b.setAttribute('aria-pressed', Number(b.dataset.pv) === index));
    $('#pvDetail').innerHTML = previewContent(views[index], pv.redact);
  };
  show(index);
  if (restore) body.querySelector(restore)?.focus({ preventScroll: true });
  $('#pvFoot').innerHTML = `<span>預計 ${e.total} 次呼叫（自動 ${e.auto}、手動 ${e.manual}，上限 ${e.max}）。${esc(e.note)}</span>
    ${e.api ? `<b class="pay">API ${e.api} 次，依用量計費</b>` : ''}`;
  send.disabled = !!pv.problem || !q;
  body.onclick = ev => {
    const btn = ev.target.closest('[data-pv]');
    if (btn) show(Number(btn.dataset.pv));
  };
  body.onchange = ev => {
    const k = ev.target.dataset.inc;
    if (k) (S.pref.include = S.pref.include || {})[k] = ev.target.checked;
    if (ev.target.id === 'pvRedact') S.pref.redact = ev.target.checked;
    savePref(); refreshCheck(); openPreview(onConfirm, index);
  };
  send.onclick = () => { dlg.close(); onConfirm(pv); };
}

/* ---------- AI 設定與權限 ---------- */
const openCards = new Set(), editKey = new Set();   // 展開中的 AI、正在更換金鑰的公司
const VIA = { cli: ['官方程式', '用你登入的訂閱帳號'], api: ['API 金鑰', '依用量計費'], manual: ['手動貼上', '自己複製貼回'] };
const planOf = k => (SU.list || []).find(r => r.id === k)?.account;
function viaText(k, a) {
  const key = (S.D.apiKeys || {})[a.provider];
  if (viaOf(a) === 'manual') return '手動貼上';
  if (viaOf(a) === 'api') return key ? `API 金鑰 ····${esc(key.tail)}` : '<em class="need">API 金鑰還沒設定</em>';
  return a.provider === 'custom' ? '自訂指令' : `${esc(a.cli || '')}<i>·</i>${a.useEnvKey && a.envKeys?.length ? '電腦上的 API 金鑰' : planOf(k) === 'plan' ? '訂閱帳號' : planOf(k) === 'api' ? 'API 帳號' : '你登入的帳號'}`;
}
function apiFields(k, a) {
  const api = S.D.apis[a.provider], key = (S.D.apiKeys || {})[a.provider];
  const form = `<div class="row2"><input class="field" type="password" data-key placeholder="貼上 ${esc(api.name)} 金鑰" aria-label="API 金鑰" autocomplete="off" spellcheck="false"><button class="btn gold" data-keyset="${a.provider}">檢查並儲存</button></div>
      <div class="small"><a href="${esc(api.keyPage)}" target="_blank" rel="noopener noreferrer">到官網建立金鑰</a>　金鑰會加密存在這台電腦，不會放進備份與匯出檔。</div>`;
  return `<label>${esc(api.name)} 金鑰</label>
    ${key && !editKey.has(a.provider) ? `<div class="keyrow"><span class="dot ok"></span><span class="grow">${key.saved ? '已加密保存' : '只放在記憶體（這台電腦無法加密），關閉程式後要重新貼上'}　<code class="inline">····${esc(key.tail)}</code></span><button class="btn" data-keyedit="${a.provider}">更換</button><button class="btn" data-keydel="${a.provider}">移除</button></div>` : form}
    <div class="notice pay">費用由你的 ${esc(api.name)} 帳號依用量支付，和訂閱方案分開計算。同一家的席位共用這把金鑰。</div>
    <label>模型</label><input class="field" data-f="apiModel" data-mid="${k}" list="models-${k}" value="${esc(a.apiModel || '')}" placeholder="預設：${esc(api.model)}"><datalist id="models-${k}"></datalist>
    <label class="sk top"><input type="checkbox" data-f="apiWeb" ${a.apiWeb === false ? '' : 'checked'}> 可以上網搜尋與讀網頁（可能另外計費）</label>`;
}
function cliFields(k, a) {
  return `${a.envKeys?.length && !a.useEnvKey ? `<div class="small">電腦上有 ${a.envKeys.map(esc).join('、')}，已經幫你略過，不會因此改成依用量計費。</div>` : ''}
    <label>權限</label><select class="field" data-f="level">${S.D.levels.map(l => `<option value="${l.key}" ${a.level === l.key ? 'selected' : ''}>${l.label}</option>`).join('')}</select>
    ${capsHtml(a.caps)}
    <ul class="notes">${(a.guarantee?.notes || []).map(n => `<li>${esc(n)}</li>`).join('')}</ul>
    ${a.guarantee?.level === 'none' ? `<div class="ack"><label class="sk"><input type="checkbox" data-f="ack" ${a.ack ? 'checked' : ''}> 我了解 ${esc(a.name)} 無法由本程式限制權限，它可能讀寫電腦上的檔案或執行動作；只在我信任這次內容時使用。</label></div>` : ''}
    <label>模型</label><input class="field" data-f="model" data-mid="${k}" list="models-${k}" value="${esc(a.model)}" placeholder="留空就用預設" title="${esc(a.modelNote || '')}"><datalist id="models-${k}"></datalist>
    ${a.modelNote ? `<div class="small">${esc(a.modelNote)}</div>` : ''}`;
}
export function openAISettings(focus) {
  const st = S.D.settings;
  if (typeof focus === 'string') openCards.add(focus);
  $('#aiform').innerHTML = Object.entries(st.ais).map(([k, a]) => {
    const via = viaOf(a), kinds = a.canApi ? ['cli', 'api', 'manual'] : ['cli', 'manual'];
    return `<details class="aiset2" data-k="${k}" style="--c:${av(k).match(/--c:([^"]+)/)[1]}" ${openCards.has(k) ? 'open' : ''}>
    <summary>${av(k)}<span class="who2"><b>${esc(a.name)}</b><small>${viaText(k, a)}</small></span>${via === 'cli' && (a.untested || a.beta) ? `<span class="mtag">${a.untested ? '尚未實測' : '測試版'}</span>` : ''}${via === 'cli' ? badge(a.guarantee) : via === 'api' ? '<span class="badge enforced">碰不到電腦</span>' : ''}${ico('down')}</summary>
    <div class="aib">
    <label>連接方式</label><div class="seg conn">${kinds.map(v => `<button data-conn="${v}" aria-pressed="${v === via}"><b>${a.provider === 'custom' && v === 'cli' ? '自訂指令' : VIA[v][0]}</b><small>${a.provider === 'custom' && v === 'cli' ? '用你自己填的指令' : VIA[v][1]}</small></button>`).join('')}</div>
    <input type="hidden" data-f="mode" value="${a.mode}"><input type="hidden" data-f="via" value="${a.via}">
    ${via === 'api' ? apiFields(k, a) : via === 'cli' ? cliFields(k, a) : '<div class="small">討論時會給你一段提示，貼到這個 AI 的網站，再把回覆貼回來。</div>'}
    <label>角色　<span class="small">可以不填</span></label><input class="field" data-f="role" value="${esc(a.role)}" placeholder="角色，例如：專找漏洞的審查者">
    <details class="adv"><summary>進階</summary>
      ${a.imageNote && via === 'cli' ? `<div class="small">圖片：${esc(a.imageNote)}</div>` : ''}
      ${via === 'cli' && ['claude', 'codex'].includes(a.provider) ? `<label class="sk"><input type="checkbox" data-f="loadlocal" ${a.isolate === false ? 'checked' : ''}> 載入我的本機設定與技能（${a.provider === 'claude' ? 'CLAUDE.md、外掛、hooks、MCP' : 'config.toml 的通知程式與外掛'}）</label>` : ''}
      ${via === 'cli' && (a.envKeys?.length || a.useEnvKey) ? `<label class="sk"><input type="checkbox" data-f="useEnvKey" ${a.useEnvKey ? 'checked' : ''}> 讓官方程式使用電腦上的 API 金鑰設定（可能改成依用量計費）</label>` : ''}
      ${a.provider === 'custom' ? `<div class="row2"><input class="field" data-f="cmd" value="${esc(a.cmd)}" placeholder="自訂 CLI 指令"></div>` : ''}
      <div class="small">資料保存：${(a.records || []).map(esc).join('；')}</div>
      ${a.seat ? `<button class="btn" data-delseat="${k}" style="margin-top:6px;color:var(--danger)">刪除這個席位</button>` : `<button class="btn" data-reset="${k}" style="margin-top:6px">恢復預設</button>`}
    </details></div></details>`; }).join('');
  const L = st.limits;
  $('#limits').innerHTML = `<div class="kv"><span>每次送出的自動呼叫上限</span><input class="field" type="number" data-lim="maxCalls" value="${L.maxCalls}">
    <span>每一步最多重試</span><input class="field" type="number" data-lim="maxRetries" value="${L.maxRetries}">
    <span>單次呼叫逾時（分鐘）</span><input class="field" type="number" data-lim="timeoutMin" value="${L.timeoutMin}">
    <span>每次提示的內容預算（字）</span><input class="field" type="number" data-lim="budgetChars" value="${L.budgetChars}">
    <span>整場討論時間上限（分鐘）</span><input class="field" type="number" data-lim="maxMinutes" value="${L.maxMinutes || 60}"></div>
    <div class="small">呼叫次數是本程式呼叫 AI 的次數，不等於模型推論次數或費用。只有你選了 API 金鑰的 AI 才會依用量計費，本程式不會自動改用。</div>`;
  const redraw = () => { openAISettings(); renderComposer(); };
  $('#aiform').onchange = e => { if (e.target.dataset.f === 'level') saveAI(false).then(() => openAISettings()); };
  document.querySelectorAll('#aiform > details').forEach(d => { d.ontoggle = () => { d.open ? openCards.add(d.dataset.k) : openCards.delete(d.dataset.k); if (d.open && !d._m) { d._m = 1; const i = d.querySelector('[data-mid]'); if (i) loadModels(d.dataset.k, i); } }; });
  $('#aiform').onclick = async e => {
    const b = e.target.closest('button'); if (!b) return;
    const ds = b.dataset, row = b.closest('[data-k]');
    if (ds.conn) {
      row.querySelector('[data-f=mode]').value = ds.conn === 'manual' ? 'manual' : 'auto';
      if (ds.conn !== 'manual') row.querySelector('[data-f=via]').value = ds.conn;
      return saveAI(false).then(() => openAISettings());
    }
    if (ds.keyset) {
      const i = row.querySelector('[data-key]'); if (!i.value.trim()) return i.focus();
      b.disabled = true; b.textContent = '檢查中…';
      const r = await api('/api/keys/set', { provider: ds.keyset, key: i.value });
      if (r.error) { b.disabled = false; b.textContent = '檢查並儲存'; return toast(r.error, 5000); }
      i.value = ''; editKey.delete(ds.keyset); S.D = { ...S.D, ...r.state }; toast(r.warn ? `金鑰已儲存，但目前無法確認能不能用：${r.warn}` : '金鑰可以使用，已加密保存', r.warn ? 5000 : 2600); return redraw();
    }
    if (ds.keyedit) { editKey.add(ds.keyedit); openAISettings(); return $(`#aiform [data-k="${row.dataset.k}"] [data-key]`)?.focus(); }
    if (ds.keydel) { if (!confirm('從這台電腦移除這把金鑰？金鑰本身仍然有效，要停用請到官網。')) return; S.D = { ...S.D, ...(await api('/api/keys/remove', { provider: ds.keydel })) }; return redraw(); }
    if (ds.delseat) return deleteSeat(ds.delseat, redraw);
    if (ds.reset && confirm('把這個 AI 的設定恢復成預設值？')) { S.D = { ...S.D, ...(await api('/api/settings/reset-ai', { id: ds.reset })) }; redraw(); }
  };
  if (!$('#dlgAI').open) $('#dlgAI').showModal();
  if (typeof focus === 'string') $(`#aiform [data-k="${focus}"]`)?.scrollIntoView({ block: 'nearest' });
}
export async function saveAI(close = true) {
  const ais = {};
  document.querySelectorAll('#aiform [data-k]').forEach(row => {
    const k = row.dataset.k, o = (ais[k] = {});
    row.querySelectorAll('[data-f]').forEach(i => {
      if (i.dataset.f === 'loadlocal') o.isolate = !i.checked;
      else o[i.dataset.f] = i.type === 'checkbox' ? i.checked : i.value;
    });
  });
  const limits = {}; document.querySelectorAll('[data-lim]').forEach(i => limits[i.dataset.lim] = +i.value);
  const r = await api('/api/settings', { ais, limits });
  if (r.error) return toast(r.error);
  S.D = { ...S.D, ...r };
  if (close) { $('#dlgAI').close(); toast('設定已儲存'); }
  renderComposer();
}

/* ---------- 連線檢查 ---------- */
const SU = { list: null, busy: {} };
const ST = { not_installed: ['bad', '未安裝'], incompatible: ['bad', '版本不相容'], not_logged_in: ['warn', '未登入'], untested: ['man', '尚未測試'],
  ok: ['ok', '測試通過'], quota: ['warn', '用量受限'], failed: ['bad', '測試失敗'], manual: ['man', '手動貼上'], no_key: ['warn', '還沒有金鑰'] };
// 用哪一種身分連線，直接寫在每一列
function identity(r) {
  if (r.via === 'manual' || ['not_installed', 'incompatible'].includes(r.status)) return '';
  if (r.via === 'api') return `<span class="idn pay">${esc(r.api)}，依用量計費</span>`;
  if (r.usedEnv?.length) return `<span class="idn pay">使用電腦上的 ${r.usedEnv.map(esc).join('、')}</span>`;
  return r.account === 'plan' ? '<span class="idn">訂閱帳號登入</span>' : r.account === 'api' ? '<span class="idn pay">官方程式目前登入的是 API 帳號，依用量計費</span>' : '<span class="idn">用你登入的帳號</span>';
}
function renderSetup() {
  if (!SU.list) { $('#setupList').innerHTML = '<div class="shimmer"></div><div class="shimmer"></div><div class="small">正在偵測你電腦上的 AI 程式…</div>'; return; }
  $('#setupList').innerHTML = SU.list.map(r => {
    const [c, label] = SU.busy[r.id] ? ['warn', '測試中…'] : ST[r.status] || ['man', r.status], b = [];
    const btn = (act, txt, gold) => `<button class="btn${gold ? ' gold' : ''}" data-su="${act}" data-id="${r.id}" ${SU.busy[r.id] ? 'disabled' : ''}>${txt}</button>`;
    if (r.status === 'not_installed') b.push(btn('install', '安裝', 1), btn('page', '說明'));
    if (r.status === 'incompatible') b.push(btn('page', '更新說明', 1));
    if (r.status === 'not_logged_in') b.push(btn('login', '登入', 1));
    if (r.status === 'no_key') b.push(btn('key', '設定金鑰', 1));
    if (r.installed && !['incompatible', 'no_key'].includes(r.status)) b.push(btn('test', '測試'));
    if (r.status === 'manual' && r.provider !== 'custom') b.push(btn('auto', '改成自動'));
    const when2 = r.last?.at ? `（${when(r.last.at)}）` : '';
    return `<div class="srow">${av(r.id)}<div><b>${esc(r.name)}</b><span class="st ${c}"><span class="dot ${c}"></span>${label}${r.status === 'ok' ? when2 : ''}</span>${identity(r)}
      <div class="small sm">${[r.status === 'ok' ? '' : esc(r.next || ''), r.version ? `版本：${esc(r.version)}` : ''].filter(Boolean).join('<br>')}${r.ignoredEnv?.length ? `<br>電腦上的 ${r.ignoredEnv.map(esc).join('、')} 不會被使用` : ''}${r.missingFlags?.length ? `<br>缺少參數：${r.missingFlags.map(esc).join(' ')}` : ''}${r.last && !r.last.ok && r.last.raw ? `<br>原始訊息：${esc(r.last.raw.slice(0, 160))}` : ''}</div></div><div class="sa">${b.join('')}</div></div>`;
  }).join('');
  const can = testable();
  $('#setupAll').disabled = !can.length || Object.values(SU.busy).some(Boolean); $('#setupAll').hidden = can.length < 2;
}
// 已安裝、版本相容、沒有明確顯示未登入的 AI 才能一次測試
const testable = () => (SU.list || []).filter(r => r.installed && !['incompatible', 'not_logged_in', 'no_key'].includes(r.status));
async function runTests(ids) {
  for (const id of ids) SU.busy[id] = true; renderSetup();
  await Promise.all(ids.map(async id => { await api('/api/setup/test', { id }); SU.busy[id] = false; }));
  return checkSetup();
}
async function checkSetup() { SU.list = null; renderSetup(); SU.list = await api('/api/setup/check', {}); renderSetup(); }
export function openSetup() { if (!$('#dlgSetup').open) $('#dlgSetup').showModal(); checkSetup(); }
export function bindSetup(reload) {
  $('#setupList').onclick = async e => {
    const b = e.target.closest('[data-su]'); if (!b || b.disabled) return;
    const { su, id } = b.dataset;
    if (su === 'test') return runTests([id]);
    if (su === 'key') { $('#dlgSetup').close(); return openAISettings(id); }
    if (su === 'auto') { const r = await api('/api/settings', { ais: { [id]: { mode: 'auto' } } }); if (r.error) return toast(r.error); S.D = { ...S.D, ...r }; renderComposer(); return checkSetup(); }
    await api('/api/setup/open', { id, action: su });
    if (su !== 'page') toast('已開啟視窗，完成後回來按「重新檢查」', 3000);
  };
  $('#setupRe').onclick = checkSetup; $('#setupAll').onclick = () => runTests(testable().map(r => r.id));
  $('#setupGo').onclick = async () => {
    const ok = (SU.list || []).filter(r => r.status === 'ok' && !ai(r.id).needsAck).map(r => r.id);
    if (ok.length) { S.pref.ids = ok; savePref(); }
    $('#dlgSetup').close(); await reload();
  };
  $('#dlgSetup').addEventListener('close', () => { if (!S.D.settings.setupDone) { S.D.settings.setupDone = true; api('/api/setup/done', {}); } });
}

/* ---------- 隱私與資料 ---------- */
const ENC = { on: '已加密（綁定這台電腦的 Windows 帳戶）', off: '未加密', failed: '加密失敗，目前以明文保存' };
export async function openData() {
  const d = await api('/api/data/info', {}), st = S.D.settings;
  let h = '';
  if (d.recovered) h += `<div class="notice bad">資料檔損壞（${esc(d.recovered.error)}）。${d.recovered.from ? `已從備份 ${esc(d.recovered.from)} 還原` : '沒有可用的備份，已建立新資料'}；損壞的檔案保留為 ${esc(d.recovered.keptAs || '')}。</div>`;
  if (d.legacyError) h += `<div class="notice bad">${esc(d.legacyError)}</div>`;
  if (d.legacyPlaintext) h += `<div class="notice">舊版（v1.0）的明文對話已匯入並加密保存。舊檔還留在：<br><code class="inline">${esc(d.legacyPlaintext)}</code><br><button class="btn" data-act="delete-legacy" style="margin-top:6px">刪除這個明文舊檔</button></div>`;
  h += `<label>資料位置</label><div class="kv"><span>對話與設定</span><span>${esc(d.dataDir)}</span><span>工作資料夾</span><span>${esc(d.workRoot)}</span></div>
    <div class="row2"><button class="btn" data-open="data">開啟資料資料夾</button><button class="btn" data-open="backups">開啟備份資料夾</button></div>
    <label>本機加密</label><div>${esc(ENC[d.encryption] || d.encryption)}${d.encryptionError ? `：${esc(d.encryptionError)}` : ''}</div>
    <div class="small">使用 Windows DPAPI：檔案被複製到別台電腦或別的 Windows 帳戶時無法讀取。但同一個帳戶下執行的惡意程式仍可能解密，也看得到你畫面上的內容。</div>
    <div class="row2">${d.encryption === 'on' ? '<button class="btn" data-act="enc-off">關閉加密</button>' : '<button class="btn gold" data-act="enc-on">開啟加密</button>'}</div>
    <label>備份（自動保留最近 20 份；重要操作前會自動備份）</label>
    <div class="blist">${d.backups.map(b => `<div><span class="grow">${esc(new Date(b.at).toLocaleString())}　${esc(b.reason)}</span><button class="btn" data-restore="${esc(b.name)}">還原</button></div>`).join('') || '<div>還沒有備份</div>'}</div>
    <div class="row2"><button class="btn" data-act="backup">立即備份</button></div>
    <label>匯出與匯入（跨電腦移轉）</label>
    <div class="row2"><input class="field" type="password" id="expPw" placeholder="設定密碼（建議）" autocomplete="new-password"><button class="btn" data-act="export">匯出</button></div>
    <div class="row2"><input class="field" type="file" id="impFile"><input class="field" type="password" id="impPw" placeholder="匯出時的密碼" autocomplete="off"><button class="btn" data-act="import">匯入（會取代目前資料）</button></div>
    <div class="small">沒有設定密碼的匯出檔是明文，任何拿到檔案的人都看得到內容。</div>
    <label>保存期限</label><div class="row2"><input class="field" type="number" id="retDays" value="${d.retentionDays}" min="0" style="max-width:120px"><span class="small">天未更新的對話自動刪除（0 = 永久保存）</span><button class="btn" data-act="retention">套用</button></div>
    <label>送出與連線</label>
    <label class="sk"><input type="checkbox" data-priv="redact" ${st.privacy.redact ? 'checked' : ''}> 預設在送出前遮蔽敏感資訊</label>
    <label class="sk"><input type="checkbox" data-priv="reduceTraffic" ${st.privacy.reduceTraffic ? 'checked' : ''}> 關閉 Claude Code 的非必要連線（遙測、錯誤回報、自動更新檢查）</label>
    <div class="small">本程式不載入網路字型，也沒有分析工具。對話內容只會送到你選擇的 AI：透過它的官方程式，或你設定了金鑰的官方 API。</div>
    <label>各家 CLI 自己保存的資料與登出</label>
    <ul class="notes">${Object.values(d.records).filter(r => r.records.length).map(r => `<li><b>${esc(r.name)}</b>：${r.records.map(esc).join('；')}${r.logout ? `；登出：<code class="inline">${esc(r.logout)}</code>` : ''}</li>`).join('')}</ul>
    <div class="small">解除安裝 AI圓桌會議不會登出這些 CLI，也不會刪除它們自己的紀錄；需要時請在終端機執行上面的登出指令。</div>`;
  $('#dataBody').innerHTML = h;
  if (!$('#dlgData').open) $('#dlgData').showModal();
}
export function bindData(reload) {
  $('#dataBody').onclick = async e => {
    const t = e.target, act = t.dataset.act;
    if (t.dataset.open) return api('/api/data/open', { which: t.dataset.open });
    if (t.dataset.restore) { if (!confirm('還原這份備份？目前的資料會先自動備份。')) return; const r = await api('/api/data/restore', { name: t.dataset.restore }); if (r.error) return toast(r.error); toast('已還原'); await reload(); return openData(); }
    if (act === 'backup') { await api('/api/data/backup', {}); toast('已備份'); return openData(); }
    if (act === 'enc-on' || act === 'enc-off') { const r = await api('/api/data/encryption', { on: act === 'enc-on' }); toast(r.encryption === 'on' ? '已加密' : r.encryption === 'off' ? '已關閉加密' : '加密失敗：' + (r.error || '')); return openData(); }
    if (act === 'delete-legacy') { if (!confirm('永久刪除這個明文舊檔？加密後的資料不受影響。')) return; await api('/api/data/delete-legacy', {}); toast('已刪除'); return openData(); }
    if (act === 'retention') { const r = await api('/api/data/retention', { days: +$('#retDays').value }); toast(r.removed ? `已刪除 ${r.removed} 個過期對話` : '已套用'); await reload(); return openData(); }
    if (act === 'export') {
      const pw = $('#expPw').value; if (!pw && !confirm('沒有設定密碼，匯出檔會是明文。確定要匯出？')) return;
      const r = await api('/api/data/export', { password: pw }); if (r.error) return toast(r.error);
      const a = document.createElement('a'), bin = Uint8Array.from(atob(r.file), c => c.charCodeAt(0));
      a.href = URL.createObjectURL(new Blob([bin])); a.download = `${tr('AI圓桌會議備份-')}${new Date().toISOString().slice(0, 10)}${r.protected ? '.rtexport' : '.json'}`; a.click();
      return toast('已匯出');
    }
    if (act === 'import') {
      const f = $('#impFile').files[0]; if (!f) return toast('請先選擇檔案');
      if (!confirm('匯入會取代目前的所有資料（會先自動備份）。繼續？')) return;
      const b64 = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.readAsDataURL(f); });
      const r = await api('/api/data/import', { file: b64, password: $('#impPw').value });
      if (r.error) return toast(r.error, 4000); toast('已匯入'); await reload(); return openData();
    }
  };
  $('#dataBody').onchange = async e => {
    const k = e.target.dataset.priv; if (!k) return;
    const r = await api('/api/settings', { privacy: { [k]: e.target.checked } }); S.D = { ...S.D, ...r }; refreshCheck(); toast('已儲存');
  };
}

/* ---------- 專案 ---------- */
export function bindProject(reload) {
  $('#projset').onclick = () => { const p = P() || {}; $('#pname').value = p.name || ''; $('#pinst').value = p.instructions || ''; $('#pmem').value = p.memory || ''; renderMemList(); $('#dlgProj').showModal(); };
  $('#savep').onclick = async () => { await api('/api/project/update', { pid: S.pid, name: $('#pname').value, instructions: $('#pinst').value, memory: $('#pmem').value }); $('#dlgProj').close(); await reload(); toast('專案已儲存'); };
  $('#delp').onclick = async () => { if (!confirm('刪除整個專案與其中所有對話？刪除前會自動備份。')) return; const r = await api('/api/project/delete', { pid: S.pid }); if (r.error) return toast(r.error); $('#dlgProj').close(); S.pid = null; reload(); };
}

/* ---------- 任務簡報 ---------- */
export function openBrief() {
  const F = S.D.briefFields, tpls = S.D.settings.briefTemplates || [], cur = S.pref.brief || { fields: {}, ask: F.map(([k]) => k), template: '' };
  $('#briefBody').innerHTML = `<div class="row2"><select class="field" id="briefTpl"><option value="">選擇範本…</option>${tpls.map(t => `<option ${t.name === cur.template ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select><button class="btn" id="briefDel">刪除範本</button></div>
    <div class="small">填寫的欄位會附在問題後面；勾選「沒填時請 AI 列出假設」的欄位如果空白，AI 會在回答開頭一次列出它的假設，不會各自追問。</div>
    ${F.map(([k, l]) => `<label>${l}　<span class="small"><input type="checkbox" data-bask="${k}" ${(cur.ask || []).includes(k) ? 'checked' : ''}> 沒填時請 AI 列出假設</span></label><textarea class="field" data-bf="${k}" rows="${k === 'constraints' || k === 'format' ? 2 : 1}">${esc(cur.fields[k] || '')}</textarea>`).join('')}`;
  const fill = t => { for (const [k] of F) document.querySelector(`[data-bf="${k}"]`).value = t.fields[k] || ''; for (const [k] of F) document.querySelector(`[data-bask="${k}"]`).checked = (t.ask || []).includes(k); };
  $('#briefTpl').onchange = e => { const t = tpls.find(x => x.name === e.target.value); if (t) fill(t); };
  $('#briefDel').onclick = async () => { const n = $('#briefTpl').value; if (!n || !confirm(`刪除範本「${n}」？`)) return; const r = await api('/api/briefs/delete', { name: n }); S.D.settings.briefTemplates = r.briefTemplates; openBrief(); };
  if (!$('#dlgBrief').open) $('#dlgBrief').showModal();
}
const readBrief = () => ({ template: $('#briefTpl').value, fields: Object.fromEntries(S.D.briefFields.map(([k]) => [k, document.querySelector(`[data-bf="${k}"]`).value.trim()])), ask: S.D.briefFields.map(([k]) => k).filter(k => document.querySelector(`[data-bask="${k}"]`).checked) });
export function bindBrief(after) {
  $('#briefUse').onclick = () => { S.pref.brief = readBrief(); savePref(); $('#dlgBrief').close(); after(); };
  $('#briefClear').onclick = () => { S.pref.brief = null; savePref(); $('#dlgBrief').close(); after(); };
  $('#briefSave').onclick = async () => {
    const n = prompt('範本名稱', $('#briefTpl').value || ''); if (!n) return;
    const b = readBrief(), r = await api('/api/briefs/save', { name: n, fields: b.fields, ask: b.ask }); if (r.error) return toast(r.error);
    S.D.settings.briefTemplates = r.briefTemplates; S.pref.brief = { ...b, template: n }; savePref(); toast('已儲存範本'); openBrief();
  };
}

/* ---------- 加入專案記憶（分類、可編輯）---------- */
let memSrc = null;
export function openMem(text, source) {
  memSrc = source;
  $('#memBody').innerHTML = `<label>類型</label><select class="field" id="memType">${Object.entries(S.D.memLabels).map(([k, l]) => `<option value="${k}" ${k === 'decision' ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
    <label>內容　<span class="small">可以只留下重點；之後在「專案設定與記憶」可編輯、刪除或取代</span></label><textarea class="field" id="memText" rows="8">${esc(text)}</textarea>`;
  $('#dlgMem').showModal();
}
export function bindMem(after) {
  $('#memSave').onclick = async () => {
    const r = await api('/api/memory/add', { pid: S.pid, type: $('#memType').value, text: $('#memText').value, source: memSrc });
    if (r.error) return toast(r.error);
    $('#dlgMem').close(); toast('已加入專案記憶'); after();
  };
}

/* ---------- 整理共識與證據：選擇負責整理的 AI ---------- */
let anTurn = null;
export function openAnalyze(t) {
  anTurn = t;
  const opts = t.ids.filter(i => ai(i).mode === 'auto' || ai(i).mode === 'manual');
  $('#anBody').innerHTML = `<div class="small">選一位參與過這場討論的 AI，請它只用文字整理共識、分歧與重要主張。它會收到所有 AI 的回答、總結，以及本程式記錄到的讀取網址。</div>
    <label for="anAi">負責整理的 AI</label><select class="field" id="anAi">${opts.map(i => `<option value="${i}">${esc(ai(i).name)}</option>`).join('')}</select>
    <div class="notice pay" id="anCost" role="status"></div>
    <div class="small" style="margin-top:8px">AI 整理的立場請對照原文。網址有讀取紀錄，仍需確認內容是否支持主張。</div>`;
  const showCost = () => {
    const via = viaOf(ai($('#anAi').value));
    $('#anCost').textContent = via === 'api' ? '會多呼叫 1 次 API，依用量計費。' : via === 'manual' ? '需要再手動貼上 1 次。' : '會多呼叫 1 次官方程式。';
    $('#anGo').dataset.paid = via === 'api' ? '1' : '0';
    $('#anGo').textContent = via === 'api' ? '確認使用 API 整理' : '開始整理';
  };
  $('#anAi').onchange = showCost;
  showCost();
  $('#dlgAnalyze').showModal();
}
export function bindAnalyze(after) {
  $('#anGo').onclick = async () => {
    const r = await api('/api/turn/analyze', { pid: S.pid, cid: S.cid, turnId: anTurn.id, ai: $('#anAi').value, confirmedApi: Number($('#anGo').dataset.paid) });
    if (r.error) return toast(r.error, 4000);
    $('#dlgAnalyze').close(); after();
  };
}

/* ---------- 專案記憶清單（結構化）---------- */
export function renderMemList() {
  const p = P() || {}, L = S.D.memLabels, mems = (p.memories || []);
  const active = mems.filter(m => m.status !== 'replaced'), old = mems.filter(m => m.status === 'replaced');
  $('#memList').innerHTML = (active.length ? Object.entries(L).map(([k, l]) => { const xs = active.filter(m => m.type === k); return xs.length ? `<label>${esc(l)}</label>` + xs.map(m => `<div class="row2" data-mid="${m.id}"><textarea class="field" rows="2" data-mtext>${esc(m.text)}</textarea><div><select class="field" data-mtype>${Object.entries(L).map(([t, tl]) => `<option value="${t}" ${t === m.type ? 'selected' : ''}>${esc(tl.split('（')[0])}</option>`).join('')}</select>
      <div class="small">${esc(m.date || '')}${m.source?.chat ? `　來自「${esc(m.source.chat)}」` : ''}${m.source?.ai ? `　${esc(ai(m.source.ai).name)}` : ''}${m.replaces ? '　取代舊版本' : ''}</div>
      <button class="btn" data-msave>儲存</button><button class="btn" data-mreplace>以新內容取代</button><button class="btn" data-mdel style="color:var(--danger)">刪除</button></div></div>`).join('') : ''; }).join('') : '<div class="small">還沒有分類記憶。在結論下按「加入專案記憶」就會出現在這裡。</div>')
    + (old.length ? `<details class="oldsum"><summary>已被取代的記憶（${old.length}）</summary>${old.map(m => `<div class="small">${esc(m.date || '')}　${esc(m.text)}</div>`).join('')}</details>` : '');
}
export function bindMemList(reload) {
  $('#memList').onclick = async e => {
    const row = e.target.closest('[data-mid]'); if (!row) return;
    const id = row.dataset.mid, text = row.querySelector('[data-mtext]').value, type = row.querySelector('[data-mtype]').value;
    let r;
    if (e.target.matches('[data-msave]')) r = await api('/api/memory/update', { pid: S.pid, id, text, type });
    else if (e.target.matches('[data-mreplace]')) r = await api('/api/memory/update', { pid: S.pid, id, text, type, replace: true });
    else if (e.target.matches('[data-mdel]')) { if (!confirm('刪除這筆記憶？')) return; r = await api('/api/memory/delete', { pid: S.pid, id }); }
    else return;
    if (r.error) return toast(r.error);
    const p = P(); if (p) p.memories = r.memories; renderMemList(); toast('已更新'); reload();
  };
}
