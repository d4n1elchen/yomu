'use server';

import { answerGrammarQuestion } from '../../lib/grammar/quiz.ts';
import { unixNow } from '../../lib/time.ts';

/**
 * Grades one answer and reschedules the point. The time is the server's, so a
 * device with a wrong clock cannot push its own reviews around.
 */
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
