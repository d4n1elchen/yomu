/**
 * 登入閘門。
 *
 * Next 16 把 `middleware` 這個檔名換成了 `proxy`（`middleware` 仍可跑，但
 * 建置時會警告），而 `proxy` **一律跑在 Node.js runtime**，不是 edge
 * sandbox —— 建置分析裡寫得很明白：
 *
 *   node_modules/next/dist/build/analysis/get-page-static-info.js
 *     `Route segment config is not allowed in Proxy file at "…". Proxy always
 *      runs on Node.js runtime.`
 *
 * 所以這裡可以直接用 `node:fs` 與 `node:crypto`（透過 `./lib/auth.ts`），
 * 憑證檔與 secret 只有一份，不必為了 middleware 把 secret 另外複製到
 * 環境變數。`proxy` 檔裡不能寫 `export const runtime`，會在建置時直接
 * 失敗（錯誤碼 E1031）。
 *
 * 職責：GET 的閘門（302／401／503）、POST `/login` 的驗證、`/logout` 的
 * 清 cookie。實際的簽章與比對都在 `./lib/auth.ts`。
 */
import { NextResponse, type NextRequest } from 'next/server';
import {
  checkLogin,
  clearFailures,
  clearedCookie,
  gate,
  isPublicPath,
  loadCreds,
  makeToken,
  recordFailure,
  safeNext,
  sessionCookie,
  tooManyFailures,
} from './lib/auth.ts';

/**
 * 閘門要看每一個請求，只有建置產物例外：`/_next/` 底下是帶內容雜湊的
 * chunk 與字型，公開本來就是對的，而且讓它們繞過這裡才不用為了靜態檔
 * 讀一次憑證檔。
 */
export const config = {
  matcher: ['/((?!_next/).*)'],
};

export default async function proxy(request: NextRequest): Promise<NextResponse> {
  const pathname = request.nextUrl.pathname;

  // `/login` 是免登入的，但 POST 進來的帳密要在這裡驗（和共用模組一樣是
  // POST /login → 302 + Set-Cookie）。GET 就放行給 React 的登入頁。
  if (pathname === '/login') {
    return request.method === 'POST' ? handleLogin(request) : NextResponse.next();
  }

  if (pathname === '/logout') {
    return logout(request);
  }

  if (isPublicPath(pathname)) {
    return NextResponse.next();
  }

  const action = gate(
    `${pathname}${request.nextUrl.search}`,
    request.headers.get('cookie'),
    loadCreds(),
  );

  switch (action.type) {
    case 'allow':
      return NextResponse.next();
    case 'unavailable':
      return unavailable();
    case 'unauthorized':
      return new NextResponse('{"error":"unauthorized"}\n', {
        status: 401,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    default:
      return NextResponse.redirect(new URL(action.location, request.url), 302);
  }
}

/**
 * 帳密驗證。成功回 302（Post/Redirect/Get）並帶上簽章 cookie；失敗回 302
 * 到登入頁並帶一個錯誤碼，由那個頁面把它翻成訊息。
 *
 * 失敗不是用 `NextResponse.rewrite()` 把 POST 換成登入頁的 GET：Next 16 的
 * proxy rewrite 是再去對自己發一次 HTTP 請求（日誌會看到
 * `Failed to proxy http://localhost:<port>/login`），實測會 socket hang up
 * 而變成 500。改走 302 之後，錯誤頁仍然是同一個 React 頁面、狀態 200，
 * 只是多一次轉址。
 */
async function handleLogin(request: NextRequest): Promise<NextResponse> {
  const loaded = loadCreds();
  if (!loaded.ok || !loaded.creds) {
    return unavailable();
  }

  const form = await readForm(request);
  const user = (form.get('user') ?? '').trim();
  const password = form.get('password') ?? '';
  const next = safeNext(form.get('next') ?? '/');
  const ip = clientIp(request);

  if (tooManyFailures(ip)) {
    return loginPage(request, next, 'rate');
  }

  if (!checkLogin(user, password, loaded.creds)) {
    recordFailure(ip);
    // 固定延遲，讓線上猜密碼的成本不隨答案不同而變。
    await new Promise((resolve) => setTimeout(resolve, 400));
    return loginPage(request, next, 'bad');
  }

  clearFailures(ip);
  const response = NextResponse.redirect(new URL(next, request.url), 302);
  response.headers.append(
    'set-cookie',
    sessionCookie(makeToken(loaded.creds.user, loaded.creds.secret), isSecure(request)),
  );
  return response;
}

/** 清 cookie 後回登入頁。GET 與 POST 都收，讓 `<a href="/logout">` 也能用。 */
function logout(request: NextRequest): NextResponse {
  const response = NextResponse.redirect(new URL('/login', request.url), 302);
  response.headers.append('set-cookie', clearedCookie(isSecure(request)));
  return response;
}

/**
 * 失敗時回登入頁（302），網址帶錯誤**碼**而不是文字 —— 頁面自己對到訊息，
 * 所以 URL 裡不會有可反射的內容。
 */
function loginPage(request: NextRequest, next: string, code: string): NextResponse {
  const url = new URL('/login', request.url);
  url.searchParams.set('next', next);
  url.searchParams.set('error', code);
  return NextResponse.redirect(url, 302);
}

/** 憑證檔讀不到時的 fail closed：503，而不是靜默開門。 */
function unavailable(): NextResponse {
  return new NextResponse('登入驗證暫時無法使用（憑證檔讀不到）\n', {
    status: 503,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

const MAX_FORM_BYTES = 8192;

/** 表單是 application/x-www-form-urlencoded，限制讀取大小後以 URLSearchParams 解析。 */
async function readForm(request: NextRequest): Promise<URLSearchParams> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_FORM_BYTES) {
    return new URLSearchParams();
  }
  if (!request.body) return new URLSearchParams();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FORM_BYTES) {
        await reader.cancel().catch(() => {});
        return new URLSearchParams();
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new URLSearchParams(new TextDecoder().decode(merged));
  } catch {
    return new URLSearchParams();
  } finally {
    reader.releaseLock();
  }
}

/**
 * 限速用的來源 IP。走 nginx／frp 進來，所以看轉送的標頭：`X-Real-IP`
 * 由最靠近的前端寫入、最可信；沒有才取 `X-Forwarded-For` 的**最後**一
 * 段（那一段是前端自己 append 的，前面的可以被客戶端偽造）。
 */
function clientIp(request: NextRequest): string {
  const realIp = request.headers.get('x-real-ip');
  if (realIp && realIp.trim()) return realIp.trim();
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const hops = forwarded.split(',').map((hop) => hop.trim()).filter(Boolean);
    const last = hops[hops.length - 1];
    if (last) return last;
  }
  return 'unknown';
}

/** 只認前端明確告知的 HTTPS，否則 cookie 不掛 Secure。 */
function isSecure(request: NextRequest): boolean {
  const proto = request.headers.get('x-forwarded-proto');
  if (proto) return proto.split(',')[0]!.trim().toLowerCase() === 'https';
  return request.nextUrl.protocol === 'https:';
}
