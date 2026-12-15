/**
 * Example-Driven Mechanical Grammar Compiler & Corpus Scanner.
 *
 * Instead of asking an LLM to author brittle UniDic/IPADIC tag sequences, the
 * LLM does only what it excels at: naming the pattern in Traditional Chinese
 * and wrapping the core functional span in `【...】` across the seed sentence
 * and 6 canonical variations (`~1.7 s`).
 *
 * TypeScript then tokenizes each clean sentence with `Sudachi SplitMode.A` and
 * compiles deterministic `(lemma, pos1)` branches, generalizing `て/で` sound
 * changes and stripping trailing pure-tense auxiliaries (`た`/`だ`/`ます`/`です`)
 * so a single synthesized rule matches every conjugation across all books in
 * milliseconds.
 */

import { asc, eq } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  grammarOccurrences,
  grammarPoints,
  sections,
  sentences,
  userGrammarState,
  works,
} from '../../db/schema.ts';
import { beginInteractive } from '../analysis/priority.ts';
import { analyzeModeA, type ModeAToken } from '../analyzer/sudachi.ts';
import { sectionLabel } from '../article.ts';
import { collect, getLlmProvider, type LlmProvider } from '../llm/index.ts';
import { invalidateGrammarCache } from './load.ts';

export interface CompiledPatternSlot {
  /** Sudachi Mode-A dictionary form (`lemma`) or normalized form. */
  lemma: string;
  /** Coarse Mode-A POS (`pos1`), e.g. '助詞', '助動詞', '動詞', '接尾辞', '形状詞', '名詞'. */
  pos1: string;
  /** Optional surface whitelist (e.g. `['て', 'で']` for te-form sound changes). */
  surfaces?: string[];
}

export interface SynthesizedPattern {
  version: 1;
  canonicalForm: string;
  branches: CompiledPatternSlot[][];
}

export interface PatternSpanMatch {
  charStart: number;
  charEnd: number;
  surface: string;
}

export interface CorpusMatchItem {
  sentenceId: string;
  sentenceRevision: number;
  sectionId: string;
  sectionTitle: string | null;
  workTitle: string;
  text: string;
  charStart: number;
  charEnd: number;
  surface: string;
  isSeed: boolean;
}

export interface GrammarSynthesisProposal {
  existingPointId: string | null;
  pointIdSuggestion: string;
  canonicalForm: string;
  difficulty: 'A2' | 'B' | 'C';
  nameZh: string;
  glossZh: string;
  pattern: SynthesizedPattern | null;
  matches: CorpusMatchItem[];
}

const TRAILING_TENSE_LEMMAS = new Set(['た', 'だ', 'ます', 'です']);
const INFLECTABLE_POS1 = new Set(['動詞', '形容詞', '助動詞']);

export function normalizeGrammarBase(raw: string): string {
  return raw
    .trim()
    .replace(/^[～〜~]+/u, '')
    .replace(/[～〜~\s]+$/u, '');
}

/**
 * Extracts `(cleanSentence, spanStart, spanEnd)` from a sentence containing
 * `【...】` around the target functional expression.
 */
export function extractBracketSpan(
  marked: string,
): { clean: string; start: number; end: number } | null {
  const open = marked.indexOf('【');
  const close = marked.indexOf('】', open + 1);
  if (open === -1 || close === -1 || close <= open + 1) return null;
  const before = marked.slice(0, open);
  const inside = marked.slice(open + 1, close);
  const after = marked.slice(close + 1).replaceAll('【', '').replaceAll('】', '');
  return {
    clean: before + inside + after,
    start: before.length,
    end: before.length + inside.length,
  };
}

