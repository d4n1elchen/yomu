import type { Article } from '../article.ts';

/**
 * Downloaded chapters, in IndexedDB.
 *
 * **Data here, shell in the Cache API.** The service worker caches the app's
 * HTML and JavaScript; this holds the chapters. Keeping them apart is what makes
 * a redeploy safe: the shell is replaced wholesale with the new build, while
 * what you downloaded is untouched and build-independent. Caching rendered pages
 * instead would tie your library to the chunk filenames of whichever build
 * happened to be live, and go stale without saying so.
 *
 * Nothing is fetched to save a chapter. The reader is a client component and
 * already holds the whole `Article` -- sentences, tokens, readings, every sense
 * for every word, the 生詞 keys -- so downloading is a copy from memory to disk.
 */

const DB_NAME = 'yomu-offline';
const DB_VERSION = 1;

/** Full payloads, keyed by section. Large: a novel chapter runs to megabytes. */
const CHAPTERS = 'chapters';

/**
 * The same chapters, without their payloads.
 *
 * A separate store rather than a projection, because IndexedDB hands back whole
 * records: listing sixteen downloaded chapters would otherwise mean
 * deserializing sixteen full articles to read sixteen titles.
 */
const SUMMARIES = 'summaries';

export interface OfflineChapter {
  sectionId: string;
  workId: string;
  workTitle: string;
  sectionTitle: string | null;
  author: string | null;
  sentenceCount: number;
  vocabCount: number;
  savedAt: number;
  /**
   * Where you were in the downloaded copy. Kept here rather than in the stored
   * article so that recording it, which happens on every settled scroll, rewrites
   * a few hundred bytes instead of a chapter's worth of megabytes.
   */
  progressSentenceId?: string | null;
}

interface StoredChapter extends OfflineChapter {
  article: Article;
}

function request<T>(source: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    source.onsuccess = () => resolve(source.result);
    source.onerror = () => reject(source.error);
  });
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(DB_NAME, DB_VERSION);
    opening.onupgradeneeded = () => {
      const db = opening.result;
      if (!db.objectStoreNames.contains(CHAPTERS)) {
        db.createObjectStore(CHAPTERS, { keyPath: 'sectionId' });
      }
      if (!db.objectStoreNames.contains(SUMMARIES)) {
        db.createObjectStore(SUMMARIES, { keyPath: 'sectionId' });
      }
    };
    opening.onblocked = () => {
      reject(new Error('IndexedDB 被另一個分頁鎖住，請關閉其他分頁後再試。'));
    };
    opening.onsuccess = () => {
      const db = opening.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    opening.onerror = () => reject(opening.error);
  });
}

function commit(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 交易被中止。'));
  });
}

async function withTx<T>(
  stores: string | string[],
  mode: IDBTransactionMode,
  run: (tx: IDBTransaction) => T | Promise<T>,
): Promise<T> {
  const db = await open();
  try {
    const tx = db.transaction(stores, mode);
    const done = commit(tx);
    const result = await run(tx);
    await done;
    return result;
  } finally {
    db.close();
  }
}

export function isSupported(): boolean {
  return typeof indexedDB !== 'undefined';
}

let persistRequested = false;

export async function saveChapter(article: Article): Promise<OfflineChapter> {
  // Asked once, on the first download. Without it a browser under disk pressure
  // may evict the whole database, and a downloaded novel is exactly the thing
  // you would not want silently discarded.
  if (!persistRequested) {
    persistRequested = true;
    await navigator.storage?.persist?.().catch(() => false);
  }

  const summary: OfflineChapter = {
    sectionId: article.sectionId,
    workId: article.workId,
    workTitle: article.workTitle,
    sectionTitle: article.sectionTitle,
    author: article.author,
    sentenceCount: article.sentences.length,
    vocabCount: article.vocabCount,
    savedAt: Date.now(),
    progressSentenceId: article.progressSentenceId ?? null,
  };

  await withTx([CHAPTERS, SUMMARIES], 'readwrite', (tx) => {
    tx.objectStore(CHAPTERS).put({ ...summary, article } satisfies StoredChapter);
    tx.objectStore(SUMMARIES).put(summary);
  });
  return summary;
}

