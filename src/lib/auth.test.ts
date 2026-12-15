import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  ATTEMPTS,
  checkLogin,
  clearedCookie,
  clearFailures,
  COOKIE_NAME,
  gate,
  hashPassword,
  isPublicPath,
  loadCreds,
  LOGIN_ERROR,
  LOGIN_MESSAGES,
  makeToken,
  PBKDF2_ITER,
  RATE_LIMIT_ERROR,
  readCookie,
  recordFailure,
  resetFailures,
  safeNext,
  SESSION_MAX_AGE,
  sessionCookie,
  tooManyFailures,
  tokenUser,
  verifyPassword,
} from './auth.ts';

/** 低迭代次數，讓測試不必為了每次雜湊等上 200000 輪。 */
const FAST = 1000;

/** 存起環境變數，每個測試結束都還原，互不影響。 */
const savedEnv = {
  auth: process.env.APP_AUTH,
  state: process.env.APP_AUTH_STATE,
};

beforeEach(() => {
  delete process.env.APP_AUTH;
  delete process.env.APP_AUTH_STATE;
  resetFailures();
});

afterEach(() => {
  restore('APP_AUTH', savedEnv.auth);
  restore('APP_AUTH_STATE', savedEnv.state);
  resetFailures();
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function tempCredsFile(content: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'yomu-auth-'));
  const path = join(dir, 'yomu.json');
  writeFileSync(path, content, 'utf8');
  return { dir, path };
}

describe('密碼雜湊', () => {
  it('格式與共用模組相同（pbkdf2_sha256$200000$<32 hex>$<64 hex>）', () => {
    const stored = hashPassword('correct horse battery', PBKDF2_ITER);
    const parts = stored.split('$');
    assert.equal(parts.length, 4);
    assert.equal(parts[0], 'pbkdf2_sha256');
    assert.equal(parts[1], String(PBKDF2_ITER));
    assert.match(parts[2]!, /^[0-9a-f]{32}$/);
    assert.match(parts[3]!, /^[0-9a-f]{64}$/);
  });

  it('正確密碼通過、錯誤密碼不通過', () => {
    const stored = hashPassword('hunter2 and more', FAST);
    assert.ok(verifyPassword('hunter2 and more', stored));
    assert.ok(!verifyPassword('hunter2 and MORE', stored));
    assert.ok(!verifyPassword('', stored));
  });

  it('雜湊字串壞掉時回 false，不丟例外', () => {
    assert.ok(!verifyPassword('x', ''));
    assert.ok(!verifyPassword('x', 'plaintext'));
    assert.ok(!verifyPassword('x', 'md5$1$aa$bb'));
    assert.ok(!verifyPassword('x', 'pbkdf2_sha256$0$aa$bb'));
    assert.ok(!verifyPassword('x', 'pbkdf2_sha256$abc$aa$bb'));
    assert.ok(!verifyPassword('x', `pbkdf2_sha256$${FAST}$zz$bb`));
    assert.ok(!verifyPassword('x', `pbkdf2_sha256$${FAST}$aa$bb`));
  });

  it('帳號比對也走雜湊，且帳號錯就不看密碼', () => {
    const creds = { user: 'daniel', hash: hashPassword('secret-pass', FAST), secret: 's' };
    assert.ok(checkLogin('daniel', 'secret-pass', creds));
    assert.ok(!checkLogin('daniel', 'secret-past', creds));
    assert.ok(!checkLogin('Daniel', 'secret-pass', creds));
    assert.ok(!checkLogin('', 'secret-pass', creds));
  });

  it('舊格式的明文 password 欄位仍可比對', () => {
    const creds = { user: 'daniel', password: 'old-plain', secret: 's' };
    assert.ok(checkLogin('daniel', 'old-plain', creds));
    assert.ok(!checkLogin('daniel', 'old-plane', creds));
  });
});

