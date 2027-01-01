// 討論引擎：每位 AI、每一輪都是一個「步驟」，逐步存檔，可單獨重試、重開後續跑，結束時計算真實狀態
const { uid } = require('./store');
const { computeStatus, live, lastRound } = require('./status');
const { buildPayload, analysisAnswers, readSources, normUrl, BRIEF_FIELDS, imageMode } = require('./context');
const providers = require('./providers');
const { call } = require('./runner');
const { classify } = require('./errors');
const { workdirFor, resolveInside } = require('./workspace');
const { OUTPUT_TEMPLATES } = require('./outputs');
const fs = require('fs'), path = require('path');

const MODES = ['discuss', 'debate', 'brainstorm', 'review', 'relay'];
const SECTION_KEYS = ['instructions', 'materials', 'memory', 'history', 'skills', 'references', 'others'];
const INPUTS = ['previous', 'all', 'question'];
const err = (code, text, extra = {}) => Object.assign(new Error(text), { code, ...extra });

// 新增資訊估算：和上一輪所有回答比較字元三連組的重疊；只是文字相似度，不代表內容正確或有價值
const grams = t => { const s = String(t || '').replace(/\s+/g, ''), g = new Set(); for (let i = 0; i < s.length - 2; i++) g.add(s.slice(i, i + 3)); return g; };
function novelty(text, prev) {
  const a = grams(text); if (!a.size) return 1;
  let best = 0;
  for (const p of prev) { const b = grams(p); let inter = 0; for (const x of a) if (b.has(x)) inter++; best = Math.max(best, inter / a.size); }
  return Math.round((1 - best) * 100) / 100;
}

