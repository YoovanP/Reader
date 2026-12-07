export const LIBRARY_DB_NAME = 'readrot-library';
export const LIBRARY_DB_VERSION = 2;
export const LIBRARY_CONTENT_STORE = 'items';
export const LIBRARY_METADATA_STORE = 'metadata';

const PAYLOAD_FIELDS = Object.freeze([
  'blob',
  'textContent',
]);

const HEAVY_FIELDS = new Set([
  ...PAYLOAD_FIELDS,
  'arrayBuffer',
  'chapters',
  'content',
  'originalContent',
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function finiteNumber(value, min, max) {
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

function nonNegativeInteger(value) {
  const parsed = finiteNumber(value, 0, Number.MAX_SAFE_INTEGER);
  return parsed !== null && Number.isInteger(parsed) ? parsed : null;
}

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

export function toLibraryMetadata(item) {
  if (!isRecord(item) || !validId(item.id)) {
    return null;
  }

  const metadata = { id: item.id };
  for (const [key, value] of Object.entries(item)) {
    if (
      key === 'id'
      || HEAVY_FIELDS.has(key)
      || ['__proto__', 'prototype', 'constructor'].includes(key)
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

export function mergeLibraryRecord(payload, metadata) {
  if (!payload && !metadata) {
    return null;
  }
  return {
    ...(isRecord(payload) ? payload : {}),
    ...(isRecord(metadata) ? metadata : {}),
  };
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

function getIndexedDB() {
  const databaseFactory = globalThis.indexedDB;
  if (!databaseFactory || typeof databaseFactory.open !== 'function') {
    throw new Error('IndexedDB is not available in this browser.');
  }
  return databaseFactory;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed.'));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('IndexedDB transaction failed.'));
    transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction was aborted.'));
  });
}

function migrateV1Items(transaction) {
  const contentStore = transaction.objectStore(LIBRARY_CONTENT_STORE);
  const metadataStore = transaction.objectStore(LIBRARY_METADATA_STORE);
  const cursorRequest = contentStore.openCursor();

  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (!cursor) {
      return;
    }

    const metadata = toLibraryMetadata(cursor.value);
    if (metadata) {
      metadataStore.put(metadata);
    }
    cursor.continue();
  };
}

export async function openLibraryDatabase() {
  const request = getIndexedDB().open(LIBRARY_DB_NAME, LIBRARY_DB_VERSION);

  request.onupgradeneeded = (event) => {
    const database = request.result;
    const transaction = request.transaction;

    if (!database.objectStoreNames.contains(LIBRARY_CONTENT_STORE)) {
      database.createObjectStore(LIBRARY_CONTENT_STORE, { keyPath: 'id' });
    }

    if (!database.objectStoreNames.contains(LIBRARY_METADATA_STORE)) {
      const metadataStore = database.createObjectStore(LIBRARY_METADATA_STORE, { keyPath: 'id' });
      metadataStore.createIndex('lastReadAt', 'lastReadAt', { unique: false });
    }

    if (event.oldVersion < LIBRARY_DB_VERSION && transaction) {
      migrateV1Items(transaction);
    }
  };

  const database = await requestResult(request);
  database.onversionchange = () => database.close();
  return database;
}

export async function getLibraryItem(id) {
  if (!validId(id)) {
    return null;
  }

  const database = await openLibraryDatabase();
  try {
    const transaction = database.transaction(
      [LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE],
      'readonly',
    );
    const done = transactionDone(transaction);
    const payloadRequest = transaction.objectStore(LIBRARY_CONTENT_STORE).get(id);
    const metadataRequest = transaction.objectStore(LIBRARY_METADATA_STORE).get(id);
    const [payload, metadata] = await Promise.all([
      requestResult(payloadRequest),
      requestResult(metadataRequest),
      done,
    ]);
    return mergeLibraryRecord(payload, metadata);
  } finally {
    database.close();
  }
}

export async function getLibraryItems() {
  const database = await openLibraryDatabase();
  try {
    const transaction = database.transaction(LIBRARY_METADATA_STORE, 'readonly');
    const done = transactionDone(transaction);
    const itemsRequest = transaction.objectStore(LIBRARY_METADATA_STORE).getAll();
    const [items] = await Promise.all([requestResult(itemsRequest), done]);
    return (items || []).sort((left, right) => (right.lastReadAt || 0) - (left.lastReadAt || 0));
  } finally {
    database.close();
  }
}

export async function putLibraryItem(item) {
  const metadata = toLibraryMetadata(item);
  const payload = toLibraryPayload(item);
  if (!metadata || !payload) {
    throw new TypeError('A library item with a non-empty string id is required.');
  }

  const database = await openLibraryDatabase();
  try {
    const transaction = database.transaction(
      [LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE],
      'readwrite',
    );
    const done = transactionDone(transaction);
    transaction.objectStore(LIBRARY_METADATA_STORE).put(metadata);

    const hasPayload = PAYLOAD_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(payload, field));
    if (hasPayload) {
      transaction.objectStore(LIBRARY_CONTENT_STORE).put(payload);
    }

    await done;
    return mergeLibraryRecord(payload, metadata);
  } finally {
    database.close();
  }
}

export async function deleteLibraryItem(id) {
  if (!validId(id)) {
    return false;
  }

  const database = await openLibraryDatabase();
  try {
    const transaction = database.transaction(
      [LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE],
      'readwrite',
    );
    const done = transactionDone(transaction);
    transaction.objectStore(LIBRARY_CONTENT_STORE).delete(id);
    transaction.objectStore(LIBRARY_METADATA_STORE).delete(id);
    await done;
    return true;
  } finally {
    database.close();
  }
}

export async function clearLibraryItems() {
  const database = await openLibraryDatabase();
  try {
    const transaction = database.transaction(
      [LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE],
      'readwrite',
    );
    const done = transactionDone(transaction);
    transaction.objectStore(LIBRARY_CONTENT_STORE).clear();
    transaction.objectStore(LIBRARY_METADATA_STORE).clear();
    await done;
  } finally {
    database.close();
  }
}

export async function updateProgress(id, progress = {}) {
  if (!validId(id)) {
    return null;
  }

  const progressPatch = normalizeProgressPatch(progress);
  if (!Object.prototype.hasOwnProperty.call(progressPatch, 'lastReadAt')) {
    progressPatch.lastReadAt = Date.now();
  }

  const database = await openLibraryDatabase();
  try {
    const transaction = database.transaction(LIBRARY_METADATA_STORE, 'readwrite');
    const done = transactionDone(transaction);
    const metadataStore = transaction.objectStore(LIBRARY_METADATA_STORE);
    const getRequest = metadataStore.get(id);
    let updated = null;

    getRequest.onsuccess = () => {
      if (!getRequest.result) {
        return;
      }
      updated = {
        ...getRequest.result,
        ...progressPatch,
      };
      metadataStore.put(updated);
    };

    await done;
    return updated;
  } finally {
    database.close();
  }
}

export const get = getLibraryItem;
export const list = getLibraryItems;
export const put = putLibraryItem;
export const remove = deleteLibraryItem;
export const clear = clearLibraryItems;
export const updateLibraryProgress = updateProgress;
export { deleteLibraryItem as delete };
