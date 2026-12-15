/**
 * Background automatic grammar indexer (`文章 <-> 文法辭典`).
 *
 * Runs two complementary passes over a section:
 * 1. **Instant deterministic pass (< 100 ms, zero LLM cost)**:
 *    - Matches every user-synthesized `yomu:*` Mode-A pattern across the section.
 *    - Matches unambiguous multi-morpheme `つつじ` A2–C/F functional expressions
 *      (`entryIds.length === 1` and `surface.length >= 2` and `end - start >= 2`),
 *      recording `grammar_occurrence (source = 'auto')` immediately so full-book
 *      concordance works even while offline or before LLM disambiguation completes.
 * 2. **Batched LLM disambiguation pass (10 spans per request, abortable)**:
 *    - Resolves polysemous `つつじ` A2–C/F spans (`entryIds.length > 1`, e.g.
 *      `～ために`, `～ながら`, `～ように`, `～うちに`), yielding immediately via
 *      `priority.ts` whenever a reader asks an interactive question.
 */

import { asc, eq, isNotNull } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  grammarOccurrences,
  grammarPoints,
  lexemes,
  sections,
  sentences,
  tokens,
} from '../../db/schema.ts';
import { runAbortable, yieldToInteractive } from '../analysis/priority.ts';
import { analyzeModeA, isSudachiAvailable } from '../analyzer/sudachi.ts';
import { collect, getLlmProvider, type LlmProvider } from '../llm/index.ts';
import { loadGrammar, type GrammarPoint } from './load.ts';
import { matchSentence, type GrammarMatch, type MatchToken } from './match.ts';
import {
  branchSubstringAnchors,
  matchModeAPattern,
  type SynthesizedPattern,
} from './synthesize.ts';

export type IndexOutcome = 'done' | 'abandoned' | 'unreachable';

const POLYSEMOUS_BATCH_SIZE = 10;

interface PolysemousItem {
  itemId: number;
  sentenceId: string;
  sentenceRevision: number;
  sentenceText: string;
  charStart: number;
  charEnd: number;
  surface: string;
  candidates: Array<{ pointId: string; nameZh: string; glossZh: string }>;
}

const BATCH_SCHEMA = {
  type: 'object',
  properties: {
    picks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          itemId: { type: 'integer' },
          pointId: { type: ['string', 'null'] },
        },
        required: ['itemId', 'pointId'],
      },
    },
  },
  required: ['picks'],
};

function worthAutoIndex(match: GrammarMatch, point: GrammarPoint): boolean {
  if (point.difficulty === 'A1') return false;
  if (!point.nameZh || !point.glossZh) return false;
  // Require >= 2 morphemes OR >= 3 characters so lone particles never flood concordance.
  return match.end - match.start >= 2 || match.surface.length >= 3;
}

