import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Parsing real files and building the 1651-line fixture is slow on loaded
// CI-style machines; keep the suite reliably below vitest's 5s default.
vi.setConfig({ testTimeout: 20000 });
import { JSDOM } from 'jsdom';

/**
 * W1-I UI controller tests. They run against the shipped index.html markup and
 * the real DOM helpers, with IndexedDB/library persistence faked through the
 * injected `actions` so the contract (rootEl + { state, actions } + destroy)
 * is what is exercised.
 */

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
let dom = null;

function load() {
  dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.CustomEvent = window.CustomEvent;
  globalThis.Event = window.Event;
  globalThis.KeyboardEvent = window.KeyboardEvent;
  globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  // jsdom does not implement layout; give the reader a scrollable box.
  const area = window.document.getElementById('reader-area');
  Object.defineProperty(area, 'clientHeight', { value: 600, configurable: true });
  Object.defineProperty(area, 'scrollHeight', { value: 1200, configurable: true });
  return window;
}

function makeState(overrides = {}) {
  return {
    mode: 'classic',
    book: null,
    chapters: [],
    currentChapter: 0,
    rsvp: { index: 0, wpm: 300 },
    rot: { active: false, intensity: 50, transforms: {} },
    settings: {
      traversalMode: 'scroll',
      chapterMode: 'divided',
      hideToolbar: false,
      historyEnabled: true,
    },
    progress: { scrollPercent: 0, scrollTopByBook: {} },
    resources: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetModules();
  load();
});

afterEach(() => {
  dom?.window.close();
  dom = null;
});

