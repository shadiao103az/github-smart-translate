import { createTranslationCache, openCache } from './lib/cache.mjs';
import { TranslateError, toPublicError } from './lib/errors.mjs';
import { isValidTargetLanguage } from './lib/languages.mjs';
import { DEFAULT_SETTINGS, PROVIDERS, publicSettings, sanitizeSettings } from './lib/settings.mjs';
import { translateWithDeepSeek } from './providers/deepseek.mjs';
import { translateFree } from './providers/free.mjs';

const MAX_REQUESTS_PER_BATCH = 500;
const MAX_CHARS_PER_REQUEST = 240_000;

let cachePromise = null;

async function getCache() {
  if (!cachePromise) {
    cachePromise = openCache()
      .then((db) => createTranslationCache(db))
      .catch((error) => {
        cachePromise = null;
        throw error;
      });
  }
  return cachePromise;
}

async function readSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return sanitizeSettings(stored);
}

function validateTexts(texts) {
  if (!Array.isArray(texts) || texts.length === 0) {
    throw new TranslateError('没有可翻译的文本。', { code: 'INVALID_REQUEST' });
  }
  if (texts.length > MAX_REQUESTS_PER_BATCH) {
    throw new TranslateError('单次翻译的文本数量过多。', { code: 'INVALID_REQUEST' });
  }
  let chars = 0;
  for (const text of texts) {
    if (typeof text !== 'string' || !text.trim()) {
      throw new TranslateError('待翻译文本格式无效。', { code: 'INVALID_REQUEST' });
    }
    chars += text.length;
  }
  if (chars > MAX_CHARS_PER_REQUEST) {
    throw new TranslateError('单次翻译的文本总量过大。', { code: 'INVALID_REQUEST' });
  }
}

/**
 * Translate a batch through the configured provider, reusing the persistent
 * cache and de-duplicating identical source strings inside the batch.
 */
export async function translateTexts(texts, settingsOverride = null, options = {}) {
  validateTexts(texts);
  const settings = settingsOverride ? sanitizeSettings(settingsOverride) : await readSettings();
  const { provider, targetLang } = settings;
  const unique = [...new Set(texts)];
  const translations = new Map();
  let cache = null;
  if (!options.bypassCache) {
    try {
      cache = await getCache();
      for (const source of unique) {
        const hit = await cache.get(provider, targetLang, source);
        if (typeof hit === 'string' && hit) translations.set(source, hit);
      }
    } catch (error) {
      console.warn('[GitHub Smart Translate] Cache read unavailable.', error?.message || error);
      cache = null;
    }
  }
  const missing = unique.filter((source) => !translations.has(source));
  if (missing.length) {
    let translated;
    if (provider === 'deepseek') {
      translated = await translateWithDeepSeek(missing, targetLang, {
        apiKey: settings.deepseekApiKey,
        model: settings.deepseekModel,
        ...options.providerOptions,
      });
    } else {
      translated = await translateFree(missing, targetLang, {
        ...options.providerOptions,
        onFallback: (error) => {
          console.warn(
            '[GitHub Smart Translate] Microsoft endpoint unavailable, using MyMemory fallback.',
            error?.message || error,
          );
          if (options.onFallback) options.onFallback(error);
        },
      });
    }
    if (!Array.isArray(translated) || translated.length !== missing.length) {
      throw new TranslateError('翻译服务返回的结果数量不正确。', { code: 'BAD_RESPONSE' });
    }
    for (let i = 0; i < missing.length; i += 1) {
      translations.set(missing[i], translated[i]);
    }
    if (cache) {
      try {
        await cache.setMany(
          provider,
          targetLang,
          missing.map((source, index) => ({ source, translation: translated[index] })),
        );
        await cache.prune();
      } catch (error) {
        console.warn('[GitHub Smart Translate] Cache write unavailable.', error?.message || error);
      }
    }
  }
  return texts.map((text) => translations.get(text));
}

export async function handleMessage(message) {
  const type = message && typeof message.type === 'string' ? message.type : '';
  switch (type) {
    case 'GST_GET_SETTINGS':
      return { ok: true, settings: publicSettings(await readSettings()) };
    case 'GST_TRANSLATE': {
      const translations = await translateTexts(message.texts);
      return { ok: true, translations };
    }
    case 'GST_CACHE_STATS': {
      const cache = await getCache();
      return { ok: true, stats: await cache.stats() };
    }
    case 'GST_CLEAR_CACHE': {
      const cache = await getCache();
      await cache.clear();
      return { ok: true, stats: await cache.stats() };
    }
    case 'GST_TEST_PROVIDER': {
      const settings = await readSettings();
      if (typeof message.provider === 'string' && PROVIDERS.includes(message.provider)) {
        settings.provider = message.provider;
      }
      if (typeof message.targetLang === 'string' && isValidTargetLanguage(message.targetLang)) {
        settings.targetLang = message.targetLang;
      }
      const [translation] = await translateTexts(['Hello, GitHub!'], settings, {
        bypassCache: true,
        providerOptions: { attempts: 1 },
      });
      return { ok: true, translation };
    }
    default:
      return { ok: false, error: toPublicError(new TranslateError('未知请求。', { code: 'UNKNOWN_MESSAGE' })) };
  }
}

async function initializeDefaults() {
  try {
    const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
    const patch = {};
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      if (typeof stored[key] === 'undefined') patch[key] = value;
    }
    if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  } catch (error) {
    console.warn('[GitHub Smart Translate] Could not initialize settings.', error?.message || error);
  }
}

if (globalThis.chrome?.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    void initializeDefaults();
  });
}

if (globalThis.chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    handleMessage(message)
      .then((response) => sendResponse(response))
      .catch((error) => {
        if (!(error instanceof TranslateError)) {
          console.error('[GitHub Smart Translate] Unexpected background error.', error);
        }
        sendResponse({ ok: false, error: toPublicError(error) });
      });
    return true;
  });
}
