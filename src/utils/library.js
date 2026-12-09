/**
 * ReadRot library storage.
 *
 * `readrot-library` schema:
 *
 * - v1 (shipped, 8c92639): one `items` store keyed by `id`, holding full file
 *   or paste records.
 * - v2 (integration): `items` keeps the file/paste payloads and a new
 *   `metadata` store keeps the lightweight list records.
 * - v3: adds `highlights` (key path `id`, non-unique `bookId` index).
 *
 * Both v1 and v2 upgrade in the version-change transaction to v3 with v2
 * metadata and payloads preserved. `open()` is the only place this module
 * talks to IndexedDB so the other modules (storage, backup) reuse one
 * connection policy.
 */

export const LIBRARY_DB_NAME = 'readrot-library';
export const LIBRARY_DB_VERSION = 3;
export const LIBRARY_CONTENT_STORE = 'items';
export const LIBRARY_METADATA_STORE = 'metadata';
export const LIBRARY_HIGHLIGHTS_STORE = 'highlights';

export const MAX_LIBRARY_ID_LENGTH = 1000;

const PAYLOAD_FIELDS = Object.freeze(['blob', 'textContent']);

const HEAVY_FIELDS = new Set([
  ...PAYLOAD_FIELDS,
  'arrayBuffer',
  'chapters',
  'content',
  'originalContent',
]);

export const FORBIDDEN_OBJECT_KEYS = Object.freeze(['__proto__', 'prototype', 'constructor']);

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isForbiddenObjectKey(key) {
  return FORBIDDEN_OBJECT_KEYS.includes(key);
}

export function validId(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function finiteNumber(value, min, max) {
  if (
    (typeof value !== 'number' && typeof value !== 'string')
    || (typeof value === 'string' && !value.trim())
  ) {
    return null;
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return null;
  }

  return Math.min(max, Math.max(min, parsed));
}

export function nonNegativeInteger(value) {
  const parsed = finiteNumber(value, 0, Number.MAX_SAFE_INTEGER);
  return parsed !== null && Number.isInteger(parsed) ? parsed : null;
}

// Shipped ID shapes are preserved verbatim so existing library records keep
// resolving: `file::name::size::lastModified` and `paste::timestamp::random`.
const FILE_ID_PATTERN = /^file::[\s\S]+::\d+::\d+$/;
const PASTE_ID_PATTERN = /^paste::\d+::[a-z0-9]+$/;

export function makeFileId(file) {
  if (!file || typeof file.name !== 'string') {
    throw new TypeError('A file with a name is required.');
  }

  const size = nonNegativeInteger(file.size) ?? 0;
  const lastModified = nonNegativeInteger(file.lastModified) ?? 0;
  return `file::${file.name}::${size}::${lastModified}`;
}

export function makePasteId(now = Date.now(), random = Math.random()) {
  const timestamp = nonNegativeInteger(now) ?? Date.now();
  const randomValue = finiteNumber(random, 0, 0.9999999999999999) ?? Math.random();
  return `paste::${timestamp}::${randomValue.toString(36).slice(2) || '0'}`;
}

/**
 * True for well-formed shipped library IDs that are also safe as IndexedDB
 * keys and object keys.
 */
export function isValidLibraryId(value) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_LIBRARY_ID_LENGTH
    || isForbiddenObjectKey(value)
  ) {
    return false;
  }
  return FILE_ID_PATTERN.test(value) || PASTE_ID_PATTERN.test(value);
}

export function toLibraryMetadata(item) {
  if (!isRecord(item) || !validId(item.id)) {
    return null;
  }

  const metadata = { id: item.id };
  for (const [key, value] of Object.entries(item)) {
    if (
      key === 'id'
      || HEAVY_FIELDS.has(key)
      || isForbiddenObjectKey(key)
      || value === undefined
    ) {
      continue;
    }
    metadata[key] = value;
  }
  if (item.kind === 'paste' && typeof item.textContent === 'string') {
    metadata.textLength = item.textContent.length;
  }
  return metadata;
}

export function toLibraryPayload(item) {
  if (!isRecord(item) || !validId(item.id)) {
    return null;
  }

  const payload = { id: item.id };
  for (const field of PAYLOAD_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(item, field)) {
      payload[field] = item[field];
    }
  }
  return payload;
}

export function hasLibraryPayload(payload) {
  return isRecord(payload)
    && PAYLOAD_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(payload, field));
}