describe('ui/library', () => {
  async function setup(actions = {}) {
    const library = await import('../../src/ui/library.js');
    const state = makeState();
    const controller = library.init(document.getElementById('library-overlay'), { state, actions });
    return { controller, state, library };
  }

  it('renders escaped history rows and reports the count', async () => {
    const items = [
      {
        id: 'paste::1::a',
        kind: 'paste',
        title: '<img src=x onerror=alert(1)>',
        textLength: 1200,
        chapter: 2,
        lastReadAt: 1,
      },
      {
        id: 'file::B.epub::1::2',
        kind: 'file',
        title: 'Book',
        fileName: 'B.epub',
        size: 2048,
        chapter: 0,
        lastReadAt: 2,
      },
    ];
    const { controller } = await setup({ getHistory: () => Promise.resolve(items) });
    await controller.open();

    const list = document.getElementById('library-list');
    expect(document.getElementById('library-count').textContent).toBe('2 items');
    expect(list.querySelectorAll('.library-item')).toHaveLength(2);
    expect(list.querySelector('img')).toBeNull();
    expect(list.querySelector('.library-item-title').textContent).toBe(
      '<img src=x onerror=alert(1)>',
    );
    expect(document.getElementById('library-overlay').classList.contains('visible')).toBe(true);
    controller.destroy();
  });

  it('shows the empty state and handles read failures without dialogs', async () => {
    const { controller } = await setup({ getHistory: () => Promise.resolve([]) });
    await controller.render();
    expect(document.querySelector('.empty-library').textContent).toBe('Your History is empty.');

    const failing = await setup({ getHistory: () => Promise.reject(new Error('nope')) });
    await failing.controller.render();
    expect(failing.controller).toBeTruthy();
    expect(document.querySelector('.empty-library').textContent).toBe('Could not open History.');
    controller.destroy();
    failing.controller.destroy();
  });

  it('confirms Clear All inline (focus + Escape) instead of window.confirm', async () => {
    const clearHistory = vi.fn(() => Promise.resolve());
    const { controller } = await setup({ getHistory: () => Promise.resolve([]), clearHistory });
    await controller.open();

    document.getElementById('clear-library-btn').click();
    const row = document.getElementById('inline-confirm');
    expect(row).not.toBeNull();
    expect(row.getAttribute('role')).toBe('group');
    expect(document.activeElement).toBe(row.querySelector('[data-role="confirm"]'));
    expect(clearHistory).not.toHaveBeenCalled();

    // Escape cancels without clearing.
    row.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.getElementById('inline-confirm')).toBeNull();
    expect(clearHistory).not.toHaveBeenCalled();

    document.getElementById('clear-library-btn').click();
    document.getElementById('inline-confirm').querySelector('[data-role="confirm"]').click();
    await Promise.resolve();
    expect(clearHistory).toHaveBeenCalledTimes(1);
    expect(document.getElementById('inline-confirm')).toBeNull();
    controller.destroy();
  });

  it('resumes via injected openFile/openPastedText and persists progress patches', async () => {
    const openPastedText = vi.fn(() => Promise.resolve());
    const openFile = vi.fn(() => Promise.resolve());
    const updateProgress = vi.fn(() => Promise.resolve());
    const state = makeState({
      book: { libraryId: 'file::A::1::2' },
      chapters: [{ title: 'One', content: '<p>x</p>' }],
    });
    const library = await import('../../src/ui/library.js');
    const controller = library.init(document.getElementById('library-overlay'), {
      state,
      actions: {
        getLibraryItem: (id) =>
          Promise.resolve(
            id.startsWith('paste')
              ? {
                  id,
                  kind: 'paste',
                  title: 'T',
                  textContent: 'hello',
                  chapter: 3,
                  scrollTop: 40,
                  rsvpIndex: 7,
                }
              : {
                  id,
                  kind: 'file',
                  fileName: 'A.txt',
                  blob: new window.Blob(['x']),
                  chapter: 1,
                  scrollTop: 5,
                },
          ),
        openPastedText,
        openFile,
        updateProgress,
        readProgress: () => ({ chapter: 2, scrollTop: 123, rsvpIndex: 9 }),
      },
    });

    await controller.openItem('paste::1::a');
    expect(openPastedText).toHaveBeenCalledWith(
      'hello',
      'T',
      expect.objectContaining({
        libraryItem: expect.objectContaining({ chapter: 3 }),
      }),
    );

    await controller.openItem('file::A::1::2');
    expect(openFile).toHaveBeenCalledWith(
      expect.any(window.File),
      expect.objectContaining({
        libraryItem: expect.objectContaining({ chapter: 1 }),
      }),
    );

    await controller.flushProgress();
    expect(updateProgress).toHaveBeenCalledWith(
      'file::A::1::2',
      expect.objectContaining({
        chapter: 2,
        scrollTop: 123,
        rsvpIndex: 9,
      }),
    );
    controller.destroy();
  });

  it('does not write progress for a pasted book without an id or when disabled', async () => {
    const updateProgress = vi.fn(() => Promise.resolve());
    const { controller } = await setup({ updateProgress });
    expect(await controller.flushProgress()).toBe(false);
    expect(updateProgress).not.toHaveBeenCalled();
    controller.destroy();
  });

  it('hides the trigger and closes the overlay when History is disabled', async () => {
    const state = makeState();
    state.settings.historyEnabled = false;
    const library = await import('../../src/ui/library.js');
    const controller = library.init(document.getElementById('library-overlay'), {
      state,
      actions: {},
    });
    controller.syncAvailability();
    expect(document.getElementById('library-trigger').classList.contains('hidden')).toBe(true);
    await controller.open();
    expect(document.getElementById('library-overlay').classList.contains('visible')).toBe(false);
    controller.destroy();
  });
});

