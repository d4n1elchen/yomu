import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

/**
 * Content is hierarchical: a novel is a `work` with many `section`s, an article is
 * a `work` with one. There is no separate "article" concept.
 *
 * Two ideas carry this schema:
 *
 * 1. A vocab occurrence needs no occurrence table -- the `token` row IS the
 *    occurrence. "Every place 食べる appeared" is one indexed query on
 *    token.lexemeId, with inflected forms already collapsed under the lemma.
 *    (Grammar occurrences are different: they are written when you add a card
 *    rather than derived from tokenization, so they get their own table,
 *    `grammar_occurrence`.)
 *
 * 2. The sentence is the unit of text, of edit, and of offset. Transcribed
 *    audio contains errors that get fixed while reading, so `sentence.text` is
 *    the source of truth and token offsets are relative to it. Editing one
 *    sentence re-derives only that sentence's tokens; every other sentence
 *    keeps its id, its tokens, and whatever Q&A is anchored to it.
 */

export const works = sqliteTable('work', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  author: text('author'),
  /** 'paste' | 'file' | 'url' | 'transcript' */
  sourceType: text('source_type').notNull(),
  sourceUrl: text('source_url'),
  language: text('language').notNull().default('ja'),
  createdAt: integer('created_at')
    .notNull()
    .default(sql`(unixepoch())`),
});

