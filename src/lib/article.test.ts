import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const dir = mkdtempSync(path.join(tmpdir(), 'yomu-article-'));
process.env.YOMU_DB_PATH = path.join(dir, 'test.db');

const { db, sqlite } = await import('../db/client.ts');
const { sections } = await import('../db/schema.ts');
const { ingestWork } = await import('./import/ingest.ts');
const { getArticle, listArticles, saveProgress, stampLastRead } = await import(
  './article.ts'
);
const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
const { eq } = await import('drizzle-orm');

let readingId = '';
let bookIds: string[] = [];

before(async () => {
  migrate(db, { migrationsFolder: './drizzle' });

  const reading = await ingestWork({
    title: '読書',
    sourceType: 'paste',
    sections: [{ body: '昨日、図書館で本を三冊借りた。' }],
  });
  readingId = reading.sectionIds[0]!;

  const book = await ingestWork({
    title: '三四郎',
    sourceType: 'paste',
    sections: [
      { title: '第一章', body: 'まだ半分しか読んでいない。' },
      { title: '第二章', body: '来週までには全部読み終わるつもりだ。' },
    ],
  });
  bookIds = book.sectionIds;
});

after(() => {
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

const find = (title: string) => listArticles().find((a) => a.title === title)!;

test('token offsets are relative to the sentence they render in', () => {
  const article = getArticle(readingId)!;
  for (const sentence of article.sentences) {
    for (const token of sentence.tokens) {
      assert.equal(
        sentence.text.slice(token.charStart, token.charEnd),
        token.surface,
      );
      // The reader reads the gaps between tokens back out of the sentence
      // text by these offsets, so they must index into the sentence it renders.
      assert.equal(token.sentenceId, sentence.id);
    }
  }
});

test('lists one row per work, not per section', () => {
  const titles = listArticles().map((a) => a.title);
  assert.deepEqual([...titles].sort(), ['三四郎', '読書']);
});

test('counts vocabulary the way the Dictionary counts it', () => {
  // 昨日 図書館 本 借り -- real content words only (no particles, counters/numerals, or 。)
  assert.equal(find('読書').vocabCount, 4);
});

test('the reader header and the Library row agree on the vocabulary count', () => {
  // They sit under labels a reader reads as the same word. Counting every
  // token in one place and distinct content words in the other put 78 next to
  // 34 for the same article.
  assert.equal(getArticle(readingId)!.vocabCount, find('読書').vocabCount);
});

test('the reader counts its own section, not the whole work', () => {
  const [one, two] = bookIds.map((id) => getArticle(id)!.vocabCount);
  assert.ok(one > 0 && two > 0);
  // A chapter's header speaks for the chapter; the Library row speaks for the
  // book, so the row is the larger number.
  assert.ok(find('三四郎').vocabCount > Math.max(one, two));
});

test('an unread work reports no reading time rather than a fake one', () => {
  assert.equal(find('読書').lastReadAt, null);
});

test('a work reports the most recent read across its sections', () => {
  const now = Math.floor(Date.now() / 1000);
  db.update(sections)
    .set({ lastReadAt: now - 500 })
    .where(eq(sections.id, bookIds[0]!))
    .run();
  db.update(sections)
    .set({ lastReadAt: now - 100 })
    .where(eq(sections.id, bookIds[1]!))
    .run();

  const book = find('三四郎');
  assert.equal(book.lastReadAt, now - 100);
  // And opening it resumes at the chapter you were last in.
  assert.equal(book.sectionId, bookIds[1]);
});

test('a just-imported article outranks one read hours ago', () => {
  // Nothing has opened 読書 yet, so it sorts on its import time. Sorting
  // unread work to the bottom would bury every new import under the backlog.
  assert.equal(listArticles()[0]!.title, '読書');
});

test('stamping records the section and is reported by its work', () => {
  assert.equal(stampLastRead(readingId), true);
  assert.notEqual(find('読書').lastReadAt, null);
});

test('reading a work brings it to the top of the Library', () => {
  assert.equal(stampLastRead(bookIds[0]!), true);
  assert.equal(listArticles()[0]!.title, '三四郎');
  // ...and the row now resumes at the chapter just read, not the later one.
  assert.equal(find('三四郎').sectionId, bookIds[0]);
});

test('stamping a section that does not exist says so instead of inventing one', () => {
  assert.equal(stampLastRead('no-such-section'), false);
});

test('an unread section has no reading position', () => {
  assert.equal(getArticle(bookIds[1]!)!.progressSentenceId, null);
});

test('a saved position comes back with the section', () => {
  const sentenceId = getArticle(readingId)!.sentences[0]!.id;
  assert.equal(saveProgress(readingId, sentenceId), true);
  assert.equal(getArticle(readingId)!.progressSentenceId, sentenceId);
});

test('a position is kept per section, so each chapter resumes on its own', () => {
  const first = getArticle(bookIds[0]!)!.sentences[0]!.id;
  const second = getArticle(bookIds[1]!)!.sentences[0]!.id;
  assert.equal(saveProgress(bookIds[0]!, first), true);
  assert.equal(saveProgress(bookIds[1]!, second), true);
  assert.equal(getArticle(bookIds[0]!)!.progressSentenceId, first);
  assert.equal(getArticle(bookIds[1]!)!.progressSentenceId, second);
});

test('a sentence from another section is refused rather than stored', () => {
  const before = getArticle(bookIds[0]!)!.progressSentenceId;
  const foreign = getArticle(readingId)!.sentences[0]!.id;
  assert.equal(saveProgress(bookIds[0]!, foreign), false);
  assert.equal(saveProgress(bookIds[0]!, 'no-such-sentence'), false);
  assert.equal(getArticle(bookIds[0]!)!.progressSentenceId, before);
});

test('a work with no saved position shows no progress rather than 0%', () => {
  const fresh = getArticle(readingId)!;
  db.update(sections).set({ progressSentenceId: null }).where(eq(sections.id, readingId)).run();
  assert.equal(find('読書').progress, null);
  assert.equal(saveProgress(readingId, fresh.sentences[0]!.id), true);
});

test('an article at its last sentence is 100% read', () => {
  const article = getArticle(readingId)!;
  assert.equal(saveProgress(readingId, article.sentences.at(-1)!.id), true);
  assert.equal(find('読書').progress, 100);
});

test("a book's progress counts the chapters before the one it opens", () => {
  const lengths = bookIds.map((id) => getArticle(id)!.sentences.length);
  const whole = lengths[0]! + lengths[1]!;
  const second = getArticle(bookIds[1]!)!;

  db.update(sections).set({ lastReadAt: 2_000_000_000 }).where(eq(sections.id, bookIds[1]!)).run();
  assert.equal(saveProgress(bookIds[1]!, second.sentences[0]!.id), true);

  const book = find('三四郎');
  assert.equal(book.sectionId, bookIds[1]);
  assert.equal(book.progress, Math.floor(((lengths[0]! + 1) / whole) * 100));
});

test('a chapter split into parts nests them, and only the parts are opened', async () => {
  const { sectionIds } = await ingestWork({
    title: '歌鳥',
    sourceType: 'file',
    sections: [
      {
        title: '１　エコーノイズ',
        body: '一の本文。\n二の本文。',
        parts: [
          { title: '１', body: '一の本文。' },
          { title: '２', body: '二の本文。' },
        ],
      },
      { title: 'エピローグ', body: '終わり。' },
    ],
  });
  // Reading order, heading first: 章, 節, 節, 章.
  const [heading, first, second] = sectionIds as [string, string, string];

  const article = getArticle(second)!;
  assert.deepEqual(
    article.chapters.map((c) => [c.title, c.parentId]),
    [
      ['１　エコーノイズ', null],
      ['１', heading],
      ['２', heading],
      ['エピローグ', null],
    ],
  );
  // Standing alone, a part carries its chapter's name.
  assert.equal(article.sectionTitle, '１　エコーノイズ（２）');
  assert.equal(getArticle(heading)!.sentences.length, 0);

  // The heading is resolved on arrival and has no text, so an unread book must
  // not open on it; and the row counts chapters, not parts.
  const row = find('歌鳥');
  assert.equal(row.sectionId, first);
  assert.equal(row.sectionCount, 2);
});
