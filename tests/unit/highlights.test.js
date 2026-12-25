import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  buildMarkdown,
  generateHighlightId,
  init,
  isTextCharacter,
  isWhitespace,
  surroundingText,
  visibleText,
} from '../../src/ui/highlights.js';
import { installDOM } from './_dom.js';

/**
 * Harness: a reader root shaped like the app's, with two chapter panels. The
 * controller only reads state/actions, so tests drive it the way the reader
 * does: select text, dispatch mouseup, click popover buttons.
 */
const CHAPTERS = [
  {
    title: 'Opening',
    href: 'chapters/one.xhtml',
    content:
      '<h2>Opening</h2><p>The lamp burned low, and the room grew quiet.</p><p>Outside, rain.</p>',
  },
  {
    title: 'Middle',
    href: 'chapters/two.xhtml',
    content: '<h2>Middle</h2><p>She read the letter twice, then once more.</p>',
  },
];

function readerMarkup(chapters = CHAPTERS) {
  return chapters
    .map(
      (chapter, index) =>
        `<section id="chapter-panel-${index}" data-chapter-index="${index}" class="chapter-section">${chapter.content}</section>`,
    )
    .join('');
}

function makeLibrary() {
  const saved = new Map();
  const calls = { list: 0, save: [], remove: [] };
  return {
    saved,
    calls,
    listHighlights: async (bookId) => {
      calls.list += 1;
      return [...saved.values()].filter((record) => record.bookId === bookId);
    },
    saveHighlight: async (record) => {
      calls.save.push({ ...record });
      saved.set(record.id, { ...record });
    },
    deleteHighlight: async (id) => {
      calls.remove.push(id);
      saved.delete(id);
    },
  };
}

function setup({
  chapters = CHAPTERS,
  bookId = 'book-1',
  currentChapter = 0,
  library,
  goToChapter,
} = {}) {
  const dom = installDOM();
  const root = dom.window.document.createElement('main');
  root.id = 'reader-area';
  root.innerHTML = readerMarkup(chapters);
  dom.window.document.body.appendChild(root);
  const state = { bookId, bookTitle: 'River Book', chapters, currentChapter };
  const actions = {
    libraryDB: library,
    goToChapter:
      goToChapter ||
      (async (index) => {
        state.currentChapter = index;
      }),
  };
  const controller = init(root, { state, actions });
  return { ...dom, root, state, actions, controller };
}

function selectText(dom, startNode, startOffset, endNode, endOffset) {
  const selection = dom.window.getSelection();
  selection.removeAllRanges();
  const range = dom.window.document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  selection.addRange(range);
  return range;
}

/**
 * Offset of the first occurrence of `quote` in a chapter's visible text, the
 * same way the controller counts it (whitespace excluded, text in document
 * order, so headings count).
 */
function visibleOffsetOf(chapter, quote) {
  const dom = active;
  const scratch = dom.window.document.createElement('div');
  scratch.innerHTML = chapter.content;
  const visible = visibleText(scratch);
  const at = visible.indexOf(quote);
  if (at === -1) {
    throw new Error(`"${quote}" is not in the chapter`);
  }
  return { startOffset: at, endOffset: at + quote.length };
}

