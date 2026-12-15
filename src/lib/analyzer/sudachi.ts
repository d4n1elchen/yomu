import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { foldVariants } from '../text/variants.ts';
import type { AnalyzedToken, Analyzer, TokenFeatures } from './types.ts';

interface WorkerToken {
  foldedSurface: string;
  lemma: string;
  lemmaReading: string;
  reading: string | null;
  normalizedForm: string;
  pos: string;
  isContent: boolean;
  colloquial: string | null;
  features: TokenFeatures;
}

export interface ModeAToken {
  surface: string;
  lemma: string;
  norm: string;
  pos1: string;
  pos2: string;
  conjForm: string;
  charStart: number;
  charEnd: number;
}

interface PendingCall {
  resolve: (tokens: unknown[]) => void;
  reject: (error: Error) => void;
}

interface WorkerState {
  proc: ChildProcessByStdio<Writable, Readable, Readable> | null;
  nextId: number;
  buffer: string;
  pending: Map<number, PendingCall>;
}

const globalForSudachi = globalThis as typeof globalThis & {
  yomuSudachiWorker?: WorkerState;
};

const state: WorkerState = (globalForSudachi.yomuSudachiWorker ??= {
  proc: null,
  nextId: 1,
  buffer: '',
  pending: new Map(),
});

const joinRuntimePath = (...parts: string[]): string => parts.join(path.sep);

export function sudachiPythonPath(): string | null {
  const override = process.env.YOMU_SUDACHI_PYTHON;
  if (override && existsSync(/* turbopackIgnore: true */ override)) return override;

  const root = process.cwd();
  const win = joinRuntimePath(root, '.venv', 'Scripts', 'python.exe');
  if (existsSync(/* turbopackIgnore: true */ win)) return win;
  const posix = joinRuntimePath(root, '.venv', 'bin', 'python');
  if (existsSync(/* turbopackIgnore: true */ posix)) return posix;
  return null;
}

export function isSudachiAvailable(): boolean {
  return sudachiPythonPath() !== null;
}

type Unreffable = { ref?: () => void; unref?: () => void };

function setStreamRef(handle: unknown, active: boolean): void {
  const h = handle as Unreffable | null | undefined;
  if (!h) return;
  if (active) h.ref?.();
  else h.unref?.();
}

function updateProcessRef(): void {
  const proc = state.proc;
  if (!proc) return;
  const active = state.pending.size > 0;
  if (active) proc.ref();
  else proc.unref();
  setStreamRef(proc.stdin, active);
  setStreamRef(proc.stdout, active);
  setStreamRef(proc.stderr, active);
}

export function closeSudachiWorker(): void {
  const proc = state.proc;
  state.proc = null;
  if (proc && !proc.killed) {
    try {
      proc.stdin.end();
      proc.kill();
    } catch {
      // Already exited.
    }
  }
}

function failAll(error: Error): void {
  const entries = [...state.pending.values()];
  state.pending.clear();
  for (const call of entries) call.reject(error);
}

function ensureWorker(): ChildProcessByStdio<Writable, Readable, Readable> {
  if (state.proc && state.proc.exitCode === null && !state.proc.killed) {
    return state.proc;
  }

  const py = sudachiPythonPath();
  if (!py) {
    throw new Error(
      '找不到 Sudachi Python 環境（.venv）。請先執行：npm run data:sudachi',
    );
  }

  const workerScript = joinRuntimePath(process.cwd(), 'scripts', 'sudachi-worker.py');
  const proc = spawn(/* turbopackIgnore: true */ py, [workerScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });

  state.proc = proc;
  state.buffer = '';

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk: string) => {
    state.buffer += chunk;
    const lines = state.buffer.split('\n');
    state.buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg: { id?: number; ok?: boolean; tokens?: unknown[]; error?: string };
      try {
        msg = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (typeof msg.id !== 'number') continue;
      const waiter = state.pending.get(msg.id);
      if (!waiter) continue;
      state.pending.delete(msg.id);
      if (msg.ok && Array.isArray(msg.tokens)) {
        waiter.resolve(msg.tokens);
      } else {
        waiter.reject(new Error(msg.error ?? 'Sudachi worker error.'));
      }
    }
    updateProcessRef();
  });

  let stderrBuf = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk: string) => {
    stderrBuf = (stderrBuf + chunk).slice(-2000);
  });

  proc.on('error', (err) => {
    if (state.proc === proc) state.proc = null;
    failAll(err);
  });

  proc.on('close', (code) => {
    if (state.proc === proc) state.proc = null;
    if (state.pending.size > 0) {
      failAll(
        new Error(
          `Sudachi worker exited unexpectedly (code ${code ?? 'null'}): ${stderrBuf.trim()}`,
        ),
      );
    }
  });

  updateProcessRef();
  return proc;
}

function callWorker<T>(op: 'analyze' | 'mode_a', text: string): Promise<T[]> {
  if (text.length === 0) return Promise.resolve([]);
  const proc = ensureWorker();
  const id = state.nextId++;
  return new Promise<T[]>((resolve, reject) => {
    state.pending.set(id, {
      resolve: resolve as (tokens: unknown[]) => void,
      reject,
    });
    updateProcessRef();
    proc.stdin.write(`${JSON.stringify({ id, op, text })}\n`, (err) => {
      if (err) {
        state.pending.delete(id);
        updateProcessRef();
        reject(err);
      }
    });
  });
}

/**
 * Atomic Sudachi SplitMode.A morphemes for grammar pattern compilation and
 * retroactive pattern matching.
 */
export async function analyzeModeA(text: string): Promise<ModeAToken[]> {
  return callWorker<ModeAToken>('mode_a', text);
}

export const sudachiAnalyzer: Analyzer = {
  id: 'sudachi-core',
  version: '0.6.10+yomu.1',
  dictionary: 'sudachi',

  async analyze(text: string): Promise<AnalyzedToken[]> {
    if (text.length === 0) return [];
    const folded = foldVariants(text);
    const rawTokens = await callWorker<WorkerToken>('analyze', folded.text);

    const analyzed: AnalyzedToken[] = [];
    let cursor = 0;
    for (const token of rawTokens) {
      if (!folded.text.startsWith(token.foldedSurface, cursor)) {
        throw new Error(
          `Sudachi returned ${JSON.stringify(token.foldedSurface)} where folded text ` +
            `has ${JSON.stringify(folded.text.slice(cursor, cursor + 10))} (offset ${cursor}).`,
        );
      }
      const end = cursor + token.foldedSurface.length;
      const origStart = folded.origin[cursor]!;
      const origEnd = folded.origin[end]!;
      const surface = text.slice(origStart, origEnd);
      const unknownUnfolded =
        token.features.wordType === 'UNKNOWN' && token.lemma === token.foldedSurface;

      analyzed.push({
        surface,
        lemma: unknownUnfolded ? surface : token.lemma,
        lemmaReading: token.lemmaReading,
        reading: token.reading,
        normalizedForm: token.normalizedForm,
        pos: token.pos,
        isContent: token.isContent,
        colloquial: token.colloquial,
        features: token.features,
        charStart: origStart,
        charEnd: origEnd,
      });
      cursor = end;
    }
    return analyzed;
  },
};
