import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AppState,
  DEFAULT_SETTINGS,
  FH_DB_NAME,
  FH_STORE,
  FileHandleDB,
  LibraryDB,
  STORAGE_KEYS,
  initStorage,
} from '../../src/utils/storage.js';
import {
  LIBRARY_CONTENT_STORE,
  LIBRARY_DB_NAME,
  LIBRARY_DB_VERSION,
  LIBRARY_HIGHLIGHTS_STORE,
  LIBRARY_METADATA_STORE,
  clearLibraryItems,
  deleteLibraryItem,
  getHighlights,
  getLibraryItem,
  getLibraryItems,
  makeFileId,
  makeHighlightId,
  makePasteId,
  putHighlight,
  putLibraryItem,
} from '../../src/utils/library.js';
import {
  BACKUP_SCHEMA_VERSION,
  BackupError,
  exportBackup,
  importBackup,
  isCanonicalBase64,
  parseBackup,
} from '../../src/utils/backup.js';
/**
 * Minimal in-memory IndexedDB used by the storage/backup unit tests.
 *
 * Implements only the subset ReadRot uses, but keeps the semantics the
 * storage migration depends on:
 *
 * - records are cloned on write and read,
 * - key paths and out-of-line keys,
 * - index lookups,
 * - request callbacks run while their transaction is still active and new
 *   requests are accepted until the transaction completes,
 * - versionchange, blocked and VersionError sequences,
 * - rollback on abort.
 */

function domError(name, message) {
  return new globalThis.DOMException(message, name);
}

function clone(value) {
  return structuredClone(value);
}

function compareKeys(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function later(fn) {
  setTimeout(fn, 0);
}

/**
 * Stand-in for a `FileSystemFileHandle`. `File` itself cannot double as one:
 * `saveHandle` deliberately rejects non-handles.
 */
class FakeFileHandle {
  constructor(name, contents = 'handle') {
    this.kind = 'file';
    this.name = name;
    this._contents = contents;
  }

  async getFile() {
    return new File([this._contents], this.name);
  }
}

class Request {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
    this.transaction = null;
    // Set by close(): a blocked open stops waiting for older connections.
    this.abandoned = false;
  }

  /** Not part of the spec: lets a test abandon a still-blocked open. */
  close() {
    this.abandoned = true;
  }
}

class Cursor {
  constructor(store, request) {
    this.rows = [...store.data.entries()]
      .map(([primaryKey, value]) => ({
        primaryKey,
        key: store.keyPath === null ? primaryKey : value?.[store.keyPath],
        value,
      }))
      .filter((row) => row.key !== undefined)
      .sort((left, right) => compareKeys(left.key, right.key));
    this.position = -1;
    this.request = request;
  }

  move(count) {
    this.position += count;
    const row = this.rows[this.position];
    if (!row) {
      this.request.result = null;
      return null;
    }
    this.key = row.key;
    this.primaryKey = row.primaryKey;
    this.value = clone(row.value);
    this.request.result = this;
    return this;
  }

  continue() {
    this.request._cursor = this;
    this.request.transaction.enqueue(() => this.move(1));
  }
}

class ObjectStore {
  constructor(name, database, options = {}) {
    this.name = name;
    this.database = database;
    this.keyPath = options.keyPath ?? null;
    this.data = new Map();
    this.indexes = {};
  }

  createIndex(name, keyPath, options = {}) {
    this.indexes[name] = { keyPath, unique: !!options.unique };
    return null;
  }

  index(name) {
    const definition = this.indexes[name];
    if (!definition) domError('NotFoundError', `No index named ${name}.`);
    const store = this;
    return {
      name,
      keyPath: definition.keyPath,
      unique: definition.unique,
      getAll(query) {
        return store.request(() =>
          [...store.data.values()]
            .filter((value) => (query === undefined ? true : value?.[definition.keyPath] === query))
            .map(clone),
        );
      },
    };
  }

  request(operation) {
    const transaction = this.database.transactionLookup();
    if (!transaction || transaction.settled) {
      domError('TransactionInactiveError', 'The transaction is no longer active.');
    }
    return transaction.enqueue(operation);
  }

  assertWritable() {
    const transaction = this.database.transactionLookup();
    if (transaction?.mode === 'readonly')
      domError('ReadOnlyError', 'The transaction is read-only.');
  }

  put(value, key) {
    this.assertWritable();
    return this.request(() => {
      const primaryKey = this.keyPath === null ? key : value?.[this.keyPath];
      if (primaryKey === undefined || primaryKey === null)
        domError('DataError', 'The key could not be derived.');
      this.data.set(primaryKey, clone(value));
      return primaryKey;
    });
  }

  get(key) {
    return this.request(() => (this.data.has(key) ? clone(this.data.get(key)) : undefined));
  }

  delete(key) {
    this.assertWritable();
    return this.request(() => {
      this.data.delete(key);
      return undefined;
    });
  }

  clear() {
    this.assertWritable();
    return this.request(() => {
      this.data.clear();
      return undefined;
    });
  }

  getAll() {
    return this.request(() => [...this.data.values()].map(clone));
  }

  openCursor() {
    const store = this;
    const request = this.request(function open() {
      const cursor = new Cursor(store, request);
      return cursor.move(1);
    });
    return request;
  }
}

class Transaction {
  constructor(database, storeNames, mode, rollback = () => undefined) {
    this.database = database;
    this.storeNames = storeNames;
    this.mode = mode;
    this.error = null;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this.settled = false;
    this.failure = null;
    this.rollingBack = rollback;
    this.requests = [];
    this.draining = false;
  }

