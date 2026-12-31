import test from 'node:test';
import assert from 'node:assert/strict';

import { TranslateError } from '../src/lib/errors.mjs';
import { fetchWithTimeout, readJsonResponse, sleep, withRetry } from '../src/lib/http.mjs';
import {
  CACHE_DB_NAME,
  CACHE_STORE,
  cacheKey,
  createTranslationCache,
  openCache,
} from '../src/lib/cache.mjs';

function deferredFetch() {
  return (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    }, { once: true });
  });
}

test('fetchWithTimeout returns a successful response and passes the abort signal', async () => {
  const response = { ok: true, status: 200 };
  let seen;
  const result = await fetchWithTimeout(async (url, options) => {
    seen = { url, options };
    return response;
  }, 'https://example.test/translate', { method: 'POST', body: 'x' }, 100);
  assert.equal(result, response);
  assert.equal(seen.url, 'https://example.test/translate');
  assert.equal(seen.options.method, 'POST');
  assert.equal(seen.options.body, 'x');
  assert.equal(seen.options.signal instanceof AbortSignal, true);
  assert.equal(seen.options.signal.aborted, false);
});

test('fetchWithTimeout maps an aborted request to a retryable TIMEOUT', async () => {
  await assert.rejects(
    fetchWithTimeout(deferredFetch(), 'https://example.test', {}, 15),
    (error) => {
      assert.equal(error instanceof TranslateError, true);
      assert.equal(error.code, 'TIMEOUT');
      assert.equal(error.retryable, true);
      assert.equal(error.status, 0);
      assert.match(error.message, /超时/);
      return true;
    },
  );
});

test('fetchWithTimeout maps network failures to a retryable NETWORK error', async () => {
  await assert.rejects(
    fetchWithTimeout(async () => { throw new TypeError('fetch failed'); }, 'https://example.test', {}, 500),
    (error) => error instanceof TranslateError && error.code === 'NETWORK'
      && error.retryable === true && error.cause.message === 'fetch failed',
  );
});

test('fetchWithTimeout passes through an existing TranslateError unchanged', async () => {
  const original = new TranslateError('bad request', { code: 'BAD_REQUEST', status: 400 });
  await assert.rejects(
    fetchWithTimeout(async () => { throw original; }, 'https://example.test', {}, 500),
    (error) => error === original,
  );
});

test('withRetry returns on first success without waiting', async () => {
  const delays = [];
  let calls = 0;
  const value = await withRetry(async (attempt) => {
    calls += 1;
    assert.equal(attempt, 0);
    return 'ok';
  }, { wait: async (ms) => delays.push(ms) });
  assert.equal(value, 'ok');
  assert.equal(calls, 1);
  assert.deepEqual(delays, []);
});

test('withRetry retries retryable errors with exponential backoff', async () => {
  const delays = [];
  let calls = 0;
  const value = await withRetry(async () => {
    calls += 1;
    if (calls < 3) throw new TranslateError('busy', { code: 'RATE_LIMITED', retryable: true });
    return 'recovered';
  }, {
    attempts: 3,
    baseDelayMs: 450,
    wait: async (ms) => { delays.push(ms); },
  });
  assert.equal(value, 'recovered');
  assert.equal(calls, 3);
  assert.deepEqual(delays, [450, 900]);
});

test('withRetry stops after the final attempt and rethrows that error', async () => {
  const delays = [];
  let calls = 0;
  const last = new TranslateError('still busy', { code: 'RATE_LIMITED', retryable: true, status: 429 });
  await assert.rejects(
    withRetry(async () => {
      calls += 1;
      throw calls === 3 ? last : new TranslateError('busy', { retryable: true });
    }, { attempts: 3, baseDelayMs: 10, wait: async (ms) => { delays.push(ms); } }),
    (error) => error === last,
  );
  assert.equal(calls, 3);
  assert.deepEqual(delays, [10, 20]);
});

test('withRetry never retries non-retryable or foreign errors', async () => {
  let calls = 0;
  const fatal = new TranslateError('invalid key', { code: 'INVALID_API_KEY', retryable: false });
  await assert.rejects(withRetry(async () => { calls += 1; throw fatal; }, { wait: async () => {} }), (e) => e === fatal);
  assert.equal(calls, 1);
  const foreign = new TypeError('unexpected');
  calls = 0;
  await assert.rejects(withRetry(async () => { calls += 1; throw foreign; }, { wait: async () => {} }), (e) => e === foreign);
  assert.equal(calls, 1);
});

