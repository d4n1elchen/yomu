'use client';

import { useEffect, useState } from 'react';
import { keepGrammar, releaseGrammar } from '../app/read/actions.ts';
import type { GrammarSynthesisProposal } from '../lib/grammar/synthesize.ts';

/** One point the sentence contains, as the card shows it. */
export interface GrammarCard {
  pointId: string;
  /** Traditional Chinese name, e.g. ～ている（正在…／狀態）. */
  name: string | null;
  gloss: string | null;
  /** The representative Japanese form, for the row's own heading. */
  base: string;
  difficulty: string;
  /** Offsets into the sentence, for marking the span in context. */
  charStart: number;
  charEnd: number;
  surface: string;
  /** Similar expressions -- から beside ので. Related, never the same card. */
  peers: string[];
  /** Already in the 文法庫. */
  kept: boolean;
  /** How many sentences are kept for it, this one included. */
  examples: number;
  /** This sentence is already one of them. */
  thisSentence: boolean;
}

export interface GrammarReply {
  /** Served from the per-sentence cache rather than asked just now. */
  cached: boolean;
  /** The sentence revision the spans were found against -- the anchor. */
  revision: number;
  points: GrammarCard[];
  others: { form: string; name: string }[];
}

type State =
  | { status: 'loading' }
  | { status: 'ready'; reply: GrammarReply }
  | { status: 'failed' };

/** The state, and 重新分析: ask the model again past the cache. */
export type SentenceGrammar = State & { reanalyse: () => void };

/**
 * Asks what grammar is in a sentence, as soon as the card opens.
 *
 * Not when a question is sent: identification takes about 8.5 seconds, and the
 * card opens on a templated greeting, so the request runs while that greeting
 * is being read and the points are usually there before the first question.
 * Waiting for the question would put the whole delay in front of an answer
 * that has its own.
 */
export function useSentenceGrammar(sentenceId: string): SentenceGrammar {
  const [state, setState] = useState<State>({ status: 'loading' });
  // Counts 重新分析 presses. Zero is an ordinary open, which the server may
  // answer from its cache; anything after that asks the model again.
  const [fresh, setFresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'loading' });

    void (async () => {
      try {
        const response = await fetch('/api/grammar', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sentenceId, fresh: fresh > 0 }),
          signal: controller.signal,
        });
        if (!response.ok) {
          setState({ status: 'failed' });
          return;
        }
        setState({ status: 'ready', reply: (await response.json()) as GrammarReply });
      } catch {
        // Aborting is this component going away, not a failure to report.
        if (controller.signal.aborted) return;
        setState({ status: 'failed' });
      }
    })();

    return () => controller.abort();
  }, [sentenceId, fresh]);

  return { ...state, reanalyse: () => setFresh((n) => n + 1) };
}

/**
 * The cards, as a bubble in the conversation rather than a strip pinned above
 * the composer.
 *
 * The panel is compact -- a bottom sheet on a phone -- and a permanent strip
 * would spend that height on every sentence, including the one in six that has
 * no point to offer. A bubble costs height only when it has something to say,
 * and reads as what it is: the panel saying what it found in this sentence.
 */
