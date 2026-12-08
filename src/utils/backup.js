/**
 * Local backup export/import for ReadRot.
 *
 * ```js
 * exportBackup()            // -> Promise<string> (pretty-printed JSON)
 * importBackup(jsonString)  // -> Promise<void>
 * ```
 *
 * The payload is explicit and versioned:
 *
 * ```json
 * {
 *   "format": "readrot-backup",
 *   "schemaVersion": 1,
 *   "exportedAt": "2025-01-01T00:00:00.000Z",
 *   "settings": { ...normalized settings },
 *   "readerState": { "version": 2, "currentChapter": 0, "currentBookId": null, "scrollTopByBook": {} },
 *   "rsvp": { "wpm": 300, "index": 0 },
 *   "books": [
 *     { "id", "kind": "file", "title", "fileName", "fileId", "mimeType", "format",
 *       "size", "lastModified", "blob"?: { "mimeType", "size", "data" },
 *       "chapter", "scrollTop", "rsvpIndex", "progressPercent"?, "lastReadAt" },
 *     { "id", "kind": "paste", "title", "textLength", "payload",
 *       "chapter", "scrollTop", "rsvpIndex", "progressPercent"?, "lastReadAt" }
 *   ],
 *   "highlights": [
 *     { "id", "bookId", "chapterIndex", "chapterHref"?, "startOffset", "endOffset",
 *       "quote", "prefix"?, "suffix"?, "createdAt" }
 *   ]
 * }
 * ```
 *
 * File handles and API keys are device-local and outside the payload: they are
 * never exported, and imported input is read through field allowlists so they
 * cannot sneak in.
 */

import {
  AppState,
  READER_STATE_VERSION,
  STORAGE_KEYS,
  applySettingsToDOM,
  getReaderStateSnapshot,
  normalizeReaderState,
  normalizeRsvpState,
  normalizeSettings,
} from './storage.js';
import {
  LibraryDB,
  isForbiddenObjectKey,
  isRecord,
  isValidHighlightId,
  isValidLibraryId,
  normalizeHighlight,
  normalizeProgressPatch,
} from './library.js';

export const BACKUP_SCHEMA_VERSION = 1;
export const BACKUP_FORMAT = 'readrot-backup';