  get objectStoreNames() {
    const names = this.storeNames;
    return { contains: (name) => names.includes(name) };
  }

  objectStore(name) {
    if (!this.storeNames.includes(name))
      domError('NotFoundError', `${name} is not part of this transaction.`);
    return this.database.stores[name];
  }

  enqueue(operation) {
    const request = new Request();
    request.transaction = this;
    this.requests.push({ request, operation });
    if (!this.draining) {
      this.draining = true;
      later(() => this.drain());
    }
    return request;
  }

  drain() {
    if (this.settled) return;
    let progressed = false;
    while (this.requests.length && !this.settled) {
      const { request, operation } = this.requests.shift();
      progressed = true;
      try {
        request.result = operation();
      } catch (error) {
        request.error = error;
        this.failure = error;
      }
      if (request.error) {
        // A failed request aborts its transaction; onerror then onabort, and
        // nothing queued afterwards runs.
        this.requests.length = 0;
        try {
          request.onerror?.();
        } catch {
          // The caller's rejection reports the failure.
        }
        break;
      }
      try {
        request.onsuccess?.();
      } catch (error) {
        this.failure = error;
        this.requests.length = 0;
        break;
      }
    }
    if (this.failure) {
      // A request error (or an exception thrown by a success listener) aborts
      // the transaction at once; nothing queued afterwards runs.
      this.abort(this.failure);
      return;
    }
    // Requests can enqueue follow-ups (e.g. cursor.continue); give them a turn
    // before deciding whether the transaction is done.
    if (this.requests.length || progressed) {
      later(() => this.drain());
      return;
    }
    this.complete();
  }

  complete() {
    if (this.settled) return;
    this.settled = true;
    this.database.release(this);
    this.oncomplete?.();
  }

  abort(reason = domError('AbortError', 'aborted')) {
    if (this.settled) return;
    this.settled = true;
    this.rollingBack();
    this.error = reason;
    this.database.release(this);
    later(() => this.onabort?.());
  }
}

class Database {
  constructor(name, version, stores) {
    this.name = name;
    this.version = version;
    this.stores = stores;
    this.closed = false;
    this.openTransaction = null;
    this.onversionchange = null;
    this.onclose = null;
  }

  get objectStoreNames() {
    const names = Object.keys(this.stores);
    return {
      contains: (name) => names.includes(name),
      length: names.length,
      [Symbol.iterator]: () => names[Symbol.iterator](),
    };
  }

  transactionLookup() {
    return this.openTransaction;
  }

  createObjectStore(name, options = {}) {
    const store = new ObjectStore(name, this, options);
    this.stores[name] = store;
    return store;
  }

  transaction(storeNames, mode = 'readonly') {
    if (this.closed) domError('InvalidStateError', 'The database is closed.');
    if (this.openTransaction) throw new Error('ReadRot opened a nested transaction.');
    // Like the spec, duplicate store names collapse to one store.
    const names = typeof storeNames === 'string' ? [storeNames] : [...new Set(storeNames)];
    for (const name of names) {
      if (!this.stores[name]) domError('NotFoundError', `No object store named ${name}.`);
    }
    const snapshot = new Map(names.map((name) => [name, new Map(this.stores[name].data)]));
    const transaction = new Transaction(this, names, mode, () => {
      for (const [name, data] of snapshot) this.stores[name].data = new Map(data);
    });
    this.openTransaction = transaction;
    return transaction;
  }

  release(transaction) {
    if (this.openTransaction === transaction) this.openTransaction = null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}

class FakeIndexedDB {
  constructor() {
    this.databases = new Map();
    this.connections = new Set();
    this.deleted = [];
    this.releaseOnVersionChange = true;
  }

  state(name) {
    if (!this.databases.has(name)) this.databases.set(name, { version: 0, stores: new Map() });
    return this.databases.get(name);
  }

  open(name, version) {
    const request = new Request();
    later(() => this.performOpen(name, version, request));
    return request;
  }

  performOpen(name, version, request) {
    const state = this.state(name);
    const target = version ?? state.version;
    if (target < state.version) {
      request.error = domError(
        'VersionError',
        'The requested version is lower than the existing version.',
      );
      later(() => request.onerror?.());
      return;
    }
    if (target === state.version) {
      const database = new Database(name, target, {});
      for (const [storeName, store] of state.stores) database.stores[storeName] = store;
      for (const store of Object.values(database.stores)) store.database = database;
      database.onclose = () => this.connections.delete(database);
      this.connections.add(database);
      request.result = database;
      later(() => request.onsuccess?.());
      return;
    }

    const holders = [...this.connections].filter((connection) => connection.name === name);
    const upgrade = () => this.runUpgrade(name, state, target, request);
    if (!holders.length) {
      upgrade();
      return;
    }
    request.onblocked?.({ oldVersion: state.version, newVersion: target });
    // Real browsers wait for every older connection to close. With
    // `releaseOnVersionChange` the fake closes them for us (the default, like a
    // page that handles versionchange); otherwise the upgrade stays blocked
    // until the test closes them itself.
    const retry = () => {
      if (request.abandoned) return;
      const remaining = [...this.connections].filter((connection) => connection.name === name);
      if (!remaining.length) {
        upgrade();
        return;
      }
      setTimeout(() => {
        for (const holder of remaining) {
          holder.onversionchange?.({ oldVersion: state.version, newVersion: target });
          if (this.releaseOnVersionChange) holder.close();
        }
        if (this.releaseOnVersionChange) upgrade();
        else retry();
      }, 5);
    };
    retry();
  }

