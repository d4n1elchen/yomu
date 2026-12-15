import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const dir = mkdtempSync(path.join(tmpdir(), 'yomu-freq-'));
process.env.YOMU_DB_PATH = path.join(dir, 'test.db');

const { db, sqlite } = await import('../../db/client.ts');
const { surfaceFreq } = await import('../../db/schema.ts');
const { blendRanks, createSurfaceRankLookup, UNRANKED_SURFACE } = await import(
  './freq.ts'
);
const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');

before(() => {
  migrate(db, { migrationsFolder: './drizzle' });
  db.insert(surfaceFreq)
    .values([
      { form: 'どこ', reading: 'どこ', novelRank: 180, globalRank: 220, rank: blendRanks(180, 220) },
      { form: '何処', reading: 'どこ', novelRank: 11000, globalRank: 13500, rank: blendRanks(11000, 13500) },
      { form: '飲む', reading: 'のむ', novelRank: 450, globalRank: 520, rank: blendRanks(450, 520) },
      { form: '呑む', reading: 'のむ', novelRank: 7800, globalRank: 11200, rank: blendRanks(7800, 11200) },
      { form: '食べる', reading: 'たべる', novelRank: 280, globalRank: 310, rank: blendRanks(280, 310) },
      { form: 'たべる', reading: 'たべる', novelRank: 14000, globalRank: 16000, rank: blendRanks(14000, 16000) },
      { form: 'くぐもる', reading: 'くぐもる', novelRank: 26000, globalRank: 38000, rank: blendRanks(26000, 38000) },
    ])
    .run();
});

after(() => {
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

test('kana-usual word どこ stays easy while kanji 何処 stays hard', () => {
  const lookup = createSurfaceRankLookup();
  const kanaRank = lookup.rankToken({
    surface: 'どこ',
    lemma: 'どこ',
    lemmaReading: 'ドコ',
    normalizedForm: '何処',
  })!;
  const kanjiRank = lookup.rankToken({
    surface: '何処',
    lemma: '何処',
    lemmaReading: 'ドコ',
    normalizedForm: '何処',
  })!;
  assert.ok(kanaRank < 300);
  assert.ok(kanjiRank > 10000);
});

test('variant kanji 呑んだ keeps its rare rank while 飲んだ and kana たべた stay easy', () => {
  const lookup = createSurfaceRankLookup();
  const nomuCommon = lookup.rankToken({
    surface: '飲ん',
    lemma: '飲む',
    lemmaReading: 'ノム',
    normalizedForm: '飲む',
  })!;
  const nomuRare = lookup.rankToken({
    surface: '呑ん',
    lemma: '呑む',
    lemmaReading: 'ノム',
    normalizedForm: '飲む',
  })!;
  const tabetaKana = lookup.rankToken({
    surface: 'たべ',
    lemma: 'たべる',
    lemmaReading: 'タベル',
    normalizedForm: '食べる',
  })!;
  assert.ok(nomuCommon < 600);
  assert.ok(nomuRare > 8000);
  assert.ok(tabetaKana < 400);
});

test('rare literary kana verb くぐもる and unknown kanji stay high-rank', () => {
  const lookup = createSurfaceRankLookup();
  const kugumoru = lookup.rankToken({
    surface: 'くぐもっ',
    lemma: 'くぐもる',
    lemmaReading: 'クグモル',
    normalizedForm: 'くぐもる',
  })!;
  const unknown = lookup.rankToken({
    surface: '魑魅魍魎',
    lemma: '魑魅魍魎',
    lemmaReading: 'チミモウリョウ',
    normalizedForm: '魑魅魍魎',
  })!;
  assert.ok(kugumoru > 25000);
  assert.equal(unknown, UNRANKED_SURFACE);
});
