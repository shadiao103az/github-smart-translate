import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeHtmlEntities,
  groupTexts,
  normalizeTranslation,
  placeholderCounts,
  placeholdersPreserved,
  splitText,
} from '../src/lib/text.mjs';

test('normalizeTranslation cleans whitespace and spaced placeholders', () => {
  assert.equal(normalizeTranslation(null), '');
  assert.equal(normalizeTranslation(42), '');
  assert.equal(
    normalizeTranslation('  你好，\r\n  世界！ \n\n  下一段 [[ 12 ]] 结束  '),
    '你好， 世界！ 下一段 [[12]] 结束',
  );
  assert.equal(normalizeTranslation('  keep   inner   spaces  '), 'keep inner spaces');
});

test('placeholderCounts handles repeated and adjacent tokens', () => {
  const counts = placeholderCounts('A [[0]] and [[0]] / [[12]] / [[x]]');
  assert.deepEqual([...counts.entries()], [['0', 2], ['12', 1]]);
  assert.deepEqual([...placeholderCounts('none').entries()], []);
});

test('placeholdersPreserved requires exact tokens and non-empty output', () => {
  assert.equal(placeholdersPreserved('Run `npm test` on [[0]].', '对 [[0]] 运行 `npm test`。'), true);
  assert.equal(placeholdersPreserved('Hello world', '你好，世界'), true);
  assert.equal(placeholdersPreserved('Hello world', '   '), false);
  assert.equal(placeholdersPreserved('Run [[0]] and [[1]].', '运行 [[0]] 和 [[1]]。'), true);
  assert.equal(placeholdersPreserved('Run [[0]] and [[1]].', '运行 [[0]]。'), false);
  assert.equal(placeholdersPreserved('Run [[0]] and [[1]].', '运行 [[1]] 和 [[0]]。'), true);
  assert.equal(placeholdersPreserved('Run [[0]].', '运行 [[1]]。'), false);
  assert.equal(placeholdersPreserved('Run [[0]].', '运行 [[0]] 和 [[0]]。'), false);
  assert.equal(placeholdersPreserved('Run [[0]].', '运行 [[12]]。'), false);
});

test('splitText keeps short and empty input intact', () => {
  assert.deepEqual(splitText('', 20), []);
  assert.deepEqual(splitText('   ', 20), []);
  assert.deepEqual(splitText('A short sentence.', 20), ['A short sentence.']);
  assert.deepEqual(splitText('A short sentence.', 100), ['A short sentence.']);
});

test('splitText bounds every piece and loses no text', () => {
  const original = 'First sentence here. Second sentence follows! Third one? '
    + `${'lorem ipsum dolor sit amet '.repeat(12)}Final words.`;
  for (const maxChars of [24, 40, 80, 160]) {
    const pieces = splitText(original, maxChars);
    assert.ok(pieces.length > 1);
    for (const piece of pieces) {
      assert.ok(piece.length > 0 && piece.length <= maxChars, `bad length ${piece.length}/${maxChars}`);
      assert.equal(piece, piece.trim());
    }
    assert.equal(pieces.join(' '), original);
  }
});

test('splitText prefers natural boundaries without dropping separators inside text', () => {
  const original = 'alpha beta gamma delta epsilon zeta eta theta';
  const pieces = splitText(original, 22);
  assert.deepEqual(pieces, ['alpha beta gamma delta', 'epsilon zeta eta theta']);
});

test('splitText never cuts through an inline placeholder at a hard boundary', () => {
  const original = `${'x'.repeat(9)}[[12]] end tail`;
  const pieces = splitText(original, 10);
  assert.ok(pieces.every((piece) => piece.length <= 10));
  // A hard cut inside an unbroken run introduces a separator, but the
  // placeholder remains whole and no source characters are lost.
  assert.equal(pieces.join(' ').replace(/\s+/g, ''), original.replace(/\s+/g, ''));
  assert.equal(placeholdersPreserved(original, pieces.join(' ')), true);
  assert.equal(pieces.some((piece) => piece.includes('[[12]]')), true);
});

test('splitText keeps placeholders intact across mixed paragraphs', () => {
  const original = `Use [[0]] and [[1]] in ${'the project documentation '.repeat(8)}`;
  const pieces = splitText(original, 40);
  const joined = pieces.join(' ');
  assert.equal(placeholdersPreserved(original, joined), true);
  for (const piece of pieces) {
    assert.ok(piece.length <= 40);
    assert.equal(placeholdersPreserved(piece, piece), true);
  }
});

test('splitText handles CJK text without spaces', () => {
  const original = '这是一段用于测试长文本切分的中文内容。'.repeat(8);
  const pieces = splitText(original, 30);
  assert.ok(pieces.length > 1);
  for (const piece of pieces) assert.ok(piece.length <= 30);
  assert.equal(pieces.join(''), original);
});

test('groupTexts handles empty, item-count and character limits', () => {
  assert.deepEqual(groupTexts([], { maxItems: 20, maxChars: 100 }), []);
  assert.deepEqual(
    groupTexts(['aa', 'bb', 'cc', 'dd', 'ee'], { maxItems: 2, maxChars: 100 }),
    [['aa', 'bb'], ['cc', 'dd'], ['ee']],
  );
  assert.deepEqual(
    groupTexts(['aaaa', 'bbbb', 'cc', 'dddd'], { maxItems: 10, maxChars: 8 }),
    [['aaaa', 'bbbb'], ['cc', 'dddd']],
  );
  const oversized = 'x'.repeat(100);
  assert.deepEqual(
    groupTexts(['a', oversized, 'b'], { maxItems: 10, maxChars: 8 }),
    [['a'], [oversized], ['b']],
  );
});

test('decodeHtmlEntities decodes common named and numeric entities', () => {
  assert.equal(
    decodeHtmlEntities('A &amp; B &lt;tag&gt; &quot;quote&quot; &#39;single&#39; it&apos;s&nbsp;fine'),
    'A & B <tag> "quote" \'single\' it\'s\u00a0fine',
  );
  assert.equal(decodeHtmlEntities('&#x4F60;&#22909; &#X1F600;'), '你好 😀');
  assert.equal(decodeHtmlEntities('&AMP;&NBSP;'), '&\u00a0');
  assert.equal(decodeHtmlEntities('&unknown; &#x110000; &#99999999;'), '&unknown; &#x110000; &#99999999;');
  assert.equal(decodeHtmlEntities('plain text'), 'plain text');
});