  runUpgrade(name, state, target, request) {
    const oldVersion = state.version;
    // Work on copies so a failed upgrade leaves the stored data untouched.
    const draft = new Map(
      [...state.stores.entries()].map(([key, store]) => {
        const copy = new ObjectStore(store.name, null, { keyPath: store.keyPath });
        copy.data = new Map(store.data);
        copy.indexes = { ...store.indexes };
        return [key, copy];
      }),
    );

    const database = new Database(name, target, {});
    for (const [key, store] of draft) {
      store.database = database;
      database.stores[key] = store;
    }

    const snapshot = new Map([...draft.keys()].map((key) => [key, new Map(draft.get(key).data)]));
    const transaction = new Transaction(database, [], 'versionchange', () => {
      for (const [key, data] of snapshot) draft.get(key).data = new Map(data);
    });
    transaction.objectStore = (storeName) => {
      if (!database.stores[storeName])
        domError('NotFoundError', `No object store named ${storeName}.`);
      return database.stores[storeName];
    };
    database.openTransaction = transaction;

    const succeed = () => {
      state.version = target;
      state.stores = new Map(Object.entries(database.stores));
      database.onclose = () => this.connections.delete(database);
      this.connections.add(database);
      request.result = database;
      request.onsuccess?.();
    };
    const fail = (error) => {
      request.error = error;
      request.onerror?.();
    };

    transaction.complete = () => {
      if (transaction.settled) return;
      transaction.settled = true;
      database.release(transaction);
      succeed();
    };
    transaction.abort = (reason = domError('AbortError', 'upgrade aborted')) => {
      if (transaction.settled) domError('InvalidStateError', 'The transaction has finished.');
      transaction.rollingBack();
      transaction.settled = true;
      transaction.error = reason;
      database.release(transaction);
      // Abort event first, then the open request fails with an AbortError.
      transaction.onabort?.();
      fail(domError('AbortError', reason?.message || 'The upgrade was aborted.'));
    };

    request.transaction = transaction;
    request.result = database;
    try {
      request.onupgradeneeded?.({ oldVersion, newVersion: target });
    } catch (error) {
      if (!transaction.settled) transaction.abort(error);
    }
    if (!transaction.draining) {
      transaction.draining = true;
      later(() => transaction.drain());
    }
  }

  deleteDatabase(name) {
    this.deleted.push(name);
    for (const connection of [...this.connections]) {
      if (connection.name === name) connection.close();
    }
    this.databases.delete(name);
    return new Request();
  }
}

/**
 * Installs the fake (and `IDBKeyRange`) as the global IndexedDB.
 *
 * Pass `fresh` to discard any previous state, as each test needs an empty
 * browser profile.
 */
function installFake({ fresh = false } = {}) {
  if (fresh || !(globalThis.indexedDB instanceof FakeIndexedDB)) {
    globalThis.indexedDB = new FakeIndexedDB();
  }
  if (!globalThis.IDBKeyRange) {
    globalThis.IDBKeyRange = {
      only: (value) => ({ only: value }),
    };
  }
  return globalThis.indexedDB;
}

function openRaw(name, version, upgrade) {
  return new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.open(name, version);
    request.onupgradeneeded = () => upgrade(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Runs a write in a real transaction and resolves once it commits. */
function writeStores(database, storeNames, work) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeNames, 'readwrite');
    const requests = work(transaction);
    transaction.oncomplete = () => resolve(requests);
    transaction.onabort = () => reject(transaction.error);
  });
}

// â”€â”€ Harness â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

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

let fake;

beforeEach(() => {
  globalThis.localStorage = new MemoryStorage();
  LibraryDB.close();
  FileHandleDB.close();
  fake = installFake({ fresh: true });
  AppState.book = null;
  // Restore the app defaults from the (empty) memory storage.
  initStorage();
});

afterEach(() => {
  LibraryDB.close();
  FileHandleDB.close();
  vi.restoreAllMocks();
});

const SHIPPED_FILE = {
  id: 'file::Shipped.epub::2048::1234',
  kind: 'file',
  title: 'Shipped Book',
  fileName: 'Shipped.epub',
  fileId: 'file::Shipped.epub::2048::1234',
  mimeType: 'application/epub+zip',
  format: 'epub',
  size: 2048,
  lastModified: 1234,
  blob: new Blob(['shipped bytes'], { type: 'application/epub+zip' }),
  chapter: 4,
  scrollTop: 320,
  rsvpIndex: 90,
  lastReadAt: 500,
  chapters: ['heavy cached chapters'],
};

const V2_METADATA = {
  id: 'paste::1000::abc',
  kind: 'paste',
  title: 'Kept paste',
  textLength: 5,
  chapter: 1,
  scrollTop: 10,
  rsvpIndex: 2,
  lastReadAt: 900,
};

const V2_PAYLOAD = { id: 'paste::1000::abc', textContent: 'hello' };

async function createV1Database() {
  const v1 = await openRaw(LIBRARY_DB_NAME, 1, (db) =>
    db.createObjectStore('items', { keyPath: 'id' }),
  );
  await writeStores(v1, ['items'], (tx) => tx.objectStore('items').put(SHIPPED_FILE));
  v1.close();
}

async function createV2Database() {
  const v2 = await openRaw(LIBRARY_DB_NAME, 2, (db) => {
    db.createObjectStore('items', { keyPath: 'id' });
    db.createObjectStore('metadata', { keyPath: 'id' }).createIndex('lastReadAt', 'lastReadAt', {
      unique: false,
    });
  });
  await writeStores(v2, ['items', 'metadata'], (tx) => {
    tx.objectStore('items').put(V2_PAYLOAD);
    return tx.objectStore('metadata').put(V2_METADATA);
  });
  v2.close();
}