export class BackupError extends Error {
  constructor(message, code = 'invalid-backup') {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

function fail(message, code) {
  throw new BackupError(message, code);
}

export const BACKUP_LIMITS = Object.freeze({
  jsonLength: 300 * 1024 * 1024,
  books: 2000,
  highlights: 20000,
  fileBytes: 100 * 1024 * 1024,
  totalBytes: 150 * 1024 * 1024,
  pasteChars: 10 * 1024 * 1024,
  title: 500,
  fileName: 255,
  chapterHref: 2048,
  maxTimestamp: 8_640_000_000_000_000,
});

// Unsafe path characters and Windows-reserved characters. Control characters
// are rejected separately by `hasControlCharacter` (no regex escapes needed).
const SAFE_FILE_NAME = /^[^<>:"/\\|?*]+$/;
const MIME_TYPE =
  /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;\s*[a-z0-9!#$&^_.+-]+=[a-z0-9!#$&^_.+-]+)*$/i;
const FORMAT_LABEL = /^[A-Za-z0-9+-.]+$/;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const FILE_ID_SUFFIX = /^file::([\s\S]+)::(\d+)::(\d+)$/;
const GENERIC_MIME_TYPE = 'application/octet-stream';

const BOOK_FIELDS = [
  'id',
  'kind',
  'title',
  'fileName',
  'fileId',
  'mimeType',
  'format',
  'size',
  'lastModified',
  'blob',
  'textLength',
  'payload',
  'chapter',
  'scrollTop',
  'rsvpIndex',
  'progressPercent',
  'lastReadAt',
];
const HIGHLIGHT_FIELDS = [
  'id',
  'bookId',
  'chapterIndex',
  'chapterHref',
  'startOffset',
  'endOffset',
  'quote',
  'prefix',
  'suffix',
  'createdAt',
];

// ── Primitive checks ─────────────────────────────────────────────────────────

function safeText(value, maxLength, { allowEmpty = false } = {}) {
  return (
    typeof value === 'string' &&
    value.length <= maxLength &&
    (allowEmpty || value.length > 0) &&
    !isForbiddenObjectKey(value)
  );
}

function hasControlCharacter(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function safeFileName(value) {
  return (
    safeText(value, BACKUP_LIMITS.fileName) &&
    SAFE_FILE_NAME.test(value) &&
    !hasControlCharacter(value) &&
    value.trim() === value &&
    !/^\.+$/.test(value)
  );
}

function safeMimeType(value) {
  return (
    typeof value === 'string' && value.length <= BACKUP_LIMITS.fileName && MIME_TYPE.test(value)
  );
}

function validTime(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= BACKUP_LIMITS.maxTimestamp;
}

function validIndex(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function codec(name, codecEnvironment) {
  const fn = codecEnvironment?.[name];
  if (typeof fn !== 'function') {
    throw new BackupError(
      'Binary encoding is not available in this browser.',
      'unsupported-environment',
    );
  }
  return fn;
}

// ── Base64 ───────────────────────────────────────────────────────────────────

export function bytesToBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  }
  return codec('btoa', globalThis)(binary);
}

export function base64ToBytes(value) {
  const binary = codec('atob', globalThis)(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** Validate in one pass without decoding or backtracking over a large file. */
export function isCanonicalBase64(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) {
    return false;
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const end = value.length - padding;
  if (/[^A-Za-z0-9+/]/.test(value.slice(0, end))) {
    return false;
  }
  if (padding === 0) {
    return true;
  }
  const lastDigit = BASE64_ALPHABET.indexOf(value[end - 1]);
  const unusedBits = padding === 2 ? 15 : 3;
  return (lastDigit & unusedBits) === 0;
}

function base64ByteLength(value) {
  return (value.length / 4) * 3 - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0);
}

async function readBlobBytes(blob) {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result));
      reader.onerror = () =>
        reject(reader.error || new Error('The stored file could not be read.'));
      reader.readAsArrayBuffer(blob);
    });
  }
  fail('The stored file could not be read.', 'export-failed');
  return null;
}

function makeBlob(bytes, type) {
  if (typeof Blob !== 'undefined') {
    return new Blob([bytes], { type });
  }
  return new File([bytes], 'book.bin', { type });
}

// ── Export ───────────────────────────────────────────────────────────────────

function pick(metadata, payload, field) {
  if (metadata && Object.prototype.hasOwnProperty.call(metadata, field)) {
    return metadata[field];
  }
  if (payload && Object.prototype.hasOwnProperty.call(payload, field)) {
    return payload[field];
  }
  return undefined;
}

function exportProgress(metadata, payload) {
  // Normalized and bounded: only the known progress fields are kept.
  const progress = normalizeProgressPatch({
    chapter: pick(metadata, payload, 'chapter'),
    scrollTop: pick(metadata, payload, 'scrollTop'),
    rsvpIndex: pick(metadata, payload, 'rsvpIndex'),
    lastReadAt: pick(metadata, payload, 'lastReadAt'),
    progressPercent: pick(metadata, payload, 'progressPercent'),
  });
  const record = {
    chapter: progress.chapter ?? 0,
    scrollTop: progress.scrollTop ?? 0,
    rsvpIndex: progress.rsvpIndex ?? 0,
    lastReadAt: progress.lastReadAt ?? 0,
  };
  if (progress.progressPercent !== undefined) {
    record.progressPercent = progress.progressPercent;
  }
  return record;
}