export function mergeLibraryRecord(payload, metadata) {
  if (!payload && !metadata) {
    return null;
  }
  return {
    ...(isRecord(payload) ? payload : {}),
    ...(isRecord(metadata) ? metadata : {}),
  };
}

export function sortByRecency(items) {
  return [...(items || [])].sort(
    (left, right) => (finiteNumber(right?.lastReadAt, -Infinity, Infinity) ?? 0)
      - (finiteNumber(left?.lastReadAt, -Infinity, Infinity) ?? 0),
  );
}

export function normalizeProgressPatch(value) {
  if (!isRecord(value)) {
    return {};
  }

  const normalized = {};
  const chapter = nonNegativeInteger(value.chapter);
  const rsvpIndex = nonNegativeInteger(value.rsvpIndex);
  const scrollTop = finiteNumber(value.scrollTop, 0, Number.MAX_SAFE_INTEGER);
  const lastReadAt = finiteNumber(value.lastReadAt, 0, Number.MAX_SAFE_INTEGER);
  const progressPercent = finiteNumber(value.progressPercent, 0, 100);

  if (chapter !== null) normalized.chapter = chapter;
  if (rsvpIndex !== null) normalized.rsvpIndex = rsvpIndex;
  if (scrollTop !== null) normalized.scrollTop = scrollTop;
  if (lastReadAt !== null) normalized.lastReadAt = lastReadAt;
  if (progressPercent !== null) normalized.progressPercent = progressPercent;

  return normalized;
}

// ── Highlights ───────────────────────────────────────────────────────────────

export const MAX_HIGHLIGHT_QUOTE_LENGTH = 20000;
export const MAX_HIGHLIGHT_CONTEXT_LENGTH = 2000;
const MAX_HIGHLIGHT_NOTE_LENGTH = 2000;
const HIGHLIGHT_COLORS = new Set(['yellow', 'green', 'blue', 'pink']);

function optionalPlainText(value, maxLength) {
  if (typeof value !== 'string') {
    return undefined;
  }
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/**
 * Normalizes a highlight candidate. Returns `null` for records that cannot be
 * stored (missing fields, invalid anchor ranges, unsafe keys).
 */
export function normalizeHighlight(value, { now = Date.now() } = {}) {
  if (!isRecord(value)) {
    return null;
  }

  for (const key of Object.keys(value)) {
    if (isForbiddenObjectKey(key)) {
      return null;
    }
  }

  const bookId = typeof value.bookId === 'string' ? value.bookId : '';
  const chapterIndex = value.chapterIndex;
  const startOffset = value.startOffset;
  const endOffset = value.endOffset;
  const quote = value.quote;

  if (
    !isValidLibraryId(bookId)
    || !Number.isSafeInteger(chapterIndex)
    || chapterIndex < 0
    || !Number.isSafeInteger(startOffset)
    || !Number.isSafeInteger(endOffset)
    || startOffset < 0
    || endOffset <= startOffset
    || typeof quote !== 'string'
    || !quote
  ) {
    return null;
  }

  const id = value.id === undefined || value.id === null ? makeHighlightId(now) : value.id;
  if (!isValidHighlightId(id)) {
    return null;
  }

  const normalized = {
    id,
    bookId,
    chapterIndex,
    startOffset,
    endOffset,
    quote: optionalPlainText(quote, MAX_HIGHLIGHT_QUOTE_LENGTH),
    createdAt: finiteNumber(value.createdAt, 0, Number.MAX_SAFE_INTEGER) ?? 0,
  };

  const chapterHref = optionalPlainText(value.chapterHref, 2048);
  if (chapterHref !== undefined) {
    normalized.chapterHref = chapterHref;
  }
  const prefix = optionalPlainText(value.prefix, MAX_HIGHLIGHT_CONTEXT_LENGTH);
  if (prefix !== undefined) {
    normalized.prefix = prefix;
  }
  const suffix = optionalPlainText(value.suffix, MAX_HIGHLIGHT_CONTEXT_LENGTH);
  if (suffix !== undefined) {
    normalized.suffix = suffix;
  }
  const note = optionalPlainText(value.note, MAX_HIGHLIGHT_NOTE_LENGTH);
  if (note !== undefined) {
    normalized.note = note;
  }
  if (HIGHLIGHT_COLORS.has(value.color)) {
    normalized.color = value.color;
  }

  return normalized;
}

export const HIGHLIGHT_FIELDS = Object.freeze([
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
  'note',
  'color',
]);

// Highlight IDs are opaque URL-safe tokens; generated IDs are unique enough
// that an explicit `id` is only accepted when it matches this shape.
const HIGHLIGHT_ID_PATTERN = /^hl-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;

export function isValidHighlightId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && HIGHLIGHT_ID_PATTERN.test(value);
}

