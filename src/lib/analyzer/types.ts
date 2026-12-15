export interface TokenFeatures {
  posDetail1: string;
  posDetail2: string;
  posDetail3: string;
  conjugatedType: string;
  conjugatedForm: string;
  wordType: string;
}

export interface AnalyzedToken {
  /** The inflected form exactly as written. */
  surface: string;
  /** Dictionary form. Falls back to the surface when the analyzer has none. */
  lemma: string;
  /** Katakana reading of the LEMMA -- part of the lexeme identity. */
  lemmaReading: string;
  /** Katakana reading of THIS surface. Null when the analyzer has none. */
  reading: string | null;
  /** Coarse part of speech (名詞, 動詞, ...). */
  pos: string;
  features: TokenFeatures;
  /** Offsets into the text passed to `analyze`. */
  charStart: number;
  charEnd: number;
  /**
   * Files this token's lexeme under another namespace than the analyzer's. Set
   * only for a name the reader confirmed (`src/lib/text/names.ts`), which is not
   * the analyzer's word and must not merge with one.
   */
  dictionary?: string;
  /**
   * Sudachi's canonical normalized spelling (`気がつく` -> `付く`, `ホント` ->
   * `本当`, `もの凄い` -> `物凄い`, `クルマ` -> `車`). Used by dictionary linking
   * and surface-aware difficulty grading while keeping `lemma` as the word's own
   * dictionary form.
   */
  normalizedForm?: string;
  /**
   * Context-sensitive content-word judgement from the analyzer stream: false for
   * particles, auxiliaries, affixes, numerals, formal grammatical nouns (`こと`,
   * `もの`, `はず`, `わけ`), compound functional particles (`について`, `による`),
   * and `て`-form helper verbs (`ている`, `てみる`, `ていく`).
   */
  isContent?: boolean;
  /**
   * Optional colloquial contraction grammar tag attached to this token or the
   * auxiliary immediately following it (e.g. `ちゃう`, `てる`, `とく`, `なきゃ`).
   */
  colloquial?: string | null;
}

/**
 * The analyzer owns segmentation, readings, and dictionary forms; the LLM owns
 * grammar and nuance. This interface deliberately mirrors the shape the LLM
 * provider abstraction will take -- swapping IPADIC for UniDic should be a
 * one-file change plus a re-tokenize, not a refactor.
 */
export interface Analyzer {
  /** Stable identifier recorded on every section, e.g. 'kuromoji-ipadic'. */
  readonly id: string;
  readonly version: string;
  /** Namespaces lexeme identity, so two dictionaries never silently merge. */
  readonly dictionary: string;
  analyze(text: string): Promise<AnalyzedToken[]>;
}