function expectRejected(input) {
  return expect(importBackup(input)).rejects.toBeInstanceOf(BackupError);
}

// â”€â”€ Schema and migrations â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('readrot-library v3 schema', () => {
  it.each([LibraryDB, FileHandleDB])(
    'can retry after a synchronous IndexedDB open failure',
    async (store) => {
      vi.spyOn(globalThis.indexedDB, 'open').mockImplementationOnce(() => {
        throw new DOMException('Storage temporarily unavailable', 'SecurityError');
      });
      await expect(store.open()).rejects.toMatchObject({ code: 'open-failed' });
      const db = await store.open();
      expect(db.name).toBe(store === LibraryDB ? LIBRARY_DB_NAME : FH_DB_NAME);
    },
  );

  it('creates items, metadata and highlights stores with their indexes on a fresh install', async () => {
    const database = await LibraryDB.open();
    expect(LIBRARY_DB_VERSION).toBe(3);
    expect(database.version).toBe(3);
    expect([...database.objectStoreNames].sort()).toEqual(
      [LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE, LIBRARY_HIGHLIGHTS_STORE].sort(),
    );
    expect(database.stores[LIBRARY_CONTENT_STORE].keyPath).toBe('id');
    expect(database.stores[LIBRARY_METADATA_STORE].keyPath).toBe('id');
    expect(database.stores[LIBRARY_METADATA_STORE].indexes.lastReadAt).toEqual({
      keyPath: 'lastReadAt',
      unique: false,
    });
    expect(database.stores[LIBRARY_HIGHLIGHTS_STORE].keyPath).toBe('id');
    expect(database.stores[LIBRARY_HIGHLIGHTS_STORE].indexes.bookId).toEqual({
      keyPath: 'bookId',
      unique: false,
    });
    expect(fake.deleted).toEqual([]);
  });

  it('backfills metadata from a shipped v1 database and keeps its records', async () => {
    await createV1Database();

    const database = await LibraryDB.open();
    expect(database.version).toBe(3);
    expect(database.stores.metadata.data.get(SHIPPED_FILE.id)).toEqual({
      id: SHIPPED_FILE.id,
      kind: 'file',
      title: 'Shipped Book',
      fileName: 'Shipped.epub',
      fileId: SHIPPED_FILE.id,
      mimeType: 'application/epub+zip',
      format: 'epub',
      size: 2048,
      lastModified: 1234,
      chapter: 4,
      scrollTop: 320,
      rsvpIndex: 90,
      lastReadAt: 500,
    });
    expect(database.stores.items.data.get(SHIPPED_FILE.id).chapters).toEqual([
      'heavy cached chapters',
    ]);

    const book = await getLibraryItem(SHIPPED_FILE.id);
    expect(book).toMatchObject({
      title: 'Shipped Book',
      chapter: 4,
      scrollTop: 320,
      rsvpIndex: 90,
    });
    expect(await book.blob.text()).toBe('shipped bytes');
  });

  it('upgrades v2 without changing stored metadata or payloads', async () => {
    await createV2Database();

    const database = await LibraryDB.open();
    expect(database.version).toBe(3);
    expect(database.stores.metadata.data.get(V2_METADATA.id)).toEqual(V2_METADATA);
    expect(database.stores.items.data.get(V2_PAYLOAD.id)).toEqual(V2_PAYLOAD);
    expect(database.stores.highlights.data.size).toBe(0);
    expect((await getLibraryItem(V2_METADATA.id)).textContent).toBe('hello');
  });

  it('rolls a failed upgrade back and keeps the v1 data', async () => {
    await createV1Database();

    const original = ObjectStore.prototype.put;
    const spy = vi
      .spyOn(ObjectStore.prototype, 'put')
      .mockImplementation(function patched(value, key) {
        if (this.name === LIBRARY_METADATA_STORE)
          throw domError('UnknownError', 'simulated backfill failure');
        return original.call(this, value, key);
      });
    await expect(LibraryDB.open()).rejects.toMatchObject({ code: 'upgrade-failed' });
    spy.mockRestore();
    expect(fake.deleted).toEqual([]);
    expect(fake.databases.get(LIBRARY_DB_NAME).version).toBe(1);

    const raw = await openRaw(LIBRARY_DB_NAME, 1, () => {});
    expect([...raw.objectStoreNames]).toEqual(['items']);
    expect(raw.stores.items.data.get(SHIPPED_FILE.id).title).toBe('Shipped Book');
    raw.close();
  });

  it('rejects a newer incompatible version without deleting the database', async () => {
    const newer = await openRaw(LIBRARY_DB_NAME, 4, (db) =>
      db.createObjectStore('items', { keyPath: 'id' }),
    );
    newer.close();

    await expect(LibraryDB.open()).rejects.toMatchObject({ code: 'incompatible-version' });
    expect(fake.deleted).toEqual([]);
    expect(fake.databases.get(LIBRARY_DB_NAME).version).toBe(4);
  });

  it('surfaces a blocked upgrade without deleting data, then recovers', async () => {
    const older = await openRaw(LIBRARY_DB_NAME, 1, (db) =>
      db.createObjectStore('items', { keyPath: 'id' }),
    );
    await writeStores(older, ['items'], (tx) => tx.objectStore('items').put(SHIPPED_FILE));
    fake.releaseOnVersionChange = false;

    await expect(LibraryDB.open()).rejects.toMatchObject({ code: 'blocked' });
    expect(fake.deleted).toEqual([]);
    expect(fake.databases.get(LIBRARY_DB_NAME).version).toBe(1);
    // The blocked request must not leak a connection later.
    expect(LibraryDB.isOpen()).toBe(false);

    // Once the blocking tab goes away the next open upgrades normally.
    older.close();
    fake.releaseOnVersionChange = true;
    const database = await LibraryDB.open();
    expect(database.version).toBe(3);
    expect(database.stores.metadata.data.get(SHIPPED_FILE.id).title).toBe('Shipped Book');
  }, 15_000);

  it('closes its connection when another tab requests a version change', async () => {
    await LibraryDB.open();
    expect(LibraryDB.isOpen()).toBe(true);

    const [connection] = [...fake.connections].filter(
      (database) => database.name === LIBRARY_DB_NAME,
    );
    connection.onversionchange?.({ oldVersion: 3, newVersion: 4 });

    expect(connection.closed).toBe(true);
    expect(LibraryDB.isOpen()).toBe(false);
  });
});