describe('ui/settings', () => {
  it('delegates data-setting controls to the injected actions', async () => {
    const settings = await import('../../src/ui/settings.js');
    const state = makeState();
    const onSettingsChange = vi.fn();
    const onTraversalChange = vi.fn();
    const controller = settings.init(document.getElementById('settings-drawer'), {
      state,
      actions: { onSettingsChange, onTraversalChange },
    });

    // Existing id-based control (legacy selector preserved).
    const fontSize = document.getElementById('font-size');
    fontSize.value = '24';
    fontSize.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(state.settings.fontSize).toBe(24);
    expect(onSettingsChange).toHaveBeenCalledWith({ field: 'fontSize', value: 24 });

    // A future data-setting row is picked up by the delegated listener.
    const row = document.createElement('input');
    row.type = 'checkbox';
    row.dataset.setting = 'hideToolbar';
    document.getElementById('settings-panel').appendChild(row);
    row.checked = true;
    row.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(state.settings.hideToolbar).toBe(true);

    const traversal = document.getElementById('traversal-mode');
    traversal.value = 'rtl';
    traversal.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(state.settings.traversalMode).toBe('rtl');
    traversal.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(onTraversalChange).toHaveBeenCalledTimes(1);
    controller.destroy();
  });

  it('routes fullscreen and backup import/export through injected actions', async () => {
    const settings = await import('../../src/ui/settings.js');
    const onFullscreen = vi.fn();
    const exportBackup = vi.fn(() => Promise.resolve('{}'));
    const importBackup = vi.fn(() => Promise.resolve());
    const file = new window.File(['{}'], 'backup.json', { type: 'application/json' });
    const controller = settings.init(document.getElementById('settings-drawer'), {
      state: makeState(),
      actions: {
        onFullscreen,
        exportBackup,
        importBackup,
        backupUpload: () => Promise.resolve(file),
      },
    });

    document.getElementById('fullscreen-btn-setting').click();
    expect(onFullscreen).toHaveBeenCalledTimes(1);

    // Controls are created when the markup does not ship them.
    const exportBtn = document.getElementById('backup-export-btn');
    const importBtn = document.getElementById('backup-import-btn');
    expect(exportBtn).not.toBeNull();
    expect(importBtn).not.toBeNull();

    exportBtn.click();
    await Promise.resolve();
    expect(exportBackup).toHaveBeenCalledTimes(1);

    importBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(importBackup).not.toHaveBeenCalled();
    document.querySelector('#inline-confirm [data-role="cancel"]').click();
    importBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    document.querySelector('#inline-confirm [data-role="confirm"]').click();
    expect(importBackup).toHaveBeenCalledWith(file, { apply: true, replace: true });
    controller.destroy();

    // destroy() removes only controller-created markup.
    expect(document.getElementById('backup-export-btn')).toBeNull();
    expect(document.getElementById('font-size')).not.toBeNull();
  });

  it('opens the native backup picker and confirms before restoring a file', async () => {
    const settings = await import('../../src/ui/settings.js');
    const importBackup = vi.fn(async () => {});
    const controller = settings.init(document.getElementById('settings-drawer'), {
      state: makeState(),
      actions: { importBackup },
    });
    const file = new window.File(['{}'], 'backup.json');
    const picker = document.getElementById('backup-import-input');
    const openPicker = vi.spyOn(picker, 'click').mockImplementation(() => {});
    const button = document.getElementById('backup-import-btn');
    button.click();
    expect(openPicker).toHaveBeenCalledOnce();
    expect(button.disabled).toBe(true);
    picker.dispatchEvent(new window.Event('cancel'));
    await vi.waitFor(() => expect(button.disabled).toBe(false));

    button.click();
    Object.defineProperty(picker, 'files', { value: [file] });
    picker.dispatchEvent(new window.Event('change'));
    await vi.waitFor(() => expect(document.querySelector('#inline-confirm')).not.toBeNull());
    expect(importBackup).not.toHaveBeenCalled();
    document.querySelector('#inline-confirm [data-role="confirm"]').click();
    expect(importBackup).toHaveBeenCalledWith(file, { apply: true, replace: true });
    controller.destroy();
  });

  it('creates BYOK inputs and stores keys only through the injected KeyManager', async () => {
    const settings = await import('../../src/ui/settings.js');
    const store = new Map();
    const keyManager = {
      get: (provider) => store.get(provider) || null,
      save: vi.fn((provider, value, persist) => {
        store.set(provider, { value, persist });
        return true;
      }),
      clear: vi.fn((provider) => store.delete(provider)),
    };
    const controller = settings.init(document.getElementById('settings-drawer'), {
      state: makeState(),
      actions: { keyManager },
    });

    const input = document.getElementById('byok-key-gemini');
    expect(input).not.toBeNull();
    expect(input.type).toBe('password');
    input.value = '  secret-key  ';
    document.getElementById('byok-save-gemini').click();
    expect(keyManager.save).toHaveBeenCalledWith('gemini', 'secret-key', false);
    document.getElementById('byok-persist-gemini').checked = true;
    input.value = 'saved-key';
    document.getElementById('byok-save-gemini').click();
    expect(keyManager.save).toHaveBeenLastCalledWith('gemini', 'saved-key', true);
    expect(input.value).toBe('');

    document.getElementById('byok-clear-gemini').click();
    expect(keyManager.clear).toHaveBeenCalledWith('gemini');
    controller.destroy();
  });

  it('retains the pending key and reports storage failures or unavailability', async () => {
    const settings = await import('../../src/ui/settings.js');
    const root = document.getElementById('settings-drawer');
    const keyManager = { get: () => 'previous', save: () => false, clear: () => false };
    const controller = settings.init(root, { state: makeState(), actions: { keyManager } });
    const input = document.getElementById('byok-key-gemini');
    input.value = 'pending-key';
    document.getElementById('byok-save-gemini').click();
    expect(input.value).toBe('pending-key');
    expect(document.getElementById('byok-status').textContent).toContain('Could not save');
    document.getElementById('byok-clear-gemini').click();
    expect(input.value).toBe('pending-key');
    expect(input.placeholder).toBe('Key saved');
    expect(document.getElementById('byok-status').textContent).toContain('Could not clear');
    controller.destroy();

    const unavailable = settings.init(root, { state: makeState() });
    document.getElementById('byok-save-gemini').click();
    expect(document.getElementById('byok-status').textContent).toBe('Key storage is unavailable.');
    unavailable.destroy();
  });

  it('keeps the legacy initSettings export and alerts nothing', async () => {
    const settings = await import('../../src/ui/settings.js');
    expect(typeof settings.initSettings).toBe('function');
    expect(() => settings.initSettings({})).not.toThrow();
    const fontSize = document.getElementById('font-size');
    fontSize.value = '30';
    fontSize.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(document.getElementById('apply-settings-btn').textContent).toBe('Apply Settings *');
  });
});

