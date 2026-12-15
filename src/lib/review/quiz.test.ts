import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const dir = mkdtempSync(path.join(tmpdir(), 'yomu-review-round-'));
process.env.YOMU_DB_PATH = path.join(dir, 'test.db');

const { db, sqlite } = await import('../../db/client.ts');
const {
  dictEntries,
  dictSenses,
  grammarPoints,
  lexemes,
  sections,
  sentences,
  tokens,
  userLexemeState,
  works,
} = await import('../../db/schema.ts');
const { keepGrammarPoint } = await import('../grammar/library.ts');
const { setVocabStatus, vocabStatus } = await import('../vocab.ts');
const {
  answerVocabQuestion,
  buildReviewRound,
  getReviewSummary,
  SKIP_CHOICE_ID,
} = await import('./quiz.ts');
const { TOP_BOX } = await import('./schedule.ts');
const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
const { eq } = await import('drizzle-orm');

const NOW = 1_800_000_000;

before(() => {
  migrate(db, { migrationsFolder: './drizzle' });

  db.insert(works).values({ id: 'w1', title: '歌鳥', sourceType: 'file' }).run();
  // Chapter 1: already read (`lastReadAt` set). Chapter 2: unread (`lastReadAt` null).
  db.insert(sections)
    .values([
      {
        id: 'sec-read',
        workId: 'w1',
        orderIndex: 1000,
        title: '第一章',
        analyzerId: 'sudachi-core',
        analyzerVersion: '1',
        resolvedAt: NOW - 1000,
        lastReadAt: NOW - 200,
      },
      {
        id: 'sec-spoiler',
        workId: 'w1',
        orderIndex: 2000,
        title: '最終章',
        analyzerId: 'sudachi-core',
        analyzerVersion: '1',
        resolvedAt: NOW - 1000,
        lastReadAt: null,
      },
    ])
    .run();

  db.insert(sentences)
    .values([
      { id: 's-read', sectionId: 'sec-read', orderIndex: 1000, text: '彼女は一瞬戸惑った表情を見せた。' },
      { id: 's-spoiler', sectionId: 'sec-spoiler', orderIndex: 1000, text: '真相を知って戸惑った犯人は逃げた。' },
    ])
    .run();

  db.insert(dictEntries)
    .values([
      { id: 'e1', common: true, headword: '戸惑う', reading: 'とまどう' },
      { id: 'e2', common: true, headword: '頷く', reading: 'うなずく' },
      { id: 'e3', common: true, headword: '呟く', reading: 'つぶやく' },
      { id: 'e4', common: true, headword: '佇む', reading: 'たたずむ' },
    ])
    .run();
  db.insert(dictSenses)
    .values([
      { id: 'e1:0', entryId: 'e1', orderIndex: 0, pos: 'v5u', glossEn: 'to be bewildered', glossZh: '困惑、不知所措' },
      { id: 'e2:0', entryId: 'e2', orderIndex: 0, pos: 'v5k', glossEn: 'to nod', glossZh: '點頭' },
      { id: 'e3:0', entryId: 'e3', orderIndex: 0, pos: 'v5k', glossEn: 'to mutter', glossZh: '喃喃自語' },
      { id: 'e4:0', entryId: 'e4', orderIndex: 0, pos: 'v5m', glossEn: 'to stand still', glossZh: '佇立' },
    ])
    .run();

  db.insert(lexemes)
    .values([
      { id: 'l1', dictionary: 'sudachi', lemma: '戸惑う', reading: 'トマドウ', pos: '動詞', dictEntryId: 'e1' },
      { id: 'l2', dictionary: 'sudachi', lemma: '頷く', reading: 'ウナズク', pos: '動詞', dictEntryId: 'e2' },
      { id: 'l3', dictionary: 'sudachi', lemma: '呟く', reading: 'ツブヤク', pos: '動詞', dictEntryId: 'e3' },
      { id: 'l4', dictionary: 'sudachi', lemma: '佇む', reading: 'タタズム', pos: '動詞', dictEntryId: 'e4' },
    ])
    .run();

  db.insert(tokens)
    .values([
      {
        id: 't-read',
        sentenceId: 's-read',
        lexemeId: 'l1',
        orderIndex: 0,
        charStart: 5,
        charEnd: 8,
        surface: '戸惑っ',
        reading: 'トマドッ',
        features: '{}',
        dictEntryId: 'e1',
      },
      {
        id: 't-spoiler',
        sentenceId: 's-spoiler',
        lexemeId: 'l1',
        orderIndex: 0,
        charStart: 5,
        charEnd: 8,
        surface: '戸惑っ',
        reading: 'トマドッ',
        features: '{}',
        dictEntryId: 'e1',
      },
    ])
    .run();

  db.insert(grammarPoints)
    .values([
      { id: 'g1', base: 'がち', difficulty: 'B', meaningClass: 'c1', meaningName: '傾向', nameZh: '～がち（容易…）', glossZh: '容易發生負面傾向' },
      { id: 'g2', base: 'っぽい', difficulty: 'B', meaningClass: 'c2', meaningName: '性質', nameZh: '～っぽい（帶有…氣息）', glossZh: '帶有某種特質' },
    ])
    .run();

  setVocabStatus('l1', 'learning');
  keepGrammarPoint({
    pointId: 'g1',
    sentenceId: 's-read',
    sentenceRevision: 0,
    charStart: 3,
    charEnd: 5,
    surface: '一瞬',
  });
});

