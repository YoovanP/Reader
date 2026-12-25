import { readFile } from 'node:fs/promises';
import { describe, expect, test } from 'vitest';

import { PARSER_ERRORS } from '../../src/parser/errors.js';
import { parseEPUB } from '../../src/parser/epub.js';
import { parsePDF, reconstructPageText } from '../../src/parser/pdf.js';
import { parseTextFormats } from '../../src/parser/text.js';
import { installDOM } from './_dom.js';

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function bytes(value) {
  if (typeof value === 'string') {
    return new TextEncoder().encode(value).buffer;
  }
  const view = new Uint8Array(value);
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
}

async function fixture(name) {
  return bytes(await readFile(new URL(`../fixtures/${name}`, import.meta.url)));
}

const PNG_BYTES = new Uint8Array([...PNG_HEADER, 1, 2, 3]);

/**
 * JSZip-shaped stand-in for the CDN-loaded library. It serves the fixture's
 * real paths so the EPUB fallback runs end to end without a zip dependency.
 * `overrides` replaces individual entries with a string, bytes, or a function
 * returning bytes (used to simulate failures).
 */
function createFakeJSZip(overrides = {}) {
  const entries = {
    'META-INF/container.xml':
      '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    'OEBPS/content.opf':
      '<package><manifest><item id="ch1" href="Text/chapter-1.xhtml"/></manifest><spine><itemref idref="ch1"/></spine></package>',
    'OEBPS/Text/chapter-1.xhtml':
      '<h1>Opening</h1><p>Readable text.</p><p><img src="../Images/lamp.png" alt="Lamp"><img src="../Images/diagram.svg" alt="Diagram"></p>',
    'OEBPS/Images/lamp.png': PNG_BYTES,
    'OEBPS/Images/diagram.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    ...overrides,
  };
  for (const [path, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete entries[path];
    }
  }

  return {
    async loadAsync() {
      return {
        file(path) {
          if (!(path in entries)) {
            return null;
          }
          const value = entries[path];
          return {
            async async(type) {
              const resolved = typeof value === 'function' ? value(type) : value;
              if (resolved instanceof Error) {
                throw resolved;
              }
              const data =
                typeof resolved === 'string'
                  ? new TextEncoder().encode(resolved)
                  : new Uint8Array(resolved);
              if (type === 'text') {
                return new TextDecoder().decode(data);
              }
              const typeMap = {
                png: 'image/png',
                jpg: 'image/jpeg',
                jpeg: 'image/jpeg',
                gif: 'image/gif',
                webp: 'image/webp',
              };
              const extension = path.split('.').pop().toLowerCase();
              return new Blob([data], { type: typeMap[extension] || 'application/octet-stream' });
            },
          };
        },
      };
    },
  };
}

function setLibrary(name, value) {
  const previous = globalThis[name];
  globalThis[name] = value;
  return () => {
    if (previous === undefined) {
      delete globalThis[name];
    } else {
      globalThis[name] = previous;
    }
  };
}