function generalizeBranch(tokens: ModeAToken[]): CompiledPatternSlot[] | null {
  if (tokens.length === 0) return null;

  // Trim trailing punctuation if any slipped inside brackets.
  let end = tokens.length;
  while (
    end > 1 &&
    (tokens[end - 1]!.pos1 === '補助記号' || tokens[end - 1]!.pos1 === '記号')
  ) {
    end--;
  }
  const slice = tokens.slice(0, end);

  // Strip trailing pure-tense auxiliaries (`た`, `ます`, `です`) when preceded by
  // an inflectable predicate inside the span (`食べて【みた】` -> `て` + `みる`),
  // UNLESS the pattern itself starts with `た` (`【たばかり】`, `【たところ】`).
  while (
    slice.length >= 2 &&
    TRAILING_TENSE_LEMMAS.has(slice[slice.length - 1]!.lemma) &&
    INFLECTABLE_POS1.has(slice[slice.length - 2]!.pos1)
  ) {
    // Keep `だ` when it follows `よう` (`かのように` -> `よう` + `だ` in連用形 `に`)!
    if (
      slice[slice.length - 1]!.lemma === 'だ' &&
      (slice[slice.length - 1]!.surface === 'に' ||
        slice[slice.length - 1]!.surface === 'な')
    ) {
      break;
    }
    slice.pop();
  }

  // Guard against overly broad single-particle capture (`て`, `に`, `を`, `は`).
  if (
    slice.length === 1 &&
    slice[0]!.pos1 === '助詞' &&
    slice[0]!.lemma.length <= 1
  ) {
    return null;
  }

  return slice.map((tok) => {
    // Generalize te-form particle `て` <-> `で` so `食べてみる` also matches `飲んでみる`.
    if (
      tok.pos1 === '助詞' &&
      (tok.surface === 'て' || tok.surface === 'で') &&
      (tok.lemma === 'て' || tok.lemma === 'で')
    ) {
      return { lemma: 'て', pos1: '助詞', surfaces: ['て', 'で'] };
    }
    return {
      lemma: tok.lemma,
      pos1: tok.pos1,
    };
  });
}

/**
 * Mechanically compiles `【...】`-marked example sentences into deduplicated
 * Mode-A `(lemma, pos1)` branches.
 */
export async function compileMarkedExamples(
  canonicalForm: string,
  markedExamples: string[],
): Promise<SynthesizedPattern> {
  const seen = new Set<string>();
  const branches: CompiledPatternSlot[][] = [];

  for (const raw of markedExamples) {
    const parsed = extractBracketSpan(raw);
    if (!parsed) continue;
    const tokens = await analyzeModeA(parsed.clean);
    const overlapping = tokens.filter(
      (t) => t.charEnd > parsed.start && t.charStart < parsed.end,
    );
    const branch = generalizeBranch(overlapping);
    if (!branch) continue;
    const key = JSON.stringify(branch);
    if (seen.has(key)) continue;
    seen.add(key);
    branches.push(branch);
  }

  // Longest branches first so greedy matching prefers complete expressions.
  branches.sort((a, b) => b.length - a.length);

  return {
    version: 1,
    canonicalForm: normalizeGrammarBase(canonicalForm),
    branches,
  };
}

function slotMatches(slot: CompiledPatternSlot, tok: ModeAToken): boolean {
  if (slot.pos1 !== tok.pos1) {
    // Allow 形状詞 <-> 名詞 crossover in UniDic (`よう` / `そう` / `はず`)
    const nominal =
      (slot.pos1 === '形状詞' && tok.pos1 === '名詞') ||
      (slot.pos1 === '名詞' && tok.pos1 === '形状詞');
    if (!nominal) return false;
  }
  if (slot.surfaces && slot.surfaces.includes(tok.surface)) return true;
  return tok.lemma === slot.lemma || tok.norm === slot.lemma;
}

/**
 * Matches a compiled `SynthesizedPattern` against a sentence's Mode-A tokens,
 * returning non-overlapping spans (longest first).
 */
