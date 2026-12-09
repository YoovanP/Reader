import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

/**
 * W1-I History reopen paths (shipped behavior from 8c92639:src/main.js).
 *
 * Saved-payload books reopen through the Blob exactly as before. Legacy
 * metadata-only books consult the injected `actions.fileHandleDB`, must pass a
 * permission and file-identity check before the saved position is restored,
 * and fall back to a native manual picker with explicit feedback. Nothing here
 * touches src/utils/storage.js.
 */

vi.setConfig({ testTimeout: 20000 });

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');

const PICK_LABEL = 'Locate file\u2026';
const PICK_SELECTOR = '.library-relocate';

let dom = null;

const NAME = 'Legacy Book.epub';
const SIZE = 4096;
const MODIFIED = 1_700_000_000_000;
const LIBRARY_ID = 'file::Legacy Book.epub::4096::1700000000000';
const FILE_ID = 'stored-file-id';

function load() {
  dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.CustomEvent = window.CustomEvent;
  globalThis.Event = window.Event;
  globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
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
    settings: { traversalMode: 'scroll', chapterMode: 'divided', historyEnabled: true },
    ...overrides,
  };
}

/** A file-like object carrying exactly the identity the reader compares. */
function makeFileLike(overrides = {}) {
  return { name: NAME, size: SIZE, lastModified: MODIFIED, ...overrides };
}

function makeHandle(overrides = {}) {
  const state = { query: 'granted', request: 'granted' };
  const file = makeFileLike();
  const queryPermission = vi.fn();
  queryPermission.mockImplementation(() => Promise.resolve(state.query));
  const requestPermission = vi.fn();
  requestPermission.mockImplementation(() => {
    state.query = state.request;
    return Promise.resolve(state.request);
  });
  const getFile = vi.fn();
  const handle = { state, file, queryPermission, requestPermission, getFile, ...overrides };
  getFile.mockImplementation(() => Promise.resolve(handle.file));
  return handle;
}

/** `vi.fn()` with an installed implementation (auto-mock safe). */
function mockFn(implementation) {
  const fn = vi.fn();
  fn.mockImplementation(implementation);
  return fn;
}

const legacyRecord = () => ({
  id: LIBRARY_ID,
  kind: 'file',
  title: 'Legacy Book',
  fileName: NAME,
  fileId: FILE_ID,
  format: 'epub',
  size: SIZE,
  lastModified: MODIFIED,
  chapter: 4,
  scrollTop: 900,
  rsvpIndex: 42,
  lastReadAt: 5,
});

const savedRecord = () => ({
  id: 'file::Saved.txt::5::6',
  kind: 'file',
  title: 'Saved',
  fileName: 'Saved.txt',
  fileId: 'file::Saved.txt::5::6',
  mimeType: 'text/plain',
  size: 5,
  lastModified: 6,
  blob: new window.Blob(['hello']),
  chapter: 2,
  scrollTop: 30,
  rsvpIndex: 7,
  lastReadAt: 9,
});

/**
 * Vite auto-mocks `vi.fn` implementations, so every mock here installs its
 * behaviour with `mockImplementation` (or is read through `mock.calls`).
 */
async function setup({ record, actions = {}, state = makeState() } = {}) {
  const library = await import('../../src/ui/library.js');
  const controller = library.init(document.getElementById('library-overlay'), {
    state,
    actions: {
      getLibraryItem: async () => record,
      getHistory: async () => (record ? [record] : []),
      ...actions,
    },
  });
  return { controller, state, library };
}

/** Drives the hidden input the controller appends for a manual pick. */
async function answerInput(file) {
  await vi.waitFor(() => expect(document.querySelector('input.library-reopen-input')).not.toBeNull());
  const input = document.querySelector('input.library-reopen-input');
  Object.defineProperty(input, 'files', { value: file ? [file] : [], configurable: true });
  input.dispatchEvent(new window.Event('change'));
  return input;
}

beforeEach(() => {
  vi.resetModules();
  load();

});

afterEach(() => {
  vi.restoreAllMocks();
  dom?.window.close();
  dom = null;
});