function exportBook(id, metadata, payload) {
  const title = safeText(pick(metadata, payload, 'title'), BACKUP_LIMITS.title)
    ? pick(metadata, payload, 'title')
    : 'Untitled';
  if (!isValidLibraryId(id)) {
    fail('A saved book has an invalid identity.', 'export-failed');
  }
  const kind = id.startsWith('paste::') ? 'paste' : 'file';
  const storedKind = pick(metadata, payload, 'kind');
  if (
    (storedKind && storedKind !== kind) ||
    (kind === 'file' && typeof payload?.textContent === 'string')
  ) {
    fail('A saved book has inconsistent content and identity.', 'export-failed');
  }
  const book = {
    id,
    kind,
    title,
    ...exportProgress(metadata, payload),
  };

  if (book.kind === 'paste') {
    const text = typeof payload?.textContent === 'string' ? payload.textContent : '';
    book.textLength = text.length;
    book.payload = text;
    return book;
  }

  const match = FILE_ID_SUFFIX.exec(id);
  if (
    !match ||
    !safeFileName(match[1]) ||
    !validIndex(Number(match[2])) ||
    !validTime(Number(match[3]))
  ) {
    fail('A saved file has an invalid name or identity.', 'export-failed');
  }
  book.fileName = match[1];
  book.fileId = id;
  book.mimeType = safeMimeType(pick(metadata, payload, 'mimeType'))
    ? pick(metadata, payload, 'mimeType')
    : GENERIC_MIME_TYPE;
  const format = pick(metadata, payload, 'format');
  if (typeof format === 'string' && FORMAT_LABEL.test(format) && format) {
    book.format = format;
  }
  book.lastModified = Number(match[3]);

  const blob = payload?.blob;
  book.size = blob ? blob.size : Number(match[2]);
  if (blob) {
    if (!validIndex(blob.size) || blob.size > BACKUP_LIMITS.fileBytes) {
      fail('A stored file is too large or invalid.', 'export-failed');
    }
    book.blob = { mimeType: book.mimeType, size: blob.size, data: '' };
  }
  return book;
}

async function attachBlobData(book, payload, totals) {
  const blob = payload?.blob;
  if (!blob) {
    return;
  }
  const size = blob.size;
  totals.bytes += size;
  if (totals.bytes > BACKUP_LIMITS.totalBytes) {
    fail('The library is too large to include in a single backup.', 'export-failed');
  }
  const bytes = await readBlobBytes(blob);
  if (bytes.length !== size) {
    fail(`"${book.title}" could not be read completely.`, 'export-failed');
  }
  book.blob.data = bytesToBase64(bytes);
}

function exportHighlight(record) {
  const normalized = normalizeHighlight(record);
  if (!normalized) {
    fail('A stored highlight could not be exported.', 'export-failed');
  }
  return normalized;
}

function currentRsvp() {
  return {
    wpm: AppState.rsvp?.wpm,
    index: AppState.rsvp?.index,
  };
}

/** Serializes settings, reader state, all supported books, and highlights. */
export async function exportBackup() {
  const snapshot = await LibraryDB.exportSnapshot();
  const metadataById = new Map(snapshot.metadata.map((record) => [record.id, record]));
  const payloadById = new Map(snapshot.payloads.map((record) => [record.id, record]));
  const ids = [...new Set([...metadataById.keys(), ...payloadById.keys()])];
  if (ids.length > BACKUP_LIMITS.books) {
    fail('The library is too large to include in a single backup.', 'export-failed');
  }

  const totals = { bytes: 0 };
  const books = [];
  for (const id of ids) {
    const payload = payloadById.get(id) || null;
    // Paste payloads are the only full record data in `items`; files store the
    // blob there and metadata elsewhere. A paste without an item keeps its
    // summary only.
    const book = exportBook(id, metadataById.get(id) || null, payload);
    if (book.kind === 'file') {
      await attachBlobData(book, payload, totals);
    } else if (book.textLength > BACKUP_LIMITS.pasteChars) {
      fail(`"${book.title}" is too large to include in a backup.`, 'export-failed');
    }
    books.push(book);
  }

  const record = {
    format: BACKUP_FORMAT,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    settings: normalizeSettings(AppState.settings),
    readerState: getReaderStateSnapshot(),
    rsvp: normalizeRsvpState(currentRsvp()),
    books,
    highlights: snapshot.highlights.map(exportHighlight),
  };
  return JSON.stringify(record, null, 2);
}

// ── Import: validation (no writes) ───────────────────────────────────────────

function objectAt(value, label) {
  if (!isRecord(value)) {
    fail(`${label} must be an object.`);
  }
  return value;
}

function onlyKeys(record, allowed, label) {
  for (const key of Object.keys(record)) {
    if (isForbiddenObjectKey(key)) {
      fail(`${label} contains an unsafe key.`);
    }
    if (!allowed.includes(key)) {
      fail(`${label} contains an unsupported field.`);
    }
  }
}

