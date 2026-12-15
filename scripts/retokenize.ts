/**
 * Rebuilds the sentences and tokens of every section whose token offsets no
 * longer select their own surfaces, or that an older analyzer version wrote,
 * from the section's stored source text.
 *
 * Run: npm run db:retokenize          (repairs + deterministic grammar index)
 *      npm run db:retokenize -- --check (lists, changes nothing)
 */

import './env.ts';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { db, sqlite } from '../src/db/client.ts';
import {
  lexemes,
  sections,
  userLexemeState,
  works,
} from '../src/db/schema.ts';
import { getAnalyzer } from '../src/lib/analyzer/index.ts';
import { indexSectionGrammar } from '../src/lib/grammar/index-section.ts';
import {
  misalignedSections,
  retokenizeSection,
  staleSections,
} from '../src/lib/import/retokenize.ts';

const check = process.argv.includes('--check');

const misaligned = misalignedSections();
const stale = staleSections();
const found = [...new Set([...misaligned, ...stale])];
process.stdout.write(
  `${misaligned.length} misaligned, ${stale.length} from an older analyzer\n`,
);

for (const sectionId of found) {
  const row = db
    .select({ work: works.title, section: sections.title })
    .from(sections)
    .innerJoin(works, eq(works.id, sections.workId))
    .where(eq(sections.id, sectionId))
    .get();
  const label = `${row?.work ?? '?'} / ${row?.section ?? '(untitled)'} [${sectionId}]`;
  if (check) {
    process.stdout.write(`  ${label}\n`);
    continue;
  }
  await retokenizeSection(sectionId);
  await indexSectionGrammar(sectionId, { deterministicOnly: true });
  process.stdout.write(`  rebuilt ${label}\n`);
}

if (!check) {
  // Re-home any unlinked user_lexeme_state row from an older analyzer dictionary
  // onto the current analyzer's matching (lemma, reading, pos) lexeme if present.
  const currentDict = getAnalyzer().dictionary;
  const unlinkedSaved = db
    .select({
      lexemeId: userLexemeState.lexemeId,
      status: userLexemeState.status,
      addedAt: userLexemeState.addedAt,
      familiarity: userLexemeState.familiarity,
      lastReviewedAt: userLexemeState.lastReviewedAt,
      srsDue: userLexemeState.srsDue,
      lemma: lexemes.lemma,
      reading: lexemes.reading,
      pos: lexemes.pos,
    })
    .from(userLexemeState)
    .innerJoin(lexemes, eq(lexemes.id, userLexemeState.lexemeId))
    .where(
      and(
        ne(lexemes.dictionary, currentDict),
        isNull(lexemes.dictEntryId),
      ),
    )
    .all();

  for (const saved of unlinkedSaved) {
    const replacement = db
      .select({ id: lexemes.id })
      .from(lexemes)
      .where(
        and(
          eq(lexemes.dictionary, currentDict),
          eq(lexemes.lemma, saved.lemma),
          eq(lexemes.reading, saved.reading),
          eq(lexemes.pos, saved.pos),
        ),
      )
      .get();
    if (replacement) {
      db.transaction((tx) => {
        tx.delete(userLexemeState)
          .where(eq(userLexemeState.lexemeId, saved.lexemeId))
          .run();
        tx.insert(userLexemeState)
          .values({
            lexemeId: replacement.id,
            status: saved.status,
            addedAt: saved.addedAt,
            familiarity: saved.familiarity,
            lastReviewedAt: saved.lastReviewedAt,
            srsDue: saved.srsDue,
          })
          .onConflictDoNothing()
          .run();
      });
    }
  }
}

if (!check && misalignedSections().length + staleSections().length > 0) {
  process.stdout.write('Some sections are still misaligned or stale after rebuilding.\n');
  process.exitCode = 1;
}
sqlite.close();
