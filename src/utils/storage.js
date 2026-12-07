import {
  BLOCKED_OPEN_TIMEOUT_MS,
  LibraryOpenError,
  isValidLibraryId,
  requestResult,
  transactionDone,
} from './library.js';

export { BLOCKED_OPEN_TIMEOUT_MS, LibraryDB, LibraryOpenError } from './library.js';

export const STORAGE_KEYS = Object.freeze({
  settings: 'readrot-settings',
  reader: 'readrot-reader-state',
  rsvp: 'readrot-rsvp',
  progress: 'readrot-progress',
});

const LEGACY_HISTORY_KEY = 'readrot-history';

export const DEFAULT_SETTINGS = Object.freeze({
  fontSize: 18,
  lineHeight: 1.8,
  theme: 'dark',
  fontFamily: 'Lora',
  fontColor: '#e8e2d9',
  readerBg: '#101010',
  accentColor: '#c8a96e',
  readingWidth: 680,
  letterSpacing: 0,
  paragraphSpacing: 1,
  traversalMode: 'scroll',
  chapterMode: 'divided',
  hideToolbar: false,
  keepAwake: true,
  historyEnabled: true,
  boldWeight: 600,
  bionicWeight: 700,
});

export const DEFAULT_RSVP_STATE = Object.freeze({
  wpm: 300,
  playing: false,
  index: 0,
});

export const DEFAULT_ROT_STATE = Object.freeze({
  active: false,
  intensity: 50,
  transforms: Object.freeze({
    skibidi: true,
    emoji: true,
    caps: false,
    abbrev: true,
    enders: true,
    glitch: false,
  }),
});

export const DEFAULT_PROGRESS_STATE = Object.freeze({
  scrollPercent: 0,
  scrollTopByBook: Object.freeze({}),
});

export const DEFAULT_READER_STATE = Object.freeze({
  currentChapter: 0,
  currentBookId: null,
  scrollTopByBook: Object.freeze({}),
});

function createDefaultAppState() {
  return {
    book: null,
    chapters: [],
    currentChapter: 0,
    mode: 'classic',
    rsvp: { ...DEFAULT_RSVP_STATE },
    rot: {
      ...DEFAULT_ROT_STATE,
      transforms: { ...DEFAULT_ROT_STATE.transforms },
    },
    settings: { ...DEFAULT_SETTINGS },
    progress: {
      ...DEFAULT_PROGRESS_STATE,
      scrollTopByBook: {},
    },
    resources: [],
  };
}

/** Saved `readrot-reader-state` shape (v2). */
export const READER_STATE_VERSION = 2;

export const AppState = createDefaultAppState();

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value, fallback, min, max) {
  if (
    (typeof value !== 'number' && typeof value !== 'string')
    || (typeof value === 'string' && !value.trim())
  ) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, parsed));
}

