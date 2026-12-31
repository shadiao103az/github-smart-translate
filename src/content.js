(function () {
  'use strict';

  // This script only runs in the top-level github.com page.
  if (window.top !== window.self || location.hostname !== 'github.com') return;
  if (globalThis.__GST_CONTENT_LOADED__) return;
  globalThis.__GST_CONTENT_LOADED__ = true;

  const TARGET_LABELS = {
    'zh-CN': '简体中文',
    'zh-TW': '繁體中文',
    ja: '日本語',
    ko: '한국어',
  };
  const TARGET_CODES = new Set(Object.keys(TARGET_LABELS));
  const PROVIDERS = new Set(['free', 'deepseek']);
  const MODES = new Set(['smart', 'bilingual', 'replace']);
  const MAX_CONCURRENT_REQUESTS = 2;
  const RESCAN_DELAY_MS = 80;
  const NAVIGATION_SETTLE_MS = 380;

  const CODE_TAGS = new Set(['CODE', 'PRE', 'KBD', 'SAMP', 'VAR', 'TT']);
  const MEDIA_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'MATH', 'CANVAS', 'IFRAME', 'OBJECT',
    'EMBED', 'VIDEO', 'AUDIO', 'IMG', 'PICTURE', 'SOURCE', 'TRACK', 'MAP', 'AREA', 'INPUT',
    'SELECT', 'OPTION', 'OPTGROUP', 'DATALIST', 'TEXTAREA', 'PROGRESS', 'METER', 'HR', 'WBR',
    'LINK', 'META', 'TITLE', 'HEAD', 'PARAM', 'BASE', 'PORTAL',
  ]);
  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'CAPTION', 'CENTER', 'DD', 'DETAILS',
    'DIALOG', 'DIR', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HGROUP', 'HR', 'LEGEND', 'LI', 'MAIN', 'MENU',
    'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH',
    'THEAD', 'TR', 'UL', 'BUTTON',
  ]);
  const INLINE_TAGS = new Set([
    'A', 'ABBR', 'B', 'BDI', 'BDO', 'BIG', 'CITE', 'DATA', 'DEL', 'DFN', 'EM', 'FONT', 'I',
    'INS', 'LABEL', 'MARK', 'Q', 'S', 'SMALL', 'SPAN', 'STRIKE', 'STRONG', 'SUB', 'SUP',
    'TIME', 'U', 'NOBR', 'OUTPUT', 'RUBY', 'RT', 'RP', 'ACRONYM', 'BLINK', 'BR', 'IMG', 'SVG',
  ]);
  const CONTAINER_TAGS = new Set([
    'INCLUDE-FRAGMENT', 'TURBO-FRAME', 'TURBO-STREAM', 'REACT-APP', 'REACT-PARTIAL',
    'GITHUB-SMART-TRANSLATE-ROOT',
  ]);
  const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

  const SKIP_SELECTOR = [
    'script', 'style', 'noscript', 'template', 'textarea', 'input', 'select', 'option', 'optgroup',
    'datalist', 'svg', 'math', 'canvas', 'iframe', 'object', 'embed', 'video', 'audio', 'map',
    'area', 'head', 'meta', 'link', 'title', 'code', 'pre', 'kbd', 'samp', 'var', 'tt',
    '[hidden]', '[aria-hidden="true"]', '[translate="no"]', '.notranslate', '.sr-only',
    '[contenteditable=""]', '[contenteditable="true"]', '[contenteditable="plaintext-only"]',
    '[data-gst-ignore]', '[data-gst-block]', '.gst-bilingual', '.gst-no-translate',
    '#github-smart-translate-root',
    // Code viewers, diffs and rendered highlighted source must never be translated.
    '.blob-code', '.blob-code-inner', '.blob-code-content', '.blob-num', '.blob-num-expander',
    '.blob-num-hunk', '.highlight', '.CodeMirror', '.cm-editor', '.monaco-editor',
    '.react-code-text', '.react-code-lines', '.react-code-file-contents', '.react-file-line',
    '.js-file-line-container', '.js-file-line', '.js-diff-line-number', '.diff-line-num',
    '.diff-line-code',
  ].join(',');

  const PROSE_SELECTOR = [
    'article', '.markdown-body', '.comment-body', '.js-comment-body', '.release-body',
    '.timeline-comment', '.wiki-body', '.gist-content', '[data-testid="markdown-body"]',
    '[data-testid="readme"]', '.readme-holder', '.commit-desc',
  ].join(',');

  const state = {
    settings: null,
    enabled: false,
    viewingOriginal: false,
    phase: 'idle', // idle | scanning | translating | done | empty | error
    error: null,
    generation: 0,
    activeRequests: 0,
    observer: null,
    observerAttached: false,
    urlKey: location.pathname + location.search,
    navigationTimer: null,
  };

  let records = new Map();
  let elementRecords = new WeakMap();
  let nextRecordId = 0;
  let memo = new Map();
  let pendingRoots = new Set();
  let rescanTimer = null;

  // ---------------------------------------------------------------------------
  // Text and template helpers
  // ---------------------------------------------------------------------------

  function normalizeTemplate(raw) {
    return raw.replace(/\s+/g, ' ').trim();
  }

  function directText(nodes) {
    let out = '';
    for (const node of nodes) {
      if (node.nodeType === 3) out += node.nodeValue;
    }
    return out;
  }

  function isMeaningfulText(text) {
    const normalized = String(text || '').replace(/\s+/g, ' ').trim();
    if (!normalized || !/\p{L}/u.test(normalized)) return false;
    const words = normalized.replace(/\[\[\d+\]\]/g, ' ').trim();
    return /\p{L}/u.test(words);
  }

  /**
   * Skip code-like, file-like and URL-like strings that are often rendered
   * outside <pre>/<code> in GitHub's interface.
   */
  function isTranslatableTemplate(template) {
    const without = template.replace(/\[\[\d+\]\]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!without || !/\p{L}/u.test(without) || without.length > 12000) return false;
    if (/^(?:https?:\/\/|ftp:\/\/|mailto:|www\.)\S+$/i.test(without)) return false;
    if (/^(?:git|npm|pnpm|yarn|npx|curl|wget|cd|ls|sudo|docker|pip|python|node|ssh|gh|brew|apt|make|go|cargo|dotnet|powershell|pwsh)\s+\S/i.test(without)) {
      return false;
    }
    // Repository headings are often plain text such as "owner / repo-name".
    // Keep those identifiers intact even when the words themselves are ordinary English.
    if (/^[^\s/]+\s*\/\s*[^\s/]+$/.test(without)) return false;
    if (/\s/.test(without)) return true;
    const token = without;
    if (/[\/\\_@#`{}<>=;|]/.test(token)) return false;
    if (/^\.[\w.-]+$/.test(token)) return false;
    if (/^[\w-]+(\.[\w-]+)+$/.test(token)) return false; // filenames / domains / versions
    if (/^[a-f0-9]{7,}$/i.test(token)) return false;
    if (/^[a-z][A-Za-z0-9]*[A-Z]/.test(token)) return false; // camelCase / PascalCase identifiers
    if (/^[A-Za-z]+[0-9][A-Za-z0-9-]*$/.test(token)) return false; // e.g. v2, OAuth2
    return true;
  }

  function measureTemplate(template) {
    const expanded = template.replace(/\[\[\d+\]\]/g, ' code ').replace(/\s+/g, ' ').trim();
    const words = expanded.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) || [];
    return { length: expanded.length, words: words.length };
  }

  function isHeading(el) {
    return HEADING_TAGS.has(el.tagName);
  }

  /**
   * Smart mode: long-form prose gets a bilingual rendering (original preserved
   * + translation below), while short labels are replaced in place.
   */
  function shouldBilingual(contextEl, template) {
    const mode = state.settings?.displayMode || 'smart';
    if (mode === 'replace') return false;
    if (!isBlockLike(contextEl)) return false;
    const metrics = measureTemplate(template);
    if (!metrics.length) return false;
    if (mode === 'bilingual') return !isHeading(contextEl);
    if (isHeading(contextEl)) return false;
    const inProse = Boolean(contextEl.closest && contextEl.closest(PROSE_SELECTOR));
    if (inProse) {
      return metrics.length >= 55 || (metrics.words >= 10 && metrics.length >= 40);
    }
    return metrics.length >= 110 || (metrics.words >= 20 && metrics.length >= 80);
  }

  // ---------------------------------------------------------------------------
  // DOM classification
  // ---------------------------------------------------------------------------

  function isCodeElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (CODE_TAGS.has(el.tagName)) return true;
    return el.matches('.highlight, .blob-code, .blob-code-inner, .react-code-text');
  }

  function isSkippedElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.id === 'github-smart-translate-root') return true;
    try {
      return el.matches(SKIP_SELECTOR);
    } catch {
      return false;
    }
  }

  function hasBlockDescendant(el) {
    for (const child of el.children) {
      const tag = child.tagName;
      if (BLOCK_TAGS.has(tag) || CONTAINER_TAGS.has(tag)) return true;
      if (!INLINE_TAGS.has(tag) && !MEDIA_TAGS.has(tag) && hasBlockDescendant(child)) return true;
    }
    return false;
  }

  function isBlockLike(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (BLOCK_TAGS.has(tag)) return true;
    if (INLINE_TAGS.has(tag) || MEDIA_TAGS.has(tag) || CODE_TAGS.has(tag)) return false;
    if (CONTAINER_TAGS.has(tag)) return true;
    return hasBlockDescendant(el);
  }

  /** Elements that should not have their text flattened into a parent sentence. */
  function isFlatOpaque(el) {
    const tag = el.tagName;
    if (MEDIA_TAGS.has(tag)) return true;
    if (el.matches('[hidden], [aria-hidden="true"], [translate="no"], .notranslate, .sr-only, [data-gst-ignore], [data-gst-block], .gst-bilingual, .gst-no-translate')) {
      return true;
    }
    if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA') return true;
    return false;
  }

  /**
   * Flat template used for bilingual prose. Formatting and link markup are
   * flattened into plain text; inline code-like elements become placeholders.
   */
  function buildFlatFromNodes(nodes) {
    let raw = '';
    const tokens = [];
    function walk(node) {
      if (node.nodeType === 3) {
        raw += node.nodeValue;
        return;
      }
      if (node.nodeType !== 1) return;
      if (isCodeElement(node) || node.tagName === 'BR') {
        const index = tokens.length;
        tokens.push(node);
        raw += `[[${index}]]`;
        return;
      }
      if (isFlatOpaque(node)) return;
      for (const child of node.childNodes) walk(child);
    }
    for (const node of nodes) walk(node);
    return { template: normalizeTemplate(raw), tokens };
  }

  /**
   * Structured template for in-place replacement: every child element becomes
   * an ordered placeholder backed by the original (live) DOM element.
   */
  function buildStructuredFromNodes(nodes) {
    let raw = '';
    const tokens = [];
    for (const node of nodes) {
      if (node.nodeType === 3) {
        raw += node.nodeValue;
      } else if (node.nodeType === 1) {
        const index = tokens.length;
        tokens.push(node);
        raw += `[[${index}]]`;
      }
    }
    return { template: normalizeTemplate(raw), tokens };
  }

  function splitTranslation(translation, tokenCount) {
    const parts = [];
    const seen = new Set();
    const pattern = /\[\[(\d+)\]\]/g;
    let last = 0;
    let match;
    while ((match = pattern.exec(translation)) !== null) {
      if (match.index > last) {
        parts.push({ type: 'text', value: translation.slice(last, match.index) });
      }
      const index = Number(match[1]);
      if (index < 0 || index >= tokenCount || seen.has(index)) {
        throw new Error('Translated placeholders are invalid.');
      }
      seen.add(index);
      parts.push({ type: 'token', index });
      last = match.index + match[0].length;
    }
    if (seen.size !== tokenCount) throw new Error('Translated placeholders are incomplete.');
    if (last < translation.length) {
      parts.push({ type: 'text', value: translation.slice(last) });
    }
    return parts;
  }

  function cloneInlineToken(token) {
    const clone = token.cloneNode(true);
    if (clone.nodeType === 1) {
      clone.removeAttribute('id');
      clone.removeAttribute('data-gst-ignore');
      if (clone.tagName !== 'BR') clone.classList.add('gst-inline-code');
      clone.setAttribute('translate', 'no');
    }
    return clone;
  }

  function buildTranslatedNodes(record, translation) {
    const parts = splitTranslation(translation, record.tokens.length);
    return parts.map((part) => {
      if (part.type === 'text') return document.createTextNode(part.value);
      const token = record.tokens[part.index];
      return record.kind === 'bilingual' ? cloneInlineToken(token) : token;
    });
  }

  // ---------------------------------------------------------------------------
  // Translation memo and DOM application
  // ---------------------------------------------------------------------------

  function memoKey(template) {
    return `${state.settings.provider}\u0000${state.settings.targetLang}\u0000${template}`;
  }

  function remember(template, translation) {
    memo.set(memoKey(template), translation);
    if (memo.size > 6000) {
      const oldest = memo.keys().next().value;
      memo.delete(oldest);
    }
  }

  function addRecord(fields) {
    if (!state.enabled || state.viewingOriginal) return null;
    const record = {
      id: ++nextRecordId,
      status: 'pending',
      applied: false,
      error: null,
      ...fields,
    };
    records.set(record.id, record);
    if ((record.kind === 'replace' || record.kind === 'bilingual') && record.element) {
      // Bilingual paragraph records are indexed too, so a framework editing
      // the original paragraph invalidates its old translation instead of
      // leaving a stale record behind and translating the paragraph twice.
      elementRecords.set(record.element, record);
    }
    if (state.phase === 'done' || state.phase === 'empty') state.phase = 'translating';
    return record;
  }

  function applyRecord(record, translation) {
    if (record.kind === 'bilingual') {
      const nodes = buildTranslatedNodes(record, translation);
      const wrapper = document.createElement('span');
      wrapper.className = 'gst-bilingual';
      wrapper.setAttribute('data-gst-ignore', 'true');
      wrapper.setAttribute('data-gst-block', 'true');
      wrapper.setAttribute('translate', 'no');
      wrapper.lang = state.settings.targetLang;
      wrapper.append(...nodes);
      withObserverPaused(() => {
        if (record.element) {
          record.element.appendChild(wrapper);
        } else if (record.afterNode && record.afterNode.parentNode) {
          record.afterNode.parentNode.insertBefore(wrapper, record.afterNode.nextSibling);
        } else {
          throw new Error('The original paragraph is no longer in the page.');
        }
      });
      record.inserted = wrapper;
      record.applied = true;
      return true;
    }

    if (normalizeTemplate(translation) === record.template) return false;
    const nodes = buildTranslatedNodes(record, translation);
    if (record.kind === 'replace') {
      if (!record.element.isConnected) throw new Error('The original element is no longer in the page.');
      withObserverPaused(() => {
        record.element.replaceChildren(...nodes);
      });
      record.renderedDirectNodes = Array.from(record.element.childNodes);
      record.applied = true;
      return true;
    }

    if (record.kind === 'run') {
      if (!record.marker || record.marker.parentNode !== record.parent) {
        throw new Error('The original text region is no longer in the page.');
      }
      withObserverPaused(() => {
        // Element tokens are reused (moved), not cloned, so keep them. Only
        // discard the original source text nodes and any elements the
        // translator did not reference.
        const reused = new Set(nodes.filter((node) => node.nodeType === 1));
        for (const node of nodes) record.parent.insertBefore(node, record.marker);
        for (const original of record.originalNodes) {
          if (!reused.has(original) && original.parentNode === record.parent) {
            record.parent.removeChild(original);
          }
        }
      });
      record.renderedNodes = nodes.filter((node) => node.parentNode === record.parent);
      record.applied = true;
      return true;
    }
    throw new Error('Unknown translation record kind.');
  }

  function computeStats() {
    let total = 0;
    let done = 0;
    let applied = 0;
    let failed = 0;
    let pending = 0;
    for (const record of records.values()) {
      if (!record || record.stale) continue;
      total += 1;
      if (record.status === 'applied') {
        done += 1;
        applied += 1;
      } else if (record.status === 'same') {
        done += 1;
      } else if (record.status === 'failed') {
        failed += 1;
      } else {
        pending += 1;
      }
    }
    return { total, done, applied, failed, pending };
  }

  function restoreRecords() {
    for (const record of records.values()) {
      if (record.kind === 'bilingual') {
        if (record.inserted && record.inserted.parentNode) {
          record.inserted.parentNode.removeChild(record.inserted);
        }
      } else if (record.kind === 'replace') {
        if (record.applied && record.element && record.element.isConnected) {
          try {
            record.element.replaceChildren(...record.originalNodes);
          } catch {
            // A detached or re-rendered element needs no restoration.
          }
        }
      } else if (record.kind === 'run') {
        const parent = record.parent;
        if (record.applied && record.renderedNodes) {
          for (const node of record.renderedNodes) {
            if (node.parentNode === parent) parent.removeChild(node);
          }
        }
        if (record.marker && record.marker.parentNode === parent) {
          if (record.applied) {
            for (const original of record.originalNodes) {
              parent.insertBefore(original, record.marker);
            }
          }
          parent.removeChild(record.marker);
        }
      }
    }
    records = new Map();
    elementRecords = new WeakMap();
    pendingRoots.clear();
    if (rescanTimer) {
      clearTimeout(rescanTimer);
      rescanTimer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Scanning and classification
  // ---------------------------------------------------------------------------

  function processLeafBlock(el) {
    const childNodes = Array.from(el.childNodes);
    const rawDirect = directText(childNodes);
    const directMeaningful = isMeaningfulText(rawDirect);

    if (directMeaningful) {
      const flat = buildFlatFromNodes(childNodes);
      if (isTranslatableTemplate(flat.template) && shouldBilingual(el, flat.template)) {
        addRecord({ kind: 'bilingual', element: el, template: flat.template, tokens: flat.tokens });
        return; // Keep the original prose (including its inline markup) untouched.
      }
      const structured = buildStructuredFromNodes(childNodes);
      if (isTranslatableTemplate(structured.template)) {
        addRecord({
          kind: 'replace',
          element: el,
          template: structured.template,
          tokens: structured.tokens,
          originalNodes: childNodes,
        });
      }
    }
    for (const child of el.children) queueInline(child);
  }

  function queueInline(el) {
    if (!el || el.nodeType !== 1) return;
    if (isSkippedElement(el) || elementRecords.has(el)) return;
    if (isBlockLike(el) && !INLINE_TAGS.has(el.tagName)) {
      processBlock(el);
      return;
    }
    const childElements = Array.from(el.children);
    if (childElements.some((child) => !isSkippedElement(child) && isBlockLike(child) && INLINE_TAGS.has(child.tagName))) {
      processBlock(el);
      return;
    }
    const childNodes = Array.from(el.childNodes);
    if (isMeaningfulText(directText(childNodes))) {
      const structured = buildStructuredFromNodes(childNodes);
      if (isTranslatableTemplate(structured.template)) {
        addRecord({
          kind: 'replace',
          element: el,
          template: structured.template,
          tokens: structured.tokens,
          originalNodes: childNodes,
        });
      }
    }
    for (const child of childElements) queueInline(child);
  }

  function processRun(parent, nodes) {
    const elements = nodes.filter((node) => node.nodeType === 1);
    const rawDirect = directText(nodes);
    if (!isMeaningfulText(rawDirect)) {
      for (const child of elements) queueInline(child);
      return;
    }
    const flat = buildFlatFromNodes(nodes);
    if (isTranslatableTemplate(flat.template) && shouldBilingual(parent, flat.template)) {
      const afterNode = [...nodes].reverse().find((node) => node.nodeType === 1 || node.nodeType === 3);
      if (afterNode) {
        addRecord({
          kind: 'bilingual',
          parentElement: parent,
          afterNode,
          template: flat.template,
          tokens: flat.tokens,
        });
        return;
      }
    }
    const structured = buildStructuredFromNodes(nodes);
    if (isTranslatableTemplate(structured.template) && nodes[0] && nodes[0].parentNode === parent) {
      const marker = document.createComment('gst-run');
      parent.insertBefore(marker, nodes[0]);
      addRecord({
        kind: 'run',
        parent,
        template: structured.template,
        tokens: structured.tokens,
        originalNodes: nodes.slice(),
        marker,
      });
    }
    for (const child of elements) queueInline(child);
  }

  function processBlock(el) {
    if (!el || el.nodeType !== 1) return;
    if (isSkippedElement(el) || elementRecords.has(el)) return;
    if (!el.isConnected) return;

    const runs = [];
    let currentRun = [];
    let hasBlockChildren = false;
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 1 && isBlockLike(child) && !INLINE_TAGS.has(child.tagName)) {
        hasBlockChildren = true;
        if (currentRun.length) {
          runs.push(currentRun);
          currentRun = [];
        }
        if (!isSkippedElement(child)) processBlock(child);
      } else if (child.nodeType === 1 || child.nodeType === 3) {
        currentRun.push(child);
      }
    }
    if (currentRun.length) runs.push(currentRun);
    if (!hasBlockChildren) {
      processLeafBlock(el);
      return;
    }
    for (const run of runs) processRun(el, run);
  }

  function scanNode(root) {
    if (!root) return;
    if (root.nodeType === 3) {
      root = root.parentElement;
      if (!root) return;
    }
    if (root.nodeType !== 1) return;
    if (!root.isConnected) return;
    if (root.id === 'github-smart-translate-root') return;
    if (isSkippedElement(root)) return;
    if (elementRecords.has(root)) return;
    if (isBlockLike(root) && !INLINE_TAGS.has(root.tagName)) {
      processBlock(root);
    } else {
      queueInline(root);
    }
  }

  // ---------------------------------------------------------------------------
  // Background messaging scheduler
  // ---------------------------------------------------------------------------

  function friendlyRuntimeError(error) {
    const raw = String(error && error.message ? error.message : error || '');
    if (/context invalidated/i.test(raw)) {
      return '扩展已更新或重新加载，请刷新此页面后再试。';
    }
    if (/Receiving end does not exist|Could not establish connection/i.test(raw)) {
      return '翻译后台尚未就绪，请稍后重试。';
    }
    return '无法连接扩展后台，请刷新页面后重试。';
  }

  function applyTranslation(record, translation) {
    remember(record.template, translation);
    try {
      const applied = applyRecord(record, translation);
      record.status = applied ? 'applied' : 'same';
      record.error = null;
    } catch (error) {
      record.status = 'failed';
      record.error = '译文无法显示在当前页面结构中，请重试或刷新页面。';
    }
  }

  function takeNextBatch() {
    const limit = state.settings.provider === 'deepseek'
      ? { maxItems: 20, maxChars: 6000 }
      : { maxItems: 20, maxChars: 3200 };
    const batch = [];
    let chars = 0;
    for (const record of records.values()) {
      if (record.status !== 'pending') continue;
      const cached = memo.get(memoKey(record.template));
      if (typeof cached === 'string' && cached) {
        applyTranslation(record, cached);
        continue;
      }
      if (state.error) break;
      if (batch.length && (batch.length >= limit.maxItems || chars + record.template.length > limit.maxChars)) {
        break;
      }
      batch.push(record);
      chars += record.template.length;
    }
    return batch;
  }

  function markBatchFailed(batch, message, code) {
    for (const record of batch) {
      if (records.get(record.id) === record && record.status === 'inflight') {
        record.status = 'failed';
        record.error = message;
      }
    }
    state.error = { message, code: code || 'TRANSLATION_FAILED' };
  }

  function dispatchBatch(batch) {
    for (const record of batch) record.status = 'inflight';
    state.activeRequests += 1;
    const generation = state.generation;
    let request;
    try {
      request = chrome.runtime.sendMessage({
        type: 'GST_TRANSLATE',
        texts: batch.map((record) => record.template),
      });
    } catch (error) {
      state.activeRequests = Math.max(0, state.activeRequests - 1);
      markBatchFailed(batch, friendlyRuntimeError(error), 'RUNTIME_ERROR');
      return;
    }
    Promise.resolve(request)
      .then((response) => {
        if (generation !== state.generation) return;
        state.activeRequests = Math.max(0, state.activeRequests - 1);
        if (!response || response.ok !== true) {
          const message = response && response.error && response.error.message
            ? response.error.message
            : '翻译服务暂时不可用，请稍后重试。';
          markBatchFailed(batch, message, response && response.error && response.error.code);
        } else if (!Array.isArray(response.translations) || response.translations.length !== batch.length) {
          markBatchFailed(batch, '翻译服务返回的结果数量不正确，请重试。', 'BAD_RESPONSE');
        } else {
          for (let i = 0; i < batch.length; i += 1) {
            const record = batch[i];
            if (records.get(record.id) !== record || record.status !== 'inflight') continue;
            const translation = response.translations[i];
            if (typeof translation !== 'string' || !translation.trim()) {
              record.status = 'failed';
              record.error = '翻译服务返回了空译文，请重试。';
              continue;
            }
            applyTranslation(record, translation);
          }
        }
        pump();
      })
      .catch((error) => {
        if (generation !== state.generation) return;
        state.activeRequests = Math.max(0, state.activeRequests - 1);
        markBatchFailed(batch, friendlyRuntimeError(error), 'RUNTIME_ERROR');
        pump();
      });
  }

  function pump() {
    if (!state.settings || !state.enabled || state.viewingOriginal) return;
    while (state.activeRequests < MAX_CONCURRENT_REQUESTS && !state.error) {
      const batch = takeNextBatch();
      if (!batch.length) break;
      dispatchBatch(batch);
    }
    if (state.activeRequests > 0) {
      state.phase = 'translating';
    } else {
      const stats = computeStats();
      if (state.error) {
        state.phase = 'error';
      } else if (stats.failed > 0) {
        state.error = { message: '部分文本未能翻译，请点击重试。', code: 'PARTIAL_FAILURE' };
        state.phase = 'error';
      } else if (stats.pending > 0) {
        state.phase = 'translating';
      } else if (stats.total === 0 || stats.applied === 0) {
        state.phase = 'empty';
      } else {
        state.phase = 'done';
      }
    }
    updateWidget();
  }

  // ---------------------------------------------------------------------------
  // Live page observation (infinite scroll, Turbo, incremental comments, ...)
  // ---------------------------------------------------------------------------

  function attachObserver() {
    if (!state.enabled || state.viewingOriginal || !state.settings) return;
    if (!state.observer) state.observer = new MutationObserver(onMutations);
    if (state.observerAttached) return;
    state.observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    state.observerAttached = true;
  }

  function detachObserver() {
    if (state.observer) state.observer.disconnect();
    state.observerAttached = false;
  }

  function withObserverPaused(fn) {
    const wasAttached = state.observerAttached;
    if (wasAttached) detachObserver();
    try {
      return fn();
    } finally {
      if (wasAttached) attachObserver();
    }
  }

  function isOurNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.id === 'github-smart-translate-root') return true;
    return node.matches('[data-gst-ignore], [data-gst-block]');
  }

  function nodesStillRendered(record) {
    const current = record.element.childNodes;
    const expected = record.renderedDirectNodes || [];
    if (current.length !== expected.length) return false;
    for (let i = 0; i < current.length; i += 1) {
      if (current[i] !== expected[i]) return false;
    }
    return true;
  }

  function invalidateRecord(record, roots) {
    if (!record || records.get(record.id) !== record) return;
    records.delete(record.id);
    if (record.element) elementRecords.delete(record.element);
    if (record.kind === 'bilingual') {
      if (record.inserted && record.inserted.parentNode) {
        record.inserted.parentNode.removeChild(record.inserted);
      }
      if (record.element && record.element.isConnected) roots.push(record.element);
    } else if (record.kind === 'replace') {
      if (record.applied && record.element && record.element.isConnected && nodesStillRendered(record)) {
        // The framework changed a nested token; put our original direct children
        // back first so we translate the new state rather than our own output.
        record.element.replaceChildren(...record.originalNodes);
      }
      if (record.element && record.element.isConnected) roots.push(record.element);
    }
    record.stale = true;
  }

  function findRecordAncestor(el) {
    let current = el;
    while (current && current.nodeType === 1) {
      const record = elementRecords.get(current);
      if (record) return record;
      current = current.parentElement;
    }
    return null;
  }

  function scheduleRoot(root) {
    if (!root || !root.isConnected) return;
    pendingRoots.add(root);
    if (rescanTimer) return;
    rescanTimer = setTimeout(flushRescan, RESCAN_DELAY_MS);
  }

  function flushRescan() {
    rescanTimer = null;
    if (!state.enabled || state.viewingOriginal || !state.settings) {
      pendingRoots.clear();
      return;
    }
    const roots = Array.from(pendingRoots).filter((root) => root.isConnected);
    pendingRoots.clear();
    if (!roots.length) return;
    withObserverPaused(() => {
      for (const root of roots) {
        if (root.isConnected) scanNode(root);
      }
    });
    pump();
  }

  function onMutations(mutations) {
    if (!state.enabled || state.viewingOriginal) return;
    detachObserver();
    const roots = [];
    try {
      for (const mutation of mutations) {
        if (mutation.type === 'characterData') {
          const parent = mutation.target.parentElement;
          if (!parent || parent.closest('#github-smart-translate-root')) continue;
          const record = findRecordAncestor(parent);
          if (record) {
            invalidateRecord(record, roots);
          } else {
            roots.push(parent);
          }
        } else if (mutation.type === 'childList') {
          const target = mutation.target;
          if (target.nodeType === 1) {
            const record = findRecordAncestor(target);
            if (record) invalidateRecord(record, roots);
          }
          for (const added of mutation.addedNodes) {
            if (added.nodeType === 1) {
              if (isOurNode(added)) continue;
              roots.push(added);
            } else if (added.nodeType === 3) {
              const parent = added.parentElement;
              if (parent) {
                const record = findRecordAncestor(parent);
                if (record) invalidateRecord(record, roots);
                else roots.push(parent);
              }
            }
          }
        }
      }
    } finally {
      attachObserver();
    }
    for (const root of roots) scheduleRoot(root);
  }

  // ---------------------------------------------------------------------------
  // Session lifecycle
  // ---------------------------------------------------------------------------

  function beginScan(generation) {
    state.phase = 'scanning';
    updateWidget();
    attachObserver();
    withObserverPaused(() => {
      if (generation === state.generation && document.body) scanNode(document.body);
    });
    if (generation !== state.generation) return;
    pump();
  }

  function startFreshSession() {
    if (!state.settings) return;
    detachObserver();
    restoreRecords();
    state.generation += 1;
    state.activeRequests = 0;
    state.error = null;
    state.enabled = true;
    state.viewingOriginal = false;
    state.phase = 'scanning';
    const generation = state.generation;
    beginScan(generation);
  }

  function stopSession() {
    state.generation += 1;
    detachObserver();
    restoreRecords();
    state.enabled = false;
    state.viewingOriginal = false;
    state.activeRequests = 0;
    state.error = null;
    state.phase = 'idle';
    updateWidget();
  }

  function hideTranslations() {
    if (!state.enabled || state.viewingOriginal) return;
    state.generation += 1;
    detachObserver();
    restoreRecords();
    state.activeRequests = 0;
    state.error = null;
    state.viewingOriginal = true;
    state.phase = 'idle';
    updateWidget();
  }

  function retryTranslation() {
    if (!state.settings) return;
    if (state.viewingOriginal) {
      showTranslations();
      return;
    }
    state.error = null;
    let hasWork = false;
    for (const record of records.values()) {
      if (record.status === 'failed') {
        record.status = 'pending';
        record.error = null;
        hasWork = true;
      } else if (record.status === 'pending') {
        hasWork = true;
      }
    }
    state.enabled = true;
    state.phase = 'translating';
    attachObserver();
    if (hasWork || records.size === 0) {
      if (records.size === 0) startFreshSession();
      else pump();
    } else {
      pump();
    }
    updateWidget();
  }

  function showTranslations() {
    if (!state.settings) return;
    state.enabled = true;
    state.viewingOriginal = false;
    state.generation += 1;
    state.activeRequests = 0;
    state.error = null;
    state.phase = 'scanning';
    const generation = state.generation;
    beginScan(generation);
  }

  function initializeSettings() {
    return Promise.resolve(chrome.runtime.sendMessage({ type: 'GST_GET_SETTINGS' }))
      .then((response) => {
        if (!response || response.ok !== true || !response.settings) {
          throw new Error('No settings response');
        }
        return applySettings(response.settings, true);
      })
      .catch((error) => {
        state.error = { message: friendlyRuntimeError(error), code: 'RUNTIME_ERROR' };
        state.phase = 'error';
        updateWidget();
      });
  }

  async function applySettings(raw, initial) {
    if (!raw || typeof raw !== 'object') return;
    const next = {
      provider: PROVIDERS.has(raw.provider) ? raw.provider : 'free',
      targetLang: TARGET_CODES.has(raw.targetLang) ? raw.targetLang : 'zh-CN',
      displayMode: MODES.has(raw.displayMode) ? raw.displayMode : 'smart',
      autoTranslate: raw.autoTranslate === true,
    };
    const previous = state.settings;
    state.settings = next;
    ensureWidget();
    if (initial || !previous) {
      state.phase = 'idle';
      state.error = null;
      updateWidget();
      if (next.autoTranslate) startFreshSession();
      return;
    }
    const layoutChanged =
      previous.provider !== next.provider ||
      previous.targetLang !== next.targetLang ||
      previous.displayMode !== next.displayMode;
    if (layoutChanged) {
      memo = new Map();
      if (state.enabled && !state.viewingOriginal) {
        startFreshSession();
        return;
      }
    }
    if (next.autoTranslate && !state.enabled && !state.viewingOriginal) {
      startFreshSession();
      return;
    }
    updateWidget();
  }

  function onPossibleNavigation() {
    const key = location.pathname + location.search;
    if (key === state.urlKey) return;
    state.urlKey = key;
    if (!state.settings || !state.enabled) return;
    if (state.viewingOriginal) {
      // A new page starts fresh in the original language.
      state.enabled = false;
      state.viewingOriginal = false;
      state.phase = 'idle';
      updateWidget();
      return;
    }
    state.generation += 1;
    state.activeRequests = 0;
    state.error = null;
    detachObserver();
    restoreRecords();
    state.phase = 'scanning';
    updateWidget();
    if (state.navigationTimer) clearTimeout(state.navigationTimer);
    state.navigationTimer = setTimeout(() => {
      state.navigationTimer = null;
      if (!state.enabled || state.viewingOriginal) return;
      startFreshSession();
    }, NAVIGATION_SETTLE_MS);
  }

  // ---------------------------------------------------------------------------
  // Floating shadow-DOM widget
  // ---------------------------------------------------------------------------

  const WIDGET_CSS = `
    :host { all: initial; }
    .gst-wrap {
      position: fixed; right: 22px; bottom: 22px; z-index: 2147483000;
      display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      pointer-events: none; color-scheme: light;
    }
    .gst-wrap > * { pointer-events: auto; }
    .gst-status {
      display: flex; align-items: center; gap: 8px; box-sizing: border-box;
      max-width: min(350px, calc(100vw - 44px)); padding: 8px 12px; border-radius: 12px;
      background: rgba(255,255,255,.97); color: #1f2328; border: 1px solid rgba(31,35,40,.12);
      box-shadow: 0 8px 28px rgba(31,35,40,.16); font-size: 13px; font-weight: 500; line-height: 1.45;
      overflow-wrap: anywhere;
    }
    .gst-status[hidden] { display: none; }
    .gst-status[data-tone="error"] { color: #a40e26; background: #fff5f5; border-color: #ffcecb; }
    .gst-status[data-tone="done"] { color: #116329; background: rgba(246,255,249,.98); border-color: #aceebb; }
    .gst-spinner {
      width: 14px; height: 14px; flex: none; border-radius: 50%;
      border: 2px solid rgba(9,105,218,.22); border-top-color: #0969da;
      animation: gst-spin .8s linear infinite;
    }
    .gst-spinner[hidden] { display: none; }
    .gst-main {
      appearance: none; -webkit-appearance: none; border: 0; cursor: pointer; margin: 0;
      display: inline-flex; align-items: center; gap: 8px; min-height: 42px; padding: 0 17px 0 14px;
      border-radius: 999px; color: #fff; text-decoration: none;
      background: linear-gradient(135deg, #0969da, #1f6feb);
      box-shadow: 0 8px 24px rgba(9,105,218,.32), inset 0 1px 0 rgba(255,255,255,.22);
      font: 600 14px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      letter-spacing: .01em; white-space: nowrap;
      transition: transform .15s ease, box-shadow .15s ease, filter .15s ease;
    }
    .gst-main:hover { transform: translateY(-1px); filter: brightness(1.05); box-shadow: 0 10px 28px rgba(9,105,218,.4), inset 0 1px 0 rgba(255,255,255,.22); }
    .gst-main:active { transform: translateY(0); }
    .gst-main:focus-visible { outline: 2px solid #0969da; outline-offset: 3px; }
    .gst-main[data-tone="done"] { background: linear-gradient(135deg, #1a7f37, #2da44e); box-shadow: 0 8px 24px rgba(26,127,55,.3), inset 0 1px 0 rgba(255,255,255,.22); }
    .gst-main[data-tone="done"]:hover { box-shadow: 0 10px 28px rgba(26,127,55,.38), inset 0 1px 0 rgba(255,255,255,.22); }
    .gst-main[data-tone="error"] { background: linear-gradient(135deg, #cf222e, #e5534b); box-shadow: 0 8px 24px rgba(207,34,46,.28), inset 0 1px 0 rgba(255,255,255,.2); }
    .gst-main[data-tone="working"] { background: linear-gradient(135deg, #1f6feb, #388bfd); }
    .gst-icon { display: inline-flex; width: 18px; height: 18px; align-items: center; justify-content: center; flex: none; }
    .gst-icon svg { display: block; width: 18px; height: 18px; }
    @keyframes gst-spin { to { transform: rotate(360deg); } }
    @media (max-width: 600px) {
      .gst-wrap { right: 12px; bottom: 12px; }
      .gst-main { min-height: 40px; padding: 0 14px 0 12px; font-size: 13px; }
      .gst-status { font-size: 12px; padding: 7px 10px; max-width: calc(100vw - 24px); }
    }
    @media (prefers-reduced-motion: reduce) {
      .gst-main, .gst-spinner { transition: none; animation: none; }
      .gst-main:hover { transform: none; }
    }
    @media print { .gst-wrap { display: none !important; } }
  `;

  const ICONS = {
    translate: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h9M8.5 3v2c0 4.2-2.6 8-5 10M5 9c1.6 3.2 4.1 5.9 8 7"/><path d="M14 20l4.2-10L22 20M15.5 17h5.2"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7"/></svg>',
    retry: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.7M20 4v4.7h-4.7M20 12a8 8 0 0 1-13.7 5.6L4 15.3M4 20v-4.7h4.7"/></svg>',
    scan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M8 12h8"/></svg>',
  };

  let widget = null;

  function ensureWidget() {
    if (widget && widget.host.isConnected) return widget;
    if (widget && widget.host.parentNode) widget.host.parentNode.removeChild(widget.host);
    const host = document.createElement('div');
    host.id = 'github-smart-translate-root';
    host.setAttribute('data-gst-ignore', 'true');
    host.setAttribute('translate', 'no');
    const shadow = host.attachShadow({ mode: 'open' });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(WIDGET_CSS);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      const style = document.createElement('style');
      style.textContent = WIDGET_CSS;
      shadow.appendChild(style);
    }
    const wrap = document.createElement('div');
    wrap.className = 'gst-wrap';
    wrap.innerHTML =
      '<div class="gst-status" role="status" aria-live="polite" hidden>' +
      '<span class="gst-spinner" hidden></span><span class="gst-status-text"></span></div>' +
      '<button class="gst-main" type="button" data-tone="default">' +
      '<span class="gst-icon"></span><span class="gst-label"></span></button>';
    shadow.appendChild(wrap);
    const button = wrap.querySelector('.gst-main');
    button.addEventListener('click', onMainClick);
    widget = {
      host,
      shadow,
      wrap,
      button,
      icon: wrap.querySelector('.gst-icon'),
      label: wrap.querySelector('.gst-label'),
      status: wrap.querySelector('.gst-status'),
      statusText: wrap.querySelector('.gst-status-text'),
      spinner: wrap.querySelector('.gst-spinner'),
    };
    document.documentElement.appendChild(host);
    return widget;
  }

  function widgetView() {
    if (!state.settings) {
      if (state.phase === 'error' && state.error) {
        return { label: '重试', tone: 'error', icon: 'retry', status: state.error.message, statusTone: 'error', spinner: false };
      }
      return { label: '翻译此页', tone: 'default', icon: 'translate', status: '', statusTone: '', spinner: false };
    }
    const lang = TARGET_LABELS[state.settings.targetLang] || '简体中文';
    if (state.viewingOriginal) {
      return { label: '显示译文', tone: 'default', icon: 'eye', status: '当前显示 GitHub 原文', statusTone: '', spinner: false };
    }
    if (state.phase === 'scanning') {
      return { label: '停止翻译', tone: 'working', icon: 'scan', status: '正在扫描页面…', statusTone: '', spinner: true };
    }
    if (state.phase === 'translating') {
      const stats = computeStats();
      const progress = stats.total > 0 ? ` ${stats.done} / ${stats.total} 段` : '';
      return { label: '停止翻译', tone: 'working', icon: 'translate', status: `正在译为${lang}…${progress}`, statusTone: '', spinner: true };
    }
    if (state.phase === 'done') {
      const stats = computeStats();
      return {
        label: '显示原文',
        tone: 'done',
        icon: 'check',
        status: `已译为${lang} · ${stats.applied} 段`,
        statusTone: 'done',
        spinner: false,
      };
    }
    if (state.phase === 'empty') {
      return { label: '重新扫描', tone: 'default', icon: 'scan', status: '未找到需要翻译的文本', statusTone: '', spinner: false };
    }
    if (state.phase === 'error') {
      const stats = computeStats();
      const suffix = stats.applied > 0 ? ` 已完成 ${stats.applied} 段。` : '';
      const message = state.error && state.error.message ? state.error.message : '翻译失败，请重试。';
      return { label: '重试翻译', tone: 'error', icon: 'retry', status: `${message}${suffix}`, statusTone: 'error', spinner: false };
    }
    return { label: '翻译此页', tone: 'default', icon: 'translate', status: '', statusTone: '', spinner: false };
  }

  function updateWidget() {
    const view = widgetView();
    const current = ensureWidget();
    if (current.label.textContent !== view.label) current.label.textContent = view.label;
    if (current.button.dataset.tone !== view.tone) current.button.dataset.tone = view.tone;
    const iconKey = view.spinner ? 'translate' : view.icon;
    if (current.button.dataset.icon !== iconKey) {
      current.icon.innerHTML = view.spinner ? '' : ICONS[iconKey] || ICONS.translate;
      current.button.dataset.icon = iconKey;
    }
    const status = current.status;
    if (view.status) {
      if (status.hidden) status.hidden = false;
      if (current.statusText.textContent !== view.status) current.statusText.textContent = view.status;
      if (status.dataset.tone !== view.statusTone) status.dataset.tone = view.statusTone;
    } else if (!status.hidden) {
      status.hidden = true;
    }
    if (current.spinner.hidden !== !view.spinner) current.spinner.hidden = !view.spinner;
    const tooltip =
      view.label === '显示原文' ? '暂时隐藏译文，查看 GitHub 原文' :
      view.label === '显示译文' ? '重新显示译文，无需重新翻译' :
      view.label === '停止翻译' ? '停止本次翻译并恢复原文' :
      view.label === '重试翻译' ? '重试尚未完成的翻译' :
      view.label === '重新扫描' ? '重新扫描当前页面' : '将当前页面译为' + (state.settings ? TARGET_LABELS[state.settings.targetLang] : '简体中文');
    if (current.button.title !== tooltip) current.button.title = tooltip;
    if (current.button.getAttribute('aria-label') !== tooltip) current.button.setAttribute('aria-label', tooltip);
  }

  // ---------------------------------------------------------------------------
  // Click handling and bootstrap
  // ---------------------------------------------------------------------------

  function onMainClick() {
    if (!state.settings) {
      if (state.phase === 'error') {
        state.phase = 'idle';
        state.error = null;
        updateWidget();
        void initializeSettings();
      }
      return;
    }
    if (state.viewingOriginal) {
      showTranslations();
      return;
    }
    if (state.phase === 'idle' || state.phase === 'empty') {
      startFreshSession();
      return;
    }
    if (state.phase === 'scanning' || state.phase === 'translating') {
      stopSession();
      return;
    }
    if (state.phase === 'error') {
      retryTranslation();
      return;
    }
    if (state.phase === 'done') {
      const stats = computeStats();
      if (stats.applied > 0) hideTranslations();
      else startFreshSession();
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === 'GST_SETTINGS_CHANGED') {
      void applySettings(message.settings, false);
    }
  });

  for (const eventName of ['turbo:load', 'turbo:render', 'pjax:end', 'soft-nav:end']) {
    document.addEventListener(eventName, onPossibleNavigation);
  }
  window.addEventListener('popstate', onPossibleNavigation);
  window.addEventListener('hashchange', onPossibleNavigation);
  setInterval(onPossibleNavigation, 700);

  ensureWidget();
  updateWidget();
  if (document.body) {
    void initializeSettings();
  } else {
    document.addEventListener('DOMContentLoaded', () => void initializeSettings(), { once: true });
  }
})();
