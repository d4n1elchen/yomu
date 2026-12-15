import { eq, sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { surfaceFreq } from '../../db/schema.ts';
import { containsKanji, toHiragana } from '../text/kana.ts';
import { foldVariants } from '../text/variants.ts';
import { derivedForms } from './derive.ts';

/** Rank assigned to rare/unlisted orthographies (> any slider threshold). */
export const UNRANKED_SURFACE = 999_999;

/**
 * Blends Jiten's Japanese Fiction (`novelRank`) and All-Media (`globalRank`)
 * surface ranks into a single effective rank (1 = commonest).
 *
 * Weighting the commoner of the two at 70% rewards both everyday fiction words
 * (`頷く`, `呟く`) and everyday modern words (`メール`, `ログイン`), while words
 * rare in both (`佇む`, `呑む`, `何処`, `くぐもる`) keep high ranks.
 */
export function blendRanks(
  novelRank: number | null,
  globalRank: number | null,
): number {
  if (novelRank !== null && globalRank !== null) {
    const lo = Math.min(novelRank, globalRank);
    const hi = Math.max(novelRank, globalRank);
    return Math.max(1, Math.round(lo * 0.7 + hi * 0.3));
  }
  if (novelRank !== null) return Math.max(1, Math.round(novelRank * 1.15));
  if (globalRank !== null) return Math.max(1, Math.round(globalRank * 1.15));
  return UNRANKED_SURFACE;
}

export function hasSurfaceFreq(): boolean {
  const row = db
    .select({ one: surfaceFreq.rank })
    .from(surfaceFreq)
    .limit(1)
    .get();
  return row !== undefined;
}

export interface RankableToken {
  surface: string;
  lemma: string;
  lemmaReading: string;
  pos?: string;
  normalizedForm?: string | null;
}

export interface SurfaceRankLookup {
  /** Returns `null` when `surface_freq` has not been imported yet. */
  rankToken(token: RankableToken): number | null;
}

/**
 * Builds a fast lookup closure backed by SQLite prepared queries (with an
 * in-memory per-call memo) so importing a full novel does one indexed lookup
 * per unique `(form, reading)` instead of one per token occurrence.
 */
export function createSurfaceRankLookup(): SurfaceRankLookup {
  if (!hasSurfaceFreq()) {
    return { rankToken: () => null };
  }

  const exactMemo = new Map<string, number | null>();
  const formMemo = new Map<string, number | null>();

  function exactRank(form: string, hiraReading: string): number | null {
    const key = `${form}\t${hiraReading}`;
    if (exactMemo.has(key)) return exactMemo.get(key)!;
    const row = db
      .select({ rank: surfaceFreq.rank })
      .from(surfaceFreq)
      .where(
        sql`${surfaceFreq.form} = ${form} and ${surfaceFreq.reading} = ${hiraReading}`,
      )
      .get();
    const val = row?.rank ?? null;
    exactMemo.set(key, val);
    return val;
  }

  function formMinRank(form: string): number | null {
    if (formMemo.has(form)) return formMemo.get(form)!;
    const row = db
      .select({ rank: sql<number | null>`min(${surfaceFreq.rank})` })
      .from(surfaceFreq)
      .where(eq(surfaceFreq.form, form))
      .get();
    const val = row?.rank ?? null;
    formMemo.set(form, val);
    return val;
  }

  function lookupForm(form: string, hiraReading: string): number | null {
    if (!form) return null;
    if (hiraReading) {
      const exact = exactRank(form, hiraReading);
      if (exact !== null) return exact;
    }
    return formMinRank(form);
  }

  return {
    rankToken(token: RankableToken): number | null {
      const hira = toHiragana(token.lemmaReading || '');
      const foldedLemma = foldVariants(token.lemma).text.normalize('NFKC');

      if (containsKanji(token.surface)) {
        // Kanji surface: score strictly on the written kanji orthography so
        // rare spellings (`呑む`, `何処`) are never masked by `normalizedForm`.
        const direct =
          lookupForm(token.lemma, hira) ?? lookupForm(foldedLemma, hira);
        if (direct !== null) return direct;

        // Potential verbs (`読める` -> `読む`, `扱える` -> `扱う`) and と-adverbs
        // inherit their base word's rank rather than looking like unranked rarities.
        for (const derived of derivedForms(token.lemma, token.lemmaReading, {
          pos: token.pos ?? '動詞',
          posDetail: '自立',
          conjugationType: '一段',
        })) {
          const dr = lookupForm(derived.lemma, toHiragana(derived.reading));
          if (dr !== null) return Math.round(dr * 1.1);
        }
        return UNRANKED_SURFACE;
      }

      // Pure Latin acronyms (`AI`, `SNS`, `PC`, `VR`): Jiten only ranks Japanese
      // script tokens, so return null to let JMdict's `common` flag decide.
      if (!/[\u3040-\u30ff\u3400-\u9fff]/u.test(foldedLemma)) {
        return null;
      }

      // Kana / Latin surface: no kanji decoding burden, so take the commoner of
      // the kana spelling itself (`どこ` #194) and the canonical word (`食べる`
      // for `たべた`, `本当` for `ホント`).
      const candidates: number[] = [];
      for (const form of [
        token.lemma,
        foldedLemma,
        token.surface.normalize('NFKC'),
        token.normalizedForm ?? '',
      ]) {
        const r = lookupForm(form, hira);
        if (r !== null) candidates.push(r);
      }
      return candidates.length > 0 ? Math.min(...candidates) : UNRANKED_SURFACE;
    },
  };
}
