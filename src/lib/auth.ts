/**
 * 統一慣例的本機 app 登入驗證 —— Yomu 這一份。
 *
 * 和 `~/.hermes/shared-lib/webauth.py`（同一台機器上其他 app 用的那份）
 * 是同一套慣例，只是換成 TypeScript：憑證檔、密碼雜湊、cookie 格式、
 * 免登入路徑、限速與 fail closed 的規則都照著它，不另創格式。
 *
 *  憑證檔：`~/.config/hermes-auth/yomu.json`（可用 `APP_AUTH_STATE` 覆寫）
 *          `{"user": "...", "hash": "pbkdf2_sha256$<iter>$<salt_hex>$<hash_hex>",
 *            "secret": "<64 hex>"}`
 *  密碼：PBKDF2-HMAC-SHA256，iterations=200000，salt 16 bytes，輸出 32 bytes。
 *  會話：HMAC-SHA256 簽章 cookie `yomu_session`，值為 `user|expiry|sig`，
 *        `sig` 是 `HMAC(secret, "user|expiry")` 的 hex 前 32 字元。
 *  fail closed：`APP_AUTH=1`（對外的 systemd unit 會設）時，憑證檔缺失或
 *        壞掉就拒絕放行（503）；執行中壞掉也一樣，不會靜默開門。
 *
 * 只用 Node 內建模組，且寫成 strip-only 模式跑得動的 TypeScript（沒有
 * enum／namespace／parameter properties）。
 */
import { createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** app 名，決定憑證檔名與 cookie 名（`-` 換成 `_`）。 */
export const APP = 'yomu';

/** 會話 cookie 的名字：app 名的 `-` 換成 `_` 再加 `_session`。 */
export const COOKIE_NAME = 'yomu_session';

/** PBKDF2 的迭代次數，與共用模組一致。 */
export const PBKDF2_ITER = 200_000;

/** 會話長度：30 天（秒）。 */
export const SESSION_MAX_AGE = 2_592_000;

/** 登入失敗限速：同一個 IP 在 5 分鐘內 10 次。 */
export const ATTEMPTS = 10;
export const WINDOW_MS = 300_000;

export const LOGIN_ERROR = '帳號或密碼不對';
export const RATE_LIMIT_ERROR = '嘗試次數過多，請 5 分鐘後再試';

/**
 * 錯誤碼 → 訊息。登入失敗時 proxy 只在網址帶碼（`?error=bad`），文字由
 * 登入頁決定，避免把可反射的字串放進 URL。
 */
export const LOGIN_MESSAGES: Record<string, string> = {
  bad: LOGIN_ERROR,
  rate: RATE_LIMIT_ERROR,
};

export interface Creds {
  user: string;
  hash?: string;
  password?: string;
  secret: string;
}

export interface LoadedCreds {
  ok: boolean;
  creds?: Creds;
  reason?: string;
}

/** 閘門對一個請求的判斷，交給 proxy 轉成實際回應。 */
export type GateAction =
  | { type: 'allow' }
  | { type: 'unavailable' }
  | { type: 'unauthorized' }
  | { type: 'redirect'; location: string };

/**
 * 免登入路徑。
 *
 * 除了 `/login`、`/logout`，PWA 的安裝必須在登入前拿得到 manifest 與
 * 圖示，否則「加到主畫面」會失敗；`/offline` 是 service worker 快取的
 * 靜態頁，離線時沒有 cookie 可帶。`/_next/` 底下是帶內容雜湊的建置資產。
 */
const PUBLIC_EXACT = new Set([
  '/login',
  '/logout',
  '/healthz',
  '/offline',
  '/manifest.webmanifest',
  '/manifest.json',
  '/favicon.ico',
  '/sw.js',
  '/icon-192.png',
  '/icon-512.png',
  '/apple-touch-icon.png',
  '/robots.txt',
]);

const PUBLIC_PREFIX = ['/_next/', '/icons/'];

export function isPublicPath(pathname: string): boolean {
  if (PUBLIC_EXACT.has(pathname)) return true;
  return PUBLIC_PREFIX.some((prefix) => pathname.startsWith(prefix));
}

/** 憑證檔路徑：`APP_AUTH_STATE` 優先，否則 `~/.config/hermes-auth/yomu.json`。 */
export function credsPath(): string {
  return (
    process.env.APP_AUTH_STATE ??
    join(homedir(), '.config', 'hermes-auth', `${APP}.json`)
  );
}

/** 這個行程是不是對外服務（`APP_AUTH=1`）——決定 fail closed 與否。 */
export function authRequired(): boolean {
  return process.env.APP_AUTH === '1';
}

/**
 * 每次檢查都重讀憑證檔，所以換密碼後不必重啟。
 *
 * 檔案缺失、不是 JSON、或缺少 `user`／`hash`／`secret` 都回 `ok: false`
 * 並帶上原因；呼叫端據此 fail closed，而不是當成「沒有帳號」放行。
 */
export function loadCreds(): LoadedCreds {
  const path = credsPath();
  let raw: string;
  try {
    // The credential file lives outside the project (~/.config/hermes-auth),
    // so tracing the whole checkout for it is both wrong and expensive;
    // turbopackIgnore keeps it a plain runtime read.
    raw = readFileSync(/*turbopackIgnore: true*/ path, 'utf8');
  } catch {
    return { ok: false, reason: `憑證檔讀不到：${path}` };
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, reason: `憑證檔不是 JSON：${path}` };
  }
  if (typeof data !== 'object' || data === null) {
    return { ok: false, reason: `憑證檔格式不對：${path}` };
  }

  const record = data as Record<string, unknown>;
  const user = typeof record.user === 'string' ? record.user : '';
  const hash = typeof record.hash === 'string' ? record.hash : '';
  const password = typeof record.password === 'string' ? record.password : '';
  const secret = typeof record.secret === 'string' ? record.secret : '';

  if (!user || !secret || (!hash && !password)) {
    return { ok: false, reason: `憑證檔缺少 user／hash／secret：${path}` };
  }
  return { ok: true, creds: { user, hash, password, secret } };
}

