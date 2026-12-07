import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePDF, reconstructPageText } from '../src/parser/pdf.js';

test('PDF parser fails locally without preventing the app module from loading', async () => {
  await assert.rejects(
    parsePDF(new ArrayBuffer(0)),
    /PDF support is unavailable because PDF\.js did not load/,
  );
});

test('PDF text reconstruction keeps lines, paragraphs, and safe text', () => {
  const html = reconstructPageText([
    { str: 'A', transform: [10, 0, 0, 10, 10, 100], width: 8, height: 10 },
    { str: 'small', transform: [10, 0, 0, 10, 20, 100], width: 28, height: 10 },
    { str: 'second line', transform: [10, 0, 0, 10, 10, 86], width: 48, height: 10 },
    { str: '<unsafe>', transform: [10, 0, 0, 10, 10, 60], width: 48, height: 10 },
  ]);

  assert.match(html, /A small<br>second line/);
  assert.match(html, /&lt;unsafe&gt;/);
  assert.equal((html.match(/<p>/g) || []).length, 2);
});

test('PDF parser returns one navigable location per page and reports unreadable pages', async () => {
  const previous = globalThis.pdfjsLib;
  globalThis.pdfjsLib = {
    GlobalWorkerOptions: {},
    getDocument() {
      return {
        promise: Promise.resolve({
          numPages: 2,
          async getOutline() {
            return [{ title: 'Introduction', dest: [{ num: 1 }] }];
          },
          async getPageIndex() {
            return 0;
          },
          async getPage(pageNumber) {
            if (pageNumber === 2) {
              throw new Error('broken page');
            }
            return {
              async getTextContent() {
                return {
                  items: [{
                    str: 'Readable page',
                    transform: [10, 0, 0, 10, 10, 100],
                    width: 70,
                    height: 10,
                  }],
                };
              },
            };
          },
        }),
      };
    },
  };

  try {
    const result = await parsePDF(new ArrayBuffer(1));
    assert.equal(result.chapters.length, 2);
    assert.equal(result.chapters[0].title, 'Introduction');
    assert.equal(result.chapters[0].pageNumber, 1);
    assert.match(result.chapters[1].content, /could not be read/i);
    assert.deepEqual(result.warnings, [2]);
  } finally {
    if (previous === undefined) {
      delete globalThis.pdfjsLib;
    } else {
      globalThis.pdfjsLib = previous;
    }
  }
});