test('withRetry honors an attempt count of one and zero delay', async () => {
  let calls = 0;
  const delays = [];
  await assert.rejects(
    withRetry(async () => { calls += 1; throw new TranslateError('busy', { retryable: true }); }, {
      attempts: 1, wait: async (ms) => delays.push(ms),
    }),
    (error) => error.retryable === true,
  );
  assert.equal(calls, 1);
  assert.deepEqual(delays, []);
  calls = 0;
  await assert.rejects(
    withRetry(async () => { calls += 1; throw new TranslateError('busy', { retryable: true }); }, {
      attempts: 2, baseDelayMs: 0, wait: async (ms) => delays.push(ms),
    }),
  );
  assert.equal(calls, 2);
  assert.deepEqual(delays, []);
});

test('sleep waits for approximately the requested duration', async () => {
  const started = Date.now();
  await sleep(12);
  assert.ok(Date.now() - started >= 8);
});

test('readJsonResponse returns parsed JSON or a non-retryable BAD_RESPONSE', async () => {
  assert.deepEqual(await readJsonResponse({ status: 200, json: async () => ({ ok: true }) }, 'bad json'), { ok: true });
  await assert.rejects(readJsonResponse({ status: 200, json: async () => { throw new SyntaxError('Unexpected token'); } }, 'bad json'), (error) => {
    assert.equal(error instanceof TranslateError, true);
    assert.equal(error.code, 'BAD_RESPONSE');
    assert.equal(error.message, 'bad json');
    assert.equal(error.status, 200);
    assert.equal(error.retryable, false);
    assert.equal(error.cause.name, 'SyntaxError');
    return true;
  });
});

/** Minimal asynchronous in-memory IndexedDB subset used by the cache. */
class FakeRequest {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
  }
}

class FakeTransaction {
  constructor(db) {
    this.db = db;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this.error = null;
    queueMicrotask(() => this.oncomplete?.());
  }

  objectStore(name) {
    if (name !== CACHE_STORE) throw new Error('unexpected object store');
    const records = this.db.records;
    const later = (request, operation) => {
      queueMicrotask(() => {
        request.result = operation();
        request.onsuccess?.();
      });
      return request;
    };
    return {
      get: (key) => later(new FakeRequest(), () => {
        const value = records.get(key);
        return value === undefined ? undefined : structuredClone(value);
      }),
      getAll: () => later(new FakeRequest(), () => [...records.values()].map((value) => structuredClone(value))),
      put: (value) => {
        records.set(value.key, structuredClone(value));
        return new FakeRequest();
      },
      delete: (key) => {
        records.delete(key);
        return new FakeRequest();
      },
      clear: () => {
        records.clear();
        return new FakeRequest();
      },
    };
  }
}

class FakeDatabase {
  constructor() {
    this.records = new Map();
    this.transactions = [];
  }

  transaction(name, mode) {
    assert.equal(name, CACHE_STORE);
    const transaction = { name, mode };
    this.transactions.push(transaction);
    return new FakeTransaction(this);
  }
}

test('cacheKey separates provider, language and source unambiguously', () => {
  assert.equal(cacheKey('free', 'zh-CN', 'Hello'), 'free\0zh-CN\0Hello');
  assert.notEqual(cacheKey('free', 'zh-CN', 'embedded\0nul'), cacheKey('deepseek', 'zh-CN', 'embedded\0nul'));
  assert.notEqual(cacheKey('free', 'ja', 'x'), cacheKey('free', 'zh-CN', 'x'));
  assert.notEqual(cacheKey('free', 'ja', 'x'), cacheKey('deepseek', 'ja', 'x'));
});

test('translation cache reads, writes, isolates entries, refreshes recency and clears', async () => {
  const db = new FakeDatabase();
  let clock = 100;
  const cache = createTranslationCache(db, { now: () => (clock += 1) });
  assert.deepEqual(await cache.stats(), { entries: 0, chars: 0 });
  assert.equal(await cache.get('free', 'zh-CN', 'missing'), null);
  await cache.setMany('free', 'zh-CN', []);
  assert.deepEqual(await cache.stats(), { entries: 0, chars: 0 });

  await cache.setMany('free', 'zh-CN', [
    { source: 'Hello', translation: '你好' },
    { source: 'World', translation: '世界' },
  ]);
  await cache.setMany('deepseek', 'zh-CN', [{ source: 'Hello', translation: '您好（模型）' }]);
  await cache.setMany('free', 'ja', [{ source: 'Hello', translation: 'こんにちは' }]);
  assert.equal(await cache.get('free', 'zh-CN', 'Hello'), '你好');
  assert.equal(await cache.get('free', 'zh-CN', 'World'), '世界');
  assert.equal(await cache.get('deepseek', 'zh-CN', 'Hello'), '您好（模型）');
  assert.equal(await cache.get('free', 'ja', 'Hello'), 'こんにちは');
  assert.equal(await cache.get('free', 'ja', 'World'), null);
  assert.deepEqual(await cache.stats(), { entries: 4, chars: 7 + 7 + 11 + 10 });
  assert.equal(db.records.get(cacheKey('free', 'zh-CN', 'Hello')).lastAccess > 100, true);

  // Overwrite one record and make sure accounting reflects the new value.
  await cache.setMany('free', 'zh-CN', [{ source: 'Hello', translation: '哈喽' }]);
  assert.equal(await cache.get('free', 'zh-CN', 'Hello'), '哈喽');
  assert.equal((await cache.stats()).entries, 4);

  await cache.clear();
  assert.deepEqual(await cache.stats(), { entries: 0, chars: 0 });
  assert.equal(await cache.get('free', 'zh-CN', 'Hello'), null);
});

