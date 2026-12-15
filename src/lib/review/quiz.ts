/**
 * Reader-centric 10-question review rounds mixing due 生詞 (`user_lexeme_state`
 * with `status = 'learning'`) and due 文法 (`user_grammar_state`).
 *
 * Key design rules:
 * 1. Lightweight 10-question rounds (`ROUND_LIMIT = 10`) prioritizing works
 *    the reader was most recently reading.
 * 2. Strict anti-spoiler sentence selection: prefers occurrences in sections
 *    already opened (`sections.lastReadAt IS NOT NULL`), falling back to the
 *    earliest occurrence in the book only if no chapter has been opened yet.
 * 3. Vocabulary cards mask furigana on the highlighted target word until
 *    answered, offer 4 `(讀音 + 詞義)` choices plus a non-guessing
 *    `想不起來（直接看答案）` option, and support both manual `✓ 已熟知` and
 *    automatic graduation at `TOP_BOX`.
 */

import { and, asc, eq, exists, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  dictEntries,
  dictSenses,
  grammarOccurrences,
  grammarPoints,
  lexemes,
  sections,
  sentences,
  tokens,
  userGrammarState,
  userLexemeState,
  works,
} from '../../db/schema.ts';
import { lookupFalseFriend } from '../dict/false-friends.ts';
import { posAgrees } from '../dict/pos.ts';
import { sameMeaning } from '../dictionary.ts';
import { answerGrammarQuestion, dueGrammarCount } from '../grammar/quiz.ts';
import { containsKanji, toHiragana } from '../text/kana.ts';
import { posLabel } from '../text/pos.ts';
import { stripAddedLabel } from '../translate/check.ts';
import { groupMembers, setVocabStatus } from '../vocab.ts';
import { grade, isDue, TOP_BOX } from './schedule.ts';

export const ROUND_LIMIT = 10;
const CHOICES = 4;
const DAY = 24 * 60 * 60;
export const SKIP_CHOICE_ID = '__skip__';

export interface VocabChoice {
  id: string;
  reading: string;
  meaning: string;
}

export interface VocabReviewQuestion {
  kind: 'vocab';
  lexemeId: string;
  lemma: string;
  reading: string;
  /** Token-level reading for the inflected surface (e.g. とまどっ for 戸惑っ). */
  surfaceReading: string | null;
  /** True only when the highlighted surface contains kanji; kana-only words test meaning only. */
  askReading: boolean;
  pos: string;
  surface: string;
  sentence: string;
  sentenceId: string;
  sectionId: string;
  workTitle: string;
  charStart: number;
  charEnd: number;
  senses: string[];
  falseFriend: string | null;
  familiarity: number;
  choices: VocabChoice[];
}

export interface GrammarReviewQuestion {
  kind: 'grammar';
  pointId: string;
  base: string;
  nameZh: string;
  glossZh: string;
  sentence: string;
  sentenceId: string;
  sectionId: string;
  workTitle: string;
  charStart: number;
  charEnd: number;
  familiarity: number;
  choices: Array<{ id: string; text: string }>;
}

export type ReviewQuestion = VocabReviewQuestion | GrammarReviewQuestion;

export interface ReviewSummary {
  vocabDue: number;
  grammarDue: number;
  totalDue: number;
  learningVocabTotal: number;
  keptGrammarTotal: number;
}

