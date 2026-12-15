'use server';

import { revalidatePath } from 'next/cache';
import {
  answerGrammarQuestion,
  answerVocabQuestion,
} from '../../lib/review/quiz.ts';
import { unixNow } from '../../lib/time.ts';
import { setVocabStatus } from '../../lib/vocab.ts';

export async function answerGrammar(
  pointId: string,
  chosenId: string,
): Promise<{ correct: boolean }> {
  if (
    typeof pointId !== 'string' ||
    !pointId ||
    typeof chosenId !== 'string' ||
    !chosenId
  ) {
    return { correct: false };
  }
  return answerGrammarQuestion(pointId, chosenId, unixNow());
}

export async function answerVocab(
  lexemeId: string,
  chosenId: string,
): Promise<{ correct: boolean; graduated: boolean }> {
  if (
    typeof lexemeId !== 'string' ||
    !lexemeId ||
    typeof chosenId !== 'string' ||
    !chosenId
  ) {
    return { correct: false, graduated: false };
  }
  return answerVocabQuestion(lexemeId, chosenId, unixNow());
}

export async function graduateReviewVocab(lexemeId: string): Promise<void> {
  if (typeof lexemeId !== 'string' || !lexemeId) return;
  setVocabStatus(lexemeId, 'known');
  revalidatePath('/review');
  revalidatePath('/dictionary');
}
