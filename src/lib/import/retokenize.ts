import { and, eq, isNotNull, ne } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  grammarOccurrences,
  sections,
  sentences,
  tokens,
} from '../../db/schema.ts';
import { getAnalyzer } from '../analyzer/index.ts';
import { createSurfaceRankLookup } from '../dict/freq.ts';
import { linkLexemes, linkTokens } from '../dict/match.ts';
import { namesOf } from '../names.ts';
import { applyNames } from '../text/names.ts';
import { extractRuby } from '../text/ruby.ts';
import { segmentSentences } from '../text/sentences.ts';
import { writeSentences } from './ingest.ts';
import { LexemeResolver } from './tokens.ts';

/**
 * Sections whose stored tokens break the one invariant the reader relies on:
 * `sentence.text.slice(charStart, charEnd) === surface`.
 *
 * Checked in JavaScript rather than with SQLite's `substr`, which counts code
 * points where the offsets are UTF-16 units -- every astral kanji would be
 * reported as damage.
 *
 * This is what an import before the analyzer placed tokens by their surfaces
 * left behind: kuromoji's positions slid a character per grouped 〟。, so the
 * sentences after one open with the previous mark and every token is off.
 */
export function misalignedSections(): string[] {
  const rows = db
    .select({
      sectionId: sentences.sectionId,
      text: sentences.text,
      surface: tokens.surface,
      charStart: tokens.charStart,
      charEnd: tokens.charEnd,
    })
    .from(tokens)
    .innerJoin(sentences, eq(sentences.id, tokens.sentenceId))
    .all();

  const found = new Set<string>();
  for (const row of rows) {
    if (row.text.slice(row.charStart, row.charEnd) !== row.surface) {
      found.add(row.sectionId);
    }
  }
  return [...found];
}

/**
 * Sections an older analyzer wrote: a change to segmentation (2004 print forms
 * folded, marks split out of unknown runs) only reaches stored text when the
 * section is analysed again. Headings carry no source text and are skipped.
 */
export function staleSections(): string[] {
  const { version } = getAnalyzer();
  return db
    .select({ id: sections.id })
    .from(sections)
    .where(and(ne(sections.analyzerVersion, version), isNotNull(sections.sourceText)))
    .all()
    .map((row) => row.id);
}

/**
 * Throws a section's sentences and tokens away and derives them again from its
 * `sourceText`, which import stores untouched for exactly this, with the work's
 * confirmed names applied.
 *
 * The section row stays, so its place in the book, its read stamp and its
 * resolution state stay with it. Sentence ids do not survive -- boundaries may
 * move, which is the point -- so the bookmark is carried to whichever new
 * sentence overlaps the old one most.
 *
 * Resolution is reopened only when a lexeme that needs the model is new to the
 * section. Recounting from scratch would grey a settled chapter for candidate
 * sets the resolver already skipped, since skipping leaves no stamp.
 */