describe('會話代幣', () => {
  const secret = 'a'.repeat(64);

  it('往返：簽了之後驗得回同一個使用者', () => {
    const token = makeToken('daniel', secret);
    const parts = token.split('|');
    assert.equal(parts.length, 3);
    assert.equal(parts[0], 'daniel');
    assert.match(parts[1]!, /^\d+$/);
    assert.match(parts[2]!, /^[0-9a-f]{32}$/);
    assert.equal(tokenUser(token, { user: 'daniel', secret }), 'daniel');
  });

  it('到期時間是 30 天後', () => {
    const now = 1_700_000_000_000;
    const token = makeToken('daniel', secret, now);
    const expiry = Number(token.split('|')[1]);
    assert.equal(expiry, Math.floor(now / 1000) + SESSION_MAX_AGE);
  });

  it('secret 不對、內容被改、格式不對都回 null', () => {
    const token = makeToken('daniel', secret);
    const [user, expiry, signature] = token.split('|');
    const other = { user: 'daniel', secret: 'b'.repeat(64) };

    assert.equal(tokenUser(token, other), null);
    assert.equal(tokenUser(`eve|${expiry}|${signature}`, { user: 'daniel', secret }), null);
    assert.equal(
      tokenUser(`${user}|${Number(expiry) + 1}|${signature}`, { user: 'daniel', secret }),
      null,
    );
    assert.equal(tokenUser(`daniel|${expiry}`, { user: 'daniel', secret }), null);
    assert.equal(tokenUser(`daniel|${expiry}|${signature}|extra`, { user: 'daniel', secret }), null);
    assert.equal(tokenUser(null, { user: 'daniel', secret }), null);
    assert.equal(tokenUser('', { user: 'daniel', secret }), null);
  });

  it('過期就回 null', () => {
    const expired = makeToken('daniel', secret, Date.now() - (SESSION_MAX_AGE + 60) * 1000);
    assert.equal(tokenUser(expired, { user: 'daniel', secret }), null);
  });

  it('偽造的 cookie（第 9 項驗收那個）驗不過', () => {
    assert.equal(tokenUser('daniel|9999999999|deadbeef', { user: 'daniel', secret }), null);
  });

  it('憑證檔帳號改名後，舊帳號簽過的 cookie 立即失效', () => {
    const token = makeToken('daniel', secret);
    assert.equal(tokenUser(token, { user: 'alice', secret }), null);
  });
});

describe('open redirect 防護', () => {
  it('站內路徑原樣保留，含 query', () => {
    assert.equal(safeNext('/library'), '/library');
    assert.equal(safeNext('/read/12?s=3&q=1'), '/read/12?s=3&q=1');
    assert.equal(safeNext('/'), '/');
  });

  it('站外與協定相對一律退回 /', () => {
    assert.equal(safeNext('//evil.com'), '/');
    assert.equal(safeNext('https://evil.com'), '/');
    assert.equal(safeNext('http://evil.com'), '/');
    assert.equal(safeNext('evil.com'), '/');
    assert.equal(safeNext('/\\evil.com'), '/');
    assert.equal(safeNext(''), '/');
  });
});

describe('免登入路徑', () => {
  it('登入、登出、PWA 資產與建置產物都免登入', () => {
    for (const path of [
      '/login',
      '/logout',
      '/healthz',
      '/offline',
      '/manifest.webmanifest',
      '/manifest.json',
      '/favicon.ico',
      '/sw.js',
      '/icons/any.png',
      '/_next/static/chunks/main.js',
      '/icon-192.png',
      '/apple-touch-icon.png',
    ]) {
      assert.ok(isPublicPath(path), `${path} 應該免登入`);
    }
  });

  it('真正的頁面與 API 都要登入', () => {
    for (const path of ['/', '/library', '/dictionary', '/read/1', '/api/ask', '/new']) {
      assert.ok(!isPublicPath(path), `${path} 不該免登入`);
    }
  });
});

describe('cookie', () => {
  it('屬性齊全，且只在 HTTPS 時掛 Secure', () => {
    const plain = sessionCookie('t', false);
    assert.ok(plain.startsWith(`${COOKIE_NAME}=t;`));
    assert.ok(plain.includes('Path=/'));
    assert.ok(plain.includes('Max-Age=2592000'));
    assert.ok(plain.includes('HttpOnly'));
    assert.ok(plain.includes('SameSite=Lax'));
    assert.ok(!plain.includes('Secure'));
    assert.ok(sessionCookie('t', true).includes('Secure'));
  });

  it('登出的 cookie 立刻過期，且 HTTPS 時可帶 Secure', () => {
    const cookie = clearedCookie();
    assert.ok(cookie.startsWith(`${COOKIE_NAME}=;`));
    assert.ok(cookie.includes('Max-Age=0'));
    assert.ok(cookie.includes('HttpOnly'));
    assert.ok(!cookie.includes('Secure'));
    assert.ok(clearedCookie(true).includes('Secure'));
  });

  it('從 Cookie 標頭取回自己的那一個', () => {
    assert.equal(readCookie(`${COOKIE_NAME}=abc`, COOKIE_NAME), 'abc');
    assert.equal(readCookie(`other=1; ${COOKIE_NAME}=abc; more=2`, COOKIE_NAME), 'abc');
    assert.equal(readCookie('other=1', COOKIE_NAME), null);
    assert.equal(readCookie('', COOKIE_NAME), null);
    assert.equal(readCookie(null, COOKIE_NAME), null);
  });
});

