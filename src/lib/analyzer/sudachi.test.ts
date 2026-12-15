import assert from 'node:assert/strict';
import { test } from 'node:test';
import { segmentSentences } from '../text/sentences.ts';
import { analyzeModeA, isSudachiAvailable, sudachiAnalyzer } from './sudachi.ts';

const skip = !isSudachiAvailable();

function assertPlaced(
  text: string,
  tokens: Awaited<ReturnType<typeof sudachiAnalyzer.analyze>>,
) {
  let cursor = 0;
  for (const token of tokens) {
    assert.equal(token.charStart, cursor);
    assert.equal(text.slice(token.charStart, token.charEnd), token.surface);
    cursor = token.charEnd;
  }
  assert.equal(cursor, text.length);
}

test('Sudachi resolves contextual normalized forms and modern vocabulary', { skip }, async () => {
  const text = '気がつかなかった。スマホでホントにもの凄いＡＩを見た。';
  const tokens = await sudachiAnalyzer.analyze(text);
  assertPlaced(text, tokens);

  const tsuku = tokens.find((t) => t.surface === 'つか');
  assert.ok(tsuku);
  assert.equal(tsuku.lemma, 'つく');
  assert.equal(tsuku.normalizedForm, '付く');

  const sumaho = tokens.find((t) => t.surface === 'スマホ');
  assert.ok(sumaho);
  assert.equal(sumaho.reading, 'スマホ');

  const honto = tokens.find((t) => t.surface === 'ホント');
  assert.ok(honto);
  assert.equal(honto.normalizedForm, '本当');

  const monosugoi = tokens.find((t) => t.surface === 'もの凄い');
  assert.ok(monosugoi);
  assert.equal(monosugoi.normalizedForm, '物凄い');
});

test('Sudachi preserves exact UTF-16 offsets across 2004 print variants and surrogate pairs', { skip }, async () => {
  const text = '𠮟られた。電源コードに繫ぐ。「すごい!!」と言った。次の日。';
  const tokens = await sudachiAnalyzer.analyze(text);
  assertPlaced(text, tokens);

  assert.equal(tokens[0]!.surface, '𠮟ら');
  assert.equal(tokens[0]!.lemma, '叱る');
  assert.ok(tokens.some((t) => t.surface === '繫ぐ' && t.lemma === '繋ぐ'));

  const sentences = segmentSentences(text, tokens);
  assert.deepEqual(
    sentences.map((s) => s.text),
    ['𠮟られた。', '電源コードに繫ぐ。', '「すごい!!」と言った。', '次の日。'],
  );
});

test('Sudachi marks colloquial contractions on the host verb and excludes helper verbs from content', { skip }, async () => {
  const text = '私が食べちゃった。結果について調べてみる。';
  const tokens = await sudachiAnalyzer.analyze(text);
  assertPlaced(text, tokens);

  const watashi = tokens.find((t) => t.surface === '私');
  assert.ok(watashi);
  assert.equal(watashi.lemmaReading, 'ワタシ');

  const taberu = tokens.find((t) => t.lemma === '食べる');
  assert.ok(taberu);
  assert.ok(taberu.colloquial?.includes('ちゃう'));

  const tsuite = tokens.find((t) => t.surface === 'つい');
  assert.ok(tsuite);
  assert.equal(tsuite.isContent, false, 'について is a functional compound, not content');

  const miru = tokens.find((t) => t.lemma === 'みる');
  assert.ok(miru);
  assert.equal(miru.isContent, false, 'てみる helper verb is grammar, not vocab content');

  const modeA = await analyzeModeA('見計らったかのように');
  assert.ok(modeA.length >= 4);
  assert.equal(modeA.at(-1)!.charEnd, '見計らったかのように'.length);
});
