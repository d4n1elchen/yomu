/**
 * Downloads Jiten's open Novel and Global surface-orthography frequency lists
 * into `data/` (CC BY-SA 4.0, https://jiten.moe/frequency-dictionaries).
 *
 * Run: npm run data:freq
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.join(process.cwd(), 'data');
const SOURCES = [
  {
    name: 'jiten-novel.csv',
    url: 'https://api.jiten.moe/api/frequency-list/download?mediaType=4&downloadType=csv',
    label: 'Jiten Novel frequency list (CC BY-SA 4.0)',
  },
  {
    name: 'jiten-global.csv',
    url: 'https://api.jiten.moe/api/frequency-list/download?downloadType=csv',
    label: 'Jiten Global media frequency list (CC BY-SA 4.0)',
  },
];

async function download(url: string, dest: string, label: string): Promise<number> {
  process.stdout.write(`Fetching ${label}...\n`);
  const response = await fetch(url, {
    headers: { 'user-agent': 'Yomu/0.1 (+https://github.com/d4n1elchen/yomu)' },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText} from ${url}`);
  }
  const text = await response.text();
  if (!text.startsWith('Word,Form,Rank')) {
    throw new Error(`Unexpected CSV header from ${url}: ${text.slice(0, 80)}`);
  }
  writeFileSync(dest, text, 'utf8');
  return Buffer.byteLength(text, 'utf8');
}

mkdirSync(DATA_DIR, { recursive: true });
const force = process.argv.includes('--force');
const manifest: Record<string, unknown> = {
  license: 'CC BY-SA 4.0',
  source: 'https://jiten.moe/frequency-dictionaries',
  fetchedAt: new Date().toISOString(),
  files: {} as Record<string, { bytes: number; url: string }>,
};

for (const item of SOURCES) {
  const dest = path.join(DATA_DIR, item.name);
  if (existsSync(dest) && !force) {
    process.stdout.write(`  already present: data/${item.name} (pass --force to re-download)\n`);
    continue;
  }
  const bytes = await download(item.url, dest, item.label);
  (manifest.files as Record<string, unknown>)[item.name] = { bytes, url: item.url };
  process.stdout.write(`  saved data/${item.name} (${(bytes / 1024 / 1024).toFixed(1)} MB)\n`);
}

writeFileSync(
  path.join(DATA_DIR, 'jiten-source.json'),
  `${JSON.stringify(manifest, null, 2)}\n`,
  'utf8',
);
