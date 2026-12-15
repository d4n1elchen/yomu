'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

export function SiteHeader() {
  const pathname = usePathname() ?? '/';
  const [dueCount, setDueCount] = useState<number>(0);
  const [isOffline, setIsOffline] = useState<boolean>(false);

  useEffect(() => {
    setIsOffline(!navigator.onLine);
    const onOnline = () => setIsOffline(false);
    const onOffline = () => setIsOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (pathname === '/login' || pathname.startsWith('/offline') || isOffline) {
      return;
    }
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
  }, [pathname, isOffline]);

  if (pathname === '/login') return null;

  const inOffline = pathname.startsWith('/offline');
  const inLibrary =
    !inOffline &&
    (pathname === '/' ||
      pathname.startsWith('/library') ||
      pathname.startsWith('/read'));
  const inDictionary = pathname.startsWith('/dictionary');
  const inReview = pathname.startsWith('/review');

  const dueBadge = dueCount > 15 ? '15+' : dueCount > 0 ? String(dueCount) : null;
  const blockWhenOffline = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (isOffline) event.preventDefault();
  };

  return (
    <header className="site-header">
      <div className="site-header-inner">
        <a
          className="brand"
          href={isOffline ? '/offline' : '/library'}
        >
          読む
        </a>
        <nav className="tabs" aria-label="主要導覽">
          <a
            className={`${inLibrary ? 'active' : ''} ${isOffline ? 'offline-dim' : ''}`.trim()}
            href="/library"
            aria-disabled={isOffline || undefined}
            onClick={blockWhenOffline}
          >
            文章庫
          </a>
          <a
            className={`${inDictionary ? 'active' : ''} ${isOffline ? 'offline-dim' : ''}`.trim()}
            href="/dictionary"
            aria-disabled={isOffline || undefined}
            onClick={blockWhenOffline}
          >
            辭典
          </a>
          <a
            className={`${inReview ? 'active' : ''} ${isOffline ? 'offline-dim' : ''}`.trim()}
            href="/review"
            aria-disabled={isOffline || undefined}
            onClick={blockWhenOffline}
          >
            複習
            {dueBadge ? <span className="nav-due-badge">{dueBadge}</span> : null}
          </a>
          {isOffline || inOffline ? (
            <a className={inOffline ? 'active' : ''} href="/offline">
              離線書櫃
            </a>
          ) : null}
        </nav>
        {isOffline ? (
          <span className="offline-pill" role="status">
            離線中
          </span>
        ) : (
          <a className="new-article" href="/new">
            <span aria-hidden="true">＋</span> 新增
            <span className="new-article-suffix">文章</span>
          </a>
        )}
      </div>
    </header>
  );
}