describe('ui/toolbar', () => {
  it('renders the TOC and delegates chapter traversal to goToChapter', async () => {
    const toolbar = await import('../../src/ui/toolbar.js');
    const state = makeState({
      chapters: [
        { title: 'One', content: '<p>1</p>' },
        { title: 'Two', content: '<p>2</p>' },
      ],
      book: { name: 'x', format: 'txt', libraryId: 'id' },
    });
    const goToChapter = vi.fn();
    const controller = toolbar.init(document.getElementById('toolbar'), {
      state,
      actions: { goToChapter },
    });

    controller.renderTOC();
    expect(document.querySelectorAll('#toc-list .toc-item')).toHaveLength(2);
    expect(document.querySelector('#toc-list .toc-item').classList.contains('active')).toBe(true);

    document.getElementById('next-chapter').click();
    expect(goToChapter).toHaveBeenCalledWith(1);

    controller.goToChapter(0);
    expect(goToChapter).toHaveBeenLastCalledWith(0);
    controller.destroy();
  });

  it('preserves RSVP shortcuts and ignores them while typing', async () => {
    const toolbar = await import('../../src/ui/toolbar.js');
    const state = makeState({ mode: 'rsvp', chapters: [{ title: 'a', content: '<p>a</p>' }] });
    const actions = {
      togglePlayPause: vi.fn(),
      skipForward: vi.fn(),
      skipBackward: vi.fn(),
      increaseWPM: vi.fn(),
      decreaseWPM: vi.fn(),
    };
    const controller = toolbar.init(document.getElementById('toolbar'), { state, actions });
    const press = (key, target = document.body) =>
      target.dispatchEvent(
        new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );

    press(' ');
    expect(actions.togglePlayPause).toHaveBeenCalledTimes(1);
    press('ArrowRight');
    expect(actions.skipForward).toHaveBeenCalledWith(10);
    press('ArrowLeft');
    expect(actions.skipBackward).toHaveBeenCalledWith(10);
    press('ArrowUp');
    expect(actions.increaseWPM).toHaveBeenCalledWith(25);
    press('ArrowDown');
    expect(actions.decreaseWPM).toHaveBeenCalledWith(25);

    const input = document.getElementById('paste-input');
    press(' ', input);
    expect(actions.togglePlayPause).toHaveBeenCalledTimes(1);
    controller.destroy();
  });

  it('toggles the hide-toolbar setting and persists it', async () => {
    const toolbar = await import('../../src/ui/toolbar.js');
    const state = makeState();
    const onHideToolbar = vi.fn();
    const controller = toolbar.init(document.getElementById('toolbar'), {
      state,
      actions: { onHideToolbar },
    });
    document.getElementById('hide-toolbar-btn').click();
    expect(state.settings.hideToolbar).toBe(true);
    expect(document.getElementById('hide-toolbar-setting').checked).toBe(true);
    expect(document.body.classList.contains('hide-toolbar')).toBe(true);
    expect(onHideToolbar).toHaveBeenCalledWith(true);
    document.getElementById('restore-toolbar-btn').click();
    expect(state.settings.hideToolbar).toBe(false);
    controller.destroy();
  });

  it('keeps RTL paging direction and divided/continuous scroll persistence', async () => {
    const toolbar = await import('../../src/ui/toolbar.js');
    const baseState = makeState({
      currentChapter: 0,
      chapters: [
        { title: 'One', content: '<p>1</p>' },
        { title: 'Two', content: '<p>2</p>' },
      ],
      book: { name: 'book.txt', libraryId: 'file::book.txt::1::2' },
    });

    // Paged RTL: ArrowLeft is the visual forward direction.
    const classic = document.getElementById('classic-reader');
    classic.classList.add('horizontal', 'rtl');
    const panel = document.createElement('section');
    panel.className = 'chapter-panel';
    Object.defineProperty(panel, 'clientWidth', { value: 500, configurable: true });
    Object.defineProperty(panel, 'scrollWidth', { value: 2000, configurable: true });
    panel.scrollLeft = 0;
    panel.scrollTo = (options) => {
      panel.scrollLeft = options.left;
    };
    classic.appendChild(panel);
    const goToChapter = vi.fn();
    const localState = JSON.parse(JSON.stringify(baseState));
    localState.settings.traversalMode = 'rtl';
    const reader = toolbar.init(document.getElementById('toolbar'), {
      state: localState,
      actions: { goToChapter },
    });

    expect(reader.pageHorizontal('left')).toBe(true);
    expect(panel.scrollLeft).toBe(-500);
    expect(goToChapter).not.toHaveBeenCalled();
    reader.destroy();
    panel.remove();

    // Divided scroll mode updates the live progress and notifies the app. The
    // per-chapter and localStorage snapshots are delegated to utils/storage.js,
    // which cannot persist in this sandbox (covered by test/storage).
    const scrollState = JSON.parse(JSON.stringify(baseState));
    scrollState.settings.traversalMode = 'scroll';
    scrollState.settings.chapterMode = 'divided';
    const onScrollChange = vi.fn();
    const scroller = toolbar.init(document.getElementById('toolbar'), {
      state: scrollState,
      actions: { onScrollChange },
    });
    scroller.renderClassicReader();
    const area = document.getElementById('reader-area');
    expect(area.classList.contains('paged')).toBe(false);
    expect(document.querySelectorAll('#classic-reader .chapter-section')).toHaveLength(1);
    area.scrollTop = 300;
    area.dispatchEvent(new window.Event('scroll'));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(scrollState.progress.scrollPercent).toBe(50);
    expect(onScrollChange).toHaveBeenCalledWith(0);
    scroller.destroy();
  });

  it('keeps continuous scroll mode rendering every chapter', async () => {
    const toolbar = await import('../../src/ui/toolbar.js');
    const state = makeState({
      chapters: [
        { title: 'One', content: '<p>1</p>' },
        { title: 'Two', content: '<p>2</p>' },
      ],
      book: { name: 'book.txt', libraryId: 'file::book.txt::1::2' },
    });
    state.settings.chapterMode = 'continuous';
    const controller = toolbar.init(document.getElementById('toolbar'), { state, actions: {} });
    controller.renderClassicReader();
    const sections = document.querySelectorAll('#classic-reader .chapter-section');
    expect(sections).toHaveLength(2);
    expect(sections[0].textContent).toContain('One');
    expect(document.querySelector('#classic-reader .chapter-divider')).not.toBeNull();
    controller.destroy();
  });

  it('removes document listeners on destroy', async () => {
    const toolbar = await import('../../src/ui/toolbar.js');
    const state = makeState({ chapters: [{ title: 'a', content: '<p>a</p>' }] });
    const actions = { togglePlayPause: vi.fn() };
    state.mode = 'rsvp';
    const controller = toolbar.init(document.getElementById('toolbar'), { state, actions });
    controller.destroy();
    document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: ' ' }));
    expect(actions.togglePlayPause).not.toHaveBeenCalled();
  });
});