function nonNegativeInteger(value, fallback = 0) {
  if (
    (typeof value !== 'number' && typeof value !== 'string')
    || (typeof value === 'string' && !value.trim())
  ) {
    return fallback;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function enumValue(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function colorValue(value, fallback) {
  return /^#[0-9a-fA-F]{6}$/.test(String(value || '')) ? value : fallback;
}

function booleanValue(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function safeBookId(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const normalized = value.trim();
  if (
    !normalized
    || normalized.length > 1000
    || ['__proto__', 'prototype', 'constructor'].includes(normalized)
  ) {
    return null;
  }

  return normalized;
}

function normalizeChapterScrolls(value) {
  if (!isRecord(value)) {
    return {};
  }

  const normalized = {};
  for (const [chapter, scrollTop] of Object.entries(value)) {
    if (!/^\d+$/.test(chapter)) {
      continue;
    }

    const parsedChapter = Number(chapter);
    const parsedScrollTop = finiteNumber(scrollTop, Number.NaN, 0, Number.MAX_SAFE_INTEGER);
    if (!Number.isInteger(parsedChapter) || !Number.isFinite(parsedScrollTop)) {
      continue;
    }

    normalized[String(parsedChapter)] = parsedScrollTop;
  }

  return normalized;
}

function normalizeBookScrolls(value) {
  if (!isRecord(value)) {
    return {};
  }

  const normalized = {};
  for (const [bookId, chapterScrolls] of Object.entries(value)) {
    const safeId = safeBookId(bookId);
    if (!safeId || ['__proto__', 'prototype', 'constructor'].includes(safeId)) {
      continue;
    }

    normalized[safeId] = normalizeChapterScrolls(chapterScrolls);
  }

  return normalized;
}

/**
 * Parses a JSON object, dropping forbidden keys such as `__proto__` at every
 * nesting level so untrusted input cannot reach Object.prototype.
 */
export function parseSafeJson(rawValue, fallback = {}) {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    return fallback;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawValue, (key, value) => (
      key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : value
    ));
  } catch (_error) {
    return fallback;
  }
  return parsed;
}

export function safeParseStoredJson(rawValue, fallback = {}) {
  return parseSafeJson(rawValue, fallback);
}

export function normalizeSettings(value) {
  const source = isRecord(value) ? value : {};
  return {
    fontSize: finiteNumber(source.fontSize, DEFAULT_SETTINGS.fontSize, 12, 72),
    lineHeight: finiteNumber(source.lineHeight, DEFAULT_SETTINGS.lineHeight, 1.2, 2.8),
    theme: enumValue(source.theme, ['dark', 'light'], DEFAULT_SETTINGS.theme),
    fontFamily: enumValue(
      source.fontFamily,
      ['Lora', 'Georgia', 'Times New Roman', 'system-ui', 'JetBrains Mono'],
      DEFAULT_SETTINGS.fontFamily,
    ),
    fontColor: colorValue(source.fontColor, DEFAULT_SETTINGS.fontColor),
    readerBg: colorValue(
      source.readerBg,
      source.theme === 'light' ? '#fffdf8' : DEFAULT_SETTINGS.readerBg,
    ),
    accentColor: colorValue(source.accentColor, DEFAULT_SETTINGS.accentColor),
    readingWidth: finiteNumber(source.readingWidth, DEFAULT_SETTINGS.readingWidth, 460, 1100),
    letterSpacing: finiteNumber(source.letterSpacing, DEFAULT_SETTINGS.letterSpacing, -0.5, 3),
    paragraphSpacing: finiteNumber(source.paragraphSpacing, DEFAULT_SETTINGS.paragraphSpacing, 0.3, 2.5),
    traversalMode: enumValue(
      source.traversalMode,
      ['scroll', 'ltr', 'rtl'],
      DEFAULT_SETTINGS.traversalMode,
    ),
    chapterMode: enumValue(
      source.chapterMode,
      ['divided', 'continuous'],
      DEFAULT_SETTINGS.chapterMode,
    ),
    hideToolbar: booleanValue(source.hideToolbar, DEFAULT_SETTINGS.hideToolbar),
    keepAwake: booleanValue(source.keepAwake, DEFAULT_SETTINGS.keepAwake),
    historyEnabled: booleanValue(source.historyEnabled, DEFAULT_SETTINGS.historyEnabled),
    boldWeight: finiteNumber(source.boldWeight, DEFAULT_SETTINGS.boldWeight, 100, 900),
    bionicWeight: finiteNumber(source.bionicWeight, DEFAULT_SETTINGS.bionicWeight, 100, 900),
  };
}

export function normalizeRsvpState(value) {
  const source = isRecord(value) ? value : {};
  return {
    wpm: finiteNumber(source.wpm, DEFAULT_RSVP_STATE.wpm, 100, 800),
    index: nonNegativeInteger(source.index, DEFAULT_RSVP_STATE.index),
  };
}

export function normalizeReaderState(value) {
  const source = isRecord(value) ? value : {};
  const currentBookId = safeBookId(source.currentBookId) || safeBookId(source.bookId);
  const scrollTopByBook = normalizeBookScrolls(source.scrollTopByBook);

  // Older reader state stored one global chapter map. It is only safe to
  // migrate when that state also identifies the book it belongs to.
  if (currentBookId && !scrollTopByBook[currentBookId] && isRecord(source.scrollTopByChapter)) {
    scrollTopByBook[currentBookId] = normalizeChapterScrolls(source.scrollTopByChapter);
  }

  return {
    currentChapter: nonNegativeInteger(source.currentChapter, DEFAULT_READER_STATE.currentChapter),
    currentBookId,
    scrollTopByBook,
  };
}

function getStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch (_error) {
    return null;
  }
}

function readStoredJson(key, fallback = {}) {
  try {
    return safeParseStoredJson(getStorage()?.getItem(key), fallback);
  } catch (_error) {
    return fallback;
  }
}

function writeStoredJson(key, value) {
  try {
    const storage = getStorage();
    if (!storage) {
      return false;
    }
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch (_error) {
    return false;
  }
}

function removeStoredValue(key) {
  try {
    getStorage()?.removeItem(key);
  } catch (_error) {
    // Storage can be unavailable in privacy modes; persistence is optional.
  }
}

export function getActiveBookId(book = AppState.book) {
  if (!isRecord(book)) {
    return null;
  }

  return safeBookId(book.libraryId)
    || safeBookId(book.fileId)
    || safeBookId(book.id);
}

export function initStorage() {
  const savedSettings = normalizeSettings(readStoredJson(STORAGE_KEYS.settings));
  const savedReader = normalizeReaderState(readStoredJson(STORAGE_KEYS.reader));
  const savedRsvp = normalizeRsvpState(readStoredJson(STORAGE_KEYS.rsvp));

  Object.assign(AppState.settings, DEFAULT_SETTINGS, savedSettings);
  Object.assign(AppState.rsvp, {
    wpm: savedRsvp.wpm,
    index: savedRsvp.index,
  });
  AppState.currentChapter = savedReader.currentChapter;
  AppState.progress.scrollTopByBook = savedReader.scrollTopByBook;
  removeStoredValue(LEGACY_HISTORY_KEY);

  applySettingsToDOM();
}

export function saveSettings() {
  Object.assign(AppState.settings, normalizeSettings(AppState.settings));
  const saved = writeStoredJson(STORAGE_KEYS.settings, AppState.settings);
  applySettingsToDOM();
  return saved;
}

/** Current `readrot-reader-state` payload without writing it. */
export function getReaderStateSnapshot() {
  return {
    version: READER_STATE_VERSION,
    currentChapter: nonNegativeInteger(AppState.currentChapter),
    currentBookId: getActiveBookId(),
    scrollTopByBook: normalizeBookScrolls(AppState.progress.scrollTopByBook),
  };
}

export function saveReaderState() {
  return writeStoredJson(STORAGE_KEYS.reader, getReaderStateSnapshot());
}

export function saveRsvpState() {
  const normalized = normalizeRsvpState(AppState.rsvp);
  Object.assign(AppState.rsvp, normalized);
  return writeStoredJson(STORAGE_KEYS.rsvp, normalized);
}

export function saveProgress(fileName, chapter, wordIndex, scrollTop) {
  return writeStoredJson(STORAGE_KEYS.progress, {
    fileName: typeof fileName === 'string' ? fileName : '',
    chapter: nonNegativeInteger(chapter),
    wordIndex: nonNegativeInteger(wordIndex),
    scrollTop: finiteNumber(scrollTop, 0, 0, Number.MAX_SAFE_INTEGER),
    savedAt: Date.now(),
  });
}

export function restoreProgress(fileName) {
  const saved = readStoredJson(STORAGE_KEYS.progress);
  if (!isRecord(saved) || !saved.fileName || saved.fileName !== fileName) {
    return null;
  }

  const normalized = {
    fileName: saved.fileName,
    chapter: nonNegativeInteger(saved.chapter),
    wordIndex: nonNegativeInteger(saved.wordIndex),
    scrollTop: finiteNumber(saved.scrollTop, 0, 0, Number.MAX_SAFE_INTEGER),
    savedAt: finiteNumber(saved.savedAt, 0, 0, Number.MAX_SAFE_INTEGER),
  };

  AppState.currentChapter = normalized.chapter;
  AppState.rsvp.index = normalized.wordIndex;
  return normalized;
}

export function setChapterScroll(chapterIndex, scrollTop, bookId = getActiveBookId()) {
  const safeId = safeBookId(bookId);
  const chapter = nonNegativeInteger(chapterIndex, -1);
  const top = finiteNumber(scrollTop, Number.NaN, 0, Number.MAX_SAFE_INTEGER);
  if (!safeId || chapter < 0 || !Number.isFinite(top)) {
    return false;
  }

  if (!isRecord(AppState.progress.scrollTopByBook[safeId])) {
    AppState.progress.scrollTopByBook[safeId] = {};
  }
  AppState.progress.scrollTopByBook[safeId][String(chapter)] = top;
  return true;
}

export function getChapterScroll(chapterIndex, bookId = getActiveBookId()) {
  const safeId = safeBookId(bookId);
  const chapter = nonNegativeInteger(chapterIndex, -1);
  if (!safeId || chapter < 0) {
    return 0;
  }

  const value = AppState.progress.scrollTopByBook[safeId]?.[String(chapter)];
  return finiteNumber(value, 0, 0, Number.MAX_SAFE_INTEGER);
}

export function clearResources() {
  if (!Array.isArray(AppState.resources) || !AppState.resources.length) {
    return;
  }

  AppState.resources.forEach((url) => {
    try {
      URL.revokeObjectURL(url);
    } catch (error) {
      console.warn('Failed to revoke URL', url, error);
    }
  });
  AppState.resources = [];
}

export function applySettingsToDOM() {
  if (typeof document === 'undefined' || !document.body || !document.documentElement) {
    return;
  }

  document.body.classList.toggle('light', AppState.settings.theme === 'light');
  document.body.classList.toggle('hide-toolbar', !!AppState.settings.hideToolbar);

  const root = document.documentElement;
  const fontStack = AppState.settings.fontFamily === 'system-ui'
    ? 'system-ui, sans-serif'
    : `'${AppState.settings.fontFamily}', Georgia, serif`;
  root.style.setProperty('--font-size', AppState.settings.fontSize + 'px');
  root.style.setProperty('--line-height', AppState.settings.lineHeight);
  root.style.setProperty('--font-main', fontStack);
  root.style.setProperty('--font-body', fontStack);
  root.style.setProperty('--font-heading', fontStack);
  root.style.setProperty('--font-ui', fontStack);
  root.style.setProperty('--font-color', AppState.settings.fontColor);
  root.style.setProperty('--reader-bg', AppState.settings.readerBg);
  root.style.setProperty('--accent-base', AppState.settings.accentColor);
  root.style.setProperty('--reading-width', AppState.settings.readingWidth + 'px');
  root.style.setProperty('--letter-spacing', AppState.settings.letterSpacing + 'px');
  root.style.setProperty('--paragraph-spacing', AppState.settings.paragraphSpacing + 'rem');
  root.style.setProperty('--bold-weight', AppState.settings.boldWeight);
  root.style.setProperty('--bionic-weight', AppState.settings.bionicWeight);
}

// ── File handle store ────────────────────────────────────────────────────────

/**
 * `readrot-fh` v1 matches the shipped schema exactly: the `handles` store has
 * no key path, so file IDs are out-of-line keys and the values are raw
 * `FileSystemFileHandle` objects that the browser structured-clones itself.
 * Handles are device-local and never part of a backup.
 */
export const FH_DB_NAME = 'readrot-fh';
export const FH_DB_VERSION = 1;
export const FH_STORE = 'handles';

const fhConnections = new Map();
let fhPendingOpen = null;

function openHandleRequest() {
  const databaseFactory = globalThis.indexedDB;
  if (!databaseFactory || typeof databaseFactory.open !== 'function') {
    throw new LibraryOpenError('IndexedDB is not available in this browser.', 'indexeddb-unavailable');
  }
  return databaseFactory.open(FH_DB_NAME, FH_DB_VERSION);
}

function fhOpen() {
  const existing = fhConnections.get(FH_DB_NAME);
  if (existing) {
    return Promise.resolve(existing);
  }
  if (fhPendingOpen) {
    return fhPendingOpen;
  }

  fhPendingOpen = new Promise((resolve, reject) => {
    let request;
    let settled = false;
    let blockedTimer = null;

    const finish = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(blockedTimer);
      fhPendingOpen = null;
      callback(value);
    };

    try {
      request = openHandleRequest();
    } catch (error) {
      finish(reject, error instanceof LibraryOpenError ? error : new LibraryOpenError(
        'Could not open the file handle database.',
        'open-failed',
        error,
      ));
      return;
    }

    request.onupgradeneeded = (event) => {
      const database = request.result;
      if (event.oldVersion < 1 && !database.objectStoreNames.contains(FH_STORE)) {
        database.createObjectStore(FH_STORE);
      }
    };

    request.onblocked = () => {
      if (settled || blockedTimer) {
        return;
      }
      blockedTimer = setTimeout(() => {
        finish(reject, new LibraryOpenError(
          'Close other ReadRot tabs to open the file handle store, then try again.',
          'blocked',
        ));
      }, BLOCKED_OPEN_TIMEOUT_MS);
    };

    request.onsuccess = () => {
      const database = request.result;
      if (settled) {
        database.close();
        return;
      }
      database.onversionchange = () => {
        fhConnections.delete(FH_DB_NAME);
        database.close();
      };
      database.onclose = () => {
        if (fhConnections.get(FH_DB_NAME) === database) {
          fhConnections.delete(FH_DB_NAME);
        }
      };
      fhConnections.set(FH_DB_NAME, database);
      finish(resolve, database);
    };

    request.onerror = () => {
      const error = request.error || new Error('The file handle database could not be opened.');
      const code = error?.name === 'VersionError' ? 'incompatible-version' : 'open-failed';
      finish(reject, new LibraryOpenError(
        code === 'incompatible-version'
          ? 'The file handle store was created by a newer version of ReadRot.'
          : 'The file handle store could not be opened.',
        code,
        error,
      ));
    };
  });

  return fhPendingOpen;
}

function validHandleKey(value) {
  return (typeof value === 'string' && value.trim().length > 0 && value.length <= 1000)
    || isValidLibraryId(value);
}

function validHandle(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.kind === 'string'
    && typeof value.getFile === 'function';
}

export const FileHandleDB = Object.freeze({
  open() {
    return fhOpen();
  },
  async getHandle(fileId) {
    if (!validHandleKey(fileId)) {
      return null;
    }
    const database = await fhOpen();
    const transaction = database.transaction(FH_STORE, 'readonly');
    const done = transactionDone(transaction);
    const handle = await requestResult(transaction.objectStore(FH_STORE).get(fileId));
    await done;
    return handle || null;
  },
  async saveHandle(fileId, handle) {
    if (!validHandleKey(fileId)) {
      throw new TypeError('saveHandle requires a non-empty file id.');
    }
    if (!validHandle(handle)) {
      // Rejecting a non-cloneable value later would abort silently; detect it
      // up front so callers know the handle was not stored.
      throw new TypeError('saveHandle requires a FileSystemFileHandle.');
    }
    const database = await fhOpen();
    const transaction = database.transaction(FH_STORE, 'readwrite');
    const done = transactionDone(transaction);
    transaction.objectStore(FH_STORE).put(handle, fileId);
    await done;
    return true;
  },
  async deleteHandle(fileId) {
    if (!validHandleKey(fileId)) {
      return false;
    }
    const database = await fhOpen();
    const transaction = database.transaction(FH_STORE, 'readwrite');
    const done = transactionDone(transaction);
    transaction.objectStore(FH_STORE).delete(fileId);
    await done;
    return true;
  },
  close() {
    const connection = fhConnections.get(FH_DB_NAME);
    fhConnections.delete(FH_DB_NAME);
    try {
      connection?.close();
    } catch (_error) {
      // Already closed.
    }
    return !!connection;
  },
});

// ── Backup entry points ──────────────────────────────────────────────────────
// Re-exported here so `storage.js` is the single public entry point.

export { exportBackup, importBackup, BACKUP_SCHEMA_VERSION } from './backup.js';
