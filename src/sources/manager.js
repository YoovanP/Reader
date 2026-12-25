import { SOURCE_PROVIDERS } from './providers.js';

/**
 * Book source manager.
 *
 * Built-in sources:
 * - Project Gutenberg through the public Gutendex catalog (JSON).
 * - Standard Ebooks through its OPDS catalog.
 *
 * User sources:
 * - HTTPS-only OPDS endpoints saved in localStorage under `readrot-source-custom-v1`.
 * - Each request is bounded by a timeout, a redirect cap, and a response size cap.
 * - `credentials: 'omit'` so saved cookies or HTTP auth are never sent.
 *
 * There is no backend or proxy. A catalog that blocks browser requests (CORS) or
 * is unreachable reports a readable message; the official catalog link and manual
 * import remain available.
 *
 * Result shape returned by `search(providerId, query, { signal })`:
 * {
 *   providerId, query,
 *   entries: [{ id, title, authors: string[], url, formats: { mime: url }, summary? }],
 *   officialUrl,   // official catalog search link; open in a new tab
 * }
 * Errors throw `CatalogError` whose `code` is one of `CATALOG_ERROR_CODES` and
 * whose `message` is safe to display as text.
 */

export const CUSTOM_SOURCES_KEY = 'readrot-source-custom-v1';
export const CATALOG_TIMEOUT_MS = 10_000;
export const CATALOG_MAX_BYTES = 2 * 1024 * 1024;
export const CATALOG_MAX_REDIRECTS = 3;
export const CATALOG_MAX_ENTRIES = 50;
export const REMOTE_BOOK_MAX_BYTES = 100 * 1024 * 1024;

export const CATALOG_ERROR_CODES = Object.freeze({
  INVALID_URL: 'INVALID_URL',
  INVALID_SOURCE: 'INVALID_SOURCE',
  UNKNOWN_PROVIDER: 'UNKNOWN_PROVIDER',
  UNKNOWN_SOURCE: 'UNKNOWN_SOURCE',
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
  OFFLINE: 'OFFLINE',
  TIMEOUT: 'TIMEOUT',
  ABORTED: 'ABORTED',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  CORS: 'CORS',
  HTTP: 'HTTP',
  REDIRECTED: 'REDIRECTED',
  TOO_LARGE: 'TOO_LARGE',
  INVALID_RESPONSE: 'INVALID_RESPONSE',
});

const ERROR_MESSAGES = {
  [CATALOG_ERROR_CODES.OFFLINE]: 'You appear to be offline. Check your connection and try again.',
  [CATALOG_ERROR_CODES.TIMEOUT]:
    'The catalog took too long to respond. Try again or use the official catalog link.',
  [CATALOG_ERROR_CODES.CORS]:
    'The catalog did not allow this browser request. Open the official catalog in a new tab instead.',
  [CATALOG_ERROR_CODES.AUTH_REQUIRED]:
    'This catalog requires membership or sign-in. Sign in with its provider and try again, or use the official catalog link.',
  [CATALOG_ERROR_CODES.REDIRECTED]:
    'The catalog redirects to another address. Open it in your browser and use the final HTTPS URL.',
  [CATALOG_ERROR_CODES.INVALID_RESPONSE]: 'The catalog returned a response ReadRot could not read.',
  [CATALOG_ERROR_CODES.TOO_LARGE]: 'The catalog response is larger than the 2 MB safety limit.',
  [CATALOG_ERROR_CODES.ABORTED]: 'The catalog request was cancelled.',
  [CATALOG_ERROR_CODES.UNKNOWN_PROVIDER]: 'Unknown book source.',
  [CATALOG_ERROR_CODES.UNKNOWN_SOURCE]: 'Unknown custom book source.',
  [CATALOG_ERROR_CODES.STORAGE_UNAVAILABLE]:
    'Custom sources cannot be saved because browser storage is unavailable.',
  [CATALOG_ERROR_CODES.INVALID_SOURCE]: 'Enter a source name and an HTTPS OPDS URL.',
};

export class CatalogError extends Error {
  constructor(code, message, details = {}) {
    super(message || ERROR_MESSAGES[code] || 'The catalog request failed.');
    this.name = 'CatalogError';
    this.code = code;
    if (details.status !== undefined) this.status = details.status;
    if (details.providerId !== undefined) this.providerId = details.providerId;
    if (details.cause !== undefined) this.cause = details.cause;
  }
}