describe('ui/upload', () => {
  it('detects extensions from the name and from the MIME type', async () => {
    const upload = await import('../../src/ui/upload.js');
    expect(upload.getFileExtension({ name: 'Book.EPUB', type: '' })).toBe('epub');
    expect(upload.getFileExtension({ name: 'noext', type: 'application/pdf' })).toBe('pdf');
    expect(upload.getFileExtension({ name: 'noext', type: 'text/markdown' })).toBe('md');
    expect(upload.getFileExtension({ name: 'noext', type: 'text/plain' })).toBe('txt');
    expect(upload.getFileExtension({ name: 'noext', type: 'application/octet-stream' })).toBe('');
  });

  it('normalizes chapter titles with the book name and repeated titles', async () => {
    const upload = await import('../../src/ui/upload.js');
    const chapters = upload.normalizeChapterTitles(
      [{ title: 'My Book' }, { title: 'Intro' }, { title: 'Intro' }, { title: '' }],
      'My Book.txt',
    );
    expect(chapters.map((chapter) => chapter.title)).toEqual([
      'Chapter 1',
      'Chapter 2',
      'Chapter 3',
      'Chapter 4',
    ]);
  });

  it('parses a text file and publishes the loaded book through onBookLoaded', async () => {
    const upload = await import('../../src/ui/upload.js');
    const state = makeState();
    const onBookLoaded = vi.fn();
    const onHistorySave = vi.fn(() => Promise.resolve());
    const controller = upload.init(document.getElementById('app'), {
      state,
      actions: { onBookLoaded, onHistorySave },
    });

    const file = new window.File(['# Chapter One\n\nHello world.'], 'Sample.md', {
      type: 'text/markdown',
    });
    const ok = await controller.handleFile(file, {
      libraryItem: { id: 'file::x', chapter: 0, scrollTop: 15, rsvpIndex: 4 },
    });
    expect(ok).toBe(true);
    expect(onBookLoaded).toHaveBeenCalledTimes(1);
    const [book, chapters, options] = onBookLoaded.mock.calls[0];
    expect(book).toMatchObject({
      name: 'Sample.md',
      kind: 'file',
      format: 'md',
      libraryId: 'file::x',
    });
    expect(chapters.length).toBeGreaterThan(0);
    expect(options.resume).toMatchObject({ scrollTop: 15, rsvpIndex: 4 });
    expect(state.chapters).toHaveLength(0); // publish-only; the bootstrap owns state
    expect(onHistorySave).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'file', fileName: 'Sample.md', blob: file }),
      { isNew: false },
    );
    expect(document.getElementById('load-indicator').classList.contains('hidden')).toBe(true);
    controller.destroy();
  });

  it('reports unsupported formats and stale loads release their resources', async () => {
    const upload = await import('../../src/ui/upload.js');
    const revoked = [];
    window.URL.revokeObjectURL = (url) => revoked.push(url);
    const onBookLoaded = vi.fn();
    const controller = upload.init(document.getElementById('app'), {
      state: makeState(),
      actions: { onBookLoaded },
    });

    const mobi = new window.File(['x'], 'book.mobi', { type: 'application/octet-stream' });
    expect(await controller.handleFile(mobi)).toBe(false);
    const indicator = document.getElementById('load-indicator');
    expect(indicator.classList.contains('hidden')).toBe(false);
    expect(indicator.textContent).toMatch(/Convert the book to EPUB or TXT/);
    expect(onBookLoaded).not.toHaveBeenCalled();
    controller.destroy();
  });

  it('renders source cards without injecting HTML and reports fetch errors as text', async () => {
    const upload = await import('../../src/ui/upload.js');
    const sourceManager = {
      Providers: [
        {
          id: 'gutenberg',
          name: '<b>Gutenberg</b>',
          description: 'Public <i>books</i>',
          categories: ['public domain', 'fast'],
        },
      ],
      getSearchUrl: () => 'https://example.test/search',
      fetchBookFromUrl: () => Promise.reject(new Error('Catalog timed out.')),
    };
    const controller = upload.init(document.getElementById('app'), {
      state: makeState({ chapters: [{ title: 'x', content: '<p>x</p>' }] }),
      actions: { sourceManager },
    });

    controller.openHub();
    const grid = document.getElementById('source-grid');
    expect(grid.querySelectorAll('.source-card')).toHaveLength(1);
    expect(grid.querySelector('b')).toBeNull();
    expect(grid.querySelector('h4').textContent).toBe('<b>Gutenberg</b>');
    expect(grid.querySelectorAll('.source-tag')).toHaveLength(2);

    document.getElementById('direct-url-input').value = 'https://example.test/book.epub';
    expect(await controller.loadDirectBook()).toBe(false);
    expect(document.getElementById('reader-notice').textContent).toBe('Catalog timed out.');
    expect(document.getElementById('load-indicator').classList.contains('hidden')).toBe(true);
    controller.destroy();
  });

  it('opens the paste overlay, dispatches pasted text, and clears inputs', async () => {
    const upload = await import('../../src/ui/upload.js');
    const onPastedText = vi.fn();
    const controller = upload.init(document.getElementById('app'), {
      state: makeState(),
      actions: { onPastedText, onHistorySave: () => Promise.resolve() },
    });

    document.getElementById('paste-trigger').click();
    expect(document.getElementById('paste-overlay').classList.contains('visible')).toBe(true);
    document.getElementById('paste-input').value = 'Some text';
    document.getElementById('paste-title-input').value = 'Title';
    document.getElementById('start-paste-read-btn').click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onPastedText).toHaveBeenCalledWith('Some text', 'Title', expect.any(Object));
    expect(document.getElementById('paste-input').value).toBe('');
    controller.destroy();
  });
});
