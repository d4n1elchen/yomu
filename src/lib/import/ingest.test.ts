import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

// The db client resolves its path at import time, so point it at a scratch
// database before anything pulls it in.
const dir = mkdtempSync(path.join(tmpdir(), 'yomu-test-'));
process.env.YOMU_DB_PATH = path.join(dir, 'test.db');

const { db, sqlite } = await import('../../db/client.ts');
const { lexemes, sections, sentences, tokens, works } = await import(
  '../../db/schema.ts'
);
const { getAnalyzer } = await import('../analyzer/index.ts');
const { isReadable } = await import('../analysis/drain.ts');
const { ingestWork } = await import('./ingest.ts');
const { parseEpub } = await import('../epub/epub.ts');
const { buildEpub } = await import('../epub/fixture.ts');
const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
const { and, eq, sql } = await import('drizzle-orm');

const SAMPLE = [
  '昨日、図書館で本を三冊借りた。',
  '「面白い！」と言ったが、まだ読んでいない。',
  '今日も本を借りる。',
].join('\n');

before(() => {
  migrate(db, { migrationsFolder: './drizzle' });
});

after(() => {
  // Windows will not unlink a database file while the handle is open.
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

test('imports a pasted article as a one-section work', async () => {
  const { workId, sectionIds } = await ingestWork({
    title: '図書館の話',
    sourceType: 'paste',
    sections: [{ body: SAMPLE }],
  });

  assert.equal(sectionIds.length, 1);

  const work = db.select().from(works).where(eq(works.id, workId)).get();
  assert.equal(work?.title, '図書館の話');
  assert.equal(work?.sourceType, 'paste');

  const section = db
    .select()
    .from(sections)
    .where(eq(sections.id, sectionIds[0]!))
    .get();
  // Provenance must be recorded, or a later dictionary swap is unrecoverable.
  assert.equal(section?.analyzerId, getAnalyzer().id);
  assert.equal(section?.editState, 'editable');
  assert.equal(section?.sourceText, SAMPLE);

  const rows = db
    .select()
    .from(sentences)
    .where(eq(sentences.sectionId, sectionIds[0]!))
    .all();
  assert.equal(rows.length, 3);
  assert.equal(rows.every((r) => r.revision === 0), true);
  // Sparse ordering, so a transcript fix can split a sentence in place.
  assert.deepEqual(
    rows.map((r) => r.orderIndex).sort((a, b) => a - b),
    [1000, 2000, 3000],
  );
});

test('every token offset selects its own surface from its sentence', () => {
  const rows = db
    .select({
      text: sentences.text,
      surface: tokens.surface,
      charStart: tokens.charStart,
      charEnd: tokens.charEnd,
    })
    .from(tokens)
    .innerJoin(sentences, eq(sentences.id, tokens.sentenceId))
    .all();

  assert.ok(rows.length > 0, 'no tokens were written');
  for (const row of rows) {
    assert.equal(
      row.text.slice(row.charStart, row.charEnd),
      row.surface,
      `offset mismatch for ${row.surface} in ${row.text}`,
    );
  }
});

test('inflected forms collapse under one dictionary form', () => {
  // 借りた and 借りる are different surfaces of the same lexeme; if the lemma
  // reading were taken from the surface they would split into two entries.
  const borrow = db
    .select({ id: lexemes.id, reading: lexemes.reading })
    .from(lexemes)
    .where(and(eq(lexemes.lemma, '借りる'), eq(lexemes.pos, '動詞')))
    .all();

  assert.equal(borrow.length, 1, 'lemma fragmented into multiple lexemes');
  assert.equal(borrow[0]!.reading, 'カリル');

  const surfaces = db
    .select({ surface: tokens.surface })
    .from(tokens)
    .where(eq(tokens.lexemeId, borrow[0]!.id))
    .all()
    .map((r) => r.surface);

  assert.deepEqual([...new Set(surfaces)].sort(), ['借り', '借りる']);
});

test('the Library occurrence query returns every place a word appeared', () => {
  const occurrences = db
    .select({ lemma: lexemes.lemma, sentence: sentences.text })
    .from(tokens)
    .innerJoin(lexemes, eq(lexemes.id, tokens.lexemeId))
    .innerJoin(sentences, eq(sentences.id, tokens.sentenceId))
    .where(eq(lexemes.lemma, '本'))
    .all();

  assert.equal(occurrences.length, 2);
});

test('re-importing the same text reuses lexemes instead of duplicating them', async () => {
  const countLexemes = () =>
    db.select({ n: sql<number>`count(*)` }).from(lexemes).get()!.n;

  const before = countLexemes();
  await ingestWork({
    title: '図書館の話（再）',
    sourceType: 'paste',
    sections: [{ body: SAMPLE }],
  });

  assert.equal(countLexemes(), before, 'lexeme rows were duplicated');
});

test('a transcript section is marked for review, a pasted one is not', async () => {
  const { sectionIds } = await ingestWork({
    title: '書き起こし',
    sourceType: 'transcript',
    sections: [{ body: '本を読む。', origin: 'transcript' }],
  });

  const section = db
    .select()
    .from(sections)
    .where(eq(sections.id, sectionIds[0]!))
    .get();
  assert.equal(section?.origin, 'transcript');
  assert.equal(section?.editState, 'needs_review');

  const rows = db
    .select()
    .from(sentences)
    .where(eq(sentences.sectionId, sectionIds[0]!))
    .all();
  // Words nobody has read yet must not silently become vocabulary.
  assert.equal(rows.every((r) => r.needsReview), true);
});

test('an import with nothing ambiguous is readable at once, without the model', async () => {
  // No JMdict in the test database, so no lexeme links and nothing for the
  // resolver to settle. A section with an empty resolver queue must be stamped
  // readable inside the transaction rather than waiting for a drain that would
  // have no work to do -- otherwise every article would sit greyed forever on a
  // machine with no dictionary imported.
  const { sectionIds } = await ingestWork({
    title: '解析済み',
    sourceType: 'paste',
    sections: [{ body: '本を読む。' }],
  });

  const section = db
    .select()
    .from(sections)
    .where(eq(sections.id, sectionIds[0]!))
    .get();

  assert.notEqual(section?.resolvedAt, null, 'section was left unreadable');
  assert.equal(section?.resolveTotal, 0);
  assert.equal(isReadable(sectionIds[0]!), true);
});

test('ingest performs no model work of its own', async () => {
  // The passes moved to the background drain. If ingest ever reaches for a
  // provider again this test hangs or throws rather than quietly restoring the
  // blocking import the drain exists to prevent.
  const previous = process.env.YOMU_OLLAMA_URL;
  // A port nothing listens on: any request would fail loudly.
  process.env.YOMU_OLLAMA_URL = 'http://127.0.0.1:9';
  try {
    const { sectionIds } = await ingestWork({
      title: '模型なし',
      sourceType: 'paste',
      sections: [{ body: '図書館へ行く。' }],
    });
    assert.equal(sectionIds.length, 1);
  } finally {
    if (previous === undefined) delete process.env.YOMU_OLLAMA_URL;
    else process.env.YOMU_OLLAMA_URL = previous;
  }
});

test('a grouped 〟。 does not slide the offsets of everything after it', async () => {
  // kuromoji splits its input at 、 and 。 and places each piece after the
  // START of the previous piece's last token -- right only while that token is
  // the lone punctuation mark. 〝…〟 is an unknown symbol that groups with the
  // mark after it, so 〟。 is one two-character token, and every sentence after
  // it came out one character early: its text opened with the previous 。 and
  // lost its own. Both shapes are from a real book.
  const book = parseEpub(
    buildEpub({
      documents: [
        {
          name: 'p-001.xhtml',
          body: [
            '<p>あくまでも〝補佐〟。基本は何も変わらない。</p>',
            '<p>「相談できる〝指導員〟、けっこう良い奴だよ」</p>',
            '<p>「ホント？」</p>',
          ].join(''),
        },
      ],
    }),
  );

  const { sectionIds } = await ingestWork(book);
  const texts = db
    .select({ text: sentences.text })
    .from(sentences)
    .where(eq(sentences.sectionId, sectionIds[0]!))
    .orderBy(sentences.orderIndex)
    .all()
    .map((r) => r.text);

  assert.deepEqual(texts, [
    'あくまでも〝補佐〟。',
    '基本は何も変わらない。',
    '「相談できる〝指導員〟、けっこう良い奴だよ」',
    '「ホント？」',
  ]);

  const rows = db
    .select({ text: sentences.text, surface: tokens.surface, charStart: tokens.charStart, charEnd: tokens.charEnd })
    .from(tokens)
    .innerJoin(sentences, eq(sentences.id, tokens.sentenceId))
    .where(eq(sentences.sectionId, sectionIds[0]!))
    .all();
  for (const row of rows) {
    assert.equal(row.text.slice(row.charStart, row.charEnd), row.surface);
  }
});

test('ruby in the source is kept as the source and recorded on its sentence', async () => {
  const body = '小笛｜千遥《ちはる》が笑った。\n彼は頷《うなず》いた。';
  const { sectionIds } = await ingestWork({
    title: 'ルビ',
    sourceType: 'paste',
    sections: [{ body }],
  });

  const section = db.select().from(sections).where(eq(sections.id, sectionIds[0]!)).get();
  assert.equal(section?.sourceText, body);

  const rows = db
    .select({ text: sentences.text, ruby: sentences.ruby })
    .from(sentences)
    .where(eq(sentences.sectionId, sectionIds[0]!))
    .orderBy(sentences.orderIndex)
    .all();
  assert.deepEqual(rows, [
    { text: '小笛千遥が笑った。', ruby: JSON.stringify([[2, 4, 'ちはる']]) },
    { text: '彼は頷いた。', ruby: JSON.stringify([[2, 3, 'うなず']]) },
  ]);
});
