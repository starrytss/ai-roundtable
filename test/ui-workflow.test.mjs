import test from 'node:test';
import assert from 'node:assert/strict';

// The browser modules read these globals at import time. Supply just enough
// for their real event handlers, without a browser, a server or a poll loop.
function browserFixture(t) {
  const elements = new Map(), requests = [];
  function querySelector(selector) {
    if (!selector.startsWith('#')) return null;
    if (!elements.has(selector)) elements.set(selector, Object.assign(new EventTarget(), {
      value: '', dataset: {}, style: {}, options: [], scrollHeight: 44,
      focus() {}, insertAdjacentHTML() {},
    }));
    return elements.get(selector);
  }
  const document = Object.assign(new EventTarget(), {
    documentElement: { dataset: {} }, querySelector, querySelectorAll: () => [],
  });
  const settings = {
    lang: 'zh-TW', setupDone: true, ais: {
      chatgpt: { name: 'ChatGPT', mode: 'auto' }, claude: { name: 'Claude', mode: 'auto' },
    },
  };
  const globals = {
    document, localStorage: { lang: settings.lang, theme: 'light' },
    addEventListener() {}, setInterval() {}, setTimeout() {},
    async fetch(url) {
      requests.push(url);
      return { json: async () => url === '/api/state' ? { settings, projects: [], privacy: {} } : [] };
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  return { querySelector, requests, settings };
}

test('home tasks can swap untouched examples but never overwrite a draft or start a meeting', async t => {
  const { querySelector: $, requests } = browserFixture(t);
  await import('../app/ui/js/main.js');
  const { S } = await import('../app/ui/js/core.js');
  const { MODES } = await import('../app/ui/js/chat.js');
  const { useLanguage } = await import('../app/ui/js/i18n.js');
  const q = $('#q');
  const choose = mode => $('#log').onclick({ target: {
    dataset: { mode, ex: MODES[mode].ex },
    closest(selector) { return selector.includes('[data-mode]') ? this : null; },
  } });
  S.pref.ids = ['claude', 'chatgpt'];
  S.pref.mod = 'claude';
  await choose('discuss');
  assert.equal(q.value, MODES.discuss.ex);
  await choose('review');
  assert.equal(q.value, MODES.review.ex);

  // Editing back to the original example still makes it a user draft.
  q.dispatchEvent(new Event('input'));
  await choose('brainstorm');
  assert.equal(q.value, MODES.review.ex);
  q.value = '@Claude 請檢查這份企劃\n保留這行。';
  q.dispatchEvent(new Event('input'));
  for (const mode of ['debate', 'relay', 'discuss']) {
    await choose(mode);
    assert.equal(q.value, '@Claude 請檢查這份企劃\n保留這行。');
    assert.equal(S.pref.mode, mode);
    assert.deepEqual(S.pref.ids, ['claude', 'chatgpt']);
    assert.equal(S.pref.mod, 'claude');
  }
  useLanguage('en');
  q.value = '';
  q.dispatchEvent(new Event('input'));
  await choose('debate');
  assert.match(q.value, /^Should the company/);
  // Reuse the live click listeners and check that a follow-up is never auto-sent.
  const draft = '@Claude Preserve this line';
  const summary = '**Compare** <img src=bad> ' + 'x'.repeat(4400);
  S.chat = { turns: [{ id: 't', summary, steps: [{ id: 's', kind: 'summary', status: 'ok', ai: 'chatgpt' }] }] };
  q.value = draft;
  const dialog = $('#dlgCondition');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  $('#toast').classList = { add() {} };
  $('#conditionQuote').closest = () => ({});
  await $('#log').onclick({ target: {
    dataset: { condition: 't' },
    closest(selector) { return selector.includes('[data-condition]') ? this : null; },
  } });
  assert.equal(dialog.open, true);
  assert.equal(q.value, draft);
  assert.doesNotMatch($('#conditionQuote').innerHTML, /<img/);
  const submit = () => $('#conditionForm').onsubmit({ preventDefault() {} });
  $('#conditionInput').value = '   ';
  submit();
  assert.equal(q.value, draft);
  $('#conditionInput').value = 'Ovens are banned.';
  submit();
  assert.equal(dialog.open, false);
  assert.ok(q.value.startsWith(draft + '\n\nA condition has changed. Ovens are banned.'));
  assert.equal(S.pref.quote.text, summary.slice(0, 4000));
  assert.equal(S.pref.quote.stepId, 's');
  assert.equal(JSON.parse(localStorage.pref).quote, undefined);
  assert.deepEqual(requests.filter(url => !['/api/skills', '/api/state'].includes(url)), []);
});

test('Markdown exports successful relay revisions in stage order and keeps ordinary discussion answers', async t => {
  const { settings } = browserFixture(t);
  const { S } = await import('../app/ui/js/core.js');
  const { chatMarkdown } = await import('../app/ui/js/chat.js');
  const { useLanguage } = await import('../app/ui/js/i18n.js');
  S.D.settings = settings;
  const ids = ['chatgpt', 'claude'];
  const steps = [
    { kind: 'stage', round: 1, ai: 'chatgpt', status: 'ok', text: 'OLD DRAFT', superseded: true },
    { kind: 'stage', round: 2, ai: 'claude', status: 'ok', text: 'Final review' },
    { kind: 'stage', round: 1, ai: 'chatgpt', status: 'ok', text: 'Revised plan', revision: { feedback: 'Add costs' } },
    { kind: 'stage', round: 3, ai: 'claude', status: 'error', text: 'FAILED STAGE' },
  ];
  S.chat = { title: 'Pop-up', turns: [
    { q: 'Plan the launch', mode: 'relay', status: 'partial', ids, rounds: 3, steps,
      stages: [{ role: 'Planner' }, { role: 'Reviewer' }, { role: 'Editor' }] },
    { q: 'What next?', mode: 'discuss', status: 'done', ids, rounds: 1, steps: [
      { kind: 'answer', round: 1, ai: 'claude', status: 'ok', text: 'Ask the station' },
      { kind: 'summary', ai: 'chatgpt', status: 'ok', text: 'Check rent' },
    ] },
  ] };
  for (const lang of ['zh-TW', 'en']) {
    useLanguage(lang);
    const md = chatMarkdown();
    const label = n => lang === 'en' ? `Step ${n}` : `第 ${n} 棒`;
    assert.ok(md.includes(`### ${label(1)} · Planner · ChatGPT\n\nRevised plan`));
    assert.ok(md.includes(`### ${label(2)} · Reviewer · Claude\n\nFinal review`));
    assert.match(md, /Revised plan[\s\S]*Final review[\s\S]*What next\?[\s\S]*Ask the station[\s\S]*Check rent/);
    assert.doesNotMatch(md, /OLD DRAFT|FAILED STAGE/);
    assert.equal(md.split('Revised plan').length - 1, 1);
  }
  assert.equal(steps[0].superseded, true, 'export leaves the original history intact');
});

test('sending checks the current recipients, ignores late responses and rechecks a detailed preview', async t => {
  const { querySelector: $, settings } = browserFixture(t);
  const { S } = await import('../app/ui/js/core.js');
  const { checkNow, refreshCheck, req, needsReview } = await import('../app/ui/js/composer.js');
  Object.assign(S, { pid: 'p', cid: 'c', chat: null, pref: { ids: [], redact: true } });
  S.D.settings = settings;
  $('#mode').value = 'discuss';
  $('#q').value = '@Claude review';
  assert.deepEqual(req().ids, ['claude'], 'the mention is the recipient even with no chip selected');

  const reply = (ai, via, prompt) => ({
    recipients: [{ ai, name: settings.ais[ai].name, via, answer: { prompt } }],
    estimate: { total: 1, api: via === 'api' ? 1 : 0 },
  });
  let finish;
  globalThis.fetch = () => new Promise(resolve => { finish = value => resolve({ json: async () => value }); });
  const pending = checkNow(), old = reply('claude', 'cli', 'old');
  $('#q').value = '@ChatGPT review';
  refreshCheck();
  finish(old);
  assert.equal(await pending, undefined, 'typing invalidates a pending preview immediately');
  const latest = checkNow(), paid = reply('chatgpt', 'api', 'new');
  finish(paid);
  assert.equal(await latest, paid);
  assert.match($('#check').innerHTML, /ChatGPT/);
  assert.doesNotMatch($('#check').innerHTML, /Claude/);
  assert.ok(needsReview(paid, old));
  assert.ok(!needsReview(paid, paid, structuredClone(paid)));
  assert.ok(needsReview(paid, paid, reply('chatgpt', 'api', 'changed prompt')));

  $('#mode').value = 'relay';
  S.pref.stages = [{ ai: 'claude', role: 'Plan' }];
  assert.deepEqual(req().ids, ['claude'], 'relay follows its stages');
  assert.ok(needsReview(old, old), 'relay with an @mention requires an explicit review');
  assert.ok(!needsReview(old, old, old));
});
