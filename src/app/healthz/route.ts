import { sqlite } from '../../db/client.ts';
import { authRequired, loadCreds } from '../../lib/auth.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 監控端點，也是部署時的健康檢查。
 *
 * `/healthz` 免登入（和共用模組的 `OPEN_PATHS` 一致），所以登入閘接上
 * 之後，檢查仍然不必帶 cookie。它順手打一次資料庫：回 200 代表 SQLite
 * 讀得到 —— 原生綁定載入成功、schema 在 —— 那正是部署腳本原本問
 * `/library` 想知道的事，而 `/library` 現在未登入會轉址、憑證檔不在時
 * 是 503，已經問不出來了。
 *
 * `auth` 欄位說明登入閘現在的狀態：`ready` 憑證檔可用、`unconfigured`
 * 對外服務但憑證檔不在（頁面會被擋成 503，這裡要說得出為什麼）、`off`
 * 沒設 APP_AUTH 且沒有憑證檔（本機開發）。這不是機密，只有狀態。
 */
export function GET(): Response {
  let database = true;
  try {
    sqlite.prepare('select 1 as ok').get();
  } catch {
    database = false;
  }

  const auth = loadCreds().ok ? 'ready' : authRequired() ? 'unconfigured' : 'off';
  const body = {
    status: database ? 'ok' : 'error',
    database: database ? 'ok' : 'error',
    auth,
  };

  return new Response(`${JSON.stringify(body)}\n`, {
    status: database ? 200 : 503,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}
