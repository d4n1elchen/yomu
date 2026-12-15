'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  answerGrammar,
  answerVocab,
  graduateReviewVocab,
} from '../app/review/actions.ts';
import type { ReviewQuestion } from '../lib/review/quiz.ts';
import { alignFurigana } from '../lib/text/furigana.ts';

const SKIP_CHOICE_ID = '__skip__';

export function ReviewCard({
  round,
  totalDue,
}: {
  round: ReviewQuestion[];
  totalDue: number;
}) {
  const router = useRouter();
  const [index, setIndex] = useState(0);
  const [chosen, setChosen] = useState<string | null>(null);
  const [correct, setCorrect] = useState<boolean | null>(null);
  const [graduated, setGraduated] = useState(false);
  const [pending, setPending] = useState(false);
  const [correctCount, setCorrectCount] = useState(0);

  if (index >= round.length) {
    const remaining = Math.max(0, totalDue - round.length);
    return (
      <div className="review-card review-done-card">
        <h2>本輪 {round.length} 題完成</h2>
        <p className="review-summary-stat">
          答對 <strong>{correctCount}</strong> / {round.length} 題
        </p>
        <p className="review-quiet">
          答對的項目會依熟悉度隔一天、三天、一週後再回來；還不熟的項目稍後可再練習。
        </p>
        <div className="review-next">
          <a href="/library">回到文章庫繼續閱讀</a>
          {remaining > 0 || correctCount < round.length ? (
            <button
              type="button"
              onClick={() => {
                setIndex(0);
                setChosen(null);
                setCorrect(null);
                setGraduated(false);
                setCorrectCount(0);
                router.refresh();
              }}
            >
              再來一輪{remaining > 0 ? `（尚有 ${remaining} 題）` : ''}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const question = round[index]!;
  const targetId = question.kind === 'vocab' ? question.lexemeId : question.pointId;
  const answered = correct !== null;

  const submitChoice = async (choiceId: string) => {
    if (chosen !== null || pending) return;
    setChosen(choiceId);
    setPending(true);

    if (question.kind === 'vocab') {
      const res = await answerVocab(question.lexemeId, choiceId).catch(() => null);
      setPending(false);
      if (!res) {
        setChosen(null);
        return;
      }
      setCorrect(res.correct);
      setGraduated(res.graduated);
      if (res.correct) setCorrectCount((n) => n + 1);
    } else {
      const res = await answerGrammar(question.pointId, choiceId).catch(() => null);
      setPending(false);
      if (!res) {
        setChosen(null);
        return;
      }
      setCorrect(res.correct);
      if (res.correct) setCorrectCount((n) => n + 1);
    }
  };

  const markKnown = async () => {
    if (question.kind !== 'vocab' || graduated) return;
    setGraduated(true);
    await graduateReviewVocab(question.lexemeId).catch(() => {});
  };

  const goNext = () => {
    setChosen(null);
    setCorrect(null);
    setGraduated(false);
    setIndex((i) => i + 1);
  };

  const { sentence, charStart, charEnd } = question;
  const targetSurface = sentence.slice(charStart, charEnd);

  return (
    <div className="review-card">
      <div className="review-progress-head">
        <span className="review-badge">
          {question.kind === 'vocab' ? '生詞' : '文法'}
        </span>
        <span className="review-step">
          第 {index + 1} / {round.length} 題
        </span>
      </div>

      <p className="review-sentence" lang="ja">
        {sentence.slice(0, charStart)}
        <mark>
          {question.kind === 'vocab' && answered && question.askReading
            ? alignFurigana(
                targetSurface,
                question.surfaceReading ?? question.reading,
              ).map((seg, idx) =>
                seg.ruby ? (
                  <ruby key={idx}>
                    {seg.text}
                    <rt>{seg.ruby}</rt>
                  </ruby>
                ) : (
                  seg.text
                ),
              )
            : targetSurface}
        </mark>
        {sentence.slice(charEnd)}
      </p>
      <p className="review-source">
        <a
          href={`/read/${question.sectionId}#sentence-${question.sentenceId}`}
          lang="ja"
        >
          {question.workTitle}
        </a>
      </p>

      <p className="review-prompt">
        {question.kind === 'vocab' ? (
          <>
            句中標記的「<span lang="ja">{targetSurface}</span>」
            {question.askReading ? '讀音與意思是什麼？' : '意思是什麼？'}
          </>
        ) : (
          <>
            這裡的「<span lang="ja">～{question.base}</span>」是什麼意思？
          </>
        )}
      </p>

      <ol className="review-choices">
        {question.choices.map((choice) => {
          const state =
            chosen === null || pending
              ? ''
              : choice.id === targetId
                ? 'right'
                : choice.id === chosen
                  ? 'wrong'
                  : 'dim';
          return (
            <li key={choice.id}>
              <button
                type="button"
                className={`review-choice ${state}`}
                disabled={chosen !== null}
                onClick={() => void submitChoice(choice.id)}
              >
                {'reading' in choice ? (
                  question.kind === 'vocab' && question.askReading ? (
                    <>
                      <span className="choice-reading" lang="ja">
                        {choice.reading}
                      </span>
                      <span className="choice-sep"> · </span>
                      <span>{choice.meaning}</span>
                    </>
                  ) : (
                    <span>{choice.meaning}</span>
                  )
                ) : (
                  choice.text
                )}
              </button>
            </li>
          );
        })}
      </ol>

      {chosen === null ? (
        <div className="review-skip-row">
          <button
            type="button"
            className="review-skip"
            disabled={pending}
            onClick={() => void submitChoice(SKIP_CHOICE_ID)}
          >
            想不起來（直接看答案）
          </button>
        </div>
      ) : null}

      {answered ? (
        <div className="review-after">
          <p className={correct ? 'review-verdict right' : 'review-verdict wrong'}>
            {graduated
              ? '✓ 已標為熟知，之後閱讀不再畫底線，也不再排入複習。'
              : correct
                ? '答對了。'
                : chosen === SKIP_CHOICE_ID
                  ? '已顯示答案，這一題會在十分鐘後再回來。'
                  : '答錯了，這一題稍後會再出現。'}
          </p>

          {question.kind === 'vocab' ? (
            <div className="review-reveal">
              <p className="review-reveal-head">
                <strong lang="ja">{question.lemma}</strong>
                {question.lemma !== question.reading ? (
                  <span className="review-reveal-reading" lang="ja">
                    （{question.reading}）
                  </span>
                ) : null}
                <span className="review-reveal-pos">{question.pos}</span>
              </p>
              <p className="review-reveal-senses">{question.senses.join('；')}</p>
              {question.falseFriend ? (
                <p className="word-false-friend">
                  <strong>⚠️ 同形異義：</strong>
                  {question.falseFriend}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="review-reveal">
              <p className="review-reveal-head">
                <strong>{question.nameZh}</strong>
              </p>
              <p className="review-reveal-senses">{question.glossZh}</p>
            </div>
          )}

          <div className="review-next">
            <div className="review-next-links">
              <a
                href={
                  question.kind === 'vocab'
                    ? `/dictionary/${question.lexemeId}`
                    : `/dictionary/grammar/${encodeURIComponent(question.pointId)}`
                }
              >
                看辭典詳情
              </a>
              {question.kind === 'vocab' && !graduated ? (
                <button
                  type="button"
                  className="review-known-btn"
                  onClick={() => void markKnown()}
                >
                  ✓ 已熟知（不再考）
                </button>
              ) : null}
            </div>
            <button type="button" onClick={goNext}>
              {index + 1 < round.length ? '下一題' : '查看本輪結果'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