export function makeHighlightId(now = Date.now(), random = Math.random()) {
  const timestamp = nonNegativeInteger(now) ?? Date.now();
  const randomValue = finiteNumber(random, 0, 0.9999999999999999) ?? Math.random();
  return `hl-${timestamp.toString(36)}-${randomValue.toString(36).slice(2) || '0'}`;
}

export function assertValidHighlight(value) {
  const normalized = normalizeHighlight(value);
  if (!normalized) {
    throw new TypeError('A highlight needs a library book id, chapter index, ordered offsets, and a quote.');
  }
  return normalized;
}

// ── IndexedDB plumbing ───────────────────────────────────────────────────────

export class LibraryOpenError extends Error {
  constructor(message, code, cause) {
    super(message);
    this.name = 'LibraryOpenError';
    this.code = code;
    if (cause) {
      this.cause = cause;
    }
  }
}

const connections = new Map();
let pendingOpen = null;

/** How long a blocked open waits for older tabs before reporting `blocked`. */
export const BLOCKED_OPEN_TIMEOUT_MS = 5000;

function getIndexedDB() {
  const databaseFactory = globalThis.indexedDB;
  if (!databaseFactory || typeof databaseFactory.open !== 'function') {
    throw new LibraryOpenError('IndexedDB is not available in this browser.', 'indexeddb-unavailable');
  }
  return databaseFactory;
}

export function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed.'));
  });
}

export function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('IndexedDB transaction failed.'));
    transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction was aborted.'));
  });
}

// Every read/write runs after `open()` has upgraded the database to v3, so the
// `metadata` and `highlights` stores always exist here.
function readAllMetadata(transaction) {
  return requestResult(transaction.objectStore(LIBRARY_METADATA_STORE).getAll()).then((items) => items || []);
}

// A plain string key is itself the range `IDBKeyRange.only(key)`, so this does
// not depend on the `IDBKeyRange` global.
function readHighlightsForBook(transaction, bookId) {
  const store = transaction.objectStore(LIBRARY_HIGHLIGHTS_STORE);
  return requestResult(store.index('bookId').getAll(bookId)).then((items) => items || []);
}

function readAllHighlights(transaction) {
  return requestResult(transaction.objectStore(LIBRARY_HIGHLIGHTS_STORE).getAll()).then((items) => items || []);
}

function migrateInTransaction(transaction) {
  const contentStore = transaction.objectStore(LIBRARY_CONTENT_STORE);
  const metadataStore = transaction.objectStore(LIBRARY_METADATA_STORE);
  const cursorRequest = contentStore.openCursor();

  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (!cursor) {
      return;
    }

    const id = cursor.value?.id;
    if (id !== undefined) {
      // v2 records already have authoritative metadata; only v1 payloads (and
      // v2 payloads without metadata) are backfilled. A record that cannot be
      // inspected fails NoModificationAllowedError and aborts the whole
      // upgrade transaction, rolling the version change back.
      const existing = metadataStore.get(id);
      existing.onsuccess = () => {
        if (existing.result) {
          return;
        }
        const metadata = toLibraryMetadata(cursor.value);
        if (metadata) {
          metadataStore.put(metadata);
        }
      };
    }
    cursor.continue();
  };
}

function closeConnection() {
  const connection = connections.get(LIBRARY_DB_NAME);
  connections.delete(LIBRARY_DB_NAME);
  try {
    connection?.close();
  } catch (_error) {
    // Already closed.
  }
  return !!connection;
}

export function close() {
  return closeConnection();
}

export function isOpen() {
  return connections.has(LIBRARY_DB_NAME);
}