// â”€â”€ Highlights and deletes â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('highlights', () => {
  it('stores highlights per book and deletes them with the book', async () => {
    const bookId = makeFileId({ name: 'Novel.epub', size: 10, lastModified: 20 });
    await putLibraryItem({
      id: bookId,
      kind: 'file',
      title: 'Novel',
      blob: new File(['x'], 'Novel.epub'),
    });

    const first = await putHighlight({
      id: makeHighlightId(1000, 0.5),
      bookId,
      chapterIndex: 1,
      startOffset: 4,
      endOffset: 9,
      quote: 'hello',
      prefix: 'say ',
      createdAt: 1000,
    });
    await putHighlight({
      bookId,
      chapterIndex: 0,
      startOffset: 0,
      endOffset: 2,
      quote: 'Hi',
      createdAt: 900,
    });

    const highlights = await getHighlights(bookId);
    expect(highlights.map((record) => record.chapterIndex)).toEqual([0, 1]);
    expect(highlights[1]).toEqual(first);

    await deleteLibraryItem(bookId);
    expect(await getHighlights(bookId)).toEqual([]);
    expect(await getLibraryItem(bookId)).toBe(null);
  });

  it('rejects highlights for unknown books and clears highlights with the library', async () => {
    await expect(
      putHighlight({
        bookId: 'paste::1::a',
        chapterIndex: 0,
        startOffset: 0,
        endOffset: 1,
        quote: 'x',
      }),
    ).rejects.toThrow(TypeError);

    const bookId = makePasteId(5, 0.25);
    await putLibraryItem({ id: bookId, kind: 'paste', title: 'Note', textContent: 'text' });
    await putHighlight({ bookId, chapterIndex: 0, startOffset: 0, endOffset: 4, quote: 'text' });
    await clearLibraryItems();
    expect(await getLibraryItems()).toEqual([]);
    expect(await getHighlights(bookId)).toEqual([]);
  });
});

// â”€â”€ File handles â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('readrot-fh', () => {
  it('matches the shipped v1 layout: handles store with out-of-line keys', async () => {
    const database = await FileHandleDB.open();
    expect(database.name).toBe(FH_DB_NAME);
    expect(database.version).toBe(1);
    expect([...database.objectStoreNames]).toEqual([FH_STORE]);
    expect(database.stores[FH_STORE].keyPath).toBe(null);
  });

  it('stores raw handles by file id and resolves missing handles to null', async () => {
    const file = new FakeFileHandle('a.epub');
    const fileId = makeFileId({ name: 'a.epub', size: 3, lastModified: 7 });
    await expect(FileHandleDB.saveHandle(fileId, file)).resolves.toBe(true);
    const handle = await FileHandleDB.getHandle(fileId);
    expect(handle.name).toBe('a.epub');
    expect(handle.kind).toBe('file');
    expect(await FileHandleDB.getHandle('file::missing::0::0')).toBe(null);
    await FileHandleDB.deleteHandle(fileId);
    expect(await FileHandleDB.getHandle(fileId)).toBe(null);
    await expect(FileHandleDB.saveHandle(fileId, { not: 'a handle' })).rejects.toThrow(TypeError);
  });
});

// â”€â”€ Backup roundtrip â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const PASTE_TEXT = 'Unicode \u2713 paste with "quotes" and \n newlines \u2014 <b>not html</b>';
const FILE_BYTES = new Uint8Array([0, 1, 2, 250, 255, 10, 13, 65, 66, 67, 68, 69]);

