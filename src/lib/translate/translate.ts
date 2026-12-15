import { and, asc, eq, exists, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { dictEntries, dictSenses, lexemes } from '../../db/schema.ts';
import { runAbortable, yieldToInteractive } from '../analysis/priority.ts';
import { collect, getLlmProvider, type LlmProvider } from '../llm/index.ts';
import { glossProblem, stripAddedLabel } from './check.ts';
import {
  buildTranslationMessages,
  parseTranslation,
  reviewTranslation,
  TRANSLATION_FORMAT,
  type TranslationEntry,
} from './prompt.ts';

/** An entry to translate, carrying the sense ids so the reply can be written
 *  back by position. */
interface PendingEntry extends TranslationEntry {
  entryId: string;
  senseIds: string[];
}

// Page polling starts new drains, and development reloads modules. Keep rejected
// entries for this server's lifetime so neither can restart an endless retry.
// A restart (or a different provider/model) permits another attempt.
const translationState = globalThis as typeof globalThis & {
  yomuRejectedTranslations?: Map<string, Set<string>>;
};
const rejectedByProvider = (translationState.yomuRejectedTranslations ??= new Map());

const rejectionKey = (providerId: string, model: string): string =>
  JSON.stringify([providerId, model]);

function recordRejection(providerId: string, model: string, entryId: string): void {
  const key = rejectionKey(providerId, model);
  let set = rejectedByProvider.get(key);
  if (!set) rejectedByProvider.set(key, (set = new Set()));
  set.add(entryId);
}

function rejectedModelsFor(llm: LlmProvider, entryId: string): Set<string> {
  const candidates = llm.models ?? [llm.model];
  const rejected = new Set<string>();
  for (const model of candidates) {
    if (rejectedByProvider.get(rejectionKey(llm.id, model))?.has(entryId)) {
      rejected.add(model);
    }
  }
  return rejected;
}

function isEntryRejected(llm: LlmProvider, entryId: string): boolean {
  const candidates = llm.models ?? [llm.model];
  return candidates.every(
    (model) => rejectedByProvider.get(rejectionKey(llm.id, model))?.has(entryId) ?? false,
  );
}

/**
 * Driven from `lexeme` via `EXISTS` rather than an `INNER JOIN` to `dict_sense`:
 * ~95% of JMdict's 253,000 senses stay untranslated forever, so a plain join
 * tricks SQLite into walking `dict_sense_untranslated_idx` as the outer loop.
 */
const hasUntranslatedSense = exists(
  db
    .select({ one: sql`1` })
    .from(dictSenses)
    .where(and(eq(dictSenses.entryId, lexemes.dictEntryId), isNull(dictSenses.glossZh))),
);

const hasAnySense = exists(
  db
    .select({ one: sql`1` })
    .from(dictSenses)
    .where(eq(dictSenses.entryId, lexemes.dictEntryId)),
);

/**
 * Every JMdict entry some word is linked to that still has an untranslated
 * sense. The queue is `glossZh is null`; the join to `lexeme` is what keeps it
 * to vocabulary that actually occurs, rather than setting the model at all
 * 253,000 senses in JMdict.
 *
 * Whole-database scope, not per-import. Scoping to the work being imported was
 * the flaw in the first cut: an entry left untranslated by one article was never
 * revisited unless a later article happened to contain it too.
 */
function pendingEntries(
  limit: number,
  isRejected: (entryId: string) => boolean,
): PendingEntry[] {
  const entryIds = db
    .selectDistinct({ entryId: lexemes.dictEntryId })
    .from(lexemes)
    .where(and(isNotNull(lexemes.dictEntryId), hasUntranslatedSense))
    .all()
    .map((row) => row.entryId)
    .filter((id): id is string => id !== null && !isRejected(id))
    .slice(0, limit);

  if (entryIds.length === 0) return [];

  const headsById = new Map<string, { headword: string; reading: string }>();
  const sensesByEntry = new Map<
    string,
    Array<{ id: string; pos: string; glossEn: string }>
  >();

  // Chunked well below SQLite's bind-variable ceiling for unbounded runs.
  for (let offset = 0; offset < entryIds.length; offset += 400) {
    const chunk = entryIds.slice(offset, offset + 400);
    for (const head of db
      .select({
        id: dictEntries.id,
        headword: dictEntries.headword,
        reading: dictEntries.reading,
      })
      .from(dictEntries)
      .where(inArray(dictEntries.id, chunk))
      .all()) {
      headsById.set(head.id, { headword: head.headword, reading: head.reading });
    }

    // Every sense, translated or not: the model needs the whole structure to
    // keep the senses aligned, and only the null ones are written back.
    for (const sense of db
      .select({
        entryId: dictSenses.entryId,
        id: dictSenses.id,
        pos: dictSenses.pos,
        glossEn: dictSenses.glossEn,
      })
      .from(dictSenses)
      .where(inArray(dictSenses.entryId, chunk))
      .orderBy(asc(dictSenses.entryId), asc(dictSenses.orderIndex))
      .all()) {
      let list = sensesByEntry.get(sense.entryId);
      if (!list) sensesByEntry.set(sense.entryId, (list = []));
      list.push({ id: sense.id, pos: sense.pos, glossEn: sense.glossEn });
    }
  }

  const pending: PendingEntry[] = [];
  for (const entryId of entryIds) {
    const head = headsById.get(entryId);
    const senses = sensesByEntry.get(entryId);
    if (!head || !senses || senses.length === 0) continue;

    pending.push({
      entryId,
      headword: head.headword,
      reading: head.reading,
      senseIds: senses.map((sense) => sense.id),
      senses: senses.map((sense) => ({ pos: sense.pos, glossEn: sense.glossEn })),
    });
  }
  return pending;
}

/**
 * Translates one entry's senses, or returns null if the model's reply cannot be
 * trusted. Retries once on a malformed, miscounted or rejected reply --
 * structured output is not a guarantee, and a gloss can be well-formed and still
 * Simplified -- then gives up so the sense stays null until a server restart. A
 * rejection is sent back with the reason, since a model told which character was
 * Simplified fixes it where one simply asked again repeats it. A network failure
 * is not caught here: it propagates so the caller can stop the whole pass rather
 * than hammer an unreachable host once per entry.
 */
async function translateEntry(
  provider: LlmProvider,
  entry: PendingEntry,
  excludeModels?: ReadonlySet<string>,
): Promise<{ zh: string[] | null } | 'abandoned'> {
  const messages = buildTranslationMessages(entry);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const run = await runAbortable((signal) =>
      collect(
        provider.stream({
          messages,
          temperature: 0,
          format: TRANSLATION_FORMAT,
          signal,
          excludeModels,
        }),
      ),
    );
    // A reader asked something: drop this entry and let a later drain redo it.
    if (run === null) return 'abandoned';

    const parsed = parseTranslation(run.value, entry.senses.length);
    if (!parsed) continue;
    const reviewed = reviewTranslation(parsed, entry.senses);
    if (!reviewed.problem) return { zh: reviewed.glosses };
    messages.push(
      { role: 'assistant', content: run.value },
      { role: 'user', content: `${reviewed.problem}請修正後，重新回覆全部 ${entry.senses.length} 條的 JSON。` },
    );
  }
  return { zh: null };
}

