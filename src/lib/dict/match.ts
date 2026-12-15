import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  dictEntries,
  dictForms,
  dictSenses,
  lexemes,
  sentences,
  surfaceFreq,
  tokens,
} from '../../db/schema.ts';
import { contentWord } from '../dictionary.ts';
import { containsKanji, toHiragana } from '../text/kana.ts';
import { NAME_DICTIONARY } from '../text/names.ts';
import { derivedForms } from './derive.ts';
import { familyAgrees, posAgrees, type AnalyzerPos } from './pos.ts';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * How a lexeme reached its entry. Stored, because these are not equally good.
 *
 * - `lemma_reading` -- one entry survived on lemma, reading and grammar. The
 *   trustworthy case.
 * - `lemma_reading_multi` -- several did, and the commonest was taken. Nothing
 *   available distinguishes them, so the senses shown may belong to the other.
 * - `lemma` -- the reading matched nothing, so the lemma went alone and may
 *   have picked the wrong homograph, along with the wrong word's band.
 * - `derived` -- the lemma matched nothing at all, and a mechanical rewrite of
 *   it did: a potential verb to its plain form (会える -> 会う), a と-adverb to
 *   its stem. See `derivedForms`.
 */
export type MatchKind = 'lemma_reading' | 'lemma_reading_multi' | 'lemma' | 'derived';

export interface Match {
  entryId: string;
  kind: MatchKind;
}

export interface LinkStats {
  considered: number;
  /** Every match the reading took part in, ambiguous ones included. */
  lemmaReading: number;
  /** Of those, the ones where more than one entry survived. A subset. */
  ambiguous: number;
  /** Matched without the reading: on the lemma alone, or a derived form of it. */
  lemmaOnly: number;
  unmatched: number;
}

/**
 * Where an unranked-but-common entry sorts among the ranked ones. Halfway down
 * the 48 bands: it should beat a rarity at nf40 and lose to anything in the
 * common half of the newspaper corpus.
 *
 * A sort key only -- nothing is stored, and no entry is given a band it has
 * not got.
 */
const COMMON_WITHOUT_RANK = 24;

/**
 * Homographs are why a match needs ordering at all: 人気 is にんき and ひとけ.
 * Preferring the commonest entry picks the word a reader is overwhelmingly
 * more likely to have met; the id is a stable tiebreak so the same word never
 * links two ways on two runs.
 *
 * The `common` arm is load-bearing rather than a nicety. 居る is `ichi1` with
 * no `nf` rank at all, so ordering on the band alone hands every いる in the
 * corpus to 射る, "to shoot", at nf26.
 */
const preference = sql`coalesce(
  (select min(${surfaceFreq.rank}) from ${surfaceFreq}
   where ${surfaceFreq.form} = ${dictEntries.headword}
     and ${surfaceFreq.reading} = ${dictEntries.reading}),
  ${dictEntries.freqBand} * 500,
  case when ${dictEntries.common} then ${COMMON_WITHOUT_RANK * 500} else 999999 end
)`;

/**
 * Enough candidates to see the whole homograph cluster before grammar narrows
 * it. さん draws twelve entries; nothing observed comes close to this.
 */
const CANDIDATE_LIMIT = 32;

function candidates(
  tx: Tx | typeof db,
  lemma: string,
  reading: string | null,
): string[] {
  return tx
    .select({ entryId: dictForms.entryId })
    .from(dictForms)
    .innerJoin(dictEntries, eq(dictEntries.id, dictForms.entryId))
    .where(
      reading === null
        ? eq(dictForms.text, lemma)
        : and(eq(dictForms.text, lemma), eq(dictForms.reading, reading)),
    )
    .orderBy(preference, asc(dictEntries.id))
    .limit(CANDIDATE_LIMIT)
    .all()
    .map((row) => row.entryId);
}

/** Every JMdict part-of-speech tag used by any sense of these entries. */
function tagsFor(
  tx: Tx | typeof db,
  entryIds: string[],
): Map<string, Set<string>> {
  const byEntry = new Map<string, Set<string>>();
  if (entryIds.length === 0) return byEntry;

  const rows = tx
    .select({ entryId: dictSenses.entryId, pos: dictSenses.pos })
    .from(dictSenses)
    .where(inArray(dictSenses.entryId, entryIds))
    .all();

  for (const row of rows) {
    let tags = byEntry.get(row.entryId);
    if (!tags) byEntry.set(row.entryId, (tags = new Set()));
    for (const tag of row.pos.split(',')) if (tag !== '') tags.add(tag);
  }
  return byEntry;
}