function upgradeDatabase(database, oldVersion, transaction) {
  const fresh = oldVersion < 1;

  if (!database.objectStoreNames.contains(LIBRARY_CONTENT_STORE)) {
    database.createObjectStore(LIBRARY_CONTENT_STORE, { keyPath: 'id' });
  }

  if (!database.objectStoreNames.contains(LIBRARY_METADATA_STORE)) {
    const metadataStore = database.createObjectStore(LIBRARY_METADATA_STORE, { keyPath: 'id' });
    metadataStore.createIndex('lastReadAt', 'lastReadAt', { unique: false });
  }

  if (!database.objectStoreNames.contains(LIBRARY_HIGHLIGHTS_STORE)) {
    const highlightStore = database.createObjectStore(LIBRARY_HIGHLIGHTS_STORE, { keyPath: 'id' });
    highlightStore.createIndex('bookId', 'bookId', { unique: false });
  }

  // v1 -> v2 -> v3 backfills lightweight metadata from the full v1 records in
  // the same transaction. Any request failure aborts the whole upgrade.
  if (!fresh && oldVersion < LIBRARY_DB_VERSION && transaction) {
    migrateInTransaction(transaction);
  }
}

/**
 * Opens `readrot-library` at v3. Returns the database connection. Open errors,
 * blocked upgrades and incompatible versions reject with `LibraryOpenError`
 * and never delete the stored data.
 */
export function open() {
  const existing = connections.get(LIBRARY_DB_NAME);
  if (existing) {
    return Promise.resolve(existing);
  }
  if (pendingOpen) {
    return pendingOpen;
  }

  let request;
  try {
    request = getIndexedDB().open(LIBRARY_DB_NAME, LIBRARY_DB_VERSION);
  } catch (error) {
    return Promise.reject(new LibraryOpenError('Could not open the library database.', 'open-failed', error));
  }

  pendingOpen = new Promise((resolve, reject) => {
    let settled = false;
    let blockedTimer = null;
    let upgradeFailure = null;

    const finish = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(blockedTimer);
      pendingOpen = null;
      callback(value);
    };

    request.onupgradeneeded = (event) => {
      // Hold onto the versionchange transaction: browsers may clear
      // `request.transaction` before `onerror` fires.
      const transaction = request.transaction;
      // An upgrade can fail synchronously here or later, from a request
      // callback such as the metadata backfill. Either way the transaction
      // aborts and the open request fails; `isUpgradeFailure()` reports both as
      // one error instead of a generic open failure.
      transaction.onabort = () => {
        upgradeFailure = transaction.error || new Error('The library upgrade was aborted.');
      };
      try {
        upgradeDatabase(request.result, event.oldVersion, transaction);
      } catch (error) {
        upgradeFailure = error;
        try {
          transaction.abort();
        } catch (_error) {
          // Aborting is best effort; `onerror` may still fire.
        }
        finish(reject, new LibraryOpenError(
          'The library database could not be upgraded.',
          'upgrade-failed',
          error,
        ));
      }
    };

    request.onblocked = () => {
      // A queued upgrade cannot start until older connections go away. Report
      // it only after BLOCKED_OPEN_TIMEOUT_MS; if the blocker closes first, the
      // request proceeds normally and the timer is cleared in `finish`.
      if (settled || blockedTimer) {
        return;
      }
      blockedTimer = setTimeout(() => {
        finish(reject, new LibraryOpenError(
          'Close other ReadRot tabs to upgrade the library, then try again.',
          'blocked',
        ));
      }, BLOCKED_OPEN_TIMEOUT_MS);
    };

    request.onsuccess = () => {
      const database = request.result;
      if (settled) {
        // A late or duplicate success must never leak a connection.
        database.close();
        return;
      }

      const closeOnVersionChange = () => {
        // Another tab wants a newer schema: release our connection so it is
        // not blocked, and reopen lazily on the next call.
        closeConnection();
        database.close();
      };
      database.onversionchange = closeOnVersionChange;
      database.onclose = () => {
        if (connections.get(LIBRARY_DB_NAME) === database) {
          connections.delete(LIBRARY_DB_NAME);
        }
      };
      connections.set(LIBRARY_DB_NAME, database);
      finish(resolve, database);
    };

    request.onerror = () => {
      // A request error during an upgrade (e.g. a failed backfill request)
      // aborts the versionchange transaction and fires this handler.
      if (upgradeFailure) {
        finish(reject, new LibraryOpenError(
          'The library database could not be upgraded.',
          'upgrade-failed',
          upgradeFailure,
        ));
        return;
      }
      const error = request.error || new Error('The library database could not be opened.');
      const incompatible = error?.name === 'VersionError';
      finish(reject, new LibraryOpenError(
        incompatible
          ? 'This library was created by a newer version of ReadRot.'
          : 'The library database could not be opened.',
        incompatible ? 'incompatible-version' : 'open-failed',
        error,
      ));
    };
  });

  return pendingOpen;
}

