import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SETTINGS,
  DISPLAY_MODES,
  PROVIDERS,
  publicSettings,
  sanitizeSettings,
} from '../src/lib/settings.mjs';
import {
  TARGET_LANGUAGES,
  getTargetLanguage,
  guessSourceLanguage,
  isValidTargetLanguage,
} from '../src/lib/languages.mjs';
import { TranslateError, toPublicError } from '../src/lib/errors.mjs';

test('default settings are safe and immutable', () => {
  assert.deepEqual({ ...DEFAULT_SETTINGS }, {
    provider: 'free',
    targetLang: 'zh-CN',
    displayMode: 'smart',
    autoTranslate: false,
    deepseekApiKey: '',
    deepseekModel: 'deepseek-chat',
  });
  assert.equal(Object.isFrozen(DEFAULT_SETTINGS), true);
  assert.deepEqual(PROVIDERS, ['free', 'deepseek']);
  assert.deepEqual(DISPLAY_MODES, ['smart', 'bilingual', 'replace']);
});

test('sanitizeSettings falls back to defaults for missing or corrupt input', () => {
  for (const input of [undefined, null, 'free', 42, [], { provider: 'unknown' }]) {
    assert.deepEqual(sanitizeSettings(input), { ...DEFAULT_SETTINGS });
  }
});

test('sanitizeSettings accepts valid values and normalizes the API key and model', () => {
  assert.deepEqual(sanitizeSettings({
    provider: 'deepseek',
    targetLang: 'ja',
    displayMode: 'replace',
    autoTranslate: true,
    deepseekApiKey: '  sk-example  ',
    deepseekModel: '  deepseek-reasoner  ',
    untrustedField: 'ignored',
  }), {
    provider: 'deepseek',
    targetLang: 'ja',
    displayMode: 'replace',
    autoTranslate: true,
    deepseekApiKey: 'sk-example',
    deepseekModel: 'deepseek-reasoner',
  });
  assert.equal(sanitizeSettings({ autoTranslate: 'true' }).autoTranslate, false);
  assert.equal(sanitizeSettings({ autoTranslate: 1 }).autoTranslate, false);
  assert.equal(sanitizeSettings({ deepseekApiKey: 123 }).deepseekApiKey, '');
  assert.equal(sanitizeSettings({ deepseekModel: '   ' }).deepseekModel, 'deepseek-chat');
  assert.equal(sanitizeSettings({ deepseekModel: 42 }).deepseekModel, 'deepseek-chat');
  assert.equal(sanitizeSettings({ deepseekModel: 'm'.repeat(150) }).deepseekModel.length, 100);
});

test('publicSettings never exposes the API key', () => {
  const secret = 'sk-private-value';
  const result = publicSettings({ ...DEFAULT_SETTINGS, provider: 'deepseek', deepseekApiKey: secret });
  assert.equal('deepseekApiKey' in result, false);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(result.provider, 'deepseek');
  assert.equal(result.deepseekModel, 'deepseek-chat');
});

test('target languages are complete and safely looked up', () => {
  assert.deepEqual(Object.keys(TARGET_LANGUAGES), ['zh-CN', 'zh-TW', 'ja', 'ko']);
  assert.equal(Object.isFrozen(TARGET_LANGUAGES), true);
  assert.equal(TARGET_LANGUAGES['zh-CN'].microsoft, 'zh-Hans');
  assert.equal(TARGET_LANGUAGES['zh-TW'].microsoft, 'zh-Hant');
  assert.equal(TARGET_LANGUAGES.ja.microsoft, 'ja');
  assert.equal(TARGET_LANGUAGES.ko.microsoft, 'ko');
  assert.equal(TARGET_LANGUAGES['zh-CN'].mymemory, 'zh-CN');
  assert.equal(TARGET_LANGUAGES['zh-TW'].mymemory, 'zh-TW');
  assert.equal(TARGET_LANGUAGES.ja.mymemory, 'ja-JP');
  assert.equal(TARGET_LANGUAGES.ko.mymemory, 'ko-KR');
  assert.equal(TARGET_LANGUAGES.ko.joinPieces, ' ');
  assert.equal(TARGET_LANGUAGES['zh-CN'].joinPieces, '');
  assert.equal(isValidTargetLanguage('ja'), true);
  assert.equal(isValidTargetLanguage('toString'), false);
  assert.equal(isValidTargetLanguage('fr'), false);
  assert.equal(getTargetLanguage('invalid'), TARGET_LANGUAGES['zh-CN']);
  assert.equal(getTargetLanguage('toString'), TARGET_LANGUAGES['zh-CN']);
  assert.equal(getTargetLanguage('ko'), TARGET_LANGUAGES.ko);
});

test('guessSourceLanguage recognizes common scripts and languages', () => {
  assert.equal(guessSourceLanguage('こんにちは世界'), 'ja');
  assert.equal(guessSourceLanguage('カタカナ'), 'ja');
  assert.equal(guessSourceLanguage('안녕하세요'), 'ko');
  assert.equal(guessSourceLanguage('Привет мир'), 'ru');
  assert.equal(guessSourceLanguage('مرحبا بالعالم'), 'ar');
  assert.equal(guessSourceLanguage('这是中文'), 'zh-CN');
  assert.equal(guessSourceLanguage('Hello, world!'), 'en');
  assert.equal(guessSourceLanguage('12345 !!!'), 'en');
});

test('TranslateError and toPublicError produce serializable safe errors', () => {
  const cause = new Error('network detail');
  const error = new TranslateError('服务暂时不可用。', {
    code: 'SERVICE_UNAVAILABLE', status: 503, retryable: true, cause,
  });
  assert.equal(error instanceof Error, true);
  assert.equal(error.name, 'TranslateError');
  assert.equal(error.cause, cause);
  assert.deepEqual(toPublicError(error), {
    code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用。', status: 503, retryable: true,
  });
  const empty = new TranslateError('x');
  assert.equal(empty.code, 'TRANSLATION_FAILED');
  assert.equal(empty.status, 0);
  assert.equal(empty.retryable, false);
  assert.deepEqual(toPublicError(new Error('boom')), {
    code: 'UNKNOWN', message: '翻译时发生错误：boom', status: 0, retryable: false,
  });
  assert.equal(toPublicError(null).message, '翻译时发生未知错误，请稍后重试。');
});
