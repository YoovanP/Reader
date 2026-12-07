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

export function safeParseStoredJson(rawValue, fallback = {}) {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    return fallback;
  }

  try {
    return JSON.parse(rawValue);
  } catch (_error) {
    return fallback;
  }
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

export function saveReaderState() {
  const currentBookId = getActiveBookId();
  return writeStoredJson(STORAGE_KEYS.reader, {
    version: 2,
    currentChapter: nonNegativeInteger(AppState.currentChapter),
    currentBookId,
    scrollTopByBook: normalizeBookScrolls(AppState.progress.scrollTopByBook),
  });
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