async function openConnection() {
  const database = await open();
  // Another tab may have requested a version change between our cached check
  // and this call; the cached connection is closed in that case.
  if (database.closed) {
    closeConnection();
    return open();
  }
  return database;
}

async function withTransaction(storeNames, mode, run) {
  const database = await openConnection();
  const transaction = database.transaction(storeNames, mode);
  const done = transactionDone(transaction);

  let result;
  try {
    result = await run(transaction, done);
  } catch (error) {
    try {
      transaction.abort();
    } catch (_error) {
      // Already completed or aborted.
    }
    try {
      await done;
    } catch (_error) {
      // The original error is more useful than the abort error.
    }
    throw error;
  }

  await done;
  return result;
}

// ── Books ────────────────────────────────────────────────────────────────────

export const LibraryDB = Object.freeze({
  open,
  listBooks: (...args) => getLibraryItems(...args),
  getBook: (...args) => getLibraryItem(...args),
  saveBook: (...args) => putLibraryItem(...args),
  deleteBook: (...args) => deleteLibraryItem(...args),
  listHighlights: (...args) => getHighlights(...args),
  saveHighlight: (...args) => putHighlight(...args),
  deleteHighlight: (...args) => deleteHighlight(...args),
  clearBooks: (...args) => clearLibraryItems(...args),
  updateProgress: (...args) => updateProgress(...args),
  clearHighlights: (...args) => clearHighlights(...args),
  exportSnapshot: (...args) => exportSnapshot(...args),
  replaceLibrary: (...args) => replaceLibrary(...args),
  close,
  isOpen,
});

export async function getLibraryItem(id) {
  if (!validId(id)) {
    return null;
  }

  return withTransaction([LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE], 'readonly', async (transaction) => {
    const payloadRequest = transaction.objectStore(LIBRARY_CONTENT_STORE).get(id);
    const metadataRequest = transaction.objectStore(LIBRARY_METADATA_STORE).get(id);
    const [payload, metadata] = await Promise.all([
      requestResult(payloadRequest),
      requestResult(metadataRequest),
    ]);
    return mergeLibraryRecord(payload, metadata);
  });
}

export async function getLibraryItems() {
  return withTransaction([LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE], 'readonly', async (transaction) => (
    sortByRecency(await readAllMetadata(transaction))
  ));
}

export async function putLibraryItem(item) {
  const metadata = toLibraryMetadata(item);
  const payload = toLibraryPayload(item);
  if (!metadata || !payload) {
    throw new TypeError('A library item with a non-empty string id is required.');
  }

  return withTransaction([LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE], 'readwrite', async (transaction) => {
    transaction.objectStore(LIBRARY_METADATA_STORE).put(metadata);
    if (hasLibraryPayload(payload)) {
      transaction.objectStore(LIBRARY_CONTENT_STORE).put(payload);
    }
    return mergeLibraryRecord(payload, metadata);
  });
}

export async function deleteLibraryItem(id) {
  if (!validId(id)) {
    return false;
  }

  return withTransaction(
    [LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE, LIBRARY_HIGHLIGHTS_STORE],
    'readwrite',
    async (transaction) => {
      transaction.objectStore(LIBRARY_CONTENT_STORE).delete(id);
      transaction.objectStore(LIBRARY_METADATA_STORE).delete(id);
      const highlights = await readHighlightsForBook(transaction, id);
      const highlightStore = transaction.objectStore(LIBRARY_HIGHLIGHTS_STORE);
      highlights.forEach((record) => {
        if (record && record.id !== undefined) {
          highlightStore.delete(record.id);
        }
      });
      return true;
    },
  );
}

export async function clearLibraryItems() {
  return withTransaction(
    [LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE, LIBRARY_HIGHLIGHTS_STORE],
    'readwrite',
    async (transaction) => {
      transaction.objectStore(LIBRARY_CONTENT_STORE).clear();
      transaction.objectStore(LIBRARY_METADATA_STORE).clear();
      transaction.objectStore(LIBRARY_HIGHLIGHTS_STORE).clear();
    },
  );
}

