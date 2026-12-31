import { isValidTargetLanguage } from './languages.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  provider: 'free',
  targetLang: 'zh-CN',
  displayMode: 'smart',
  autoTranslate: false,
  deepseekApiKey: '',
  deepseekModel: 'deepseek-chat',
});

export const PROVIDERS = Object.freeze(['free', 'deepseek']);
export const DISPLAY_MODES = Object.freeze(['smart', 'bilingual', 'replace']);

/** Normalise values read from extension storage before using them. */
export function sanitizeSettings(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const provider = PROVIDERS.includes(source.provider) ? source.provider : DEFAULT_SETTINGS.provider;
  const targetLang = isValidTargetLanguage(source.targetLang)
    ? source.targetLang
    : DEFAULT_SETTINGS.targetLang;
  const displayMode = DISPLAY_MODES.includes(source.displayMode)
    ? source.displayMode
    : DEFAULT_SETTINGS.displayMode;
  const model =
    typeof source.deepseekModel === 'string' && source.deepseekModel.trim()
      ? source.deepseekModel.trim().slice(0, 100)
      : DEFAULT_SETTINGS.deepseekModel;
  return {
    provider,
    targetLang,
    displayMode,
    autoTranslate: source.autoTranslate === true,
    deepseekApiKey: typeof source.deepseekApiKey === 'string' ? source.deepseekApiKey.trim() : '',
    deepseekModel: model,
  };
}

/** Settings that are safe (and necessary) to send to a content script. */
export function publicSettings(settings) {
  return {
    provider: settings.provider,
    targetLang: settings.targetLang,
    displayMode: settings.displayMode,
    autoTranslate: settings.autoTranslate,
    deepseekModel: settings.deepseekModel,
  };
}
