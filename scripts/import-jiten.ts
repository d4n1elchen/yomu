/**
 * Imports Jiten surface-orthography frequency lists (`data/jiten-novel.csv` and
 * `data/jiten-global.csv`, CC BY-SA 4.0) into `surface_freq`, and backfills
 * `token.surface_rank` for any tokens already in the database.
 *
 * Run: npm run db:freq   (after npm run data:freq)
 */

import './env.ts';
import { readFile } from 'node:fs/promises';
import { eq, sql } from 'drizzle-orm';
import { db, sqlite } from '../src/db/client.ts';
import { lexemes, surfaceFreq, tokens } from '../src/db/schema.ts';
import { blendRanks, createSurfaceRankLookup } from '../src/lib/dict/freq.ts';
import { toHiragana } from '../src/lib/text/kana.ts';

const NOVEL_CSV = 'data/jiten-novel.csv';
const GLOBAL_CSV = 'data/jiten-global.csv';
const CHUNK = 500;

interface FreqAccum {
  form: string;
  reading: string;
  novelRank: number | null;
  globalRank: number | null;
}

function parseCsvLine(line: string): [string, string, number] | null {
  // Format: Word,Form,Rank (RFC 4180 quotes used only if a field contains a comma)
  const trimmed = line.trim();
  if (!trimmed || trimmed === 'Word,Form,Rank') return null;

  const lastComma = trimmed.lastIndexOf(',');
  if (lastComma <= 0) return null;
  const rank = Number.parseInt(trimmed.slice(lastComma + 1), 10);
  if (!Number.isFinite(rank) || rank <= 0) return null;

  const head = trimmed.slice(0, lastComma);
  let word: string;
  let form: string;
  if (head.startsWith('"')) {
    const close = head.indexOf('",', 1);
    if (close === -1) return null;
    word = head.slice(1, close).replaceAll('""', '"');
    form = head.slice(close + 2);
  } else {
    const mid = head.indexOf(',');
    if (mid === -1) return null;
    word = head.slice(0, mid);
    form = head.slice(mid + 1);
  }
  if (form.startsWith('"') && form.endsWith('"')) {
    form = form.slice(1, -1).replaceAll('""', '"');
  }
  if (!word) return null;
  return [word, toHiragana(form || word), rank];
}

function ingestCsv(
  raw: string,
  kind: 'novel' | 'global',
  map: Map<string, FreqAccum>,
): number {
  let count = 0;
  for (const line of raw.split('\n')) {
    const parsed = parseCsvLine(line);
    if (!parsed) continue;
    const [form, reading, rank] = parsed;
    const key = `${form}\t${reading}`;
    let entry = map.get(key);
    if (!entry) {
      entry = { form, reading, novelRank: null, globalRank: null };
      map.set(key, entry);
    }
    if (kind === 'novel') {
      entry.novelRank =
        entry.novelRank === null ? rank : Math.min(entry.novelRank, rank);
    } else {
      entry.globalRank =
        entry.globalRank === null ? rank : Math.min(entry.globalRank, rank);
    }
    count++;
  }
  return count;
}

async function main(): Promise<void> {
  let novelRaw: string;
  let globalRaw: string;
  try {
    [novelRaw, globalRaw] = await Promise.all([
      readFile(NOVEL_CSV, 'utf8'),
      readFile(GLOBAL_CSV, 'utf8'),
    ]);
  } catch {
    throw new Error(
      `找不到 ${NOVEL_CSV} 或 ${GLOBAL_CSV}。請先執行 npm run data:freq。`,
    );
  }

  const map = new Map<string, FreqAccum>();
  const novelRows = ingestCsv(novelRaw, 'novel', map);
  const globalRows = ingestCsv(globalRaw, 'global', map);
  const entries = [...map.values()];

  process.stdout.write(
    `Jiten 詞頻：小說 ${novelRows.toLocaleString()} 筆、全媒體 ${globalRows.toLocaleString()} 筆 → 合併 ${entries.length.toLocaleString()} 種表層寫法\n`,
  );

  db.transaction(() => {
    db.delete(surfaceFreq).run();
    for (let i = 0; i < entries.length; i += CHUNK) {
      const batch = entries.slice(i, i + CHUNK);
      db.insert(surfaceFreq)
        .values(
          batch.map((e) => ({
            form: e.form,
            reading: e.reading,
            novelRank: e.novelRank,
            globalRank: e.globalRank,
            rank: blendRanks(e.novelRank, e.globalRank),
          })),
        )
        .run();
    }
  });

  // Backfill surfaceRank on any tokens already present in the database.
  const existingTokens = db
    .select({
      id: tokens.id,
      surface: tokens.surface,
      normalizedForm: tokens.normalizedForm,
      lemma: lexemes.lemma,
      lemmaReading: lexemes.reading,
      pos: lexemes.pos,
    })
    .from(tokens)
    .innerJoin(lexemes, eq(lexemes.id, tokens.lexemeId))
    .all();

  if (existingTokens.length > 0) {
    const lookup = createSurfaceRankLookup();
    const updateStmt = sqlite.prepare(
      'UPDATE token SET surface_rank = ? WHERE id = ?',
    );
    const tx = sqlite.transaction((rows: typeof existingTokens) => {
      for (const row of rows) {
        updateStmt.run(lookup.rankToken(row), row.id);
      }
    });
    tx(existingTokens);
    process.stdout.write(
      `已更新現有 ${existingTokens.length.toLocaleString()} 個詞元（token）的表層詞頻排名。\n`,
    );
  }

  const total = db
    .select({ n: sql<number>`count(*)` })
    .from(surfaceFreq)
    .get()!.n;
  process.stdout.write(`已完成匯入：共 ${total.toLocaleString()} 筆表層詞頻。\n`);
  sqlite.close();
}

await main();
