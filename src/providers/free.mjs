import { TranslateError } from '../lib/errors.mjs';
import { fetchWithTimeout, sleep, withRetry } from '../lib/http.mjs';
import { getTargetLanguage, guessSourceLanguage } from '../lib/languages.mjs';
import {
  decodeHtmlEntities,
  groupTexts,
  normalizeTranslation,
  placeholdersPreserved,
  splitText,
} from '../lib/text.mjs';

export const MICROSOFT_TRANSLATE_URL = 'https://edge.microsoft.com/translate/translatetext';
export const MYMEMORY_URL = 'https://api.mymemory.translated.net/get';

const MS_CHUNK = Object.freeze({ maxItems: 20, maxChars: 3200 });
const MYMEMORY_MAX_BYTES = 450;

function escapeMicrosoftHtml(text) {
  // The Edge endpoint runs an HTML tag aligner on its input. Escape markup so
  // page content such as "<Button>" is treated as text, not as a tag.
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function mapMicrosoftHttpError(status) {
  if (status === 429) {
    return new TranslateError('免费翻译请求过于频繁，请稍后重试。', {
      code: 'RATE_LIMITED',
      status,
      retryable: true,
    });
  }
  if (status >= 500) {
    return new TranslateError('微软免费翻译服务暂时不可用。', {
      code: 'SERVICE_UNAVAILABLE',
      status,
      retryable: true,
    });
  }
  return new TranslateError(`微软免费翻译请求失败（HTTP ${status}）。`, {
    code: 'HTTP_ERROR',
    status,
    retryable: false,
  });
}

async function requestMicrosoft(texts, targetLang, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const target = getTargetLanguage(targetLang);
  const url =
    `${MICROSOFT_TRANSLATE_URL}?from=&to=${encodeURIComponent(target.microsoft)}` +
    '&isEnterpriseClient=false';
  const body = JSON.stringify(texts.map(escapeMicrosoftHtml));
  const response = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body,
    },
    options.timeoutMs || 12000,
  );
  if (!response.ok) throw mapMicrosoftHttpError(response.status);
  let data;
  try {
    data = await response.json();
  } catch (error) {
    throw new TranslateError('微软免费翻译返回了无法解析的内容。', {
      code: 'BAD_RESPONSE',
      cause: error,
    });
  }
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw new TranslateError('微软免费翻译返回的译文数量不匹配。', { code: 'BAD_RESPONSE' });
  }
  const translations = data.map((item) => {
    const value = item && Array.isArray(item.translations) && item.translations[0]?.text;
    if (typeof value !== 'string') {
      throw new TranslateError('微软免费翻译返回的译文格式异常。', { code: 'BAD_RESPONSE' });
    }
    return normalizeTranslation(decodeHtmlEntities(value));
  });
  for (let i = 0; i < texts.length; i += 1) {
    if (!translations[i] || !placeholdersPreserved(texts[i], translations[i])) {
      throw new TranslateError('微软免费翻译未能完整保留行内代码或译文为空。', {
        code: 'BAD_TRANSLATION',
      });
    }
  }
  return translations;
}

export async function translateWithMicrosoft(texts, targetLang, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const wait = options.sleepImpl || sleep;
  const result = new Array(texts.length);
  let offset = 0;
  for (const group of groupTexts(texts, MS_CHUNK)) {
    const translated = await withRetry(
      () => requestMicrosoft(group, targetLang, { ...options, fetchImpl }),
      {
        attempts: options.attempts || 2,
        baseDelayMs: options.retryBaseDelayMs ?? 450,
        wait,
      },
    );
    for (let i = 0; i < translated.length; i += 1) result[offset + i] = translated[i];
    offset += group.length;
  }
  return result;
}

function utf8Length(text) {
  return new TextEncoder().encode(text).length;
}

/** MyMemory rejects queries longer than 500 bytes, so split by UTF-8 bytes. */
function splitByUtf8Bytes(text, maxBytes) {
  if (utf8Length(text) <= maxBytes) return [text];
  const roughChars = Math.max(20, Math.floor(maxBytes / 3));
  const sentences = splitText(text, roughChars);
  const pieces = [];
  let current = '';
  function flush() {
    if (current.trim()) pieces.push(current.trim());
    current = '';
  }
  function appendAtom(atom) {
    if (!atom) return;
    if (utf8Length(atom) > maxBytes) {
      // Extremely long unbroken token: cut by code points.
      for (const char of atom) {
        if (utf8Length(current + char) > maxBytes) flush();
        current += char;
      }
      return;
    }
    if (current && utf8Length(current + ' ' + atom) > maxBytes) flush();
    current = current ? `${current} ${atom}` : atom;
  }
  for (const sentence of sentences) {
    if (utf8Length(sentence) <= maxBytes) {
      appendAtom(sentence);
    } else {
      for (const word of sentence.split(/\s+/)) appendAtom(word);
    }
  }
  flush();
  return pieces.length ? pieces : [text];
}