function arrayAt(value, max, label, { min = 0 } = {}) {
  if (!Array.isArray(value)) {
    fail(`${label} must be an array.`);
  }
  if (value.length < min || value.length > max) {
    fail(`${label} has an invalid number of entries.`);
  }
  return value;
}

function validateProgress(book, label) {
  if (!validTime(book.lastReadAt)) {
    fail(`${label} has an invalid last-read time.`);
  }
  if (!safeText(book.title, BACKUP_LIMITS.title)) {
    fail(`${label} has an invalid title.`);
  }
  for (const field of ['chapter', 'rsvpIndex']) {
    const value = book[field];
    if (value !== undefined && !validIndex(value)) {
      fail(`${label} has an invalid ${field}.`);
    }
  }
  if (book.scrollTop !== undefined && !(Number.isFinite(book.scrollTop) && book.scrollTop >= 0)) {
    fail(`${label} has an invalid scroll position.`);
  }
  if (
    book.progressPercent !== undefined &&
    !(
      Number.isFinite(book.progressPercent) &&
      book.progressPercent >= 0 &&
      book.progressPercent <= 100
    )
  ) {
    fail(`${label} has an invalid progress value.`);
  }
}

function progressFields(book) {
  const record = {
    chapter: book.chapter ?? 0,
    scrollTop: book.scrollTop ?? 0,
    rsvpIndex: book.rsvpIndex ?? 0,
    lastReadAt: book.lastReadAt,
  };
  if (book.progressPercent !== undefined) {
    record.progressPercent = book.progressPercent;
  }
  return record;
}

function validatePasteBook(book, label) {
  if (typeof book.payload !== 'string') {
    fail(`${label} is missing its text payload.`);
  }
  if (book.payload.length > BACKUP_LIMITS.pasteChars) {
    fail(`${label} payload is too large.`);
  }
  if (book.textLength !== undefined && book.textLength !== book.payload.length) {
    fail(`${label} text length does not match its payload.`);
  }
  // `textLength` used to carry the raw character count; drop it from the
  // stored record so `toLibraryMetadata` recomputes it from the text.
  return {
    id: book.id,
    kind: 'paste',
    title: book.title,
    textContent: book.payload,
    ...progressFields(book),
  };
}

function validateFileBook(book, label) {
  if (Object.hasOwn(book, 'payload') || Object.hasOwn(book, 'textLength')) {
    fail(label + ' has fields reserved for pasted text.');
  }
  const match = FILE_ID_SUFFIX.exec(book.id);
  const fileName = match ? match[1] : '';
  if (!safeFileName(fileName)) {
    fail(`${label} has an invalid file name.`);
  }
  if (!safeFileName(book.fileName) || book.fileName !== fileName) {
    fail(`${label} has an unsafe or mismatched file name.`);
  }
  if (book.fileId !== undefined && book.fileId !== book.id) {
    fail(`${label} file ID must match its record ID.`);
  }
  if (
    !validIndex(book.size) ||
    !validIndex(Number(match[2])) ||
    (book.blob === undefined && book.size !== Number(match[2]))
  ) {
    fail(`${label} has an invalid size.`);
  }
  if (!validTime(book.lastModified) || book.lastModified !== Number(match[3])) {
    fail(`${label} has an invalid modification time.`);
  }
  if (book.blob !== undefined && book.size > BACKUP_LIMITS.fileBytes) {
    fail(`${label} is too large.`);
  }
  if (!safeMimeType(book.mimeType)) {
    fail(`${label} has an invalid MIME type.`);
  }
  if (
    book.format !== undefined &&
    !(typeof book.format === 'string' && book.format.length <= 32 && FORMAT_LABEL.test(book.format))
  ) {
    fail(`${label} has an invalid format.`);
  }

  let blob;
  if (book.blob !== undefined) {
    const description = objectAt(book.blob, `${label} file payload`);
    onlyKeys(description, ['mimeType', 'size', 'data'], `${label} file payload`);
    if (description.mimeType !== book.mimeType || description.size !== book.size) {
      fail(`${label} file payload does not match its book record.`);
    }
    const emptyPayload = description.data === '' && book.size === 0;
    if (
      !emptyPayload &&
      (!isCanonicalBase64(description.data) || base64ByteLength(description.data) !== book.size)
    ) {
      fail(`${label} file payload is not valid base64 of the declared size.`);
    }
    blob = makeBlob(base64ToBytes(description.data), book.mimeType);
  }

  return {
    id: book.id,
    kind: 'file',
    title: book.title,
    fileName,
    fileId: book.id,
    mimeType: book.mimeType,
    format: typeof book.format === 'string' ? book.format : undefined,
    size: book.size,
    lastModified: book.lastModified,
    ...(blob ? { blob } : {}),
    ...progressFields(book),
  };
}