test('translation cache prunes least-recently-used entries to its entry budget', async () => {
  const db = new FakeDatabase();
  let clock = 1000;
  const cache = createTranslationCache(db, { maxEntries: 10, maxChars: 1_000_000, now: () => (clock += 10) });
  const entries = Array.from({ length: 10 }, (_, index) => ({ source: `source-${index}`, translation: `译文-${index}` }));
  await cache.setMany('free', 'zh-CN', entries);
  assert.equal(await cache.prune(), 0);

  // The 11th record takes the cache over budget. Record 0 is then touched so
  // it is retained; records 1, 2 and 3 become the oldest and are evicted.
  await cache.setMany('free', 'zh-CN', [{ source: 'source-10', translation: '译文-10' }]);
  clock = 5000;
  assert.equal(await cache.get('free', 'zh-CN', 'source-0'), '译文-0');
  assert.equal(await cache.prune(), 3);
  assert.deepEqual((await cache.stats()).entries, 8);
  assert.equal(await cache.get('free', 'zh-CN', 'source-0'), '译文-0');
  assert.equal(await cache.get('free', 'zh-CN', 'source-1'), null);
  assert.equal(await cache.get('free', 'zh-CN', 'source-2'), null);
  assert.equal(await cache.get('free', 'zh-CN', 'source-3'), null);
  for (let index = 4; index <= 10; index += 1) {
    assert.equal(await cache.get('free', 'zh-CN', `source-${index}`), `译文-${index}`);
  }
  assert.equal(await cache.prune(), 0);
});

test('translation cache prunes least-recently-used entries to its character budget', async () => {
  const db = new FakeDatabase();
  let clock = 0;
  // Each record is 10 + 10 = 20 chars. Budget 100, target 85, so one eviction is required.
  const cache = createTranslationCache(db, { maxEntries: 100, maxChars: 100, now: () => (clock += 1) });
  const entries = Array.from({ length: 5 }, (_, index) => ({
    source: `source-${String(index).padStart(4, '0')}`, // 11 chars
    translation: `译文-${String(index).padStart(4, '0')}`, // 7 chars
  }));
  await cache.setMany('free', 'zh-CN', entries);
  assert.deepEqual(await cache.stats(), { entries: 5, chars: 90 });
  assert.equal(await cache.prune(), 0);
  const sixth = { source: 'source-0005', translation: '译文-0005' };
  await cache.setMany('free', 'zh-CN', [sixth]);
  assert.deepEqual(await cache.stats(), { entries: 6, chars: 108 });
  assert.equal(await cache.prune(), 2);
  const stats = await cache.stats();
  assert.equal(stats.entries, 4);
  assert.ok(stats.chars <= 85);
  assert.equal(await cache.get('free', 'zh-CN', 'source-0000'), null);
  assert.equal(await cache.get('free', 'zh-CN', 'source-0001'), null);
  assert.equal(await cache.get('free', 'zh-CN', 'source-0002'), '译文-0002');
  assert.equal(await cache.get('free', 'zh-CN', 'source-0005'), '译文-0005');
});

test('openCache rejects when IndexedDB is unavailable or open fails', async () => {
  await assert.rejects(openCache(null), /IndexedDB is unavailable/);
  const request = {};
  const failing = {
    open(name, version) {
      assert.equal(name, CACHE_DB_NAME);
      assert.equal(version, 1);
      queueMicrotask(() => {
        request.error = new Error('storage blocked');
        request.onerror();
      });
      return request;
    },
  };
  await assert.rejects(openCache(failing), /storage blocked/);
});

test('openCache creates the object store on first use', async () => {
  const request = {};
  const db = {
    objectStoreNames: { contains: () => false },
    created: [],
    createObjectStore(name, options) { this.created.push({ name, options }); },
  };
  const idb = {
    open() {
      queueMicrotask(() => {
        request.result = db;
        request.onupgradeneeded();
        request.onsuccess();
      });
      return request;
    },
  };
  assert.equal(await openCache(idb), db);
  assert.deepEqual(db.created, [{ name: CACHE_STORE, options: { keyPath: 'key' } }]);
});
