// 用使用者自己的 API 金鑰直接呼叫各家官方 API：不經過 CLI，也沒有任何工具碰得到這台電腦
// 金鑰只放在要求的標頭裡；不寫進紀錄、錯誤訊息、設定、備份或匯出檔
const fs = require('fs');

// model：沒有另外選模型時使用的預設值；list：從官方模型清單挑出能聊天的
const APIS = {
  claude: { name: 'Claude API', host: 'https://api.anthropic.com', keyPage: 'https://platform.claude.com/settings/keys', model: 'claude-opus-5-6', kind: 'claude', list: '/v1/models?limit=100', chat: () => true },
  codex: { name: 'OpenAI API', host: 'https://api.openai.com', keyPage: 'https://platform.openai.com/api-keys', model: 'gpt-6.3-astra', kind: 'responses', list: '/v1/models', chat: id => /^(gpt-|o\d)/.test(id) && !/audio|realtime|image|transcribe|tts|search|embedding|instruct|live|voice/.test(id) },
  gemini: { name: 'Gemini API', host: 'https://generativelanguage.googleapis.com', keyPage: 'https://aistudio.google.com/apikey', model: 'gemini-3.8-flash', kind: 'gemini', list: '/v1beta/models?pageSize=200', chat: id => /^gemini-/.test(id) && !/image|tts|live|audio|transcribe|embedding|robotics|decision|omni|banana/.test(id) },
  grok: { name: 'Grok API', host: 'https://api.grok.com', keyPage: 'https://console.x.ai', model: 'grok-4.7', kind: 'responses', list: '/v1/models', chat: id => /^grok-/.test(id) && !/imagine|voice|image|video/.test(id) },
  muse: { name: 'Meta Model API', host: 'https://api.meta.ai', keyPage: 'https://dev.meta.ai', model: 'muse-spark-1.3', kind: 'responses', list: '/v1/models', chat: id => /^muse-(spark|wonder|ember)/.test(id) },
};
// 測試用：指向這台電腦上的模擬服務；只接受本機位址
function hostOf(provider) {
  const fake = process.env.RT_FAKE_API;
  return fake && /^http:\/\/127\.0\.0\.1:\d+$/.test(fake) ? `${fake}/${provider}` : APIS[provider].host;
}
function headersFor(provider, key) {
  const h = { 'content-type': 'application/json' };
  if (APIS[provider].kind === 'claude') return { ...h, 'x-api-key': key, 'anthropic-version': '2026-10-21' };
  if (APIS[provider].kind === 'gemini') return { ...h, 'x-goog-api-key': key };
  return { ...h, authorization: 'Bearer ' + key };
}
// 金鑰只收可列印的英數符號：貼到多餘的空白、換行或說明文字時，在存檔前就擋下來
const cleanKey = k => { const s = String(k || '').trim().replace(/^["']|["']$/g, ''); return /^[\x21-\x7e]{16,400}$/.test(s) ? s : ''; };
// 有些服務會在錯誤訊息裡附上部分金鑰，一律移除
const hide = (msg, key) => String(msg || '').split(key).join('（金鑰）').replace(/\b(sk|xai|AIza|LLM)[-_A-Za-z0-9*.|]{8,}/g, '（金鑰）').slice(0, 500);

const fail = (kind, message, extra = {}) => Object.assign(new Error(message), { code: 'API', kind, ...extra });
function httpError(status, body, key) {
  let j = null; try { j = JSON.parse(body); } catch {}
  const e = Array.isArray(j) ? j[0]?.error : j?.error, msg = hide(typeof e === 'string' ? e : e?.message || body || `HTTP ${status}`, key), code = String(e?.code || j?.code || e?.type || '');
  const kind = status === 401 || /API[ _]key not valid|incorrect API key|invalid.{0,3}(x-)?api.key|api_key_invalid/i.test(msg + code) ? 'apikey'
    : status === 402 || /insufficient_quota|credit balance|billing|payment|no credits|spending limit/i.test(msg + code) ? 'billing'
    : status === 429 ? 'quota' : status === 403 ? 'apikey' : status === 404 ? 'model'
    : /context (window|length)|prompt is too long|too many tokens|exceeds the maximum/i.test(msg) ? 'toolong'
    : status >= 500 ? 'server' : 'other';
  return fail(kind, `HTTP ${status}：${msg}`, { status });
}

// 逐段讀取 SSE；中文可能被切在兩段中間，交給串流解碼器處理
async function* sse(res) {
  const dec = new TextDecoder(); let buf = '';
  const parse = b => { const d = b.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n'); if (!d || d === '[DONE]') return null; try { return JSON.parse(d); } catch { return null; } };
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true }).replace(/\r/g, '');
    for (let i; (i = buf.indexOf('\n\n')) >= 0;) { const j = parse(buf.slice(0, i)); buf = buf.slice(i + 2); if (j) yield j; }
  }
  const j = parse(buf); if (j) yield j;
}
const tool = (kind, name, extra) => ({ type: 'tool', phase: 'end', name, kind, ...extra });
const b64 = im => fs.readFileSync(im.path).toString('base64');

// 每種格式：body(這次要送的內容) 與 read(逐段讀回應)；read 把結果填進 out
const KINDS = {
  claude: {
    url: () => '/v1/messages',
    body({ model, web, images, prompt, more }) {
      const old = /haiku-4|sonnet-4-5|opus-4-5/.test(model);   // 舊模型用基本版的搜尋工具
      const b = { model, max_tokens: old ? 32000 : 64000, stream: true, messages: [{ role: 'user', content: [...images.map(im => ({ type: 'image', source: { type: 'base64', media_type: im.mime, data: b64(im) } })), { type: 'text', text: prompt }] }, ...more] };
      if (web) b.tools = [{ type: old ? 'web_search_20250305' : 'web_search_20260318', name: 'web_search', max_uses: 8 }, { type: old ? 'web_fetch_20250910' : 'web_fetch_20260318', name: 'web_fetch', max_uses: 8 }];
      // 安全機制誤擋時，由官方在同一次呼叫裡換另一個 Claude 模型回答
      if (/^claude-(opus-5|sonnet-5-[56]|fable-5-[12])/.test(model)) b.fallbacks = 'default';
      return b;
    },
    headers: b => (b.fallbacks ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' } : {}),
    async read(res, out, emit) {
      const blocks = [], json = [];
      for await (const j of sse(res)) {
        if (j.type === 'message_start') { out.usage.input_tokens += j.message?.usage?.input_tokens || 0; out.model = j.message?.model || out.model; }
        else if (j.type === 'content_block_start') {
          blocks[j.index] = { ...j.content_block }; json[j.index] = '';
          const c = j.content_block;
          if (c.type === 'thinking') emit({ type: 'thinking' });
          if (c.type === 'web_fetch_tool_result' && c.content?.url) emit(tool('web', 'web_fetch', { url: String(c.content.url).slice(0, 500) }));
        } else if (j.type === 'content_block_delta') {
          const c = blocks[j.index], d = j.delta; if (!c) continue;
          if (d.type === 'text_delta') { c.text = (c.text || '') + d.text; emit({ type: 'text' }); }
          else if (d.type === 'input_json_delta') json[j.index] += d.partial_json;
          else if (d.type === 'thinking_delta') c.thinking = (c.thinking || '') + d.thinking;
          else if (d.type === 'signature_delta') c.signature = d.signature;
          else if (d.type === 'citations_delta') (c.citations = c.citations || []).push(d.citation);
        } else if (j.type === 'content_block_stop') {
          const c = blocks[j.index]; if (!c) continue;
          if (json[j.index]) try { c.input = JSON.parse(json[j.index]); } catch {}
          if (c.type === 'server_tool_use' && c.name === 'web_search') emit(tool('search', 'web_search', { phase: 'start', query: String(c.input?.query || '').slice(0, 300) }));
          for (const x of c.citations || []) if (x.url) out.cites.push({ url: x.url, title: x.title });
        } else if (j.type === 'message_delta') { out.stop = j.delta?.stop_reason || out.stop; out.usage.output_tokens += j.usage?.output_tokens || 0; }
        else if (j.type === 'error') throw fail(/overloaded|api_error/.test(j.error?.type) ? 'server' : 'other', j.error?.message || 'error');
      }
      const list = blocks.filter(Boolean), last = list.map(c => /_tool_result$/.test(c.type)).lastIndexOf(true);
      const text = xs => xs.filter(c => c.type === 'text').map(c => c.text).join('');
      out.text = text(list.slice(last + 1)) || text(list);
      if (out.stop === 'refusal') throw fail('refusal', 'refusal');
      if (out.stop === 'max_tokens' || out.stop === 'model_context_window_exceeded') out.truncated = true;
      if (out.stop === 'pause_turn') return [{ role: 'assistant', content: list }];   // 伺服器端工具用到一半，原樣送回接著做
    },
  },
  // OpenAI、xAI 與 Meta 都用 Responses 格式；store:false 請對方不要保留這次對話供之後取用
  responses: {
    url: () => '/v1/responses',
    body({ model, web, images, prompt }) {
      return { model, stream: true, store: false, ...(web ? { tools: [{ type: 'web_search' }] } : {}),
        input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }, ...images.map(im => ({ type: 'input_image', image_url: `data:${im.mime};base64,${b64(im)}` }))] }] };
    },
    async read(res, out, emit) {
      let done = null;
      for await (const j of sse(res)) {
        if (j.type === 'response.output_text.delta') { out.text += j.delta || ''; emit({ type: 'text' }); }
        else if (j.type === 'response.output_item.added' && j.item?.type === 'reasoning') emit({ type: 'thinking' });
        else if (j.type === 'response.output_item.done' && j.item?.type === 'web_search_call') {
          const a = j.item.action || {};
          if (a.url) emit(tool('web', 'open_page', { url: String(a.url).slice(0, 500) }));
          else emit(tool('search', 'web_search', { query: String(a.query || (a.queries || []).join('、')).slice(0, 300) }));
        } else if (j.type === 'response.completed' || j.type === 'response.incomplete') done = j.response || {};
        else if (j.type === 'response.failed' || j.type === 'error') { const e = j.response?.error || j.error || j; throw fail(/rate_limit/.test(e.code) ? 'quota' : /server_error|overloaded/.test(e.code) ? 'server' : 'other', String(e.message || e.code || 'error')); }
      }
      if (!done) throw fail('network', 'stream ended early');
      // 最後一則訊息才是回答；前面可能有「我先查一下」這類過程文字
      const msg = (done.output || []).filter(x => x.type === 'message').pop(), parts = msg?.content || [];
      const text = parts.filter(c => c.type === 'output_text').map(c => c.text).join('');
      if (text) out.text = text;
      if (!text && parts.some(c => c.type === 'refusal')) throw fail('refusal', 'refusal');
      for (const c of parts) for (const a of c.annotations || []) if (a.type === 'url_citation' && a.url) out.cites.push({ url: a.url, title: a.title });
      out.model = done.model || out.model; if (done.usage) out.usage = { input_tokens: done.usage.input_tokens, output_tokens: done.usage.output_tokens };
      if (done.status === 'incomplete') { if (done.incomplete_details?.reason === 'content_filter') throw fail('refusal', 'content_filter'); out.truncated = true; }
    },
  },
  gemini: {
    url: model => `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    body({ web, images, prompt }) {
      return { contents: [{ role: 'user', parts: [...images.map(im => ({ inlineData: { mimeType: im.mime, data: b64(im) } })), { text: prompt }] }], ...(web ? { tools: [{ googleSearch: {} }, { urlContext: {} }] } : {}) };
    },
    async read(res, out, emit) {
      let ended = false; const asked = new Set();
      for await (const j of sse(res)) {
        if (j.error) throw httpError(j.error.code || 500, JSON.stringify(j), out.key);
        if (j.promptFeedback?.blockReason) throw fail('refusal', j.promptFeedback.blockReason);
        const c = (j.candidates || [])[0], u = j.usageMetadata;
        if (u) out.usage = { input_tokens: u.promptTokenCount, output_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) };
        if (j.modelVersion) out.model = j.modelVersion;
        if (!c) continue;
        for (const p of c.content?.parts || []) { if (p.thought) emit({ type: 'thinking' }); else if (p.text) { out.text += p.text; emit({ type: 'text' }); } }
        for (const q of c.groundingMetadata?.webSearchQueries || []) if (!asked.has(q)) { asked.add(q); emit(tool('search', 'google_search', { query: String(q).slice(0, 300) })); }
        for (const g of c.groundingMetadata?.groundingChunks || []) if (g.web?.uri) out.cites.push({ url: g.web.uri, title: g.web.title });
        for (const m of c.urlContextMetadata?.urlMetadata || []) if (/SUCCESS/.test(m.urlRetrievalStatus) && !asked.has(m.retrievedUrl)) { asked.add(m.retrievedUrl); emit(tool('web', 'url_context', { url: String(m.retrievedUrl).slice(0, 500) })); }
        if (c.finishReason) { ended = true; if (/SAFETY|PROHIBITED|BLOCKLIST|SPII|RECITATION/.test(c.finishReason)) throw fail('refusal', c.finishReason); if (c.finishReason === 'MAX_TOKENS') out.truncated = true; }
      }
      if (!ended) throw fail('network', 'stream ended early');
    },
  },
};

// 回答裡沒有寫出網址的引用來源，補在最後
function withSources(text, cites, en) {
  const seen = new Set(), list = cites.filter(c => /^https?:\/\//.test(c.url) && !text.includes(c.url) && !seen.has(c.url) && seen.add(c.url)).slice(0, 12);
  if (!list.length) return text;
  return `${text}\n\n${en ? 'Sources:' : '來源：'}\n` + list.map(c => `- [${String(c.title || c.url).replace(/[[\]\n]/g, ' ').slice(0, 120)}](${c.url})`).join('\n');
}

// 和 runner.run 回傳相同的格式，討論引擎不必分辨是 CLI 還是 API
async function runApi(inv, prompt, { timeoutMs = 600000, signal, onEvent = () => {} } = {}) {
  const K = KINDS[APIS[inv.provider].kind], key = inv.key, t0 = Date.now(), events = [], ac = new AbortController();
  let why = null;
  const stop = w => { why = why || w; ac.abort(); }, timer = setTimeout(() => stop('timeout'), timeoutMs), onAbort = () => stop('abort');
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort); }
  const emit = ev => { ev.t = Date.now() - t0; if (events.length < 300 && ev.type !== 'text') events.push(ev); onEvent(ev); };
  const out = { text: '', cites: [], usage: { input_tokens: 0, output_tokens: 0 }, model: inv.model, key, stop: null, truncated: false };
  try {
    const more = []; let noStore = false;
    for (let i = 0; i < 6; i++) {
      const body = K.body({ model: inv.model, web: inv.web, images: inv.images || [], prompt, more }); if (noStore) delete body.store;
      const res = await fetch(hostOf(inv.provider) + K.url(inv.model), { method: 'POST', redirect: 'error', signal: ac.signal, headers: { ...headersFor(inv.provider, key), ...(K.headers ? K.headers(body) : {}) }, body: JSON.stringify(body) });
      if (!res.ok) {
        const t = await res.text();
        if (res.status === 400 && body.store === false && /\bstore\b/.test(t)) { noStore = true; continue; }   // 這家不支援 store 參數時照樣送出
        throw httpError(res.status, t, key);
      }
      const next = await K.read(res, out, emit);
      if (!next) break;
      more.push(...next);
    }
    if (!out.text.trim()) throw fail('other', '沒有收到文字回答');
    let text = withSources(out.text.trim(), out.cites, inv.lang === 'en');
    if (out.truncated) text += inv.lang === 'en' ? '\n\n(The answer reached its length limit and stops here.)' : '\n\n（回答到達長度上限，內容到這裡為止。）';
    return { text, usage: { model: out.model, ...out.usage }, rateLimit: null, events, ms: Date.now() - t0 };
  } catch (e) {
    if (why === 'timeout') throw Object.assign(new Error(`逾時（${Math.round(timeoutMs / 60000) || 1} 分鐘）`), { code: 'TIMEOUT' });
    if (why === 'abort') throw Object.assign(new Error('已中止'), { code: 'ABORT' });
    if (e.code === 'API') { e.message = hide(e.message, key); throw e; }
    throw fail('network', hide(e.cause?.code || e.cause?.message || e.message, key));
  } finally { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); }
}

// 這把金鑰能用的模型；同時當成免費的金鑰檢查（不會產生回答，不計費）
async function listModels(provider, key, { timeoutMs = 20000 } = {}) {
  const A = APIS[provider]; let res;
  try { res = await fetch(hostOf(provider) + A.list, { headers: headersFor(provider, key), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw fail('network', hide(e.cause?.code || e.message, key)); }
  const t = await res.text(); if (!res.ok) throw httpError(res.status, t, key);
  let j = {}; try { j = JSON.parse(t); } catch {}
  const list = (j.data || j.models || []).map(m => ({ id: String(m.id || m.name || '').replace(/^models\//, ''), name: m.display_name || m.displayName || '', ok: !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent') }));
  return list.filter(m => m.ok && m.id && A.chat(m.id)).map(m => ({ id: m.id, name: m.name || m.id }));
}

module.exports = { APIS, runApi, listModels, cleanKey, hide };
