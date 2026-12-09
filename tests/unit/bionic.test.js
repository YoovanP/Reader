import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

/**
 * The pinned DOMPurify build is not installed in this offline workspace, so
 * the tests inject a DOMPurify-compatible controller: `sanitize` drops the
 * disallowed elements and attributes the reader must never insert and keeps
 * everything else. The reader's own scrub and shared URL/image policy run on
 * top of whatever a controller returns.
 */
function createSanitizerStub() {
  return {
    sanitize(markup) {
      const template = document.createElement('template');
      template.innerHTML = String(markup ?? '');
      for (const element of [...template.content.querySelectorAll('*')]) {
        if (['script', 'style', 'iframe', 'object', 'embed', 'template', 'noscript'].includes(element.localName)) {
          element.remove();
          continue;
        }
        for (const attribute of [...element.attributes]) {
          const name = attribute.name.toLowerCase();
          if (name.startsWith('on') || name === 'style') {
            element.removeAttribute(attribute.name);
          }
        }
      }
      return template.innerHTML;
    },
  };
}

function installDOMPurify() {
  const controller = createSanitizerStub();
  window.DOMPurify = controller;
  // Top-level `window` is the jsdom window, not the Node global object, so the
  // controller is also installed on the global DOMPurify lookup path.
  globalThis.DOMPurify = controller;
  return controller;
}

function removeDOMPurify() {
  delete window.DOMPurify;
  delete globalThis.DOMPurify;
}

async function importModes() {
  vi.resetModules();
  const classic = await import('../../src/modes/classic.js');
  const bionic = await import('../../src/modes/bionic.js');
  return { classic, bionic };
}

function chapter(title, content) {
  return { title, content, originalContent: content };
}

function mountSurface() {
  document.body.innerHTML =
    '<main><section class="reader-area" id="reader-area"><article id="classic-reader"></article></section></main>';
  return {
    area: document.getElementById('reader-area'),
    root: document.getElementById('classic-reader'),
  };
}

function readerState(overrides = {}) {
  return {
    chapters: [
      chapter('One', '<p>The first chapter text.</p>'),
      chapter('Two', '<p>The second chapter text.</p>'),
    ],
    currentChapter: 0,
    settings: { chapterMode: 'divided', traversalMode: 'scroll' },
    ...overrides,
  };
}

beforeEach(() => {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    pretendToBeVisual: true,
    url: 'https://reader.test/',
  });
  const globals = [
    'window', 'document', 'navigator', 'Node', 'NodeFilter', 'Element', 'HTMLElement',
    'Event', 'CustomEvent', 'MouseEvent', 'DOMParser', 'requestAnimationFrame',
    'cancelAnimationFrame', 'getComputedStyle',
  ];
  for (const name of globals) {
    if (dom.window[name] !== undefined) {
      vi.stubGlobal(name, dom.window[name]);
    }
  }
  installDOMPurify();
});