export function matchModeAPattern(
  tokens: ModeAToken[],
  pattern: SynthesizedPattern,
): PatternSpanMatch[] {
  const hits: Array<PatternSpanMatch & { startIdx: number; endIdx: number }> = [];

  for (let i = 0; i < tokens.length; i++) {
    for (const branch of pattern.branches) {
      if (branch.length === 0 || i + branch.length > tokens.length) continue;
      let ok = true;
      for (let k = 0; k < branch.length; k++) {
        if (!slotMatches(branch[k]!, tokens[i + k]!)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      const startTok = tokens[i]!;
      const endTok = tokens[i + branch.length - 1]!;
      hits.push({
        startIdx: i,
        endIdx: i + branch.length,
        charStart: startTok.charStart,
        charEnd: endTok.charEnd,
        surface: tokens
          .slice(i, i + branch.length)
          .map((t) => t.surface)
          .join(''),
      });
      break;
    }
  }

  hits.sort(
    (a, b) => b.endIdx - b.startIdx - (a.endIdx - a.startIdx) || a.startIdx - b.startIdx,
  );

  const kept: typeof hits = [];
  for (const h of hits) {
    if (kept.some((k) => h.startIdx < k.endIdx && k.startIdx < h.endIdx)) continue;
    kept.push(h);
  }
  return kept
    .sort((a, b) => a.charStart - b.charStart)
    .map(({ charStart, charEnd, surface }) => ({ charStart, charEnd, surface }));
}

/**
 * Computes fast invariant character substrings per branch so scanning 50,000+
 * SQLite sentences pre-filters in < 3 ms before invoking `analyzeModeA` on the
 * handful of candidate sentences.
 */
export function branchSubstringAnchors(branch: CompiledPatternSlot[]): string[] {
  for (const slot of branch) {
    if (slot.surfaces && slot.surfaces.length > 0) return slot.surfaces;
    if (!INFLECTABLE_POS1.has(slot.pos1) && slot.lemma.length >= 1) {
      return [slot.lemma];
    }
    if (slot.lemma.length >= 2) {
      return [slot.lemma.slice(0, -1)];
    }
  }
  return [];
}

/**
 * Scans all reviewed sentences in the SQLite library for `pattern`, returning
 * matching sentences in reading order (seed sentence placed first if matched).
 */
export async function scanCorpusForPattern(
  pattern: SynthesizedPattern,
  options: { seedSentenceId?: string; maxMatches?: number } = {},
): Promise<{ matches: CorpusMatchItem[]; tooBroad: boolean }> {
  if (pattern.branches.length === 0) {
    return { matches: [], tooBroad: false };
  }

  const allSentences = db
    .select({
      sentenceId: sentences.id,
      sentenceRevision: sentences.revision,
      text: sentences.text,
      sectionId: sections.id,
      title: sections.title,
      parentId: sections.parentId,
      workTitle: works.title,
    })
    .from(sentences)
    .innerJoin(sections, eq(sections.id, sentences.sectionId))
    .innerJoin(works, eq(works.id, sections.workId))
    .where(eq(sentences.needsReview, false))
    .orderBy(asc(works.createdAt), asc(sections.orderIndex), asc(sentences.orderIndex))
    .all();

  if (allSentences.length === 0) {
    return { matches: [], tooBroad: false };
  }

  const sectionTitles = new Map<string, string | null>(
    db
      .select({ id: sections.id, title: sections.title })
      .from(sections)
      .all()
      .map((s) => [s.id, s.title]),
  );

  const branchAnchors = pattern.branches.map(branchSubstringAnchors);
  const candidates = allSentences.filter((row) =>
    branchAnchors.some(
      (anchors) =>
        anchors.length === 0 || anchors.some((anchor) => row.text.includes(anchor)),
    ),
  );

  const found: CorpusMatchItem[] = [];
  for (const row of candidates) {
    const modeA = await analyzeModeA(row.text);
    const spans = matchModeAPattern(modeA, pattern);
    if (spans.length === 0) continue;
    const first = spans[0]!;
    const chapterTitle = row.parentId ? (sectionTitles.get(row.parentId) ?? null) : null;
    found.push({
      sentenceId: row.sentenceId,
      sentenceRevision: row.sentenceRevision,
      sectionId: row.sectionId,
      sectionTitle: sectionLabel(chapterTitle, row.title),
      workTitle: row.workTitle,
      text: row.text,
      charStart: first.charStart,
      charEnd: first.charEnd,
      surface: first.surface,
      isSeed: row.sentenceId === options.seedSentenceId,
    });
  }

  // Hit-density guard: if > 10% of a multi-chapter library (> 100 sentences)
  // matches, the compiled pattern likely collapsed onto an overly common token.
  const tooBroad =
    allSentences.length >= 100 && found.length / allSentences.length > 0.1;

  found.sort((a, b) => Number(b.isSeed) - Number(a.isSeed));
  const max = options.maxMatches ?? 200;
  return { matches: found.slice(0, max), tooBroad };
}

const SYNTHESIS_SCHEMA = {
  type: 'object',
  properties: {
    canonicalForm: { type: 'string' },
    difficulty: { type: 'string', enum: ['A2', 'B', 'C'] },
    nameZh: { type: 'string' },
    glossZh: { type: 'string' },
    markedSeed: { type: 'string' },
    markedVariations: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: [
    'canonicalForm',
    'difficulty',
    'nameZh',
    'glossZh',
    'markedSeed',
    'markedVariations',
  ],
};

function findExistingGrammarPoint(hint: string): {
  id: string;
  base: string;
  difficulty: string;
  nameZh: string | null;
  glossZh: string | null;
} | null {
  const norm = normalizeGrammarBase(hint);
  if (!norm) return null;
  const rows = db
    .select({
      id: grammarPoints.id,
      base: grammarPoints.base,
      difficulty: grammarPoints.difficulty,
      nameZh: grammarPoints.nameZh,
      glossZh: grammarPoints.glossZh,
    })
    .from(grammarPoints)
    .all();

  return (
    rows.find((r) => normalizeGrammarBase(r.base) === norm) ??
    rows.find((r) => r.nameZh && normalizeGrammarBase(r.nameZh.split('（')[0] ?? '') === norm) ??
    null
  );
}

/**
 * Calls the LLM once (~1.7 s) to synthesize a new grammar point from a seed
 * sentence + pattern hint, mechanically compiles Mode-A branches, and scans the
 * entire SQLite book corpus for retroactive preview.
 */
export async function proposeGrammarSynthesis(options: {
  sentenceId?: string;
  sentenceText: string;
  hintForm: string;
  hintExplanation?: string;
  provider?: LlmProvider;
  signal?: AbortSignal;
}): Promise<GrammarSynthesisProposal> {
  const existing = findExistingGrammarPoint(options.hintForm);
  if (existing) {
    const occs = db
      .select({
        sentenceId: grammarOccurrences.sentenceId,
        sentenceRevision: grammarOccurrences.sentenceRevision,
        sectionId: sections.id,
        title: sections.title,
        workTitle: works.title,
        text: sentences.text,
        charStart: grammarOccurrences.charStart,
        charEnd: grammarOccurrences.charEnd,
        surface: grammarOccurrences.surface,
      })
      .from(grammarOccurrences)
      .innerJoin(sentences, eq(sentences.id, grammarOccurrences.sentenceId))
      .innerJoin(sections, eq(sections.id, sentences.sectionId))
      .innerJoin(works, eq(works.id, sections.workId))
      .where(eq(grammarOccurrences.pointId, existing.id))
      .limit(100)
      .all()
      .map((r) => ({
        sentenceId: r.sentenceId,
        sentenceRevision: r.sentenceRevision,
        sectionId: r.sectionId,
        sectionTitle: r.title,
        workTitle: r.workTitle,
        text: r.text,
        charStart: r.charStart,
        charEnd: r.charEnd,
        surface: r.surface,
        isSeed: r.sentenceId === options.sentenceId,
      }));

    return {
      existingPointId: existing.id,
      pointIdSuggestion: existing.id,
      canonicalForm: existing.base,
      difficulty: (existing.difficulty as 'A2' | 'B' | 'C') || 'B',
      nameZh: existing.nameZh ?? `～${existing.base}`,
      glossZh: existing.glossZh ?? options.hintExplanation ?? '',
      pattern: null,
      matches: occs,
    };
  }

  const provider = options.provider ?? getLlmProvider('qa');
  const done = beginInteractive();
  let rawReply: string;
  try {
    rawReply = await collect(
      provider.stream({
        temperature: 0,
        format: SYNTHESIS_SCHEMA,
        signal: options.signal,
        messages: [
          {
            role: 'system',
            content: [
              '你是日語文法辭典編纂專家。請一律使用台灣正體中文（繁體中文），嚴禁簡體字或中國大陸用語。',
              '請將使用者指定的日語句型整理為標準辭典條目，並在例句中用【...】精準標出「純功能句型本身」（絕對不要把前面的實詞動詞、名詞或形容詞包進【】裡！）。',
              '範例 1：句型「～がち」 → markedSeed: "彼は遅れ【がち】だ。"；markedVariations 包含 "体調を崩し【がち】になる。"、"家にこもり【がち】な人。" 等。',
              '範例 2：句型「～てみる」 → markedVariations 包含 "食べて【みる】。"、"飲んで【みる】つもりだ。"（以基本形為主，不要把過去式た包進核心或同時提供基本形）。',
              '範例 3：句型「～かのように」 → "まるで夢である【かのように】消えた。"、"何もなかった【かのような】顔。"',
              'nameZh 格式範例：「～がち（容易…、動不動就…）」。glossZh 用一到兩句話說明接續方式與語意。',
            ].join('\n'),
          },
          {
            role: 'user',
            content: [
              `原句：${options.sentenceText}`,
              `目標句型：${options.hintForm}`,
              options.hintExplanation ? `參考說明：${options.hintExplanation}` : '',
              '請輸出 JSON（canonicalForm 不加波浪號如 "がち" 或 "かのように"、difficulty 為 A2/B/C、nameZh、glossZh、在原句標上【】的 markedSeed，以及涵蓋常見接續/活用變化的 6 句 markedVariations）。',
            ]
              .filter(Boolean)
              .join('\n'),
          },
        ],
      }),
    );
  } finally {
    done();
  }

  const parsed = JSON.parse(rawReply) as {
    canonicalForm: string;
    difficulty: 'A2' | 'B' | 'C';
    nameZh: string;
    glossZh: string;
    markedSeed: string;
    markedVariations: string[];
  };

  const base = normalizeGrammarBase(parsed.canonicalForm || options.hintForm);
  if (!base) throw new Error('無法解析句型名稱。');

  // Check duplicate again on the LLM's normalized canonical form.
  const dupAfter = findExistingGrammarPoint(base);
  if (dupAfter) {
    return proposeGrammarSynthesis({
      ...options,
      hintForm: dupAfter.base,
    });
  }

  const nameZh = parsed.nameZh.trim() || `～${base}`;
  const glossZh = parsed.glossZh.trim();

  const pattern = await compileMarkedExamples(base, [
    parsed.markedSeed,
    ...(parsed.markedVariations ?? []),
  ]);
  if (pattern.branches.length === 0) {
    throw new Error('無法從例句編譯出穩定的斷詞規則，請調整句型名稱後重試。');
  }

  const { matches, tooBroad } = await scanCorpusForPattern(pattern, {
    seedSentenceId: options.sentenceId,
  });
  if (tooBroad) {
    throw new Error('編譯出的句型規則涵蓋過廣（命中超過全書庫 10% 句子），已攔截以避免誤標。');
  }

  // If the seed sentence wasn't matched automatically (e.g. unusual ellipsis),
  // include the LLM's markedSeed span on the seed sentence if exact substring matches.
  if (
    options.sentenceId &&
    !matches.some((m) => m.sentenceId === options.sentenceId)
  ) {
    const seedSpan = extractBracketSpan(parsed.markedSeed);
    if (seedSpan && seedSpan.clean === options.sentenceText) {
      const seedMeta = db
        .select({
          revision: sentences.revision,
          sectionId: sections.id,
          title: sections.title,
          workTitle: works.title,
        })
        .from(sentences)
        .innerJoin(sections, eq(sections.id, sentences.sectionId))
        .innerJoin(works, eq(works.id, sections.workId))
        .where(eq(sentences.id, options.sentenceId))
        .get();
      if (seedMeta) {
        matches.unshift({
          sentenceId: options.sentenceId,
          sentenceRevision: seedMeta.revision,
          sectionId: seedMeta.sectionId,
          sectionTitle: seedMeta.title,
          workTitle: seedMeta.workTitle,
          text: options.sentenceText,
          charStart: seedSpan.start,
          charEnd: seedSpan.end,
          surface: options.sentenceText.slice(seedSpan.start, seedSpan.end),
          isSeed: true,
        });
      }
    }
  }

  return {
    existingPointId: null,
    pointIdSuggestion: `yomu:${base}`,
    canonicalForm: base,
    difficulty: ['A2', 'B', 'C'].includes(parsed.difficulty) ? parsed.difficulty : 'B',
    nameZh,
    glossZh,
    pattern,
    matches,
  };
}

/**
 * Persists a user-confirmed synthesized grammar point (`yomu:*`), adds it to
 * `user_grammar_state`, and writes all selected corpus occurrences.
 */
export function saveSynthesizedGrammar(input: {
  canonicalForm: string;
  difficulty: 'A2' | 'B' | 'C';
  nameZh: string;
  glossZh: string;
  pattern: SynthesizedPattern;
  seedSentenceId?: string;
  occurrences: Array<{
    sentenceId: string;
    sentenceRevision: number;
    charStart: number;
    charEnd: number;
    surface: string;
  }>;
}): { pointId: string; savedOccurrences: number } {
  const base = normalizeGrammarBase(input.canonicalForm);
  if (!base) throw new Error('句型名稱不可為空。');

  let pointId = `yomu:${base}`;
  let suffix = 2;
  while (
    db
      .select({ id: grammarPoints.id, origin: grammarPoints.origin })
      .from(grammarPoints)
      .where(eq(grammarPoints.id, pointId))
      .get()
  ) {
    pointId = `yomu:${base}-${suffix++}`;
  }

  let savedOccurrences = 0;
  db.transaction((tx) => {
    tx.insert(grammarPoints)
      .values({
        id: pointId,
        base,
        difficulty: input.difficulty,
        meaningClass: `yomu:${base}`,
        meaningName: input.nameZh,
        nameZh: input.nameZh.trim(),
        glossZh: input.glossZh.trim(),
        glossModel: 'user-synthesized',
        origin: 'user',
        patternJson: JSON.stringify(input.pattern),
      })
      .run();

    tx.insert(userGrammarState)
      .values({ pointId })
      .onConflictDoNothing()
      .run();

    for (const occ of input.occurrences) {
      const source = occ.sentenceId === input.seedSentenceId ? 'manual' : 'auto';
      tx.insert(grammarOccurrences)
        .values({
          pointId,
          sentenceId: occ.sentenceId,
          sentenceRevision: occ.sentenceRevision,
          charStart: occ.charStart,
          charEnd: occ.charEnd,
          surface: occ.surface,
          source,
        })
        .onConflictDoNothing()
        .run();
      savedOccurrences++;
    }
  });

  invalidateGrammarCache();
  return { pointId, savedOccurrences };
}