async function seedFullState() {
  const fileId = makeFileId({
    name: 'Book One.epub',
    size: FILE_BYTES.length,
    lastModified: 1_700_000,
  });
  const pasteId = makePasteId(1_700_001_000, 0.125);
  globalThis.localStorage.setItem('readrot-key-openai', 'sk-device-secret');
  globalThis.localStorage.setItem(
    STORAGE_KEYS.settings,
    JSON.stringify({ fontSize: 22, theme: 'light' }),
  );
  globalThis.localStorage.setItem(STORAGE_KEYS.rsvp, JSON.stringify({ wpm: 420, index: 7 }));
  globalThis.localStorage.setItem(
    STORAGE_KEYS.reader,
    JSON.stringify({
      version: 2,
      currentChapter: 3,
      currentBookId: fileId,
      scrollTopByBook: { [fileId]: { 3: 88 } },
    }),
  );
  // Load the seeded values into the in-memory state the export reads.
  initStorage();

  await putLibraryItem({
    id: fileId,
    kind: 'file',
    title: 'Book One',
    fileName: 'Book One.epub',
    fileId,
    mimeType: 'application/epub+zip',
    format: 'epub',
    size: FILE_BYTES.length,
    lastModified: 1_700_000,
    blob: new File([FILE_BYTES], 'Book One.epub', { type: 'application/epub+zip' }),
    chapter: 3,
    scrollTop: 88,
    rsvpIndex: 21,
    lastReadAt: 1_700_002_000,
  });
  await putLibraryItem({
    id: pasteId,
    kind: 'paste',
    title: 'Pasted notes',
    textContent: PASTE_TEXT,
    chapter: 2,
    scrollTop: 0,
    rsvpIndex: 4,
    lastReadAt: 1_700_003_000,
  });
  const fileHighlight = await putHighlight({
    id: makeHighlightId(1_700_004_000, 0.5),
    bookId: fileId,
    chapterIndex: 3,
    chapterHref: 'chapter3.xhtml',
    startOffset: 10,
    endOffset: 25,
    quote: 'a highlighted phrase',
    prefix: 'before ',
    suffix: ' after',
    note: 'Keep for later',
    color: 'green',
    createdAt: 1_700_004_000.5,
  });
  await putHighlight({
    id: makeHighlightId(1_700_005_000, 0.5),
    bookId: pasteId,
    chapterIndex: 2,
    startOffset: 0,
    endOffset: 7,
    quote: 'Unicode',
    createdAt: 1_700_005_000,
  });
  await FileHandleDB.saveHandle(fileId, new FakeFileHandle('Book One.epub'));
  return { fileId, pasteId, fileHighlight };
}

describe('backup export/import', () => {
  it('exports versioned JSON without handles or API keys and round-trips the library', async () => {
    const ids = await seedFullState();
    const before = await getLibraryItems();

    const json = await exportBackup();
    expect(typeof json).toBe('string');
    const backup = JSON.parse(json);
    expect(backup.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(backup.schemaVersion).toBe(1);
    expect(backup.format).toBe('readrot-backup');
    expect(backup.books).toHaveLength(2);
    expect(backup.highlights).toHaveLength(2);
    expect(backup.highlights).toContainEqual(ids.fileHighlight);
    expect(backup.highlights).toContainEqual(expect.objectContaining({ bookId: ids.pasteId }));
    expect(backup.highlights).toContainEqual(
      expect.objectContaining({
        id: ids.fileHighlight.id,
        createdAt: 1_700_004_000.5,
        note: 'Keep for later',
        color: 'green',
      }),
    );
    expect(json).not.toContain('sk-device-secret');
    expect(json).not.toContain('handle');

    const fileBook = backup.books.find((book) => book.id === ids.fileId);
    expect(fileBook.blob).toMatchObject({
      mimeType: 'application/epub+zip',
      size: FILE_BYTES.length,
    });
    expect(isCanonicalBase64(fileBook.blob.data)).toBe(true);
    expect(fileBook).toMatchObject({
      kind: 'file',
      fileName: 'Book One.epub',
      title: 'Book One',
      chapter: 3,
    });
    expect(backup.books.find((book) => book.id === ids.pasteId).payload).toBe(PASTE_TEXT);

    await clearLibraryItems();
    AppState.settings.fontSize = 12;
    AppState.rsvp.wpm = 100;
    AppState.currentChapter = 0;

    await expect(importBackup(json)).resolves.toBeUndefined();

    expect((await getLibraryItems()).map((item) => item.id).sort()).toEqual(
      before.map((item) => item.id).sort(),
    );

    const restoredFile = await getLibraryItem(ids.fileId);
    expect(restoredFile).toMatchObject({
      kind: 'file',
      title: 'Book One',
      fileName: 'Book One.epub',
      mimeType: 'application/epub+zip',
      format: 'epub',
      chapter: 3,
      scrollTop: 88,
      rsvpIndex: 21,
      lastReadAt: 1_700_002_000,
    });
    expect(new Uint8Array(await restoredFile.blob.arrayBuffer())).toEqual(FILE_BYTES);

    const restoredPaste = await getLibraryItem(ids.pasteId);
    expect(restoredPaste.textContent).toBe(PASTE_TEXT);
    expect(restoredPaste.textLength).toBe(PASTE_TEXT.length);
    expect(restoredPaste.chapter).toBe(2);

    expect(await getHighlights(ids.fileId)).toEqual([ids.fileHighlight]);
    expect(await getHighlights(ids.pasteId)).toHaveLength(1);

    expect(AppState.settings.fontSize).toBe(22);
    expect(AppState.settings.theme).toBe('light');
    expect(AppState.rsvp.wpm).toBe(420);
    expect(AppState.currentChapter).toBe(3);
    expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.settings)).fontSize).toBe(22);
    expect(
      JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.reader)).scrollTopByBook,
    ).toEqual({ [ids.fileId]: { 3: 88 } });

    // Device-local secrets and handles are neither exported nor touched.
    expect(globalThis.localStorage.getItem('readrot-key-openai')).toBe('sk-device-secret');
    expect((await FileHandleDB.getHandle(ids.fileId)).name).toBe('Book One.epub');
  });

  it('round-trips an 8 MiB book with its original bytes', async () => {
    const bytes = new Uint8Array(8 * 1024 * 1024).fill(173);
    bytes[0] = 7;
    bytes[bytes.length - 1] = 41;
    const file = new File([bytes], 'Large book.txt', { type: 'text/plain', lastModified: 1 });
    const id = makeFileId(file);
    await putLibraryItem({ id, kind: 'file', title: file.name, fileName: file.name, blob: file });
    const backup = await exportBackup();
    await importBackup(backup);
    const restored = new Uint8Array(await (await getLibraryItem(id)).blob.arrayBuffer());
    expect(restored.every((byte, index) => byte === bytes[index])).toBe(true);
    expect(restored.length).toBe(bytes.length);
  }, 15000);

  it('preserves zero-byte files and metadata-only records with their original ids', async () => {
    const emptyId = makeFileId({ name: 'Empty.txt', size: 0, lastModified: 123 });
    const metadataId = makeFileId({ name: 'Saved.txt', size: 8, lastModified: 124 });
    await putLibraryItem({
      id: emptyId,
      kind: 'file',
      title: 'Empty',
      fileName: 'Empty.txt',
      mimeType: 'text/plain',
      blob: new Blob([], { type: 'text/plain' }),
    });
    await putLibraryItem({
      id: metadataId,
      kind: 'file',
      title: 'Saved',
      fileName: 'Different.txt',
      mimeType: 'text/plain',
    });
    await putHighlight({
      id: makeHighlightId(1_700_004_000, 0.5),
      bookId: metadataId,
      chapterIndex: 0,
      startOffset: 0,
      endOffset: 4,
      quote: 'Note',
      createdAt: 1_700_004_000,
    });

    const json = await exportBackup();
    await importBackup(json);
    expect((await getLibraryItem(emptyId)).blob.size).toBe(0);
    const saved = await getLibraryItem(metadataId);
    expect(saved).toMatchObject({ id: metadataId, fileName: 'Saved.txt', size: 8 });
    expect(saved.blob).toBeUndefined();
    expect(await getHighlights(metadataId)).toHaveLength(1);
  });

  it('exports a valid empty library', async () => {
    const backup = JSON.parse(await exportBackup());
    expect(backup.books).toEqual([]);
    expect(backup.highlights).toEqual([]);
    expect(backup.settings).toEqual({ ...DEFAULT_SETTINGS });
    expect(backup.readerState).toMatchObject({ version: 2, currentChapter: 0 });
    await expect(importBackup(JSON.stringify(backup))).resolves.toBeUndefined();
  });

  it('never introduces prototype pollution through a round trip', async () => {
    const ids = await seedFullState();
    await putLibraryItem({
      id: ids.pasteId,
      kind: 'paste',
      title: 'Notes',
      textContent: '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}',
    });
    const json = await exportBackup();
    // The dangerous text survives as data, not as structure.
    expect(json).toContain('__proto__');
    await clearLibraryItems();
    await importBackup(json);
    expect({}.polluted).toBeUndefined();
    expect(Object.prototype.polluted).toBeUndefined();
    const restored = await getLibraryItem(ids.pasteId);
    expect(Object.getPrototypeOf(restored)).toBe(Object.prototype);
    expect(restored.title).toBe('Notes');
    expect(restored.textContent).toContain('__proto__');
  });
});