describe('text parser', () => {
  test('escapes plain text without decoding markup', async () => {
    const result = await parseTextFormats(
      bytes('<script>alert("x")</script> & <b>not markup</b>'),
      'notes.txt',
    );

    expect(result.toc).toEqual([]);
    expect(result.chapters).toHaveLength(1);
    expect(result.chapters[0].content).toBe(
      '<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &lt;b&gt;not markup&lt;/b&gt;</p>',
    );
    expect(result.chapters[0].originalContent).toBe(result.chapters[0].content);
  });

  test('splits Markdown chapters and renders emphasis without nesting blocks in paragraphs', async () => {
    const result = await parseTextFormats(
      bytes('# First\n\nHello *reader* and **friends**, 2 * 3 * 4 snake_case\n\n# Second\n\nEnd.'),
      'book.md',
    );

    expect(result.chapters.map((chapter) => chapter.title)).toEqual(['Section 1', 'Section 2']);
    expect(result.chapters[0].content).toContain('<h1>First</h1>');
    expect(result.chapters[0].content).toContain('<em>reader</em>');
    expect(result.chapters[0].content).toContain('<strong>friends</strong>');
    expect(result.chapters[0].content).toContain('2 <em> 3 </em> 4');
    expect(result.chapters[0].content).not.toMatch(/<p><h1>/);
  });

  test('converts the Markdown fixture into readable chapters', async () => {
    const result = await parseTextFormats(
      bytes(await readFile(new URL('../../test/fixtures/two-chapter.md', import.meta.url))),
      'two-chapter.md',
    );
    expect(result.chapters).toHaveLength(2);
    expect(result.chapters[1].content).toContain('second chapter');
  });

  test('sanitizes HTML into one chapter titled from its heading', async () => {
    const dom = installDOM();
    try {
      const html = await readFile(
        new URL('../fixtures/sanitizer-input.html', import.meta.url),
        'utf8',
      );
      const result = await parseTextFormats(bytes(html), 'fixture-book.html');

      expect(result.chapters).toHaveLength(1);
      expect(result.chapters[0].title).toBe('The Quiet Shelf');
      const content = result.chapters[0].content;
      expect(content).toContain('<strong>text</strong>');
      expect(content).not.toMatch(/<script|<iframe|<style=/i);
      expect(content).not.toContain('fixture');
      expect(result.chapters[0].originalContent).toBe(content);
    } finally {
      dom.restore();
    }
  });

  test('preserves the RTF fallback', async () => {
    const result = await parseTextFormats(
      bytes('{\\rtf1\\ansi Hello \\b reader\\b0 \\par Second line}'),
      'note.rtf',
    );
    expect(result.chapters[0].content).toContain('Hello reader');
    expect(result.chapters[0].content).toContain('Second line');
  });

  test('reports unsupported e-book formats with conversion guidance', async () => {
    for (const extension of ['mobi', 'azw', 'azw3', 'fb2']) {
      await expect(parseTextFormats(bytes('x'), `book.${extension}`)).rejects.toMatchObject({
        code: PARSER_ERRORS.INVALID_FILE,
        message: expect.stringMatching(/Convert this book to EPUB or PDF/),
      });
    }
  });

  test('reports empty and unreadable input with a stable code', async () => {
    const dom = installDOM();
    try {
      await expect(parseTextFormats(bytes('  \n\n '), 'empty.txt')).rejects.toMatchObject({
        code: PARSER_ERRORS.EMPTY_CONTENT,
      });
      await expect(
        parseTextFormats(bytes('<html><body> </body></html>'), 'empty.html'),
      ).rejects.toMatchObject({
        code: PARSER_ERRORS.EMPTY_CONTENT,
      });
      await expect(parseTextFormats('not a buffer', 'book.txt')).rejects.toMatchObject({
        code: PARSER_ERRORS.INVALID_FILE,
      });
    } finally {
      dom.restore();
    }
  });

  test('rejects Markdown that renders no readable text instead of a blank chapter', async () => {
    const dom = installDOM();
    try {
      // Empty, whitespace-only, blank lines, and a non-breaking space all render
      // markup with no visible characters.
      for (const source of ['', '   \n\n\t\n  ', '\n\n\n', '\u00a0', ' \n\n \n']) {
        await expect(parseTextFormats(bytes(source), 'empty.md')).rejects.toMatchObject({
          code: PARSER_ERRORS.EMPTY_CONTENT,
          message: expect.stringMatching(/empty\.md has no readable text/),
        });
      }
    } finally {
      dom.restore();
    }
  });

  test('drops blank Markdown chunks but keeps the readable ones', async () => {
    // The first chunk is a blank line before the first heading.
    const result = await parseTextFormats(bytes('\n\n# Real\n\nWords.'), 'mixed.markdown');
    expect(result.chapters).toHaveLength(1);
    expect(result.chapters[0].content).toContain('<h1>Real</h1>');
    expect(result.chapters[0].content).toContain('Words.');
    expect(result.chapters.every((chapter) => chapter.content !== '<p></p>')).toBe(true);
  });
});

