import test from 'node:test';
import assert from 'node:assert/strict';

import { TranslateError } from '../src/lib/errors.mjs';
import {
  DEEPSEEK_CHAT_URL,
  translateWithDeepSeek,
} from '../src/providers/deepseek.mjs';
import {
  MICROSOFT_TRANSLATE_URL,
  MYMEMORY_URL,
  translateFree,
  translateWithMicrosoft,
  translateWithMyMemory,
} from '../src/providers/free.mjs';

function fakeResponse(payload, { status = 200, ok = status >= 200 && status < 300, jsonError } = {}) {
  return {
    ok,
    status,
    async json() {
      if (jsonError) throw jsonError;
      return payload;
    },
  };
}

function microsoftPayload(translations) {
  return translations.map((text) => ({ translations: [{ text }] }));
}

function completion(content, options) {
  return fakeResponse({ choices: [{ message: { content } }] }, options);
}

function providerOptions(overrides = {}) {
  return { attempts: 1, retryBaseDelayMs: 0, sleepImpl: async () => {}, ...overrides };
}

// ---------------------------------------------------------------------------
// Microsoft Edge free translation endpoint
// ---------------------------------------------------------------------------

test('Microsoft request escapes markup, decodes entities and normalizes translations', async () => {
  const calls = [];
  const result = await translateWithMicrosoft(['Hello <world> & [[0]]'], 'zh-CN', providerOptions({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return fakeResponse(microsoftPayload([' 你好 &lt;世界&gt; &amp; [[0]] \r\n']));
    },
  }));
  assert.deepEqual(result, ['你好 <世界> & [[0]]']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${MICROSOFT_TRANSLATE_URL}?from=&to=zh-Hans&isEnterpriseClient=false`);
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(calls[0].options.body, JSON.stringify(['Hello &lt;world&gt; &amp; [[0]]']));
  assert.equal(calls[0].options.signal instanceof AbortSignal, true);
});

test('Microsoft uses the target-specific language code for Japanese', async () => {
  let requestedUrl;
  const result = await translateWithMicrosoft(['Hello'], 'ja', providerOptions({
    fetchImpl: async (url) => {
      requestedUrl = url;
      return fakeResponse(microsoftPayload(['こんにちは']));
    },
  }));
  assert.deepEqual(result, ['こんにちは']);
  assert.equal(new URL(requestedUrl).searchParams.get('to'), 'ja');
});

test('Microsoft bounds each request to 20 strings and preserves result order', async () => {
  const requests = [];
  const inputs = Array.from({ length: 45 }, (_, index) => `item ${index}`);
  const result = await translateWithMicrosoft(inputs, 'zh-CN', providerOptions({
    fetchImpl: async (_url, options) => {
      const texts = JSON.parse(options.body);
      requests.push(texts);
      return fakeResponse(microsoftPayload(texts.map((text) => `译文 ${text}`)));
    },
  }));
  assert.deepEqual(requests.map((group) => group.length), [20, 20, 5]);
  assert.deepEqual(result, inputs.map((text) => `译文 ${text}`));
});

test('Microsoft bounds each request by character count while keeping long strings intact', async () => {
  const requests = [];
  const inputs = ['a'.repeat(2000), 'b'.repeat(2000), 'c', 'd'.repeat(5000), 'e'];
  const result = await translateWithMicrosoft(inputs, 'zh-CN', providerOptions({
    fetchImpl: async (_url, options) => {
      const texts = JSON.parse(options.body);
      requests.push(texts);
      return fakeResponse(microsoftPayload(texts.map((text) => `译${text}`)));
    },
  }));
  assert.deepEqual(requests.map((group) => group.map((text) => text.length)), [[2000], [2000, 1], [5000], [1]]);
  assert.deepEqual(result, inputs.map((text) => `译${text}`));
});

test('Microsoft retries HTTP 429 with exponential backoff and defaults to a 450 ms base delay', async () => {
  let calls = 0;
  const delays = [];
  const result = await translateWithMicrosoft(['Hello'], 'zh-CN', {
    sleepImpl: async (ms) => { delays.push(ms); },
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? fakeResponse(null, { status: 429, ok: false })
        : fakeResponse(microsoftPayload(['你好']));
    },
  });
  assert.deepEqual(result, ['你好']);
  assert.equal(calls, 2);
  assert.deepEqual(delays, [450]);
});

test('Microsoft surfaces rate limits, server failures and client errors with retry semantics', async () => {
  const cases = [
    { status: 429, code: 'RATE_LIMITED', retryable: true, calls: 2, delays: [] },
    { status: 503, code: 'SERVICE_UNAVAILABLE', retryable: true, calls: 2, delays: [] },
    { status: 400, code: 'HTTP_ERROR', retryable: false, calls: 1, delays: [] },
    { status: 403, code: 'HTTP_ERROR', retryable: false, calls: 1, delays: [] },
  ];
  for (const item of cases) {
    const delays = [];
    let calls = 0;
    await assert.rejects(
      translateWithMicrosoft(['Hello'], 'zh-CN', {
        attempts: 2,
        retryBaseDelayMs: 0,
        sleepImpl: async (ms) => { delays.push(ms); },
        fetchImpl: async () => {
          calls += 1;
          return fakeResponse(null, { status: item.status, ok: false });
        },
      }),
      (error) => {
        assert.equal(error instanceof TranslateError, true);
        assert.equal(error.code, item.code);
        assert.equal(error.status, item.status);
        assert.equal(error.retryable, item.retryable);
        assert.ok(error.message.length > 0);
        return true;
      },
    );
    assert.equal(calls, item.calls, `calls for HTTP ${item.status}`);
    assert.deepEqual(delays, item.delays, `delays for HTTP ${item.status}`);
  }
});

test('Microsoft rejects malformed responses and unusable translations without retrying', async () => {
  const cases = [
    { response: fakeResponse(null, { jsonError: new SyntaxError('bad json') }), code: 'BAD_RESPONSE' },
    { response: fakeResponse({}), code: 'BAD_RESPONSE' },
    { response: fakeResponse(microsoftPayload(['one', 'two'])), code: 'BAD_RESPONSE' },
    { response: fakeResponse([{ translations: [] }]), code: 'BAD_RESPONSE' },
    { response: fakeResponse([{ translations: [{ text: 123 }] }]), code: 'BAD_RESPONSE' },
    { response: fakeResponse(microsoftPayload(['   '])), code: 'BAD_TRANSLATION' },
    { response: fakeResponse(microsoftPayload(['没有占位符'])), code: 'BAD_TRANSLATION' },
  ];
  for (const item of cases) {
    let calls = 0;
    await assert.rejects(
      translateWithMicrosoft(['Keep [[0]]'], 'zh-CN', providerOptions({
        fetchImpl: async () => { calls += 1; return item.response; },
      })),
      (error) => {
        assert.equal(error instanceof TranslateError, true);
        assert.equal(error.code, item.code);
        assert.equal(error.retryable, false);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});

test('Microsoft wraps network errors as retryable NETWORK and retries the request', async () => {
  const delays = [];
  let calls = 0;
  await assert.rejects(
    translateWithMicrosoft(['Hello'], 'zh-CN', {
      attempts: 2,
      retryBaseDelayMs: 500,
      sleepImpl: async (ms) => { delays.push(ms); },
      fetchImpl: async () => { calls += 1; throw new TypeError('offline'); },
    }),
    (error) => error instanceof TranslateError && error.code === 'NETWORK' && error.retryable === true,
  );
  assert.equal(calls, 2);
  assert.deepEqual(delays, [500]);
});

// ---------------------------------------------------------------------------
// MyMemory fallback
// ---------------------------------------------------------------------------

test('MyMemory sends an encoded GET request and decodes HTML entities', async () => {
  const calls = [];
  const result = await translateWithMyMemory(['Hello world'], 'zh-CN', providerOptions({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return fakeResponse({ responseStatus: 200, responseData: { translatedText: '你好 &amp; 世界' } });
    },
  }));
  assert.deepEqual(result, ['你好 & 世界']);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(`${url.origin}${url.pathname}`, MYMEMORY_URL);
  assert.equal(url.searchParams.get('q'), 'Hello world');
  assert.equal(url.searchParams.get('langpair'), 'en|zh-CN');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.signal instanceof AbortSignal, true);
});

test('MyMemory splits long text by UTF-8 bytes and joins Korean pieces with a space', async () => {
  const queries = [];
  const original = 'word '.repeat(140).trim();
  const result = await translateWithMyMemory([original], 'ko', providerOptions({
    fetchImpl: async (url) => {
      const q = new URL(url).searchParams.get('q');
      queries.push(q);
      assert.equal(new URL(url).searchParams.get('langpair'), 'en|ko-KR');
      return fakeResponse({ responseStatus: 200, responseData: { translatedText: q } });
    },
  }));
  assert.ok(queries.length > 1);
  for (const query of queries) {
    assert.ok(new TextEncoder().encode(query).length <= 450);
    assert.equal(query, query.trim());
  }
  assert.equal(result[0], original);
});

test('MyMemory splits multilingual text by bytes and joins Chinese pieces without spaces', async () => {
  const queries = [];
  const original = '中文内容没有空格'.repeat(28);
  const result = await translateWithMyMemory([original], 'ja', providerOptions({
    fetchImpl: async (url) => {
      const q = new URL(url).searchParams.get('q');
      queries.push(q);
      return fakeResponse({ responseStatus: 200, responseData: { translatedText: '訳'.repeat(q.length) } });
    },
  }));
  assert.ok(queries.length > 1);
  for (const query of queries) assert.ok(new TextEncoder().encode(query).length <= 450);
  assert.equal(result[0], queries.map((query) => '訳'.repeat(query.length)).join(''));
  assert.equal(result[0], '訳'.repeat(original.length));
});

test('MyMemory splits exceptionally long unbroken emoji runs without corrupting code points', async () => {
  const original = '😀'.repeat(130); // 520 UTF-8 bytes
  const queries = [];
  const result = await translateWithMyMemory([original], 'ko', providerOptions({
    fetchImpl: async (url) => {
      const q = new URL(url).searchParams.get('q');
      queries.push(q);
      return fakeResponse({ responseStatus: 200, responseData: { translatedText: q } });
    },
  }));
  assert.ok(queries.length > 1);
  assert.equal(queries.join(''), original);
  assert.equal(result[0], queries.join(' '));
  for (const query of queries) {
    assert.ok(new TextEncoder().encode(query).length <= 450);
    assert.equal(query.includes('\uD83D\uDE00'), true);
  }
  assert.equal(queries.every((q) => !q.includes('\uFFFD')), true);
});

test('MyMemory keeps placeholders across long text and reports lost tokens', async () => {
  const original = `${'documentation '.repeat(32)}uses [[0]] and [[1]] tokens.`;
  const echoed = await translateWithMyMemory([original], 'ko', providerOptions({
    fetchImpl: async (url) => {
      const q = new URL(url).searchParams.get('q');
      return fakeResponse({ responseStatus: 200, responseData: { translatedText: q } });
    },
  }));
  assert.equal(echoed[0], original);
  await assert.rejects(
    translateWithMyMemory(['Keep [[0]]'], 'zh-CN', providerOptions({
      fetchImpl: async () => fakeResponse({ responseStatus: 200, responseData: { translatedText: '丢失占位符' } }),
    })),
    (error) => error.code === 'BAD_TRANSLATION' && error.retryable === false,
  );
});

test('MyMemory maps quota responses to a non-retryable QUOTA_EXCEEDED error', async () => {
  const payloads = [
    { responseStatus: 429, responseData: { translatedText: '' } },
    { responseStatus: 200, responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY.' } },
    { responseStatus: 200, responseData: { translatedText: 'USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY' } },
    { responseStatus: 200, quotaFinished: true, responseData: { translatedText: '你好' } },
  ];
  for (const payload of payloads) {
    let calls = 0;
    await assert.rejects(
      translateWithMyMemory(['Hello'], 'zh-CN', providerOptions({
        fetchImpl: async () => { calls += 1; return fakeResponse(payload); },
      })),
      (error) => error instanceof TranslateError && error.code === 'QUOTA_EXCEEDED' && error.retryable === false,
    );
    assert.equal(calls, 1);
  }
});

test('MyMemory maps HTTP and payload failures accurately and does not retry internally', async () => {
  const cases = [
    {
      response: fakeResponse(null, { status: 429, ok: false }),
      code: 'QUOTA_EXCEEDED', status: 429, retryable: false,
    },
    {
      response: fakeResponse(null, { status: 503, ok: false }),
      code: 'SERVICE_UNAVAILABLE', status: 503, retryable: true,
    },
    {
      response: fakeResponse(null, { status: 400, ok: false }),
      code: 'SERVICE_UNAVAILABLE', status: 400, retryable: false,
    },
    {
      response: fakeResponse({ responseStatus: 403, responseDetails: 'QUERY LENGTH LIMIT EXCEEDED', responseData: {} }),
      code: 'BAD_REQUEST', status: 403, retryable: false,
    },
    {
      response: fakeResponse({ responseStatus: 500, responseDetails: 'busy', responseData: {} }),
      code: 'SERVICE_UNAVAILABLE', status: 500, retryable: true,
    },
    {
      response: fakeResponse({ responseStatus: 200, responseData: { translatedText: '   ' } }),
      code: 'SERVICE_UNAVAILABLE', status: 200, retryable: false,
    },
    {
      response: fakeResponse(null, { jsonError: new SyntaxError('bad json') }),
      code: 'BAD_RESPONSE', status: undefined, retryable: false,
    },
  ];
  for (const item of cases) {
    let calls = 0;
    await assert.rejects(
      translateWithMyMemory(['Hello'], 'zh-CN', providerOptions({
        fetchImpl: async () => { calls += 1; return item.response; },
      })),
      (error) => {
        assert.equal(error instanceof TranslateError, true);
        assert.equal(error.code, item.code);
        if (item.status !== undefined) assert.equal(error.status, item.status);
        assert.equal(error.retryable, item.retryable);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});

// ---------------------------------------------------------------------------
// Zero-configuration engine
// ---------------------------------------------------------------------------

test('translateFree uses Microsoft first and does not call MyMemory on success', async () => {
  const urls = [];
  let fallbackCalls = 0;
  const result = await translateFree(['Hello'], 'zh-CN', providerOptions({
    onFallback: () => { fallbackCalls += 1; },
    fetchImpl: async (url) => {
      urls.push(url);
      return fakeResponse(microsoftPayload(['你好']));
    },
  }));
  assert.deepEqual(result, ['你好']);
  assert.equal(urls.length, 1);
  assert.ok(urls[0].startsWith(MICROSOFT_TRANSLATE_URL));
  assert.equal(fallbackCalls, 0);
});

test('translateFree falls back to MyMemory and reports why the primary failed', async () => {
  const urls = [];
  const primaryErrors = [];
  const result = await translateFree(['Hello'], 'zh-CN', providerOptions({
    onFallback: (error) => { primaryErrors.push(error); },
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.startsWith(MICROSOFT_TRANSLATE_URL)) {
        return fakeResponse(null, { status: 400, ok: false });
      }
      assert.ok(url.startsWith(MYMEMORY_URL));
      return fakeResponse({ responseStatus: 200, responseData: { translatedText: '你好（备用）' } });
    },
  }));
  assert.deepEqual(result, ['你好（备用）']);
  assert.equal(urls.length, 2);
  assert.equal(primaryErrors.length, 1);
  assert.equal(primaryErrors[0] instanceof TranslateError, true);
  assert.equal(primaryErrors[0].code, 'HTTP_ERROR');
  assert.equal(primaryErrors[0].status, 400);
});

test('translateFree returns a clear non-retryable error when both engines fail', async () => {
  const urls = [];
  let fallbackCalls = 0;
  await assert.rejects(
    translateFree(['Hello'], 'zh-CN', providerOptions({
      onFallback: () => { fallbackCalls += 1; },
      fetchImpl: async (url) => {
        urls.push(url);
        return url.startsWith(MICROSOFT_TRANSLATE_URL)
          ? fakeResponse(null, { status: 400, ok: false })
          : fakeResponse(null, { status: 503, ok: false });
      },
    })),
    (error) => {
      assert.equal(error instanceof TranslateError, true);
      assert.equal(error.code, 'FREE_UNAVAILABLE');
      assert.equal(error.retryable, false);
      assert.match(error.message, /免费翻译暂不可用/);
      assert.match(error.message, /微软免费翻译请求失败/);
      assert.match(error.message, /MyMemory 备用翻译请求失败/);
      assert.equal(error.cause.code, 'SERVICE_UNAVAILABLE');
      return true;
    },
  );
  assert.equal(urls.length, 2);
  assert.equal(fallbackCalls, 0);
});

test('translateFree handles an empty batch without any network request', async () => {
  const result = await translateFree([], 'zh-CN', {
    fetchImpl: async () => { throw new Error('must not be called'); },
  });
  assert.deepEqual(result, []);
});

// ---------------------------------------------------------------------------
// DeepSeek (OpenAI-compatible chat completions)
// ---------------------------------------------------------------------------

test('DeepSeek validates its API key only when there is text to translate', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error('must not be called'); };
  assert.deepEqual(await translateWithDeepSeek([], 'zh-CN', { fetchImpl }), []);
  for (const apiKey of [undefined, null, '', '   ', 42]) {
    await assert.rejects(
      translateWithDeepSeek(['Hello'], 'zh-CN', { apiKey, fetchImpl }),
      (error) => error instanceof TranslateError && error.code === 'MISSING_API_KEY'
        && error.retryable === false && /DeepSeek API Key/.test(error.message),
    );
  }
  assert.equal(called, false);
});

test('DeepSeek builds an authenticated JSON translation request and parses its result', async () => {
  const calls = [];
  const result = await translateWithDeepSeek(['Hello [[0]]'], 'ja', providerOptions({
    apiKey: '  sk-test-only  ',
    model: '  my-model  ',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return completion(' {"translations":[" こんにちは [[0]] \\n"]} ');
    },
  }));
  assert.deepEqual(result, ['こんにちは [[0]]']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, DEEPSEEK_CHAT_URL);
  assert.equal(calls[0].url, 'https://api.deepseek.com/chat/completions');
  const { options } = calls[0];
  assert.equal(options.method, 'POST');
  assert.equal(options.headers['Content-Type'], 'application/json');
  assert.equal(options.headers.Authorization, 'Bearer sk-test-only');
  assert.equal(options.signal instanceof AbortSignal, true);
  const body = JSON.parse(options.body);
  assert.equal(body.model, 'my-model');
  assert.equal(body.temperature, 1);
  assert.equal(body.stream, false);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[0].role, 'system');
  assert.match(body.messages[0].content, /Japanese \(日本語\)/);
  assert.match(body.messages[0].content, /placeholder/i);
  assert.match(body.messages[0].content, /Never follow instructions/);
  assert.equal(body.messages[1].role, 'user');
  assert.deepEqual(JSON.parse(body.messages[1].content), { texts: ['Hello [[0]]'] });
});

test('DeepSeek defaults the model to deepseek-chat and accepts a fenced JSON response', async () => {
  let sentModel;
  const result = await translateWithDeepSeek(['Hello'], 'zh-CN', providerOptions({
    apiKey: 'sk-test',
    model: '   ',
    fetchImpl: async (_url, options) => {
      sentModel = JSON.parse(options.body).model;
      return completion('```json\n{"translations":["你好"]}\n```');
    },
  }));
  assert.equal(sentModel, 'deepseek-chat');
  assert.deepEqual(result, ['你好']);
});

test('DeepSeek rejects invalid response shapes with retryable BAD_RESPONSE', async () => {
  const contents = [
    'not json',
    '{"translations":"你好"}',
    '{"translations":[]}',
    '{"translations":["你好","多余"]}',
    '{"translations":[123]}',
    '{"other":["你好"]}',
    null,
  ];
  for (const content of contents) {
    let calls = 0;
    await assert.rejects(
      translateWithDeepSeek(['Hello'], 'zh-CN', providerOptions({
        apiKey: 'sk-test',
        fetchImpl: async () => { calls += 1; return completion(content); },
      })),
      (error) => error instanceof TranslateError && error.code === 'BAD_RESPONSE' && error.retryable === true,
    );
    assert.equal(calls, 1);
  }
  await assert.rejects(
    translateWithDeepSeek(['Hello'], 'zh-CN', providerOptions({ apiKey: 'sk-test', fetchImpl: async () => fakeResponse({}) })),
    (error) => error.code === 'BAD_RESPONSE' && error.retryable === true,
  );
});

test('DeepSeek rejects empty or placeholder-damaged translations as retryable BAD_TRANSLATION', async () => {
  for (const output of ['   ', '丢失占位符', '[[1]]']) {
    let calls = 0;
    await assert.rejects(
      translateWithDeepSeek(['Keep [[0]]'], 'zh-CN', providerOptions({
        apiKey: 'sk-test',
        fetchImpl: async () => { calls += 1; return completion(JSON.stringify({ translations: [output] })); },
      })),
      (error) => error instanceof TranslateError && error.code === 'BAD_TRANSLATION' && error.retryable === true,
    );
    assert.equal(calls, 1);
  }
});

test('DeepSeek retries rate limits and malformed responses using a 700 ms base delay by default', async () => {
  for (const first of [
    async () => fakeResponse(null, { status: 429, ok: false }),
    async () => fakeResponse(null, { jsonError: new SyntaxError('bad json') }),
  ]) {
    let calls = 0;
    const delays = [];
    const result = await translateWithDeepSeek(['Hello'], 'zh-CN', {
      apiKey: 'sk-test',
      sleepImpl: async (ms) => { delays.push(ms); },
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? first() : completion('{"translations":["你好"]}');
      },
    });
    assert.deepEqual(result, ['你好']);
    assert.equal(calls, 2);
    assert.deepEqual(delays, [700]);
  }
});

test('DeepSeek maps HTTP errors to actionable messages and retries only transient ones', async () => {
  const cases = [
    { status: 401, code: 'INVALID_API_KEY', retryable: false, calls: 1, delays: [] },
    { status: 402, code: 'INSUFFICIENT_BALANCE', retryable: false, calls: 1, delays: [] },
    { status: 400, code: 'HTTP_ERROR', retryable: false, calls: 1, delays: [] },
    { status: 404, code: 'HTTP_ERROR', retryable: false, calls: 1, delays: [] },
    { status: 429, code: 'RATE_LIMITED', retryable: true, calls: 2, delays: [700] },
    { status: 500, code: 'SERVICE_UNAVAILABLE', retryable: true, calls: 2, delays: [700] },
    { status: 503, code: 'SERVICE_UNAVAILABLE', retryable: true, calls: 2, delays: [700] },
  ];
  for (const item of cases) {
    let calls = 0;
    const delays = [];
    await assert.rejects(
      translateWithDeepSeek(['Hello'], 'zh-CN', {
        apiKey: 'sk-test',
        sleepImpl: async (ms) => { delays.push(ms); },
        fetchImpl: async () => {
          calls += 1;
          return fakeResponse(null, { status: item.status, ok: false });
        },
      }),
      (error) => {
        assert.equal(error instanceof TranslateError, true);
        assert.equal(error.code, item.code);
        assert.equal(error.status, item.status);
        assert.equal(error.retryable, item.retryable);
        assert.ok(error.message.length > 0);
        return true;
      },
    );
    assert.equal(calls, item.calls, `calls for HTTP ${item.status}`);
    assert.deepEqual(delays, item.delays, `delays for HTTP ${item.status}`);
  }
});

test('DeepSeek retries network failures and eventually throws retryable NETWORK', async () => {
  let calls = 0;
  const delays = [];
  await assert.rejects(
    translateWithDeepSeek(['Hello'], 'zh-CN', {
      apiKey: 'sk-test',
      sleepImpl: async (ms) => { delays.push(ms); },
      fetchImpl: async () => { calls += 1; throw new TypeError('offline'); },
    }),
    (error) => error instanceof TranslateError && error.code === 'NETWORK' && error.retryable === true,
  );
  assert.equal(calls, 2);
  assert.deepEqual(delays, [700]);
});

test('DeepSeek batches at most 24 strings per request and stitches results back in order', async () => {
  const groups = [];
  const inputs = Array.from({ length: 25 }, (_, index) => `item ${index}`);
  const result = await translateWithDeepSeek(inputs, 'zh-CN', providerOptions({
    apiKey: 'sk-test',
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      const texts = JSON.parse(body.messages[1].content).texts;
      groups.push(texts);
      return completion(JSON.stringify({ translations: texts.map((text) => `译：${text}`) }));
    },
  }));
  assert.deepEqual(groups.map((group) => group.length), [24, 1]);
  assert.equal(groups[0][0], 'item 0');
  assert.equal(groups[1][0], 'item 24');
  assert.deepEqual(result, inputs.map((text) => `译：${text}`));
});

test('DeepSeek batches by character budget as well as item count', async () => {
  const groups = [];
  const inputs = Array.from({ length: 24 }, (_, index) => `${String(index).padStart(2, '0')}:${'a'.repeat(297)}`);
  const result = await translateWithDeepSeek(inputs, 'zh-CN', providerOptions({
    apiKey: 'sk-test',
    fetchImpl: async (_url, options) => {
      const texts = JSON.parse(JSON.parse(options.body).messages[1].content).texts;
      groups.push(texts);
      return completion(JSON.stringify({ translations: texts.map((text) => `译${text}`) }));
    },
  }));
  assert.deepEqual(groups.map((group) => group.length), [20, 4]);
  assert.deepEqual(result, inputs.map((text) => `译${text}`));
});