// 對話標題：取問題第一行；中文約 24 字，英文約 48 個字元並且不切斷單字
function shortTitle(q) {
  const t = String(q).trim().split(/\r?\n/)[0]; let w = 0, n = 0;
  for (const ch of t) { w += ch.charCodeAt(0) > 0x2e7f ? 2 : 1; if (w > 48) break; n += ch.length; }
  return n >= t.length ? t : (/[\w,.'’]/.test(t[n] || '') && /\s/.test(t.slice(0, n)) ? t.slice(0, n).replace(/\s+\S*$/, '') : t.slice(0, n)).replace(/[,，、\s]+$/, '') + '…';
}
function createEngine({ store, skills = () => [], runCli = call, onChange = () => {}, onIdle = () => {} }) {
  const db = () => store.db, S = () => store.db.settings;
  let active = null;   // { pid, cid, turnId, ac, manual: Map(stepId → {resolve, prompt, ai}), busy: Map(stepId → {since, ai, round, kind, events}) }

  const find = (pid, cid, turnId) => {
    const p = db().projects.find(x => x.id === pid), c = p && p.chats.find(x => x.id === cid);
    const t = c && (turnId ? c.turns.find(x => x.id === turnId) : c.turns[c.turns.length - 1]);
    return { p, c, t };
  };
  const keyOf = a => (store.keys ? store.keys.get(a.provider) : '');
  const names = () => Object.fromEntries(Object.entries(S().ais).map(([k, v]) => [k, v.name]));

  // 重開後：跑到一半的步驟可能已經送出，標為「中斷」，要使用者確認才會重送
  for (const p of db().projects) for (const c of p.chats) for (const t of c.turns) {
    if (!t.steps || !t.steps.some(s => s.status === 'running')) continue;
    for (const s of t.steps) if (s.status === 'running') { s.status = 'interrupted'; s.error = { kind: 'interrupted', text: '程式在這一步執行時被關閉，無法確定 AI 是否已收到。' }; }
    Object.assign(t, computeStatus(t));
  }

  // ---------- 送出前檢查：參與者、主持人、確認、呼叫次數 ----------
  function cleanRoles(roles, ids) {
    const out = {};
    for (const id of ids) { const r = String(roles?.[id] || '').trim().slice(0, 200); if (r) out[id] = r; }
    return Object.keys(out).length ? out : null;
  }
  function normalize(req) {
    const ais = S().ais, relay = req.mode === 'relay';
    // 分工接力：每一棒有職務、負責的 AI、任務、驗收條件與要交接的內容；同一家 AI 可以擔任不同職務
    const stages = relay ? (req.stages || []).slice(0, 8).filter(x => x && ais[x.ai]).map(x => ({ role: String(x.role || '').trim().slice(0, 40) || '負責人', ai: x.ai,
      task: String(x.task || '').slice(0, 2000), accept: String(x.accept || '').slice(0, 1000), input: INPUTS.includes(x.input) ? x.input : 'previous' })) : null;
    if (relay && !stages.length) throw err('input', '分工接力至少需要一棒');
    const ids = relay ? [...new Set(stages.map(x => x.ai))] : [...new Set((req.ids || []).filter(i => ais[i]))];
    if (!String(req.q || '').trim()) throw err('input', '請輸入問題');
    if (!ids.length) throw err('input', '請至少選一個 AI');
    const solo = !relay && ids.length === 1;
    const mod = solo || relay ? ids[0] : (ais[req.mod] ? req.mod : ids[0]);
    const modOutside = !solo && !relay && !ids.includes(mod), allowOutside = req.modOutside === true;
    const rounds = relay ? stages.length : solo ? 1 : Math.max(1, Math.min(4, req.rounds | 0 || 1));
    const include = {}; for (const k of SECTION_KEYS) if (typeof req.include?.[k] === 'boolean') include[k] = req.include[k];
    const quote = req.quote && String(req.quote.text || '').trim() ? { text: String(req.quote.text).slice(0, 4000), ai: ais[req.quote.ai] ? req.quote.ai : null, round: req.quote.round | 0 || null, turnId: String(req.quote.turnId || '').slice(0, 40), stepId: String(req.quote.stepId || '').slice(0, 40) } : null;
    // 這個對話的分工：只保留參與者的職務；分工接力用每一棒自己的職務
    const roles = relay ? null : cleanRoles(req.roles, ids);
    const brief = req.brief && typeof req.brief.fields === 'object' ? { fields: Object.fromEntries(BRIEF_FIELDS.map(([k]) => [k, String(req.brief.fields[k] || '').slice(0, 2000)])), ask: (req.brief.ask || []).filter(k => BRIEF_FIELDS.some(([f]) => f === k)), template: String(req.brief.template || '').slice(0, 60) } : null;
    return { q: String(req.q).trim(), ids, mod, modOutside, allowOutside, rounds, solo, mode: MODES.includes(req.mode) ? req.mode : 'discuss', include, redact: req.redact ?? S().privacy.redact,
      pause: relay ? req.review !== false : !!req.pause && !solo && rounds > 1, quote, brief, relay, stages, roles,
      images: Array.isArray(req.images) ? req.images.map(String).slice(0, 5) : [],
      outputTemplate: OUTPUT_TEMPLATES[req.outputTemplate] ? req.outputTemplate : '', materials: Array.isArray(req.materials) ? req.materials.map(String).slice(0, 50) : null };
  }
  function recipients(n) {
    const list = n.ids.map(id => ({ ai: id, roles: n.relay ? ['stage'] : ['participant'], stages: n.relay ? n.stages.map((x, i) => ({ ...x, n: i + 1 })).filter(x => x.ai === id).map(x => `第 ${x.n} 棒：${x.role}`) : undefined }));
    if (!n.solo && !n.relay) { const m = list.find(x => x.ai === n.mod); if (m) m.roles.push('moderator'); else list.push({ ai: n.mod, roles: ['moderator'], outside: true }); }
    return list.map(r => { const a = S().ais[r.ai]; return { ...r, role: n.roles?.[r.ai] || undefined, name: a.name, mode: a.mode, via: providers.isApi(a) ? 'api' : a.mode === 'manual' ? 'manual' : 'cli', level: providers.levelOf(a), needsKey: providers.isApi(a) && !keyOf(a), guarantee: a.mode === 'manual' ? { level: 'manual', notes: ['手動貼上：由你自己複製到它的網站'] } : providers.guarantee(a), needsAck: providers.needsAck(a) }; });
  }
  function estimate(n, extraRounds = 0) {
    const auto = id => S().ais[id].mode === 'auto', viaApi = id => providers.isApi(S().ais[id]);
    if (n.relay) { const a = n.stages.filter(x => auto(x.ai)).length; return { total: n.stages.length, auto: a, api: n.stages.filter(x => viaApi(x.ai)).length, manual: n.stages.length - a, max: S().limits.maxCalls, note: '自動呼叫次數，不含退回修改；不等於模型推論次數或費用' }; }
    const answers = n.ids.length * (n.rounds + extraRounds), sum = n.solo ? 0 : 1;
    const autoCalls = n.ids.filter(auto).length * (n.rounds + extraRounds) + (sum && auto(n.mod) ? 1 : 0);
    return { total: answers + sum, auto: autoCalls, api: n.ids.filter(viaApi).length * (n.rounds + extraRounds) + (sum && viaApi(n.mod) ? 1 : 0), manual: answers + sum - autoCalls, max: S().limits.maxCalls,
      note: '自動呼叫次數，不等於模型推論次數或費用；AI 使用工具時一次呼叫內可能有多個步驟' };
  }
  function check(n, est) {
    if (n.modOutside && !n.allowOutside) throw err('moderator', `主持人 ${S().ais[n.mod].name} 沒有被勾選為參與者。它仍會收到問題與最後一輪的回答；請改選已勾選的 AI 當主持人，或明確勾選「讓未參與的 AI 主持」。`, { ai: n.mod });
    for (const r of recipients(n)) if (r.needsAck) throw err('ack', `${r.name} 目前的設定無法由本程式限制權限（可能讀寫電腦上的檔案）。請先到「AI 設定」閱讀說明並確認，或改成手動貼上。`, { ai: r.ai });
    for (const r of recipients(n)) if (r.needsKey) throw err('nokey', `${r.name} 設定成用 API 連接，但還沒有金鑰。請到「AI 設定」貼上金鑰，或改用官方程式。`, { ai: r.ai });
    if (est.auto > S().limits.maxCalls) throw err('limit', `這次預計 ${est.auto} 次自動呼叫，超過上限 ${S().limits.maxCalls} 次。請減少 AI 或輪數，或在設定提高上限。`);
  }

  // ---------- 內容預覽（每位接收者實際會收到的內容）----------
  function preview(req) {
    const n = normalize(req), { p, c } = find(req.pid, req.cid);
    if (!p) throw err('input', '找不到專案');
    const est = estimate(n);
    const turn = { id: 'preview', lang: S().lang, q: n.q, mode: n.mode, ids: n.ids, rounds: n.rounds, steps: [], notes: [], quote: n.quote, brief: n.brief, stages: n.stages, roles: n.roles || undefined, outputTemplate: n.outputTemplate, materials: n.materials, images: pickImages(c, n.images) };
    const table = new Map(), budget = S().limits.budgetChars, sk = skills();
    const baseFor = aiId => ({ project: p, chat: c || { turns: [] }, turn, ai: S().ais[aiId], aiId, names: names(), include: n.include, redact: n.redact, table, budget, skills: sk });
    // 同一席能負責多棒。只有開啟明細時才逐棒組出提示，尚未產生的交接內容由介面註明。
    const stagePreviews = n.relay && req.detailed === true ? n.stages.map(({ ai, role, input }, i) => ({
      ai, role, input, payload: buildPayload({ ...baseFor(ai), kind: 'stage', round: i + 1 }),
    })) : undefined;
    const per = recipients(n).map(r => {
      const base = baseFor(r.ai), ai = base.ai;
      const answer = r.roles.includes('stage') ? stagePreviews?.find(st => st.ai === r.ai).payload || buildPayload({ ...base, kind: 'stage', round: n.stages.findIndex(x => x.ai === r.ai) + 1 })
        : r.roles.includes('participant') ? buildPayload({ ...base, round: 1 }) : null;
      const summary = r.roles.includes('moderator') ? buildPayload({ ...base, kind: 'summary' }) : null;
      const inv = ai.mode === 'auto' ? providers.invocation(ai, { workdir: '.', key: keyOf(ai) }) : null;
      return { ...r, answer, summary, argvPrompt: !!inv?.argvPrompt, missing: inv?.missing || null, image: turn.images.length ? imageMode(ai) : null };
    });
    let problem = null; try { check(n, est); } catch (e) { problem = { code: e.code, text: e.message, ai: e.ai }; }
    return { recipients: per, stagePreviews, estimate: est, moderator: n.mod, modOutside: n.modOutside, solo: n.solo, problem, redact: n.redact };
  }

  // ---------- 執行 ----------
  async function execStep(ctx, step) {
    const { p, c, t } = ctx, ai = S().ais[step.ai];
    const payload = buildPayload({ project: p, chat: c, turn: t, ai, aiId: step.ai, names: names(), round: step.round, kind: step.kind, step,
      include: t.include, redact: t.redact, table: ctx.table, budget: S().limits.budgetChars, skills: skills() });
    Object.assign(step, { status: 'running', startedAt: Date.now(), sentChars: payload.chars, omitted: payload.omitted, masked: payload.findings.length, attempts: (step.attempts || 0) + 1, error: null });
    t.maskTable = [...ctx.table];
    const busy = { since: step.startedAt, ai: step.ai, round: step.round, kind: step.kind, events: [] };
    active.busy.set(step.id, busy); store.save(); onChange();
    const t0 = Date.now();
    try {
      let text;
      if (ai.mode !== 'auto') {
        text = await new Promise((resolve, reject) => {
          active.manual.set(step.id, { resolve, reject, prompt: payload.prompt, ai: step.ai, round: step.round, kind: step.kind, turnId: t.id, pid: p.id, cid: c.id });
          onChange();
        });
      } else {
        const imgs = step.kind === 'analysis' ? [] : (t.images || []).map(x => ({ path: x.path, mime: x.mime }));
        if (imgs.length && imageMode(ai) === 'tool') copyImages(ctx);   // 只有需要用工具看圖的 AI 參與時，才把圖片放進工作資料夾
        const inv = providers.invocation(step.kind === 'analysis' ? { ...ai, level: 'text', apiWeb: false } : ai, { workdir: ctx.workdir, reduceTraffic: S().privacy.reduceTraffic, images: imgs, key: keyOf(ai), lang: t.lang });   // 查核整理只看文字，不開工具
        if (inv.missing) throw err('missing', `找不到程式 ${inv.missing}`);
        if (inv.missingKey) throw Object.assign(new Error('沒有金鑰'), { code: 'API', kind: 'apikey' });
        step.via = inv.api ? 'api' : 'cli';
        const r = await runCli(inv, payload.prompt, { cwd: ctx.workdir, timeoutMs: S().limits.timeoutMin * 60000, signal: active.ac.signal,
          onEvent: ev => { if (ev.type === 'tool' && ev.kind) { busy.events.push(ev); if (busy.events.length > 60) busy.events.shift(); } busy.last = ev; onChange(); } });
        text = r.text; step.usage = r.usage || null; step.events = r.events.filter(e => e.type === 'tool').slice(0, 60);
        if (r.rateLimit) (S().usage = S().usage || {})[step.ai] = { rateLimit: r.rateLimit, at: Date.now() };
      }
      Object.assign(step, { status: 'ok', text, error: null });
    } catch (e) {
      const k = classify(e);
      Object.assign(step, { status: active.ac.signal.aborted ? 'stopped' : 'error', error: { kind: k.kind, text: k.text, action: k.action, raw: k.raw } });
    } finally {
      step.ms = Date.now() - t0; active.busy.delete(step.id); active.manual.delete(step.id);
      c.updated = Date.now(); store.save(); onChange();
    }
  }

  async function runPending(ctx) {
    const { t } = ctx, aborted = () => active.ac.signal.aborted;
    t.waitingAfter = null;
    if (t.mode === 'relay') {   // 一棒接一棒依序執行，不會有兩位 AI 同時改同一份檔案
      for (;;) {
        const s = live(t).filter(x => x.kind === 'stage' && x.status === 'pending').sort((a, b) => a.round - b.round)[0];
        if (!s || aborted()) return;
        await execStep(ctx, s);
        if (s.status !== 'ok') { t.waitingAfter = s.round; return; }   // 失敗就停下，等使用者重試或結束
        if (t.pause && live(t).some(x => x.status === 'pending')) { t.waitingAfter = s.round; return; }   // 驗收
      }
    }
    const rounds = [...new Set(live(t).filter(s => s.status === 'pending' && s.kind === 'answer').map(s => s.round))].sort((a, b) => a - b);
    for (const r of rounds) {
      if (aborted()) break;
      const steps = live(t).filter(s => s.status === 'pending' && s.kind === 'answer' && s.round === r);
      const autos = steps.filter(s => S().ais[s.ai].mode === 'auto'), manuals = steps.filter(s => !autos.includes(s));
      const a = Promise.all(autos.map(s => execStep(ctx, s)));   // 自動的同時進行，手動的依序貼上
      for (const s of manuals) { if (aborted()) break; await execStep(ctx, s); }
      await a;
      if (r > 1) {   // 收斂提示：這一輪和上一輪的文字重疊很高時，建議直接總結或改成針對分歧查證
        const prev = live(t).filter(x => x.kind === 'answer' && x.round === r - 1 && x.status === 'ok').map(x => x.text);
        const cur = live(t).filter(x => x.kind === 'answer' && x.round === r && x.status === 'ok');
        for (const x of cur) x.novelty = novelty(x.text, prev);
        const avg = cur.length ? cur.reduce((n, x) => n + x.novelty, 0) / cur.length : 1;
        t.hints = (t.hints || []).filter(h => h.round !== r);
        if (cur.length && avg < 0.25) t.hints.push({ code: 'low_novelty', round: r, avg: Math.round(avg * 100) / 100 });
      }
      // 每輪後暫停：還有後續輪次或總結時停下來，等使用者補充、略過或決定直接總結
      if (t.pause && !aborted() && live(t).some(s => s.status === 'pending')) { t.waitingAfter = r; return; }
    }
    const sum = live(t).find(s => s.kind === 'summary' && s.status === 'pending');
    if (sum && !aborted()) {
      const okLast = live(t).some(s => s.kind === 'answer' && !s.userSkipped && s.round === lastRound(t) && s.status === 'ok');
      if (okLast) await execStep(ctx, sum);
      else Object.assign(sum, { status: 'skipped', error: { kind: 'skipped', text: '最後一輪沒有成功的回答，主持人沒有內容可以整理。' } });
    }
    const an = live(t).find(s => s.kind === 'analysis' && s.status === 'pending');
    if (an && !aborted()) { await execStep(ctx, an); if (an.status === 'ok') t.analysis = parseAnalysis(an.text, t, names()); }
  }

  function finish(ctx) {
    const { t } = ctx;
    if (active.ac.signal.aborted) t.stopped = true;
    Object.assign(t, computeStatus(t));
    const sum = live(t).filter(s => s.kind === 'summary' && s.status === 'ok').pop();
    const solo = live(t).filter(s => s.kind === 'answer' && s.status === 'ok').pop();
    const lastStage = live(t).filter(s => s.kind === 'stage' && s.status === 'ok').sort((a, b) => a.round - b.round).pop();
    t.summary = t.mode === 'relay' ? (t.status === 'done' && lastStage ? lastStage.text : '') : t.ids.length > 1 ? (sum ? sum.text : '') : (solo ? solo.text : '');
    t.finishedAt = Date.now();
  }

  function launch(ctx) {
    if (active) throw err('busy', '已有討論在進行中，請等它結束或按中止');
    active = { pid: ctx.p.id, cid: ctx.c.id, turnId: ctx.t.id, ac: new AbortController(), manual: new Map(), busy: new Map(), at: Date.now() };
    ctx.t.status = 'running'; ctx.t.stopped = false; ctx.t.reasons = []; ctx.t.stopReason = null;
    ctx.workdir = workdirFor(store.paths.workRoot, ctx.p.id, ctx.c.id);
    ctx.table = new Map(ctx.t.maskTable || []);
    copyMaterials(ctx);
    store.save(); onChange();
    const maxMin = S().limits.maxMinutes || 0;   // 整場討論的時間上限，到了就停止並註明原因
    const limit = maxMin ? setTimeout(() => { if (active && active.turnId === ctx.t.id) { ctx.t.stopReason = 'time_limit'; stop(); } }, maxMin * 60000) : null;
    if (limit && limit.unref) limit.unref();
    const done = runPending(ctx).catch(e => { ctx.t.engineError = e.message; }).finally(() => { clearTimeout(limit); finish(ctx); active = null; store.save(); onChange(); setImmediate(onIdle); });
    return { turnId: ctx.t.id, done };
  }

  function start(req) {
    if (active) throw err('busy', '已有討論在進行中，請等它結束或按中止');
    const n = normalize(req), est = estimate(n); check(n, est);
    const { p, c } = find(req.pid, req.cid);
    if (!c) throw err('input', '找不到對話');
    const t = { id: uid(), lang: S().lang, q: n.q, at: Date.now(),   // 提示語言跟著送出時的介面語言，重試與再一輪沿用
      mode: n.mode, rounds: n.rounds, ids: n.ids, mod: n.mod, modOutside: n.modOutside,
      include: n.include, redact: n.redact, notes: [], steps: [], pause: n.pause, quote: n.quote, brief: n.brief, stages: n.stages || undefined, roles: n.roles || undefined, outputTemplate: n.outputTemplate, materials: n.materials, images: pickImages(c, n.images),
      levels: Object.fromEntries(recipients(n).map(r => [r.ai, r.mode === 'manual' ? 'manual' : r.level])) };
    if (n.relay) n.stages.forEach((x, i) => t.steps.push({ id: uid(), kind: 'stage', round: i + 1, ai: x.ai, status: 'pending', attempts: 0 }));
    else for (let r = 1; r <= n.rounds; r++) for (const id of n.ids) t.steps.push({ id: uid(), kind: 'answer', round: r, ai: id, status: 'pending', attempts: 0 });
    if (!n.solo && !n.relay) t.steps.push({ id: uid(), kind: 'summary', round: null, ai: n.mod, status: 'pending', attempts: 0 });
    if (!c.turns.length) c.title = shortTitle(n.q);
    c.turns.push(t);
    return launch({ p, c, t });
  }

  // launch 會處理所有待執行的步驟。只做一次的操作必須等上一批結束。
  function checkUnfinished(t, allowPending = false) {
    if (live(t).some(s => s.status === 'interrupted' || (!allowPending && s.status === 'pending'))) {
      throw err('resume_first', '還有未完成的步驟，請先續跑。');
    }
  }

  // 先估整批步驟的上限（含後續輪次、主持和手動貼上），確認前不變更任何舊步驟。
  function estimateSteps(t, steps) {
    // 最後一輪既沒有成功回答，也不會再嘗試時，runPending 會略過總結。
    const last = lastRound(t);
    const canSummarize = live(t).some(s => s.kind === 'answer' && s.round === last && s.status === 'ok' && !s.userSkipped) ||
      steps.some(s => s.kind === 'answer' && s.round === last);
    if (!canSummarize) steps = steps.filter(s => s.kind !== 'summary');
    const ais = steps.map(s => S().ais[s.ai]);
    const auto = ais.filter(a => a.mode === 'auto').length;
    if (auto > S().limits.maxCalls) throw err('limit', '超過呼叫上限');
    return { total: steps.length, auto, manual: steps.length - auto, api: ais.filter(a => providers.isApi(a)).length,
      summary: steps.filter(s => s.kind === 'summary').length };
  }
  function checkApi(estimate, confirmedApi) {
    if (estimate.api !== confirmedApi) throw err('confirm_api', 'API 呼叫次數有變動，請重新整理後再確認。', { estimate });
  }

  // 重試指定的回答或棒次。多人討論一併更新主持總結，先前成功的回答保留。
  function retry({ pid, cid, turnId, stepIds = [], summary = false, mod, modOutside, confirmedApi = 0 }) {
    if (active) throw err('busy', '已有討論在進行中，請等它結束或按中止');
    const { p, c, t } = find(pid, cid, turnId);
    if (!t) throw err('input', '找不到這次討論');
    checkUnfinished(t, !summary);
    const current = live(t), max = S().limits.maxRetries + 1;
    const retrying = current.filter(s => stepIds.includes(s.id) && ['answer', 'stage'].includes(s.kind) &&
      !s.userSkipped && ['error', 'stopped', 'skipped'].includes(s.status));
    if (summary ? stepIds.length || t.ids.length < 2 || t.mode === 'relay' : !retrying.length) throw err('input', '沒有可以重試的步驟');
    for (const s of retrying) {
      if ((s.attempts || 0) >= max) throw err('limit', `${S().ais[s.ai]?.name || s.ai} 第 ${s.round} 輪已重試 ${s.attempts} 次，達到上限。`);
    }
    const next = retrying.map(s => ({ id: uid(), kind: s.kind, round: s.round, ai: s.ai, status: 'pending', attempts: s.attempts || 0, retryOf: s.id }));
    let old;
    if (t.mode !== 'relay' && t.ids.length > 1) {
      old = current.filter(x => x.kind === 'summary').pop();
      const m = mod || old?.ai || t.mod;
      if (!t.ids.includes(m) && !(modOutside === true || (m === t.mod && t.modOutside))) throw err('moderator', '主持人必須是已勾選的 AI，或明確同意讓未參與的 AI 主持');
      next.push({ id: uid(), kind: 'summary', round: null, ai: m, status: 'pending', attempts: old?.ai === m ? old.attempts || 0 : 0 });
    }
    const pending = current.filter(s => s.status === 'pending' && s !== old);
    const estimate = estimateSteps(t, [...pending, ...next]);
    if (summary && !estimate.summary) throw err('input', '最後一輪沒有成功的回答，主持人沒有內容可以整理。');
    checkApi(estimate, confirmedApi);

    for (const s of retrying) {
      s.superseded = true;
      for (const later of current) if (later.kind === 'answer' && later.round > s.round && later.status === 'ok') later.stale = true;
    }
    if (old) old.superseded = true;
    t.steps.push(...next);
    return launch({ p, c, t });
  }

  // 續跑：已完成的不重送；中斷的步驟（可能已送出）要 resend:true 才會重送
  function resume({ pid, cid, turnId, resend = false, confirmedApi = 0 }) {
    if (active) throw err('busy', '已有討論在進行中，請等它結束或按中止');
    const { p, c, t } = find(pid, cid, turnId);
    if (!t) throw err('input', '找不到這次討論');
    const pending = live(t).filter(s => s.status === 'pending' || s.status === 'interrupted');
    if (!pending.length) throw err('input', '沒有需要續跑的步驟');
    const interrupted = pending.filter(s => s.status === 'interrupted'), estimate = estimateSteps(t, pending);
    if (interrupted.length && !resend) throw err('confirm', `有 ${interrupted.length} 個步驟在中斷時可能已送出，重新送出會再呼叫一次。`, { estimate, steps: interrupted.map(s => ({ id: s.id, ai: s.ai, round: s.round, kind: s.kind })) });
    checkApi(estimate, confirmedApi);
    for (const s of interrupted) { s.superseded = true; t.steps.push({ id: uid(), kind: s.kind, round: s.round, ai: s.ai, status: 'pending', attempts: s.attempts || 0, retryOf: s.id }); }
    return launch({ p, c, t });
  }

  // 再討論一輪：新增一輪回答並重做總結
  function more({ pid, cid, turnId, confirmedApi = 0 }) {
    if (active) throw err('busy', '已有討論在進行中，請等它結束或按中止');
    const { p, c, t } = find(pid, cid, turnId);
    if (!t || t.ids.length < 2 || t.mode === 'relay') throw err('input', '只有多個 AI 的討論才能再加一輪（分工接力請用退回修改或建立分支）');
    checkUnfinished(t);
    const est = estimate({ ...t, solo: false, rounds: 1 });
    if (est.auto > S().limits.maxCalls) throw err('limit', '超過呼叫上限');
    if (est.api !== confirmedApi) throw err('confirm_api', 'API 呼叫次數有變動，請重新整理後再確認。');
    t.rounds += 1;
    for (const id of t.ids) t.steps.push({ id: uid(), kind: 'answer', round: t.rounds, ai: id, status: 'pending', attempts: 0 });
    const old = live(t).filter(x => x.kind === 'summary').pop(); if (old) old.superseded = true;
    t.steps.push({ id: uid(), kind: 'summary', round: null, ai: t.mod, status: 'pending', attempts: 0 });
    return launch({ p, c, t });
  }

  // 每輪後介入：補充指示、略過下一輪的某位 AI、繼續、改成自動跑完、直接總結或停在這裡
  function intervene({ pid, cid, turnId, note, skip = [], action = 'continue' }) {
    const { p, c, t } = find(pid, cid, turnId);
    if (!t || t.status !== 'waiting' || active) throw err('input', '這場討論目前不在等待你介入的狀態');
    const after = t.waitingAfter;
    if (String(note || '').trim()) t.notes.push({ round: after, text: String(note).trim().slice(0, 4000), at: Date.now() });
    const userSkip = s => Object.assign(s, { status: 'skipped', userSkipped: true, error: { kind: 'skipped', text: '你選擇略過' } });
    for (const s of live(t)) if (s.status === 'pending' && s.kind === 'answer' && s.round === after + 1 && skip.includes(s.ai)) userSkip(s);
    if (action === 'summarize' || action === 'stop') for (const s of live(t)) if (s.status === 'pending' && s.kind === 'answer') userSkip(s);
    if (action === 'stop') { for (const s of live(t)) if (s.status === 'pending') userSkip(s); t.stopped = true; t.waitingAfter = null; Object.assign(t, computeStatus(t)); store.save(); onChange(); return { turnId: t.id, done: Promise.resolve() }; }
    if (action === 'revise') {   // 退回修改：同一棒重做，帶上意見與上一版；後面的棒次不受影響
      if (t.mode !== 'relay') throw err('input', '只有分工接力可以退回修改');
      const fb = String(note || '').trim(); if (!fb) throw err('input', '請寫下要修改的地方');
      t.notes.pop();   // 修改意見只給這一棒，不當成全體補充
      const old = live(t).filter(x => x.kind === 'stage' && x.round === after && x.status === 'ok').pop();
      if (!old) throw err('input', '找不到這一棒的產出');
      old.superseded = true;
      t.steps.push({ id: uid(), kind: 'stage', round: after, ai: old.ai, status: 'pending', attempts: 0, revision: { feedback: fb.slice(0, 4000), previous: old.text, of: old.id } });
    }
    if (action === 'auto') t.pause = false;
    return launch({ p, c, t });
  }

  // 這次提問附的圖片（只接受這個對話已上傳的圖片）
  function pickImages(c, ids) { return (ids || []).map(id => (c?.attachments || []).find(a => a.id === id)).filter(Boolean).map(({ id, name, file, path: p, mime, bytes }) => ({ id, name, file, path: p, mime, bytes })); }
  function copyImages(ctx) {
    for (const im of ctx.t.images || []) {
      try { const dst = resolveInside(ctx.workdir, 'attachments/' + im.file); fs.mkdirSync(path.dirname(dst), { recursive: true }); if (!fs.existsSync(dst)) fs.copyFileSync(im.path, dst); } catch {}
    }
  }

  // 共用資料裡「分享給所有 AI」的檔案放進工作資料夾 materials/，讓有讀取權限的 AI 能直接讀；只分享給部分 AI 的不放，避免繞過分享對象
  function copyMaterials(ctx) {
    const mats = (ctx.p.materials || []).filter(m => m.kind === 'file' && m.share === 'all' && m.fileName && (ctx.t.materials ? ctx.t.materials.includes(m.id) : m.auto !== false));
    for (const m of mats) {
      try { const file = resolveInside(ctx.workdir, 'materials/' + m.fileName); fs.mkdirSync(path.dirname(file), { recursive: true }); if (!fs.existsSync(file)) fs.writeFileSync(file, m.text || ''); } catch {}
    }
  }

  // 共識、分歧與證據整理：程式只核對發言席位與讀取網址，無法判斷內容是否屬實。
  function analyze({ pid, cid, turnId, ai, allowOutside = false, confirmedApi = 0 }) {
    if (active) throw err('busy', '已有討論在進行中，請等它結束或按中止');
    const { p, c, t } = find(pid, cid, turnId);
    if (!t) throw err('input', '找不到這次討論');
    checkUnfinished(t);
    if (!S().ais[ai]) throw err('input', '請選擇負責整理的 AI');
    if (!t.ids.includes(ai) && !allowOutside) throw err('moderator', `${S().ais[ai].name} 沒有參與這場討論，整理時會收到所有 AI 的發言。請改選參與者，或明確同意。`, { ai });
    if (providers.needsAck(S().ais[ai])) throw err('ack', `${S().ais[ai].name} 需要先在 AI 設定確認權限風險`, { ai });
    if (!analysisAnswers(t).length) throw err('input', '還沒有成功的回答可以整理');
    checkApi(estimateSteps(t, [{ ai, kind: 'analysis' }]), confirmedApi);
    const old = live(t).find(s => s.kind === 'analysis'); if (old) old.superseded = true;
    t.steps.push({ id: uid(), kind: 'analysis', round: null, ai, status: 'pending', attempts: 0 });
    return launch({ p, c, t });
  }

  function stop() {
    if (!active) return false;
    active.ac.abort();
    for (const m of active.manual.values()) m.reject(Object.assign(new Error('已中止'), { code: 'ABORT' }));
    return true;
  }
  // 手動貼上：回覆一定要對到當初要求的那一步，避免送進錯誤的對話
  function manual({ stepId, text }) {
    const m = active && active.manual.get(stepId);
    if (!m) throw err('input', '這個手動貼上的步驟已經結束或不存在，回覆沒有被送出。');
    if (!String(text || '').trim()) throw err('input', '請貼上回覆內容');
    m.resolve(String(text)); return true;
  }
  function state() {
    if (!active) return null;
    return { pid: active.pid, cid: active.cid, turnId: active.turnId, at: active.at,
      busy: [...active.busy].map(([id, b]) => ({ stepId: id, ai: b.ai, round: b.round, kind: b.kind, since: b.since, last: b.last || null, events: b.events.slice(-8) })),
      manual: [...active.manual].map(([id, m]) => ({ stepId: id, ai: m.ai, round: m.round, kind: m.kind, prompt: m.prompt, pid: m.pid, cid: m.cid })) };
  }

  return { preview, start, retry, resume, more, stop, manual, state, intervene, analyze, recipients: req => recipients(normalize(req)), get busy() { return !!active; } };
}

// 新提示使用 id:代號。舊提示可能回傳名稱或代號，遇到同名、缺席或沒有有效回答時不猜測。
function analysisSeats(turn, names, warnings) {
  const speakers = new Set(analysisAnswers(turn).map(s => s.ai));
  const seats = new Set([...(turn.ids || []), ...(turn.steps || []).map(s => s.ai).filter(Boolean)]);
  const aliases = new Map(), name = id => names[id]?.trim() || id;
  for (const id of seats) {
    for (const key of [id.toLowerCase(), name(id).toLowerCase()]) {
      if (!aliases.has(key)) aliases.set(key, new Set());
      aliases.get(key).add(id);
    }
  }
  const resolve = value => {
    const ref = typeof value === 'string' ? value.trim() : '';
    const ids = aliases.get(ref.toLowerCase());
    const id = ref.startsWith('id:') ? ref.slice(3) : ids?.size === 1 ? [...ids][0] : null;
    if (id && speakers.has(id)) return id;
    warnings.add('已排除無法辨認、同名未標明代號，或未成功發言的席位。');
    return null;
  };
  const label = id => aliases.get(name(id).toLowerCase()).size > 1 ? `${name(id)} (${id})` : name(id);
  return { resolve, label };
}

// supported 是整理員的判斷。即使核對到網址，介面也只標示讀取紀錄。
const CLAIM = ['supported', 'inference', 'conflict', 'unverified'];
function parseAnalysis(text, turn, names = {}) {
  const raw = (String(text).match(/```(?:json)?\s*([\s\S]*?)```/) || [])[1] || String(text);
  let j; try { j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch { return { error: '整理結果不是有效的 JSON，請看原文。', raw: String(text).slice(0, 4000) }; }
  const arr = v => Array.isArray(v) ? v : [], str = v => typeof v === 'string' ? v.trim().slice(0, 1000) : '';
  const warnings = new Set(), { resolve, label } = analysisSeats(turn, names, warnings);
  const bySeats = by => [...new Set(arr(by).map(resolve).filter(Boolean))].map(label);
  const multiple = items => {
    if (items.length >= 2) return true;
    warnings.add('共識或分歧若無法對應到至少兩個不同席位，就不列出。');
    return false;
  };
  const consensus = [], disagreements = [];
  for (const x of arr(j.consensus).slice(0, 30)) {
    const point = str(x?.point), by = bySeats(x?.by);
    if (point && multiple(by)) consensus.push({ point, by, reason: str(x.reason) });
  }
  for (const x of arr(j.disagreements).slice(0, 30)) {
    const point = str(x?.point), positions = new Map();
    for (const p of arr(x?.positions)) {
      const id = resolve(p?.by), stance = str(p?.stance);
      if (id && stance && !positions.has(id)) positions.set(id, { by: label(id), stance, reason: str(p.reason) });
    }
    const rows = [...positions.values()];
    if (point && multiple(rows)) disagreements.push({ point, positions: rows });
  }
  const records = readSources(turn), read = new Set(records.map(x => normUrl(x.url)));
  const claims = arr(j.claims).slice(0, 40).filter(c => str(c?.claim)).map(c => {
    const by = bySeats(c.by);
    const sources = [...new Set(arr(c.sources).filter(u => typeof u === 'string' && u.length <= 1000).map(str).filter(normUrl))].slice(0, 8);
    const readHits = sources.filter(u => read.has(normUrl(u)));
    let status = CLAIM.includes(c.status) ? c.status : 'unverified', check = '';
    if (status === 'supported' && !readHits.length) {
      status = sources.length ? 'cited' : 'unverified';
      check = sources.length ? '有引用網址，但本程式沒有看到任何 AI 讀取這些網址的紀錄' : '沒有附來源';
    }
    if (!by.length) { status = 'unverified'; check = '找不到這項主張的發言者，請核對原文。'; }
    return { claim: str(c.claim), by, sources, readHits, status, note: str(c.note), check };
  });
  return {
    consensus, disagreements, claims, warnings: [...warnings], sources: records, at: Date.now(),
    toVerify: arr(j.toVerify).slice(0, 30).map(str).filter(Boolean), toDecide: arr(j.toDecide).slice(0, 30).map(str).filter(Boolean),
  };
}

module.exports = { createEngine, parseAnalysis, novelty };