/** Writes the Chinese glosses back, filling only the senses still null so a
 *  translation from another model is never clobbered. One transaction, so an
 *  entry is all-or-nothing and never left half-written. */
function writeTranslations(
  senseIds: string[],
  zh: string[],
  model: string,
): void {
  db.transaction((tx) => {
    senseIds.forEach((id, index) => {
      tx.update(dictSenses)
        .set({ glossZh: zh[index]!, glossModel: model })
        .where(and(eq(dictSenses.id, id), isNull(dictSenses.glossZh)))
        .run();
    });
  });
}

/**
 * Translates every untranslated sense of every entry the vocabulary points at.
 *
 * Gates nothing. Unlike resolution this only fills `glossZh`, so a card gains
 * Chinese and no row moves -- an article is perfectly readable while this is
 * still running, showing JMdict's English until the Chinese lands.
 *
 * Returns false when the host could not be reached, leaving the rest null for
 * the next drain. A single entry the model mangles is left null and the pass
 * moves on.
 */
export async function translatePending(
  options: { provider?: LlmProvider; limit?: number } = {},
): Promise<{ reached: boolean; translated: number; exhausted: boolean }> {
  const limit = options.limit ?? Number.MAX_SAFE_INTEGER;
  const llm = options.provider ?? getLlmProvider('translate');
  const pending = pendingEntries(limit, (id) => isEntryRejected(llm, id));
  if (pending.length === 0) {
    return { reached: true, translated: 0, exhausted: true };
  }

  let translated = 0;
  for (const entry of pending) {
    while (!isEntryRejected(llm, entry.entryId)) {
      // Do not open a new entry while a reader is waiting; the one already in
      // flight is abandoned by `runAbortable` rather than waited out.
      await yieldToInteractive();

      const excluded = rejectedModelsFor(llm, entry.entryId);
      let outcome: Awaited<ReturnType<typeof translateEntry>>;
      try {
        outcome = await translateEntry(
          llm,
          entry,
          excluded.size > 0 ? excluded : undefined,
        );
      } catch {
        // Host unreachable: leave the remainder for the next drain.
        return { reached: false, translated, exhausted: false };
      }

      // Abandoned is not failure -- the entry is exactly as it was, and the queue
      // is `glossZh is null`, so it comes back on its own.
      if (outcome === 'abandoned') {
        return { reached: true, translated, exhausted: false };
      }
      if (!outcome.zh) {
        recordRejection(llm.id, llm.model, entry.entryId);
        continue;
      }
      writeTranslations(entry.senseIds, outcome.zh, llm.model);
      translated += 1;
      break;
    }
  }

  // A short batch means the queue ran dry rather than the limit being hit.
  return { reached: true, translated, exhausted: pending.length < limit };
}