describe('PDF parser', () => {
  test('fails with a library code without preventing the module from loading', async () => {
    const restore = setLibrary('pdfjsLib', undefined);
    try {
      await expect(parsePDF(bytes('%PDF'))).rejects.toMatchObject({
        code: PARSER_ERRORS.LIBRARY_UNAVAILABLE,
      });
    } finally {
      restore();
    }
  });

  test('escapes reconstructed text and keeps line and paragraph structure', () => {
    const html = reconstructPageText([
      { str: 'A', transform: [10, 0, 0, 10, 10, 100], width: 8, height: 10 },
      {
        str: '<img src=x onerror=alert(1)>',
        transform: [10, 0, 0, 10, 20, 100],
        width: 28,
        height: 10,
      },
      { str: 'second line', transform: [10, 0, 0, 10, 10, 86], width: 48, height: 10 },
      { str: 'next paragraph & more', transform: [10, 0, 0, 10, 10, 40], width: 48, height: 10 },
    ]);

    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('next paragraph &amp; more');
    expect(html.match(/<p>/g)).toHaveLength(2);
  });

  test('returns one navigable location per page with outline labels and warnings', async () => {
    const destroyed = [];
    // A self-referencing child entry must not loop; later entries win only when
    // no earlier outline entry covers the same page.
    const outlineEntry = { title: 'Introduction', dest: [1] };
    outlineEntry.items = [outlineEntry];
    const restore = setLibrary('pdfjsLib', {
      GlobalWorkerOptions: {},
      getDocument() {
        return {
          promise: Promise.resolve({
            numPages: 3,
            async getOutline() {
              return [{ title: 'Preface', dest: 'chapter-1' }, outlineEntry, null];
            },
            async getDestination(name) {
              if (name === 'chapter-1') {
                return [{ num: 1 }];
              }
              return [];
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
                    items: [
                      {
                        str: `Readable page ${pageNumber}`,
                        transform: [10, 0, 0, 10, 10, 100],
                        width: 70,
                        height: 10,
                      },
                    ],
                  };
                },
              };
            },
            async destroy() {
              destroyed.push(true);
            },
          }),
        };
      },
    });

    try {
      const progress = [];
      const result = await parsePDF(bytes('%PDF'), (done, total) => progress.push([done, total]));

      expect(result.chapters).toHaveLength(3);
      expect(result.chapters.map((chapter) => chapter.title)).toEqual([
        'Preface',
        'Introduction',
        'Page 3',
      ]);
      expect(result.chapters[0]).toMatchObject({
        pageNumber: 1,
        isPdfPage: true,
        href: 'pdf://page/1',
      });
      expect(result.chapters[1].content).toMatch(/could not be read/i);
      expect(result.warnings).toEqual([2]);
      expect(result.toc).toEqual([
        { label: 'Preface', chapterIndex: 0, pageNumber: 1 },
        { label: 'Introduction', chapterIndex: 1, pageNumber: 2 },
        { label: 'Page 3', chapterIndex: 2, pageNumber: 3 },
      ]);
      expect(progress).toEqual([
        [1, 3],
        [2, 3],
        [3, 3],
      ]);
      expect(destroyed).toHaveLength(1);
    } finally {
      restore();
    }
  });

  test('reports unreadable and empty documents with stable codes', async () => {
    const restore = setLibrary('pdfjsLib', {
      GlobalWorkerOptions: {},
      getDocument({ data }) {
        if (data?.broken) {
          return { promise: Promise.reject(new Error('corrupt xref')) };
        }
        return { promise: Promise.resolve({ numPages: 0 }) };
      },
    });

    try {
      const broken = new Uint8Array([1]);
      broken.broken = true;
      await expect(parsePDF(broken)).rejects.toMatchObject({
        code: PARSER_ERRORS.INVALID_FILE,
        message: expect.stringMatching(/corrupt xref/),
      });
      await expect(parsePDF(bytes('%PDF'))).rejects.toMatchObject({
        code: PARSER_ERRORS.EMPTY_CONTENT,
      });
    } finally {
      restore();
    }
  });
});

  test('destroys the loading task of a rejected PDF so no worker is left running', async () => {
    const destroyed = [];
    const restore = setLibrary('pdfjsLib', {
      GlobalWorkerOptions: {},
      getDocument({ data }) {
        const task = {
          promise: data?.broken
            ? Promise.reject(new Error('corrupt xref'))
            : Promise.resolve({ numPages: 0 }),
          async destroy() {
            destroyed.push(data);
          },
        };
        return task;
      },
    });
    try {
      const broken = new Uint8Array([1]);
      broken.broken = true;
      await expect(parsePDF(broken)).rejects.toMatchObject({
        code: PARSER_ERRORS.INVALID_FILE,
        message: expect.stringMatching(/corrupt xref/),
      });
      // A load that succeeded is released through the document, not the task.
      await expect(parsePDF(bytes('%PDF'))).rejects.toMatchObject({
        code: PARSER_ERRORS.EMPTY_CONTENT,
      });
      expect(destroyed).toEqual([broken]);
    } finally {
      restore();
    }
  });

  test('still reports the load error when the loading task cannot be destroyed', async () => {
    const restore = setLibrary('pdfjsLib', {
      GlobalWorkerOptions: {},
      getDocument() {
        return {
          promise: Promise.reject(new Error('encrypted')),
          async destroy() {
            throw new Error('worker already gone');
          },
        };
      },
    });
    try {
      await expect(parsePDF(bytes('%PDF'))).rejects.toMatchObject({
        code: PARSER_ERRORS.INVALID_FILE,
        message: expect.stringMatching(/encrypted/),
      });
    } finally {
      restore();
    }
  });

