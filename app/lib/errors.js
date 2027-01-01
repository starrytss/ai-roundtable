// 把 CLI 的原始錯誤翻成看得懂的說明與下一步；只依錯誤內容判斷，不猜測沒出現的原因
const RULES = [
  ['abort', /^已中止$/, '已中止。', null],
  ['missing', /找不到程式|ENOENT|not recognized|不是內部或外部命令/i, '找不到這個 AI 的程式，可能還沒安裝，或安裝後還沒重新開啟。', 'install'],
  ['incompatible', /unknown option|unexpected argument|unrecognized (argument|option)|invalid value for|flag provided but not defined/i, '這個 CLI 版本不支援本程式需要的參數，請更新 CLI。', 'update'],
  ['model', /no default model available/i, '這個帳號沒有預設模型。請到「AI 設定」→「進階」選一個模型再試。', 'retry'],
  ['login', /not logged in|please log ?in|log in again|sign ?in|authenticat|unauthori[sz]ed|\b401\b|credential|oauth|API key .*rejected|登入/i, '還沒登入，或登入已過期。', 'login'],
  ['toolong', /context (window|length)|prompt is too long|maximum context|too many tokens/i, '這次傳送的內容超過這個 AI 能讀的長度。請在「查看傳送內容」少附一些資料，或到「AI 設定」調低內容預算。', 'retry'],
  ['quota', /usage limit|rate.?limit|quota|limit reached|credit balance|\b429\b|too many requests|exceeded|out of credits/i, '這個帳號的用量已達上限或被暫時限制，請稍後再試，或改用其他 AI。', null],
  ['turns', /max turns|terminal state within \d+ step/i, '這次回答用到的工具步驟超過上限，回答沒有完成。可以單獨重試，或把權限調成「只用文字回答」。', 'retry'],
  ['timeout', /逾時|timed? ?out/i, '等太久沒有回應，可能是網路問題或程式卡住。', 'retry'],
  ['network', /ENOTFOUND|ECONNRESET|ECONNREFUSED|network|getaddrinfo|socket hang up/i, '網路連線失敗，請確認網路後重試。', 'retry'],
];

// API 連接的錯誤已經在 api.js 依狀態碼分好類，直接對應說明
const API_ERR = {
  apikey: ['API 金鑰不能用：可能貼錯、已停用，或沒有這個模型的權限。請到「AI 設定」重新設定金鑰。', 'settings'],
  billing: ['這個 API 帳號沒有可用的額度，請到這家公司的 API 後台確認付款方式或儲值。', null],
  quota: ['API 用量已達上限或呼叫太頻繁，請稍後再試。', 'retry'],
  model: ['找不到這個模型，或這把金鑰不能使用它。請到「AI 設定」換一個模型。', 'settings'],
  toolong: [RULES.find(r => r[0] === 'toolong')[2], 'retry'],
  server: ['對方的服務暫時忙碌或故障，請稍後重試。', 'retry'],
  network: [RULES.find(r => r[0] === 'network')[2], 'retry'],
  refusal: ['這個 AI 依它的安全規則拒絕回答這次的內容。', 'retry'],
};

function classify(err) {
  const raw = String(err?.message ?? err ?? '');
  if (err?.code === 'ABORT') return { kind: 'abort', text: '已中止。', action: null, raw };
  if (err?.code === 'TIMEOUT') return { kind: 'timeout', text: RULES.find(r => r[0] === 'timeout')[2], action: 'retry', raw };
  if (err?.code === 'API' && API_ERR[err.kind]) return { kind: err.kind, text: API_ERR[err.kind][0], action: API_ERR[err.kind][1], raw: raw.slice(0, 400) };
  for (const [kind, re, text, action] of RULES) if (re.test(raw)) return { kind, text, action, raw: raw.slice(0, 400) };
  return { kind: 'other', text: '發生錯誤：' + raw.slice(0, 200), action: 'retry', raw: raw.slice(0, 400) };
}

module.exports = { classify };