after(() => {
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

test('builds mixed vocab + grammar review round and avoids unread spoiler chapters', () => {
  const summary = getReviewSummary(NOW);
  assert.equal(summary.vocabDue, 1);
  assert.equal(summary.grammarDue, 1);
  assert.equal(summary.totalDue, 2);

  const round = buildReviewRound(NOW, 10);
  assert.equal(round.length, 2);
  const vocabQ = round.find((q) => q.kind === 'vocab')!;
  assert.equal(vocabQ.sentenceId, 's-read', 'selected spoiler chapter instead of read chapter');
  assert.equal(vocabQ.askReading, true);
  assert.equal(vocabQ.surfaceReading, 'とまどっ');
  assert.equal(vocabQ.choices.length, 4);
});

test('kana-only words test meaning only, strip leading POS labels, and exclude auxiliary distractors', () => {
  db.insert(sentences)
    .values({
      id: 's-kana',
      sectionId: 'sec-read',
      orderIndex: 2000,
      text: '耳に届く音も、水の中に居るようにくぐもっている。',
    })
    .run();
  db.insert(dictEntries)
    .values([
      { id: 'e-kana', common: true, headword: 'くぐもる', reading: 'くぐもる' },
      { id: 'e-aux', common: true, headword: 'られる', reading: 'られる' },
    ])
    .run();
  db.insert(dictSenses)
    .values([
      {
        id: 'e-kana:0',
        entryId: 'e-kana',
        orderIndex: 0,
        pos: 'v5r,vi',
        glossEn: 'to become muffled',
        glossZh: '（五段自動詞）聲音模糊不清；含糊不清',
      },
      {
        id: 'e-aux:0',
        entryId: 'e-aux',
        orderIndex: 0,
        pos: 'aux-v',
        glossEn: 'indicates passive voice',
        glossZh: '表示被動語態（含「受害被動」）',
      },
    ])
    .run();
  db.insert(lexemes)
    .values([
      { id: 'l-kana', dictionary: 'sudachi', lemma: 'くぐもる', reading: 'クグモル', pos: '動詞', dictEntryId: 'e-kana' },
      { id: 'l-aux', dictionary: 'sudachi', lemma: 'られる', reading: 'ラレル', pos: '動詞', posDetail: '非自立可能', dictEntryId: 'e-aux' },
    ])
    .run();
  db.insert(tokens)
    .values({
      id: 't-kana',
      sentenceId: 's-kana',
      lexemeId: 'l-kana',
      orderIndex: 0,
      charStart: 16,
      charEnd: 20,
      surface: 'くぐもっ',
      reading: 'クグモッ',
      features: '{}',
      dictEntryId: 'e-kana',
    })
    .run();

  setVocabStatus('l-kana', 'learning');
  const round = buildReviewRound(NOW, 10);
  const kanaQ = round.find((q) => q.kind === 'vocab' && q.lexemeId === 'l-kana');
  assert.ok(kanaQ && kanaQ.kind === 'vocab');
  assert.equal(kanaQ.askReading, false);
  const rightChoice = kanaQ.choices.find((c) => c.id === 'l-kana')!;
  assert.equal(rightChoice.meaning, '聲音模糊不清；含糊不清');
  assert.equal(
    kanaQ.choices.some((c) => c.reading === 'られる' || c.meaning.includes('被動語態')),
    false,
    'auxiliary verb られる leaked into content verb distractors',
  );
});

test('skipping schedules retry in 10m and reaching TOP_BOX auto-graduates word to known', () => {
  const skipped = answerVocabQuestion('l1', SKIP_CHOICE_ID, NOW);
  assert.equal(skipped.correct, false);
  assert.equal(skipped.graduated, false);

  // Set familiarity to TOP_BOX - 1 and make it due again
  db.update(userLexemeState)
    .set({ familiarity: TOP_BOX - 1, srsDue: NOW + 600 })
    .where(eq(userLexemeState.lexemeId, 'l1'))
    .run();

  const final = answerVocabQuestion('l1', 'l1', NOW + 601);
  assert.equal(final.correct, true);
  assert.equal(final.graduated, true);
  assert.equal(vocabStatus('l1'), 'known');
});
