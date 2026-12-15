/**
 * Which words get the statistical dashed underline.
 *
 * Uses surface-orthography corpus rank (`surfaceRank` from Jiten Fiction +
 * Global) whenever imported, so kana-usual words (`どこ` #194, `たべた` #300)
 * stay plain text while rare kanji spellings (`何処` #11,750, `呑む` #8,820)
 * and literary vocabulary (`佇む` #7,510, `くぐもる` #29,600) are marked.
 * Falls back cleanly to JMdict `freqBand` + `common` when `surface_freq` has
 * not been imported.
 */

export const MAX_BAND = 48;
export const DEFAULT_LEVEL = 20;

/** Author furigana removes kanji-reading friction while keeping obscure words tappable. */
const BOOK_RUBY_DISCOUNT = 2.2;

export interface Markable {
  /** Decided by analyzer `isContent` / SQL `contentWord`; particles & helpers are never marked. */
  contentWord: boolean;
  /** Surface-orthography blended rank (1 = commonest), or null/undefined when unimported. */
  surfaceRank?: number | null;
  /** True when the book's own `<ruby>` covers this token in the sentence. */
  hasBookRuby?: boolean;
  /** Legacy JMdict frequency band (1..48), used when `surfaceRank` is absent. */
  band: number | null;
  /** Legacy JMdict common flag, used when `surfaceRank` is absent. */
  common: boolean;
}

/**
 * Maps slider `level` (`1..48`, default `20`) onto a surface-frequency rank
 * cutoff:
 * - level 1  -> ~1,800
 * - level 20 -> ~8,500
 * - level 35 -> ~21,500
 * - level 48 -> 48,000
 */
export function surfaceRankCutoff(level: number): number {
  const clamped = Math.min(MAX_BAND, Math.max(1, level));
  const t = (clamped - 1) / (MAX_BAND - 1);
  return Math.round(1800 * Math.pow(48000 / 1800, Math.pow(t, 0.85)));
}

export function isHardWord(word: Markable, level: number): boolean {
  if (!word.contentWord) return false;

  if (word.surfaceRank !== undefined && word.surfaceRank !== null) {
    const baseCutoff = surfaceRankCutoff(level);
    const cutoff = word.hasBookRuby
      ? Math.round(baseCutoff * BOOK_RUBY_DISCOUNT)
      : baseCutoff;
    return word.surfaceRank > cutoff;
  }

  if (word.band !== null) return word.band > level;
  return !word.common;
}