// ---------------------------------------------------------------- 密碼雜湊

/** 產生密碼雜湊，格式與 `webauth.hash_password()` 完全相同。 */
export function hashPassword(
  password: string,
  iterations: number = PBKDF2_ITER,
): string {
  const salt = randomBytes(16).toString('hex');
  const derived = pbkdf2Sync(
    password,
    Buffer.from(salt, 'hex'),
    iterations,
    32,
    'sha256',
  );
  return `pbkdf2_sha256$${iterations}$${salt}$${derived.toString('hex')}`;
}

/** 比對密碼與儲存的雜湊字串；任何格式問題都回 false，不丟例外。 */
export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 4) return false;
  const [algorithm, iterationsText, salt, expected] = parts;
  if (algorithm !== 'pbkdf2_sha256') return false;

  const iterations = Number(iterationsText);
  if (!Number.isInteger(iterations) || iterations < 1) return false;
  if (!/^[0-9a-f]+$/.test(salt) || salt.length === 0) return false;

  let derived: string;
  try {
    derived = pbkdf2Sync(
      password,
      Buffer.from(salt, 'hex'),
      iterations,
      32,
      'sha256',
    ).toString('hex');
  } catch {
    return false;
  }
  return equalHex(derived, expected);
}

/** 帳號＋密碼比對。舊格式的明文 `password` 欄位仍可比對。 */
export function checkLogin(user: string, password: string, creds: Creds): boolean {
  if (password.length > 1024) return false;
  if (!equalText(user, creds.user)) return false;
  if (creds.hash) return verifyPassword(password, creds.hash);
  return equalText(password, creds.password ?? '');
}

// ---------------------------------------------------------------- 會話代幣

/** `HMAC-SHA256(secret, payload)` 的 hex 前 32 字元。 */
function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex').slice(0, 32);
}

/** 簽一個 `user|expiry|sig` 的會話代幣。 */
export function makeToken(
  user: string,
  secret: string,
  now: number = Date.now(),
): string {
  const expiry = Math.floor(now / 1000) + SESSION_MAX_AGE;
  const payload = `${user}|${expiry}`;
  return `${payload}|${sign(payload, secret)}`;
}

/** 驗代幣並取回使用者；簽章不對、帳號已變更或過期都回 null。 */
export function tokenUser(
  token: string | null,
  creds: Creds,
  now: number = Date.now(),
): string | null {
  const parts = (token ?? '').split('|');
  if (parts.length !== 3) return null;
  const [user, expiryText, signature] = parts;
  if (!equalText(signature, sign(`${user}|${expiryText}`, creds.secret))) {
    return null;
  }
  if (!equalText(user, creds.user)) return null;
  const expiry = Number(expiryText);
  if (!Number.isFinite(expiry) || expiry * 1000 < now) return null;
  return user;
}

// ---------------------------------------------------------------- cookie

