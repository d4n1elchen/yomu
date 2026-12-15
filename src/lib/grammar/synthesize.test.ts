import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const dir = mkdtempSync(path.join(tmpdir(), 'yomu-synth-'));
process.env.YOMU_DB_PATH = path.join(dir, 'test.db');

const { db, sqlite } = await import('../../db/client.ts');
const { sections, sentences, works } = await import('../../db/schema.ts');
const { analyzeModeA } = await import('../analyzer/sudachi.ts');
const {
  compileMarkedExamples,
  matchModeAPattern,
  saveSynthesizedGrammar,
  scanCorpusForPattern,
} = await import('./synthesize.ts');
const { examplesOf, isKept } = await import('./library.ts');
const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');

before(() => {
  migrate(db, { migrationsFolder: './drizzle' });
  db.insert(works).values({ id: 'w1', title: '花譜小説集', sourceType: 'file' }).run();
  db.insert(sections)
    .values({
      id: 'sec1',
      workId: 'w1',
      orderIndex: 1000,
      title: '第一章',
      analyzerId: 'sudachi-core',
      analyzerVersion: '1',
      resolvedAt: 1000,
    })
    .run();
  db.insert(sentences)
    .values([
      { id: 's1', sectionId: 'sec1', orderIndex: 1000, text: '最近は家にこもりがちな日々が続いている。' },
      { id: 's2', sectionId: 'sec1', orderIndex: 2000, text: '体調を崩しがちになるので気をつけよう。' },
      { id: 's3', sectionId: 'sec1', orderIndex: 3000, text: 'ちょっと一口だけ飲んでみた。' },
      { id: 's4', sectionId: 'sec1', orderIndex: 4000, text: 'まずは自分でやってみようと思う。' },
      { id: 's5', sectionId: 'sec1', orderIndex: 5000, text: '普通の文章で関係ない内容です。' },
    ])
    .run();
});

after(() => {
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

test('mechanically compiles ～がち from marked examples and scans corpus', async () => {
  const pattern = await compileMarkedExamples('がち', [
    '彼は遅れ【がち】だ。',
    '遠慮し【がち】な性格。',
  ]);
  assert.ok(pattern.branches.length >= 1);

  const { matches, tooBroad } = await scanCorpusForPattern(pattern, {
    seedSentenceId: 's2',
  });
  assert.equal(tooBroad, false);
  assert.deepEqual(
    matches.map((m) => m.sentenceId),
    ['s2', 's1'],
  );
  assert.equal(matches[0]!.surface, 'がち');
});

test('generalizes て/で and strips trailing tense た so ～てみる matches 飲んでみた and やってみよう', async () => {
  const pattern = await compileMarkedExamples('てみる', [
    '一度食べて【みた】。',
    '聞いて【みる】つもりだ。',
  ]);

  const { matches } = await scanCorpusForPattern(pattern);
  assert.deepEqual(
    matches.map((m) => m.sentenceId),
    ['s3', 's4'],
  );

  // Also test ～ずにはいられない on Mode-A tokens directly
  const zuni = await compileMarkedExamples('ずにはいられない', [
    '泣か【ずにはいられなかった】。',
  ]);
  const tokens = await analyzeModeA('それを聞いて笑わずにはいられない気持ちになった。');
  const spans = matchModeAPattern(tokens, zuni);
  assert.equal(spans.length, 1);
  assert.equal(spans[0]!.surface, 'ずにはいられない');
});

test('persists synthesized yomu:* point into grammar_point, user_grammar_state, and occurrences', async () => {
  const pattern = await compileMarkedExamples('がち', ['遅れ【がち】だ。']);
  const { matches } = await scanCorpusForPattern(pattern, { seedSentenceId: 's1' });
  const saved = saveSynthesizedGrammar({
    canonicalForm: 'がち',
    difficulty: 'B',
    nameZh: '～がち（容易…、動不動就…）',
    glossZh: '接於動詞連用形或名詞後，表示容易發生某種（多為負面）傾向。',
    pattern,
    seedSentenceId: 's1',
    occurrences: matches,
  });

  assert.equal(saved.pointId, 'yomu:がち');
  assert.equal(saved.savedOccurrences, 2);
  assert.equal(isKept('yomu:がち'), true);
  assert.equal(examplesOf('yomu:がち').length, 2);
});
