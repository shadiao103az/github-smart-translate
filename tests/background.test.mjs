import test from 'node:test';
import assert from 'node:assert/strict';

import { handleMessage, translateTexts } from '../src/background.mjs';
import { DEFAULT_SETTINGS } from '../src/lib/settings.mjs';
import { TranslateError } from '../src/lib/errors.mjs';

function microsoftPayload(translations) {
  return translations.map((text) => ({ translations: [{ text }] }));
}

function fakeResponse(payload, { status = 200, ok = status >= 200 && status < 300 } = {}) {
  return { ok, status, json: async () => payload };
}

const FAST = { attempts: 1, retryBaseDelayMs: 0, sleepImpl: async () => {} };

test('translateTexts rejects empty, malformed and oversized batches before any provider call', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error('must not be called'); };
  const invalid = [
    undefined,
    null,
    [],
    'Hello',
    { 0: 'Hello', length: 1 },
    Array.from({ length: 501 }, () => 'a'),
    [123],
    ['valid', null],
    ['valid', { text: 'Hello' }],
    ['   ', 'valid'],
    ['\n\t'],
    ['x'.repeat(240_001)],
    ['x'.repeat(200_000), 'y'.repeat(40_001)],
  ];
  for (const texts of invalid) {
    await assert.rejects(
      translateTexts(texts, { ...DEFAULT_SETTINGS }, { bypassCache: true, providerOptions: { ...FAST, fetchImpl } }),
      (error) => error instanceof TranslateError && error.code === 'INVALID_REQUEST' && error.retryable === false,
    );
  }
  assert.equal(called, false);
});

test('translateTexts sends only unique strings and restores original order with duplicates', async () => {
  const requests = [];
  const result = await translateTexts(
    ['Hello', 'World', 'Hello', 'Repeated label', 'World', 'Hello'],
    { provider: 'free', targetLang: 'zh-CN', displayMode: 'smart', autoTranslate: true },
    {
      bypassCache: true,
      providerOptions: {
        ...FAST,
        fetchImpl: async (url, options) => {
          assert.ok(url.startsWith('https://edge.microsoft.com/translate/translatetext'));
          const texts = JSON.parse(options.body);
          requests.push(texts);
          return fakeResponse(microsoftPayload(texts.map((text) => `译文:${text}`)));
        },
      },
    },
  );
  assert.deepEqual(requests, [['Hello', 'World', 'Repeated label']]);
  assert.deepEqual(result, ['译文:Hello', '译文:World', '译文:Hello', '译文:Repeated label', '译文:World', '译文:Hello']);
});

test('translateTexts forwards provider options and reports a successful free fallback', async () => {
  const urls = [];
  const fallbackErrors = [];
  let sleeps = 0;
  const result = await translateTexts(['Hello', 'World'], {
    provider: 'free', targetLang: 'ja', autoTranslate: false, deepseekApiKey: '',
  }, {
    bypassCache: true,
    onFallback: (error) => fallbackErrors.push(error),
    providerOptions: {
      attempts: 1,
      retryBaseDelayMs: 17,
      sleepImpl: async () => { sleeps += 1; },
      fetchImpl: async (url) => {
        urls.push(url);
        if (url.startsWith('https://edge.microsoft.com')) return fakeResponse(null, { status: 400, ok: false });
        return fakeResponse({
          responseStatus: 200,
          responseData: { translatedText: url.includes('Hello') ? 'こんにちは' : '世界' },
        });
      },
    },
  });
  assert.deepEqual(result, ['こんにちは', '世界']);
  assert.equal(urls.length, 3);
  assert.equal(sleeps, 0);
  assert.equal(fallbackErrors.length, 1);
  assert.equal(fallbackErrors[0] instanceof TranslateError, true);
  assert.equal(fallbackErrors[0].code, 'HTTP_ERROR');
});

