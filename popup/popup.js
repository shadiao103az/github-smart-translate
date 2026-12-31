import { TARGET_LANGUAGES } from '../src/lib/languages.mjs';
import {
  DEFAULT_SETTINGS,
  sanitizeSettings,
  publicSettings,
} from '../src/lib/settings.mjs';

const $ = (id) => document.getElementById(id);
const ui = {
  targetLang: $('targetLang'),
  providerFree: $('providerFree'),
  providerDeepSeek: $('providerDeepSeek'),
  freeHint: $('freeHint'),
  dsFields: $('dsFields'),
  apiKey: $('apiKey'),
  toggleKey: $('toggleKey'),
  model: $('model'),
  autoTranslate: $('autoTranslate'),
  saveBtn: $('saveBtn'),
  testBtn: $('testBtn'),
  statusMsg: $('statusMsg'),
  cacheInfo: $('cacheInfo'),
  clearCache: $('clearCache'),
};

let busy = false;

function populateLanguages() {
  for (const [code, meta] of Object.entries(TARGET_LANGUAGES)) {
    const option = document.createElement('option');
    option.value = code;
    option.textContent = meta.label;
    ui.targetLang.appendChild(option);
  }
}

function selectedProvider() {
  return ui.providerDeepSeek.checked ? 'deepseek' : 'free';
}

function syncProviderUI() {
  const isDeepSeek = selectedProvider() === 'deepseek';
  ui.dsFields.hidden = !isDeepSeek;
  ui.freeHint.hidden = isDeepSeek;
  ui.apiKey.required = isDeepSeek;
}

function showStatus(message, kind = 'info') {
  ui.statusMsg.textContent = message;
  ui.statusMsg.dataset.kind = kind;
  ui.statusMsg.hidden = false;
}

function hideStatus() {
  ui.statusMsg.hidden = true;
  ui.statusMsg.textContent = '';
}

function readForm() {
  return sanitizeSettings({
    provider: selectedProvider(),
    targetLang: ui.targetLang.value,
    displayMode: 'smart',
    autoTranslate: ui.autoTranslate.checked,
    deepseekApiKey: ui.apiKey.value,
    deepseekModel: ui.model.value,
  });
}

function validateSettings(settings) {
  if (settings.provider === 'deepseek') {
    if (!settings.deepseekApiKey) {
      return { ok: false, message: '使用 DeepSeek 前请先填写 API Key。', focus: 'apiKey' };
    }
    if (!settings.deepseekModel) {
      return { ok: false, message: '请填写 DeepSeek 模型名称。', focus: 'model' };
    }
  }
  return { ok: true };
}

function fillForm(settings) {
  ui.targetLang.value = settings.targetLang;
  ui.providerFree.checked = settings.provider === 'free';
  ui.providerDeepSeek.checked = settings.provider === 'deepseek';
  ui.apiKey.value = settings.deepseekApiKey;
  ui.model.value = settings.deepseekModel;
  ui.autoTranslate.checked = settings.autoTranslate;
  syncProviderUI();
}

async function broadcastSettings(settings) {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://github.com/*' });
    const payload = { type: 'GST_SETTINGS_CHANGED', settings: publicSettings(settings) };
    const results = await Promise.allSettled(
      tabs.map((tab) => chrome.tabs.sendMessage(tab.id, payload)),
    );
    return results.some((result) => result.status === 'fulfilled');
  } catch {
    return false;
  }
}

async function persist({ broadcast = true } = {}) {
  const settings = readForm();
  const validation = validateSettings(settings);
  if (!validation.ok) {
    showStatus(validation.message, 'error');
    ui[validation.focus].focus();
    return null;
  }
  await chrome.storage.local.set(settings);
  const delivered = broadcast ? await broadcastSettings(settings) : false;
  return { settings, delivered };
}

