import type { Metadata } from 'next';
import { EdrdgNotice } from '../../components/EdrdgNotice.tsx';
import { ReviewCard } from '../../components/ReviewCard.tsx';
import { TsutsujiNotice } from '../../components/TsutsujiNotice.tsx';
import {
  buildReviewRound,
  getReviewSummary,
  ROUND_LIMIT,
} from '../../lib/review/quiz.ts';
import { unixNow } from '../../lib/time.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '複習',
};

export default async function ReviewPage() {
  const now = unixNow();
  const summary = getReviewSummary(now);
  const round = buildReviewRound(now, ROUND_LIMIT);
  const totalSaved = summary.learningVocabTotal + summary.keptGrammarTotal;

  return (
    <main className="narrow">
      <h1>複習</h1>
      <p className="subtitle">
        {totalSaved === 0
          ? '還沒有加入待複習的生詞或句型'
          : round.length > 0
            ? `目前有 ${summary.totalDue} 項到期（生詞 ${summary.vocabDue} · 文法 ${summary.grammarDue}），每次輕鬆練習最多 ${ROUND_LIMIT} 題`
            : `已收錄 ${summary.learningVocabTotal} 個生詞、${summary.keptGrammarTotal} 個句型，目前都還不到複習時間`}
      </p>

      {round.length > 0 ? (
        <ReviewCard
          key={`${round.map((q) => (q.kind === 'vocab' ? q.lexemeId : q.pointId)).join(',')}:${now}`}
          round={round}
          totalDue={summary.totalDue}
        />
      ) : totalSaved === 0 ? (
        <p className="empty">
          閱讀時將不熟的單字標為「☆ 生詞」，或在句子上雙擊將句型加入文法庫，這裡就會用你實際讀過的無劇透原句出題。
        </p>
      ) : (
        <p className="empty">
          今天的複習都完成了！答對的項目會依熟悉度隔一天、三天、一週……再回來；閱讀中順手查過的生詞也會自動延後，不重複打擾。{' '}
          <a href="/library">繼續看書</a> 或 <a href="/dictionary?learning=1">查看生詞清單</a>
        </p>
      )}

      <EdrdgNotice />
      <TsutsujiNotice />
    </main>
  );
}