describe('compareBookIdentity', () => {
  it('matches case-insensitive names with exact size and last-modified', async () => {
    const library = await import('../../src/ui/library.js');
    const record = { fileName: NAME, size: SIZE, lastModified: MODIFIED };
    expect(library.compareBookIdentity(record, makeFileLike())).toBe('same');
    expect(library.compareBookIdentity(record, makeFileLike({ name: NAME.toLowerCase() }))).toBe('same');
    expect(library.compareBookIdentity(record, makeFileLike({ size: SIZE + 1 }))).toBe('mismatch');
    expect(library.compareBookIdentity(record, makeFileLike({ lastModified: MODIFIED + 1 }))).toBe('mismatch');
    expect(library.compareBookIdentity(record, makeFileLike({ name: 'Other.epub' }))).toBe('mismatch');
    expect(library.compareBookIdentity({ title: 'B', chapter: 3 }, makeFileLike())).toBe('unverifiable');
  });
});

describe('ui/library reopen: saved payloads', () => {
  it('reopens a saved blob through openFile exactly as before, without touching handles', async () => {
    const record = savedRecord();
    const openFile = mockFn(() => Promise.resolve(true));
    const getHandle = vi.fn();
    const { controller } = await setup({
      record,
      actions: { openFile, fileHandleDB: { getHandle, saveHandle: vi.fn() } },
    });

    const opened = await controller.openItem(record.id);
    expect(opened).toBe(record);
    expect(getHandle).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledTimes(1);
    const [file, options] = openFile.mock.calls[0];
    expect(file).toBeInstanceOf(window.File);
    expect(file.name).toBe('Saved.txt');
    expect(file.size).toBe(5);
    expect(file.lastModified).toBe(6);
    expect(options).toEqual({ libraryItem: record });
    // The stored position travels with the record for the reader's resume hook.
    expect(options.libraryItem.chapter).toBe(2);
    controller.destroy();
  });

  it('reports a rejected saved payload and keeps the message in the overlay', async () => {
    const record = savedRecord();
    const onStatus = vi.fn();
    const openFile = mockFn(() => Promise.resolve(false));
    const { controller } = await setup({ record, actions: { openFile, onStatus } });

    expect(await controller.openItem(record.id)).toBeNull();
    expect(onStatus).toHaveBeenCalledWith(
      expect.stringContaining('Could not open "Saved". The saved position was kept.'),
    );
    const feedback = document.querySelector('.library-feedback');
    expect(feedback.textContent).toContain('Could not open "Saved".');
    // Reopening the overlay keeps the explanation visible instead of clearing it.
    await controller.open();
    expect(document.querySelector('.library-feedback').textContent).toContain('Could not open "Saved".');
    controller.destroy();
  });
});