async function refreshCacheStats() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GST_CACHE_STATS' });
    if (!response || response.ok !== true) throw new Error('stats unavailable');
    const { entries, chars } = response.stats;
    const size = chars >= 1_000_000
      ? `${(chars / 1_000_000).toFixed(1)}M`
      : chars >= 1000
        ? `${Math.round(chars / 1000)}K`
        : String(chars);
    ui.cacheInfo.textContent = entries > 0
      ? `翻译缓存：${entries} 条 · ${size} 字符`
      : '翻译缓存：暂无缓存';
  } catch {
    ui.cacheInfo.textContent = '翻译缓存：暂时不可用';
  }
}

function setBusy(value) {
  busy = value;
  ui.saveBtn.disabled = value;
  ui.testBtn.disabled = value;
  ui.clearCache.disabled = value;
  ui.saveBtn.textContent = value ? '请稍候…' : '保存并应用';
}

async function onSave() {
  if (busy) return;
  setBusy(true);
  hideStatus();
  try {
    const saved = await persist();
    if (!saved) return;
    const { delivered } = saved;
    if (delivered) {
      showStatus('设置已保存，并已应用到打开的 GitHub 页面。', 'success');
    } else {
      showStatus('设置已保存。如果 GitHub 标签页已经打开，请刷新页面后生效。', 'success');
    }
  } catch (error) {
    showStatus(`保存失败：${error?.message || '未知错误'}`, 'error');
  } finally {
    setBusy(false);
  }
}

async function onTest() {
  if (busy) return;
  setBusy(true);
  hideStatus();
  showStatus('正在准备测试翻译…', 'info');
  try {
    const saved = await persist();
    if (!saved) return;
    const { settings } = saved;
    showStatus('正在连接翻译服务，请稍候…', 'info');
    const response = await chrome.runtime.sendMessage({
      type: 'GST_TEST_PROVIDER',
      provider: settings.provider,
      targetLang: settings.targetLang,
    });
    if (response && response.ok === true) {
      showStatus(`翻译成功：“Hello, GitHub!” → “${response.translation}”`, 'success');
    } else {
      const message = response?.error?.message || '翻译服务没有返回结果。';
      showStatus(`测试失败：${message}`, 'error');
    }
  } catch (error) {
    showStatus(`测试失败：${error?.message || '无法连接扩展后台'}`, 'error');
  } finally {
    setBusy(false);
  }
}

async function onClearCache() {
  if (busy) return;
  ui.clearCache.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GST_CLEAR_CACHE' });
    if (!response || response.ok !== true) throw new Error('清除失败');
    await refreshCacheStats();
    showStatus('翻译缓存已清除。已显示的译文不受影响。', 'success');
  } catch (error) {
    showStatus(`清除缓存失败：${error?.message || '未知错误'}`, 'error');
  } finally {
    ui.clearCache.disabled = false;
  }
}

function bindEvents() {
  ui.providerFree.addEventListener('change', () => {
    syncProviderUI();
    hideStatus();
  });
  ui.providerDeepSeek.addEventListener('change', () => {
    syncProviderUI();
    hideStatus();
    if (ui.providerDeepSeek.checked) ui.apiKey.focus();
  });
  ui.toggleKey.addEventListener('click', () => {
    const reveal = ui.apiKey.type === 'password';
    ui.apiKey.type = reveal ? 'text' : 'password';
    ui.toggleKey.textContent = reveal ? '隐藏' : '显示';
    ui.toggleKey.setAttribute('aria-label', reveal ? '隐藏 API Key' : '显示 API Key');
  });
  for (const input of [ui.apiKey, ui.model, ui.targetLang, ui.autoTranslate]) {
    input.addEventListener('input', hideStatus);
    input.addEventListener('change', hideStatus);
  }
  ui.saveBtn.addEventListener('click', onSave);
  ui.testBtn.addEventListener('click', onTest);
  ui.clearCache.addEventListener('click', onClearCache);
}

async function init() {
  populateLanguages();
  bindEvents();
  try {
    const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
    fillForm(sanitizeSettings(stored));
  } catch {
    fillForm(sanitizeSettings(DEFAULT_SETTINGS));
    showStatus('读取设置失败，已显示默认值。', 'error');
  }
  void refreshCacheStats();
}

void init();