/**
 * Narrows a candidate list to the entries that could grammatically be this
 * token, keeping preference order.
 *
 * When nothing agrees exactly, the entries of the same kind of word stand in --
 * the POS map is partial by design, and IPADIC and JMdict disagree about some
 * conjugation classes (居る is 一段 to one and `v5r` to the other). Only where the
 * analyzer's part of speech sets no floor does the whole list stand in, because
 * an entry whose senses are all tagged in a way the map does not cover must not
 * be dropped. A verb with no verb entry is left unmatched: linking it to a noun
 * is never right, and unmatched at least marks it for the reader.
 */
function narrow(
  ranked: string[],
  tags: Map<string, Set<string>>,
  analyzer: AnalyzerPos,
): string[] {
  const agreeing = ranked.filter((id) => posAgrees(analyzer, tags.get(id) ?? []));
  if (agreeing.length > 0) return agreeing;
  const family = ranked.filter((id) => familyAgrees(analyzer.pos, tags.get(id) ?? []) !== false);
  return family;
}

/**
 * Matches one analyzer lexeme against JMdict on lemma, reading, and grammar.
 *
 * The reading is what disambiguates homographs, so it is tried first and alone
 * counts as a real match. kuromoji reports readings in katakana and JMdict
 * writes them in hiragana, so the fold happens here rather than being assumed
 * anywhere: both sides are hiragana by the time they meet.
 *
 * Grammar then settles what the reading could not. 入る and 居る are both いる,
 * both flagged common and neither ranked -- but one is `v5r` and the other
 * `v1`, and IPADIC knows which way the token conjugated.
 *
 * Falling back to the lemma alone recovers the cases where IPADIC and JMdict
 * disagree about a reading, at the cost of possibly picking the wrong
 * homograph -- which is why the caller records which of the two happened.
 */
export function matchLexeme(
  lemma: string,
  reading: string,
  analyzer: AnalyzerPos,
  tx: Tx | typeof db = db,
  normalizedForm?: string | null,
): Match | null {
  const found = matchCandidates(lemma, reading, analyzer, tx, normalizedForm);
  return found === null ? null : { entryId: found.survivors[0]!, kind: found.kind };
}

/**
 * Every entry that survived lemma, reading and grammar, best first.
 *
 * `matchLexeme` takes the head of this list and throws the rest away, which is
 * the right thing for a link but the wrong thing to tell a reader. The
 * Dictionary shows the runners-up, so that when the pick is wrong -- なる takes
 * 生る "to bear fruit" over 成る "to become", and no signal in JMdict separates
 * them -- the right answer is visible one line below rather than hidden behind
 * an apology.
 *
 * Recomputed rather than stored: it is two indexed queries, and storing it
 * would mean a table that goes stale every time the matching rule improves.
 */
export function matchCandidates(
  lemma: string,
  reading: string,
  analyzer: AnalyzerPos,
  tx: Tx | typeof db = db,
  normalizedForm?: string | null,
): { survivors: string[]; kind: MatchKind } | null {
  if (lemma === '') return null;
  const hira = reading !== '' ? toHiragana(reading) : null;
  const nfkcLemma = lemma.normalize('NFKC');
  const norm =
    normalizedForm && normalizedForm !== '' && normalizedForm !== lemma
      ? normalizedForm
      : null;

  const tryLookup = (
    form: string,
    r: string | null,
  ): { survivors: string[]; kind: MatchKind } | null => {
    const ranked = candidates(tx, form, r);
    if (ranked.length === 0) return null;
    const survivors = narrow(ranked, tagsFor(tx, ranked), analyzer);
    if (survivors.length === 0) return null;
    return {
      survivors,
      kind:
        r === null
          ? 'lemma'
          : survivors.length > 1
            ? 'lemma_reading_multi'
            : 'lemma_reading',
    };
  };

  // When a kana token carries a specific kanji normalizedForm from Sudachi
  // (e.g. `つく` in `気がつく` -> `付く`), prefer that contextual kanji entry.
  if (norm && !containsKanji(lemma) && containsKanji(norm) && hira !== null) {
    const byNorm = tryLookup(norm, hira);
    if (byNorm) return byNorm;
  }

  if (hira !== null) {
    const exact = tryLookup(lemma, hira);
    if (exact) return exact;
    if (nfkcLemma !== lemma) {
      const nfkc = tryLookup(nfkcLemma, hira);
      if (nfkc) return nfkc;
    }
    if (norm) {
      const byNorm = tryLookup(norm, hira);
      if (byNorm) return byNorm;
    }
  }

  const byLemma = tryLookup(lemma, null);
  if (byLemma) return byLemma;
  if (nfkcLemma !== lemma) {
    const byNfkc = tryLookup(nfkcLemma, null);
    if (byNfkc) return byNfkc;
  }
  if (norm) {
    const byNormOnly = tryLookup(norm, null);
    if (byNormOnly) return byNormOnly;
  }

  // Only once the word as analyzed has matched nothing. Each rewrite names the
  // exact tags its result must carry, so 会える can reach 会う (v5u) and never an
  // unrelated 会う-shaped noun.
  for (const form of derivedForms(lemma, reading, analyzer)) {
    for (const formReading of form.reading === '' ? [null] : [toHiragana(form.reading), null]) {
      const found = candidates(tx, form.lemma, formReading);
      const tags = tagsFor(tx, found);
      const survivors = found.filter((id) =>
        [...(tags.get(id) ?? [])].some((tag) => form.tags.includes(tag)),
      );
      if (survivors.length > 0) return { survivors, kind: 'derived' };
    }
  }
  return null;
}

