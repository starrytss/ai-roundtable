// 輸入區：選 AI、模式、主持人，送出前一定看得到「會傳給誰、預計幾次呼叫」
import { $, S, api, esc, ai, av, col, toast, savePref, badge, P, ico, viaOf } from './core.js';
import { MODES, updateWelcome } from './chat.js';
import { imageChips, clearImages, imageLabel } from './phase4.js';
import { teamChip, teamRoles, openTeam, clearTeam } from './team.js';

const keys = () => Object.keys(S.D.settings.ais);
// @Claude、@ChatGPT：只傳給被點名的 AI（這次提問暫時取代上方勾選）
export function mentioned(q = $('#q').value) {
  const ais = S.D.settings.ais, out = [];
  for (const m of String(q).matchAll(/@([^\s@，。、,:：！？!?]+)/g)) {
    const k = Object.keys(ais).find(id => id.toLowerCase() === m[1].toLowerCase() || (ais[id].name || '').toLowerCase() === m[1].toLowerCase());
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}
export function req(extra = {}) {
  const p = S.pref, relay = $('#mode').value === 'relay', men = relay ? [] : mentioned(), ids = relay ? [...new Set((p.stages || []).map(x => x.ai))] : men.length ? men : p.ids;
  const mod = men.length ? (men.includes(p.mod) ? p.mod : men[0]) : $('#mod').value;
  return { pid: S.pid, cid: S.cid, q: $('#q').value.trim(), ids, mode: $('#mode').value, rounds: +$('#rounds').value, mod,
    modOutside: men.length ? false : !!p.modOutside, include: p.include || {}, redact: p.redact ?? S.D.settings.privacy?.redact,
    pause: !!p.pause, quote: p.quote || null, brief: p.brief || null,
    stages: relay ? p.stages || [] : undefined, roles: relay ? undefined : teamRoles() || undefined, review: p.review !== false, outputTemplate: p.outputTemplate || '', materials: p.materials || null, images: p.images || [], ...extra };
}

export function renderComposer() {
  const ks = keys(), p = S.pref;
  if (!p.ids) p.ids = ks.filter(k => ai(k).mode === 'auto' && !ai(k).needsAck);
  p.ids = p.ids.filter(k => ks.includes(k));
  $('#ais').innerHTML = ks.map(k => {
    const a = ai(k), via = viaOf(a), tag = via === 'manual' ? '<small>手動</small>' : via === 'api' ? '<small>API</small>' : a.needsAck ? '<small class="need">需確認</small>' : '';
    return `<button class="aichip" style="--c:${col(k)}" data-ai="${k}" aria-pressed="${p.ids.includes(k)}">${av(k)}${esc(a.name)}${tag}</button>`;
  }).join(' ');
  const inside = ks.filter(k => p.ids.includes(k)), outside = ks.filter(k => !p.ids.includes(k));
  if (!p.mod || (!p.ids.includes(p.mod) && !p.modOutside)) p.mod = inside[0] || ks[0];
  $('#mod').innerHTML = inside.map(k => `<option value="${k}">${esc(ai(k).name)}</option>`).join('')
    + (outside.length ? `<optgroup label="未勾選（仍會收到問題與最後一輪回答）">${outside.map(k => `<option value="${k}">${esc(ai(k).name)}（未參與）</option>`).join('')}</optgroup>` : '');
  $('#mod').value = p.mod;
  $('#mode').value = p.mode || 'discuss'; $('#rounds').value = p.rounds || '2';
  const relay = $('#mode').value === 'relay', solo = !relay && p.ids.length < 2;
  $('#roundrow').hidden = $('#modrow').hidden = solo || relay;
  $('#pause').checked = !!p.pause; $('#pausewrap').hidden = solo || relay; $('#relaybtn').hidden = !relay; $('#teambtn').hidden = relay;
  $('#outtpl').innerHTML = '<option value="">不指定</option>' + (S.D.outputTemplates || []).map(t => `<option value="${t.key}">${esc(t.name)}</option>`).join('');
  $('#outtpl').value = p.outputTemplate || '';
  renderOptions(solo, relay);
  // 歡迎畫面的圓桌：座位跟著這裡的選擇亮起
  updateWelcome();
  renderExtras(); refreshCheck();
}

// 討論設定：收在一顆按鈕裡，按鈕上直接寫出目前的設定
function renderOptions(solo, relay) {
  const mode = $('#mode').value, p = S.pref, chat = solo && !relay;
  $('#modecards').innerHTML = Object.entries(MODES).map(([k, m]) => `<button class="mc" data-setmode="${k}" aria-pressed="${!chat && k === mode}" ${chat && k !== 'relay' ? 'disabled' : ''}>${ico(k)}<b>${m.name}</b><small>${m.d}</small></button>`).join('')
    + (chat ? '<p class="small">現在只選了一個 AI，會直接聊天。再選一位就能討論。</p>' : '');
  $('#roundseg').innerHTML = [...$('#rounds').options].map(o => `<button data-setrounds="${o.value}" aria-pressed="${o.value === $('#rounds').value}">${o.value} 輪</button>`).join('');
  const out = (S.D.outputTemplates || []).find(t => t.key === p.outputTemplate);
  const bits = chat ? [] : relay ? [`<span>${(p.stages || []).length} 棒</span>`] : [`<span>${$('#rounds').value} 輪</span>`, `<span>主持：${esc(ai(p.mod).name)}</span>`, p.pause ? '<span>每輪後暫停</span>' : ''];
  if (out) bits.push(`<span>${esc(out.name)}</span>`);
  $('#optbtn').innerHTML = `${ico(chat ? 'quote' : mode)}<b>${chat ? '單獨聊天' : MODES[mode].name}</b>${bits.join('')}${ico('down')}`;
}
export function toggleAI(k) {
  const p = S.pref; p.ids = p.ids.includes(k) ? p.ids.filter(x => x !== k) : [...p.ids, k];
  if (!p.ids.includes(p.mod) && !p.modOutside) p.mod = p.ids[0];
  savePref(); renderComposer(); renderHL();
}

// 輸入框上方的附加項目：引用的內容、任務簡報
export function renderExtras() {
  const p = S.pref, chips = [teamChip(), imageChips()].filter(Boolean);
  if (p.quote) chips.push(`<span class="skchip url" title="${esc(p.quote.text)}"><span class="ic">❝</span><b>引用 ${esc(ai(p.quote.ai).name)}${p.quote.round ? ` 第 ${p.quote.round} 輪` : ''}</b><small>${esc(p.quote.text.slice(0, 40))}${p.quote.text.length > 40 ? '…' : ''}</small><button data-rmquote title="移除引用">✕</button></span>`);
  if ($('#mode').value === 'relay') {
    const st = p.stages || [];
    chips.push(`<span class="skchip">${ico('relay')}<b>分工接力</b><small>${st.length ? st.map((x, i) => `${i + 1}. ${esc(x.role)}（${esc(ai(x.ai).name)}）`).join(' → ') : '還沒設定棒次'}${p.review !== false ? '　·　每棒驗收' : ''}</small><button data-editrelay title="編輯">✎</button></span>`);
  }
  const mats = (P() || {}).materials || [], chosen = p.materials ? mats.filter(m => p.materials.includes(m.id)) : mats.filter(m => m.auto !== false);
  if (chosen.length) chips.push(`<span class="skchip">${ico('clip')}<b>共用資料 ${chosen.length} 份</b><small>${chosen.map(m => esc(m.title)).slice(0, 3).join('、')}${chosen.length > 3 ? '…' : ''}${p.materials ? '（這次自選）' : ''}</small><button data-editmat title="選擇">✎</button></span>`);
  if (p.brief) {
    const F = S.D.briefFields || [], filled = F.filter(([k]) => String(p.brief.fields[k] || '').trim()).length, miss = F.filter(([k]) => !String(p.brief.fields[k] || '').trim() && (p.brief.ask || []).includes(k));
    chips.push(`<span class="skchip">${ico('brief')}<b>${esc(p.brief.template || '任務簡報')}</b><small>已填 ${filled} 項${miss.length ? `　·　缺：${miss.map(([, l]) => esc(l)).join('、')}` : ''}</small><button data-editbrief title="編輯">✎</button><button data-rmbrief title="移除簡報">✕</button></span>`);
  }
  $('#extras').innerHTML = chips.join('');
}

// 送出前檢查列：參與者、主持人、預計呼叫次數、問題（例如主持人未勾選、需要確認）
let pvTimer = null, pvSeq = 0, lastPlan = '';
const planKey = r => JSON.stringify([r.pid, r.cid, r.mode, r.ids, r.mod, r.rounds, r.stages, r.roles, r.redact]);
export function refreshCheck() {
  clearTimeout(pvTimer);
  ++pvSeq;   // 輸入一改就讓上一個查詢失效，不等下一次查詢開始。
  if (lastPlan !== planKey(req())) $('#check').textContent = '正在核對收件人與呼叫次數…';
  pvTimer = setTimeout(checkNow, 250);
}
export let lastPreview = null;
export async function checkNow(detailed = false) {
  clearTimeout(pvTimer);
  const box = $('#check'), r = req(), seq = ++pvSeq, snapshot = JSON.stringify(r);
  if (!S.pid || !r.ids.length) {
    box.innerHTML = r.mode === 'relay' ? '<span class="warn">請先安排接力棒次</span>' : '<span class="warn">請至少選一個 AI</span>';
    lastPreview = null; lastPlan = ''; return;
  }
  const pv = await api('/api/preview', { ...r, q: r.q || '（預覽）', detailed }).catch(() => ({ error: '無法載入預覽，請關閉後再試。' }));
  if (seq !== pvSeq || snapshot !== JSON.stringify(req())) return;
  if (pv.error) { box.innerHTML = `<span class="warn">${esc(pv.error)}</span>`; lastPreview = null; return; }
  lastPreview = pv; lastPlan = planKey(r);
  const people = pv.recipients.map(x => `<span class="rcp">${av(x.ai)}<b>${esc(x.name)}</b>${x.outside ? '<span class="mtag">只主持</span>' : ''}${x.role ? `<span class="mtag" title="${esc(x.role)}">職務：${esc(x.role.length > 14 ? x.role.slice(0, 14) + '…' : x.role)}</span>` : ''}${x.via === 'cli' && x.guarantee?.level !== 'enforced' ? badge(x.guarantee) : ''}${x.image ? `<span class="mtag ${['none', 'unknown'].includes(x.image) ? 'bad' : ''}">圖片：${imageLabel(x.image)}</span>` : ''}</span>`).join('');
  const e = pv.estimate, men = mentioned(r.q), relay = r.mode === 'relay';
  let h = `<span>${men.length && !relay ? '只傳給（@點名）：' : '傳送給：'}</span>${people}<span class="cnt">預計 <b>${e.total}</b> 次呼叫</span>${e.manual ? `<span>手動貼上 ${e.manual} 次</span>` : ''}${e.api ? `<span class="pay">API ${e.api} 次，依用量計費</span>` : ''}`
    + `<button class="lnk" data-preview>查看傳送內容</button>`;
  if (relay && men.length) h += '<span class="warn">分工接力依棒次傳送，@ 點名不適用。</span>';
  const use = usageText(pv.recipients.filter(x => x.via === 'cli').map(x => x.ai)); if (use) h += `<span class="mtag">${use}</span>`;
  if (pv.redact) h += '<span class="mtag">送出前遮蔽敏感資訊：開啟</span>';
  if (pv.recipients.some(x => x.argvPrompt)) h += '<span class="warn">注意：有 AI 只能把提示放在命令列參數，電腦上的其他程式可能看得到。</span>';
  if (pv.problem) {
    h += `<span class="warn">${esc(pv.problem.text)}`;
    if (pv.problem.code === 'moderator') h += `<br><button class="btn" data-fixmod="in">改由已勾選的 AI 主持</button><button class="btn" data-fixmod="out">我了解，仍讓 ${esc(ai(pv.moderator).name)} 主持</button>`;
    if (pv.problem.code === 'nokey') h += `<br><button class="btn" data-openai>到 AI 設定貼上金鑰</button>`;
    if (pv.problem.code === 'ack') h += `<br><button class="btn" data-openai>到 AI 設定閱讀並確認</button>`;
    h += '</span>';
  } else if (pv.modOutside) h += `<span class="warn">${esc(ai(pv.moderator).name)} 沒有參與討論，但會收到問題與最後一輪的回答來整理結論。<button class="btn" data-fixmod="in">改由已勾選的 AI 主持</button></span>`;
  box.innerHTML = h;
  return pv;
}

// 不比較日常打字造成的問題文字差異。已按下預覽確認時則必須逐項相同。
export function needsReview(current, previous, reviewed) {
  if (reviewed) return JSON.stringify(reviewed) !== JSON.stringify(current);
  if ($('#mode').value === 'relay' && mentioned().length) return true;
  if (!previous) return current.estimate.api > 0 || current.modOutside;
  const key = pv => JSON.stringify([pv.estimate, pv.redact, pv.recipients.map(r => [r.ai, r.name, r.roles, r.via, r.level, r.image, r.stages])]);
  return key(previous) !== key(current);
}

// 用量：只顯示官方程式自己回報的資訊（目前只有 Claude Code 會回報 5 小時用量比例）；沒有回報的不列出來
export function usageText(ids) {
  const u = S.D.settings.usage || {};
  return ids.flatMap(id => {
    const r = u[id]?.rateLimit, w = r?.unifiedWindows?.[r.rateLimitType] || r;
    if (w && typeof w.utilization === 'number') return `${esc(ai(id).name)} 用量約 ${Math.round(w.utilization * 100)}%（官方程式回報，${new Date(u[id].at).toLocaleTimeString().slice(0, 5)}）`;
    return [];
  }).join('　');
}

export function bindComposer({ onSend, onPreview, openAI, openBrief, openRelay, openMaterials }) {
  $('#pause').onchange = e => { S.pref.pause = e.target.checked; savePref(); renderComposer(); };
  $('#briefbtn').onclick = openBrief;
  $('#extras').onclick = e => {
    if (e.target.closest('[data-rmimg]')) return clearImages(true);
    if (e.target.closest('[data-rmquote]')) { S.pref.quote = null; savePref(); renderExtras(); return refreshCheck(); }
    if (e.target.closest('[data-rmbrief]')) { S.pref.brief = null; savePref(); renderExtras(); return refreshCheck(); }
    if (e.target.closest('[data-editbrief]')) return openBrief();
    if (e.target.closest('[data-editrelay]')) return openRelay();
    if (e.target.closest('[data-editmat]')) return openMaterials();
    if (e.target.closest('[data-editteam]')) return openTeam();
    if (e.target.closest('[data-rmteam]')) return clearTeam();
  };
  $('#outtpl').onchange = e => { S.pref.outputTemplate = e.target.value; savePref(); renderComposer(); };
  $('#relaybtn').onclick = () => openRelay();
  $('#matbtn').onclick = () => openMaterials();
  $('#teambtn').onclick = () => openTeam();
  $('#ais').onclick = e => {
    const b = e.target.closest('[data-ai]'); if (!b) return;
    toggleAI(b.dataset.ai);
  };
  // 討論設定的浮動面板：點外面或按 Esc 關閉
  const pop = $('#optpop'), show = on => { pop.style.maxHeight = Math.max(240, pop.parentElement.getBoundingClientRect().top - 20) + 'px'; pop.hidden = !on; $('#optbtn').setAttribute('aria-expanded', on); };
  $('#optbtn').onclick = () => show(pop.hidden);
  document.addEventListener('pointerdown', e => { if (!pop.hidden && !e.target.closest('#optpop, #optbtn')) show(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden) { show(false); $('#optbtn').focus(); } });
  const pick = (sel, v, attr) => { $(sel).value = v; $(sel).dispatchEvent(new Event('change')); $(`[${attr}="${v}"]`)?.focus(); };
  pop.onclick = e => {
    const m = e.target.closest('[data-setmode]'), r = e.target.closest('[data-setrounds]');
    if (m) { pick('#mode', m.dataset.setmode, 'data-setmode'); if (m.dataset.setmode === 'relay') show(false); }
    if (r) pick('#rounds', r.dataset.setrounds, 'data-setrounds');
  };
  $('#mode').onchange = e => { S.pref.mode = e.target.value; savePref(); renderComposer(); if (e.target.value === 'relay' && !(S.pref.stages || []).length) openRelay(); };
  $('#rounds').onchange = e => { S.pref.rounds = e.target.value; savePref(); renderComposer(); };
  $('#mod').onchange = e => { S.pref.mod = e.target.value; S.pref.modOutside = !S.pref.ids.includes(e.target.value); savePref(); renderComposer(); };
  $('#check').onclick = e => {
    if (e.target.closest('[data-preview]')) return onPreview();
    if (e.target.closest('[data-openai]')) return openAI();
    const f = e.target.closest('[data-fixmod]'); if (!f) return;
    if (f.dataset.fixmod === 'in') { S.pref.mod = S.pref.ids[0]; S.pref.modOutside = false; } else S.pref.modOutside = true;
    savePref(); renderComposer();
  };
  $('#send').onclick = onSend;
  $('#q').addEventListener('input', () => { autosize(); showSk(false); });
  $('#q').addEventListener('scroll', () => { $('#qhl').scrollTop = $('#q').scrollTop; });
  $('#q').addEventListener('blur', () => setTimeout(hideSk, 150));
  $('#q').onkeydown = e => {
    if (!$('#skpop').hidden && skItems.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); skIdx = (skIdx + 1) % skItems.length; return renderSk(); }
      if (e.key === 'ArrowUp') { e.preventDefault(); skIdx = (skIdx - 1 + skItems.length) % skItems.length; return renderSk(); }
      if ((e.key === 'Enter' && !e.ctrlKey && !e.metaKey) || e.key === 'Tab') { e.preventDefault(); return chooseSk(skIdx); }
    }
    if (e.key === 'Escape') return hideSk();
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); hideSk(); onSend(); }
  };
  $('#skpop').addEventListener('mousedown', async e => {
    e.preventDefault();
    if (e.target.closest('[data-skref]')) { await loadSkills(true); return showSk(true); }
    const it = e.target.closest('[data-ski]'); if (it) chooseSk(+it.dataset.ski);
  });
  $('#skbtn').onclick = async () => { if (!$('#skpop').hidden) return hideSk(); await loadSkills(); $('#q').focus(); showSk(true); };
  $('#skchips').onclick = e => {
    const q = $('#q'), u = e.target.dataset.rmurl, n = e.target.dataset.rmsk;
    if (u) { q.value = q.value.split(u).join('').replace(/  +/g, ' '); autosize(); return q.focus(); }
    if (!n) return;
    q.value = q.value.replace(new RegExp('\\$' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])\\s?', 'gi'), ''); autosize(); q.focus();
  };
  loadSkills().then(renderHL);
}