const CUSTOM_PROVIDER_PREFIX = 'custom:';
const CUSTOM_SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MAX_NAME_LENGTH = 80;
const MAX_URL_LENGTH = 2048;
const CORS_MIME_PATTERN = /^application\/(atom\+xml|x.atom\+xml|rss\+xml|xml|json|opds\+json)(;|$)/;

const isOffline = () => typeof navigator !== 'undefined' && navigator && navigator.onLine === false;

function catalogError(code, details) {
  return new CatalogError(code, undefined, details);
}

function httpError(status, providerId) {
  if (status === 401)
    return catalogError(CATALOG_ERROR_CODES.AUTH_REQUIRED, { status, providerId });
  return new CatalogError(
    CATALOG_ERROR_CODES.HTTP,
    `The catalog returned HTTP ${status}. Try again later or use the official catalog link.`,
    { status, providerId },
  );
}

function getFetch() {
  return typeof fetch === 'function' ? fetch : null;
}

function resolveStorage(override) {
  if (
    override &&
    typeof override.getItem === 'function' &&
    typeof override.setItem === 'function'
  ) {
    return override;
  }
  return getStorage();
}

function getStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch (_error) {
    return null;
  }
}

function parseHttpsUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value).trim());
  } catch (_error) {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  return parsed;
}

function isAbortError(error) {
  return error?.name === 'AbortError';
}

