import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { sections } from '../../db/schema.ts';
import {
  resolvePendingTokensBatch,
  resolveSectionAmbiguity,
} from '../dict/resolve.ts';
import { indexSectionGrammar } from '../grammar/index-section.ts';
import { translatePending } from '../translate/translate.ts';

const globalForDrain = globalThis as typeof globalThis & {
  yomuDrain?: {
    running: boolean;
    unreachableSince: number;
  };
};

const drainState = (globalForDrain.yomuDrain ??= {
  running: false,
  unreachableSince: 0,
});
const BACKOFF_MS = 2 * 60 * 1000;
const TRANSLATE_CHUNK = 8;

function pendingResolutionSections(): string[] {
  return db
    .select({ id: sections.id })
    .from(sections)
    .where(isNull(sections.resolvedAt))
    .orderBy(sections.orderIndex)
    .all()
    .map((row) => row.id);
}

function pendingGrammarSections(): string[] {
  return db
    .select({ id: sections.id })
    .from(sections)
    .where(
      and(isNull(sections.grammarIndexedAt), isNotNull(sections.sourceText)),
    )
    .orderBy(sections.orderIndex)
    .all()
    .map((row) => row.id);
}

/**
 * Background analysis drain:
 * 1. Settles any legacy `resolvedAt is null` sections.
 * 2. Indexes section grammar occurrences (`文章 <-> 文法辭典`, instant deterministic + batched LLM).
 * 3. Refines ambiguous per-occurrence homograph links in context (12 tokens/call).
 * 4. Translates remaining JMdict senses into Traditional Chinese.
 *
 * Every LLM call yields immediately when an interactive reader request arrives.
 */
export async function ensureDraining(): Promise<void> {
  if (drainState.running) return;
  if (
    drainState.unreachableSince &&
    Date.now() - drainState.unreachableSince < BACKOFF_MS
  ) {
    return;
  }

  drainState.running = true;
  try {
    for (;;) {
      for (const sectionId of pendingResolutionSections()) {
        const outcome = await resolveSectionAmbiguity(sectionId);
        if (outcome === 'unreachable') {
          drainState.unreachableSince = Date.now();
          return;
        }
        if (outcome === 'abandoned') break;
      }

      // Index one section's grammar per lap so translation & token refinement interleave smoothly.
      const grammarQueue = pendingGrammarSections();
      if (grammarQueue.length > 0) {
        const gOutcome = await indexSectionGrammar(grammarQueue[0]!);
        if (gOutcome === 'unreachable') {
          drainState.unreachableSince = Date.now();
          return;
        }
      }

      const tokBatch = await resolvePendingTokensBatch(12);
      if (tokBatch.outcome === 'unreachable') {
        drainState.unreachableSince = Date.now();
        return;
      }

      const { reached, exhausted } = await translatePending({
        limit: TRANSLATE_CHUNK,
      });
      if (!reached) {
        drainState.unreachableSince = Date.now();
        return;
      }
      drainState.unreachableSince = 0;

      if (
        exhausted &&
        tokBatch.exhausted &&
        pendingResolutionSections().length === 0 &&
        pendingGrammarSections().length === 0
      ) {
        return;
      }
    }
  } finally {
    drainState.running = false;
  }
}

export function isReadable(sectionId: string): boolean {
  const row = db
    .select({ resolvedAt: sections.resolvedAt })
    .from(sections)
    .where(eq(sections.id, sectionId))
    .get();
  return row?.resolvedAt != null;
}
