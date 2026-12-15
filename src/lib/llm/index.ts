import { createFallbackProvider } from './fallback.ts';
import { createOllamaProvider } from './ollama.ts';
import type { LlmProvider } from './types.ts';

export type { LlmMessage, LlmProvider, LlmRequest } from './types.ts';
export { collect } from './types.ts';

/**
 * Tried in order: the first that answers wins. The cloud model is fast and runs
 * off the box; qwen3.8:27b is local, measured, and there when the cloud is not.
 */
export const DEFAULT_MODELS = ['glm-5.3-flash:cloud', 'qwen3.8:27b'];

/**
 * Distinct LLM workloads in Yomu, allowing optional per-task model routing via
 * `YOMU_LLM_MODELS_<TASK>` while defaulting cleanly to `YOMU_LLM_MODELS`:
 * - `qa`: interactive reader Q&A, new grammar synthesis, live sentence grammar cards
 * - `translate`: background JMdict / つつじ Chinese gloss translation
 * - `resolve`: background homograph & section-wide polysemous grammar disambiguation
 */
export type LlmTask = 'qa' | 'translate' | 'resolve';

const TASK_ENV_KEYS: Record<LlmTask, string> = {
  qa: 'YOMU_LLM_MODELS_QA',
  translate: 'YOMU_LLM_MODELS_TRANSLATE',
  resolve: 'YOMU_LLM_MODELS_RESOLVE',
};

function parseModelList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean);
}

/**
 * `YOMU_LLM_MODELS_<TASK>` (when `task` is given and set), falling back to
 * `YOMU_LLM_MODELS`, comma-separated, or `DEFAULT_MODELS`.
 *
 * The old single `YOMU_LLM_MODEL` is ignored rather than honoured: every
 * `.env.local` copied from the example pinned it to qwen3.8:27b, and honouring
 * it would have quietly kept each machine off the fallback list. It is named in
 * a warning so a deliberate setting is not lost without a word.
 */
export function configuredModels(
  env: Record<string, string | undefined> = process.env,
  task?: LlmTask,
): string[] {
  if (task) {
    const taskSpecific = parseModelList(env[TASK_ENV_KEYS[task]]);
    if (taskSpecific.length > 0) return taskSpecific;
  }
  const listed = parseModelList(env.YOMU_LLM_MODELS);
  return listed.length > 0 ? listed : DEFAULT_MODELS;
}

let warnedLegacy = false;

/**
 * Ollama today, other providers later. Everything the app needs from an LLM
 * goes through this interface, and no key or host ever reaches the client --
 * only server code calls it.
 */
export function getLlmProvider(task?: LlmTask): LlmProvider {
  const provider = process.env.YOMU_LLM_PROVIDER ?? 'ollama';
  const models = configuredModels(process.env, task);
  if (process.env.YOMU_LLM_MODEL && !warnedLegacy) {
    warnedLegacy = true;
    console.warn(
      `[llm] YOMU_LLM_MODEL is no longer read; using YOMU_LLM_MODELS=${models.join(',')}.`,
    );
  }

  switch (provider) {
    case 'ollama': {
      const providers = models.map((model) =>
        createOllamaProvider({ baseUrl: process.env.YOMU_OLLAMA_URL, model }),
      );
      return providers.length === 1 ? providers[0]! : createFallbackProvider(providers);
    }
    default:
      throw new Error(
        `Unknown YOMU_LLM_PROVIDER "${provider}". Supported: ollama.`,
      );
  }
}