export async function indexSectionGrammar(
  sectionId: string,
  options: { provider?: LlmProvider; deterministicOnly?: boolean } = {},
): Promise<IndexOutcome> {
  const { provider, deterministicOnly = false } = options;
  const grammar = loadGrammar();
  if (grammar.size === 0) {
    db.update(sections)
      .set({ grammarIndexedAt: Math.floor(Date.now() / 1000) })
      .where(eq(sections.id, sectionId))
      .run();
    return 'done';
  }

  const rows = db
    .select({
      sentenceId: sentences.id,
      sentenceRevision: sentences.revision,
      sentenceText: sentences.text,
      needsReview: sentences.needsReview,
      tokenId: tokens.id,
      surface: tokens.surface,
      features: tokens.features,
      charStart: tokens.charStart,
      charEnd: tokens.charEnd,
      lemma: lexemes.lemma,
      pos: lexemes.pos,
    })
    .from(sentences)
    .leftJoin(tokens, eq(tokens.sentenceId, sentences.id))
    .leftJoin(lexemes, eq(lexemes.id, tokens.lexemeId))
    .where(eq(sentences.sectionId, sectionId))
    .orderBy(asc(sentences.orderIndex), asc(tokens.orderIndex))
    .all();

  const bySentence = new Map<
    string,
    { revision: number; text: string; tokens: MatchToken[] }
  >();
  for (const r of rows) {
    if (r.needsReview) continue;
    let entry = bySentence.get(r.sentenceId);
    if (!entry) {
      entry = { revision: r.sentenceRevision, text: r.sentenceText, tokens: [] };
      bySentence.set(r.sentenceId, entry);
    }
    if (r.tokenId === null) continue;
    entry.tokens.push({
      surface: r.surface!,
      lemma: r.lemma!,
      pos: r.pos!,
      charStart: r.charStart!,
      charEnd: r.charEnd!,
      features: JSON.parse(r.features!) as MatchToken['features'],
    });
  }

  const autoInserts: Array<{
    pointId: string;
    sentenceId: string;
    sentenceRevision: number;
    charStart: number;
    charEnd: number;
    surface: string;
  }> = [];
  const polysemous: PolysemousItem[] = [];

  for (const [sentenceId, s] of bySentence) {
    const matches = matchSentence(s.tokens, grammar.inventory);
    const seenPoints = new Set<string>();

    for (const m of matches) {
      const validPoints = m.entryIds
        .map((id) => grammar.point(id))
        .filter((p): p is GrammarPoint => p !== undefined && worthAutoIndex(m, p));
      if (validPoints.length === 0) continue;

      if (validPoints.length === 1 && m.entryIds.length === 1) {
        const p = validPoints[0]!;
        if (seenPoints.has(p.id)) continue;
        seenPoints.add(p.id);
        autoInserts.push({
          pointId: p.id,
          sentenceId,
          sentenceRevision: s.revision,
          charStart: m.charStart,
          charEnd: m.charEnd,
          surface: m.surface,
        });
      } else {
        polysemous.push({
          itemId: polysemous.length + 1,
          sentenceId,
          sentenceRevision: s.revision,
          sentenceText: s.text,
          charStart: m.charStart,
          charEnd: m.charEnd,
          surface: m.surface,
          candidates: validPoints.map((p) => ({
            pointId: p.id,
            nameZh: p.nameZh!,
            glossZh: p.glossZh!,
          })),
        });
      }
    }
  }

  // User-synthesized `yomu:*` Mode-A patterns
  const userPatterns = db
    .select({ id: grammarPoints.id, patternJson: grammarPoints.patternJson })
    .from(grammarPoints)
    .where(isNotNull(grammarPoints.patternJson))
    .all();

  if (userPatterns.length > 0 && isSudachiAvailable()) {
    const parsedPatterns: Array<{
      id: string;
      pattern: SynthesizedPattern;
      anchors: string[][];
    }> = [];
    for (const row of userPatterns) {
      if (!row.patternJson) continue;
      try {
        const pattern = JSON.parse(row.patternJson) as SynthesizedPattern;
        parsedPatterns.push({
          id: row.id,
          pattern,
          anchors: pattern.branches.map(branchSubstringAnchors),
        });
      } catch {
        continue;
      }
    }

    for (const [sentenceId, s] of bySentence) {
      const matchingRules = parsedPatterns.filter((rule) =>
        rule.anchors.some(
          (anc) => anc.length === 0 || anc.some((a) => s.text.includes(a)),
        ),
      );
      if (matchingRules.length === 0) continue;
      const modeA = await analyzeModeA(s.text);
      for (const rule of matchingRules) {
        const spans = matchModeAPattern(modeA, rule.pattern);
        if (spans.length > 0) {
          const first = spans[0]!;
          autoInserts.push({
            pointId: rule.id,
            sentenceId,
            sentenceRevision: s.revision,
            charStart: first.charStart,
            charEnd: first.charEnd,
            surface: first.surface,
          });
        }
      }
    }
  }

  // Write all deterministic occurrences immediately!
  if (autoInserts.length > 0) {
    db.transaction((tx) => {
      for (const row of autoInserts) {
        tx.insert(grammarOccurrences)
          .values({ ...row, source: 'auto' })
          .onConflictDoNothing()
          .run();
      }
    });
  }

  if (deterministicOnly) {
    if (polysemous.length === 0) {
      db.update(sections)
        .set({ grammarIndexedAt: Math.floor(Date.now() / 1000) })
        .where(eq(sections.id, sectionId))
        .run();
    }
    return 'done';
  }

  // Batched LLM disambiguation for polysemous spans (10 spans per LLM request).
  if (polysemous.length > 0) {
    const llm = provider ?? getLlmProvider('resolve');
    for (let i = 0; i < polysemous.length; i += POLYSEMOUS_BATCH_SIZE) {
      await yieldToInteractive();
      const batch = polysemous.slice(i, i + POLYSEMOUS_BATCH_SIZE);
      const promptLines = batch.map((item) => {
        const marked =
          item.sentenceText.slice(0, item.charStart) +
          `【${item.surface}】` +
          item.sentenceText.slice(item.charEnd);
        const opts = item.candidates
          .map((c) => `  - "${c.pointId}": ${c.nameZh} — ${c.glossZh}`)
          .join('\n');
        return `#${item.itemId} 句子：${marked}\n候選句型：\n${opts}`;
      });

      let run: { value: string } | null;
      try {
        run = await runAbortable((signal) =>
          collect(
            llm.stream({
              temperature: 0,
              format: BATCH_SCHEMA,
              signal,
              messages: [
                {
                  role: 'system',
                  content:
                    '判斷每句【...】處實際屬於哪個日語文法句型。若只是普通詞彙而非任何候選句型，pointId 請填 null。',
                },
                {
                  role: 'user',
                  content: promptLines.join('\n\n'),
                },
              ],
            }),
          ),
        );
      } catch {
        return 'unreachable';
      }

      if (run === null) return 'abandoned';

      try {
        const parsed = JSON.parse(run.value) as {
          picks?: Array<{ itemId: number; pointId: string | null }>;
        };
        const byId = new Map(batch.map((b) => [b.itemId, b]));
        db.transaction((tx) => {
          for (const pick of parsed.picks ?? []) {
            if (!pick.pointId) continue;
            const item = byId.get(pick.itemId);
            if (!item) continue;
            if (!item.candidates.some((c) => c.pointId === pick.pointId)) continue;
            tx.insert(grammarOccurrences)
              .values({
                pointId: pick.pointId,
                sentenceId: item.sentenceId,
                sentenceRevision: item.sentenceRevision,
                charStart: item.charStart,
                charEnd: item.charEnd,
                surface: item.surface,
                source: 'auto',
              })
              .onConflictDoNothing()
              .run();
          }
        });
      } catch {
        // Malformed reply on one batch: continue to next batch rather than crashing.
      }
    }
  }

  db.update(sections)
    .set({ grammarIndexedAt: Math.floor(Date.now() / 1000) })
    .where(eq(sections.id, sectionId))
    .run();
  return 'done';
}