describe('限速', () => {
  it('第 11 次才擋（10 次／5 分鐘）', () => {
    const ip = '203.0.113.7';
    for (let i = 0; i < ATTEMPTS - 1; i += 1) recordFailure(ip);
    assert.ok(!tooManyFailures(ip));
    recordFailure(ip);
    assert.ok(tooManyFailures(ip));
  });

  it('視窗外的失敗不算', () => {
    const ip = '203.0.113.8';
    const long_ago = Date.now() - 400_000;
    for (let i = 0; i < ATTEMPTS; i += 1) recordFailure(ip, long_ago);
    assert.ok(!tooManyFailures(ip));
  });

  it('成功登入會清掉該 IP 的紀錄', () => {
    const ip = '203.0.113.9';
    for (let i = 0; i < ATTEMPTS; i += 1) recordFailure(ip);
    assert.ok(tooManyFailures(ip));
    clearFailures(ip);
    assert.ok(!tooManyFailures(ip));
  });
});

describe('憑證檔', () => {
  it('APP_AUTH_STATE 覆寫路徑；檔案正常就讀得到', () => {
    const { dir, path } = tempCredsFile(
      JSON.stringify({ user: 'daniel', hash: hashPassword('pw', FAST), secret: 's'.repeat(64) }),
    );
    try {
      process.env.APP_AUTH_STATE = path;
      const loaded = loadCreds();
      assert.ok(loaded.ok);
      assert.equal(loaded.creds?.user, 'daniel');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('檔案不存在 → 不 ok（fail closed 的依據）', () => {
    process.env.APP_AUTH_STATE = join(tmpdir(), 'yomu-不會存在-1234.json');
    const loaded = loadCreds();
    assert.ok(!loaded.ok);
    assert.ok(loaded.reason);
  });

  it('不是 JSON、或少了欄位 → 不 ok', () => {
    const broken = tempCredsFile('not json at all');
    const missing = tempCredsFile(JSON.stringify({ user: 'daniel', hash: 'x' }));
    const noSecret = tempCredsFile(JSON.stringify({ user: 'daniel', hash: 'x', secret: '' }));
    try {
      process.env.APP_AUTH_STATE = broken.path;
      assert.ok(!loadCreds().ok);

      process.env.APP_AUTH_STATE = missing.path;
      assert.ok(!loadCreds().ok);

      process.env.APP_AUTH_STATE = noSecret.path;
      assert.ok(!loadCreds().ok);
    } finally {
      rmSync(broken.dir, { recursive: true, force: true });
      rmSync(missing.dir, { recursive: true, force: true });
      rmSync(noSecret.dir, { recursive: true, force: true });
    }
  });
});

describe('閘門', () => {
  const loadedOk = {
    ok: true,
    creds: { user: 'daniel', hash: hashPassword('pw', FAST), secret: 's'.repeat(64) },
  };

  it('免登入路徑一律放行，連憑證檔壞掉也一樣', () => {
    assert.deepEqual(gate('/login', null, { ok: false }), { type: 'allow' });
    assert.deepEqual(gate('/manifest.webmanifest', null, { ok: false }), { type: 'allow' });
  });

  it('沒帶 cookie 的頁面 → 302 到 /login，next 帶上原路徑含 query', () => {
    const action = gate('/read/12?s=3', null, loadedOk);
    assert.deepEqual(action, {
      type: 'redirect',
      location: '/login?next=%2Fread%2F12%3Fs%3D3',
    });
  });

  it('沒帶 cookie 的 API → 401', () => {
    assert.deepEqual(gate('/api/ask', null, loadedOk), { type: 'unauthorized' });
  });

  it('帶正確 cookie 就放行', () => {
    const token = makeToken('daniel', 's'.repeat(64));
    assert.deepEqual(gate('/library', `${COOKIE_NAME}=${token}`, loadedOk), { type: 'allow' });
  });

  it('偽造 cookie 一樣被擋', () => {
    const action = gate('/library', `${COOKIE_NAME}=daniel|9999999999|deadbeef`, loadedOk);
    assert.deepEqual(action, { type: 'redirect', location: '/login?next=%2Flibrary' });
  });

  it('APP_AUTH=1 而憑證檔壞掉 → 503（fail closed）', () => {
    process.env.APP_AUTH = '1';
    assert.deepEqual(gate('/library', null, { ok: false }), { type: 'unavailable' });
    assert.deepEqual(gate('/api/ask', null, { ok: false }), { type: 'unavailable' });
  });

  it('沒設 APP_AUTH 而憑證檔不存在 → 當本機開發，不擋', () => {
    assert.deepEqual(gate('/library', null, { ok: false }), { type: 'allow' });
  });
});

describe('錯誤訊息', () => {
  it('錯誤碼對到繁體中文訊息', () => {
    assert.equal(LOGIN_MESSAGES.bad, LOGIN_ERROR);
    assert.equal(LOGIN_MESSAGES.rate, RATE_LIMIT_ERROR);
    assert.equal(LOGIN_ERROR, '帳號或密碼不對');
  });
});