function dispatch(root, type) {
  root.dispatchEvent(
    new root.ownerDocument.defaultView.Event(type, { bubbles: true, cancelable: true }),
  );
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Press that would arrive before a real click's mouseup/click on a button. */
function pointerDown(element) {
  const MouseEvent = element.ownerDocument.defaultView.MouseEvent;
  element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
}

function click(element) {
  // A real click is preceded by a press; the controller uses it to dismiss a
  // popover that is not the target, so the harness sends it too.
  pointerDown(element);
  element.dispatchEvent(
    new element.ownerDocument.defaultView.MouseEvent('click', { bubbles: true, cancelable: true }),
  );
}

function findByAction(scope, action) {
  return scope.querySelector(`button[data-action="${action}"]`);
}

function marks(root) {
  return [...root.querySelectorAll('mark.reader-highlight')];
}

let active = null;

beforeEach(() => {
  active = null;
});

afterEach(() => {
  active?.controller?.destroy();
  active?.restore();
  active = null;
});

function boot(options) {
  active = setup(options);
  return active;
}

describe('highlight helpers', () => {
  test('classifies visible characters consistently', () => {
    expect(isTextCharacter('a')).toBe(true);
    expect(isTextCharacter(' ')).toBe(true);
    expect(isTextCharacter('\n')).toBe(false);
    expect(isTextCharacter('\t')).toBe(false);
    expect(isTextCharacter('/')).toBe(true);
    expect(isWhitespace(' ')).toBe(true);
    expect(isWhitespace('\n')).toBe(true);
    expect(isWhitespace('a')).toBe(false);
  });

  test('uses only chapter DOM text for paintable anchors', () => {
    const dom = installDOM();
    try {
      const host = dom.window.document.createElement('div');
      host.innerHTML = 'one<br>two<img alt="lamp">.';
      expect(visibleText(host)).toBe('onetwo.');
    } finally {
      dom.restore();
    }
  });

  test('surroundingText skips whitespace-only gaps and clamps at the edges', () => {
    const text = 'abcd\n   efgh';
    expect(surroundingText(text, 0, 1, 3)).toEqual({ prefix: '', suffix: 'bcd' });
    // The suffix walks characters starting at endOffset, so the run of
    // whitespace inside the window is part of the context, while the loop
    // moves past the whitespace gap to reach it.
    expect(surroundingText(text, 4, 5, 8)).toEqual({ prefix: 'abcd', suffix: '   efgh' });
    expect(surroundingText(text, 5, 8, 8)).toEqual({ prefix: 'abcd', suffix: 'efgh' });
    expect(surroundingText(text, text.length, text.length, 2)).toEqual({
      prefix: 'gh',
      suffix: '',
    });
  });

  test('generates sortable, unique-looking ids', () => {
    const first = generateHighlightId(1000, 0.5);
    const second = generateHighlightId(1001, 0.5);
    expect(first).toMatch(/^hl-[0-9a-z]+-[0-9a-z]+$/);
    expect(first).not.toBe(second);
  });

  test('builds Markdown with chapter headings, quotes, notes, and escapes markup', () => {
    const markdown = buildMarkdown(
      [
        { chapterIndex: 1, startOffset: 5, quote: 'second', note: '' },
        {
          chapterIndex: 0,
          startOffset: 2,
          quote: '<b>first</b>\nline two',
          note: '**not bold** & <script>',
        },
      ],
      { title: 'River Book', chapters: CHAPTERS },
    );
    expect(markdown).toBe(
      [
        '# Highlights: River Book',
        '',
        '## Opening',
        '',
        '> \\<b\\>first\\</b\\>',
        '> line two',
        '',
        '**Note:**',
        '\\*\\*not bold\\*\\* \\& \\<script\\>',
        '',
        '## Middle',
        '',
        '> second',
        '',
      ].join('\n'),
    );
  });

  test('keeps literal multiline quotes and notes from becoming structure', () => {
    // Every field below is built at runtime, so the fixture itself never
    // contains the block syntax it is testing.
    const breaks = String.fromCharCode(10);
    const backslash = String.fromCharCode(92);
    const fence = String.fromCharCode(96, 96, 96);
    const quote = ['# quote heading', '- quote item', '-', '> quoted text'].join(breaks);
    const note = [
      '# Heading',
      '',
      '<script>alert(1)</script>',
      '- item',
      '> quote',
      '',
      `${fence}js`,
    ].join(breaks);
    const markdown = buildMarkdown([{ chapterIndex: 0, startOffset: 0, quote, note }]);
    // Headings only ever come from the exporter itself: the literal ones were
    // escaped where they lived.
    expect(markdown.match(/^#+ .*$/gm)).toEqual(['# Highlights', '## Chapter 1']);
    const lines = markdown.split(breaks);
    const quoteStart = lines.indexOf('> ' + backslash + '# quote heading');
    expect(quoteStart).toBeGreaterThan(0);
    expect(lines.slice(quoteStart, quoteStart + 5)).toEqual([
      '> ' + backslash + '# quote heading',
      '> ' + backslash + '- quote item',
      '>',
      '>',
      '> ' + backslash + '> quoted text',
    ]);
    // The note is its own paragraph: every line escaped, blank lines as hard
    // breaks, so it can never split into new blocks.
    const noteStart = lines.indexOf('**Note:**') + 1;
    expect(lines.slice(noteStart, noteStart + 7)).toEqual([
      backslash + '# Heading',
      backslash,
      backslash + '<script' + backslash + '>alert(1)' + backslash + '</script' + backslash + '>',
      backslash + '- item',
      backslash + '> quote',
      backslash,
      backslash + fence + 'js',
    ]);
    expect(markdown).not.toMatch(/(?<!\\)<[a-z]/i);
  });

  test('escapes titles and chapter labels that look like markup', () => {
    const breaks = String.fromCharCode(10);
    const backslash = String.fromCharCode(92);
    const label = '# Chapter' + breaks + 'Two';
    const markdown = buildMarkdown([{ chapterIndex: 0, startOffset: 0, quote: 'q' }], {
      title: '<img src=x> *t*',
      chapters: [{ title: label }],
    });
    // The label becomes the section heading; it cannot split into two lines.
    expect(markdown).toContain(breaks + '## ' + backslash + '# Chapter' + breaks);
    expect(markdown.startsWith('# Highlights: ' + backslash + '<img src=x' + backslash + '>')).toBe(
      true,
    );
  });

  test('renders an explicit empty state and defaults missing chapter labels', () => {
    expect(buildMarkdown([], { title: '' })).toBe('# Highlights\n\n_No highlights yet._\n');
    expect(buildMarkdown([{ chapterIndex: 3, quote: 'q' }], { chapters: [] })).toContain(
      '## Chapter 4',
    );
  });
});

describe('highlights controller', () => {
  test('returns destroy and refresh hooks and survives a missing DOM root', () => {
    const inert = init(null, { state: {}, actions: {} });
    expect(typeof inert.destroy).toBe('function');
    expect(typeof inert.refresh).toBe('function');
    expect(() => inert.destroy()).not.toThrow();
    expect(() => inert.refresh()).not.toThrow();

    const { controller } = boot();
    expect(typeof controller.destroy).toBe('function');
    expect(typeof controller.refresh).toBe('function');
  });

  test('renders already-stored highlights and wraps the anchored text exactly once on re-render', async () => {
    const library = makeLibrary();
    // Boot first so offsets are derived from rendered text.
    const { root, window, controller } = boot({ library });
    const quote = 'lamp burned low';
    library.saved.set('stored-1', {
      id: 'stored-1',
      bookId: 'book-1',
      chapterIndex: 0,
      ...visibleOffsetOf(CHAPTERS[0], quote),
      quote,
      createdAt: 1,
    });
    controller.refresh();
    await flush();

    const found = marks(root);
    expect(found).toHaveLength(1);
    expect(found[0].textContent).toBe(quote);
    expect(found[0].getAttribute('data-highlight-id')).toBe('stored-1');

    // The reader re-renders the chapter from its own source; re-painting must
    // not double-wrap and must not lose adjacent text.
    repaintChapter(root, 0);
    controller.refresh();
    await flush();
    expect(marks(root)).toHaveLength(1);
    expect(root.querySelector('#chapter-panel-0').textContent).toContain(
      'The lamp burned low, and the room grew quiet.',
    );
    expect(root.querySelector('#chapter-panel-0').textContent).not.toContain(quote + quote);
    const outsideReader = [...window.document.querySelectorAll('mark')].filter(
      (mark) => !root.contains(mark),
    );
    expect(outsideReader).toHaveLength(0);
  });

  test('saves a selection through libraryDB and reports it in the sidebar', async () => {
    const library = makeLibrary();
    const { root, window } = boot({ library });
    await flush();

    const quote = 'lamp burned ';
    const expected = visibleOffsetOf(CHAPTERS[0], quote);
    const paragraph = root.querySelector('#chapter-panel-0 p');
    const at = paragraph.firstChild.nodeValue.indexOf(quote);
    selectText(window, paragraph.firstChild, at, paragraph.firstChild, at + quote.length);
    dispatch(root, 'mouseup');
    await flush();

    const popover = window.document.getElementById('highlight-popover');
    expect(popover).toBeTruthy();
    expect(popover.hidden).toBe(false);
    expect(popover.getAttribute('role')).toBe('dialog');
    expect(popover.getAttribute('aria-label')).toBe('Highlight selection');

    popover.querySelector('[data-field="color"]').value = 'green';
    click(findByAction(popover, 'save'));
    await flush();

    expect(library.calls.save).toHaveLength(1);
    const [record] = library.calls.save;
    expect(record).toMatchObject({
      bookId: 'book-1',
      chapterIndex: 0,
      ...expected,
      quote,
      chapterHref: 'chapters/one.xhtml',
      color: 'green',
    });
    expect(record.id).toMatch(/^hl-/);
    expect(marks(root)).toHaveLength(1);
    expect(marks(root)[0].textContent).toBe(quote);

    const sidebar = window.document.getElementById('highlights-sidebar');
    expect(sidebar.querySelectorAll('.highlight-entry')).toHaveLength(1);
  });

  test('positions the selection anchor by visible text so line breaks are not counted', async () => {
    const library = makeLibrary();
    const chapters = [{ title: 'Wrapped', content: '<p>Alpha<br>Beta <em>Gamma</em> Delta</p>' }];
    const { root, window } = boot({ library, chapters });
    await flush();

    const paragraph = root.querySelector('p');
    // Select "Beta Gamma" across a <br> and the <em> boundary.
    const beta = [...paragraph.childNodes].find(
      (node) => node.nodeType === 3 && node.textContent.includes('Beta'),
    );
    const gamma = paragraph.querySelector('em').firstChild;
    selectText(window, beta, 0, gamma, 5);
    dispatch(root, 'mouseup');
    await flush();
    click(findByAction(window.document.getElementById('highlight-popover'), 'save'));
    await flush();

    const [record] = library.calls.save;
    expect(record.quote).toBe('Beta Gamma');
    // The <br> adds no visible-text offset, so the anchor is exactly where the
    // visible string "AlphaBeta Gamma Delta" places it.
    expect(record).toMatchObject(visibleOffsetOf(chapters[0], 'Beta Gamma'));
    // "Alpha" ends the first text node and the <br> contributes nothing, so the
    // anchor starts exactly where those visible characters end.
    expect(record.startOffset).toBe(
      [...paragraph.firstChild.nodeValue].filter(isTextCharacter).length,
    );
    // Re-render and repaint: the anchor still lands on the same text.
    root.querySelector('#chapter-panel-0').innerHTML = chapters[0].content;
    active.controller.refresh();
    await flush();
    expect(marks(root).map((mark) => mark.textContent)).toEqual(['Beta Gamma']);
  });

  test('anchors text after an image and keeps Unicode offsets and punctuation', async () => {
    const library = makeLibrary();
    const emoji = String.fromCodePoint(0x1f680);
    const chapters = [{ title: 'Maps', content: `<p>${emoji} <img alt="Map">Open /read.</p>` }];
    const { root, window } = boot({ library, chapters });
    await flush();

    const paragraph = root.querySelector('p');
    const target = paragraph.lastChild;
    const quote = 'Open /read';
    selectText(window, target, 0, target, quote.length);
    dispatch(root, 'mouseup');
    await flush();
    click(findByAction(window.document.getElementById('highlight-popover'), 'save'));
    await flush();

    expect(library.calls.save[0]).toMatchObject({
      quote,
      startOffset: 3,
      endOffset: 3 + quote.length,
      prefix: emoji + ' ',
      suffix: '.',
    });
    expect(marks(root).map((mark) => mark.textContent)).toEqual([quote]);
  });

  test('reports storage problems instead of silently pretending to save', async () => {
    const { root, window } = boot({ library: undefined });
    await flush();

    const paragraph = root.querySelector('#chapter-panel-0 p');
    selectText(window, paragraph.firstChild, 0, paragraph.firstChild, 3);
    dispatch(root, 'mouseup');
    await flush();
    click(findByAction(window.document.getElementById('highlight-popover'), 'save'));
    await flush();

    expect(marks(root)).toHaveLength(0);
    const status = window.document.getElementById('highlights-status');
    expect(status.textContent).toMatch(/library storage/i);
    expect(status.getAttribute('role')).toBe('alert');
  });

  test('jumps to a highlight in another chapter through actions.goToChapter', async () => {
    const library = makeLibrary();
    const visited = [];
    const goToChapter = async (index) => {
      visited.push(index);
      // The reader swaps rendered chapter content and updates state; it never
      // replaces the reader root itself (that would drop the app's own chrome).
      active.state.currentChapter = index;
      active.root.querySelectorAll('.chapter-section').forEach((panel) => panel.remove());
      active.root.insertAdjacentHTML(
        'beforeend',
        readerMarkup([active.state.chapters[index]]) || '',
      );
      const panel = active.root.querySelector('.chapter-section');
      panel.id = `chapter-panel-${index}`;
      panel.setAttribute('data-chapter-index', String(index));
      // The reader re-renders that chapter from source and repaints it, so the
      // stored anchor is painted by the repaint rather than by the jump.
      active.controller.refresh();
    };
    const { root, window } = boot({ library, goToChapter });
    library.saved.set('stored-2', {
      id: 'stored-2',
      bookId: 'book-1',
      chapterIndex: 1,
      ...visibleOffsetOf(CHAPTERS[1], 'letter twice'),
      quote: 'letter twice',
      chapterHref: 'chapters/two.xhtml',
      createdAt: 2,
    });
    active.controller.refresh();
    await flush();

    const toggle = findByAction(root, 'toggle-highlights');
    click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const sidebar = window.document.getElementById('highlights-sidebar');
    expect(sidebar.classList.contains('hidden')).toBe(false);

    click(findByAction(sidebar, 'jump'));
    await flush();
    await flush();

    expect(visited).toEqual([1]);
    const found = marks(root);
    expect(found).toHaveLength(1);
    expect(found[0].textContent).toBe('letter twice');
    expect(found[0].classList.contains('reader-highlight-focus')).toBe(true);
  });

  test('re-finds moved text by its quote and reports text that is gone instead of guessing', async () => {
    const library = makeLibrary();
    const quote = 'burned low';
    const { root, window, controller } = boot({ library });
    // Stored anchor points near the start of the chapter (inside "Opening"),
    // while the quote lives much further in: only a quote search can find it.
    const stale = visibleOffsetOf(CHAPTERS[0], 'Op');
    library.saved.set('moved', {
      id: 'moved',
      bookId: 'book-1',
      chapterIndex: 0,
      startOffset: stale.startOffset,
      endOffset: stale.startOffset + 'burned low'.length,
      quote,
      prefix: 'The lamp ',
      suffix: ', and',
      createdAt: 3,
    });
    controller.refresh();
    await flush();
    click(findByAction(root, 'toggle-highlights'));

    const sidebar = window.document.getElementById('highlights-sidebar');
    click(findByAction(sidebar, 'jump'));
    await flush();
    await flush();

    const found = marks(root);
    expect(found).toHaveLength(1);
    expect(found[0].textContent).toBe(quote);
    expect(found[0].classList.contains('reader-highlight-focus')).toBe(true);
    expect(window.document.getElementById('highlights-status').textContent).toMatch(
      /located by its text/,
    );

    // The jump selected the quote; the reader re-renders and the text is gone.
    controller.refresh();
    await flush();
    root.querySelector('#chapter-panel-0 p').firstChild.nodeValue = 'Nothing matches here.';
    click(findByAction(sidebar, 'jump'));
    // Resolution retries every 50ms before giving up.
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(window.document.getElementById('highlights-status').textContent).toMatch(
      /no longer in Opening/,
    );
  });

  test('removes a highlight from storage when the sidebar entry is removed', async () => {
    const library = makeLibrary();
    const { root, window } = boot({ library });
    library.saved.set('gone', {
      id: 'gone',
      bookId: 'book-1',
      chapterIndex: 1,
      ...visibleOffsetOf(CHAPTERS[1], 'She'),
      quote: 'She',
      createdAt: 4,
    });
    active.controller.refresh();
    await flush();
    click(findByAction(root, 'toggle-highlights'));

    const sidebar = window.document.getElementById('highlights-sidebar');
    expect(marks(root)).toHaveLength(1);
    click(findByAction(sidebar, 'delete-entry'));
    await flush();

    expect(library.calls.remove).toEqual(['gone']);
    expect(marks(root)).toHaveLength(0);
    expect(sidebar.querySelectorAll('.highlight-entry')).toHaveLength(0);
    expect(sidebar.querySelector('.highlight-empty')).toBeTruthy();
  });

  test('exports local Markdown through a Blob URL download', async () => {
    const library = makeLibrary();
    const { root, downloads, liveObjectURLs } = boot({ library });
    library.saved.set('export-1', {
      id: 'export-1',
      bookId: 'book-1',
      chapterIndex: 0,
      ...visibleOffsetOf(CHAPTERS[0], 'lamp burned '),
      quote: 'lamp burned ',
      note: 'Remember this.',
      createdAt: 5,
    });
    active.controller.refresh();
    await flush();

    click(findByAction(root, 'toggle-highlights'));
    const exportButton = findByAction(root, 'export');
    expect(exportButton.disabled).toBe(false);
    click(exportButton);
    await flush();

    expect(downloads).toHaveLength(1);
    const [download] = downloads;
    expect(download.filename).toBe('River Book highlights.md');
    expect(download.blob.type).toContain('text/markdown');
    expect(download.url.startsWith('blob:')).toBe(true);
    expect(liveObjectURLs()).toContain(download.url);
    expect(await download.text()).toBe(
      [
        '# Highlights: River Book',
        '',
        '## Opening',
        '',
        // The stored quote starts after "lamp burned": trailing white space is
        // outside the anchor and therefore outside the exported quote.
        '> lamp burned',
        '',
        '**Note:**',
        'Remember this.',
        '',
      ].join('\n'),
    );
  });

  test('refreshes when a different book is loaded and ignores stale loads', async () => {
    const library = makeLibrary();
    const { root, window, controller } = boot({ library });
    const offsets = visibleOffsetOf(CHAPTERS[0], 'The');
    library.saved.set('a', {
      id: 'a',
      bookId: 'book-1',
      chapterIndex: 0,
      ...offsets,
      quote: 'The',
      createdAt: 1,
    });
    library.saved.set('b', {
      id: 'b',
      bookId: 'book-2',
      chapterIndex: 0,
      ...offsets,
      quote: 'The',
      createdAt: 2,
    });
    controller.refresh();
    await flush();
    expect(marks(root).map((mark) => mark.getAttribute('data-highlight-id'))).toEqual(['a']);

    controller.refresh('book-2');
    await flush();
    expect(marks(root).map((mark) => mark.getAttribute('data-highlight-id'))).toEqual(['b']);
    expect(
      window.document.getElementById('highlights-sidebar').querySelectorAll('.highlight-entry'),
    ).toHaveLength(1);
  });

  test('reports a load failure without breaking the reader', async () => {
    const library = makeLibrary();
    library.listHighlights = async () => {
      throw new Error('quota');
    };
    const { window } = boot({ library });
    await flush();
    expect(window.document.getElementById('highlights-status').textContent).toMatch(
      /could not be loaded/i,
    );
    expect(
      window.document.getElementById('highlights-sidebar').querySelector('.highlight-empty')
        .textContent,
    ).toMatch(/could not be loaded/i);
  });

  test('keeps quotes and notes inert when they contain markup', async () => {
    const library = makeLibrary();
    const { root, window, downloads } = boot({ library });
    // A stored quote/note containing markup must never become live nodes.
    library.saved.set('xss', {
      id: 'xss',
      bookId: 'book-1',
      chapterIndex: 0,
      ...visibleOffsetOf(CHAPTERS[0], 'Opening'),
      quote: '<img src=x onerror=alert(1)>',
      note: '<script>alert(2)</script>',
      createdAt: 1,
    });
    active.controller.refresh();
    await flush();
    click(findByAction(root, 'toggle-highlights'));

    const sidebar = window.document.getElementById('highlights-sidebar');
    expect(sidebar.querySelector('img')).toBeNull();
    expect(sidebar.querySelector('script')).toBeNull();
    expect(sidebar.querySelector('.highlight-note').textContent).toBe('<script>alert(2)</script>');

    click(findByAction(sidebar, 'export'));
    await flush();
    const markdown = await downloads[0].text();
    const escaped = String.fromCharCode(92);
    // Quotes and notes are copied with their markup escaped and their text
    // intact: no tag, image, or script can survive the export.
    const imageLine = markdown
      .split(String.fromCharCode(10))
      .find((line) => line.includes('img src=x'));
    expect(imageLine).toBeTruthy();
    expect(imageLine.startsWith('> ')).toBe(true);
    expect(imageLine).not.toMatch(/(?<!\\)<[a-z]/i);
    expect(imageLine.replaceAll(escaped, '')).toContain('<img src=x onerror=alert(1)>');
    expect(markdown).toContain(
      escaped + '<script' + escaped + '>alert(2)' + escaped + '</script' + escaped + '>',
    );
    expect(markdown).not.toMatch(/(?<!\\)<[a-z]/i);
  });

  test('injects the full UI stylesheet including popover and sidebar rules', async () => {
    const { window } = boot();
    await flush();
    const style = window.document.getElementById('readrot-highlights-styles');
    expect(style).toBeTruthy();
    const css = style.textContent;
    // The popover must be fixed-positioned so it floats above the reader.
    expect(css).toMatch(/\.highlight-popover\s*\{[^}]*position:\s*fixed/s);
    expect(css).toMatch(/\.highlight-popover\s*\{[^}]*z-index:\s*70/s);
    // Sidebar, list, status, and entry styles must all be present.
    expect(css).toContain('.highlights-sidebar');
    expect(css).toContain('.highlights-list');
    expect(css).toContain('.highlights-status');
    expect(css).toContain('.highlight-entry');
    expect(css).toContain('.highlight-empty');
    expect(css).toContain('.highlights-toggle-host');
  });

  test('a new selection clears stale preview marks from the previous one', async () => {
    const library = makeLibrary();
    const { root, window } = boot({ library });
    await flush();

    // First selection: show the popover, which paints preview marks.
    const paragraph = root.querySelector('#chapter-panel-0 p');
    const first = paragraph.firstChild;
    selectText(window, first, 0, first, 3);
    dispatch(root, 'mouseup');
    await flush();
    const previewMarks = [...root.querySelectorAll('mark.reader-highlight-preview')];
    expect(previewMarks.length).toBeGreaterThan(0);

    // Second selection elsewhere: the old preview marks must be unwrapped.
    const second = root.querySelector('#chapter-panel-1 p').firstChild;
    selectText(window, second, 0, second, 3);
    dispatch(root, 'mouseup');
    await flush();

    const remaining = [...root.querySelectorAll('mark.reader-highlight-preview')];
    // Only the new selection's preview marks remain, none from the first.
    expect(remaining.length).toBeGreaterThan(0);
    for (const mark of previewMarks) {
      expect(mark.isConnected).toBe(false);
    }
    // The chapter text is intact: no leftover wrappers, no lost text.
    expect(root.querySelector('#chapter-panel-0').textContent).toContain(
      'The lamp burned low, and the room grew quiet.',
    );
  });

  test('falls back to yellow when saving with an unrecognized color', async () => {
    const library = makeLibrary();
    const { root, window } = boot({ library });
    await flush();

    const paragraph = root.querySelector('#chapter-panel-0 p');
    selectText(window, paragraph.firstChild, 0, paragraph.firstChild, 3);
    dispatch(root, 'mouseup');
    await flush();

    const popover = window.document.getElementById('highlight-popover');
    // Force an invalid color value onto the select element.
    const colorSelect = popover.querySelector('[data-field="color"]');
    const rogue = window.document.createElement('option');
    rogue.value = 'chartreuse';
    rogue.textContent = 'Chartreuse';
    colorSelect.append(rogue);
    colorSelect.value = 'chartreuse';

    click(findByAction(popover, 'save'));
    await flush();

    expect(library.calls.save).toHaveLength(1);
    expect(library.calls.save[0].color).toBe('yellow');
  });

  test('destroy removes chrome, listeners, and highlight wrappers, and handles rerenders', async () => {
    const library = makeLibrary();
    const { root, window, controller } = boot({ library });
    library.saved.set('keep', {
      id: 'keep',
      bookId: 'book-1',
      chapterIndex: 0,
      ...visibleOffsetOf(CHAPTERS[0], 'The'),
      quote: 'The',
      createdAt: 1,
    });
    controller.refresh();
    await flush();
    expect(marks(root)).toHaveLength(1);

    controller.destroy();
    expect(marks(root)).toHaveLength(0);
    expect(root.textContent).toContain('The lamp burned low');
    expect(window.document.getElementById('highlight-popover')).toBeNull();
    expect(window.document.getElementById('highlights-sidebar')).toBeNull();
    expect(window.document.getElementById('readrot-highlights-styles')).toBeNull();
    expect(findByAction(root, 'toggle-highlights')).toBeNull();

    // Nothing responds after teardown.
    const paragraph = root.querySelector('#chapter-panel-0 p');
    selectText(window, paragraph.firstChild, 4, paragraph.firstChild, 8);
    dispatch(root, 'mouseup');
    await flush();
    expect(window.document.getElementById('highlight-popover')).toBeNull();

    // A refresh after destroy must not throw or resurrect anything.
    expect(() => controller.refresh()).not.toThrow();
    await flush();
    expect(window.document.getElementById('highlights-sidebar')).toBeNull();
    expect(() => controller.destroy()).not.toThrow();
  });
});

describe('highlights regressions', () => {
  const CROSS_CONTENT =
    '<h2 id="h">Opening</h2><p id="p1">The lamp <em id="e">burned</em> low.</p>' +
    '<p id="p2">Outside, <strong>rain</strong> falls.</p><p id="p3">End.</p>';
  const CROSS_QUOTE = 'OpeningThe lamp burned low.Outside, ';
  const crossChapters = [{ title: 'Crossing', href: 'chapters/one.xhtml', content: CROSS_CONTENT }];

  function crossHighlight(overrides = {}) {
    return {
      id: 'cross',
      bookId: 'book-1',
      chapterIndex: 0,
      startOffset: 0,
      endOffset: CROSS_QUOTE.length,
      quote: CROSS_QUOTE,
      createdAt: 1,
      ...overrides,
    };
  }

  test('paints a selection crossing blocks inside each block without splitting or duplicating structure', async () => {
    const library = makeLibrary();
    const { root, controller } = boot({ library, chapters: crossChapters });
    const panel = root.querySelector('#chapter-panel-0');
    const originalHTML = panel.innerHTML;
    // The stored quote runs from the heading through the first paragraph and
    // into the next paragraph: it only makes sense spread over three blocks.
    library.saved.set('cross', crossHighlight());
    controller.refresh();
    await flush();

    const found = marks(root);
    expect(found.length).toBeGreaterThan(1);
    expect(found.map((mark) => mark.textContent).join('')).toBe(CROSS_QUOTE);
    expect(found.every((mark) => mark.getAttribute('data-highlight-id') === 'cross')).toBe(true);
    for (const id of ['h', 'p1', 'e', 'p2', 'p3']) {
      expect(panel.querySelector(`#${id}`)).toBeTruthy();
    }
    expect(panel.children).toHaveLength(4);
    expect(panel.querySelector('h2 > mark.reader-highlight').textContent).toBe('Opening');
    // The first paragraph's own visible text is one portion, even though it
    // contains the inline <em>; the next paragraph gets its own portion.
    const portions = [...panel.querySelectorAll('mark.reader-highlight')];
    expect(portions[0].parentNode).toBe(panel.querySelector('h2'));
    expect(portions[1]).toBe(panel.querySelector('#p1 > mark.reader-highlight'));
    expect(portions[1].textContent).toBe('The lamp burned low.');
    expect(portions[2]).toBe(panel.querySelector('#p2 > mark.reader-highlight'));
    expect(portions[2].textContent).toBe('Outside, ');
    expect(found.every((mark) => mark.closest('h2, p, em, strong'))).toBe(true);
    expect(panel.textContent).toBe('OpeningThe lamp burned low.Outside, rain falls.End.');

    // Destroy unwraps every portion and restores the exact source markup.
    controller.destroy();
    expect(root.querySelectorAll('mark')).toHaveLength(0);
    expect(panel.innerHTML).toBe(originalHTML);
  });

  test('selecting across blocks saves one aligned anchor and paints each block', async () => {
    const library = makeLibrary();
    const content = '<p id="p1">First paragraph ends</p><ul><li id="li">item one</li></ul>';
    const chapters = [{ title: 'Blocks', content }];
    const { root, window } = boot({ library, chapters });
    await flush();
    const first = root.querySelector('#p1').firstChild;
    const item = root.querySelector('#li').firstChild;
    const start = first.nodeValue.indexOf('ends');
    const end = item.nodeValue.length;
    selectText(window, first, start, item, end);
    dispatch(root, 'mouseup');
    await flush();
    click(findByAction(window.document.getElementById('highlight-popover'), 'save'));
    await flush();

    const [record] = library.calls.save;
    expect(record).toMatchObject({ quote: 'endsitem one' });
    const text = visibleText(root.querySelector('#chapter-panel-0'));
    expect(text.slice(record.startOffset, record.endOffset)).toBe(record.quote);
    // The list survives; both blocks carry their own portion.
    expect(root.querySelector('#chapter-panel-0 ul > li#li')).toBeTruthy();
    expect(root.querySelector('#p1 > mark').textContent).toBe('ends');
    expect(root.querySelector('#li > mark').textContent).toBe('item one');
    expect(root.querySelectorAll('mark')).toHaveLength(2);

    active.controller.destroy();
    expect(root.querySelector('#chapter-panel-0').innerHTML).toBe(content);
  });

  test('rejects an overlong selection instead of storing a truncated quote', async () => {
    const library = makeLibrary();
    const long = 'word '.repeat(500).trim();
    const chapters = [{ title: 'Long', content: `<p>${long}</p>` }];
    const { root, window } = boot({ library, chapters });
    await flush();
    const text = root.querySelector('p').firstChild;
    selectText(window, text, 0, text, text.nodeValue.length);
    dispatch(root, 'mouseup');
    await flush();
    const popover = window.document.getElementById('highlight-popover');
    expect(findByAction(popover, 'save').disabled).toBe(true);
    click(findByAction(popover, 'save'));
    await flush();
    expect(library.calls.save).toHaveLength(0);
    expect(window.document.getElementById('highlights-status').textContent).toMatch(/too long/);
    expect(marks(root)).toHaveLength(0);
  });

  test('a jump needs matching context when another identical quote exists', async () => {
    const library = makeLibrary();
    const chapters = [
      { title: 'Twice', content: '<p>Alpha the lamp burned. Beta the lamp burned.</p>' },
    ];
    const { root, window, controller } = boot({ library, chapters });
    // Stored offsets hold copy #1, but the stored context belongs to copy #2.
    const quote = 'the lamp burned';
    library.saved.set('dupe', {
      id: 'dupe',
      bookId: 'book-1',
      chapterIndex: 0,
      startOffset: 0,
      endOffset: quote.length,
      quote,
      prefix: 'Beta ',
      suffix: '.',
      createdAt: 1,
    });
    controller.refresh();
    await flush();
    // Painting never guesses either: both offsets and context must agree.
    expect(marks(root)).toHaveLength(0);

    click(findByAction(root, 'toggle-highlights'));
    click(findByAction(window.document.getElementById('highlights-sidebar'), 'jump'));
    await flush();
    await flush();

    // Copy #2 starts at offset 28: "Alpha the lamp burned. Beta " is 28 chars.
    const found = marks(root);
    expect(found).toHaveLength(1);
    const text = visibleText(root.querySelector('#chapter-panel-0'));
    expect(text.indexOf(quote, 21)).toBe(28);
    expect(text.slice(0, 28).endsWith('Beta ')).toBe(true);
    // The painted mark wraps copy #2, the copy whose stored context matches.
    expect(found[0].previousSibling?.nodeValue?.endsWith('Beta ')).toBe(true);
    expect(window.document.getElementById('highlights-status').textContent).toMatch(
      /located by its text/,
    );
  });

  test('a unique quote outside the stored offsets is found even past the old chapter end', async () => {
    const library = makeLibrary();
    const chapters = [{ title: 'Short', content: '<p>Alpha beta gamma delta epsilon.</p>' }];
    const { root, window, controller } = boot({ library, chapters });
    const { endOffset } = visibleOffsetOf(chapters[0], 'gamma');
    library.saved.set('outside', {
      id: 'outside',
      bookId: 'book-1',
      chapterIndex: 0,
      // Both stored offsets sit past the end of the shorter chapter text.
      startOffset: endOffset + 40,
      endOffset: endOffset + 45,
      quote: 'gamma',
      prefix: 'beta ',
      suffix: ' delta',
      createdAt: 1,
    });
    controller.refresh();
    await flush();
    expect(marks(root)).toHaveLength(0);
    click(findByAction(root, 'toggle-highlights'));
    click(findByAction(window.document.getElementById('highlights-sidebar'), 'jump'));
    await flush();
    await flush();
    expect(marks(root).map((mark) => mark.textContent)).toEqual(['gamma']);
  });

  test('a stale load for a previous book cannot overwrite the current book', async () => {
    const library = makeLibrary();
    let releaseFirst = null;
    library.listHighlights = (bookId) => {
      if (bookId !== 'book-1') {
        return Promise.resolve([]);
      }
      return new Promise((resolve) => {
        releaseFirst = () =>
          resolve([
            { id: 'old', bookId, chapterIndex: 0, startOffset: 0, endOffset: 3, quote: 'The' },
          ]);
      });
    };
    const { root, window, controller } = boot({ library });
    expect(typeof releaseFirst).toBe('function');
    controller.refresh('book-2');
    await flush();
    releaseFirst();
    await flush();
    expect(window.document.getElementById('highlights-status').textContent).toBe('');
    expect(
      window.document.getElementById('highlights-sidebar').querySelectorAll('.highlight-entry'),
    ).toHaveLength(0);
    expect(marks(root)).toHaveLength(0);
  });

  test('a save that finishes after a book switch touches nothing in the new book', async () => {
    const library = makeLibrary();
    let releaseSave = null;
    library.saveHighlight = (record) =>
      new Promise((resolve) => {
        releaseSave = () => {
          library.saved.set(record.id, { ...record });
          resolve();
        };
      });
    const { root, window, controller } = boot({ library });
    await flush();
    const paragraph = root.querySelector('#chapter-panel-0 p');
    selectText(window, paragraph.firstChild, 0, paragraph.firstChild, 3);
    dispatch(root, 'mouseup');
    await flush();
    click(findByAction(window.document.getElementById('highlight-popover'), 'save'));
    await flush();
    expect(typeof releaseSave).toBe('function');

    controller.refresh('book-2');
    await flush();
    releaseSave();
    await flush();
    expect(window.document.getElementById('highlights-status').textContent).toBe('');
    expect(marks(root)).toHaveLength(0);
    expect(
      window.document.getElementById('highlights-sidebar').querySelectorAll('.highlight-entry'),
    ).toHaveLength(0);
  });

  test('a save that finishes after destroy leaves the torn-down UI alone', async () => {
    const library = makeLibrary();
    let releaseSave = null;
    library.saveHighlight = () => new Promise((resolve) => (releaseSave = resolve));
    const { root, window, controller } = boot({ library });
    await flush();
    const sidebar = window.document.getElementById('highlights-sidebar');
    click(findByAction(root, 'toggle-highlights'));
    const status = window.document.getElementById('highlights-status');
    expect(status).toBeTruthy();
    const paragraph = root.querySelector('#chapter-panel-0 p');
    selectText(window, paragraph.firstChild, 0, paragraph.firstChild, 3);
    dispatch(root, 'mouseup');
    await flush();
    click(findByAction(window.document.getElementById('highlight-popover'), 'save'));
    await flush();
    expect(typeof releaseSave).toBe('function');

    controller.destroy();
    expect(status.isConnected).toBe(false);
    expect(sidebar.isConnected).toBe(false);
    releaseSave();
    await flush();
    expect(status.textContent).toBe('');
    expect(sidebar.querySelectorAll('.highlight-entry')).toHaveLength(0);
    expect(window.document.getElementById('highlights-sidebar')).toBeNull();
    expect(marks(root)).toHaveLength(0);
  });

  test('a pending jump stops for a new book instead of reporting on the old chapter', async () => {
    const library = makeLibrary();
    const { root, window, controller } = boot({ library });
    library.saved.set('pending', {
      id: 'pending',
      bookId: 'book-1',
      chapterIndex: 0,
      startOffset: 0,
      endOffset: 4,
      quote: 'nope',
      createdAt: 1,
    });
    controller.refresh();
    await flush();
    click(findByAction(root, 'toggle-highlights'));
    const status = window.document.getElementById('highlights-status');
    click(findByAction(window.document.getElementById('highlights-sidebar'), 'jump'));
    await flush();
    // Switch books while the retry loop is still running.
    controller.refresh('book-2');
    await wait(600);
    expect(status.textContent).not.toMatch(/no longer in/);
  });
});

/** Simulates the reader re-rendering one chapter from its source content. */
function repaintChapter(root, index) {
  const panel = root.querySelector(`#chapter-panel-${index}`);
  panel.innerHTML = CHAPTERS[index].content;
}