function mapMyMemoryPayload(payload) {
  const status = Number(payload?.responseStatus || 0);
  const detail = String(payload?.responseDetails || '');
  const translated = payload?.responseData?.translatedText;
  const quotaMessage = typeof translated === 'string' && /MYMEMORY WARNING|USED ALL AVAILABLE FREE TRANSLATIONS/i.test(translated);
  if (payload?.quotaFinished === true || quotaMessage || status === 429) {
    throw new TranslateError('MyMemory 免费额度已用完或请求过于频繁，请稍后重试或改用 DeepSeek。', {
      code: 'QUOTA_EXCEEDED',
      status,
      retryable: false,
    });
  }
  if (status === 403 && /QUERY LENGTH LIMIT/i.test(detail)) {
    throw new TranslateError('MyMemory 请求文本过长。', { code: 'BAD_REQUEST', status });
  }
  if (status !== 200 || typeof translated !== 'string' || !translated.trim()) {
    throw new TranslateError('MyMemory 备用翻译暂时不可用。', {
      code: 'SERVICE_UNAVAILABLE',
      status,
      retryable: status >= 500,
    });
  }
  return normalizeTranslation(decodeHtmlEntities(translated));
}

async function requestMyMemory(text, targetLang, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const target = getTargetLanguage(targetLang);
  const source = guessSourceLanguage(text);
  const url =
    `${MYMEMORY_URL}?q=${encodeURIComponent(text)}` +
    `&langpair=${encodeURIComponent(source)}%7C${encodeURIComponent(target.mymemory)}`;
  const response = await fetchWithTimeout(
    fetchImpl,
    url,
    { method: 'GET' },
    options.timeoutMs || 12000,
  );
  if (response.status === 429) {
    throw new TranslateError('MyMemory 免费额度已用完或请求过于频繁。', {
      code: 'QUOTA_EXCEEDED',
      status: 429,
    });
  }
  if (!response.ok) {
    throw new TranslateError(`MyMemory 备用翻译请求失败（HTTP ${response.status}）。`, {
      code: 'SERVICE_UNAVAILABLE',
      status: response.status,
      retryable: response.status >= 500,
    });
  }
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    throw new TranslateError('MyMemory 返回了无法解析的内容。', {
      code: 'BAD_RESPONSE',
      cause: error,
    });
  }
  return mapMyMemoryPayload(payload);
}

export async function translateWithMyMemory(texts, targetLang, options = {}) {
  const target = getTargetLanguage(targetLang);
  const result = [];
  for (const original of texts) {
    const pieces = splitByUtf8Bytes(original, MYMEMORY_MAX_BYTES);
    const translatedPieces = [];
    for (const piece of pieces) {
      translatedPieces.push(await requestMyMemory(piece, targetLang, options));
    }
    const joined = translatedPieces.join(target.joinPieces);
    if (!joined.trim() || !placeholdersPreserved(original, joined)) {
      throw new TranslateError('MyMemory 备用译文为空或丢失了行内代码占位符。', {
        code: 'BAD_TRANSLATION',
      });
    }
    result.push(joined);
  }
  return result;
}

/**
 * Zero-configuration engine: try Microsoft's no-key Edge endpoint first and
 * fall back to MyMemory if it is unavailable or returns unusable output.
 */
export async function translateFree(texts, targetLang, options = {}) {
  if (!texts.length) return [];
  try {
    return await translateWithMicrosoft(texts, targetLang, options);
  } catch (primaryError) {
    try {
      const translations = await translateWithMyMemory(texts, targetLang, options);
      if (options.onFallback) options.onFallback(primaryError);
      return translations;
    } catch (fallbackError) {
      const first = primaryError?.message || '主接口不可用';
      const second = fallbackError?.message || '备用接口不可用';
      throw new TranslateError(`免费翻译暂不可用：${first} 备用接口：${second}`, {
        code: 'FREE_UNAVAILABLE',
        retryable: false,
        cause: fallbackError,
      });
    }
  }
}