export async function updateProgress(id, progress = {}) {
  if (!validId(id)) {
    return null;
  }

  const progressPatch = normalizeProgressPatch(progress);
  if (!Object.prototype.hasOwnProperty.call(progressPatch, 'lastReadAt')) {
    progressPatch.lastReadAt = Date.now();
  }

  return withTransaction([LIBRARY_METADATA_STORE], 'readwrite', async (transaction) => {
    const metadataStore = transaction.objectStore(LIBRARY_METADATA_STORE);
    const current = await requestResult(metadataStore.get(id));
    if (!current) {
      return null;
    }
    const updated = { ...current, ...progressPatch };
    metadataStore.put(updated);
    return updated;
  });
}

// ── Highlights CRUD ──────────────────────────────────────────────────────────

export async function getHighlights(bookId) {
  if (!validId(bookId)) {
    return [];
  }

  return withTransaction([LIBRARY_HIGHLIGHTS_STORE], 'readonly', async (transaction) => (
    (await readHighlightsForBook(transaction, bookId)).sort(
      (left, right) => (left.chapterIndex - right.chapterIndex)
        || (left.startOffset - right.startOffset)
        || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    )
  ));
}

export async function putHighlight(value) {
  const record = assertValidHighlight(value);

  return withTransaction(
    [LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE, LIBRARY_HIGHLIGHTS_STORE],
    'readwrite',
    async (transaction) => {
      // A highlight must anchor to a stored book in the same transaction.
      const book = await requestResult(transaction.objectStore(LIBRARY_METADATA_STORE).get(record.bookId));
      if (!book) {
        throw new TypeError('Highlights can only be saved for books in the library.');
      }
      transaction.objectStore(LIBRARY_HIGHLIGHTS_STORE).put(record);
      return record;
    },
  );
}

export async function deleteHighlight(id) {
  if (!validId(id)) {
    return false;
  }

  return withTransaction([LIBRARY_HIGHLIGHTS_STORE], 'readwrite', async (transaction) => {
    transaction.objectStore(LIBRARY_HIGHLIGHTS_STORE).delete(id);
    return true;
  });
}

export async function clearHighlights() {
  return withTransaction([LIBRARY_HIGHLIGHTS_STORE], 'readwrite', async (transaction) => {
    transaction.objectStore(LIBRARY_HIGHLIGHTS_STORE).clear();
  });
}

// ── Backup helpers ───────────────────────────────────────────────────────────

/**
 * Reads books, metadata, and highlights for backup export. Falls back to the
 * v1 payload-only layout when metadata was never backfilled.
 */
export async function exportSnapshot() {
  return withTransaction(
    [LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE, LIBRARY_HIGHLIGHTS_STORE],
    'readonly',
    async (transaction) => {
      const payloads = (await requestResult(transaction.objectStore(LIBRARY_CONTENT_STORE).getAll())) || [];
      const metadata = sortByRecency(await readAllMetadata(transaction));
      const highlights = await readAllHighlights(transaction);
      return { metadata, payloads, highlights };
    },
  );
}

/**
 * Replaces the library with validated `books` and `highlights` in one
 * readwrite transaction. `books` records use the full library record shape
 * (`blob` for files, `textContent` for pastes).
 */
export async function replaceLibrary({ books = [], highlights = [] }) {
  return withTransaction(
    [LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE, LIBRARY_HIGHLIGHTS_STORE],
    'readwrite',
    async (transaction) => {
      const contentStore = transaction.objectStore(LIBRARY_CONTENT_STORE);
      const metadataStore = transaction.objectStore(LIBRARY_METADATA_STORE);
      const highlightStore = transaction.objectStore(LIBRARY_HIGHLIGHTS_STORE);
      contentStore.clear();
      metadataStore.clear();
      highlightStore.clear();

      for (const book of books) {
        const metadata = toLibraryMetadata(book);
        if (!metadata) {
          throw new TypeError('A library item with a non-empty string id is required.');
        }
        metadataStore.put(metadata);
        const payload = toLibraryPayload(book);
        if (hasLibraryPayload(payload)) {
          contentStore.put(payload);
        }
      }

      for (const highlight of highlights) {
        highlightStore.put(assertValidHighlight(highlight));
      }
    },
  );
}

// ── Compatibility exports (main.js and older callers) ────────────────────────

export const get = getLibraryItem;
export const list = getLibraryItems;
export const put = putLibraryItem;
export const remove = deleteLibraryItem;
export const clear = clearLibraryItems;
export const updateLibraryProgress = updateProgress;
export { deleteLibraryItem as delete };

export const openLibraryDatabase = open;
