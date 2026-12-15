import { revalidatePath } from 'next/cache';
import {
  proposeGrammarSynthesis,
  saveSynthesizedGrammar,
  type SynthesizedPattern,
} from '../../../../lib/grammar/synthesize.ts';

export async function POST(request: Request): Promise<Response> {
  let body: {
    sentenceId?: string;
    sentenceText?: string;
    hintForm?: string;
    hintExplanation?: string;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: '請求格式無效。' }, { status: 400 });
  }

  const sentenceText = body.sentenceText?.trim() ?? '';
  const hintForm = body.hintForm?.trim() ?? '';
  if (!sentenceText || !hintForm) {
    return Response.json(
      { error: '請提供原句與欲建立的句型名稱。' },
      { status: 400 },
    );
  }

  try {
    const proposal = await proposeGrammarSynthesis({
      sentenceId: body.sentenceId,
      sentenceText,
      hintForm,
      hintExplanation: body.hintExplanation,
      signal: request.signal,
    });
    return Response.json(proposal);
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : '分析新句型時發生錯誤，請稍後再試。';
    return Response.json({ error: message }, { status: 500 });
  }
}

export async function PUT(request: Request): Promise<Response> {
  let body: {
    canonicalForm?: string;
    difficulty?: 'A2' | 'B' | 'C';
    nameZh?: string;
    glossZh?: string;
    pattern?: SynthesizedPattern;
    seedSentenceId?: string;
    occurrences?: Array<{
      sentenceId: string;
      sentenceRevision: number;
      charStart: number;
      charEnd: number;
      surface: string;
    }>;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: '請求格式無效。' }, { status: 400 });
  }

  if (
    !body.canonicalForm?.trim() ||
    !body.nameZh?.trim() ||
    !body.pattern ||
    !Array.isArray(body.pattern.branches)
  ) {
    return Response.json({ error: '缺少必要句型欄位。' }, { status: 400 });
  }

  try {
    const saved = saveSynthesizedGrammar({
      canonicalForm: body.canonicalForm,
      difficulty: body.difficulty ?? 'B',
      nameZh: body.nameZh,
      glossZh: body.glossZh ?? '',
      pattern: body.pattern,
      seedSentenceId: body.seedSentenceId,
      occurrences: body.occurrences ?? [],
    });
    revalidatePath('/dictionary');
    revalidatePath('/review');
    return Response.json(saved);
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : '儲存新句型時發生錯誤。';
    return Response.json({ error: message }, { status: 500 });
  }
}
