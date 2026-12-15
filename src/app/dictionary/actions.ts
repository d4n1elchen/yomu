'use server';

import { eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { db } from '../../db/client.ts';
import { grammarPoints, userGrammarState } from '../../db/schema.ts';
import { releaseGrammarPoint } from '../../lib/grammar/library.ts';
import { removeName } from '../../lib/names.ts';
import { setVocabStatus, type VocabStatus } from '../../lib/vocab.ts';

export async function releaseGrammarFromDictionary(formData: FormData): Promise<void> {
  const pointId = formData.get('pointId');
  if (typeof pointId !== 'string' || pointId === '') return;
  releaseGrammarPoint(pointId);
  revalidatePath('/dictionary');
  revalidatePath(`/dictionary/grammar/${encodeURIComponent(pointId)}`);
  redirect('/dictionary?grammar=1');
}

export async function keepGrammarFromDictionary(formData: FormData): Promise<void> {
  const pointId = formData.get('pointId');
  if (typeof pointId !== 'string' || pointId === '') return;
  const exists = db
    .select({ id: grammarPoints.id })
    .from(grammarPoints)
    .where(eq(grammarPoints.id, pointId))
    .get();
  if (!exists) return;

  db.insert(userGrammarState)
    .values({ pointId })
    .onConflictDoNothing()
    .run();
  revalidatePath('/dictionary');
  revalidatePath(`/dictionary/grammar/${encodeURIComponent(pointId)}`);
  revalidatePath('/review');
}

export async function updateDictionaryWordStatus(formData: FormData): Promise<void> {
  const lexemeId = formData.get('lexemeId');
  const status = formData.get('status');
  if (
    typeof lexemeId !== 'string' ||
    !lexemeId ||
    (status !== 'none' && status !== 'learning' && status !== 'known')
  ) {
    return;
  }
  setVocabStatus(lexemeId, status as VocabStatus);
  revalidatePath('/dictionary');
  revalidatePath(`/dictionary/${lexemeId}`);
  revalidatePath('/review');
}

export async function unconfirmName(formData: FormData): Promise<void> {
  const lexemeId = formData.get('lexemeId');
  if (typeof lexemeId !== 'string' || lexemeId === '') return;
  await removeName(lexemeId);
  revalidatePath('/dictionary');
}
