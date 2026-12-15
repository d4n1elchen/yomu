import type { Metadata } from 'next';
import { LOGIN_MESSAGES, safeNext } from '../../lib/auth.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '登入 · Yomu',
};

/**
 * 登入頁。
 *
 * 驗證不在這裡：POST 由 `src/proxy.ts` 收走（帳密比對、簽章 cookie、
 * 限速），失敗時它轉址（302）回這一頁並帶一個錯誤碼。所以這頁只做
 * 兩件事：把 `next` 藏進表單，讓登入後回到原本要去的地方；把錯誤碼翻
 * 成繁體中文訊息。
 *
 * 樣式沿用 `globals.css` 的紙本淺色系，沒有深色模式。
 */
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const next = safeNext(first(params.next) ?? '/');
  const code = first(params.error);
  const error = code ? (LOGIN_MESSAGES[code] ?? null) : null;

  return (
    <main className="login">
      <form className="login-card" method="post" action="/login">
        <p className="login-kicker" lang="ja">
          読む
        </p>
        <h1>登入</h1>
        <p className="login-sub">讀日文，累積自己的文章庫與辭典。</p>

        <input type="hidden" name="next" value={next} />

        {error ? (
          <p className="login-error" role="alert">
            {error}
          </p>
        ) : null}

        <label htmlFor="user">帳號</label>
        <input
          id="user"
          name="user"
          autoComplete="username"
          autoCapitalize="none"
          required
        />

        <label htmlFor="password">密碼</label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
        />

        <button type="submit">登入</button>
      </form>
    </main>
  );
}

/** `searchParams` 的值可能是陣列（同名參數出現多次）。 */
function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