function decodeCodePoint(value) {
  if (value <= 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return '\uFFFD';
  return String.fromCodePoint(value);
}

function decodeEntities(value) {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => decodeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => decodeCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripTags(value) {
  if (typeof value !== 'string') return '';
  return decodeEntities(value.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(value, max) {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * Maps a catalog-provided URL to a safe absolute HTTPS link.
 * Relative acquisition hrefs may be resolved against the catalog URL.
 */
function safeLink(raw, baseUrl) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.startsWith('#')) return null;
  let parsed;
  try {
    parsed = baseUrl ? new URL(value, baseUrl) : new URL(value);
  } catch (_error) {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  return parsed.href;
}

function normalizeQuery(query) {
  const normalized = String(query ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(normalized.slice(0, 400))
    .slice(0, 200)
    .join('')
    .replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
}

function sourceIdFromStorageId(id) {
  return id.startsWith(CUSTOM_PROVIDER_PREFIX) ? id.slice(CUSTOM_PROVIDER_PREFIX.length) : id;
}

function validateCustomSourceId(id) {
  if (typeof id !== 'string' || !CUSTOM_SOURCE_ID_PATTERN.test(id)) {
    throw new CatalogError(
      CATALOG_ERROR_CODES.INVALID_SOURCE,
      'Custom source IDs use lowercase letters, digits, and dashes (up to 48 characters).',
    );
  }
  return id;
}

function validateSourceName(name) {
  const value = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
  if (!value || value.length > MAX_NAME_LENGTH) {
    throw new CatalogError(
      CATALOG_ERROR_CODES.INVALID_SOURCE,
      `Enter a source name of 1–${MAX_NAME_LENGTH} characters.`,
    );
  }
  return value;
}

function validateCatalogUrl(url) {
  const value = typeof url === 'string' ? url.trim() : '';
  if (!value || value.length > MAX_URL_LENGTH) {
    throw new CatalogError(CATALOG_ERROR_CODES.INVALID_URL, 'Enter an HTTPS OPDS catalog URL.');
  }
  const parsed = parseHttpsUrl(value);
  if (!parsed) {
    throw new CatalogError(
      CATALOG_ERROR_CODES.INVALID_URL,
      'OPDS catalog URLs must use HTTPS without embedded credentials.',
    );
  }
  if (parsed.href.length > MAX_URL_LENGTH) {
    throw new CatalogError(CATALOG_ERROR_CODES.INVALID_URL, 'The HTTPS catalog URL is too long.');
  }
  return parsed.href;
}

function readCustomSourceRecords(storage) {
  let raw;
  try {
    raw = storage.getItem(CUSTOM_SOURCES_KEY);
  } catch (error) {
    throw new CatalogError(CATALOG_ERROR_CODES.STORAGE_UNAVAILABLE, undefined, { cause: error });
  }
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_error) {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const records = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    let url;
    try {
      url = validateCatalogUrl(entry.url);
    } catch (_error) {
      continue;
    }
    const name =
      typeof entry.name === 'string' ? stripTags(truncate(entry.name, MAX_NAME_LENGTH)) : '';
    const id =
      typeof entry.id === 'string' && CUSTOM_SOURCE_ID_PATTERN.test(entry.id) ? entry.id : null;
    if (!name || !id) continue;
    records.push({ id, name, url });
  }
  return records;
}

function writeCustomSourceRecords(storage, records) {
  try {
    storage.setItem(CUSTOM_SOURCES_KEY, JSON.stringify(records));
  } catch (error) {
    throw new CatalogError(CATALOG_ERROR_CODES.STORAGE_UNAVAILABLE, undefined, { cause: error });
  }
}

function customSourceToProvider(record) {
  return {
    id: `${CUSTOM_PROVIDER_PREFIX}${record.id}`,
    name: record.name,
    url: record.url,
    categories: ['Custom', 'OPDS'],
    description: `Custom OPDS catalog: ${new URL(record.url).hostname}`,
    color: '#a0a0a0',
    kind: 'opds',
    catalogUrl: record.url,
    custom: true,
  };
}

function resolveProviderWith(providerId, storage) {
  const builtIn = SOURCE_PROVIDERS.find((candidate) => candidate.id === providerId);
  if (builtIn) return builtIn;
  const target = sourceIdFromStorageId(String(providerId));
  const record = readCustomSourceRecords(storage).find((candidate) => candidate.id === target);
  return record ? customSourceToProvider(record) : null;
}

function cancelBody(body) {
  body?.cancel().catch(() => {});
}

async function readBoundedResponse(response, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelBody(response.body);
    throw catalogError(CATALOG_ERROR_CODES.TOO_LARGE);
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw catalogError(CATALOG_ERROR_CODES.TOO_LARGE);
    }
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      received += value.byteLength;
      if (received > maxBytes) {
        cancelBody(reader);
        throw catalogError(CATALOG_ERROR_CODES.TOO_LARGE);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Fetches a catalog URL with a timeout, redirect cap, size cap, and no credentials.
 * Returns { text, contentType, finalUrl }.
 */
async function fetchCatalogText(url, options) {
  const {
    signal,
    providerId,
    timeoutMs = CATALOG_TIMEOUT_MS,
    maxBytes = CATALOG_MAX_BYTES,
    fetchImpl,
  } = options;
  if (isOffline()) throw catalogError(CATALOG_ERROR_CODES.OFFLINE, { providerId });
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : getFetch();
  if (!fetchFn) throw catalogError(CATALOG_ERROR_CODES.INVALID_RESPONSE, { providerId });
  if (signal?.aborted) throw catalogError(CATALOG_ERROR_CODES.ABORTED, { providerId });

  let timedOut = false;
  const timeout = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    timeout.abort();
  }, timeoutMs);
  let onCallerAbort = null;
  if (signal && typeof signal.addEventListener === 'function') {
    onCallerAbort = () => timeout.abort();
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const mapError = (error) => {
    if (signal?.aborted)
      return catalogError(CATALOG_ERROR_CODES.ABORTED, { providerId, cause: error });
    if (timedOut) return catalogError(CATALOG_ERROR_CODES.TIMEOUT, { providerId, cause: error });
    if (isAbortError(error))
      return catalogError(CATALOG_ERROR_CODES.ABORTED, { providerId, cause: error });
    if (error instanceof CatalogError) return error;
    // A blocked cross-origin request surfaces as a generic network TypeError.
    return catalogError(CATALOG_ERROR_CODES.CORS, { providerId, cause: error });
  };

  try {
    let currentUrl = url;
    for (let redirects = 0; ; redirects += 1) {
      let response;
      try {
        response = await fetchFn(currentUrl, {
          method: 'GET',
          credentials: 'omit',
          redirect: 'manual',
          signal: timeout.signal,
          headers: {
            Accept:
              'application/atom+xml, application/opds+json, application/json, application/xml;q=0.9, */*;q=0.5',
          },
        });
      } catch (error) {
        throw mapError(error);
      }

      if (response.type === 'opaqueredirect') {
        cancelBody(response.body);
        throw catalogError(CATALOG_ERROR_CODES.REDIRECTED, { providerId });
      }

      if (response.status >= 300 && response.status < 400) {
        cancelBody(response.body);
        const location = response.headers?.get?.('location');
        const next = safeLink(location, currentUrl);
        if (!next || redirects >= CATALOG_MAX_REDIRECTS) {
          throw catalogError(CATALOG_ERROR_CODES.INVALID_RESPONSE, { providerId });
        }
        currentUrl = next;
        continue;
      }
      if (!response.ok) {
        cancelBody(response.body);
        throw httpError(response.status, providerId);
      }

      let text;
      try {
        text = await readBoundedResponse(response, maxBytes);
      } catch (error) {
        throw mapError(error);
      }
      const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
      return { text, contentType, finalUrl: currentUrl };
    }
  } finally {
    clearTimeout(timer);
    if (onCallerAbort) signal.removeEventListener('abort', onCallerAbort);
  }
}

const ATOM_NAMESPACE = 'http://www.w3.org/2005/Atom';

function atomChildren(node, name) {
  return Array.from(node.children).filter(
    (child) => child.localName === name && child.namespaceURI === ATOM_NAMESPACE,
  );
}

function atomText(node, name) {
  const element = atomChildren(node, name)[0];
  const text = element?.textContent ?? '';
  if (name !== 'id' && element?.getAttribute('type') === 'html') return stripTags(text);
  return text.replace(/\s+/g, ' ').trim();
}

function parseAtomEntries(xml, feedUrl) {
  if (typeof DOMParser !== 'function' || /<!DOCTYPE/i.test(xml)) {
    throw catalogError(CATALOG_ERROR_CODES.INVALID_RESPONSE);
  }
  const parsed = new DOMParser().parseFromString(xml, 'application/xml');
  const feed = parsed.documentElement;
  if (
    parsed.getElementsByTagNameNS('*', 'parsererror').length ||
    feed?.localName !== 'feed' ||
    feed.namespaceURI !== ATOM_NAMESPACE
  ) {
    throw catalogError(CATALOG_ERROR_CODES.INVALID_RESPONSE);
  }

  const entries = [];
  for (const entry of atomChildren(feed, 'entry')) {
    if (entries.length >= CATALOG_MAX_ENTRIES) break;
    const id = atomText(entry, 'id');
    const title = truncate(atomText(entry, 'title'), 300);
    if (!id || !title) continue;

    const authors = new Set();
    for (const author of atomChildren(entry, 'author')) {
      const name = atomText(author, 'name');
      if (name) authors.add(truncate(name, 120));
    }

    let pageUrl = null;
    const formats = {};
    for (const link of atomChildren(entry, 'link')) {
      const href = safeLink(link.getAttribute('href'), feedUrl);
      if (!href) continue;
      const rels = (link.getAttribute('rel') || 'alternate').toLowerCase().split(/\s+/);
      const type = (link.getAttribute('type') ?? '').toLowerCase();
      if (rels.includes('alternate') && !pageUrl) pageUrl = href;
      if (
        type &&
        !formats[type] &&
        rels.some((rel) => rel.startsWith('http://opds-spec.org/acquisition'))
      ) {
        formats[type] = href;
      }
    }

    entries.push({
      id,
      title,
      authors: [...authors],
      url: pageUrl || safeLink(id) || '',
      formats,
      summary: truncate(atomText(entry, 'summary') || atomText(entry, 'content'), 400),
    });
  }
  return entries;
}

function parseOpdsJson(text, baseUrl) {
  const data = JSON.parse(text);
  const publications = Array.isArray(data?.publications) ? data.publications : null;
  if (!publications) throw catalogError(CATALOG_ERROR_CODES.INVALID_RESPONSE);
  const entries = [];
  for (const publication of publications.slice(0, CATALOG_MAX_ENTRIES)) {
    if (!publication || typeof publication !== 'object') continue;
    const metadata = publication.metadata || {};
    const title = truncate(stripTags(metadata.title), 300);
    if (!title) continue;
    const authors = (Array.isArray(metadata.author) ? metadata.author : [])
      .map((author) => truncate(stripTags(author?.name), 120))
      .filter(Boolean);
    const formats = {};
    for (const link of Array.isArray(publication.links) ? publication.links : []) {
      const rel = String(link?.rel || '');
      if (
        !rel.startsWith('http://opds-spec.org/acquisition') &&
        rel !== 'http://opds-spec.org/acquisition/open-access'
      )
        continue;
      const type = String(link?.type || '').toLowerCase();
      const href = safeLink(link?.href, baseUrl);
      if (type && href && !formats[type]) formats[type] = href;
    }
    let pageUrl = null;
    for (const link of Array.isArray(publication.links) ? publication.links : []) {
      if (link?.rel === 'alternate' || link?.rel === 'self') {
        pageUrl = safeLink(link?.href || link?.url, baseUrl);
        if (pageUrl) break;
      }
    }
    const id = String(publication.url || publication.id || pageUrl || title).trim();
    entries.push({
      id: truncate(id, 500),
      title,
      authors,
      url: pageUrl || safeLink(id) || '',
      formats,
      summary: truncate(stripTags(metadata.description), 400),
    });
  }
  return entries;
}

function parseGutendexResults(text, officialUrl) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (_error) {
    throw catalogError(CATALOG_ERROR_CODES.INVALID_RESPONSE);
  }
  if (!Array.isArray(data?.results)) throw catalogError(CATALOG_ERROR_CODES.INVALID_RESPONSE);
  const entries = [];
  for (const book of data.results.slice(0, CATALOG_MAX_ENTRIES)) {
    if (!Number.isSafeInteger(book?.id) || book.id <= 0) continue;
    const title = truncate(stripTags(book.title), 300);
    if (!title) continue;
    const id = String(book.id);
    const formats = {};
    const rawFormats = book.formats && typeof book.formats === 'object' ? book.formats : {};
    for (const [mime, href] of Object.entries(rawFormats)) {
      const link = safeLink(href);
      if (link) formats[String(mime).toLowerCase()] = link;
    }
    const authors = (Array.isArray(book.authors) ? book.authors : [])
      .map((author) => truncate(stripTags(author?.name), 120))
      .filter(Boolean);
    const summaries = Array.isArray(book.summaries) ? book.summaries : [];
    entries.push({
      id,
      title,
      authors,
      url: safeLink(`https://www.gutenberg.org/ebooks/${encodeURIComponent(id)}`) || officialUrl,
      formats,
      summary: truncate(stripTags(summaries[0] || ''), 400),
    });
  }
  return entries;
}

export class SourceManager {
  static get Providers() {
    return SOURCE_PROVIDERS;
  }

  /**
   * Lists the built-in providers followed by saved custom OPDS sources.
   */
  static listCustomSources(options = {}) {
    const storage = resolveStorage(options.storage);
    if (!storage) return [];
    try {
      return readCustomSourceRecords(storage).map((record) => ({
        ...record,
        providerId: `${CUSTOM_PROVIDER_PREFIX}${record.id}`,
      }));
    } catch (_error) {
      return [];
    }
  }

  /**
   * Saves a custom OPDS source. Omitting `id` creates a new source; passing an
   * existing `id` updates it in place. Returns { id, name, url, providerId }.
   */
  static saveCustomSource(input, options = {}) {
    if (!input || typeof input !== 'object') {
      throw catalogError(CATALOG_ERROR_CODES.INVALID_SOURCE);
    }
    const storage = resolveStorage(options.storage);
    if (!storage) throw catalogError(CATALOG_ERROR_CODES.STORAGE_UNAVAILABLE);
    const name = validateSourceName(input.name);
    const url = validateCatalogUrl(input.url);
    const records = readCustomSourceRecords(storage);
    let id;
    if (input.id !== undefined && input.id !== null && input.id !== '') {
      id = validateCustomSourceId(sourceIdFromStorageId(String(input.id)));
      const index = records.findIndex((record) => record.id === id);
      if (index === -1) throw catalogError(CATALOG_ERROR_CODES.UNKNOWN_SOURCE);
      records[index] = { id, name, url };
    } else {
      let counter = 1;
      const used = new Set(records.map((record) => record.id));
      while (used.has(`source-${counter}`)) counter += 1;
      id = `source-${counter}`;
      records.push({ id, name, url });
    }
    writeCustomSourceRecords(storage, records);
    return { id, name, url, providerId: `${CUSTOM_PROVIDER_PREFIX}${id}` };
  }

  /**
   * Deletes a custom source by storage id or provider id. Returns the removed
   * record, or null when no such source exists.
   */
  static deleteCustomSource(id, options = {}) {
    const storage = resolveStorage(options.storage);
    if (!storage) throw catalogError(CATALOG_ERROR_CODES.STORAGE_UNAVAILABLE);
    const target = validateCustomSourceId(sourceIdFromStorageId(String(id ?? '')));
    const records = readCustomSourceRecords(storage);
    const index = records.findIndex((record) => record.id === target);
    if (index === -1) return null;
    const [removed] = records.splice(index, 1);
    writeCustomSourceRecords(storage, records);
    return { ...removed, providerId: `${CUSTOM_PROVIDER_PREFIX}${removed.id}` };
  }

  static getSearchUrl(providerId, query) {
    const provider = this.findProvider(providerId);
    if (!provider) return null;

    const text = normalizeQuery(query);
    const identifier = this.detectIdentifier(text);
    if (identifier && provider.directUrl && provider.directIdentifiers?.includes(identifier.type)) {
      return provider.directUrl.replace('{id}', identifier.value);
    }

    if (!provider.url.includes('{query}')) return provider.url;
    return provider.url.replace('{query}', encodeURIComponent(text));
  }

  static findProvider(providerId) {
    const builtIn = SOURCE_PROVIDERS.find((candidate) => candidate.id === providerId);
    if (builtIn) return builtIn;
    const storage = resolveStorage(null);
    if (!storage) return null;
    try {
      const target = sourceIdFromStorageId(String(providerId));
      const record = readCustomSourceRecords(storage).find((candidate) => candidate.id === target);
      return record ? customSourceToProvider(record) : null;
    } catch (_error) {
      return null;
    }
  }

  /**
   * Detects if a query is a specific identifier like ISBN, MD5, or Gutenberg ID.
   */
  static detectIdentifier(query) {
    const q = query.trim();

    // MD5 (32 hex characters)
    if (/^[a-fA-F0-9]{32}$/.test(q)) {
      return { type: 'md5', value: q.toLowerCase() };
    }

    // ISBN-13 (13 digits, sometimes with hyphens)
    const isbn13 = q.replace(/-/g, '');
    if (/^\d{13}$/.test(isbn13)) {
      return { type: 'isbn', value: isbn13 };
    }

    // ISBN-10 (10 digits or 9 digits + X)
    if (/^\d{9}[\dXx]$/.test(q.replace(/-/g, ''))) {
      return { type: 'isbn', value: q.replace(/-/g, '') };
    }

    // Gutenberg IDs are deliberately explicit so numeric book titles such as
    // "1984" still behave like normal searches.
    const gutenberg = q.match(/^(?:gutenberg|pg)\s*[:#-]?\s*(\d{1,6})$/i);
    if (gutenberg) {
      return { type: 'gutenberg', value: gutenberg[1] };
    }

    return null;
  }

  /**
   * Searches a built-in or custom source.
   *
   * @param {string} providerId - built-in id (`gutenberg`, `standard-ebooks`) or a custom provider id.
   * @param {string} query
   * @param {{ signal?: AbortSignal, timeoutMs?: number, fetchImpl?: Function, storage?: StorageLike }} [options]
   */
  static async search(providerId, query, options = {}) {
    const provider = options.storage
      ? resolveProviderWith(providerId, options.storage)
      : this.findProvider(providerId);
    if (!provider) throw catalogError(CATALOG_ERROR_CODES.UNKNOWN_PROVIDER, { providerId });
    const text = normalizeQuery(query);
    if (!text) throw catalogError(CATALOG_ERROR_CODES.INVALID_RESPONSE, { providerId });
    if (isOffline()) throw catalogError(CATALOG_ERROR_CODES.OFFLINE, { providerId });

    const officialUrl = provider.url.replace('{query}', encodeURIComponent(text));

    if (provider.kind === 'gutendex') {
      const { text: body } = await fetchCatalogText(
        provider.catalogUrl.replace('{query}', encodeURIComponent(text)),
        { ...options, providerId },
      );
      return {
        providerId,
        query: text,
        entries: parseGutendexResults(body, officialUrl),
        officialUrl,
      };
    }

    if (provider.kind === 'standard-ebooks') {
      const { text: body, finalUrl } = await fetchCatalogText(provider.catalogUrl, {
        ...options,
        providerId,
      });
      return { providerId, query: text, entries: parseAtomEntries(body, finalUrl), officialUrl };
    }

    if (provider.kind === 'opds') {
      const {
        text: body,
        contentType,
        finalUrl,
      } = await fetchCatalogText(provider.catalogUrl, {
        ...options,
        providerId,
      });
      const trimmed = body.trim();
      const looksJson =
        (CORS_MIME_PATTERN.test(contentType) && /json/.test(contentType)) ||
        trimmed.startsWith('{');
      let entries;
      if (looksJson) {
        try {
          entries = parseOpdsJson(trimmed, finalUrl);
        } catch (error) {
          if (error instanceof CatalogError) throw error;
          throw catalogError(CATALOG_ERROR_CODES.INVALID_RESPONSE, { providerId, cause: error });
        }
      } else {
        entries = parseAtomEntries(trimmed, finalUrl);
      }
      return { providerId, query: text, entries, officialUrl: provider.catalogUrl };
    }

    throw catalogError(CATALOG_ERROR_CODES.UNKNOWN_PROVIDER, { providerId });
  }

  /**
   * Attempts to fetch a file from a direct URL.
   * This handles CORS by providing a warning if it fails.
   */
  static async fetchFromUrl(url) {
    const remoteFile = await this.fetchBookFromUrl(url);
    return remoteFile.arrayBuffer;
  }

  static async fetchBookFromUrl(url) {
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch (_error) {
      throw new Error('Enter a valid HTTPS URL.');
    }

    if (parsedUrl.protocol !== 'https:') {
      throw new Error('Only HTTPS book URLs are supported.');
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new Error('Book URLs must not contain embedded credentials.');
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 30_000);

    try {
      let currentUrl = parsedUrl.href;
      let response;
      for (let redirects = 0; ; redirects += 1) {
        response = await fetch(currentUrl, {
          method: 'GET',
          credentials: 'omit',
          redirect: 'manual',
          signal: controller.signal,
        });
        if (response.type === 'opaqueredirect') {
          cancelBody(response.body);
          throw new Error('Remote redirect could not be verified safely.');
        }
        if (response.status >= 300 && response.status < 400) {
          cancelBody(response.body);
          const next = safeLink(response.headers?.get?.('location'), currentUrl);
          if (!next || redirects >= CATALOG_MAX_REDIRECTS) {
            throw new Error('Remote redirect was rejected or exceeded the limit.');
          }
          currentUrl = next;
          continue;
        }
        break;
      }

      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);

      const contentLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > REMOTE_BOOK_MAX_BYTES) {
        cancelBody(response.body);
        throw new Error('This remote file is larger than the 100 MB safety limit.');
      }

      let arrayBuffer;
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
            total += chunk.byteLength;
            if (total > REMOTE_BOOK_MAX_BYTES) {
              await reader.cancel().catch(() => {});
              throw new Error('This remote file is larger than the 100 MB safety limit.');
            }
            chunks.push(chunk);
          }
        } finally {
          reader.releaseLock?.();
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        arrayBuffer = merged.buffer;
      } else {
        arrayBuffer = await response.arrayBuffer();
        if (arrayBuffer.byteLength > REMOTE_BOOK_MAX_BYTES) {
          throw new Error('This remote file is larger than the 100 MB safety limit.');
        }
      }
      const finalUrl = new URL(currentUrl);
      const contentType = (response.headers.get('content-type') || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      const contentDisposition = response.headers.get('content-disposition') || '';
      const encodedName = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
      const quotedName = contentDisposition.match(/filename="([^"]+)"/i)?.[1];
      const pathName = finalUrl.pathname.split('/').pop() || '';
      let fileName = encodedName || quotedName || pathName || 'downloaded-book';
      try {
        fileName = decodeURIComponent(fileName);
      } catch (_error) {
        // Keep the undecoded server-provided name when it contains malformed escapes.
      }

      if (!/\.[a-z0-9]{1,8}$/i.test(fileName)) {
        const extensionByType = {
          'application/epub+zip': '.epub',
          'application/pdf': '.pdf',
          'text/html': '.html',
          'application/xhtml+xml': '.html',
          'text/plain': '.txt',
        };
        fileName += extensionByType[contentType] || '';
      }

      return { arrayBuffer, contentType, fileName };
    } catch (error) {
      console.error('Fetch from URL failed:', error);
      if (
        error.message?.includes('100 MB safety limit')
        || error.message?.includes('redirect')
      ) {
        throw error;
      }
      if (timedOut || isAbortError(error)) {
        throw new Error('Fetching the remote file timed out.');
      }
      throw new Error(
        'Could not fetch file directly. This is likely due to CORS restrictions on the source site.',
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