export const sections = sqliteTable(
  'section',
  {
    id: text('id').primaryKey(),
    workId: text('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'cascade' }),
    /** Self-reference gives chapter > subsection nesting. */
    parentId: text('parent_id'),
    /** Sparse (steps of 1000) so inserts do not renumber siblings. */
    orderIndex: integer('order_index').notNull(),
    title: text('title'),
    /**
     * The original imported text. Immutable -- provenance, and what a section is
     * rebuilt from; never rendered. Ruby travels inside it as Aozora markup,
     * `｜base《reading》`.
     */
    sourceText: text('source_text'),
    /** 'text' | 'transcript' -- whether this content is inherently suspect. */
    origin: text('origin').notNull().default('text'),
    /** 'locked' | 'editable' | 'needs_review' */
    editState: text('edit_state').notNull().default('editable'),
    analyzerId: text('analyzer_id').notNull(),
    analyzerVersion: text('analyzer_version').notNull(),
    tokenizedAt: integer('tokenized_at'),
    /**
     * When homograph resolution finished. Null means it has not, and the section
     * is NOT readable yet -- the Library greys the row and the reader turns it
     * away.
     *
     * Gated because resolution moves `lexeme.dictEntryId`, and that column is
     * what the Dictionary groups on, what `getDictionaryEntry` collects members
     * by, and what the article's sense map is keyed on. Reading an article whose
     * links are still moving would show a word under one entry and then another.
     * Translation gates nothing by contrast: it only fills `glossZh`, so a card
     * gains Chinese and nothing relocates.
     *
     * Deliberately shaped like `tokenizedAt` -- a nullable stamp for "this stage
     * is finished", not a status string that could disagree with the rows.
     */
    resolvedAt: integer('resolved_at'),
    /**
     * How many ambiguous lexemes this section's import handed the resolver, and
     * how many it has got through. Only for the Library's progress readout.
     *
     * Counters rather than a derived count because "done" is not visible in the
     * lexeme rows: a candidate set whose glosses all agree is skipped without
     * ever being asked, and stays `dictResolver is null` exactly like one that
     * was never reached. Deriving progress would report those as outstanding
     * forever.
     */
    resolveTotal: integer('resolve_total').notNull().default(0),
    resolveDone: integer('resolve_done').notNull().default(0),
    /**
     * Stamped after ten seconds of reading, with the timer paused while the tab
     * is hidden. On `section` rather than `work` because a book needs to know
     * which chapter you were last in; the Library row shows the most recent
     * across a work's sections.
     */
    lastReadAt: integer('last_read_at'),
    /**
     * Where in this section you stopped: the sentence at the top of the screen
     * the last time you scrolled. The reader scrolls back to it on open.
     *
     * A sentence id rather than a scroll offset or a percentage, because the
     * sentence is the unit that survives: an offset moves with the font size,
     * the window width and the furigana toggle, and an index moves when a
     * transcript edit splits the sentence before it. The id only goes stale if
     * that very sentence is merged away, and then the reader simply starts at
     * the top -- so no foreign key, which would only be a second way to say so.
     */
    progressSentenceId: text('progress_sentence_id'),
    /**
     * When background full-section grammar indexing finished. Null means the
     * background drain still needs to scan this section for automatic
     * bidirectional grammar occurrences. Never blocks reading.
     */
    grammarIndexedAt: integer('grammar_indexed_at'),
  },
  (t) => [index('section_work_idx').on(t.workId, t.parentId, t.orderIndex)],
);

export const sentences = sqliteTable(
  'sentence',
  {
    id: text('id').primaryKey(),
    sectionId: text('section_id')
      .notNull()
      .references(() => sections.id, { onDelete: 'cascade' }),
    /**
     * Sparse (steps of 1000): correcting a transcript often splits or merges
     * sentences where the transcriber put the boundary in the wrong place.
     */
    orderIndex: integer('order_index').notNull(),
    /** SOURCE OF TRUTH. Editable. Token offsets are relative to this. */
    text: text('text').notNull(),
    /**
     * Bumped on every edit. Q&A and grammar anchors store the revision they
     * were written against, so a corrected sentence makes them detectably
     * stale instead of silently pointing at the wrong characters.
     */
    revision: integer('revision').notNull().default(0),
    /** Low-confidence transcript segment: not yet trustworthy as vocabulary. */
    needsReview: integer('needs_review', { mode: 'boolean' })
      .notNull()
      .default(false),
    /**
     * Whether this sentence opens a paragraph. Segmentation breaks on both 。 and
     * newlines, but only a newline is a paragraph boundary; without this the
     * reader flows every sentence onto its own line. Defaults true so a sentence
     * from before this column keeps its own line rather than merging into the
     * one before it.
     */
    paragraphStart: integer('paragraph_start', { mode: 'boolean' })
      .notNull()
      .default(true),
    /**
     * The text's own furigana over this sentence, as JSON
     * `[[charStart, charEnd, reading], ...]` relative to `text`. Null when it has
     * none, which is nearly always for pasted text.
     *
     * Derived, like the tokens: `section.sourceText` carries the ruby as Aozora
     * markup and every write of a section's sentences reads it back out (see
     * `src/lib/text/ruby.ts`). A column rather than a table because it is only
     * ever read with its sentence, to draw it.
     */
    ruby: text('ruby'),
    /** Transcriber's per-segment confidence, when the engine reports one. */
    confidence: real('confidence'),
    /** Media timings, for playback sync once audio/video input lands. */
    startMs: integer('start_ms'),
    endMs: integer('end_ms'),
    editedAt: integer('edited_at'),
  },
  (t) => [index('sentence_section_idx').on(t.sectionId, t.orderIndex)],
);

export const lexemes = sqliteTable(
  'lexeme',
  {
    id: text('id').primaryKey(),
    /**
     * Namespaced by dictionary. IPADIC and UniDic disagree about lemmas, so
     * without this a dictionary swap would silently merge incompatible entries
     * with no way to tell which works need re-tokenizing.
     */
    dictionary: text('dictionary').notNull(),
    lemma: text('lemma').notNull(),
    /** Katakana reading of the lemma; empty when the analyzer knows none. */
    reading: text('reading').notNull(),
    pos: text('pos').notNull(),
    /**
     * IPADIC's finer grammar, carried here so that matching can use it.
     *
     * Deliberately NOT part of the identity key above. 勉強 is 名詞-一般 in one
     * sentence and 名詞-サ変接続 in the next, and keying on the detail would
     * file it as two Dictionary entries -- the exact splitting the lemma key
     * exists to prevent. These are hints about a word, not part of what makes
     * it that word, so first writer wins and nothing re-files.
     *
     * `posDetail` is `pos_detail_1`; `conjugationType` is `conjugated_type`.
     * Between them they separate 居る (`v1`) from 入る (`v5r`) and the honorific
     * さん (`suf`) from 三 (`num`) -- homographs sharing a reading, which
     * nothing else in the data can tell apart.
     */
    posDetail: text('pos_detail'),
    conjugationType: text('conjugation_type'),
    /**
     * The JMdict entry this word was matched to, or null when nothing matched.
     * Null is not a failure state to be cleaned up: unmatched words are mostly
     * names and mis-segmentations, and are marked hard precisely because
     * nothing vouches for them.
     */
    dictEntryId: text('dict_entry_id').references(() => dictEntries.id),
    /**
     * How the match was made, because the three are not equally trustworthy:
     *
     * - 'lemma_reading'       one entry matched on both. The clean case.
     * - 'lemma_reading_multi' several survived lemma, reading AND grammar, and
     *                         the commonest was taken. Nothing available tells
     *                         them apart, so the senses shown may be the other
     *                         word's.
     * - 'lemma'               the reading matched nothing, so the lemma went
     *                         alone and may have picked the wrong homograph --
     *                         along with the wrong word's frequency band.
     *
     * Recorded rather than inferred, so a bad band or a wrong sense can be
     * traced instead of guessed at. See `MatchKind` in `src/lib/dict/match.ts`.
     */
    dictMatch: text('dict_match'),
    /**
     * The model that resolved a `lemma_reading_multi` link, when one did. Null
     * means the deterministic pick stands -- the commonest surviving entry.
     *
     * Resolution is the model choosing among entries nothing in the data can
     * separate -- 成る "to become" over 生る "to bear fruit", both `v5r,vi`, both
     * common, frequency pointing the wrong way. It fires only on
     * `lemma_reading_multi`, never on a clean `lemma_reading`, so a trustworthy
     * match is never second-guessed. Recorded like `dictSense.glossModel`: to
     * keep a model-chosen link distinguishable from a computed one, and
     * re-runnable later. A full relink clears it along with the link it
     * annotates, so it never outlives the pick it described.
     */
    dictResolver: text('dict_resolver'),
    createdAt: integer('created_at')
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (t) => [
    uniqueIndex('lexeme_key_idx').on(t.dictionary, t.lemma, t.reading, t.pos),
    index('lexeme_dict_idx').on(t.dictEntryId),
  ],
);

export const tokens = sqliteTable(
  'token',
  {
    id: text('id').primaryKey(),
    sentenceId: text('sentence_id')
      .notNull()
      .references(() => sentences.id, { onDelete: 'cascade' }),
    lexemeId: text('lexeme_id')
      .notNull()
      .references(() => lexemes.id),
    orderIndex: integer('order_index').notNull(),
    /** Offsets RELATIVE TO sentence.text, not to the section. */
    charStart: integer('char_start').notNull(),
    charEnd: integer('char_end').notNull(),
    /** The inflected form as written. */
    surface: text('surface').notNull(),
    /** Reading of THIS surface, not of the lemma. Null for unknown words. */
    reading: text('reading'),
    /** JSON: pos_detail_1..3, conjugated_type, conjugated_form, word_type. */
    features: text('features').notNull(),
    /** Sudachi's contextual canonical form (e.g. `ホント` -> `本当`, `気がつく` -> `付く`). */
    normalizedForm: text('normalized_form'),
    /** Analyzer-computed content-word flag excluding formal nouns and grammatical helpers. */
    isContent: integer('is_content', { mode: 'boolean' }),
    /** Colloquial contraction note attached to the host predicate (`～ちゃう`, `～てる`, etc.). */
    colloquial: text('colloquial'),
    /** Per-occurrence JMdict entry link, preserving sentence-specific homograph resolution. */
    dictEntryId: text('dict_entry_id').references(() => dictEntries.id),
    /** Per-occurrence match provenance ('lemma_reading' | 'lemma_reading_multi' | 'lemma'). */
    dictMatch: text('dict_match'),
    /** Model name when background homograph resolution settled an ambiguous occurrence. */
    dictResolver: text('dict_resolver'),
    /** Surface-orthography frequency rank (Jiten Novel + Global blend). Lower = commoner. */
    surfaceRank: integer('surface_rank'),
  },
  (t) => [
    // The Dictionary's core query: every occurrence of a dictionary form.
    index('token_lexeme_idx').on(t.lexemeId),
    index('token_dict_idx').on(t.dictEntryId),
    index('token_sentence_idx').on(t.sentenceId, t.orderIndex),
  ],
);

/**
 * Surface-orthography frequency ranks from Jiten (CC BY-SA 4.0, Japanese Fiction
 + Global Media). Keyed on `(form, reading)` in hiragana so kana spellings
 * (`どこ` #194, `のむ`) and rare kanji spellings (`何処` #12,025, `呑む` #9,149)
 * receive their actual reading-difficulty rank rather than sharing one entry band.
 */
export const surfaceFreq = sqliteTable(
  'surface_freq',
  {
    form: text('form').notNull(),
    /** Hiragana reading of `form`. */
    reading: text('reading').notNull(),
    novelRank: integer('novel_rank'),
    globalRank: integer('global_rank'),
    /** Precomputed blended rank (1 = commonest). */
    rank: integer('rank').notNull(),
  },
  (t) => [primaryKey({ columns: [t.form, t.reading] })],
);

/**
 * JMdict, imported whole. Entries keep their JMdict id verbatim, which is what
 * lets the simplified JSON (structure, glosses) and the original XML
 * (frequency bands, which the JSON conversion drops) be joined with no
 * matching work at all.
 */
export const dictEntries = sqliteTable(
  'dict_entry',
  {
    /** JMdict's `ent_seq`. Not generated here -- it is the join key. */
    id: text('id').primaryKey(),
    /**
     * nf01-nf48 stored as 1-48: which set of 500 words by corpus frequency the
     * entry falls in, so 1 is the commonest 500. Null means rarer than the top
     * 24,000, which is not missing data -- it is itself the difficulty signal
     * the reader's slider reads.
     */
    freqBand: integer('freq_band'),
    /**
     * jmdict-simplified's `common` flag, which is true when JMdict gave any of
     * the entry's forms a priority tag (ichi1, spec1, gai1, news1...).
     *
     * It cannot drive the slider -- it is one bit, and says yes to most real
     * reading vocabulary. It is here as a *floor* under `freqBand`, which is a
     * different question. `nf` ranks come from a newspaper corpus, and 7,726
     * entries JMdict marks common were never ranked by it: 本 carries `ichi1`
     * and no `nf` at all. Without this, every one of those words would look
     * rarer than the 24,000th and be marked hard.
     */
    common: integer('common', { mode: 'boolean' }).notNull().default(false),
    /** The form to print as the headword. Equals `reading` for kana-only words. */
    headword: text('headword').notNull(),
    /** Hiragana, always -- see `dictForms` for why that conversion is deliberate. */
    reading: text('reading').notNull(),
  },
  (t) => [index('dict_entry_band_idx').on(t.freqBand)],
);

/**
 * Every (written form, reading) pair an entry can be looked up by -- the
 * cross product of its kanji and kana forms, respecting JMdict's
 * `appliesToKanji` so that a reading is never paired with a spelling it does
 * not belong to.
 *
 * This exists so that matching a lexeme is one indexed query against the
 * database rather than a pass over the 118 MB source file. Importing a new
 * article creates new lexemes that need linking, and that must not require the
 * download to still be on disk.
 *
 * `reading` is hiragana on both sides of the join by construction: kuromoji
 * reports katakana, JMdict writes hiragana except for loanwords it lists in
 * katakana, so both are folded to hiragana rather than either being trusted.
 */
export const dictForms = sqliteTable(
  'dict_form',
  {
    entryId: text('entry_id')
      .notNull()
      .references(() => dictEntries.id, { onDelete: 'cascade' }),
    /** The written form: a kanji spelling, or the kana itself for kana words. */
    text: text('text').notNull(),
    reading: text('reading').notNull(),
  },
  (t) => [
    // Also the match index: (text, reading) is its leftmost prefix, and
    // (text) alone serves the reading-less fallback.
    primaryKey({ columns: [t.text, t.reading, t.entryId] }),
  ],
);

/**
 * A JMdict sense, in JMdict's own order -- which is by commonness, so the first
 * sense is the one to lead with and nothing has to pick.
 */
export const dictSenses = sqliteTable(
  'dict_sense',
  {
    id: text('id').primaryKey(),
    entryId: text('entry_id')
      .notNull()
      .references(() => dictEntries.id, { onDelete: 'cascade' }),
    orderIndex: integer('order_index').notNull(),
    /** JMdict's own POS tags (n, v5r, adj-i), not IPADIC's. Comma-joined. */
    pos: text('pos').notNull(),
    /** JMdict's English glosses for this sense, joined with '; '. */
    glossEn: text('gloss_en').notNull(),
    /**
     * Traditional Chinese, translated from `glossEn` rather than defined from
     * scratch: given a real sense to render the model can mistranslate, but it
     * cannot invent a meaning the dictionary never had.
     *
     * Null until translated, and `gloss_zh is null` IS the work queue -- no
     * separate table. An unreachable model leaves nulls that the next import
     * picks up, and reading never blocks on it.
     */
    glossZh: text('gloss_zh'),
    /**
     * The model that wrote `glossZh`. A mistranslation is invisible in a way a
     * wrong reading is not, so provenance is what makes re-translating a subset
     * possible later -- same reason `section.analyzerId` exists.
     */
    glossModel: text('gloss_model'),
  },
  (t) => [
    index('dict_sense_entry_idx').on(t.entryId, t.orderIndex),
    // The Phase C translation queue.
    index('dict_sense_untranslated_idx').on(t.glossZh),
  ],
);


/**
 * A grammar point: one meaning of one expression, and the thing a card is
 * filed under.
 *
 * The id is 「つつじ」's L2 id (`1351` for ～ている) -- the level where meanings
 * separate and below which everything is a way of writing the same point, so
 * ちゃう and てしまう are one row and ながら "while" and ながら "although" are
 * two. Supplements つつじ does not cover carry a `yomu:` id instead. The id is
 * never generated and never invented by a model: that was the earlier design,
 * and it produced near-duplicates.
 *
 * `meaningClass` is つつじ's 意味的等価クラス -- expressions that paraphrase
 * each other (から / ので / ものだから). Related, never merged: it is what a
 * card lists as similar and what a quiz draws wrong answers from.
 */
export const grammarPoints = sqliteTable(
  'grammar_point',
  {
    id: text('id').primaryKey(),
    /** The representative written form, for display: ている, にとって. */
    base: text('base').notNull(),
    /** つつじ's grade: 'A1' | 'A2' | 'B' | 'C' | 'F'. Cards start at A2. */
    difficulty: text('difficulty').notNull(),
    meaningClass: text('meaning_class').notNull(),
    /** つつじ's Japanese name for that class: 進行-継続-テイル類. */
    meaningName: text('meaning_name').notNull(),
    /**
     * Traditional Chinese, for the card: a name like ～ながら（雖然…卻） and a
     * one-line gloss. Written by the model from つつじ's own labels and then
     * reviewed, the same order as `dictSense.glossZh` -- and for the same
     * reason: a model given a real meaning to render can phrase it badly, but
     * it cannot invent a point that the dictionary never had.
     *
     * Null until generated, and `name_zh is null` IS the queue. Display only:
     * a bad gloss costs clarity, never a duplicate, because the key is the id.
     */
    nameZh: text('name_zh'),
    glossZh: text('gloss_zh'),
    glossModel: text('gloss_model'),
    /** 'tsutsuji' | 'user' -- user-synthesized points carry `yomu:*` ids and survive つつじ re-imports. */
    origin: text('origin').notNull().default('tsutsuji'),
    /** Compiled Sudachi Mode-A pattern branches for user-synthesized grammar points. */
    patternJson: text('pattern_json'),
  },
  (t) => [
    index('grammar_point_class_idx').on(t.meaningClass),
    // The gloss queue, and the difficulty floor cards are chosen by.
    index('grammar_point_gloss_idx').on(t.nameZh),
    index('grammar_point_difficulty_idx').on(t.difficulty),
  ],
);

/**
 * One written form of a point, in the units a morphological analyzer produces.
 *
 * つつじ stores `に.とっ.て`, which is why matching runs over tokens rather than
 * over a string: the dots are the analyzer's own boundaries. 16,801 rows, and
 * `firstUnit` is the index matching walks -- one lookup per token rather than a
 * pass over all of them.
 *
 * `left` and `right` are つつじ's connection classes: what may stand before the
 * form, and what the form's own last token must be. They are what keeps ～ては
 * off 嫌な感じ**では**なかった.
 */
export const grammarForms = sqliteTable(
  'grammar_form',
  {
    pointId: text('point_id')
      .notNull()
      .references(() => grammarPoints.id, { onDelete: 'cascade' }),
    /** The units, joined with '.' exactly as つつじ writes them. */
    units: text('units').notNull(),
    /** `units` up to the first dot, denormalized so the index can be used. */
    firstUnit: text('first_unit').notNull(),
    left: text('left'),
    right: text('right'),
  },
  (t) => [
    // Both constraints are in the key. つつじ lists ～と思いきや twice under one
    // point with the same units and two different `left` classes, and keying
    // without it would keep one of them and quietly narrow what the form can
    // follow. 214 rows in the distribution are duplicates in every field, and
    // those do collapse -- that is what this key is for.
    primaryKey({ columns: [t.pointId, t.units, t.left, t.right] }),
    index('grammar_form_first_idx').on(t.firstUnit),
  ],
);

/**
 * つつじ's connection classes, as written: IPADIC feature rows, or the names of
 * other classes to union in. Kept whole rather than flattened at import,
 * because flattening is cheap at load and a flattened table could not be read
 * back against the distribution it came from.
 */
export const grammarConnections = sqliteTable('grammar_connection', {
  code: text('code').primaryKey(),
  /** Semicolon-separated, as in the `connectID` file. */
  rows: text('rows').notNull(),
});

/**
 * The grammar points you have kept -- the grammar half of the 生詞 list.
 *
 * Presence is the state, as for `user_lexeme_state`: a row means the point is
 * in your 文法庫, and removing it deletes the row.
 *
 * **No foreign key to `grammar_point`, on purpose.** Re-importing つつじ
 * rebuilds that table, and a cascade from it would empty your library every
 * time. The id is a natural key -- つつじ's L2 id, stable by construction -- so
 * the row survives a rebuild and rejoins its point afterwards. If a future
 * つつじ ever dropped a point, the row would outlive it, which is the same
 * choice made for orphaned lexemes: something you chose to learn is not
 * silently unlearned by a data change.
 *
 * The SRS columns are null until there is a quiz, and mirror the vocabulary
 * table's so one scheduler can serve both.
 */
export const userGrammarState = sqliteTable('user_grammar_state', {
  pointId: text('point_id').primaryKey(),
  addedAt: integer('added_at')
    .notNull()
    .default(sql`(unixepoch())`),
  /** 0 until a quiz grades it. Reserved for SRS. */
  familiarity: integer('familiarity').notNull().default(0),
  lastReviewedAt: integer('last_reviewed_at'),
  srsDue: integer('srs_due'),
});

/**
 * A sentence you kept as an example of a point -- where you met it.
 *
 * Grammar needs this table where vocabulary does not. A word's occurrences are
 * its `token` rows, derived mechanically at import; a grammar point is only
 * found when you ask about a sentence, and only kept when you say so, so the
 * record of where it was met has to be written down when that happens.
 *
 * Anchored the way every Q&A anchor is: the sentence, the revision it was found
 * against, and character offsets into its text. An edited sentence bumps its
 * revision, which makes this detectably stale rather than silently marking the
 * wrong characters. Deleting the article deletes these with it -- the sentence
 * is gone -- but not the point in `user_grammar_state`, exactly as deleting an
 * article leaves a 生詞 on the list.
 */
export const grammarOccurrences = sqliteTable(
  'grammar_occurrence',
  {
    pointId: text('point_id').notNull(),
    sentenceId: text('sentence_id')
      .notNull()
      .references(() => sentences.id, { onDelete: 'cascade' }),
    sentenceRevision: integer('sentence_revision').notNull(),
    charStart: integer('char_start').notNull(),
    charEnd: integer('char_end').notNull(),
    /** The span as written when it was kept -- てい of ～ていた. */
    surface: text('surface').notNull(),
    /** 'manual' (explicitly saved by reader) | 'auto' (background or synthesized corpus index). */
    source: text('source').notNull().default('manual'),
    addedAt: integer('added_at')
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (t) => [
    // One example per point per sentence: adding the same one twice is not an
    // error, and not a second example.
    primaryKey({ columns: [t.pointId, t.sentenceId] }),
    index('grammar_occurrence_sentence_idx').on(t.sentenceId),
  ],
);

/**
 * What the grammar card last found in a sentence -- a cache, not a record.
 *
 * Identification costs about 8.5 s of the one model, and the card waits for it
 * before taking a question, so reopening a sentence should not pay it again. It
 * also keeps the cards from changing between two opens of the same sentence.
 *
 * Only ids and spans are stored. Names and glosses are joined in when read, so
 * a corrected gloss shows at once; whether a point is kept is read from the
 * library each time; a dismissal is still never remembered. A row is used only
 * while both `sentenceRevision` and `version` still match -- `version`
 * fingerprints the model, the prompt, the matcher and the imported inventory
 * (`src/lib/grammar/cache.ts`), so changing any of them re-analyses on the next
 * open rather than serving an answer to a different question. Nothing here is
 * ever filed: adding a card writes `grammar_occurrence`, as before.
 */
export const grammarAnalyses = sqliteTable('grammar_analysis', {
  sentenceId: text('sentence_id')
    .primaryKey()
    .references(() => sentences.id, { onDelete: 'cascade' }),
  sentenceRevision: integer('sentence_revision').notNull(),
  version: text('version').notNull(),
  /** JSON: `{ pointId, charStart, charEnd, surface }[]`, in sentence order. */
  points: text('points').notNull(),
  /** JSON: `{ form, name }[]` -- the 其他句型 the model named. */
  others: text('others').notNull(),
  analysedAt: integer('analysed_at')
    .notNull()
    .default(sql`(unixepoch())`),
});

/**
 * Names you confirmed while reading a work -- 人名 -- which the analyzer then
 * treats as one word throughout that work.
 *
 * Per work, because a name is a fact about a book: 千遥 is a character in one
 * novel and 千 plus 遥 anywhere else. The tokens are what change -- a section is
 * re-analysed with its work's names applied (`src/lib/text/names.ts`) -- so this
 * row is the whole of the state, and removing it and re-analysing undoes it.
 *
 * `reading` is copied from the book's ruby when the name is confirmed, since
 * the ruby that annotates a name is usually on its first appearance, in a
 * different chapter from the one being re-analysed. Null when the book never
 * gave one. Never from the model, which invents readings.
 */
export const workNames = sqliteTable(
  'work_name',
  {
    workId: text('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'cascade' }),
    surface: text('surface').notNull(),
    reading: text('reading'),
    createdAt: integer('created_at')
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (t) => [primaryKey({ columns: [t.workId, t.surface] })],
);

/**
 * The words you have picked out to learn -- 生詞.
 *
 * Presence is the state: a row means the word is on the list, and removing it
 * deletes the row. There is no flag to keep consistent with the row's existence.
 *
 * **This does not affect what the reader underlines.** Marking is purely
 * statistical -- `isHardWord` asks JMdict whether a word is common and nothing
 * else -- and that separation is deliberate. It keeps the dashed line meaning
 * one thing, and it is what makes this reversible: a word you mark stays
 * underlined, so it stays reachable and you can unmark it where you marked it.
 * An earlier design had "known" suppress the underline, which made a marked word
 * untappable and the action one-way.
 *
 * Keyed on `lexeme` rather than on the matched entry, for the same reason the
 * comment on `lexeme.dictEntryId` gives: the link is the least reliable thing in
 * the chain and must not sit underneath user state. Reading resolves across the
 * Dictionary's group instead, so 見る and 観る are one word here exactly as they
 * are one row there.
 *
 * The SRS columns are null until there is a quiz. A word on this list is
 * precisely a word a schedule would apply to, which is why they share a table
 * rather than waiting for one of their own.
 */
export const userLexemeState = sqliteTable('user_lexeme_state', {
  lexemeId: text('lexeme_id')
    .primaryKey()
    .references(() => lexemes.id, { onDelete: 'cascade' }),
  /** 'learning' (☆ 生詞, solid underline & quizzed) | 'known' (✓ 已熟知, underline hidden & not quizzed). */
  status: text('status').notNull().default('learning'),
  addedAt: integer('added_at')
    .notNull()
    .default(sql`(unixepoch())`),
  /** 0 until a quiz grades it. Leitner box 1..TOP_BOX. */
  familiarity: integer('familiarity').notNull().default(0),
  lastReviewedAt: integer('last_reviewed_at'),
  srsDue: integer('srs_due'),
});

/*
 * ---------------------------------------------------------------------------
 * Designed for, deliberately not created yet.
 * ---------------------------------------------------------------------------
 *
 * Quiz scheduling, on `user_lexeme_state` above. The list of words to learn is
 * built; what to ask and when is not. `familiarity`, `lastReviewedAt` and
 * `srsDue` are there for it.
 *
 * The sketch here used to include `markedHard`, for forcing the underline onto a
 * word JMdict calls common. Dropped: underlining is purely statistical and
 * nothing overrides it, which is what keeps the dashed line meaning one thing.
 *
 * ---------------------------------------------------------------------------
 * Grammar: keyed on つつじ, and never named by the model.
 * ---------------------------------------------------------------------------
 *
 * An earlier sketch here had grammar entries recorded during Q&A, with the
 * agent deciding whether a point was new. That does not work: vocabulary
 * dedups on a natural key the analyzer derives mechanically, while a model
 * inventing names for grammar points produces near-duplicates that only become
 * visible once the collection is large enough to matter.
 *
 * The key is now 「つつじ」's L2 id (`grammar_point`, above). Its forms are
 * matched over a sentence's tokens when you ask about that sentence, the model
 * only chooses among the matches, and nothing is filed until you add a card:
 * `user_grammar_state` is the point you kept, `grammar_occurrence` the
 * sentence you kept it from. `docs/PLAN.md` has the measurements.
 *
 * Q&A itself still keeps nothing. An add is the only write, and it writes a
 * key the inventory already had.
 *
 * Note: orphaned lexemes are never garbage-collected. Editing a sentence drops
 * its tokens, which can take a lexeme's occurrence count to zero, but
 * user_lexeme_state may reference it and you may well have learned that word.
 */