function validateHighlight(highlight, label, bookIds) {
  const record = objectAt(highlight, label);
  onlyKeys(record, HIGHLIGHT_FIELDS, label);
  if (!isValidHighlightId(record.id)) {
    fail(`${label} has an invalid identifier.`);
  }
  const normalized = normalizeHighlight(record);
  if (
    !normalized ||
    !validTime(record.createdAt) ||
    ['quote', 'chapterHref', 'prefix', 'suffix'].some(
      (field) => record[field] !== normalized[field],
    )
  ) {
    fail(`${label} has an invalid anchor, quote, or book reference.`);
  }
  if (!bookIds.has(normalized.bookId)) {
    fail(`${label} refers to a book that is not in the backup.`);
  }
  if (
    normalized.chapterHref !== undefined &&
    !safeText(normalized.chapterHref, BACKUP_LIMITS.chapterHref, { allowEmpty: true })
  ) {
    fail(`${label} has an invalid chapter reference.`);
  }
  return normalized;
}

/**
 * Parses and fully validates a backup string. Returns the normalized records
 * to write plus the settings/reader state to apply. Writes nothing.
 */
export function parseBackup(jsonString) {
  if (typeof jsonString !== 'string') {
    fail('A backup is a JSON string.');
  }
  if (!jsonString.trim()) {
    fail('The backup file is empty.');
  }
  if (jsonString.length > BACKUP_LIMITS.jsonLength) {
    fail('The backup file is too large.');
  }

  let parsed;
  try {
    // Refuse unsafe keys instead of silently dropping them: a backup that
    // contains them is not something ReadRot wrote.
    parsed = JSON.parse(jsonString, (key, value) => {
      if (isForbiddenObjectKey(key)) {
        fail('The backup contains an unsafe key.');
      }
      return value;
    });
  } catch (error) {
    if (error instanceof BackupError) {
      throw error;
    }
    fail('The backup is not valid JSON.');
  }

  const root = objectAt(parsed, 'The backup');
  onlyKeys(
    root,
    [
      'format',
      'schemaVersion',
      'exportedAt',
      'settings',
      'readerState',
      'rsvp',
      'books',
      'highlights',
    ],
    'The backup',
  );
  if (root.format !== BACKUP_FORMAT) {
    fail('This file is not a ReadRot backup.');
  }
  if (root.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    fail('This backup was created by an incompatible version of ReadRot.', 'unsupported-version');
  }
  if (typeof root.exportedAt !== 'string' || Number.isNaN(Date.parse(root.exportedAt))) {
    fail('The backup has an invalid export timestamp.');
  }

  const settingsInput = objectAt(root.settings, 'Backup settings');
  onlyKeys(settingsInput, Object.keys(normalizeSettings({})), 'Backup settings');
  const readerStateInput = objectAt(root.readerState, 'Backup reader state');
  onlyKeys(
    readerStateInput,
    ['version', 'currentChapter', 'currentBookId', 'scrollTopByBook'],
    'Backup reader state',
  );
  if (readerStateInput.version !== undefined && readerStateInput.version !== READER_STATE_VERSION) {
    fail('Backup reader state has an unsupported version.');
  }
  const rsvpInput = objectAt(root.rsvp, 'Backup RSVP state');
  onlyKeys(rsvpInput, ['wpm', 'index'], 'Backup RSVP state');
  // `normalizeReaderState` validates/ignores unknown books and chapters, and
  // `normalizeSettings` bounds every value; unsafe keys were removed on parse.

  const rawBooks = arrayAt(root.books, BACKUP_LIMITS.books, 'The backup book list');
  const bookIds = new Set();
  const books = [];
  let totalBytes = 0;
  for (let index = 0; index < rawBooks.length; index += 1) {
    const label = `Book ${index + 1}`;
    const book = objectAt(rawBooks[index], label);
    onlyKeys(book, BOOK_FIELDS, label);
    if (
      !isValidLibraryId(book.id) ||
      ((book.kind === 'file' || book.kind === 'paste') && !book.id.startsWith(book.kind + '::'))
    ) {
      fail(`${label} has an invalid identifier.`);
    }
    if (bookIds.has(book.id)) {
      fail(`${label} duplicates another book.`);
    }
    bookIds.add(book.id);
    validateProgress(book, label);

    if (book.kind === 'paste') {
      onlyKeys(
        book,
        [
          'id',
          'kind',
          'title',
          'textLength',
          'payload',
          'chapter',
          'scrollTop',
          'rsvpIndex',
          'progressPercent',
          'lastReadAt',
        ],
        label,
      );
      books.push(validatePasteBook(book, label));
    } else if (book.kind === 'file') {
      const normalized = validateFileBook(book, label);
      totalBytes += normalized.blob?.size ?? 0;
      if (totalBytes > BACKUP_LIMITS.totalBytes) {
        fail('The backup contains too much book data.');
      }
      books.push(normalized);
    } else {
      fail(`${label} has an unsupported kind.`);
    }
  }

  const rawHighlights = arrayAt(
    root.highlights,
    BACKUP_LIMITS.highlights,
    'The backup highlight list',
  );
  const highlightIds = new Set();
  const highlights = rawHighlights.map((highlight, index) => {
    const label = `Highlight ${index + 1}`;
    const normalized = validateHighlight(highlight, label, bookIds);
    if (highlightIds.has(normalized.id)) {
      fail(`${label} duplicates another highlight.`);
    }
    highlightIds.add(normalized.id);
    return normalized;
  });

  const highlightCounts = new Map();
  for (const highlight of highlights) {
    const count = (highlightCounts.get(highlight.bookId) || 0) + 1;
    highlightCounts.set(highlight.bookId, count);
    if (count > BACKUP_LIMITS.highlights) {
      fail('A book in the backup has too many highlights.');
    }
  }

  return {
    books,
    highlights,
    settings: normalizeSettings(settingsInput),
    readerState: normalizeReaderState(readerStateInput),
    rsvp: normalizeRsvpState(rsvpInput),
  };
}

