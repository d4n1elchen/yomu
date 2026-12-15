import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { LlmProvider } from '../llm/types.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'yomu-translation-'));
process.env.YOMU_DB_PATH = path.join(dir, 'test.db');
const { db, sqlite } = await import('../../db/client.ts');
const { dictEntries, dictSenses, lexemes } = await import('../../db/schema.ts');
const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
const { createFallbackProvider } = await import('../llm/fallback.ts');
const {
  translatePending,
  pendingTranslationCount,
  translationProgress,
} = await import('./translate.ts');
migrate(db, { migrationsFolder: './drizzle' });
after(() => {
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

test('rejected batches do not starve later entries or restart on page polling', async () => {
  for (let i = 0; i < 6; i++) {
    const id = String(i);
    db.insert(dictEntries).values({ id, headword: id, reading: id }).run();
    db.insert(dictSenses).values({
      id, entryId: id, orderIndex: 0, pos: 'n', glossEn: 'word',
    }).run();
    db.insert(lexemes).values({
      id, dictionary: 'test', lemma: id, reading: id, pos: 'n', dictEntryId: id,
    }).run();
  }
  let calls = 0;
  const provider: LlmProvider = {
    id: 'test', model: 'rejecting',
    async *stream() {
      calls++;
      // Reject the first full chunk on both attempts; the next entry succeeds.
      yield calls <= 10 ? '{"senses":["这"]}' : '{"senses":["詞語"]}';
    },
  };
  assert.deepEqual(await translatePending({ provider, limit: 5 }), {
    reached: true, translated: 0, exhausted: false,
  });
  assert.equal(calls, 10);
  assert.deepEqual(await translatePending({ provider, limit: 5 }), {
    reached: true, translated: 1, exhausted: true,
  });
  assert.equal(pendingTranslationCount(), 5, 'rejections retain their English fallback');
  assert.deepEqual(await translatePending({ provider, limit: 5 }), {
    reached: true, translated: 0, exhausted: true,
  });
  assert.equal(calls, 11, 'a later page refresh makes no more model calls');

  // Network errors must not poison the rejection set.
  let fail = true;
  const recovered: LlmProvider = {
    id: 'test', model: 'replacement',
    async *stream() {
      if (fail) throw new Error('offline');
      yield '{"senses":["詞語"]}';
    },
  };
  assert.equal((await translatePending({ provider: recovered })).reached, false);
  fail = false;
  assert.equal((await translatePending({ provider: recovered })).translated, 5);
  assert.equal(pendingTranslationCount(), 0);
});

test('a sense rejected on the primary model falls back to the backup model and never leaves activePending stuck', async () => {
  db.insert(dictEntries).values([
    { id: 'fb1', headword: 'アクセス権', reading: 'あくせすけん' },
    { id: 'fb2', headword: '対する', reading: 'たいする' },
  ]).run();
  db.insert(dictSenses).values([
    { id: 's_fb1', entryId: 'fb1', orderIndex: 0, pos: 'n', glossEn: 'access right' },
    { id: 's_fb2', entryId: 'fb2', orderIndex: 0, pos: 'v5s', glossEn: 'to face' },
  ]).run();
  db.insert(lexemes).values([
    { id: 'l_fb1', dictionary: 'test', lemma: 'アクセス権', reading: 'アクセスケン', pos: '名詞', dictEntryId: 'fb1' },
    { id: 'l_fb2', dictionary: 'test', lemma: '対する', reading: 'タイスル', pos: '動詞', dictEntryId: 'fb2' },
  ]).run();

  const primary: LlmProvider = {
    id: 'ollama',
    model: 'gemma4:26b-a4b',
    async *stream() {
      // Copies Japanese shinjitai 権 / 対 on every attempt.
      yield '{"senses":["存取権"]}';
    },
  };
  let backupCalls = 0;
  const backup: LlmProvider = {
    id: 'ollama',
    model: 'qwen3.8:27b',
    async *stream() {
      backupCalls += 1;
      // Succeeds on fb1, fails on fb2 so we verify all-models-rejected sets activePending=0.
      yield backupCalls === 1 ? '{"senses":["存取權限"]}' : '{"senses":["対面"]}';
    },
  };
  const chain = createFallbackProvider([primary, backup]);

  const res = await translatePending({ provider: chain, limit: 10 });
  assert.deepEqual(res, { reached: true, translated: 1, exhausted: true });

  const progress = translationProgress(chain);
  assert.equal(progress.total - progress.done, 1, 'fb2 remains on English fallback');
  assert.equal(progress.activePending, 0, 'all models tried fb2 so nothing remains runnable');
});
