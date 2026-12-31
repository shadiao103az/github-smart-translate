const PLACEHOLDER_RE = /\[\[(\d+)\]\]/g;

/** Normalise a translation returned by any provider. */
export function normalizeTranslation(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\[\[\s+(\d+)\s+\]\]/g, '[[$1]]')
    .replace(/\s+/g, ' ')
    .trim();
}

export function placeholderCounts(text) {
  const counts = new Map();
  for (const match of String(text).matchAll(PLACEHOLDER_RE)) {
    counts.set(match[1], (counts.get(match[1]) || 0) + 1);
  }
  return counts;
}

/** Every protected inline token must survive translation exactly once. */
export function placeholdersPreserved(source, translated) {
  const expected = placeholderCounts(source);
  if (expected.size === 0) return typeof translated === 'string' && translated.trim().length > 0;
  const actual = placeholderCounts(translated);
  if (actual.size !== expected.size) return false;
  for (const [id, count] of expected) {
    if (actual.get(id) !== count) return false;
  }
  return true;
}

/**
 * Split text into chunks no longer than maxChars, preferring sentence and
 * whitespace boundaries and never cutting through a [[n]] placeholder.
 */
export function splitText(text, maxChars) {
  const value = String(text);
  if (value.length <= maxChars) return value.trim() ? [value] : [];
  const pieces = [];
  let rest = value;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars + 1);
    let cut = -1;
    // Prefer a sentence boundary in the last 45% of the window.
    const minCut = Math.max(1, Math.floor(maxChars * 0.55));
    for (let i = maxChars; i >= minCut; i -= 1) {
      if (/[.!?;。！？；]/.test(window[i - 1]) && /\s/.test(window[i] || ' ')) {
        cut = i;
        break;
      }
    }
    if (cut < 0) {
      for (let i = maxChars; i >= minCut; i -= 1) {
        if (/\s/.test(window[i])) {
          cut = i;
          break;
        }
      }
    }
    if (cut < 0) {
      cut = maxChars;
      // Do not split inside a placeholder token if one straddles the cut.
      // Look in `rest`, not just the prefix: the cut may fall between the two
      // opening brackets, in which case the prefix does not contain "[[".
      const open = rest.lastIndexOf('[[', cut - 1);
      if (open >= 0) {
        const token = /^\[\[\d+\]\]/.exec(rest.slice(open));
        if (token && cut < open + token[0].length) cut = open;
      }
      if (cut <= 0) cut = maxChars;
    }
    const piece = rest.slice(0, cut).trim();
    if (piece) pieces.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

/** Group strings into provider-sized chunks. Long strings are left intact. */
export function groupTexts(texts, { maxItems, maxChars }) {
  const groups = [];
  let current = [];
  let size = 0;
  for (const text of texts) {
    if (current.length && (current.length >= maxItems || size + text.length > maxChars)) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(text);
    size += text.length;
  }
  if (current.length) groups.push(current);
  return groups;
}

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  '#39': "'",
};

/** Decode the small set of HTML entities that public MT APIs tend to emit. */
export function decodeHtmlEntities(value) {
  return String(value)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _;
    })
    .replace(/&([a-z#0-9]+);/gi, (match, name) => {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : match;
    });
}
