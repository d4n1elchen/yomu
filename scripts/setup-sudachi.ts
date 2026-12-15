/**
 * Sets up the project-local `.venv` with official SudachiPy (`sudachi.rs` Rust
 * wheel) and `sudachidict_core`.
 *
 * Run: npm run data:sudachi
 *
 * Prebuilt binary wheels exist for both Linux x86_64/arm64 and Windows x64, so
 * no Rust or C++ toolchain is required on the serving machine.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const isWin = process.platform === 'win32';
const venvDir = path.join(root, '.venv');
const venvPython = isWin
  ? path.join(venvDir, 'Scripts', 'python.exe')
  : path.join(venvDir, 'bin', 'python');

function findSystemPython(): string {
  for (const candidate of isWin ? ['python', 'py'] : ['python3', 'python']) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error('找不到 Python 3。請先安裝 Python 3.10 以上版本。');
}

if (!existsSync(venvPython)) {
  const sysPython = findSystemPython();
  process.stdout.write(`Creating .venv with ${sysPython}...\n`);
  execFileSync(sysPython, ['-m', 'venv', venvDir], { stdio: 'inherit' });
}

process.stdout.write('Installing sudachipy + sudachidict_core...\n');
execFileSync(
  venvPython,
  ['-m', 'pip', 'install', '--quiet', 'sudachipy', 'sudachidict_core'],
  { stdio: 'inherit' },
);

execFileSync(
  venvPython,
  [
    '-c',
    'from sudachipy import dictionary; dictionary.Dictionary(dict="core").tokenizer(); print("Sudachi ready.")',
  ],
  { stdio: 'inherit' },
);