// â”€â”€ Invalid input â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('backup import validation', () => {
  it('rejects malformed JSON, wrong formats, and unsupported versions', async () => {
    const valid = JSON.parse(await exportBackup());
    await expectRejected('not json {');
    await expectRejected('');
    await expectRejected(JSON.stringify({ ...valid, format: 'something-else' }));
    await expectRejected(JSON.stringify({ ...valid, schemaVersion: 2 }));
    await expectRejected(JSON.stringify({ ...valid, exportedAt: 'yesterday' }));
    await expectRejected(JSON.stringify([]));
  });

  it('rejects unknown fields such as handles, API keys, and unsafe keys', async () => {
    await seedFullState();
    const valid = JSON.parse(await exportBackup());
    await expectRejected(JSON.stringify({ ...valid, handles: { a: 1 } }));
    await expectRejected(JSON.stringify({ ...valid, apiKeys: { openai: 'sk-x' } }));
    await expectRejected(JSON.stringify({ ...valid, books: [{ ...valid.books[0], handle: 'x' }] }));
    await expectRejected(
      JSON.stringify({ ...valid, highlights: [{ ...valid.highlights[0], handle: 'x' }] }),
    );
    // A JSON document-level `__proto__` key must be refused, not merged.
    await expectRejected(`{"__proto__":{"polluted":true},${JSON.stringify(valid).slice(1)}`);
    expect({}.polluted).toBeUndefined();
  });

  it('rejects unsafe identifiers, file names, and payload sizes', async () => {
    const { fileId } = await seedFullState();
    const valid = JSON.parse(await exportBackup());
    const fileIndex = valid.books.findIndex((book) => book.kind === 'file');
    expect(valid.books[fileIndex].id).toBe(fileId);
    const pasteIndex = valid.books.findIndex((book) => book.kind === 'paste');

    const cases = [
      (copy) => {
        copy.books[fileIndex].id = 'file::../../etc/passwd::1::0';
      },
      (copy) => {
        copy.books[fileIndex].fileName = '..\\..\\evil.epub';
      },
      (copy) => {
        copy.books[fileIndex].fileName = `bad${String.fromCharCode(7)}.epub`;
      },
      (copy) => {
        copy.books[fileIndex].fileId = 'file::other::1::2';
      },
      (copy) => {
        copy.books[fileIndex].blob.size = 1;
      },
      (copy) => {
        copy.books[fileIndex].blob.data = 'not base64!';
      },
      (copy) => {
        copy.books[fileIndex].blob.data = copy.books[fileIndex].blob.data.slice(0, 4);
      },
      (copy) => {
        copy.books[fileIndex].blob.mimeType = 'text/plain<script>';
      },
      (copy) => {
        copy.books[fileIndex].blob = null;
      },
      (copy) => {
        copy.books[pasteIndex].textLength = 3;
      },
      (copy) => {
        delete copy.books[pasteIndex].payload;
      },
      (copy) => {
        copy.books[pasteIndex].id = 'constructor';
      },
    ];
    for (const mutate of cases) {
      const copy = structuredClone(valid);
      mutate(copy);
      await expectRejected(JSON.stringify(copy));
    }

    const duplicate = structuredClone(valid);
    duplicate.books.push(structuredClone(duplicate.books[fileIndex]));
    await expectRejected(JSON.stringify(duplicate));
  });

  it('rejects malformed or cross-kind ids and file records with paste payloads', async () => {
    await seedFullState();
    const json = await exportBackup();
    for (const change of [
      (paste) => {
        paste.id = 'paste::invalid';
      },
      (paste) => {
        paste.id = 'file::Test.txt::10::1';
      },
      (_paste, file) => {
        file.payload = 'unexpected text';
      },
      (_paste, file) => {
        file.textLength = 1;
      },
    ]) {
      const backup = JSON.parse(json);
      change(
        backup.books.find((book) => book.kind === 'paste'),
        backup.books.find((book) => book.kind === 'file'),
      );
      await expectRejected(JSON.stringify(backup));
    }
  });

  it('rejects broken highlight anchors and dangling book references', async () => {
    // Highlight ids come from a fresh seed; build them here so the test does
    // not depend on the seed's id generator.
    await putLibraryItem({
      id: 'paste::77::a',
      kind: 'paste',
      title: 'Notes',
      textContent: 'anchor text here',
    });
    await putHighlight({
      id: 'hl-1-a',
      bookId: 'paste::77::a',
      chapterIndex: 0,
      startOffset: 0,
      endOffset: 6,
      quote: 'anchor',
    });
    const valid = JSON.parse(await exportBackup());
    expect(valid.highlights).toHaveLength(1);
    const mutate = (change) => {
      const copy = structuredClone(valid);
      change(copy.highlights[0]);
      return JSON.stringify(copy);
    };
    await expectRejected(
      mutate((h) => {
        h.bookId = 'file::not-in-backup::1::1';
      }),
    );
    await expectRejected(
      mutate((h) => {
        h.endOffset = h.startOffset;
      }),
    );
    await expectRejected(
      mutate((h) => {
        h.startOffset = -1;
      }),
    );
    await expectRejected(
      mutate((h) => {
        h.chapterIndex = 1.5;
      }),
    );
    await expectRejected(
      mutate((h) => {
        h.quote = '';
      }),
    );
    await expectRejected(
      mutate((h) => {
        delete h.id;
      }),
    );
    await expectRejected(
      mutate((h) => {
        h.quote = 'a'.repeat(20001);
      }),
    );
    await expectRejected(
      mutate((h) => {
        h.prefix = 'a'.repeat(2001);
      }),
    );

    await expectRejected(
      mutate((h) => {
        h.extra = 'field';
      }),
    );
    await expectRejected(
      mutate((h) => {
        h.note = 'a'.repeat(2001);
      }),
    );
    await expectRejected(
      mutate((h) => {
        h.color = 'custom';
      }),
    );
    await expectRejected(JSON.stringify({ ...valid, settings: { fontSize: 18, apiKey: 'sk' } }));
    await expectRejected(JSON.stringify({ ...valid, readerState: { version: 3 } }));
  });

  it('writes nothing when validation fails, keeping the current library', async () => {
    const ids = await seedFullState();
    const before = await getLibraryItems();
    const valid = JSON.parse(await exportBackup());

    // A second book that reuses an existing id fails the whole import.
    const invalid = structuredClone(valid);
    invalid.books.push(structuredClone(valid.books[0]));
    await expectRejected(JSON.stringify(invalid));
    expect(await getLibraryItems()).toEqual(before);
    expect(await getHighlights(ids.fileId)).toEqual([ids.fileHighlight]);
  });

  it('rolls back a partially failed library replacement', async () => {
    await seedFullState();
    const before = await getLibraryItems();
    const json = await exportBackup();

    const original = ObjectStore.prototype.put;
    const spy = vi
      .spyOn(ObjectStore.prototype, 'put')
      .mockImplementation(function patched(value, key) {
        if (this.name === LIBRARY_CONTENT_STORE)
          throw domError('QuotaExceededError', 'simulated quota failure');
        return original.call(this, value, key);
      });
    await expect(importBackup(json)).rejects.toThrow();
    spy.mockRestore();

    expect(await getLibraryItems()).toEqual(before);
  });
});

describe('backup helpers', () => {
  it('accepts only canonical base64', () => {
    expect(isCanonicalBase64('aGVsbG8=')).toBe(true);
    expect(isCanonicalBase64('aGVsbG8')).toBe(false);
    expect(isCanonicalBase64('aGVs bG8=')).toBe(false);
    expect(isCanonicalBase64('')).toBe(false);
    expect(isCanonicalBase64('AA==')).toBe(true);
    expect(isCanonicalBase64('AB==')).toBe(false);
    expect(isCanonicalBase64('AAA=')).toBe(true);
    expect(isCanonicalBase64('AAB=')).toBe(false);
    expect(isCanonicalBase64('A===')).toBe(false);
  });

  it('validates a backup without writing anything', async () => {
    await seedFullState();
    const json = await exportBackup();
    await clearLibraryItems();
    const parsed = parseBackup(json);
    expect(parsed.books).toHaveLength(2);
    expect(parsed.highlights).toHaveLength(2);
    expect(await getLibraryItems()).toEqual([]);
  });
});
