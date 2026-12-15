import { kuromojiAnalyzer } from './kuromoji.ts';
import { isSudachiAvailable, sudachiAnalyzer } from './sudachi.ts';
import type { Analyzer } from './types.ts';

export type { AnalyzedToken, Analyzer, TokenFeatures } from './types.ts';

/**
 * Uses Sudachi (`sudachi.rs` via `.venv`) whenever installed, falling back to
 * kuromoji only on a fresh checkout where `npm run data:sudachi` has not been
 * run yet (or when `YOMU_ANALYZER=kuromoji` is explicitly requested).
 */
export function getAnalyzer(): Analyzer {
  if (process.env.YOMU_ANALYZER === 'kuromoji') return kuromojiAnalyzer;
  return isSudachiAvailable() ? sudachiAnalyzer : kuromojiAnalyzer;
}