// ── Import: writes ───────────────────────────────────────────────────────────

function persist(key, value) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, JSON.stringify(value));
    }
  } catch (_error) {
    // Quota or privacy-mode failures leave the previous stored value.
  }
}

function applyImportedSettings(settings) {
  Object.assign(AppState.settings, settings);
  persist(STORAGE_KEYS.settings, AppState.settings);
  applySettingsToDOM();
}

function applyImportedState({ readerState, rsvp }) {
  AppState.currentChapter = readerState.currentChapter;
  AppState.progress.scrollTopByBook = readerState.scrollTopByBook;
  persist(STORAGE_KEYS.reader, { version: READER_STATE_VERSION, ...readerState });
  Object.assign(AppState.rsvp, rsvp);
  persist(STORAGE_KEYS.rsvp, rsvp);
}

/**
 * Validates everything, replaces the library (books + highlights) inside one
 * readwrite transaction, and then applies settings and reader state. Returns
 * `void`; validation failures write nothing.
 */
export async function importBackup(jsonString) {
  const { books, highlights, settings, readerState, rsvp } = parseBackup(jsonString);
  await LibraryDB.replaceLibrary({ books, highlights });
  applyImportedSettings(settings);
  applyImportedState({ readerState, rsvp });
}

/**
 * Validates and writes only the library portion (books + highlights) and
 * returns the parsed backup. Exported for callers and tests that do not want
 * reader settings touched.
 */
export async function importBackupData(jsonString) {
  const parsed = parseBackup(jsonString);
  await LibraryDB.replaceLibrary({ books: parsed.books, highlights: parsed.highlights });
  return parsed;
}
