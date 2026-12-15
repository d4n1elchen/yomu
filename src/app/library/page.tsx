import type { Metadata } from 'next';
import { after } from 'next/server';
import { AnalysisPoller } from '../../components/AnalysisPoller.tsx';
import { DeleteArticle } from '../../components/DeleteArticle.tsx';
import { OfflineShelfLink } from '../../components/OfflineShelfLink.tsx';
import { ensureDraining } from '../../lib/analysis/drain.ts';
import { listArticles } from '../../lib/article.ts';
import { relativeTime } from '../../lib/time.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '文章庫',
};

export default function LibraryPage() {
  const articles = listArticles();

  // Restart recovery. A drain interrupted by a server restart leaves sections
  // unresolved and senses untranslated, and nothing else would ever pick them
  // up. Opening the Library -- where a stalled article is visibly waiting -- is
  // the natural moment to resume. `ensureDraining` is a no-op when one is
  // already running or the host was just found down, so this is safe to fire on
  // every render.
  after(ensureDraining);

  const analysing = articles.some((article) => article.analysis !== null);

  return (
    <main>
      <h1>文章庫</h1>
      {/* Only while something is pending; it unmounts when the last one lands. */}
      {analysing ? <AnalysisPoller /> : null}

      {articles.length === 0 ? (
        <p className="empty">
          還沒有文章。<a href="/new">新增一篇</a>，詞彙就會開始累積到辭典裡。
        </p>
      ) : (
        <div className="library">
          {/* Built like a row -- the columns in a grid, the delete control's
              slot beside it -- so each heading sits over the numbers it names. */}
          <div className="library-head" aria-hidden="true">
            <div className="library-cols">
              <span>標題</span>
              <span>最近閱讀</span>
              <span className="num">詞彙</span>
              <span className="num">文法</span>
            </div>
            <span className="row-action" />
          </div>

          <ul>
            {articles.map((article) => {
              const title = (
                <span className="title" lang="ja">
                  <span className="title-text">{article.title}</span>
                  {/* A book's row speaks for all of its chapters, and says so.
                      One section is an article and needs no count. */}
                  {article.sectionCount > 1 ? (
                    <span className="chapter-count">共 {article.sectionCount} 章</span>
                  ) : null}
                  {article.author ? (
                    <span className="author">{article.author}</span>
                  ) : null}
                </span>
              );
              const counts = (
                <>
                  <span className="num">
                    {article.vocabCount}
                    {/* The column header names it on a wide screen; a phone
                        hides the header, so the number carries its own. */}
                    <span className="unit"> 詞</span>
                  </span>
                  {/* Points kept from this work, not points it contains: grammar
                      is only found when asked for, so that is what is known. */}
                  <span className={article.grammarCount === 0 ? 'num zero' : 'num'}>
                    {article.grammarCount}
                    <span className="unit"> 句型</span>
                  </span>
                </>
              );

              // Progress displaces the last-read time while anything in the work
              // is still resolving -- it is the more urgent of the two, and they
              // share a column. A book shows both states at once: chapter one
              // open, chapter twelve still being analysed.
              const status = article.analysis ? (
                <span
                  className="analysing"
                  role="progressbar"
                  aria-valuenow={article.analysis.done}
                  aria-valuemin={0}
                  aria-valuemax={article.analysis.total}
                  aria-label="分析進度"
                >
                  <span className="analysing-label">
                    <span>分析中</span>
                    {article.analysis.total > 0 ? (
                      <span>
                        {Math.floor(
                          (article.analysis.done / article.analysis.total) * 100,
                        )}
                        %
                      </span>
                    ) : null}
                  </span>
                  <span className="analysing-bar">
                    <span
                      className={
                        article.analysis.total > 0
                          ? 'analysing-fill'
                          : 'analysing-fill indeterminate'
                      }
                      style={{
                        ['--progress' as string]:
                          article.analysis.total > 0
                            ? article.analysis.done / article.analysis.total
                            : 0,
                      }}
                    />
                  </span>
                </span>
              ) : (
                <span className="last">
                  {relativeTime(article.lastReadAt)}
                  {article.progress !== null ? (
                    <span className="read-progress">已讀 {article.progress}%</span>
                  ) : null}
                </span>
              );

              // Not readable: a span rather than a link, so there is nothing to
              // click. The row is not hidden -- the work exists and its
              // vocabulary is already counted; the chapter it would open just
              // cannot be read until that chapter's links stop moving.
              return (
                <li key={article.workId}>
                  {article.readable ? (
                    <a href={`/read/${article.sectionId}`}>
                      {title}
                      {status}
                      {counts}
                    </a>
                  ) : (
                    <span className="pending" aria-disabled="true">
                      {title}
                      {status}
                      {counts}
                    </span>
                  )}
                  <DeleteArticle
                    workId={article.workId}
                    title={article.title}
                    sectionCount={article.sectionCount}
                  />
                </li>
              );
            })}
          </ul>

          <p className="note">
            文法是從這本書收進文法庫的句型數。在句子上雙擊，就能看到句中的句型並加入。
          </p>
          <OfflineShelfLink />
        </div>
      )}
    </main>
  );
}
