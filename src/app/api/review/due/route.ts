import { getReviewSummary } from '../../../../lib/review/quiz.ts';
import { unixNow } from '../../../../lib/time.ts';

export const dynamic = 'force-dynamic';

export function GET(): Response {
  const summary = getReviewSummary(unixNow());
  return Response.json({ due: summary.totalDue });
}
