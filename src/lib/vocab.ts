import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../db/client.ts';
import { lexemes, userLexemeState } from '../db/schema.ts';

/**
 * Three-state personal vocabulary tracking across Dictionary groups:
 * - `'none'`     : default statistical behavior (dashed underline if `isHardWord`)
 * - `'learning'` : ☆ 生詞 (solid warm underline, included in `/review`)
 * - `'known'`    : ✓ 已熟知 (underline hidden, graduated from `/review`)
 */
export type VocabStatus = 'none' | 'learning' | 'known';

const group = sql`coalesce(${lexemes.dictEntryId}, ${lexemes.id})`;

/** Postpone immediate quiz for 12 hours when the reader looks up a due 生詞 in context. */
const LOOKUP_COOLDOWN_SECONDS = 12 * 3600;

export function groupMembers(lexemeId: string, conn: DbOrTx = db): string[] {
  const row = conn
    .select({ dictEntryId: lexemes.dictEntryId })
    .from(lexemes)
    .where(eq(lexemes.id, lexemeId))
    .get();
  if (!row) return [];
  if (row.dictEntryId === null) return [lexemeId];
  return conn
    .select({ id: lexemes.id })
    .from(lexemes)
    .where(eq(lexemes.dictEntryId, row.dictEntryId))
    .all()
    .map((member) => member.id);
}

export function vocabStatus(lexemeId: string): VocabStatus {
  const members = groupMembers(lexemeId);
  if (members.length === 0) return 'none';
  const rows = db
    .select({ status: userLexemeState.status })
    .from(userLexemeState)
    .where(inArray(userLexemeState.lexemeId, members))
    .all();
  if (rows.length === 0) return 'none';
  if (rows.some((r) => r.status === 'known')) return 'known';
  return 'learning';
}

export function isLearning(lexemeId: string): boolean {
  return vocabStatus(lexemeId) === 'learning';
}

export function isKnown(lexemeId: string): boolean {
  return vocabStatus(lexemeId) === 'known';
}

export function setVocabStatus(lexemeId: string, status: VocabStatus): void {
  db.transaction((tx) => {
    const members = groupMembers(lexemeId, tx);
    if (status === 'none') {
      if (members.length > 0) {
        tx.delete(userLexemeState)
          .where(inArray(userLexemeState.lexemeId, members))
          .run();
      }
      return;
    }

    // Preserve SRS progress if any member in the group was already being learned.
    const existing =
      members.length === 0
        ? undefined
        : tx
            .select()
            .from(userLexemeState)
            .where(inArray(userLexemeState.lexemeId, members))
            .get();

    if (members.length > 0) {
      tx.delete(userLexemeState)
        .where(inArray(userLexemeState.lexemeId, members))
        .run();
    }

    tx.insert(userLexemeState)
      .values({
        lexemeId: existing?.lexemeId ?? lexemeId,
        status,
        addedAt: existing?.addedAt ?? Math.floor(Date.now() / 1000),
        familiarity: existing?.familiarity ?? 0,
        lastReviewedAt: existing?.lastReviewedAt ?? null,
        srsDue: status === 'known' ? null : (existing?.srsDue ?? null),
      })
      .run();
  });
}

export function setLearning(lexemeId: string, learning: boolean): void {
  setVocabStatus(lexemeId, learning ? 'learning' : 'none');
}

/**
 * Credits a passive lookup while reading: if the reader opens `WordCard` for a
 * due `learning` word, postpone its quiz slightly so `/review` does not
 * redundantly test a word just checked minutes ago.
 */
export function creditWordLookup(
  lexemeId: string,
  now = Math.floor(Date.now() / 1000),
): boolean {
  const members = groupMembers(lexemeId);
  if (members.length === 0) return false;
  const row = db
    .select({
      lexemeId: userLexemeState.lexemeId,
      status: userLexemeState.status,
      srsDue: userLexemeState.srsDue,
    })
    .from(userLexemeState)
    .where(
      and(
        inArray(userLexemeState.lexemeId, members),
        eq(userLexemeState.status, 'learning'),
      ),
    )
    .get();
  if (!row) return false;
  if (row.srsDue !== null && row.srsDue > now) return false;

  db.update(userLexemeState)
    .set({
      lastReviewedAt: now,
      srsDue: now + LOOKUP_COOLDOWN_SECONDS,
    })
    .where(eq(userLexemeState.lexemeId, row.lexemeId))
    .run();
  return true;
}

export function learningGroupKeys(): string[] {
  return db
    .select({ key: sql<string>`${group}` })
    .from(userLexemeState)
    .innerJoin(lexemes, eq(lexemes.id, userLexemeState.lexemeId))
    .where(eq(userLexemeState.status, 'learning'))
    .all()
    .map((row) => row.key);
}

export function knownGroupKeys(): string[] {
  return db
    .select({ key: sql<string>`${group}` })
    .from(userLexemeState)
    .innerJoin(lexemes, eq(lexemes.id, userLexemeState.lexemeId))
    .where(eq(userLexemeState.status, 'known'))
    .all()
    .map((row) => row.key);
}

export function learningCount(): number {
  return new Set(learningGroupKeys()).size;
}

export function knownCount(): number {
  return new Set(knownGroupKeys()).size;
}
