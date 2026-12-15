import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { EdrdgNotice } from '../../../components/EdrdgNotice.tsx';
import { getDictionaryEntry } from '../../../lib/dictionary.ts';
import { toHiragana } from '../../../lib/text/kana.ts';
import { posLabel } from '../../../lib/text/pos.ts';
import { updateDictionaryWordStatus } from '../actions.ts';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ lexemeId: string }>;
}): Promise<Metadata> {
  const { lexemeId } = await params;
  const detail = getDictionaryEntry(lexemeId);
  return {
    title: detail ? `${detail.entry.lemma} · 辭典` : '辭典',
  };
}

export default async function DictionaryEntryPage({
  params,
  searchParams,
}: {
  params: Promise<{ lexemeId: string }>;
  searchParams: Promise<{ spelling?: string }>;
}) {
  const { lexemeId } = await params;
  const { spelling: spellingFilter } = await searchParams;
  const detail = getDictionaryEntry(lexemeId);
  if (!detail) notFound();

  const { entry, occurrences, forms, spellings, falseFriend, meaning } = detail;
  const filteredOccurrences = spellingFilter
    ? occurrences.filter((o) => o.spelling === spellingFilter)
    : occurrences;

  return (
    <main>
      <p className="back">
        <a href="/dictionary">← 辭典</a>
      </p>

      <h1 className="entry-head" lang="ja">
        {entry.lemma}
        {entry.reading ? (
          <span className="reading">{toHiragana(entry.reading)}</span>
        ) : null}
      </h1>
      <p className="subtitle">
        {posLabel(entry.pos)}
        {meaning?.band != null ? (
          <span className="band" title="JMdict 詞頻分級，數字越小越常見">
            {`nf${String(meaning.band).padStart(2, '0')}`}
          </span>
        ) : meaning?.common ? (
          <span className="band" title="JMdict 標為常用詞">
            常用
          </span>
        ) : null}
        {forms.length > 1 ? (
          <>
            {' · 出現形式 '}
            <span lang="ja">{forms.join('・')}</span>
          </>
        ) : null}
      </p>

      <div className="entry-status-bar">
        <form action={updateDictionaryWordStatus}>
          <input type="hidden" name="lexemeId" value={entry.id} />
          <input
            type="hidden"
            name="status"
            value={entry.learning ? 'none' : 'learning'}
          />
          <button
            type="submit"
            className={entry.learning ? 'status-pill active' : 'status-pill'}
          >
            {entry.learning ? '★ 已標為生詞' : '☆ 標為生詞'}
          </button>
        </form>
        <form action={updateDictionaryWordStatus}>
          <input type="hidden" name="lexemeId" value={entry.id} />
          <input
            type="hidden"
            name="status"
            value={entry.known ? 'none' : 'known'}
          />
          <button
            type="submit"
            className={entry.known ? 'status-pill active ok' : 'status-pill'}
          >
            {entry.known ? '✓ 已熟知（點擊恢復底線）' : '✓ 標為已熟知'}
          </button>
        </form>
      </div>

      {falseFriend ? (
        <p className="word-false-friend entry-false-friend" role="note">
          <strong>⚠️ 同形異義提醒：</strong>
          {falseFriend}
        </p>
      ) : null}

      <h2 className="section-label">語義</h2>
      {meaning === null ? (
        <p className="empty">JMdict 沒有收錄這個詞。可能是名字，或是專有造詞。</p>
      ) : (
        <>
          <ol className="senses">
            {meaning.senses.map((sense, index) => (
              <li key={index}>
                {sense.zh ? <span className="gloss-zh">{sense.zh}</span> : null}
                <span
                  className={sense.zh ? 'gloss-en' : 'gloss-en sole'}
                  lang="en"
                >
                  {sense.en}
                </span>
              </li>
            ))}
          </ol>
          {meaning.match === 'lemma' ? (
            <p className="caveat">
              這個詞只以辭書形對到 JMdict，沒有比對讀音，可能對到同形異音的另一個詞。
            </p>
          ) : meaning.match === 'derived' ? (
            <p className="caveat">
              JMdict 沒有收錄這個形式（例如可能形），這裡對到的是它的原形。
            </p>
          ) : null}

          {meaning.alternatives.length > 0 ? (
            <div className="alternatives">
              <p className="alternatives-label">
                {meaning.resolver
                  ? '同形同音的其他詞條，這裡依句意選了其中一個：'
                  : '同形同音的其他詞條，這裡取了最常見的一個：'}
              </p>
              <ul>
                {meaning.alternatives.map((other) => (
                  <li key={other.entryId}>
                    <span className="alt-headword" lang="ja">
                      {other.headword}
                      <span className="alt-reading">{other.reading}</span>
                    </span>
                    {other.glossZh ? (
                      <span className="alt-gloss">{other.glossZh}</span>
                    ) : (
                      <span className="alt-gloss" lang="en">
                        {other.glossEn}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      )}

      <h2 className="section-label">{`${filteredOccurrences.length} 次出現`}</h2>
      {spellings.length > 1 ? (
        <nav className="sub-facets" aria-label="寫法篩選">
          <a
            className={!spellingFilter ? 'active' : ''}
            href={`/dictionary/${entry.id}`}
          >
            全部寫法 <span className="count">{occurrences.length}</span>
          </a>
          {spellings.map((sp) => (
            <a
              key={sp.form}
              className={spellingFilter === sp.form ? 'active' : ''}
              href={`/dictionary/${entry.id}?spelling=${encodeURIComponent(sp.form)}`}
              lang="ja"
            >
              {sp.form} <span className="count">{sp.count}</span>
            </a>
          ))}
        </nav>
      ) : null}

      {filteredOccurrences.length === 0 ? (
        <p className="empty">這個詞只出現在尚未校對的文字裡。</p>
      ) : (
        <ul className="occurrences">
          {filteredOccurrences.map((occurrence) => (
            <li key={occurrence.tokenId}>
              <a
                href={`/read/${occurrence.sectionId}#sentence-${occurrence.sentenceId}`}
              >
                <span className="where" lang="ja">
                  {occurrence.workTitle}
                  {occurrence.sectionTitle ? ` · ${occurrence.sectionTitle}` : ''}
                  {occurrence.needsReview ? (
                    <span lang="zh-Hant-TW"> · 尚未校對</span>
                  ) : null}
                </span>
                <span className="quote" lang="ja">
                  {occurrence.sentenceText.slice(0, occurrence.charStart)}
                  <mark>
                    {occurrence.sentenceText.slice(
                      occurrence.charStart,
                      occurrence.charEnd,
                    )}
                  </mark>
                  {occurrence.sentenceText.slice(occurrence.charEnd)}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}

      <EdrdgNotice />
    </main>
  );
}