/**
 * Links every lexeme that has not been matched yet.
 *
 * Called at the end of an article import, and by `scripts/import-jmdict.ts`
 * once the dictionary itself has changed. Only unlinked rows are touched, so
 * importing an article does not re-match the whole Dictionary; `relink` forces
 * the full pass for when the matching rule itself changes.
 *
 * Unmatched is left as null rather than recorded as a failure. An unmatched
 * word is usually a name or a mis-segmentation, and the reader marks it hard
 * precisely because nothing vouches for it.
 */
export function linkLexemes(
  tx: Tx | typeof db = db,
  options: { relink?: boolean } = {},
): LinkStats {
  const pending = tx
    .select({
      id: lexemes.id,
      lemma: lexemes.lemma,
      reading: lexemes.reading,
      pos: lexemes.pos,
      posDetail: lexemes.posDetail,
      conjugationType: lexemes.conjugationType,
    })
    .from(lexemes)
    // A null link stamped by a resolver is the model rejecting every candidate,
    // not a word still waiting to be matched; only a relink reopens it.
    .where(
      and(
        // A confirmed name is not a JMdict word, whatever its kanji spell.
        ne(lexemes.dictionary, NAME_DICTIONARY),
        options.relink ? undefined : isNull(lexemes.dictEntryId),
      ),
    )
    .all();

  const stats: LinkStats = {
    considered: pending.length,
    lemmaReading: 0,
    ambiguous: 0,
    lemmaOnly: 0,
    unmatched: 0,
  };

  for (const lexeme of pending) {
    const match = matchLexeme(lexeme.lemma, lexeme.reading, lexeme, tx);
    if (!match) {
      stats.unmatched++;
      if (options.relink) {
        // A relink recomputes the deterministic link, so any earlier model
        // resolution of this row no longer describes it -- clear the provenance
        // with the link it annotated rather than leave it pointing at nothing.
        tx.update(lexemes)
          .set({ dictEntryId: null, dictMatch: null, dictResolver: null })
          .where(eq(lexemes.id, lexeme.id))
          .run();
      }
      continue;
    }
    if (match.kind === 'lemma' || match.kind === 'derived') {
      stats.lemmaOnly++;
    } else {
      stats.lemmaReading++;
      if (match.kind === 'lemma_reading_multi') stats.ambiguous++;
    }

    // The non-relink path only ever touches rows with no entry yet, whose
    // `dictResolver` is already null; clearing it on relink keeps a rebuilt link
    // from carrying a stale model stamp for a pick the model did not make.
    tx.update(lexemes)
      .set(
        options.relink
          ? { dictEntryId: match.entryId, dictMatch: match.kind, dictResolver: null }
          : { dictEntryId: match.entryId, dictMatch: match.kind },
      )
      .where(eq(lexemes.id, lexeme.id))
      .run();
  }

  return stats;
}

/**
 * Populates per-occurrence `token.dictEntryId` and `token.dictMatch`.
 *
 * Tokens whose `normalizedForm` matches `lexeme.lemma` inherit their lexeme's
 * link in one bulk SQL update; tokens where Sudachi gave a distinct contextual
 * `normalizedForm` (`気がつく` -> `付く`, `ホント` -> `本当`) are matched with
 * that contextual form so different occurrences of `つく` in the same novel no
 * longer share one global homograph guess.
 */