afterEach(() => {
  removeDOMPurify();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('applyBionicFormatting', () => {
  it('keeps the legacy export and emphasises word starts without losing markup', async () => {
    const { bionic } = await importModes();
    const container = document.createElement('div');
    container.innerHTML = bionic.applyBionicFormatting(
      '<p>Hello extraordinary world!</p><a href="#note" title="Note">Read more</a>',
    );

    const focuses = container.querySelectorAll('p strong.bionic-focus');
    // Byte-length rule: <= 3 -> 1, <= 6 -> 2, <= 10 -> 3, else 40%.
    expect([...focuses].map((node) => node.textContent)).toEqual(['He', 'extra', 'wo']);
    expect(container.querySelector('a').getAttribute('href')).toBe('#note');
    expect(container.querySelector('a').getAttribute('title')).toBe('Note');
    expect(container.textContent).toBe('Hello extraordinary world!Read more');
  });

  it('returns empty input unchanged and preserves text inside pre and code', async () => {
    const { bionic } = await importModes();
    expect(bionic.applyBionicFormatting('')).toBe('');
    expect(bionic.applyBionicFormatting(null)).toBe('');

    const container = document.createElement('div');
    container.innerHTML = bionic.applyBionicFormatting(
      '<pre>keep raw</pre><code>inline code</code><p>normal words</p>',
    );
    expect(container.querySelector('pre').innerHTML).toBe('keep raw');
    expect(container.querySelector('code').innerHTML).toBe('inline code');
    expect(container.querySelector('p strong.bionic-focus')).not.toBeNull();
  });

  it('handles punctuation-only and non-Latin words without throwing', async () => {
    const { bionic } = await importModes();
    expect(() => bionic.applyBionicFormatting('<p>word — dash 123 !</p>')).not.toThrow();
    expect(bionic.applyBionicFormatting('<p>  </p>')).toBe('<p>  </p>');
    expect(bionic.getFocusLength(3)).toBe(1);
    expect(bionic.getFocusLength(6)).toBe(2);
    expect(bionic.getFocusLength(10)).toBe(3);
    expect(bionic.getFocusLength(30)).toBe(12);
  });
});

describe('classic mount / unmount', () => {
  it('renders divided scroll chapters with stable section IDs', async () => {
    const { classic } = await importModes();
    const options = readerState();
    const { root } = mountSurface();
    const instance = classic.mount(root, options.chapters[0], options);

    expect(instance).not.toBeNull();
    const sections = root.querySelectorAll('.chapter-section');
    expect(sections).toHaveLength(1);
    expect(sections[0].id).toBe('chapter-panel-0');
    expect(sections[0].textContent).toContain('The first chapter text.');
    expect(root.dataset.traversal).toBe('scroll');
    expect(root.classList.contains('horizontal')).toBe(false);

    classic.unmount();
  });

  it('unmount is idempotent and detaches the reader', async () => {
    const { classic } = await importModes();
    const options = readerState();
    const { root } = mountSurface();
    classic.mount(root, options.chapters[0], options);
    expect(classic.unmount()).toBe(true);
    expect(classic.unmount()).toBe(false);
    expect(root.classList.contains('mode-classic')).toBe(false);
    expect(root.innerHTML).toBe('');
  });

  it('renders mount(container, chapter) for a single chapter object', async () => {
    const { classic } = await importModes();
    const { root } = mountSurface();
    classic.mount(root, chapter('Solo', '<p>Only chapter.</p>'));
    expect(root.querySelector('#chapter-panel-0').textContent).toContain('Only chapter.');
    classic.unmount();
  });

  it('continuous scroll renders every chapter with section IDs and dividers', async () => {
    const { classic } = await importModes();
    const options = readerState({
      currentChapter: 1,
      settings: { chapterMode: 'continuous', traversalMode: 'scroll' },
    });
    const { root } = mountSurface();
    classic.mount(root, options.chapters[1], options);
    expect([...root.querySelectorAll('.chapter-section')].map((section) => section.id)).toEqual([
      'chapter-panel-0',
      'chapter-panel-1',
    ]);
    expect(root.classList.contains('continuous')).toBe(true);
    expect(root.querySelectorAll('.chapter-divider')).toHaveLength(2);
    classic.unmount();
  });

  it('paged RTL marks the surface horizontal, RTL and paged with every chapter panel', async () => {
    const { classic } = await importModes();
    const options = readerState({ settings: { chapterMode: 'continuous', traversalMode: 'rtl' } });
    const { root, area } = mountSurface();
    classic.mount(root, options.chapters[0], options);
    expect(root.classList.contains('horizontal')).toBe(true);
    expect(root.classList.contains('rtl')).toBe(true);
    expect(root.dataset.traversal).toBe('rtl');
    expect(area.classList.contains('paged')).toBe(true);
    expect([...root.querySelectorAll('.paged-chapter')].map((panel) => panel.id)).toEqual([
      'chapter-panel-0',
      'chapter-panel-1',
    ]);
    classic.unmount();
    expect(area.classList.contains('paged')).toBe(false);
    expect(root.classList.contains('rtl')).toBe(false);
  });

  it('paged LTR renders without the RTL class', async () => {
    const { classic } = await importModes();
    const options = readerState({ settings: { chapterMode: 'divided', traversalMode: 'paged' } });
    const { root } = mountSurface();
    classic.mount(root, options.chapters[0], options);
    expect(root.classList.contains('horizontal')).toBe(true);
    expect(root.classList.contains('rtl')).toBe(false);
    expect(root.querySelectorAll('.paged-chapter')).toHaveLength(1);
    classic.unmount();
  });

  it.each([['ltr', 100], ['rtl', -100]])(
    'tracks continuous %s chapter changes from the inner panel scroll event',
    async (traversalMode, offset) => {
      const { classic } = await importModes();
      const onChapterChange = vi.fn();
      const onScroll = vi.fn();
      const state = readerState({
        settings: { chapterMode: 'continuous', traversalMode },
        onChapterChange,
        onScroll,
      });
      const { root } = mountSurface();
      classic.mount(root, state.chapters[0], state);
      const panel = root.querySelector('.chapter-panel');
      Object.defineProperties(panel, {
        clientWidth: { value: 100 },
        scrollWidth: { value: 200 },
      });
      Object.defineProperty(panel.querySelector('#chapter-panel-1'), 'offsetLeft', { value: offset });
      panel.scrollLeft = offset;
      panel.dispatchEvent(new window.Event('scroll'));
      await new Promise((resolve) => window.requestAnimationFrame(resolve));

      expect(state.currentChapter).toBe(1);
      expect(onChapterChange).toHaveBeenCalledWith(1);
      expect(onScroll).toHaveBeenCalledWith(root, panel, state);
      classic.unmount();
      panel.dispatchEvent(new window.Event('scroll'));
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
      expect(onScroll).toHaveBeenCalledTimes(1);
    },
  );

  it('restores the stored scroll offset for divided chapters', async () => {
    const { classic } = await importModes();
    const options = readerState();
    const { root, area } = mountSurface();
    area.scrollTop = 0;
    classic.mount(root, options.chapters[0], { ...options, scrollTop: 240 });
    expect(area.scrollTop).toBe(240);
    classic.unmount();
  });

  it('passes the active chapter back when a continuous book is navigated', async () => {
    const { classic } = await importModes();
    const onChapterChange = vi.fn();
    const state = readerState({ settings: { chapterMode: 'continuous', traversalMode: 'scroll' } });
    state.onChapterChange = onChapterChange;
    const { root } = mountSurface();
    classic.mount(root, state.chapters[0], state);
    classic.goToChapter(1);
    expect(onChapterChange).toHaveBeenCalledWith(1);
    expect(state.currentChapter).toBe(1);
    expect(root.dataset.chapterIndex).toBe('1');
    expect(root.querySelector('#chapter-panel-1')).not.toBeNull();
    classic.unmount();
  });

  it('divided navigation re-renders at the target chapter', async () => {
    const { classic } = await importModes();
    const state = readerState();
    const { root } = mountSurface();
    classic.mount(root, state.chapters[0], state);
    classic.goToChapter(1);
    expect(state.currentChapter).toBe(1);
    expect(root.querySelectorAll('.chapter-section')).toHaveLength(1);
    expect(root.querySelector('#chapter-panel-1').textContent).toContain('second chapter');
    classic.unmount();
  });

  it('mount(container, chapter, state) falls back to a single chapter when state has no chapters', async () => {
    const { classic } = await importModes();
    const { root } = mountSurface();
    classic.mount(root, chapter('Solo', '<p>Solo words.</p>'), { settings: { chapterMode: 'continuous' } });
    expect(root.querySelector('#chapter-panel-0').textContent).toContain('Solo words.');
    classic.unmount();
  });

  it('exposes reusable Classic rendering entry points without circular imports', async () => {
    const { classic } = await importModes();
    for (const name of [
      'getChapterHTML',
      'renderClassicReader',
      'sanitizeForInsertion',
      'applyModeTransforms',
      'mount',
      'unmount',
    ]) {
      expect(typeof classic[name]).toBe('function');
    }

    const [classicSource, bionicSource] = await Promise.all(
      ['../../src/modes/classic.js', '../../src/modes/bionic.js'].map((path) =>
        readFile(new URL(path, import.meta.url), 'utf8'),
      ),
    );
    expect(classicSource).not.toMatch(/from\s+['"]\.\/bionic\.js['"]/);
    expect(bionicSource).toMatch(/from\s+['"]\.\/classic\.js['"]/);
  });
});

describe('sanitizer gate', () => {
  it('removes harmless disallowed elements and attributes before insertion', async () => {
    const { classic } = await importModes();
    const options = readerState({
      chapters: [
        chapter(
          'Unsafe',
          '<p onclick="noop()">Keep this</p><iframe src="about:blank" title="Fixture"></iframe>'
            + '<script type="application/json">{"fixture":"inert data"}</script>'
            + '<a href="javascript:noop" style="color:red">Link</a>'
            + '<img src="https://tracker.example/pixel.gif" alt="fixture">',
        ),
      ],
    });
    const { root } = mountSurface();
    classic.mount(root, options.chapters[0], options);

    expect(root.textContent).toContain('Keep this');
    expect(root.textContent).not.toContain('inert data');
    expect(root.querySelector('iframe')).toBeNull();
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('[onclick]')).toBeNull();
    expect(root.querySelector('a').hasAttribute('href')).toBe(false);
    expect(root.querySelector('a').hasAttribute('style')).toBe(false);
    expect(root.querySelector('img')).toBeNull();
    classic.unmount();
  });

  it('scrubs even a permissive injected sanitizer and applies the URL policy after it', async () => {
    const { classic } = await importModes();
    const options = readerState({
      chapters: [
        chapter(
          'Injected',
          '<p onmouseover="noop()">Injected words</p><svg><title>fixture</title></svg>'
            + '<a href="data:text/html,fixture">data link</a>'
            + '<img src="https://example.test/remote.png" alt="remote">',
        ),
      ],
      sanitizeHTML: (markup) => markup,
    });
    const { root } = mountSurface();
    classic.mount(root, options.chapters[0], options);
    expect(root.textContent).toContain('Injected words');
    expect(root.querySelector('[onmouseover]')).toBeNull();
    expect(root.querySelector('svg')).toBeNull();
    expect(root.querySelector('a').hasAttribute('href')).toBe(false);
    expect(root.querySelector('img')).toBeNull();
    classic.unmount();
  });

  it('fails closed to escaped plain text when the sanitizer is missing', async () => {
    const { classic } = await importModes();
    removeDOMPurify();
    const options = readerState({
      chapters: [
        chapter('No sanitizer', '<p onclick="noop()">Safe words</p><iframe src="about:blank"></iframe>'),
      ],
    });
    const { root } = mountSurface();
    classic.mount(root, options.chapters[0], options);

    expect(root.textContent).toContain('Safe words');
    expect(root.textContent).toContain('<iframe');
    expect(root.querySelector('iframe')).toBeNull();
    expect(root.querySelector('[onclick]')).toBeNull();
    expect(root.innerHTML).not.toContain('<iframe');
    classic.unmount();
  });

  it('sanitizeForInsertion returns empty output without a sanitizer', async () => {
    const { classic } = await importModes();
    expect(classic.sanitizeForInsertion('<p>text</p>', {})).toContain('text</p>');
    removeDOMPurify();
    expect(classic.sanitizeForInsertion('<p>text</p>', {})).toBe('');
    expect(classic.sanitizeForInsertion('', {})).toBe('');
  });

  it('preserves ordinary publisher IDs that would collide with DOM properties', async () => {
    const { classic } = await importModes();
    const DOMPurify = {
      sanitize(markup) {
        const template = document.createElement('template');
        template.innerHTML = markup;
        for (const element of template.content.querySelectorAll('[id="title"], [id="action"]')) {
          element.removeAttribute('id');
        }
        return template.innerHTML;
      },
    };
    const markup = '<a href="#title">Back</a><p id="title">Heading</p>'
      + '<a href="#action">Next</a><p id="action">Footnote</p>'
      + '<p data-readrot-publisher-id="forged">Text</p>';
    const sanitized = document.createElement('template');
    sanitized.innerHTML = classic.sanitizeForInsertion(markup, { DOMPurify });
    for (const link of sanitized.content.querySelectorAll('a')) {
      expect(sanitized.content.querySelector(link.getAttribute('href'))).not.toBeNull();
    }
    expect(sanitized.content.querySelector('[id$="forged"]')).toBeNull();
    expect(sanitized.content.querySelector('[data-readrot-publisher-id]')).toBeNull();
  });

  it('scopes same- and cross-chapter fragments and preserves sanitized illustrations', async () => {
    const { classic } = await importModes();
    const state = readerState({
      settings: { chapterMode: 'continuous', traversalMode: 'scroll' },
      chapters: [
        {
          href: 'Text/ch1.xhtml',
          ...chapter(
            'Links',
            '<p><a href="#footnote">Jump</a> <a href="../Text/ch2.xhtml#footnote">Next</a>'
              + ' <a href="https://example.test/page#topic">External</a></p>'
              + '<p id="footnote" aria-labelledby="footnote">Footnote 1</p>'
              + '<img src="data:image/png;base64,iVBORw0KGgo=" alt="fixture">'
              + '<img src="blob:https://reader.test/local-image" alt="local">'
              + '<img src="data:image/svg+xml,<svg/>" alt="rejected">'
              + '<img src="https://tracker.example/pixel.gif" alt="remote">',
          ),
        },
        {
          href: 'Text/ch2.xhtml',
          ...chapter('Second chapter', '<a href="#footnote">Jump</a><p id="footnote">Footnote 2</p>'),
        },
      ],
    });
    const { root } = mountSurface();
    classic.mount(root, state.chapters[0], state);
    expect([...root.querySelectorAll('a')].map((link) => link.getAttribute('href'))).toEqual([
      '#user-content-0-footnote',
      'Text/ch2.xhtml#user-content-1-footnote',
      'https://example.test/page#topic',
      '#user-content-1-footnote',
    ]);
    const target = root.querySelector('#user-content-0-footnote');
    expect(target.getAttribute('aria-labelledby')).toBe(target.id);
    expect(root.querySelector('#user-content-1-footnote').textContent).toBe('Footnote 2');
    expect([...root.querySelectorAll('img')].map((image) => image.getAttribute('src'))).toEqual([
      'data:image/png;base64,iVBORw0KGgo=',
      'blob:https://reader.test/local-image',
    ]);
    classic.unmount();
  });
});

describe('bionic mount', () => {
  it('applies the bionic transform through the classic renderer', async () => {
    const { bionic } = await importModes();
    const options = readerState();
    const { root } = mountSurface();
    const instance = bionic.mount(root, options.chapters[0], options);

    expect(instance).not.toBeNull();
    expect(root.querySelectorAll('#chapter-panel-0 strong.bionic-focus').length).toBeGreaterThan(0);
    expect(root.querySelector('#chapter-panel-0').textContent).toContain('The first chapter text.');
    expect(root.classList.contains('mode-bionic')).toBe(true);

    expect(bionic.unmount()).toBe(true);
    expect(bionic.unmount()).toBe(false);
    expect(root.classList.contains('mode-bionic')).toBe(false);
    expect(root.innerHTML).toBe('');
  });

  it('re-sanitizes every mode transform output', async () => {
    const { classic } = await importModes();
    const options = readerState({
      mode: 'bionic',
      chapters: [chapter('Transform', '<p onclick="noop()">transform words</p>')],
    });
    const { root } = mountSurface();
    classic.mount(root, options.chapters[0], {
      ...options,
      applyTransform: (markup) => `${markup}<iframe src="about:blank"></iframe>` + '<p onx="1">tail</p>',
    });
    expect(root.querySelector('iframe')).toBeNull();
    expect(root.querySelector('[onclick]')).toBeNull();
    expect(root.querySelector('[onx]')).toBeNull();
    expect(root.textContent).toContain('tail');
    classic.unmount();
  });

  it('does not tear down Classic when a stale Bionic owner unmounts', async () => {
    const { classic, bionic } = await importModes();
    const { root } = mountSurface();
    const options = readerState();
    bionic.mount(root, options.chapters[0], options);
    const classicInstance = classic.mount(root, options.chapters[0], options);
    expect(bionic.getMounted()).toBeNull();
    expect(bionic.unmount()).toBe(false);
    expect(classic.getMounted()).toBe(classicInstance);
    expect(root.textContent).toContain('The first chapter text.');
    classic.unmount();
  });

  it('keeps known emphasis when transformed nodes pass the shared policy', async () => {
    const { classic } = await importModes();
    const options = readerState({
      chapters: [chapter('Nodes', '<p>node words here</p><p><code>node</code> literal</p>')],
    });
    const nodes = document.createElement('div');
    nodes.innerHTML =
      '<p><strong class="bionic-focus unwanted">node</strong> words here</p>'
      + '<p><code>node</code> literal</p><img src="https://example.test/remote.png" alt="remote">';
    const applyTransform = vi.fn(() => ({ markup: nodes.innerHTML, nodes: nodes.childNodes }));
    const { root } = mountSurface();
    classic.mount(root, options.chapters[0], { ...options, applyTransform });

    expect(applyTransform).toHaveBeenCalledTimes(1);
    expect(root.querySelectorAll('#chapter-panel-0 strong.bionic-focus')).toHaveLength(1);
    expect(root.querySelector('#chapter-panel-0 code').textContent).toBe('node');
    expect(root.textContent).toContain('node words here');
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('.unwanted')).toBeNull();
    classic.unmount();
  });

  it('scrubs formatted nodes and falls back to the sanitized markup for unusable results', async () => {
    const { classic } = await importModes();
    const options = readerState({ chapters: [chapter('Nodes', '<p>keep this</p>')] });
    const unsafe = document.createElement('div');
    unsafe.innerHTML = '<p onclick="noop()">dirty</p><img src="javascript:alert(1)">';
    const { root } = mountSurface();
    classic.mount(root, options.chapters[0], {
      ...options,
      applyTransform: () => ({ markup: unsafe.innerHTML, nodes: unsafe.childNodes }),
    });
    expect(root.querySelector('[onclick]')).toBeNull();
    // An image left without a safe src carries no content and is dropped.
    expect(root.querySelector('img')).toBeNull();

    // A transform result with no markup is not renderable: the sanitized
    // source is rendered (transformed) instead of the empty result.
    classic.mount(root, options.chapters[0], {
      ...options,
      applyTransform: () => ({ markup: '', nodes: null }),
    });
    expect(root.textContent).toContain('keep this');

    // A throwing transform must not break rendering either.
    classic.mount(root, options.chapters[0], {
      ...options,
      applyTransform: () => {
        throw new Error('transform failed');
      },
    });
    expect(root.textContent).toContain('keep this');
    classic.unmount();
  });

  it('does not transform a chapter that has no sanitizer', async () => {
    const { bionic } = await importModes();
    removeDOMPurify();
    const transform = vi.fn((markup) => markup);
    const options = readerState({ chapters: [chapter('Plain', '<p>plain words</p>')] });
    const { root } = mountSurface();
    bionic.mount(root, options.chapters[0], { ...options, applyTransform: transform });
    expect(root.textContent).toContain('plain words');
    expect(transform).not.toHaveBeenCalled();
    expect(root.querySelector('strong.bionic-focus')).toBeNull();
    bionic.unmount();
  });
});