describe('EPUB parser', () => {
  test('reports a missing library when neither EPUB.js nor JSZip is available', async () => {
    const dom = installDOM();
    try {
      const error = await parseEPUB(await fixture('epub-image.epub')).catch((reason) => reason);
      expect(error.code).toBe(PARSER_ERRORS.LIBRARY_UNAVAILABLE);
      expect(error.message).toBe('EPUB.js is not available to open this book.');
    } finally {
      dom.restore();
    }
  });

  test('reports the EPUB.js failure reason when only JSZip is missing', async () => {
    const dom = installDOM();
    const restore = setLibrary('ePub', () => {
      throw new Error('epub.js crashed');
    });
    try {
      const error = await parseEPUB(await fixture('epub-image.epub')).catch((reason) => reason);
      expect(error.code).toBe(PARSER_ERRORS.LIBRARY_UNAVAILABLE);
      expect(error.message).toBe(
        'EPUB support is unavailable (EPUB.js failed: epub.js crashed; JSZip did not load)',
      );
    } finally {
      restore();
      dom.restore();
    }
  });

  test('falls back to JSZip, resolves supported images, and hands URLs to the caller', async () => {
    const dom = installDOM();
    const restore = setLibrary('JSZip', createFakeJSZip());
    try {
      const resources = [];
      const result = await parseEPUB(await fixture('sample.epub'), undefined, resources);

      expect(result.chapters).toHaveLength(1);
      expect(result.chapters[0].href).toBe('Text/chapter-1.xhtml');
      expect(result.chapters[0].title).toBe('Opening');
      expect(result.chapters[0].content).toContain('Readable text.');
      expect(result.toc).toEqual([{ label: 'Opening', chapterIndex: 0 }]);
      // The PNG resolves to a Blob URL; the SVG image is dropped entirely.
      expect(result.chapters[0].content).toMatch(
        /<img src="blob:https:\/\/reader\.test\/image\/png\/\d+"/,
      );
      expect(result.chapters[0].content).not.toContain('diagram.svg');
      expect(resources).toHaveLength(1);
      expect(dom.liveObjectURLs()).toEqual(resources);
    } finally {
      restore();
      dom.restore();
    }
  });

  test('sanitizes fallback chapter markup', async () => {
    const dom = installDOM();
    const restore = setLibrary(
      'JSZip',
      createFakeJSZip({
        'OEBPS/Text/chapter-1.xhtml':
          '<h1>Safety</h1><p onclick="x()">Text</p><script>alert(1)</script><iframe src="https://evil.test"></iframe><a href="javascript:alert(1)">link</a><img src="https://evil.test/pixel.png" alt="remote">',
      }),
    );
    try {
      const result = await parseEPUB(await fixture('sample.epub'));
      const content = result.chapters[0].content;
      expect(content).toContain('<p>Text</p>');
      expect(content).not.toMatch(/script|iframe|onclick|javascript:|https:\/\/evil/);
    } finally {
      restore();
      dom.restore();
    }
  });

  test('reports an invalid archive with a stable code', async () => {
    const dom = installDOM();
    const restore = setLibrary('JSZip', createFakeJSZip({ 'META-INF/container.xml': undefined }));
    try {
      await expect(parseEPUB(await fixture('sample.epub'))).rejects.toMatchObject({
        code: PARSER_ERRORS.INVALID_FILE,
        message: expect.stringMatching(/META-INF\/container\.xml not found/),
      });
    } finally {
      restore();
      dom.restore();
    }
  });

  test('revokes the failed EPUB.js attempt URL before using the JSZip fallback', async () => {
    const dom = installDOM();
    const fakeZip = createFakeJSZip();
    const restoreZip = setLibrary('JSZip', fakeZip);
    const restoreEpub = setLibrary('ePub', () => ({
      ready: Promise.resolve(),
      navigation: { toc: [] },
      spine: {
        items: [
          {
            href: 'OEBPS/Text/chapter-1.xhtml',
            idref: 'ch1',
            // Image-only content is dropped, so epub.js yields no chapters.
            async load() {
              return {
                documentElement: {
                  innerHTML:
                    '<html><head><title>Opening</title></head><body><img src="../Images/lamp.png" alt="Lamp"></body></html>',
                },
              };
            },
          },
        ],
      },
      archive: {
        async getBlob() {
          return new Blob([PNG_BYTES], { type: 'image/png' });
        },
      },
      async destroy() {},
    }));
    const created = [];
    const originalCreate = dom.window.URL.createObjectURL;
    dom.window.URL.createObjectURL = (blob) => {
      const url = originalCreate(blob);
      created.push(url);
      return url;
    };
    try {
      const resources = [];
      const result = await parseEPUB(await fixture('sample.epub'), undefined, resources);

      expect(result.chapters).toHaveLength(1);
      // Only the fallback's image remains, and it still points at a live URL
      // even though the empty EPUB.js attempt was cleaned up first.
      expect(resources).toHaveLength(1);
      expect(dom.liveObjectURLs()).toEqual(resources);
      expect(result.chapters[0].content).toContain(`src="${resources[0]}"`);
      expect(created).toContain(resources[0]);
      // The EPUB.js attempt created its URL before the fallback did; that URL
      // was revoked, leaving only the fallback's URL tracked as live.
      expect(created.filter((url) => !dom.liveObjectURLs().includes(url))).toHaveLength(
        created.length - 1,
      );
    } finally {
      restoreEpub();
      restoreZip();
      dom.restore();
    }
  });

  /**
   * EPUB.js stand-in for URL-ownership tests. Each spine entry is
   * `{ id, html?, failAfter? }`: `html` is the chapter body, and `failAfter`
   * makes the NEXT spine item throw, i.e. after this chapter was read (and
   * any image in it was resolved).
   */
  function createFakeEpubJs(spine, { onDestroy } = {}) {
    return () => {
      let pendingFailure = false;
      return {
        ready: Promise.resolve(),
        navigation: { toc: [] },
        spine: {
          items: spine.map(({ id, html: body, failAfter }) => ({
            href: `OEBPS/Text/${id}.xhtml`,
            idref: id,
            async load() {
              if (pendingFailure) {
                throw new Error('spine broke after an earlier chapter');
              }
              pendingFailure = Boolean(failAfter);
              return { documentElement: { innerHTML: `<body>${body}</body>` } };
            },
          })),
        },
        archive: {
          async getBlob(path) {
            return path.endsWith('Images/lamp.png')
              ? new Blob([PNG_BYTES], { type: 'image/png' })
              : null;
          },
        },
        async destroy() {
          if (onDestroy) {
            onDestroy();
          }
        },
      };
    };
  }

  /** Records every Object URL created, so a leaked URL is visible to a test. */  function trackCreatedURLs(dom) {
    const created = [];
    const originalCreate = dom.window.URL.createObjectURL;
    dom.window.URL.createObjectURL = (blob) => {
      const url = originalCreate(blob);
      created.push(url);
      return url;
    };
    return created;
  }

  test('drops an image-only EPUB.js chapter and revokes its image before the fallback', async () => {
    const dom = installDOM();
    // Chapter 1 holds only an image. It carries no text for the reader modes,
    // so it is dropped, and the image it made readable must be revoked rather
    // than parked after the attempt ends empty.
    const restoreZip = setLibrary('JSZip', createFakeJSZip());
    const restoreEpub = setLibrary(
      'ePub',
      createFakeEpubJs([
        { id: 'ch1', html: '<p><img src="../Images/lamp.png" alt="Lamp"></p>' },
        { id: 'ch2', html: '' },
      ]),
    );
    const created = trackCreatedURLs(dom);
    try {
      const resources = [];
      const result = await parseEPUB(await fixture('sample.epub'), undefined, resources);

      // The packaged chapter reads through the JSZip fallback instead.
      expect(result.chapters).toHaveLength(1);
      expect(result.chapters[0].href).toBe('Text/chapter-1.xhtml');
      // Two images were created: the dropped chapter's and the fallback's.
      // Only the fallback's is handed over and live.
      expect(created).toHaveLength(2);
      expect(resources).toEqual([created[1]]);
      expect(dom.liveObjectURLs()).toEqual(resources);
      expect(result.chapters[0].content).toContain(`src="${resources[0]}"`);
    } finally {
      restoreEpub();
      restoreZip();
      dom.restore();
    }
  });

  test('takes over publication and revokes the superseded URL when the fallback wins', async () => {
    const dom = installDOM();
    // The EPUB.js attempt publishes nothing (its only spine item is image-only
    // but the archive yields no blob there), so the JSZip fallback runs with a
    // strict CSP that blocks inline images. The fallback exposes no chapters
    // and the whole parse rejects: nothing the first attempt held may stay.
    const restoreZip = setLibrary(
      'JSZip',
      createFakeJSZip({
        'OEBPS/Text/chapter-1.xhtml': '<h1> </h1>',
      }),
    );
    const restoreEpub = setLibrary(
      'ePub',
      createFakeEpubJs([{ id: 'ch1', html: '<p><img src="../Images/missing.png" alt="Missing"></p>' }]),
    );
    try {
      const resources = [];
      const error = await parseEPUB(await fixture('sample.epub'), undefined, resources).catch(
        (reason) => reason,
      );

      expect(error.code).toBe(PARSER_ERRORS.EMPTY_CONTENT);
      expect(resources).toEqual([]);
      expect(dom.liveObjectURLs()).toEqual([]);
    } finally {
      restoreEpub();
      restoreZip();
      dom.restore();
    }
  });

  test('revokes the partial fallback URL when the JSZip attempt fails midway', async () => {
    const dom = installDOM();
    const restoreZip = setLibrary(
      'JSZip',
      createFakeJSZip({
        'OEBPS/content.opf':
          '<package><manifest><item id="ch1" href="Text/chapter-1.xhtml"/><item id="ch2" href="Text/chapter-2.xhtml"/></manifest><spine><itemref idref="ch1"/><itemref idref="ch2"/></spine></package>',
        'OEBPS/Text/chapter-2.xhtml': () => new Error('corrupt chapter'),
      }),
    );
    try {
      const resources = [];
      const error = await parseEPUB(await fixture('sample.epub'), undefined, resources).catch(
        (reason) => reason,
      );

      // Chapter 1's image was created before the archive failed, and the
      // whole parse rejects: the caller must not receive a dead URL.
      expect(error.code).toBe(PARSER_ERRORS.INVALID_FILE);
      expect(resources).toEqual([]);
      expect(dom.liveObjectURLs()).toEqual([]);
    } finally {
      restoreZip();
      dom.restore();
    }
  });

  test('reads the EPUB.js path, survives one bad spine item, and unloads spine items', async () => {
    const dom = installDOM();
    const unloaded = [];
    const spineItem = ({ idref, fail }) => ({
      href: `OEBPS/Text/${idref}.xhtml`,
      idref,
      async load() {
        if (fail) {
          throw new Error('unreadable spine item');
        }
        return {
          documentElement: {
            innerHTML:
              '<body><h1>Opening</h1><p>Text <img src="../Images/lamp.png" alt="Lamp"></p></body>',
          },
        };
      },
      unload() {
        unloaded.push(idref);
      },
    });
    const restoreEpub = setLibrary('ePub', () => ({
      ready: Promise.resolve(),
      packaging: { metadata: { title: 'Fixture Shelf' } },
      navigation: { toc: [{ label: 'Opening', href: 'OEBPS/Text/chapter-1.xhtml' }] },
      spine: {
        items: [spineItem({ idref: 'ch1' }), spineItem({ idref: 'ch2', fail: true })],
      },
      archive: {
        async getBlob(path) {
          if (path !== 'OEBPS/Images/lamp.png') {
            return null;
          }
          return new Blob([PNG_BYTES], { type: 'image/png' });
        },
      },
      // epub.js opens the book; spine items are loaded through their own hooks.
      async load() {
        return { documentElement: { innerHTML: '<body></body>' } };
      },
      async destroy() {},
    }));
    try {
      const resources = [];
      const result = await parseEPUB(await fixture('sample.epub'), undefined, resources);

      // Chapter 2 fails but the book still opens with chapter 1.
      expect(result.chapters).toHaveLength(1);
      expect(result.chapters[0].title).toBe('Opening');
      expect(result.chapters[0].content).toMatch(/<img src="blob:/);
      expect(result.chapters[0].originalContent).toBe(result.chapters[0].content);
      expect(resources).toHaveLength(1);
      // Only the spine item that loaded owns an unload hook.
      expect(unloaded).toEqual(['ch1']);
    } finally {
      restoreEpub();
      dom.restore();
    }
  });
});