export function linkTokens(
  tx: Tx | typeof db = db,
  options: { sectionId?: string; relink?: boolean } = {},
): void {
  const inSection = options.sectionId
    ? sql`and ${tokens.sentenceId} in (
        select ${sentences.id} from ${sentences}
        where ${sentences.sectionId} = ${options.sectionId}
      )`
    : sql``;
  const onlyUnlinked = options.relink
    ? sql``
    : sql`and ${tokens.dictEntryId} is null and ${tokens.dictResolver} is null`;

  // Fast bulk path: inherit lexeme link when normalizedForm adds no new spelling.
  tx.run(sql`
    update ${tokens}
    set
      dict_entry_id = (select ${lexemes.dictEntryId} from ${lexemes} where ${lexemes.id} = ${tokens.lexemeId}),
      dict_match = (select ${lexemes.dictMatch} from ${lexemes} where ${lexemes.id} = ${tokens.lexemeId}),
      dict_resolver = ${options.relink ? sql`null` : sql`${tokens.dictResolver}`}
    where (${tokens.normalizedForm} is null or ${tokens.normalizedForm} = (
      select ${lexemes.lemma} from ${lexemes} where ${lexemes.id} = ${tokens.lexemeId}
    ))
    ${inSection}
    ${onlyUnlinked}
  `);

  // Contextual normalizedForm path: memoized per (lexemeId, normalizedForm).
  const contextualRows = tx
    .select({
      tokenId: tokens.id,
      lexemeId: tokens.lexemeId,
      normalizedForm: tokens.normalizedForm,
      dictionary: lexemes.dictionary,
      lemma: lexemes.lemma,
      reading: lexemes.reading,
      pos: lexemes.pos,
      posDetail: lexemes.posDetail,
      conjugationType: lexemes.conjugationType,
    })
    .from(tokens)
    .innerJoin(lexemes, eq(lexemes.id, tokens.lexemeId))
    .where(
      sql`${tokens.normalizedForm} is not null
        and ${tokens.normalizedForm} <> ${lexemes.lemma}
        and ${lexemes.dictionary} <> ${NAME_DICTIONARY}
        and (${tokens.isContent} is null or ${tokens.isContent} = 1)
        ${inSection}
        ${onlyUnlinked}`,
    )
    .all();

  if (contextualRows.length === 0) return;

  const memo = new Map<string, Match | null>();
  for (const row of contextualRows) {
    const key = `${row.lexemeId}\t${row.normalizedForm}`;
    let match = memo.get(key);
    if (match === undefined) {
      match = matchLexeme(
        row.lemma,
        row.reading,
        {
          pos: row.pos,
          posDetail: row.posDetail,
          conjugationType: row.conjugationType,
        },
        tx,
        row.normalizedForm,
      );
      memo.set(key, match);
    }
    tx.update(tokens)
      .set({
        dictEntryId: match?.entryId ?? null,
        dictMatch: match?.kind ?? null,
        ...(options.relink ? { dictResolver: null } : {}),
      })
      .where(eq(tokens.id, row.tokenId))
      .run();
  }
}

/**
 * The match rate over the words the Dictionary actually lists.
 *
 * The denominator matters more than the number. Counting every lexeme buries
 * the answer: 。、「」！ are lexemes and none of them will ever be in JMdict, so
 * a raw rate measures how much punctuation the text had. This counts content
 * words that occur in a reviewed sentence -- `contentWord` and the needsReview
 * filter, the same two conditions the Dictionary page and the Library's vocab
 * column are built on, so the rate describes the words a reader will actually
 * be shown a card for.
 */
export function dictionaryMatchReport(tx: Tx | typeof db = db): LinkStats {
  const rows = tx
    .select({
      kind: lexemes.dictMatch,
      count: sql<number>`count(distinct ${lexemes.id})`,
    })
    .from(lexemes)
    .innerJoin(tokens, eq(tokens.lexemeId, lexemes.id))
    .innerJoin(sentences, eq(sentences.id, tokens.sentenceId))
    .where(sql`${contentWord} and ${sentences.needsReview} = 0`)
    .groupBy(lexemes.dictMatch)
    .all();

  const of = (kind: string | null) =>
    rows.find((row) => row.kind === kind)?.count ?? 0;

  return {
    considered: rows.reduce((total, row) => total + row.count, 0),
    lemmaReading: of('lemma_reading') + of('lemma_reading_multi'),
    ambiguous: of('lemma_reading_multi'),
    lemmaOnly: of('lemma') + of('derived'),
    unmatched: of(null),
  };
}
