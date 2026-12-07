import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import {
  AppState,
  DEFAULT_SETTINGS,
  STORAGE_KEYS,
  getChapterScroll,
  initStorage,
  normalizeReaderState,
  normalizeRsvpState,
  normalizeSettings,
  safeParseStoredJson,
  saveReaderState,
  setChapterScroll,
} from '../src/utils/storage.js';

class MemoryStorage {
  constructor() {
    this.values = new Map();
  }

  getItem(key) {
    return this.values.has(key) ? this.values.get(key) : null;
  }

  setItem(key, value) {
    this.values.set(key, String(value));
  }

  removeItem(key) {
    this.values.delete(key);
  }
}

beforeEach(() => {
  globalThis.localStorage = new MemoryStorage();
  AppState.book = null;
  initStorage();
});

test('safeParseStoredJson falls back instead of throwing on corrupt data', () => {
  const fallback = { safe: true };
  assert.equal(safeParseStoredJson('{bad json', fallback), fallback);
  assert.deepEqual(safeParseStoredJson('{"ok":1}', fallback), { ok: 1 });
  assert.equal(safeParseStoredJson(null, fallback), fallback);
});

test('normalizeSettings only accepts bounded, known setting values', () => {
  const normalized = normalizeSettings({
    fontSize: '200',
    lineHeight: 'invalid',
    theme: 'light',
    readerBg: 'transparent',
    accentColor: '#ABCDEF',
    readingWidth: 100,
    traversalMode: 'sideways',
    hideToolbar: 'yes',
    unknownSetting: 'ignored',
  });

  assert.equal(normalized.fontSize, 72);
  assert.equal(normalized.lineHeight, DEFAULT_SETTINGS.lineHeight);
  assert.equal(normalized.theme, 'light');
  assert.equal(normalized.readerBg, '#fffdf8');
  assert.equal(normalized.accentColor, '#ABCDEF');
  assert.equal(normalized.readingWidth, 460);
  assert.equal(normalized.traversalMode, DEFAULT_SETTINGS.traversalMode);
  assert.equal(normalized.hideToolbar, DEFAULT_SETTINGS.hideToolbar);
  assert.equal('unknownSetting' in normalized, false);
});

test('normalizeReaderState keeps scroll positions isolated by book', () => {
  const normalized = normalizeReaderState({
    currentChapter: 3,
    currentBookId: 'book-a',
    scrollTopByBook: {
      'book-a': { 0: 12, 2: 48, invalid: 90 },
      'book-b': { 1: 25 },
      __proto__: { 9: 100 },
    },
  });

  assert.equal(normalized.currentChapter, 3);
  assert.deepEqual(normalized.scrollTopByBook, {
    'book-a': { 0: 12, 2: 48 },
    'book-b': { 1: 25 },
  });
});

test('legacy global chapter scrolls migrate only with an explicit book id', () => {
  assert.deepEqual(
    normalizeReaderState({ bookId: 'known-book', scrollTopByChapter: { 2: 80 } }).scrollTopByBook,
    { 'known-book': { 2: 80 } },
  );
  assert.deepEqual(
    normalizeReaderState({ scrollTopByChapter: { 2: 80 } }).scrollTopByBook,
    {},
  );
});

test('normalizeRsvpState bounds speed and index', () => {
  assert.deepEqual(normalizeRsvpState({ wpm: 5000, index: -4, chunkSize: 20 }), {
    wpm: 800,
    index: 0,
  });
});

test('initStorage tolerates corrupt persisted JSON and resets to defaults', () => {
  localStorage.setItem(STORAGE_KEYS.settings, '{nope');
  localStorage.setItem(STORAGE_KEYS.reader, '[]');
  localStorage.setItem(STORAGE_KEYS.rsvp, 'null');

  assert.doesNotThrow(() => initStorage());
  assert.equal(AppState.settings.fontSize, DEFAULT_SETTINGS.fontSize);
  assert.equal(AppState.currentChapter, 0);
  assert.equal(AppState.rsvp.wpm, 300);
});

test('chapter scroll positions and saved reader state are keyed by active book id', () => {
  AppState.book = { libraryId: 'book-a' };
  assert.equal(setChapterScroll(1, 120), true);
  assert.equal(getChapterScroll(1), 120);

  AppState.book = { libraryId: 'book-b' };
  assert.equal(getChapterScroll(1), 0);
  assert.equal(setChapterScroll(1, 45), true);

  AppState.book = { libraryId: 'book-a' };
  assert.equal(getChapterScroll(1), 120);
  assert.equal(setChapterScroll(-1, 10), false);
  assert.equal(saveReaderState(), true);

  const saved = JSON.parse(localStorage.getItem(STORAGE_KEYS.reader));
  assert.equal(saved.currentBookId, 'book-a');
  assert.deepEqual(saved.scrollTopByBook, {
    'book-a': { 1: 120 },
    'book-b': { 1: 45 },
  });
});

test('legacy localStorage history state is no longer part of AppState', () => {
  localStorage.setItem('readrot-history', JSON.stringify([{ title: 'obsolete' }]));
  initStorage();

  assert.equal('history' in AppState, false);
  assert.equal(localStorage.getItem('readrot-history'), null);
});
