/**
 * Target-language metadata shared by the popup and the service worker.
 * Keep this file free of browser-only APIs so it can be unit-tested in Node.
 */
export const TARGET_LANGUAGES = Object.freeze({
  'zh-CN': Object.freeze({
    label: '简体中文',
    englishName: 'Simplified Chinese',
    microsoft: 'zh-Hans',
    mymemory: 'zh-CN',
    joinPieces: '',
  }),
  'zh-TW': Object.freeze({
    label: '繁體中文',
    englishName: 'Traditional Chinese',
    microsoft: 'zh-Hant',
    mymemory: 'zh-TW',
    joinPieces: '',
  }),
  ja: Object.freeze({
    label: '日本語',
    englishName: 'Japanese',
    microsoft: 'ja',
    mymemory: 'ja-JP',
    joinPieces: '',
  }),
  ko: Object.freeze({
    label: '한국어',
    englishName: 'Korean',
    microsoft: 'ko',
    mymemory: 'ko-KR',
    joinPieces: ' ',
  }),
});

export const TARGET_LANGUAGE_CODES = Object.freeze(Object.keys(TARGET_LANGUAGES));

export function isValidTargetLanguage(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(TARGET_LANGUAGES, code);
}

export function getTargetLanguage(code) {
  return isValidTargetLanguage(code) ? TARGET_LANGUAGES[code] : TARGET_LANGUAGES['zh-CN'];
}

/** Very small, dependency-free source-language guess used only by MyMemory. */
export function guessSourceLanguage(text) {
  const sample = String(text || '');
  if (/[\uac00-\ud7af]/.test(sample)) return 'ko';
  if (/[\u3040-\u30ff]/.test(sample)) return 'ja';
  if (/[\u0400-\u04ff]/.test(sample)) return 'ru';
  if (/[\u0600-\u06ff]/.test(sample)) return 'ar';
  if (/[\u4e00-\u9fff]/.test(sample)) return 'zh-CN';
  if (/\b(der|die|das|und|nicht|ist|mit|für|ein|eine)\b/i.test(sample)) return 'de';
  if (/\b(les|des|une|est|pour|avec|dans|pas|qui)\b/i.test(sample)) return 'fr';
  if (/\b(el|los|las|una|por|para|con|que|está|como)\b/i.test(sample)) return 'es';
  return 'en';
}