/**
 * 只接受站內單一斜線開頭的路徑，防 open redirect：
 * `//evil.com`、`https://…`、`evil.com` 一律退回 `/`。
 *
 * 比共用模組多擋一個 `\`：瀏覽器把反斜線當成斜線，`/\evil.com` 會被
 * 解析成 `//evil.com`，所以它同樣不是站內路徑。上面列的行為一個都沒變。
 */
export function safeNext(target: string): string {
  if (!target.startsWith('/') || target.startsWith('//')) return '/';
  if (target.includes('\\')) return '/';
  return target;
}

export function readCookie(
  header: string | null,
  name: string = COOKIE_NAME,
): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return null;
}

/** 登入成功要送出的 Set-Cookie；HTTPS 時加 `Secure`。 */
export function sessionCookie(token: string, secure: boolean): string {
  const secureAttr = secure ? '; Secure' : '';
  return (
    `${COOKIE_NAME}=${token}; Path=/; Max-Age=${SESSION_MAX_AGE}; ` +
    `HttpOnly; SameSite=Lax${secureAttr}`
  );
}

/** 登出要送出的 Set-Cookie：立刻過期。 */
export function clearedCookie(secure: boolean = false): string {
  const secureAttr = secure ? '; Secure' : '';
  return `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secureAttr}`;
}

// ---------------------------------------------------------------- 限速

const MAX_TRACKED_IPS = 1024;
const failures = new Map<string, number[]>();

function sweepFailures(now: number): void {
  for (const [key, times] of failures) {
    const active = times.filter((time) => now - time < WINDOW_MS);
    if (active.length === 0) failures.delete(key);
    else failures.set(key, active);
  }
  while (failures.size > MAX_TRACKED_IPS) {
    const oldest = failures.keys().next().value;
    if (oldest === undefined) break;
    failures.delete(oldest);
  }
}

/** 這個 IP 在窗口內是否已經失敗太多次（超過連正確密碼也拒）。 */
export function tooManyFailures(ip: string, now: number = Date.now()): boolean {
  const existing = failures.get(ip);
  if (!existing) return false;
  const hits = existing.filter((time) => now - time < WINDOW_MS);
  if (hits.length === 0) {
    failures.delete(ip);
    return false;
  }
  failures.set(ip, hits);
  return hits.length >= ATTEMPTS;
}

export function recordFailure(ip: string, now: number = Date.now()): void {
  const hits = (failures.get(ip) ?? []).filter((time) => now - time < WINDOW_MS);
  hits.push(now);
  failures.set(ip, hits);
  if (failures.size > MAX_TRACKED_IPS) sweepFailures(now);
}

export function clearFailures(ip: string): void {
  failures.delete(ip);
}

/** 測試用：清掉所有限速記憶。 */
export function resetFailures(): void {
  failures.clear();
}

// ---------------------------------------------------------------- 閘門

/**
 * 一個請求該怎麼處理。
 *
 * `target` 是路徑加 query（`next` 要帶上原路徑含 query，和共用模組一樣）。
 * 憑證檔壞掉時：對外服務（`APP_AUTH=1`）回 `unavailable`（503，fail
 * closed）；本機開發（沒設 `APP_AUTH`）不擋，因為那就是沒有帳號設定的
 * 情況。
 */
export function gate(
  target: string,
  cookieHeader: string | null,
  loaded: LoadedCreds,
): GateAction {
  const queryAt = target.indexOf('?');
  const pathname = queryAt === -1 ? target : target.slice(0, queryAt);

  if (isPublicPath(pathname)) return { type: 'allow' };

  if (!loaded.ok || !loaded.creds) {
    return authRequired() ? { type: 'unavailable' } : { type: 'allow' };
  }

  const user = tokenUser(readCookie(cookieHeader), loaded.creds);
  if (user) return { type: 'allow' };

  if (pathname.startsWith('/api/')) return { type: 'unauthorized' };

  return { type: 'redirect', location: `/login?next=${encodeURIComponent(target)}` };
}

// ---------------------------------------------------------------- 小工具

function equalHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/.test(b)) return false;
  const bufferA = Buffer.from(a, 'hex');
  const bufferB = Buffer.from(b, 'hex');
  if (bufferA.length === 0 || bufferA.length !== bufferB.length) return false;
  return timingSafeEqual(bufferA, bufferB);
}

function equalText(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'utf8');
  const bufferB = Buffer.from(b, 'utf8');
  if (bufferA.length !== bufferB.length) return false;
  return timingSafeEqual(bufferA, bufferB);
}