describe('ui/library reopen: legacy metadata-only books', () => {
  it('reads the handle by fileId, verifies it, and restores the saved position', async () => {
    const handle = makeHandle();
    const getHandle = mockFn(() => Promise.resolve({ handle }));
    const openFile = mockFn((file, options) =>
      Promise.resolve({ restored: options.libraryItem.chapter === 4 && options.libraryItem.scrollTop === 900 }));
    const getResumePoint = mockFn(() => Promise.resolve({ chapter: 0, rsvpIndex: 0, scrollTop: 0 }));
    const { controller, state } = await setup({
      record: legacyRecord(),
      actions: {
        fileHandleDB: { getHandle, saveHandle: vi.fn() },
        openFile,
        getResumePoint,
      },
    });

    const opened = await controller.openItem(LIBRARY_ID);
    expect(opened).toMatchObject({ id: LIBRARY_ID });
    expect(getHandle).toHaveBeenCalledWith(FILE_ID);
    expect(handle.queryPermission).toHaveBeenCalledWith({ mode: 'read' });
    expect(handle.requestPermission).not.toHaveBeenCalled();
    expect(handle.getFile).toHaveBeenCalledTimes(1);

    expect(openFile).toHaveBeenCalledTimes(1);
    const [file, options] = openFile.mock.calls[0];
    expect(file).toBe(handle.file);
    expect(options.libraryItem).toMatchObject({ chapter: 4, scrollTop: 900, rsvpIndex: 42 });
    // The bootstrap (not the controller) owns state.
    expect(state.book).toBeNull();
    controller.destroy();
  });

  it('asks for access when permission is prompt, and falls back when it is denied', async () => {
    const handle = makeHandle();
    handle.state.query = 'prompt';
    const openFile = mockFn(() => Promise.resolve(true));
    const { controller } = await setup({
      record: legacyRecord(),
      actions: { fileHandleDB: { getHandle: () => Promise.resolve(handle), saveHandle: vi.fn() }, openFile },
    });

    expect(await controller.openItem(LIBRARY_ID)).toMatchObject({ id: LIBRARY_ID });
    expect(handle.requestPermission).toHaveBeenCalledTimes(1);
    expect(openFile).toHaveBeenCalledTimes(1);
    controller.destroy();

    // Denied access: no file is read and the native picker asks for the file.
    const denied = makeHandle();
    denied.state.query = 'prompt';
    denied.state.request = 'denied';
    const openFileDenied = mockFn(() => Promise.resolve(true));
    const { controller: second } = await setup({
      record: legacyRecord(),
      actions: {
        fileHandleDB: { getHandle: () => Promise.resolve(denied), saveHandle: vi.fn() },
        openFile: openFileDenied,
      },
    });
    const pending = second.openItem(LIBRARY_ID);
    const input = await answerInput(makeFileLike());
    expect(document.getElementById('load-indicator').textContent).toMatch(/Read access .* was not granted/);
    expect(await pending).toMatchObject({ id: LIBRARY_ID });
    expect(denied.getFile).not.toHaveBeenCalled();
    expect(openFileDenied).toHaveBeenCalledTimes(1);
    expect(input.isConnected).toBe(false);
    second.destroy();
  });

  it('treats a stale handle (file changed on disk) as a manual reopen', async () => {
    const handle = makeHandle();
    handle.file = makeFileLike({ size: SIZE + 10 });
    const saveHandle = mockFn();
    const openFile = mockFn(() => Promise.resolve(true));
    const { controller } = await setup({
      record: legacyRecord(),
      actions: { fileHandleDB: { getHandle: () => Promise.resolve(handle), saveHandle }, openFile },
    });

    const pending = controller.openItem(LIBRARY_ID);
    const input = await answerInput(makeFileLike());
    expect(document.getElementById('load-indicator').textContent).toMatch(/changed on disk/);
    expect(await pending).toMatchObject({ id: LIBRARY_ID });
    expect(saveHandle).not.toHaveBeenCalled(); // an input pick is not a handle
    expect(openFile).toHaveBeenCalledTimes(1);
    expect(input.isConnected).toBe(false);
    controller.destroy();
  });

  it('rejects a mismatched manual pick without restoring the saved position', async () => {
    const onStatus = vi.fn();
    const openFile = mockFn(() => Promise.resolve(true));
    const { controller } = await setup({
      record: legacyRecord(),
      actions: { openFile, onStatus, fileHandleDB: { getHandle: () => Promise.resolve(null), saveHandle: vi.fn() } },
    });

    const pending = controller.openItem(LIBRARY_ID);
    await answerInput(makeFileLike({ name: 'Different.epub' }));
    expect(await pending).toBeNull();
    expect(openFile).not.toHaveBeenCalled();
    expect(onStatus).toHaveBeenCalledWith(
      'The selected file does not match "Legacy Book". Its saved position was kept.',
    );
    expect(document.querySelector('.library-feedback').textContent).toContain('does not match');
    controller.destroy();
  });

  it('stores a newly approved handle from the native picker through the injected store', async () => {
    const saveHandle = mockFn(() => Promise.resolve());
    const picked = makeHandle();
    window.showOpenFilePicker = mockFn(() => Promise.resolve([picked]));
    const openFile = mockFn(() => Promise.resolve(true));
    const { controller } = await setup({
      record: legacyRecord(),
      actions: { fileHandleDB: { getHandle: () => Promise.resolve(null), saveHandle }, openFile },
    });

    expect(await controller.openItem(LIBRARY_ID)).toMatchObject({ id: LIBRARY_ID });
    expect(window.showOpenFilePicker).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'readrot-resume', multiple: false }),
    );
    expect(saveHandle).toHaveBeenCalledWith(FILE_ID, picked);
    expect(openFile).toHaveBeenCalledTimes(1);
    expect(document.getElementById('load-indicator').classList.contains('hidden')).toBe(true);
    controller.destroy();
  });

  it('treats a cancelled native picker as a quiet no-op', async () => {
    const abort = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    window.showOpenFilePicker = mockFn(() => Promise.reject(abort));
    const onStatus = vi.fn();
    const openFile = mockFn();
    const { controller } = await setup({
      record: legacyRecord(),
      actions: { onStatus, openFile, fileHandleDB: { getHandle: () => Promise.resolve(null), saveHandle: vi.fn() } },
    });

    expect(await controller.openItem(LIBRARY_ID)).toBeNull();
    expect(openFile).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalled();
    expect(document.getElementById('load-indicator').classList.contains('hidden')).toBe(true);
    controller.destroy();
  });

  it('still offers the native picker when the handle store is absent', async () => {
    const prompts = [];
    const openFile = mockFn(() => Promise.resolve(true));
    const { controller } = await setup({
      record: { ...legacyRecord(), chapter: 0, scrollTop: 0 },
      actions: { openFile, onStatus: (text) => prompts.push(text) },
    });

    // No actions.fileHandleDB at all: no handle lookup, explicit explanation
    // shown where the user clicked (the injected status hook stays quiet while
    // the picker is open and only reports failures).
    const pending = controller.openItem(LIBRARY_ID);
    await answerInput(makeFileLike());
    expect(document.getElementById('load-indicator').textContent).toMatch(
      /browser cannot reopen saved files automatically/,
    );
    expect(document.querySelector('.library-feedback').textContent).toBe(
      document.getElementById('load-indicator').textContent,
    );
    expect(await pending).toMatchObject({ id: LIBRARY_ID });
    expect(prompts).toEqual([]);
    expect(openFile).toHaveBeenCalledTimes(1);
    controller.destroy();
  });

  it('asks again on every open of a metadata-only record, like the shipped reader', async () => {
    window.showOpenFilePicker = mockFn(() => Promise.resolve([makeHandle()]));
    const saveHandle = mockFn(() => Promise.resolve());
    const openFile = mockFn(() => Promise.resolve(true));
    const { controller } = await setup({
      record: legacyRecord(),
      actions: { openFile, fileHandleDB: { getHandle: () => Promise.resolve(null), saveHandle } },
    });

    // The store keeps returning no handle (e.g. private mode), so like the
    // shipped reader every open asks again rather than trusting a stale cache.
    await controller.openItem(LIBRARY_ID);
    await controller.openItem(LIBRARY_ID);
    expect(window.showOpenFilePicker).toHaveBeenCalledTimes(2);
    expect(saveHandle).toHaveBeenCalledTimes(2);
    expect(openFile).toHaveBeenCalledTimes(2);
    controller.destroy();
  });

  it('reads the approved stored handle again without opening a picker', async () => {
    const handle = makeHandle();
    const getHandle = mockFn(() => Promise.resolve({ handle }));
    const openFile = mockFn(() => Promise.resolve(true));
    const { controller } = await setup({
      record: legacyRecord(),
      actions: { openFile, fileHandleDB: { getHandle, saveHandle: vi.fn() } },
    });

    await controller.openItem(LIBRARY_ID);
    await controller.openItem(LIBRARY_ID);
    expect(getHandle).toHaveBeenCalledTimes(2);
    expect(handle.requestPermission).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledTimes(2);
    controller.destroy();
  });
});

