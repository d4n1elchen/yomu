import { eq, isNull } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { sections } from '../../db/schema.ts';
import { resolveSectionAmbiguity } from '../dict/resolve.ts';
import { translatePending } from '../translate/translate.ts';

/**
 * The background analysis drain.
 *
 * Both model passes live behind one entry point, because both are resumable work
 * against a queue that is derived rather than stored -- resolution's queue is
 * `dictMatch = 'lemma_reading_multi' and dictResolver is null`, translation's is
 * `glossZh is null`. Neither needs a job table; what they needed was a trigger
 * that is not "the request that happened to create the article".
 *
 * Order matters. Resolution runs first and to completion, because it moves
 * `lexeme.dictEntryId` and a section is not readable until it has settled.
 * Translation only fills `glossZh`, so it can run for as long as it likes with
 * nothing waiting on it.
 */

/**
 * One drain at a time. Process-wide on `globalThis` (so Next dev reloads do not
 * spawn a second loop beside one already running) rather than a lock table:
 * better-sqlite3 is one synchronous connection in one process, so there is no
 * second worker to coordinate with. The writes are individually safe anyway --
 * `writeTranslations` fills only rows still null -- so this exists to avoid
 * asking the model the same question twice, not to protect the data.
 */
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

/**
 * Entries translated before looking again for a section needing resolution.
 * Small, because the wait it bounds is a reader staring at a greyed article:
 * five entries is a few seconds, where draining the whole queue first was
 * minutes.
 */
const TRANSLATE_CHUNK = 5;

/** Sections whose resolution has not finished. */
function pendingSections(): string[] {
  return db
    .select({ id: sections.id })
    .from(sections)
    .where(isNull(sections.resolvedAt))
    .orderBy(sections.orderIndex)
    .all()
    .map((row) => row.id);
}

/**
 * Runs both passes over everything outstanding, whatever import left it behind.
 *
 * Whole-database scope on purpose. Scoping to the work being imported was the
 * bug in the first cut: a lexeme left unresolved by one article was never
 * revisited unless a later article happened to contain it too.
 *
 * Returns immediately when a drain is already in flight or the host was just
 * found down, so callers may fire it as often as they like.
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
      // Resolution first, every lap. It gates reading and translation does not,
      // so an article imported while a long translation backlog is draining must
      // not wait behind it -- that inversion left a freshly imported article
      // greyed for as long as the previous article's glosses took, which is
      // minutes, and it is the reason translation is chunked below rather than
      // run to completion in one go.
      for (const sectionId of pendingSections()) {
        const outcome = await resolveSectionAmbiguity(sectionId);
        if (outcome === 'unreachable') {
          drainState.unreachableSince = Date.now();
          return;
        }
        // Stepped aside for a reader. Not a failure and not a reason to back
        // off -- start the loop again, where the yield will hold until the
        // question is answered.
        if (outcome === 'abandoned') break;
      }

      const { reached, exhausted } = await translatePending({
        limit: TRANSLATE_CHUNK,
      });
      if (!reached) {
        drainState.unreachableSince = Date.now();
        return;
      }
      drainState.unreachableSince = 0;

      // Nothing left in either queue. Checked after translating rather than
      // before, so a section that arrived mid-chunk starts the next lap.
      if (exhausted && pendingSections().length === 0) return;
    }
  } finally {
    drainState.running = false;
  }
}

/** Whether a section is readable yet. */
export function isReadable(sectionId: string): boolean {
  const row = db
    .select({ resolvedAt: sections.resolvedAt })
    .from(sections)
    .where(eq(sections.id, sectionId))
    .get();
  return row?.resolvedAt != null;
}