export async function retokenizeSection(sectionId: string): Promise<void> {
  const section = db
    .select({
      workId: sections.workId,
      sourceText: sections.sourceText,
      progressSentenceId: sections.progressSentenceId,
      resolveTotal: sections.resolveTotal,
    })
    .from(sections)
    .where(eq(sections.id, sectionId))
    .get();
  if (!section) throw new Error(`No section ${sectionId}.`);
  const body = section.sourceText;
  if (body === null) throw new Error(`Section ${sectionId} has no source text.`);

  const analyzer = getAnalyzer();
  const { text, spans } = extractRuby(body);
  const analyzed = applyNames(text, await analyzer.analyze(text), namesOf(section.workId));
  const segmented = segmentSentences(text, analyzed);

  const old = db
    .select({ id: sentences.id, text: sentences.text, needsReview: sentences.needsReview })
    .from(sentences)
    .where(eq(sentences.sectionId, sectionId))
    .orderBy(sentences.orderIndex)
    .all();
  const bookmark = locate(text, old, section.progressSentenceId);

  // Snapshot manually saved grammar examples in this section before deleting
  // old sentence rows (which cascade-delete grammar_occurrence), so confirming
  // a character name or upgrading analyzers never wipes the reader's examples.
  const savedExamples = db
    .select({
      pointId: grammarOccurrences.pointId,
      sentenceText: sentences.text,
      charStart: grammarOccurrences.charStart,
      charEnd: grammarOccurrences.charEnd,
      surface: grammarOccurrences.surface,
      addedAt: grammarOccurrences.addedAt,
    })
    .from(grammarOccurrences)
    .innerJoin(sentences, eq(sentences.id, grammarOccurrences.sentenceId))
    .where(
      and(
        eq(sentences.sectionId, sectionId),
        eq(grammarOccurrences.source, 'manual'),
      ),
    )
    .all();

  db.transaction((tx) => {
    // Tokens go with their sentences by cascade.
    tx.delete(sentences).where(eq(sentences.sectionId, sectionId)).run();

    const rankLookup = createSurfaceRankLookup();
    const ids = writeSentences(tx, new LexemeResolver(tx), {
      sectionId,
      segmented,
      ruby: spans,
      dictionary: analyzer.dictionary,
      // A transcript's review flag is per sentence and the boundaries moved, so
      // it is kept only as "some of this still needs reading".
      needsReview: old.some((s) => s.needsReview),
      rankLookup,
    });
    linkLexemes(tx);
    linkTokens(tx, { sectionId });

    // Re-attach manually saved grammar examples onto the rebuilt sentences.
    for (const ex of savedExamples) {
      let targetIdx = segmented.findIndex((s) => s.text === ex.sentenceText);
      let charStart = ex.charStart;
      let charEnd = ex.charEnd;
      if (targetIdx === -1 && ex.surface) {
        targetIdx = segmented.findIndex((s) => s.text.includes(ex.surface));
        if (targetIdx !== -1) {
          charStart = segmented[targetIdx]!.text.indexOf(ex.surface);
          charEnd = charStart + ex.surface.length;
        }
      }
      if (targetIdx !== -1) {
        const newSentenceText = segmented[targetIdx]!.text;
        if (newSentenceText.slice(charStart, charEnd) !== ex.surface) {
          const at = newSentenceText.indexOf(ex.surface);
          if (at !== -1) {
            charStart = at;
            charEnd = at + ex.surface.length;
          }
        }
        tx.insert(grammarOccurrences)
          .values({
            pointId: ex.pointId,
            sentenceId: ids[targetIdx]!,
            sentenceRevision: 0,
            charStart,
            charEnd,
            surface: ex.surface,
            source: 'manual',
            addedAt: ex.addedAt,
          })
          .onConflictDoNothing()
          .run();
      }
    }

    let progressSentenceId: string | null = null;
    if (bookmark) {
      let best = 0;
      segmented.forEach((sentence, index) => {
        const overlap =
          Math.min(sentence.charEnd, bookmark.end) -
          Math.max(sentence.charStart, bookmark.start);
        if (overlap > best) {
          best = overlap;
          progressSentenceId = ids[index]!;
        }
      });
    }

    const now = Math.floor(Date.now() / 1000);
    tx.update(sections)
      .set({
        progressSentenceId,
        analyzerId: analyzer.id,
        analyzerVersion: analyzer.version,
        tokenizedAt: now,
        resolvedAt: now,
        grammarIndexedAt: null,
      })
      .where(eq(sections.id, sectionId))
      .run();
  });
}

/**
 * Where the bookmarked sentence's text sits in the source. Old sentences are
 * found in order, each after the last, so a sentence repeated in the chapter
 * resolves to the right occurrence.
 */
function locate(
  body: string,
  old: { id: string; text: string }[],
  sentenceId: string | null,
): { start: number; end: number } | null {
  if (sentenceId === null) return null;
  let cursor = 0;
  for (const sentence of old) {
    const at = body.indexOf(sentence.text, cursor);
    if (at === -1) continue;
    if (sentence.id === sentenceId) return { start: at, end: at + sentence.text.length };
    cursor = at + sentence.text.length;
  }
  return null;
}