describe('ui/library reopen: position guard and lifecycle', () => {
  it('restores progress when a legacy record proves identity through its file ID', async () => {
    const record = { ...legacyRecord(), size: undefined, lastModified: undefined };
    const openFile = mockFn(() => Promise.resolve(true));
    const { controller, library } = await setup({ record, actions: { openFile } });
    const file = makeFileLike();

    const pending = controller.openItem(record.id, { locate: true });
    await answerInput(file);
    await pending;

    expect(openFile).toHaveBeenCalledWith(file, { libraryItem: record });
    expect(library.compareBookIdentity({ ...record, size: SIZE + 1 }, file)).toBe('mismatch');
    expect(library.compareBookIdentity({ ...record, id: 'legacy-unknown' }, file)).toBe('unverifiable');
    controller.destroy();
  });

  it('does not restore a position for a file whose identity is unverifiable', async () => {
    const record = { ...legacyRecord(), size: undefined, lastModified: undefined };
    const handle = makeHandle();
    handle.file = { name: NAME };
    const saved = { chapter: 4, scrollTop: 900, rsvpIndex: 42 };
    let seen = null;
    const openFile = mockFn((file, options) => {
      seen = options;
      return Promise.resolve(true);
    });
    const { controller } = await setup({
      record,
      actions: {
        openFile,
        // Wired to the record itself, as a bootstrap might do.
        getResumePoint: () => Promise.resolve(saved),
        fileHandleDB: { getHandle: () => Promise.resolve(handle), saveHandle: vi.fn() },
      },
    });

    const pending = controller.openItem(LIBRARY_ID);
    await answerInput(handle.file);
    await pending;
    expect(seen).toEqual({ resume: false });
    controller.destroy();
  });

  it('keeps the injected resume hook for saved blobs and restores the actions object', async () => {
    const record = savedRecord();
    const saved = { chapter: 2, scrollTop: 30, rsvpIndex: 7 };
    let observed = null;
    const actions = {
      openFile: async (file, options) => {
        observed = await actions.getResumePoint({ libraryItem: options.libraryItem });
        return true;
      },
      getResumePoint: () => Promise.resolve(saved),
    };
    const own = actions.getResumePoint;
    const { controller } = await setup({ record, actions });
    await controller.openItem(record.id);
    expect(observed).toEqual(saved);
    expect(actions.getResumePoint).toBe(own);
    controller.destroy();
  });

  it('removes the manual input and resolves its pending open when destroyed', async () => {
    // The store returns a promise of the shipped handle entry (and of the file
    // from getFile); the controller must await both.
    const handle = makeHandle();
    const actions = { fileHandleDB: { getHandle: () => Promise.resolve(handle), saveHandle: vi.fn() } };
    const { controller } = await setup({
      record: legacyRecord(),
      actions: { ...actions, openFile: mockFn(() => Promise.resolve(true)) },
    });
    await controller.openItem(LIBRARY_ID);
    expect('getResumePoint' in actions).toBe(false);
    controller.destroy();

    // Destroy while a manual pick is pending.
    const { controller: pendingController } = await setup({
      record: legacyRecord(),
      actions: { fileHandleDB: { getHandle: () => Promise.resolve(null), saveHandle: vi.fn() } },
    });
    const pending = pendingController.openItem(LIBRARY_ID);
    await vi.waitFor(() => expect(document.querySelector('input.library-reopen-input')).not.toBeNull());
    pendingController.destroy();
    expect(await pending).toBeNull();
    expect(document.querySelector('input.library-reopen-input')).toBeNull();
  });

  it('offers a per-row Locate file action for file records only', async () => {
    const items = [legacyRecord(), { id: 'paste::1::a', kind: 'paste', title: 'Paste', textLength: 3 }];
    const openFile = mockFn(() => Promise.resolve(true));
    const { controller } = await setup({
      actions: {
        getHistory: () => Promise.resolve(items),
        openFile,
        getLibraryItem: (id) => Promise.resolve(items.find((item) => item.id === id)),
        fileHandleDB: { getHandle: () => Promise.resolve(null), saveHandle: vi.fn() },
      },
    });
    await controller.open();

    const rows = document.querySelectorAll('#library-list .library-item');
    expect(rows).toHaveLength(2);
    // Row-scoped lookups read the browser's real selector.
    const locate = rows[0].querySelector(PICK_SELECTOR);
    expect(locate).not.toBeNull();
    expect(locate.textContent).toBe(PICK_LABEL);
    expect(rows[0].querySelector('.library-open')).not.toBeNull();
    expect(rows[1].querySelector(PICK_SELECTOR)).toBeNull();

    // The per-row action opens the native picker directly.
    locate.click();
    await answerInput(makeFileLike());
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(1));
    expect(document.querySelector('input.library-reopen-input')).toBeNull();
    controller.destroy();
  });
});