export function GrammarBubble({
  state,
  sentence,
  sentenceId,
  dismissed,
  onDismiss,
}: {
  state: SentenceGrammar;
  sentence: string;
  sentenceId: string;
  /** Held by the dialog, which leaves these out of what a question sends. */
  dismissed: ReadonlySet<string>;
  onDismiss: (pointId: string) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  // Local overrides on top of what the server said: an add or a removal shows
  // at once, the way marking a 生詞 does, rather than after a round trip.
  const [overrides, setOverrides] = useState<Record<string, Partial<GrammarCard>>>({});
  const [error, setError] = useState<string | null>(null);
  const [customFormOpen, setCustomFormOpen] = useState(false);
  const [customFormInput, setCustomFormInput] = useState('');
  const [synthState, setSynthState] = useState<
    | { status: 'idle' }
    | { status: 'loading'; hintForm: string }
    | {
        status: 'preview';
        proposal: GrammarSynthesisProposal;
        nameZh: string;
        glossZh: string;
        checkedIds: Set<string>;
      }
    | { status: 'saving' }
    | { status: 'saved'; nameZh: string; count: number; pointId: string }
  >({ status: 'idle' });

  const startSynthesis = async (hintForm: string, hintExplanation?: string) => {
    const trimmed = hintForm.trim();
    if (!trimmed) return;
    setError(null);
    setSynthState({ status: 'loading', hintForm: trimmed });
    try {
      const res = await fetch('/api/grammar/synthesize', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sentenceId,
          sentenceText: sentence,
          hintForm: trimmed,
          hintExplanation,
        }),
      });
      const data = (await res.json()) as GrammarSynthesisProposal & {
        error?: string;
      };
      if (!res.ok || data.error) {
        setError(data.error ?? '無法分析此句型。');
        setSynthState({ status: 'idle' });
        return;
      }
      setSynthState({
        status: 'preview',
        proposal: data,
        nameZh: data.nameZh,
        glossZh: data.glossZh,
        checkedIds: new Set(data.matches.map((m) => m.sentenceId)),
      });
    } catch {
      setError('連不上伺服器，無法建立新句型。');
      setSynthState({ status: 'idle' });
    }
  };

  const confirmSynthesis = async () => {
    if (synthState.status !== 'preview') return;
    const { proposal, nameZh, glossZh, checkedIds } = synthState;
    if (proposal.existingPointId) {
      // Point already existed in inventory: refresh sentence cards!
      setSynthState({ status: 'idle' });
      state.reanalyse();
      return;
    }
    if (!proposal.pattern) return;

    setSynthState({ status: 'saving' });
    try {
      const selected = proposal.matches
        .filter((m) => checkedIds.has(m.sentenceId))
        .map((m) => ({
          sentenceId: m.sentenceId,
          sentenceRevision: m.sentenceRevision,
          charStart: m.charStart,
          charEnd: m.charEnd,
          surface: m.surface,
        }));

      const res = await fetch('/api/grammar/synthesize', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          canonicalForm: proposal.canonicalForm,
          difficulty: proposal.difficulty,
          nameZh,
          glossZh,
          pattern: proposal.pattern,
          seedSentenceId: sentenceId,
          occurrences: selected,
        }),
      });
      const data = (await res.json()) as {
        pointId?: string;
        savedOccurrences?: number;
        error?: string;
      };
      if (!res.ok || data.error || !data.pointId) {
        setError(data.error ?? '儲存新句型失敗。');
        setSynthState({ status: 'idle' });
        return;
      }
      setSynthState({
        status: 'saved',
        nameZh,
        count: data.savedOccurrences ?? selected.length,
        pointId: data.pointId,
      });
      setCustomFormOpen(false);
      setCustomFormInput('');
      state.reanalyse();
    } catch {
      setError('連不上伺服器，無法儲存新句型。');
      setSynthState({ status: 'idle' });
    }
  };

  useEffect(() => {
    if (state.status === 'loading') {
      setOverrides({});
      setOpen(null);
      setError(null);
    }
  }, [state.status]);

  if (state.status === 'loading') {
    return (
      <p className="bubble assistant grammar-bubble">
        <span className="thinking">正在分析這一句的句型…</span>
      </p>
    );
  }

  // A failure says so rather than showing an empty list: "no grammar here" and
  // "the model did not answer" are different facts, and only one of them is
  // about the sentence.
  // Once cached, a wrong answer would stay wrong: this is the way past it. Set
  // as faint text, like the dismiss link -- it is rarely wanted.
  const redo = (label: string) => (
    <button type="button" className="grammar-redo" onClick={state.reanalyse}>
      {label}
    </button>
  );

  if (state.status === 'failed') {
    return (
      <p className="bubble assistant grammar-bubble">
        <span className="grammar-quiet">暫時找不到句型（模型沒有回應）。</span>
        {redo('重試')}
      </p>
    );
  }

  const { others, revision } = state.reply;
  const points = state.reply.points
    .filter((point) => !dismissed.has(point.pointId))
    .map((point) => ({ ...point, ...overrides[point.pointId] }));

  if (points.length === 0 && others.length === 0 && !customFormOpen && synthState.status === 'idle') {
    return (
      <div className="bubble assistant grammar-bubble">
        <span className="grammar-quiet">這一句沒有自動偵測到可收錄的句型。</span>
        <div className="grammar-foot">
          <button
            type="button"
            className="grammar-redo"
            onClick={() => setCustomFormOpen(true)}
          >
            ＋ 手動建立句型
          </button>
          {redo('重新分析')}
        </div>
      </div>
    );
  }

  const restoreOverride = (
    pointId: string,
    before: Partial<GrammarCard> | undefined,
  ) => {
    setOverrides((all) => {
      if (before === undefined) {
        const { [pointId]: _, ...rest } = all;
        return rest;
      }
      return { ...all, [pointId]: before };
    });
  };

  const keep = async (point: GrammarCard) => {
    setError(null);
    const before = overrides[point.pointId];
    setOverrides((all) => ({
      ...all,
      [point.pointId]: {
        kept: true,
        thisSentence: true,
        examples: point.thisSentence ? point.examples : point.examples + 1,
      },
    }));
    const { error: problem } = await keepGrammar({
      pointId: point.pointId,
      sentenceId,
      sentenceRevision: revision,
      charStart: point.charStart,
      charEnd: point.charEnd,
      surface: point.surface,
    }).catch(() => ({ error: '連不上伺服器，無法加入文法庫。' }));
    if (problem) {
      restoreOverride(point.pointId, before);
      setError(problem);
    }
  };

  const release = async (point: GrammarCard) => {
    setError(null);
    const before = overrides[point.pointId];
    setOverrides((all) => ({
      ...all,
      [point.pointId]: { kept: false, thisSentence: false, examples: 0 },
    }));
    await releaseGrammar(point.pointId).catch(() => {
      restoreOverride(point.pointId, before);
      setError('連不上伺服器，無法移出文法庫。');
    });
  };

  return (
    <div className="bubble assistant grammar-bubble">
      {points.length > 0 ? (
        <>
          <p className="grammar-lead">這一句有 {points.length} 個句型：</p>
          <ul className="grammar-list">
            {points.map((point) => {
              const expanded = open === point.pointId;
              return (
                <li key={point.pointId}>
                  <div className="grammar-line">
                    <button
                      type="button"
                      className="grammar-row"
                      aria-expanded={expanded}
                      onClick={() => setOpen(expanded ? null : point.pointId)}
                    >
                      <span className="grammar-form" lang="ja">
                        ～{point.base}
                      </span>
                      <span className="grammar-name">{point.gloss ?? point.name}</span>
                    </button>
                    {/*
                      The one action the row offers without opening it. What it
                      does depends on the library: a point not yet kept is
                      added; a kept one shows so, and opening the row is where
                      its example is added.
                    */}
                    {point.kept ? (
                      <span className="grammar-add on" aria-label="已在文法庫">
                        ✓ 已在
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="grammar-add"
                        onClick={() => void keep(point)}
                      >
                        ＋ 加入
                      </button>
                    )}
                  </div>

                  {expanded ? (
                    <div className="grammar-open">
                      {/*
                        The span in its sentence. A matched span is often a
                        fragment -- てい of ～ていた -- and a fragment on its own
                        is not something a reader can judge.
                      */}
                      <p className="grammar-context" lang="ja">
                        {sentence.slice(0, point.charStart)}
                        <mark>{sentence.slice(point.charStart, point.charEnd)}</mark>
                        {sentence.slice(point.charEnd)}
                      </p>
                      <p className="grammar-meta">
                        <span>{point.name}</span>
                        <span>難度 {point.difficulty}</span>
                        {point.peers.length > 0 ? (
                          <span>
                            相似：
                            <span lang="ja">{point.peers.join('・')}</span>
                          </span>
                        ) : null}
                        {point.kept ? <span>文法庫裡有 {point.examples} 個例句</span> : null}
                      </p>
                      <div className="grammar-actions">
                        {!point.kept ? (
                          <button
                            type="button"
                            className="grammar-primary"
                            onClick={() => void keep(point)}
                          >
                            ＋ 加入文法庫
                          </button>
                        ) : point.thisSentence ? (
                          <span className="grammar-done">✓ 這個例句已加入</span>
                        ) : (
                          <button
                            type="button"
                            className="grammar-primary"
                            onClick={() => void keep(point)}
                          >
                            ＋ 加入這個例句
                          </button>
                        )}
                        {point.kept ? (
                          <button
                            type="button"
                            className="grammar-secondary"
                            onClick={() => void release(point)}
                          >
                            移出文法庫
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="grammar-secondary"
                            onClick={() => {
                              onDismiss(point.pointId);
                              setOpen(null);
                            }}
                          >
                            這不是這個句型
                          </button>
                        )}
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        // Said rather than left blank: an empty space above 其他句型 reads as
        // a list that failed to load.
        <p className="grammar-quiet">這一句沒有可收錄的句型。</p>
      )}

      {error ? <p className="grammar-error">{error}</p> : null}

      {others.length > 0 ? (
        <div className="grammar-others">
          <p className="grammar-lead">其他句型（點擊可編譯規則並回掃全書庫建立索引）</p>
          <ul className="grammar-list">
            {others.map((other) => (
              <li key={`${other.form}-${other.name}`}>
                <div className="grammar-line">
                  <span className="grammar-row static">
                    <span className="grammar-form" lang="ja">
                      {other.form}
                    </span>
                    <span className="grammar-name">{other.name}</span>
                  </span>
                  <button
                    type="button"
                    className="grammar-add"
                    disabled={synthState.status === 'loading' || synthState.status === 'saving'}
                    onClick={() => void startSynthesis(other.form, other.name)}
                  >
                    ＋ 建立索引
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {customFormOpen ? (
        <div className="grammar-synth-box">
          <p className="grammar-lead">輸入此句出現的新句型（例如：～がち、～ずにはいられない）</p>
          <div className="grammar-synth-input">
            <input
              type="text"
              value={customFormInput}
              onChange={(e) => setCustomFormInput(e.target.value)}
              placeholder="輸入日文句型…"
              lang="ja"
            />
            <button
              type="button"
              className="grammar-primary"
              disabled={!customFormInput.trim() || synthState.status === 'loading'}
              onClick={() => void startSynthesis(customFormInput)}
            >
              分析並掃描書庫
            </button>
            <button
              type="button"
              className="grammar-secondary"
              onClick={() => setCustomFormOpen(false)}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}

      {synthState.status === 'loading' ? (
        <div className="grammar-synth-box">
          <p className="thinking">
            正在為「<span lang="ja">{synthState.hintForm}</span>」編譯斷詞規則並回掃全書庫例句…
          </p>
        </div>
      ) : null}

      {synthState.status === 'preview' ? (
        <div className="grammar-synth-box">
          {synthState.proposal.existingPointId ? (
            <>
              <p className="grammar-lead">
                文法庫中已有此句型：{synthState.proposal.nameZh}
              </p>
              <p className="grammar-quiet">{synthState.proposal.glossZh}</p>
              <div className="grammar-actions">
                <a
                  className="grammar-primary"
                  href={`/dictionary/grammar/${encodeURIComponent(synthState.proposal.existingPointId)}`}
                >
                  前往文法辭典查看（{synthState.proposal.matches.length} 句）
                </a>
                <button
                  type="button"
                  className="grammar-secondary"
                  onClick={() => setSynthState({ status: 'idle' })}
                >
                  關閉
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="grammar-lead">
                新句型預覽（難度 {synthState.proposal.difficulty} · 全書庫命中{' '}
                {synthState.proposal.matches.length} 句）
              </p>
              <label className="synth-field">
                <span>名稱</span>
                <input
                  type="text"
                  value={synthState.nameZh}
                  onChange={(e) =>
                    setSynthState({ ...synthState, nameZh: e.target.value })
                  }
                />
              </label>
              <label className="synth-field">
                <span>說明</span>
                <input
                  type="text"
                  value={synthState.glossZh}
                  onChange={(e) =>
                    setSynthState({ ...synthState, glossZh: e.target.value })
                  }
                />
              </label>
              {synthState.proposal.matches.length > 0 ? (
                <ul className="synth-matches">
                  {synthState.proposal.matches.slice(0, 40).map((m) => {
                    const checked = synthState.checkedIds.has(m.sentenceId);
                    return (
                      <li key={m.sentenceId}>
                        <label>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              const next = new Set(synthState.checkedIds);
                              if (checked) next.delete(m.sentenceId);
                              else next.add(m.sentenceId);
                              setSynthState({ ...synthState, checkedIds: next });
                            }}
                          />
                          <span>
                            <small className="synth-where">
                              {m.workTitle}
                              {m.sectionTitle ? ` · ${m.sectionTitle}` : ''}
                              {m.isSeed ? '（本句）' : ''}
                            </small>
                            <span className="synth-quote" lang="ja">
                              {m.text.slice(0, m.charStart)}
                              <mark>{m.text.slice(m.charStart, m.charEnd)}</mark>
                              {m.text.slice(m.charEnd)}
                            </span>
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="grammar-quiet">目前書庫中尚無其他命中句子。</p>
              )}
              <div className="grammar-actions">
                <button
                  type="button"
                  className="grammar-primary"
                  onClick={() => void confirmSynthesis()}
                >
                  確認儲存並建立索引（{synthState.checkedIds.size} 句）
                </button>
                <button
                  type="button"
                  className="grammar-secondary"
                  onClick={() => setSynthState({ status: 'idle' })}
                >
                  取消
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}

      {synthState.status === 'saved' ? (
        <p className="grammar-synth-saved">
          ✓ 已建立「{synthState.nameZh}」並索引 {synthState.count} 句例句 ·{' '}
          <a href={`/dictionary/grammar/${encodeURIComponent(synthState.pointId)}`}>
            查看辭典
          </a>
        </p>
      ) : null}

      <div className="grammar-foot">
        {!customFormOpen ? (
          <button
            type="button"
            className="grammar-redo"
            onClick={() => setCustomFormOpen(true)}
          >
            ＋ 手動建立句型
          </button>
        ) : null}
        {redo('重新分析')}
      </div>
    </div>
  );
}
