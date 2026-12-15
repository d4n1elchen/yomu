'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  confirmName,
  recordWordLookup,
  setWordStatus,
  toggleLearning,
} from '../app/read/actions.ts';
import type { Article, ArticleSentence, ArticleToken } from '../lib/article.ts';
import type { VocabStatus } from '../lib/vocab.ts';
import { DownloadChapter } from './DownloadChapter.tsx';
import { DEFAULT_LEVEL, isHardWord } from '../lib/marking.ts';
import { loadLevel, saveLevel } from '../lib/reading/level.ts';
import { AskDialog, type AskTarget } from './AskDialog.tsx';
import { ReaderSettings } from './ReaderSettings.tsx';
import { ReadStamp } from './ReadStamp.tsx';
import { ReadingProgress } from './ReadingProgress.tsx';
import { TokenSpan } from './TokenSpan.tsx';
import type { RubySpan } from '../lib/text/ruby.ts';
import { WordCard } from './WordCard.tsx';
import type { AnchorRect } from './useCardAnchor.ts';

/**
 * Long enough to cross the gap between a word and the card hanging off it,
 * short enough that the card does not linger over text you have moved on from.
 */
const HOVER_GRACE_MS = 140;

/** A card is open on this word, anchored to where the word was on screen. */
interface OpenWord {
  token: ArticleToken;
  rect: AnchorRect;
}

function anchorOf(element: HTMLElement): AnchorRect {
  const rect = element.getBoundingClientRect();
  return { top: rect.top, bottom: rect.bottom, left: rect.left };
}

/**
 * Two taps closer than this, in time and on screen, are a double tap. 300ms is
 * the interval iOS itself uses to tell a double tap from two taps; the distance
 * forgives a thumb that lands a few pixels off the first time.
 */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP_PX = 24;

interface Tap {
  time: number;
  x: number;
  y: number;
  sentenceId: string;
}

