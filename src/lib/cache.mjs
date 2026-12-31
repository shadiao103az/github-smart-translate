/**
 * Persistent translation cache backed by IndexedDB in the extension service
 * worker. The database is private to the extension origin.
 */
export const CACHE_DB_NAME = 'github-smart-translate-cache';
export const CACHE_STORE = 'translations';

export function cacheKey(provider, targetLang, source) {
  return `${provider}\u0000${targetLang}\u0000${source}`;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('IndexedDB transaction failed'));
    transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction aborted'));
  });
}

export function openCache(idb = globalThis.indexedDB) {
  if (!idb) return Promise.reject(new Error('IndexedDB is unavailable'));
  return new Promise((resolve, reject) => {
    const request = idb.open(CACHE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CACHE_STORE)) {
        db.createObjectStore(CACHE_STORE, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Unable to open translation cache'));
    request.onblocked = () => reject(new Error('Translation cache is blocked'));
  });
}

export function createTranslationCache(db, options = {}) {
  const maxEntries = options.maxEntries || 3000;
  const maxChars = options.maxChars || 4_000_000;
  const now = options.now || (() => Date.now());

  async function readAll() {
    const tx = db.transaction(CACHE_STORE, 'readonly');
    return requestResult(tx.objectStore(CACHE_STORE).getAll());
  }

  return {
    async get(provider, targetLang, source) {
      const tx = db.transaction(CACHE_STORE, 'readonly');
      const record = await requestResult(tx.objectStore(CACHE_STORE).get(cacheKey(provider, targetLang, source)));
      if (!record || typeof record.translation !== 'string') return null;
      // Refresh recency for LRU eviction without blocking the caller on errors.
      try {
        const touch = db.transaction(CACHE_STORE, 'readwrite');
        touch.objectStore(CACHE_STORE).put({ ...record, lastAccess: now() });
        await transactionDone(touch);
      } catch {
        // A read-only or failing cache must never break translation.
      }
      return record.translation;
    },

    async setMany(provider, targetLang, entries) {
      if (!entries.length) return;
      const tx = db.transaction(CACHE_STORE, 'readwrite');
      const store = tx.objectStore(CACHE_STORE);
      const timestamp = now();
      for (const { source, translation } of entries) {
        const record = {
          key: cacheKey(provider, targetLang, source),
          provider,
          targetLang,
          translation,
          chars: source.length + translation.length,
          createdAt: timestamp,
          lastAccess: timestamp,
        };
        store.put(record);
      }
      await transactionDone(tx);
    },

    async prune() {
      const records = await readAll();
      let totalChars = records.reduce((sum, record) => sum + (record.chars || 0), 0);
      if (records.length <= maxEntries && totalChars <= maxChars) return 0;
      records.sort((a, b) => (a.lastAccess || 0) - (b.lastAccess || 0));
      const targetEntries = Math.floor(maxEntries * 0.85);
      const targetChars = Math.floor(maxChars * 0.85);
      const victims = [];
      let remainingEntries = records.length;
      for (const record of records) {
        if (remainingEntries <= targetEntries && totalChars <= targetChars) break;
        victims.push(record.key);
        remainingEntries -= 1;
        totalChars -= record.chars || 0;
      }
      if (!victims.length) return 0;
      const tx = db.transaction(CACHE_STORE, 'readwrite');
      const store = tx.objectStore(CACHE_STORE);
      for (const key of victims) store.delete(key);
      await transactionDone(tx);
      return victims.length;
    },

    async clear() {
      const tx = db.transaction(CACHE_STORE, 'readwrite');
      tx.objectStore(CACHE_STORE).clear();
      await transactionDone(tx);
    },

    async stats() {
      const records = await readAll();
      return {
        entries: records.length,
        chars: records.reduce((sum, record) => sum + (record.chars || 0), 0),
      };
    },
  };
}
