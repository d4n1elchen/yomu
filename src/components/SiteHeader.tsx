'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

export function SiteHeader() {
  const pathname = usePathname() ?? '/';
  const [dueCount, setDueCount] = useState<number>(0);

  useEffect(() => {
    if (pathname === '/login' || pathname.startsWith('/offline')) return;
    let cancelled = false;
    void fetch('/api/review/due')
      .then((res) => (res.ok ? (res.json() as Promise<{ due?: number }>) : null))
      .then((data) => {
        if (!cancelled && typeof data?.due === 'number') {
          setDueCount(data.due);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  if (pathname === '/login') return null;

  const inLibrary =
    pathname === '/' ||
    pathname.startsWith('/library') ||
    pathname.startsWith('/read');
  const inDictionary = pathname.startsWith('/dictionary');
  const inReview = pathname.startsWith('/review');

  const dueBadge = dueCount > 15 ? '15+' : dueCount > 0 ? String(dueCount) : null;

  return (
    <header className="site-header">
      <div className="site-header-inner">
        <a className="brand" href="/library">
          読む
        </a>
        <nav className="tabs">
          <a className={inLibrary ? 'active' : ''} href="/library">
            文章庫
          </a>
          <a className={inDictionary ? 'active' : ''} href="/dictionary">
            辭典
          </a>
          <a className={inReview ? 'active' : ''} href="/review">
            複習
            {dueBadge ? <span className="nav-due-badge">{dueBadge}</span> : null}
          </a>
        </nav>
        <a className="new-article" href="/new">
          <span aria-hidden="true">＋</span> 新增文章
        </a>
      </div>
    </header>
  );
}