export function Reader({
  article,
  offline = false,
}: {
  article: Article;
  /** A downloaded copy: nothing that needs the server is offered. */
  offline?: boolean;
}) {
  const router = useRouter();
  const [explain, setExplain] = useState(true);
  const [level, setLevel] = useState(DEFAULT_LEVEL);
  const [word, setWord] = useState<OpenWord | null>(null);
  // The 生詞 list, held as group keys so that 見る and 観る toggle together --
  // the same grouping the Dictionary lists them under.
  const [learning, setLearningKeys] = useState<Set<string>>(
    () => new Set(article.learning),
  );
  const [known, setKnownKeys] = useState<Set<string>>(
    () => new Set(article.known ?? []),
  );
  const [undoToast, setUndoToast] = useState<{
    lexemeId: string;
    key: string;
    lemma: string;
    previousStatus: VocabStatus;
  } | null>(null);
  const [offlineNotice, setOfflineNotice] = useState<string | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [asking, setAsking] = useState<AskTarget | null>(null);
  const askingRef = useRef(asking);
  askingRef.current = asking;
  const learningRef = useRef(learning);
  learningRef.current = learning;
  const knownRef = useRef(known);
  knownRef.current = known;
  const rootRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const lastTap = useRef<Tap | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // `entryId ?? lexemeId` is `coalesce(dict_entry_id, lexeme.id)` -- the
  // Dictionary's own grouping, so a word reads the same in both places.
  const groupKey = (token: ArticleToken) => token.entryId ?? token.lexemeId;

  const onToggleLearning = useCallback((token: ArticleToken) => {
    const key = groupKey(token);
    const on = !learningRef.current.has(key);
    setLearningKeys((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
    if (on) {
      setKnownKeys((current) => {
        if (!current.has(key)) return current;
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
    void toggleLearning(token.lexemeId, on).catch(() => {});
  }, []);

  const onMarkKnown = useCallback((token: ArticleToken) => {
    const key = groupKey(token);
    const previousStatus: VocabStatus = learningRef.current.has(key)
      ? 'learning'
      : 'none';

    setKnownKeys((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
    setLearningKeys((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    setWord(null);

    if (undoTimer.current) clearTimeout(undoTimer.current);
    setUndoToast({
      lexemeId: token.lexemeId,
      key,
      lemma: token.lemma,
      previousStatus,
    });
    undoTimer.current = setTimeout(() => setUndoToast(null), 3500);

    void setWordStatus(token.lexemeId, 'known').catch(() => {});
  }, []);

  const onUndoKnown = useCallback(() => {
    if (!undoToast) return;
    if (undoTimer.current) clearTimeout(undoTimer.current);
    const { lexemeId, key, previousStatus } = undoToast;
    setKnownKeys((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    if (previousStatus === 'learning') {
      setLearningKeys((current) => {
        const next = new Set(current);
        next.add(key);
        return next;
      });
    }
    setUndoToast(null);
    void setWordStatus(lexemeId, previousStatus).catch(() => {});
  }, [undoToast]);

  /**
   * Re-analysing the work changes this chapter's tokens, so the page is fetched
   * again rather than patched: the card closes with the words it was open on.
   */
  const onConfirmName = async (surface: string): Promise<string | null> => {
    const { error } = await confirmName(article.sectionId, surface);
    if (error) return error;
    setWord(null);
    router.refresh();
    return null;
  };

  const isLearningToken = useCallback(
    (token: ArticleToken) => learning.has(groupKey(token)),
    [learning],
  );

  const marked = useCallback(
    (token: ArticleToken) => {
      if (!explain || !token.contentWord) return false;
      const key = groupKey(token);
      if (known.has(key)) return false;
      if (learning.has(key)) return true;
      return isHardWord(token, level);
    },
    [explain, known, learning, level],
  );

  // Consecutive sentences flow within a paragraph; a sentence marked as opening
  // one starts the next. A newline in the source is the only paragraph boundary,
  // so a run of 。-separated sentences reads as prose rather than a stack of
  // lines. A leading sentence not flagged (older data) still starts a paragraph.
  const paragraphs = useMemo(() => {
    const groups: ArticleSentence[][] = [];
    for (const sentence of article.sentences) {
      if (sentence.paragraphStart || groups.length === 0) groups.push([sentence]);
      else groups[groups.length - 1]!.push(sentence);
    }
    return groups;
  }, [article.sentences]);

  // Distinct words, not occurrences: the count sits under a control for how
  // much of the vocabulary is unfamiliar, and a word appearing twice is one
  // word you either know or do not.
  const markedCount = useMemo(() => {
    const found = new Set<string>();
    for (const sentence of article.sentences) {
      for (const token of sentence.tokens) {
        if (!token.contentWord) continue;
        const key = groupKey(token);
        if (known.has(key)) continue;
        if (learning.has(key) || isHardWord(token, level)) {
          found.add(token.lexemeId);
        }
      }
    }
    return found.size;
  }, [article.sentences, known, learning, level]);

  // Read after mount rather than in the initial state: the server renders at the
  // default, and starting from storage would disagree with it on hydration.
  useEffect(() => {
    setLevel(loadLevel());
  }, []);

  const onLevelChange = (next: number) => {
    setLevel(next);
    saveLevel(next);
  };

  useEffect(
    () => () => {
      if (closeTimer.current) clearTimeout(closeTimer.current);
      if (undoTimer.current) clearTimeout(undoTimer.current);
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );

  // Dismiss open WordCard on mobile/touch when tapping anywhere outside the
  // card and outside another marked token (tapping another marked token lets
  // `onSelectToken` switch straight to that word's card).
  const wordOpen = word !== null;
  useEffect(() => {
    if (!wordOpen) return;
    const onOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (target.closest('.word-card') || target.closest('.token.marked')) {
        return;
      }
      setWord(null);
    };
    document.addEventListener('pointerdown', onOutsidePointerDown);
    return () => document.removeEventListener('pointerdown', onOutsidePointerDown);
  }, [wordOpen]);

  const hold = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);

  useEffect(() => hold, [hold]);

  const openCard = useCallback(
    (token: ArticleToken, element: HTMLElement) => {
      hold();
      setWord({ token, rect: anchorOf(element) });
      if (!offline && learningRef.current.has(groupKey(token))) {
        void recordWordLookup(token.lexemeId).catch(() => {});
      }
    },
    [hold, offline],
  );

  const onSelectToken = useCallback(
    (token: ArticleToken, element: HTMLElement) => {
      // A drag that begins and ends inside one word still fires a click. That is
      // a selection, not a tap, and the word card must not cover it.
      if (window.getSelection()?.isCollapsed === false) return;
      openCard(token, element);
    },
    [openCard],
  );

  const onHoverToken = useCallback(
    (token: ArticleToken | null, element: HTMLElement) => {
      if (token === null) {
        hold();
        closeTimer.current = setTimeout(() => setWord(null), HOVER_GRACE_MS);
        return;
      }
      if (askingRef.current || dragging.current) return;
      openCard(token, element);
    },
    [hold, openCard],
  );

  // Only tracks whether a mouse button is down, so sweeping across words while
  // dragging out a selection to copy does not pop a card open on each of them.
  // `pointercancel` (touch scroll takeover) and window `blur` reset it too, or
  // `dragging` stays true and suppresses hover cards until the next click.
  useEffect(() => {
    const onPointerDown = () => {
      dragging.current = true;
    };
    const onPointerEnd = () => {
      dragging.current = false;
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('pointerup', onPointerEnd);
    document.addEventListener('pointercancel', onPointerEnd);
    window.addEventListener('blur', onPointerEnd);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('pointerup', onPointerEnd);
      document.removeEventListener('pointercancel', onPointerEnd);
      window.removeEventListener('blur', onPointerEnd);
    };
  }, []);

  /**
   * A double tap anywhere in a sentence asks about that sentence.
   *
   * This replaced opening the card on a text selection, which is a fiddly
   * gesture on a phone: iOS selects by long press, then asks you to drag
   * handles to the ends of what you meant. A sentence -- as segmentation
   * already cut it, through its 。 and any closing quote -- is nearly always
   * the unit the question is about anyway, and the model is sent the sentences
   * either side for context.
   *
   * Detected by hand from `pointerup` rather than `dblclick`, which iOS Safari
   * does not reliably deliver for touch. `touch-action: manipulation` on the
   * reader is what stops the same double tap from zooming the page.
   *
   * The first tap still does what a tap does, so double-tapping a marked word
   * flashes its card before the Q&A card replaces it. Holding every tap back
   * 300ms to rule out a second one would make the word card, the thing tapped
   * far more often, feel slow.
   */
  const onReaderPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const element = (event.target as Element).closest('[data-sentence-id]');
    const sentenceId = element?.getAttribute('data-sentence-id');
    if (!element || !sentenceId) {
      lastTap.current = null;
      return;
    }

    const tap: Tap = {
      time: event.timeStamp,
      x: event.clientX,
      y: event.clientY,
      sentenceId,
    };
    const previous = lastTap.current;
    const isDouble =
      previous !== null &&
      previous.sentenceId === sentenceId &&
      tap.time - previous.time < DOUBLE_TAP_MS &&
      Math.hypot(tap.x - previous.x, tap.y - previous.y) < DOUBLE_TAP_SLOP_PX;

    if (!isDouble) {
      lastTap.current = tap;
      return;
    }

    // A third tap starts over rather than counting as a second double tap.
    lastTap.current = null;
    const sentence = article.sentences.find((s) => s.id === sentenceId);
    if (!sentence) return;

    if (offline || (typeof navigator !== 'undefined' && !navigator.onLine)) {
      hold();
      setWord(null);
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
      setOfflineNotice('離線模式下無法使用文法問答');
      noticeTimer.current = setTimeout(() => setOfflineNotice(null), 2500);
      return;
    }

    const rect = element.getBoundingClientRect();
    setAsking({
      sentenceId,
      text: sentence.text,
      rect: { top: rect.top, bottom: rect.bottom, left: rect.left },
    });
    // The Q&A card and a word card are two answers to the same gesture; the
    // Q&A card wins.
    hold();
    setWord(null);
  };

  return (
    <>
      <ReadStamp sectionId={article.sectionId} />
      <ReadingProgress
        sectionId={article.sectionId}
        sentenceId={article.progressSentenceId ?? null}
        root={rootRef}
      />

      {/* A book downloads from its contents list, a row per chapter. */}
      {article.chapters.length > 1 ? null : (
        <div className="reader-controls">
          <DownloadChapter sectionId={article.sectionId} article={article} />
        </div>
      )}

      <ReaderSettings
        explain={explain}
        onExplainChange={(on) => {
          setExplain(on);
          setWord(null);
        }}
        level={level}
        onLevelChange={onLevelChange}
        dictionaryReady={article.dictionaryReady}
        markedCount={markedCount}
      />

      <div
        className="reader"
        ref={rootRef}
        onPointerUp={onReaderPointerUp}
        // A double click would otherwise also select the word under it, leaving
        // a highlight that has nothing to do with the card that just opened.
        onMouseDown={(event) => {
          if (event.detail > 1) event.preventDefault();
        }}
      >
        {paragraphs.map((group) => (
          <p className="para" key={group[0]!.id}>
            {group.map((sentence) => (
              <Sentence
                key={sentence.id}
                sentence={sentence}
                marked={marked}
                isLearning={isLearningToken}
                selectedId={
                  word?.token.sentenceId === sentence.id ? word.token.id : null
                }
                asking={sentence.id === asking?.sentenceId}
                onSelect={onSelectToken}
                onHover={onHoverToken}
              />
            ))}
          </p>
        ))}
      </div>


      {asking ? (
        <AskDialog
          key={asking.sentenceId}
          target={asking}
          onClose={() => setAsking(null)}
        />
      ) : word ? (
        <WordCard
          token={word.token}
          sentence={article.sentences.find((s) => s.id === word.token.sentenceId)}
          onConfirmName={offline ? undefined : onConfirmName}
          senses={
            word.token.entryId ? (article.senses[word.token.entryId] ?? []) : []
          }
          learning={learning.has(groupKey(word.token))}
          onToggleLearning={() => onToggleLearning(word.token)}
          onMarkKnown={() => onMarkKnown(word.token)}
          rect={word.rect}
          onClose={() => setWord(null)}
          onPointerEnter={hold}
          onPointerLeave={() => {
            closeTimer.current = setTimeout(() => setWord(null), HOVER_GRACE_MS);
          }}
        />
      ) : null}

      {undoToast ? (
        <div className="known-toast" role="status" aria-live="polite">
          <span className="known-toast-text">
            已將「<span lang="ja">{undoToast.lemma}</span>」標為熟知並隱藏底線
          </span>
          <button type="button" onClick={onUndoKnown}>
            復原
          </button>
        </div>
      ) : offlineNotice ? (
        <div className="known-toast" role="status" aria-live="polite">
          <span className="known-toast-text">{offlineNotice}</span>
        </div>
      ) : null}
    </>
  );
}

const Sentence = memo(function Sentence({
  sentence,
  marked,
  isLearning,
  selectedId,
  asking,
  onSelect,
  onHover,
}: {
  sentence: ArticleSentence;
  marked: (token: ArticleToken) => boolean;
  isLearning: (token: ArticleToken) => boolean;
  selectedId: string | null;
  /** The Q&A card is open on this sentence. */
  asking: boolean;
  onSelect: (token: ArticleToken, element: HTMLElement) => void;
  onHover: (token: ArticleToken | null, element: HTMLElement) => void;
}) {
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  const { inside, across } = placeRuby(sentence);

  const tokenSpan = (token: ArticleToken, bare: boolean) => (
    <TokenSpan
      key={token.id}
      token={token}
      marked={marked(token)}
      learning={isLearning(token)}
      selected={token.id === selectedId}
      bookRuby={inside.get(token.id)}
      bare={bare}
      onSelect={onSelect}
      onHover={onHover}
    />
  );

  for (let index = 0; index < sentence.tokens.length; index++) {
    const token = sentence.tokens[index]!;
    // Whitespace between tokens is not stored as a token, so it is read back
    // out of the sentence text. This also means any character the analyzer
    // skipped still reaches the page.
    if (token.charStart > cursor) {
      parts.push(
        <span key={`gap-${cursor}`}>
          {sentence.text.slice(cursor, token.charStart)}
        </span>,
      );
    }

    // A book ruby over several tokens -- a name the analyzer split, 千|遥 under
    // ちはる -- is one <ruby> around all of them, each drawing no reading of its
    // own. The tokens stay separate targets inside it.
    const group = across.get(token.id);
    if (group) {
      const members = sentence.tokens.slice(index, index + group.count);
      parts.push(
        <ruby key={`ruby-${token.id}`}>
          {members.map((member) => tokenSpan(member, true))}
          <rt>{group.reading}</rt>
        </ruby>,
      );
      index += group.count - 1;
      cursor = members[members.length - 1]!.charEnd;
      continue;
    }

    parts.push(tokenSpan(token, false));
    cursor = token.charEnd;
  }

  if (cursor < sentence.text.length) {
    parts.push(<span key="gap-tail">{sentence.text.slice(cursor)}</span>);
  }

  return (
    <span
      // Anchor target for Dictionary occurrence links.
      id={`sentence-${sentence.id}`}
      className={[
        'sentence',
        sentence.needsReview ? 'review' : '',
        asking ? 'asking' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-sentence-id={sentence.id}
    >
      {parts}
    </span>
  );
});

/**
 * Assigns a sentence's book ruby to the tokens it annotates: `inside` a single
 * token, rebased to its surface, or `across` a run of whole tokens, keyed on the
 * first. A ruby whose ends fall inside different tokens fits neither and is not
 * drawn; the analyzer's furigana stands there.
 */
function placeRuby(sentence: ArticleSentence): {
  inside: Map<string, RubySpan[]>;
  across: Map<string, { count: number; reading: string }>;
} {
  const inside = new Map<string, RubySpan[]>();
  const across = new Map<string, { count: number; reading: string }>();
  const tokens = sentence.tokens;

  for (const span of sentence.ruby ?? []) {
    const first = tokens.findIndex((t) => t.charStart <= span.start && span.start < t.charEnd);
    if (first === -1) continue;
    const token = tokens[first]!;
    if (span.end <= token.charEnd) {
      const list = inside.get(token.id) ?? [];
      list.push({ ...span, start: span.start - token.charStart, end: span.end - token.charStart });
      inside.set(token.id, list);
      continue;
    }
    const last = tokens.findIndex((t) => t.charEnd === span.end);
    if (token.charStart === span.start && last > first && !across.has(token.id)) {
      across.set(token.id, { count: last - first + 1, reading: span.reading });
    }
  }
  return { inside, across };
}
