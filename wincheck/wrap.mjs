// 呼叫真正的 Muse Code，只多加一個指向本機模擬服務的位址
import { spawnSync } from 'node:child_process';
const a = process.argv.slice(2); if (a[0] === 'exec' && a[1] !== '--help') a.splice(1, 0, '--base-url', `http://127.0.0.1:${process.env.MPORT}/v1`);
const r = spawnSync(process.env.MUSE_REAL, a, { stdio: 'inherit' }); process.exit(r.status ?? 1);