function seeded(key: string): () => number {
  let h = 2166136261;
  for (const ch of key) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function dueVocabCount(now: number): number {
  return db
    .select({ n: sql<number>`count(*)` })
    .from(userLexemeState)
    .where(
      and(
        eq(userLexemeState.status, 'learning'),
        or(isNull(userLexemeState.srsDue), lte(userLexemeState.srsDue, now)),
      ),
    )
    .get()!.n;
}

export function getReviewSummary(now: number): ReviewSummary {
  const vocabDue = dueVocabCount(now);
  const grammarDue = dueGrammarCount(now);
  const learningVocabTotal = db
    .select({ n: sql<number>`count(*)` })
    .from(userLexemeState)
    .where(eq(userLexemeState.status, 'learning'))
    .get()!.n;
  const keptGrammarTotal = db
    .select({ n: sql<number>`count(*)` })
    .from(userGrammarState)
    .get()!.n;

  return {
    vocabDue,
    grammarDue,
    totalDue: vocabDue + grammarDue,
    learningVocabTotal,
    keptGrammarTotal,
  };
}

function leadMeaningForEntry(entryId: string | null): {
  meaning: string | null;
  allSenses: string[];
  enHead: string;
  posTags: string[];
} {
  if (!entryId) return { meaning: null, allSenses: [], enHead: '', posTags: [] };
  const rows = db
    .select({ zh: dictSenses.glossZh, en: dictSenses.glossEn, pos: dictSenses.pos })
    .from(dictSenses)
    .where(eq(dictSenses.entryId, entryId))
    .orderBy(asc(dictSenses.orderIndex))
    .limit(4)
    .all();
  if (rows.length === 0) {
    return { meaning: null, allSenses: [], enHead: '', posTags: [] };
  }
  const allSenses = rows.map((r) => (r.zh ? stripAddedLabel(r.zh, r.en) : r.en));
  return {
    meaning: allSenses[0]!,
    allSenses,
    enHead: sameMeaning(rows[0]!.en),
    posTags: rows[0]!.pos.split(',').filter(Boolean),
  };
}

/**
 * Selects a non-spoiler occurrence for a vocabulary group:
 * 1. Sentences in already-opened chapters (`sections.lastReadAt IS NOT NULL`)
 *    at or before `progressSentenceId` when present;
 * 2. Fallback to earliest occurrence in reading order only when no chapter has
 *    been opened yet.
 */
function pickVocabOccurrence(
  memberIds: string[],
  daySeed: number,
): {
  surface: string;
  reading: string | null;
  charStart: number;
  charEnd: number;
  sentenceId: string;
  sentenceText: string;
  sectionId: string;
  workTitle: string;
  lastReadAt: number | null;
} | null {
  if (memberIds.length === 0) return null;
  const rows = db
    .select({
      surface: tokens.surface,
      reading: tokens.reading,
      charStart: tokens.charStart,
      charEnd: tokens.charEnd,
      sentenceId: sentences.id,
      sentenceText: sentences.text,
      sentenceOrder: sentences.orderIndex,
      sectionId: sections.id,
      sectionOrder: sections.orderIndex,
      lastReadAt: sections.lastReadAt,
      progressSentenceId: sections.progressSentenceId,
      workTitle: works.title,
    })
    .from(tokens)
    .innerJoin(sentences, eq(sentences.id, tokens.sentenceId))
    .innerJoin(sections, eq(sections.id, sentences.sectionId))
    .innerJoin(works, eq(works.id, sections.workId))
    .where(
      and(
        inArray(tokens.lexemeId, memberIds),
        eq(sentences.needsReview, false),
      ),
    )
    .orderBy(asc(works.createdAt), asc(sections.orderIndex), asc(sentences.orderIndex))
    .limit(60)
    .all();

  if (rows.length === 0) return null;

  const readRows = rows.filter((r) => {
    if (r.lastReadAt === null) return false;
    if (!r.progressSentenceId) return true;
    const saved = db
      .select({ orderIndex: sentences.orderIndex })
      .from(sentences)
      .where(eq(sentences.id, r.progressSentenceId))
      .get();
    return saved ? r.sentenceOrder <= saved.orderIndex : true;
  });

  if (readRows.length > 0) {
    // Rotate across already-read sentences day by day, prioritizing most recently read work.
    readRows.sort((a, b) => (b.lastReadAt ?? 0) - (a.lastReadAt ?? 0));
    return readRows[daySeed % readRows.length]!;
  }

  // Fallback: earliest occurrence in the work to minimize spoilers.
  return rows[0]!;
}

export function buildVocabQuestion(
  lexemeId: string,
  now: number,
): { question: VocabReviewQuestion; recency: number } | null {
  const lex = db
    .select({
      id: lexemes.id,
      lemma: lexemes.lemma,
      reading: lexemes.reading,
      pos: lexemes.pos,
      posDetail: lexemes.posDetail,
      conjugationType: lexemes.conjugationType,
      dictEntryId: lexemes.dictEntryId,
    })
    .from(lexemes)
    .where(eq(lexemes.id, lexemeId))
    .get();
  if (!lex) return null;

  const state = db
    .select({ familiarity: userLexemeState.familiarity })
    .from(userLexemeState)
    .where(eq(userLexemeState.lexemeId, lexemeId))
    .get();

  const entryRow = lex.dictEntryId
    ? db
        .select({
          headword: dictEntries.headword,
          reading: dictEntries.reading,
        })
        .from(dictEntries)
        .where(eq(dictEntries.id, lex.dictEntryId))
        .get()
    : undefined;

  const { meaning, allSenses, enHead } = leadMeaningForEntry(lex.dictEntryId);
  if (!meaning) return null;

  const members = groupMembers(lexemeId);
  const day = Math.floor(now / DAY);
  const occ = pickVocabOccurrence(members, day);
  if (!occ) return null;

  const targetReading = toHiragana(lex.reading || entryRow?.reading || lex.lemma);
  const surfaceReading = occ.reading ? toHiragana(occ.reading) : null;
  const askReading = containsKanji(occ.surface);
  const random = seeded(`vocab:${lexemeId}:${day}`);
  const isAuxiliaryGloss = (gloss: string, tags: string[]) =>
    tags.some((t) => t === 'prt' || t.startsWith('aux')) ||
    /^表示.*(?:語態|句型|尊敬|謙讓)/u.test(gloss);

  // Gather content-word distractor candidates of the same POS from the user's
  // corpus first, excluding non-independent helper verbs/suffixes like られる.
  const corpusDistractors = db
    .select({
      id: lexemes.id,
      reading: lexemes.reading,
      dictEntryId: lexemes.dictEntryId,
    })
    .from(lexemes)
    .where(
      and(
        eq(lexemes.pos, lex.pos),
        sql`${lexemes.dictEntryId} is not null`,
        sql`coalesce(${lexemes.posDetail}, '') not like '%非自立%'`,
        sql`coalesce(${lexemes.posDetail}, '') not like '%接尾%'`,
        exists(
          db
            .select({ one: sql`1` })
            .from(tokens)
            .where(
              and(
                eq(tokens.lexemeId, lexemes.id),
                sql`(${tokens.isContent} is null or ${tokens.isContent} = 1)`,
              ),
            ),
        ),
        lex.dictEntryId ? ne(lexemes.dictEntryId, lex.dictEntryId) : ne(lexemes.id, lex.id),
      ),
    )
    .limit(60)
    .all();

  const usedMeanings = new Set<string>([meaning, enHead]);
  const distractors: VocabChoice[] = [];

  for (const cand of shuffled(corpusDistractors, random)) {
    if (distractors.length >= CHOICES - 1) break;
    const info = leadMeaningForEntry(cand.dictEntryId);
    if (!info.meaning || isAuxiliaryGloss(info.meaning, info.posTags)) continue;
    if (usedMeanings.has(info.meaning) || (info.enHead && usedMeanings.has(info.enHead))) {
      continue;
    }
    usedMeanings.add(info.meaning);
    if (info.enHead) usedMeanings.add(info.enHead);
    const r = toHiragana(cand.reading || '');
    distractors.push({
      id: cand.id,
      reading: r,
      meaning: info.meaning,
    });
  }

  if (distractors.length < CHOICES - 1) {
    const extraEntries = db
      .select({
        id: dictEntries.id,
        reading: dictEntries.reading,
      })
      .from(dictEntries)
      .where(
        and(
          eq(dictEntries.common, true),
          lex.dictEntryId ? ne(dictEntries.id, lex.dictEntryId) : undefined,
        ),
      )
      .limit(160)
      .all();

    const analyzerPos = {
      pos: lex.pos,
      posDetail: lex.posDetail,
      conjugationType: lex.conjugationType,
    };

    for (const requireSamePos of [true, false]) {
      if (distractors.length >= CHOICES - 1) break;
      for (const cand of shuffled(extraEntries, random)) {
        if (distractors.length >= CHOICES - 1) break;
        const info = leadMeaningForEntry(cand.id);
        if (!info.meaning || isAuxiliaryGloss(info.meaning, info.posTags)) continue;
        if (requireSamePos && info.posTags.length > 0 && !posAgrees(analyzerPos, info.posTags)) {
          continue;
        }
        if (usedMeanings.has(info.meaning) || (info.enHead && usedMeanings.has(info.enHead))) {
          continue;
        }
        usedMeanings.add(info.meaning);
        if (info.enHead) usedMeanings.add(info.enHead);
        distractors.push({
          id: `dict:${cand.id}`,
          reading: toHiragana(cand.reading),
          meaning: info.meaning,
        });
      }
    }
  }

  if (distractors.length === 0) return null;

  const choices = shuffled(
    [
      {
        id: lexemeId,
        reading: targetReading,
        meaning,
      },
      ...distractors,
    ],
    random,
  );

  return {
    recency: occ.lastReadAt ?? 0,
    question: {
      kind: 'vocab',
      lexemeId,
      lemma: lex.lemma,
      reading: targetReading,
      surfaceReading,
      askReading,
      pos: posLabel(lex.pos),
      surface: occ.surface,
      sentence: occ.sentenceText,
      sentenceId: occ.sentenceId,
      sectionId: occ.sectionId,
      workTitle: occ.workTitle,
      charStart: occ.charStart,
      charEnd: occ.charEnd,
      senses: allSenses,
      falseFriend: lookupFalseFriend(occ.surface, lex.lemma, entryRow?.headword),
      familiarity: state?.familiarity ?? 0,
      choices,
    },
  };
}

function grammarChoiceText(point: {
  nameZh: string | null;
  glossZh: string | null;
}): string {
  const sense = point.nameZh?.match(/（(.+)）$/u)?.[1];
  if (sense && point.glossZh) return `${sense}：${point.glossZh}`;
  return point.glossZh ?? sense ?? '';
}

export function buildGrammarReviewQuestion(
  pointId: string,
  now: number,
): { question: GrammarReviewQuestion; recency: number } | null {
  const point = db
    .select()
    .from(grammarPoints)
    .where(eq(grammarPoints.id, pointId))
    .get();
  if (!point || (!point.nameZh && !point.glossZh)) return null;

  const state = db
    .select({ familiarity: userGrammarState.familiarity })
    .from(userGrammarState)
    .where(eq(userGrammarState.pointId, pointId))
    .get();

  // Anti-spoiler selection: prefer manual examples and already-read chapters first.
  const occRows = db
    .select({
      sentenceId: grammarOccurrences.sentenceId,
      charStart: grammarOccurrences.charStart,
      charEnd: grammarOccurrences.charEnd,
      source: grammarOccurrences.source,
      text: sentences.text,
      stale: sql<number>`${sentences.revision} != ${grammarOccurrences.sentenceRevision}`,
      sectionId: sections.id,
      lastReadAt: sections.lastReadAt,
      workTitle: works.title,
    })
    .from(grammarOccurrences)
    .innerJoin(sentences, eq(sentences.id, grammarOccurrences.sentenceId))
    .innerJoin(sections, eq(sections.id, sentences.sectionId))
    .innerJoin(works, eq(works.id, sections.workId))
    .where(eq(grammarOccurrences.pointId, pointId))
    .orderBy(
      sql`case when ${grammarOccurrences.source} = 'manual' then 0 else 1 end`,
      sql`${sections.lastReadAt} is null`,
      asc(works.createdAt),
      asc(sections.orderIndex),
      asc(sentences.orderIndex),
    )
    .limit(30)
    .all()
    .filter((r) => !r.stale);

  if (occRows.length === 0) return null;

  const readPool = occRows.filter(
    (r) => r.source === 'manual' || r.lastReadAt !== null,
  );
  const pool = readPool.length > 0 ? readPool : [occRows[0]!];
  const day = Math.floor(now / DAY);
  const example = pool[day % pool.length]!;

  const random = seeded(`grammar:${pointId}:${day}`);
  const sameForm = db
    .select()
    .from(grammarPoints)
    .where(and(eq(grammarPoints.base, point.base), ne(grammarPoints.id, pointId)))
    .all()
    .filter((other) => other.nameZh || other.glossZh);

  const sameLevel = shuffled(
    db
      .select()
      .from(grammarPoints)
      .where(
        and(
          ne(grammarPoints.meaningClass, point.meaningClass),
          ne(grammarPoints.base, point.base),
        ),
      )
      .limit(80)
      .all()
      .filter((other) => other.nameZh || other.glossZh),
    random,
  );

  const wrong = [...shuffled(sameForm, random), ...sameLevel].slice(0, CHOICES - 1);
  if (wrong.length === 0) return null;

  const choices = shuffled(
    [point, ...wrong].map((p) => ({
      id: p.id,
      text: grammarChoiceText(p),
    })),
    random,
  );

  return {
    recency: example.lastReadAt ?? 0,
    question: {
      kind: 'grammar',
      pointId,
      base: point.base,
      nameZh: point.nameZh ?? `～${point.base}`,
      glossZh: point.glossZh ?? '',
      sentence: example.text,
      sentenceId: example.sentenceId,
      sectionId: example.sectionId,
      workTitle: example.workTitle,
      charStart: example.charStart,
      charEnd: example.charEnd,
      familiarity: state?.familiarity ?? 0,
      choices,
    },
  };
}

/**
 * Builds up to `limit` (default 10) due review questions mixing vocabulary and
 * grammar, prioritized by recently read works and overdue urgency.
 */
export function buildReviewRound(
  now: number,
  limit = ROUND_LIMIT,
): ReviewQuestion[] {
  const dueVocabRows = db
    .select({
      lexemeId: userLexemeState.lexemeId,
      srsDue: userLexemeState.srsDue,
      addedAt: userLexemeState.addedAt,
    })
    .from(userLexemeState)
    .where(
      and(
        eq(userLexemeState.status, 'learning'),
        or(isNull(userLexemeState.srsDue), lte(userLexemeState.srsDue, now)),
      ),
    )
    .orderBy(
      sql`${userLexemeState.srsDue} is not null`,
      asc(userLexemeState.srsDue),
      asc(userLexemeState.addedAt),
    )
    .limit(limit * 3)
    .all();

  const dueGrammarRows = db
    .select({
      pointId: userGrammarState.pointId,
      srsDue: userGrammarState.srsDue,
      addedAt: userGrammarState.addedAt,
    })
    .from(userGrammarState)
    .innerJoin(grammarPoints, eq(grammarPoints.id, userGrammarState.pointId))
    .where(or(isNull(userGrammarState.srsDue), lte(userGrammarState.srsDue, now)))
    .orderBy(
      sql`${userGrammarState.srsDue} is not null`,
      asc(userGrammarState.srsDue),
      asc(userGrammarState.addedAt),
    )
    .limit(limit * 3)
    .all();

  const candidates: Array<{
    question: ReviewQuestion;
    recency: number;
    dueSort: number;
  }> = [];

  for (const row of dueVocabRows) {
    const built = buildVocabQuestion(row.lexemeId, now);
    if (!built) continue;
    candidates.push({
      question: built.question,
      recency: built.recency,
      dueSort: row.srsDue ?? row.addedAt,
    });
  }

  for (const row of dueGrammarRows) {
    const built = buildGrammarReviewQuestion(row.pointId, now);
    if (!built) continue;
    candidates.push({
      question: built.question,
      recency: built.recency,
      dueSort: row.srsDue ?? row.addedAt,
    });
  }

  candidates.sort(
    (a, b) => b.recency - a.recency || a.dueSort - b.dueSort,
  );

  return candidates.slice(0, limit).map((c) => c.question);
}

export function answerVocabQuestion(
  lexemeId: string,
  chosenId: string,
  now: number,
): { correct: boolean; graduated: boolean } {
  const state = db
    .select({
      status: userLexemeState.status,
      familiarity: userLexemeState.familiarity,
      lastReviewedAt: userLexemeState.lastReviewedAt,
      srsDue: userLexemeState.srsDue,
    })
    .from(userLexemeState)
    .where(eq(userLexemeState.lexemeId, lexemeId))
    .get();

  const correct = chosenId === lexemeId;
  if (!state || state.status !== 'learning') {
    return { correct, graduated: state?.status === 'known' };
  }
  if (!isDue(state, now)) {
    return { correct, graduated: false };
  }

  const next = grade(state, correct, now);
  if (correct && next.familiarity >= TOP_BOX) {
    // Reached top Leitner box: auto-graduate to 已熟知!
    setVocabStatus(lexemeId, 'known');
    return { correct: true, graduated: true };
  }

  db.update(userLexemeState)
    .set(next)
    .where(eq(userLexemeState.lexemeId, lexemeId))
    .run();
  return { correct, graduated: false };
}

export { answerGrammarQuestion };
