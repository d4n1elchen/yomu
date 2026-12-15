import type { Metadata } from 'next';
import { after } from 'next/server';
import { AnalysisPoller } from '../../components/AnalysisPoller.tsx';
import { EdrdgNotice } from '../../components/EdrdgNotice.tsx';
import { TsutsujiNotice } from '../../components/TsutsujiNotice.tsx';
import { indexedGrammarPoints, keptPoints } from '../../lib/grammar/library.ts';
import { ensureDraining } from '../../lib/analysis/drain.ts';
import { listDictionary } from '../../lib/dictionary.ts';
import { listNames } from '../../lib/names.ts';
import { unconfirmName, updateDictionaryWordStatus } from './actions.ts';
import { knownCount, learningCount } from '../../lib/vocab.ts';
import { translationProgress } from '../../lib/translate/translate.ts';
import { toHiragana } from '../../lib/text/kana.ts';
import { posLabel } from '../../lib/text/pos.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '辭典',
};

export default async function DictionaryPage({
  searchParams,
}: {
  searchParams: Promise<{
    pos?: string;
    q?: string;
    learning?: string;
    known?: string;
    names?: string;
    grammar?: string;
    scope?: string;
  }>;
}) {
  const {
    pos,
    q,
    learning: learningParam,
    known: knownParam,
    names: namesParam,
    grammar: grammarParam,
    scope: scopeParam,
  } = await searchParams;
  const learning = learningParam === '1';
  const known = knownParam === '1' && !learning;
  const names = listNames();
  const showNames = namesParam === '1' && names.length > 0;
  const showGrammar = grammarParam === '1';

  const keptGrammar = keptPoints();
  const allGrammar = indexedGrammarPoints({ q: showGrammar ? q : undefined });
  const grammarScope: 'all' | 'kept' =
    scopeParam === 'kept'
      ? 'kept'
      : scopeParam === 'all'
        ? 'all'
        : allGrammar.length > 0
          ? 'all'
          : 'kept';
  const displayedGrammar =
    grammarScope === 'kept'
      ? q
        ? keptGrammar.filter(
            (p) =>
              p.base.includes(q) ||
              (p.nameZh ?? '').includes(q) ||
              (p.glossZh ?? '').includes(q),
          )
        : keptGrammar
      : allGrammar;

  const { entries, total, facets } = listDictionary({
    pos,
    q: showGrammar ? undefined : q,
    learning,
    known,
  });
  const learningTotal = learningCount();
  const knownTotal = knownCount();
  const totalGrammarBadge = Math.max(allGrammar.length, keptGrammar.length);

  const glosses = translationProgress();
  const translating = glosses.total > 0 && glosses.done < glosses.total;

  after(ensureDraining);

  const href = (next: {
    pos?: string;
    q?: string;
    learning?: boolean;
    known?: boolean;
  }) => {
    const params = new URLSearchParams();
    if (next.pos) params.set('pos', next.pos);
    if (next.q) params.set('q', next.q);
    if (next.learning) params.set('learning', '1');
    if (next.known) params.set('known', '1');
    const query = params.toString();
    return query ? `/dictionary?${query}` : '/dictionary';
  };

  return (
    <main>
      <h1>辭典</h1>
      <p className="subtitle">
        {showGrammar ? (
          grammarScope === 'all'
            ? `全書庫共檢索到 ${displayedGrammar.length} 個句型（個人已收藏 ${keptGrammar.length} 個）`
            : `個人文法庫共 ${displayedGrammar.length} 個句型`
        ) : (
          <>
            共 {total} 個詞
            {entries.length < total ? `，顯示前 ${entries.length} 個` : ''}
          </>
        )}
      </p>

      {translating ? (
        <>
          <AnalysisPoller />
          <p
            className="gloss-progress"
            role="progressbar"
            aria-valuenow={glosses.done}
            aria-valuemin={0}
            aria-valuemax={glosses.total}
            aria-label="中文語義翻譯進度"
          >
            <span>中文語義翻譯中</span>
            <span className="analysing-bar">
              <span
                className="analysing-fill"
                style={{
                  ['--progress' as string]: glosses.done / glosses.total,
                }}
              />
            </span>
            <span className="pct">
              {Math.floor((glosses.done / glosses.total) * 100)}%
            </span>
            <span>
              尚有 {glosses.total - glosses.done} 個詞條待翻譯，完成前先顯示英文。
            </span>
          </p>
        </>
      ) : null}

      <form action="/dictionary" className="filter-form">
        {pos && !showGrammar ? <input type="hidden" name="pos" value={pos} /> : null}
        {showGrammar ? <input type="hidden" name="grammar" value="1" /> : null}
        {showGrammar && scopeParam ? (
          <input type="hidden" name="scope" value={scopeParam} />
        ) : null}
        {learning ? <input type="hidden" name="learning" value="1" /> : null}
        {known ? <input type="hidden" name="known" value="1" /> : null}
        <input
          type="text"
          name="q"
          defaultValue={q ?? ''}
          placeholder={showGrammar ? '搜尋句型或中文說明' : '以辭書形或讀音搜尋'}
          aria-label="搜尋辭典"
        />
        <button type="submit">搜尋</button>
      </form>

      <nav className="facets" aria-label="辭典分類">
        <a
          className={
            pos || learning || known || showNames || showGrammar ? '' : 'active'
          }
          href={href({ q: showGrammar ? undefined : q })}
        >
          實詞
        </a>
        {learningTotal > 0 ? (
          <a
            className={learning && !showNames && !showGrammar ? 'active' : ''}
            href={href({ q: showGrammar ? undefined : q, learning: true })}
          >
            生詞 <span className="count">{learningTotal}</span>
          </a>
        ) : null}
        {knownTotal > 0 ? (
          <a
            className={known && !showNames && !showGrammar ? 'active' : ''}
            href={href({ q: showGrammar ? undefined : q, known: true })}
          >
            已熟知 <span className="count">{knownTotal}</span>
          </a>
        ) : null}
        <a className={showGrammar ? 'active' : ''} href="/dictionary?grammar=1">
          文法{' '}
          {totalGrammarBadge > 0 ? (
            <span className="count">{totalGrammarBadge}</span>
          ) : null}
        </a>
        {names.length > 0 ? (
          <a className={showNames ? 'active' : ''} href="/dictionary?names=1">
            人名 <span className="count">{names.length}</span>
          </a>
        ) : null}
        {!showGrammar
          ? facets.map((facet) => (
              <a
                key={facet.pos}
                className={
                  pos === facet.pos && !learning && !known && !showNames
                    ? 'active'
                    : ''
                }
                href={href({ pos: facet.pos, q, learning, known })}
              >
                {posLabel(facet.pos)} <span className="count">{facet.count}</span>
              </a>
            ))
          : null}
      </nav>

      {showGrammar ? (
        <>
          <nav className="sub-facets" aria-label="文法檢索範圍">
            <a
              className={grammarScope === 'all' ? 'active' : ''}
              href={`/dictionary?grammar=1&scope=all${q ? `&q=${encodeURIComponent(q)}` : ''}`}
            >
              全書庫句型 <span className="count">{allGrammar.length}</span>
            </a>
            <a
              className={grammarScope === 'kept' ? 'active' : ''}
              href={`/dictionary?grammar=1&scope=kept${q ? `&q=${encodeURIComponent(q)}` : ''}`}
            >
              已收藏（複習） <span className="count">{keptGrammar.length}</span>
            </a>
          </nav>

          {displayedGrammar.length === 0 ? (
            <p className="empty">
              {grammarScope === 'kept'
                ? '還沒有收藏任何句型。閱讀時在句子上雙擊，或從「全書庫句型」點入即可加入。'
                : '尚無檢索到的句型，匯入書籍後系統會在背景自動索引全書句型。'}
            </p>
          ) : (
            <ul className="entries grammar-entries">
              {displayedGrammar.map((point) => (
                <li key={point.pointId}>
                  <a href={`/dictionary/grammar/${encodeURIComponent(point.pointId)}`}>
                    <span className="lemma" lang="ja">
                      {point.kept ? (
                        <span className="learn-dot" title="已加入文法庫">
                          ★
                        </span>
                      ) : null}
                      ～{point.base}
                      {point.origin === 'user' ? (
                        <span className="user-tag" lang="zh-Hant-TW">
                          自建
                        </span>
                      ) : null}
                    </span>
                    <span className="entry-meta">
                      {point.difficulty ? `${point.difficulty} · ` : ''}
                      {point.glossZh ?? point.nameZh ?? ''}
                    </span>
                    <span className="tally">{point.examples}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : showNames ? (
        <ul className="entries names">
          {names.map((name) => (
            <li key={name.lexemeId}>
              <a href={`/dictionary/${name.lexemeId}`}>
                <span className="lemma" lang="ja">
                  {name.surface}
                  {name.reading ? (
                    <span className="reading">{toHiragana(name.reading)}</span>
                  ) : null}
                </span>
                <span className="entry-meta" lang="ja">
                  {name.workTitles.join('・')}
                </span>
                <span className="tally">{name.occurrences}</span>
              </a>
              <form action={unconfirmName}>
                <input type="hidden" name="lexemeId" value={name.lexemeId} />
                <button type="submit" className="link">
                  取消人名
                </button>
              </form>
            </li>
          ))}
        </ul>
      ) : entries.length === 0 ? (
        <p className="empty">
          {learning
            ? '還沒有標記生詞。閱讀時點選有底線的詞，卡片上可以把它加進來。'
            : known
              ? '還沒有標為已熟知的詞。閱讀或複習時標為已熟知後，底線會隱藏並記錄於此。'
              : '還沒有符合的詞。'}
          {learning || known ? null : <a href="/new">新增一篇文章</a>}
          {learning || known ? null : '，詞彙就會累積到這裡。'}
        </p>
      ) : (
        <ul className="entries">
          {entries.map((entry) => (
            <li key={entry.id} className={known ? 'entry-with-action' : undefined}>
              <a href={`/dictionary/${entry.id}`}>
                <span className="lemma" lang="ja">
                  {entry.learning ? (
                    <span className="learn-dot" title="生詞" aria-label="生詞">
                      ★
                    </span>
                  ) : entry.known ? (
                    <span className="known-dot" title="已熟知" aria-label="已熟知">
                      ✓
                    </span>
                  ) : null}
                  {entry.lemma}
                  {entry.reading ? (
                    <span className="reading">{toHiragana(entry.reading)}</span>
                  ) : null}
                </span>
                <span className="entry-meta">
                  {posLabel(entry.pos)}
                  {entry.forms.length > 1 ? (
                    <>
                      {' · '}
                      <span lang="ja">{entry.forms.join('・')}</span>
                    </>
                  ) : null}
                </span>
                <span className="tally">{entry.occurrences}</span>
              </a>
              {known ? (
                <form action={updateDictionaryWordStatus}>
                  <input type="hidden" name="lexemeId" value={entry.id} />
                  <input type="hidden" name="status" value="none" />
                  <button type="submit" className="link">
                    恢復底線
                  </button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {showGrammar ? <TsutsujiNotice /> : <EdrdgNotice />}
    </main>
  );
}