export function autosize() { const q = $('#q'); q.style.height = 'auto'; q.style.height = Math.min(q.scrollHeight, 240) + 'px'; renderHL(); refreshCheck(); }

/* ---------- 技能：輸入框標示與選單（沿用 v1.0，轉述預設關閉）---------- */
let SK = [], skItems = [], skIdx = 0;
const SKRE = /\$([A-Za-z0-9][\w.-]*)|(https?:\/\/[^\s<>"'）)\]】」，。、]+)/g;
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
const findSk = n => SK.filter(x => x.name.toLowerCase() === n.replace(/[.]+$/, '').toLowerCase());
async function loadSkills(refresh) { try { SK = await api('/api/skills' + (refresh ? '?refresh=1' : '')); } catch { SK = []; } }
export function renderHL() {
  const v = $('#q').value; let html = '', last = 0; const found = new Map(), bad = new Set(), urls = new Set();
  for (const m of v.matchAll(SKRE)) {
    if (m[2]) { urls.add(m[2]); html += esc(v.slice(last, m.index)) + `<span class="hl-url">${esc(m[0])}</span>`; last = m.index + m[0].length; continue; }
    const own = findSk(m[1]), ok = own.length > 0, cls = ok ? 'hl-ok' : (SK.length ? 'hl-bad' : '');
    if (ok) found.set(own[0].name, own); else if (SK.length) bad.add(m[1]);
    html += esc(v.slice(last, m.index)) + (cls ? `<span class="${cls}">${esc(m[0])}</span>` : esc(m[0])); last = m.index + m[0].length;
  }
  $('#qhl').innerHTML = html + esc(v.slice(last)) + '\n';
  $('#qhl').scrollTop = $('#q').scrollTop;
  const sel = S.pref.ids || [], relayOn = !!(S.pref.include || {}).skills;
  $('#skchips').innerHTML = [...found].map(([n, own]) => {
    const owners = own.map(x => x.ai), use = sel.filter(i => owners.includes(i)), relay = sel.filter(i => !owners.includes(i));
    const note = [use.length ? `${use.map(i => esc(ai(i).name)).join('、')} 直接使用` : '', relay.length ? (relayOn ? `會轉述技能內容給 ${relay.map(i => esc(ai(i).name)).join('、')}` : `技能轉述未開啟，${relay.map(i => esc(ai(i).name)).join('、')} 不會收到技能內容`) : ''].filter(Boolean).join('　·　');
    return `<span class="skchip" title="${esc(own[0].desc)}">${av(own[0].ai)}<b>$${esc(n)}</b><small>${note || '已讀入'}</small><button data-rmsk="${esc(n)}" title="移除">✕</button></span>`;
  }).join('') + [...bad].map(n => `<span class="skchip bad"><b>$${esc(n)}</b><small>找不到這個技能</small></span>`).join('')
    + [...urls].map(u => `<span class="skchip url" title="${esc(u)}"><span class="ic">↗</span><b>${esc(host(u))}</b><small>可上網的 AI 會讀取這個網頁</small><button data-rmurl="${esc(u)}" title="移除">✕</button></span>`).join('');
}
function skToken() { const q = $('#q'), pos = q.selectionStart, m = q.value.slice(0, pos).match(/(^|\s)([\/$])([^\s\/$]*)$/); return m ? { start: pos - m[3].length - 1, end: pos, kw: m[3].toLowerCase() } : null; }
function showSk(force) { const t = skToken(); if (!t && !force) return hideSk(); const kw = t ? t.kw : ''; skItems = SK.filter(x => !kw || x.name.toLowerCase().includes(kw) || x.desc.toLowerCase().includes(kw)).slice(0, 80); skIdx = 0; renderSk(); }
function renderSk() {
  const box = $('#skpop'); box.hidden = false;
  const head = `<div class="sh"><span>已安裝的技能 · ${SK.length}</span><button data-skref>重新掃描</button></div>`;
  if (!skItems.length) { box.innerHTML = head + `<div class="sk-empty">${SK.length ? '找不到符合的技能。' : '沒有找到任何技能。<br>會掃描 ChatGPT 的 <code>.codex\\skills</code>、Claude 的 <code>.claude\\skills</code> 等資料夾。'}</div>`; return; }
  box.innerHTML = head + skItems.map((x, i) => `<div class="sk-i ${i === skIdx ? 'on' : ''}" data-ski="${i}">${av(x.ai)}<div><b>$${esc(x.name)}</b>${x.system ? '<span class="tag">內建</span>' : ''}<small>${esc(x.desc || '（沒有說明）')}</small></div></div>`).join('');
  box.querySelector('.sk-i.on')?.scrollIntoView({ block: 'nearest' });
}
function hideSk() { $('#skpop').hidden = true; skItems = []; }
function chooseSk(i) {
  const x = skItems[i]; if (!x) return;
  const q = $('#q'), t = skToken(), ins = '$' + x.name + ' ', a = t ? t.start : q.selectionStart, b = t ? t.end : q.selectionEnd;
  q.value = q.value.slice(0, a) + ins + q.value.slice(b); q.selectionStart = q.selectionEnd = a + ins.length; hideSk(); q.focus(); autosize();
  if (!S.pref.ids.includes(x.ai)) toast(`這是 ${ai(x.ai).name} 的技能。其他 AI 只有在「查看傳送內容」開啟技能轉述時才會收到內容`, 3500);
}
