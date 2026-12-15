import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { TsutsujiNotice } from '../../../../components/TsutsujiNotice.tsx';
import { examplesOf, isKept, keptPoints } from '../../../../lib/grammar/library.ts';
import { loadGrammar } from '../../../../lib/grammar/load.ts';
import {
  keepGrammarFromDictionary,
  releaseGrammarFromDictionary,
} from '../../actions.ts';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ pointId: string }>;
}): Promise<Metadata> {
  const { pointId: rawPointId } = await params;
  const pointId = decodeURIComponent(rawPointId);
  const point = loadGrammar().point(pointId);
  return {
    title: point ? `～${point.base} · 文法` : '文法',
  };
}

export default async function GrammarPointPage({
  params,
}: {
  params: Promise<{ pointId: string }>;
}) {
  const { pointId: rawPointId } = await params;
  const pointId = decodeURIComponent(rawPointId);
  const grammar = loadGrammar();
  const point = grammar.point(pointId);
  const kept = isKept(pointId);
  if (!point && !kept) notFound();

  const examples = examplesOf(pointId);
  const keptIds = new Set(keptPoints().map((p) => p.pointId));
  const peers = grammar.peers(pointId);

  return (
    <main>
      <p className="back">
        <a href="/dictionary?grammar=1">← 文法</a>
      </p>

      <h1 className="entry-head" lang="ja">
        ～{point?.base ?? pointId}
        {point?.origin === 'user' ? (
          <span className="user-tag" lang="zh-Hant-TW">
            自建句型
          </span>
        ) : null}
      </h1>
      <p className="subtitle">
        {point ? (
          <>
            難度 {point.difficulty}
            <span className="grammar-class" lang="ja">
              {' · '}
              {point.meaningName}
            </span>
          </>
        ) : (
          '這個句型已不在目前的つつじ中'
        )}
      </p>

      <div className="entry-status-bar">
        {kept ? (
          <form action={releaseGrammarFromDictionary}>
            <input type="hidden" name="pointId" value={pointId} />
            <button type="submit" className="status-pill active">
              ★ 已收藏（點擊移出個人複習清單）
            </button>
          </form>
        ) : point ? (
          <form action={keepGrammarFromDictionary}>
            <input type="hidden" name="pointId" value={pointId} />
            <button type="submit" className="status-pill">
              ＋ 加入個人文法庫（納入複習）
            </button>
          </form>
        ) : null}
      </div>

      <h2 className="section-label">意思</h2>
      {point?.nameZh ? (
        <ol className="senses">
          <li>
            <span className="gloss-zh">{point.nameZh}</span>
            <span className="gloss-en sole">{point.glossZh}</span>
          </li>
        </ol>
      ) : (
        <p className="empty">還沒有中文說明。</p>
      )}

      {peers.length > 0 ? (
        <>
          <h2 className="section-label">相似句型</h2>
          <ul className="grammar-peers">
            {peers.map((peer) => (
              <li key={peer.id}>
                <a href={`/dictionary/grammar/${encodeURIComponent(peer.id)}`}>
                  <span lang="ja">～{peer.base}</span>
                  <span className="grammar-peer-gloss">{peer.glossZh ?? peer.nameZh}</span>
                  {keptIds.has(peer.id) ? (
                    <span className="grammar-peer-kept">已在文法庫</span>
                  ) : null}
                </a>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <h2 className="section-label">{`全書庫共 ${examples.length} 個例句`}</h2>
      {examples.length === 0 ? (
        <p className="empty">
          {kept
            ? '例句所在的文章已刪除。句型還留在文法庫裡。'
            : '目前書庫中尚無此句型的出現紀錄。'}
        </p>
      ) : (
        <ul className="occurrences">
          {examples.map((example) => (
            <li key={example.sentenceId}>
              <a href={`/read/${example.sectionId}#sentence-${example.sentenceId}`}>
                <span className="where" lang="ja">
                  {example.source === 'manual' ? (
                    <span className="learn-dot" title="手動收藏例句">
                      ★
                    </span>
                  ) : null}
                  {example.workTitle}
                  {example.sectionTitle ? ` · ${example.sectionTitle}` : ''}
                  {example.stale ? <span lang="zh-Hant-TW"> · 句子已修改</span> : null}
                </span>
                <span className="quote" lang="ja">
                  {example.stale ? (
                    example.text
                  ) : (
                    <>
                      {example.text.slice(0, example.charStart)}
                      <mark>{example.text.slice(example.charStart, example.charEnd)}</mark>
                      {example.text.slice(example.charEnd)}
                    </>
                  )}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}

      <TsutsujiNotice />
    </main>
  );
}