export async function loadChapter(sectionId: string): Promise<Article | null> {
  const [stored, summary] = await withTx([CHAPTERS, SUMMARIES], 'readonly', (tx) =>
    Promise.all([
      request<StoredChapter | undefined>(tx.objectStore(CHAPTERS).get(sectionId)),
      request<OfflineChapter | undefined>(tx.objectStore(SUMMARIES).get(sectionId)),
    ]),
  );
  if (!stored) return null;
  // The copy's own position is where you were when you downloaded it; the
  // summary's is where you have read to since, on or off the network.
  return {
    ...stored.article,
    progressSentenceId:
      summary?.progressSentenceId ?? stored.article.progressSentenceId ?? null,
  };
}

/**
 * Records a reading position on a downloaded chapter, and does nothing for one
 * that is not downloaded. Called on every save, online or not, so that a copy
 * read on the train resumes where you stopped rather than where you downloaded
 * it -- the server cannot be told while there is no network.
 *
 * The write happens inside the `get`'s success callback, not after awaiting it:
 * awaiting a request mid-transaction is the standard way to have IndexedDB
 * auto-commit it out from under you.
 */
export async function rememberProgress(
  sectionId: string,
  sentenceId: string,
): Promise<void> {
  await withTx(SUMMARIES, 'readwrite', (tx) => {
    const store = tx.objectStore(SUMMARIES);
    const lookup = store.get(sectionId);
    lookup.onsuccess = () => {
      const summary = lookup.result as OfflineChapter | undefined;
      if (summary) store.put({ ...summary, progressSentenceId: sentenceId });
    };
  });
}

/** Newest first, which is the order you would look for something you just saved. */
export async function listChapters(): Promise<OfflineChapter[]> {
  const all = await withTx(SUMMARIES, 'readonly', (tx) =>
    request<OfflineChapter[]>(tx.objectStore(SUMMARIES).getAll()),
  );
  return all.sort((a, b) => b.savedAt - a.savedAt);
}

export async function storedIds(): Promise<Set<string>> {
  const keys = await withTx(SUMMARIES, 'readonly', (tx) =>
    request<IDBValidKey[]>(tx.objectStore(SUMMARIES).getAllKeys()),
  );
  return new Set(keys.map(String));
}

/**
 * Forgets every downloaded chapter belonging to a work.
 *
 * Called when that work is deleted, by the browser doing the deleting. The
 * server cannot reach IndexedDB, so this is the one moment a device knows both
 * that the article is gone and which of its downloads went with it. Other
 * devices keep their copies until someone builds the reconciliation the plan
 * describes; a stale download is untidy rather than broken, and still reads.
 *
 * The read runs in its own transaction and the deletes in another. Awaiting a
 * request inside a live transaction is the standard way to have IndexedDB
 * auto-commit it out from under you.
 */
export async function deleteWorkChapters(workId: string): Promise<number> {
  const mine = (await listChapters()).filter((c) => c.workId === workId);
  if (mine.length === 0) return 0;

  await withTx([CHAPTERS, SUMMARIES], 'readwrite', (tx) => {
    for (const chapter of mine) {
      tx.objectStore(CHAPTERS).delete(chapter.sectionId);
      tx.objectStore(SUMMARIES).delete(chapter.sectionId);
    }
  });
  return mine.length;
}

export async function deleteChapter(sectionId: string): Promise<void> {
  await withTx([CHAPTERS, SUMMARIES], 'readwrite', (tx) => {
    tx.objectStore(CHAPTERS).delete(sectionId);
    tx.objectStore(SUMMARIES).delete(sectionId);
  });
}