/** How many linked entries still have an untranslated sense. */
export function pendingTranslationCount(): number {
  return (
    db
      .select({ n: sql<number>`count(distinct ${lexemes.dictEntryId})` })
      .from(lexemes)
      .where(and(isNotNull(lexemes.dictEntryId), hasUntranslatedSense))
      .get()?.n ?? 0
  );
}

/** How many linked entries still have an untranslated sense and have not been
 *  rejected by every configured model in this process. */
export function activePendingTranslationCount(provider?: LlmProvider): number {
  const llm = provider ?? getLlmProvider('translate');
  return db
    .selectDistinct({ entryId: lexemes.dictEntryId })
    .from(lexemes)
    .where(and(isNotNull(lexemes.dictEntryId), hasUntranslatedSense))
    .all()
    .filter((row): row is { entryId: string } =>
      row.entryId !== null && !isEntryRejected(llm, row.entryId),
    ).length;
}

export interface TranslationProgress {
  /** Entries whose every sense now carries Chinese. */
  done: number;
  /** Entries the vocabulary points at, translated or not. */
  total: number;
  /** Untranslated entries still eligible to run (excludes entries rejected by all models). */
  activePending: number;
}

/**
 * How far the gloss backlog has got, counted over the entries the vocabulary
 * actually points at rather than all of JMdict -- the same population
 * `translatePending` works through, so the number cannot claim progress against
 * senses nothing will ever ask for.
 *
 * An entry counts as done only when none of its senses is still null: a
 * half-translated entry is not finished, and reporting it as such would let the
 * figure sit at 100% while cards still show English.
 */
export function translationProgress(provider?: LlmProvider): TranslationProgress {
  const total =
    db
      .select({ n: sql<number>`count(distinct ${lexemes.dictEntryId})` })
      .from(lexemes)
      .where(and(isNotNull(lexemes.dictEntryId), hasAnySense))
      .get()?.n ?? 0;

  return {
    done: total - pendingTranslationCount(),
    total,
    activePending: activePendingTranslationCount(provider),
  };
}

/**
 * Applies today's checks to glosses written before them. A label the model
 * prefixed is stripped in place; a gloss that still fails -- Simplified,
 * Japanese forms, English left behind -- is set back to null, which puts its
 * entry back in the translation queue. No model call happens here.
 */
export function recheckTranslations(): { stripped: number; cleared: number } {
  const rows = db
    .select({ id: dictSenses.id, en: dictSenses.glossEn, zh: dictSenses.glossZh })
    .from(dictSenses)
    .where(isNotNull(dictSenses.glossZh))
    .all();

  let stripped = 0;
  let cleared = 0;
  db.transaction((tx) => {
    for (const row of rows) {
      const zh = stripAddedLabel(row.zh!, row.en);
      if (glossProblem(zh, row.en)) {
        tx.update(dictSenses)
          .set({ glossZh: null, glossModel: null })
          .where(eq(dictSenses.id, row.id))
          .run();
        cleared += 1;
      } else if (zh !== row.zh) {
        tx.update(dictSenses).set({ glossZh: zh }).where(eq(dictSenses.id, row.id)).run();
        stripped += 1;
      }
    }
  });
  return { stripped, cleared };
}