test('translateTexts uses the DeepSeek provider with the stored key and model when selected', async () => {
  const requests = [];
  const result = await translateTexts(['Hello', 'Hello', 'World'], {
    provider: 'deepseek',
    targetLang: 'zh-TW',
    displayMode: 'smart',
    autoTranslate: false,
    deepseekApiKey: '  sk-from-storage  ',
    deepseekModel: 'deepseek-chat',
  }, {
    bypassCache: true,
    providerOptions: {
      ...FAST,
      fetchImpl: async (url, options) => {
        requests.push({ url, options });
        const texts = JSON.parse(JSON.parse(options.body).messages[1].content).texts;
        return fakeResponse({
          choices: [{ message: { content: JSON.stringify({ translations: texts.map((text) => `譯:${text}`) }) } }],
        });
      },
    },
  });
  assert.deepEqual(result, ['譯:Hello', '譯:Hello', '譯:World']);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer sk-from-storage');
  const body = JSON.parse(requests[0].options.body);
  assert.equal(body.model, 'deepseek-chat');
  assert.match(body.messages[0].content, /Traditional Chinese \(繁體中文\)/);
  assert.deepEqual(JSON.parse(body.messages[1].content), { texts: ['Hello', 'World'] });
});

test('translateTexts surfaces a missing DeepSeek key without touching the network', async () => {
  let called = false;
  await assert.rejects(
    translateTexts(['Hello'], { provider: 'deepseek' }, {
      bypassCache: true,
      providerOptions: { ...FAST, fetchImpl: async () => { called = true; } },
    }),
    (error) => error instanceof TranslateError && error.code === 'MISSING_API_KEY',
  );
  assert.equal(called, false);
});

test('translateTexts propagates terminal provider errors as TranslateError', async () => {
  await assert.rejects(
    translateTexts(['Hello'], { provider: 'deepseek', deepseekApiKey: 'sk-bad' }, {
      bypassCache: true,
      providerOptions: {
        ...FAST,
        fetchImpl: async () => fakeResponse(null, { status: 401, ok: false }),
      },
    }),
    (error) => error instanceof TranslateError && error.code === 'INVALID_API_KEY'
      && error.status === 401 && error.retryable === false,
  );
  await assert.rejects(
    translateTexts(['Hello'], { provider: 'free' }, {
      bypassCache: true,
      providerOptions: {
        ...FAST,
        fetchImpl: async () => fakeResponse(null, { status: 400, ok: false }),
      },
    }),
    (error) => error instanceof TranslateError && error.code === 'FREE_UNAVAILABLE'
      && error.retryable === false,
  );
});

test('handleMessage safely rejects unknown or malformed message types', async () => {
  for (const message of [undefined, null, {}, { type: 'GST_NOPE' }, { type: 123 }, { type: '__proto__' }]) {
    const response = await handleMessage(message);
    assert.deepEqual(response, {
      ok: false,
      error: { code: 'UNKNOWN_MESSAGE', message: '未知请求。', status: 0, retryable: false },
    });
  }
});

test('GST_GET_SETTINGS returns sanitized public settings without exposing the API key', async () => {
  const previous = globalThis.chrome;
  let requestedDefaults;
  globalThis.chrome = {
    storage: {
      local: {
        async get(defaults) {
          requestedDefaults = defaults;
          return {
            ...defaults,
            provider: 'deepseek',
            targetLang: 'ko',
            displayMode: 'bilingual',
            autoTranslate: true,
            deepseekApiKey: 'sk-must-not-leak',
            deepseekModel: 'custom-model',
            unknownStoredField: 'ignored',
          };
        },
      },
    },
  };
  try {
    const response = await handleMessage({ type: 'GST_GET_SETTINGS' });
    assert.deepEqual(requestedDefaults, DEFAULT_SETTINGS);
    assert.deepEqual(response, {
      ok: true,
      settings: {
        provider: 'deepseek',
        targetLang: 'ko',
        displayMode: 'bilingual',
        autoTranslate: true,
        deepseekModel: 'custom-model',
      },
    });
    assert.equal(JSON.stringify(response).includes('sk-must-not-leak'), false);
    assert.equal('deepseekApiKey' in response.settings, false);
  } finally {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  }
});
