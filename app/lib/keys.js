// API 金鑰的保管：每家一把，用資料金鑰（Windows DPAPI 保護）加密後放在獨立的檔案
// 和討論資料分開：設定、備份、匯出檔與畫面都拿不到完整的金鑰。關閉資料加密時，金鑰仍然一律加密
const fs = require('fs'), path = require('path');
const cs = require('./crypto-store');
const { cleanKey } = require('./api');

function openKeys(paths, protector) {
  const file = path.join(paths.dataDir, 'api-keys.enc');
  let data = {}, key = null, saved = true, error = '';
  const need = () => { if (!key) key = cs.loadOrCreateKey(paths.keyFile, protector); return key; };
  if (fs.existsSync(file)) try { data = JSON.parse(cs.open(need(), fs.readFileSync(file)).toString('utf8')); } catch (e) { error = e.message; }
  function write() {
    if (!Object.keys(data).length) { fs.rmSync(file, { force: true }); saved = true; return; }
    // 這台電腦無法加密時不寫檔：金鑰只留在記憶體，關閉程式就消失
    try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, cs.seal(need(), Buffer.from(JSON.stringify(data))), { mode: 0o600 }); fs.renameSync(tmp, file); saved = true; error = ''; }
    catch (e) { saved = false; error = e.message; }
  }
  return {
    get: provider => data[provider]?.key || '',
    set(provider, k) { const v = cleanKey(k); if (!v) throw new Error('這看起來不是 API 金鑰，請重新複製一次（不要包含空白或其他文字）'); data[provider] = { key: v, at: Date.now() }; write(); },
    remove(provider) { delete data[provider]; write(); },
    // 給畫面看的資訊：只有最後 4 碼，用來分辨是哪一把
    view: () => Object.fromEntries(Object.entries(data).map(([p, v]) => [p, { tail: v.key.slice(-4), at: v.at, saved }])),
    state: () => ({ saved, error }),
  };
}
module.exports = { openKeys };
