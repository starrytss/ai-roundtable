// 模擬各家官方 API（只用於自動測試與開發，只在這台電腦上）：檢查標頭與內容格式，再用真實的 SSE 格式回應
// 網址第一段是供應商代號：/claude/v1/messages、/codex/v1/responses、/gemini/v1beta/models/…
import http from 'node:http';
export const GOOD = 'sk-test-good-key-1234567890abcd';
export function startFakeApi({ rules = {}, port = 0 } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', d => body += d); req.on('end', () => {
      const [, provider, ...rest] = req.url.split('/'), url = '/' + rest.join('/'), key = req.headers['x-api-key'] || req.headers['x-goog-api-key'] || (req.headers.authorization || '').replace('Bearer ', '');
      const b = body ? JSON.parse(body) : null, rule = rules[provider] || 'ok';
      const prompt = !b ? '' : provider === 'claude' ? b.messages[0].content.find(c => c.type === 'text').text : provider === 'gemini' ? b.contents[0].parts.find(x => x.text).text : typeof b.input === 'string' ? b.input : b.input.at(-1).content.find(c => c.text).text;
      const round = /你是主持人|You are the moderator/.test(prompt) ? 'sum' : (prompt.match(/目前是第 (\d+) 輪|This is round (\d+)\./) || []).slice(1).find(Boolean) || '1';
      calls.push({ provider, method: req.method, url, headers: req.headers, body: b, prompt, round });
      const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      const err = (code, message, type = 'error', c) => json(code, provider === 'gemini' ? { error: { code, message, status: type } } : provider === 'claude' ? { type: 'error', error: { type, message } } : provider === 'grok' ? { code: type, error: message } : { error: { message, type, code: c || type } });
      if (!key.startsWith('sk-test-good')) return provider === 'gemini' ? err(400, 'API key not valid. Please pass a valid API key.', 'INVALID_ARGUMENT') : provider === 'grok' ? err(400, 'Incorrect API key provided: ' + key) : err(401, 'Incorrect API key provided: ' + key, 'authentication_error');
      if (req.method === 'GET') return json(200, provider === 'gemini' ? { models: [{ name: 'models/gemini-3.8-flash', displayName: 'Gemini Flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-embedding-2', supportedGenerationMethods: ['embedContent'] }] }
        : { data: { claude: [{ id: 'claude-opus-5-6', display_name: 'Claude Opus' }], codex: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-realtime' }, { id: 'text-embedding-3' }], grok: [{ id: 'grok-4.7' }, { id: 'grok-imagine-image' }], muse: [{ id: 'muse-spark-1.3' }, { id: 'muse-image-2.0' }] }[provider] || [] });
      if (rule === 'quota') return err(429, 'Rate limit reached', 'rate_limit_error');
      if (rule === 'billing') return err(429, 'You exceeded your current quota', 'insufficient_quota');
      if (rule === 'nomodel') return err(404, 'model not found', 'not_found_error');
      if (rule === 'busy') return err(529, 'Overloaded', 'overloaded_error');
      if (rule === 'hang') return;
      if (rule === 'nostore' && b.store === false) return err(400, "Unknown parameter: 'store'.");
      const text = `${provider} API 第${round}輪的回答`, q = '測試查詢';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // 故意把中文字切成兩段送出，確認不會變成亂碼
      const raw = s => { const x = Buffer.from(s), m = x.findIndex(c => c > 127) + 1 || x.length >> 1; res.write(x.subarray(0, m)); setTimeout(() => res.write(x.subarray(m)), 5); };
      const out = []; const send = o => out.push(`${o.type ? `event: ${o.type}\n` : ''}data: ${JSON.stringify(o)}\n\n`);
      if (provider === 'claude') {
        const pause = rule === 'pause' && b.messages.length === 1;
        send({ type: 'message_start', message: { model: b.model, usage: { input_tokens: 10 } } });
        send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }); send({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }); send({ type: 'content_block_stop', index: 0 });
        if (b.tools) {
          send({ type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} } }); send({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ query: q }) } }); send({ type: 'content_block_stop', index: 1 });
          send({ type: 'content_block_start', index: 2, content_block: { type: 'web_search_tool_result', tool_use_id: 's1', content: [] } }); send({ type: 'content_block_stop', index: 2 });
        }
        if (pause) send({ type: 'message_delta', delta: { stop_reason: 'pause_turn' }, usage: { output_tokens: 1 } });
        else if (rule === 'refusal') send({ type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 1 } });
        else {
          send({ type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } }); send({ type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text } });
          if (b.tools) send({ type: 'content_block_delta', index: 3, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://example.com/cite', title: '來源頁' } } });
          send({ type: 'content_block_stop', index: 3 }); send({ type: 'message_delta', delta: { stop_reason: rule === 'long' ? 'max_tokens' : 'end_turn' }, usage: { output_tokens: 7 } });
        }
        send({ type: 'message_stop' });
      } else if (provider === 'gemini') {
        send({ candidates: [{ content: { parts: [{ text: text.slice(0, 5) }] } }], modelVersion: 'gemini-3.8-flash' });
        send({ candidates: [{ content: { parts: [{ text: text.slice(5) }] }, finishReason: rule === 'refusal' ? 'SAFETY' : 'STOP', groundingMetadata: b.tools ? { webSearchQueries: [q], groundingChunks: [{ web: { uri: 'https://example.com/cite', title: '來源頁' } }] } : undefined }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 7 } });
      } else {
        const item = { id: 'm1', type: 'message', role: 'assistant', status: 'completed', content: rule === 'refusal' ? [{ type: 'refusal', refusal: 'no' }] : [{ type: 'output_text', text, annotations: b.tools ? [{ type: 'url_citation', url: 'https://example.com/cite', title: '來源頁' }] : [] }] };
        send({ type: 'response.created', response: { id: 'r1', status: 'in_progress', output: [] } });
        const search = { id: 'w1', type: 'web_search_call', status: 'completed', action: { type: 'search', queries: [q] } };
        if (b.tools?.some(t => t.type === 'web_search')) { send({ type: 'response.output_item.added', output_index: 0, item: search }); send({ type: 'response.output_item.done', output_index: 0, item: search }); }
        send({ type: 'response.output_item.added', output_index: 1, item: { ...item, status: 'in_progress', content: [] } }); send({ type: 'response.output_text.delta', item_id: 'm1', output_index: 1, content_index: 0, delta: text }); send({ type: 'response.output_item.done', output_index: 1, item });
        const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 7, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 17 };
        if (rule !== 'cut') send({ type: 'response.completed', response: { id: 'r1', status: 'completed', model: b.model, output: [item], usage } });
      }
      raw(out.join('')); setTimeout(() => res.end(), 20);
    });
  });
  return new Promise(r => server.listen(port, '127.0.0.1', () => r({ url: `http://127.0.0.1:${server.address().port}`, calls, rules, close: () => { server.closeAllConnections?.(); server.close(); } })));
}
if (process.argv[1]?.endsWith('fake-api.mjs')) { const f = await startFakeApi({ port: +process.argv[2] || 0 }); console.log(f.url); if (process.argv[3]) { const fs = await import('node:fs'); setInterval(() => fs.writeFileSync(process.argv[3], JSON.stringify(f.calls, null, 1)), 300); } }
