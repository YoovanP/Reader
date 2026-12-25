// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CATALOG_ERROR_CODES as CODES,
  CatalogError,
  CUSTOM_SOURCES_KEY,
  SourceManager,
} from '../../src/sources/manager.js';
import { SOURCE_PROVIDERS } from '../../src/sources/providers.js';

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }

  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }

  setItem(key, value) {
    this.map.set(key, String(value));
  }

  removeItem(key) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }
}

const jsonResponse = (body, { status = 200, contentType = 'application/json' } = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': contentType } });

const textResponse = (body, { status = 200, contentType = 'application/atom+xml' } = {}) =>
  new Response(body, { status, headers: { 'content-type': contentType } });

const GUTENDEX_BODY = {
  results: [
    {
      id: 1342,
      title: 'Pride and Prejudice',
      authors: [{ name: 'Austen, Jane' }],
      summaries: ['<p>A classic.</p>'],
      formats: {
        'application/epub+zip': 'https://www.gutenberg.org/ebooks/1342.epub3.images',
        'text/html; charset=us-ascii': 'https://www.gutenberg.org/ebooks/1342.html',
        'application/x-evil': 'javascript:alert(1)',
      },
    },
    { id: 11, title: 'Alice &amp; Wonderland', authors: [] },
  ],
};

const OPDS_ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dcterms="http://purl.org/dc/terms/">
  <title>Example OPDS</title>
  <entry>
    <id>urn:example:1</id>
    <title>Middlemarch</title>
    <author><name>George Eliot</name></author>
    <summary>An English novel.</summary>
    <link rel="alternate" href="https://books.example.org/middlemarch"/>
    <link rel="http://opds-spec.org/acquisition/open-access" type="application/epub+zip" href="/files/middlemarch.epub"/>
    <link rel="http://opds-spec.org/acquisition/borrow" type="application/pdf" href="http://plain.example.org/m.pdf"/>
  </entry>
  <entry>
    <id>urn:example:2</id>
    <title>Untitled draft</title>
    <link rel="alternate" href="javascript:alert(1)"/>
  </entry>
</feed>`;

const OPDS_JSON = {
  metadata: { title: 'Example OPDS' },
  publications: [
    {
      metadata: {
        title: 'Frankenstein',
        author: [{ name: 'Shelley, Mary' }],
        description: 'A novel.',
      },
      links: [
        { rel: 'alternate', href: 'https://books.example.org/frankenstein' },
        {
          rel: 'http://opds-spec.org/acquisition',
          type: 'application/epub+zip',
          href: 'https://books.example.org/f.epub',
        },
      ],
    },
  ],
};

describe('source providers', () => {
  it('only ships the public-domain built-ins', () => {
    expect(SOURCE_PROVIDERS.map((provider) => provider.id)).toEqual([
      'gutenberg',
      'standard-ebooks',
    ]);
    const ids = SOURCE_PROVIDERS.map((provider) => provider.id).join(' ');
    expect(ids).not.toMatch(/annas|z-?lib|libgen|liber3|mobilism|myanonamouse|novel|wuxia/i);
    for (const provider of SOURCE_PROVIDERS) {
      expect(provider.url.startsWith('https://')).toBe(true);
      expect(provider.catalogUrl.startsWith('https://')).toBe(true);
    }
  });

  it('preserves getSearchUrl with official catalog links', () => {
    expect(SourceManager.Providers).toBe(SOURCE_PROVIDERS);
    expect(SourceManager.getSearchUrl('gutenberg', 'Gutenberg: 1342')).toBe(
      'https://www.gutenberg.org/ebooks/1342',
    );
    expect(SourceManager.getSearchUrl('gutenberg', 'pride & prejudice')).toBe(
      'https://www.gutenberg.org/ebooks/search/?query=pride%20%26%20prejudice',
    );
    expect(SourceManager.getSearchUrl('standard-ebooks', 'eliot')).toBe(
      'https://standardebooks.org/ebooks?query=eliot',
    );
    expect(SourceManager.getSearchUrl('libgen', 'anything')).toBeNull();
  });
});

describe('detectIdentifier', () => {
  it('preserves the identifier type', () => {
    expect(SourceManager.detectIdentifier('978-0-306-40615-7')).toEqual({
      type: 'isbn',
      value: '9780306406157',
    });
    expect(SourceManager.detectIdentifier('0-306-40615-2')).toEqual({
      type: 'isbn',
      value: '0306406152',
    });
    expect(SourceManager.detectIdentifier('A'.repeat(32))).toEqual({
      type: 'md5',
      value: 'a'.repeat(32),
    });
    expect(SourceManager.detectIdentifier('pg 1342')).toEqual({ type: 'gutenberg', value: '1342' });
    expect(SourceManager.detectIdentifier('1984')).toBeNull();
  });
});

describe('custom OPDS sources', () => {
  let storage;

  beforeEach(() => {
    storage = new MemoryStorage();
  });

  it('saves, lists, updates, and deletes HTTPS sources', () => {
    const first = SourceManager.saveCustomSource(
      { name: 'My Library', url: 'https://catalog.example.org/opds' },
      { storage },
    );
    expect(first).toEqual({
      id: 'source-1',
      name: 'My Library',
      url: 'https://catalog.example.org/opds',
      providerId: 'custom:source-1',
    });
    const second = SourceManager.saveCustomSource(
      { name: 'Second', url: 'https://two.example.org/atom.xml' },
      { storage },
    );
    expect(second.id).toBe('source-2');

    SourceManager.saveCustomSource(
      { id: first.providerId, name: 'Renamed', url: 'https://catalog.example.org/feed' },
      { storage },
    );
    expect(SourceManager.listCustomSources({ storage })).toEqual([
      {
        id: 'source-1',
        name: 'Renamed',
        url: 'https://catalog.example.org/feed',
        providerId: 'custom:source-1',
      },
      {
        id: 'source-2',
        name: 'Second',
        url: 'https://two.example.org/atom.xml',
        providerId: 'custom:source-2',
      },
    ]);

    expect(SourceManager.deleteCustomSource(second.providerId, { storage })).toMatchObject({
      id: 'source-2',
    });
    expect(SourceManager.deleteCustomSource('source-2', { storage })).toBeNull();
    expect(SourceManager.listCustomSources({ storage })).toHaveLength(1);
    expect(JSON.parse(storage.getItem(CUSTOM_SOURCES_KEY))).toHaveLength(1);
  });

  it('rejects insecure, credentialed, and malformed source input', () => {
    const invalid = [
      { name: 'Plain', url: 'http://catalog.example.org/opds' },
      { name: 'Creds', url: 'https://user:pass@catalog.example.org/opds' },
      { name: 'Bad', url: 'not a url' },
      { name: 'Data', url: 'data:application/atom+xml,<feed/>' },
      { name: '', url: 'https://catalog.example.org/opds' },
      { name: 'x'.repeat(81), url: 'https://catalog.example.org/opds' },
      { name: 'Long', url: `https://example.org/${'a'.repeat(2100)}` },
    ];
    for (const input of invalid) {
      expect(() => SourceManager.saveCustomSource(input, { storage })).toThrow(CatalogError);
    }
    expect(SourceManager.listCustomSources({ storage })).toEqual([]);
    const broken = {
      getItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('quota');
      },
    };
    expect(() =>
      SourceManager.saveCustomSource({ name: 'x', url: 'https://a.example/' }, { storage: broken }),
    ).toThrow(expect.objectContaining({ code: CODES.STORAGE_UNAVAILABLE }));
  });

  it('rejects an address that exceeds the size limit after HTTPS canonicalization', () => {
    const url = 'https://catalog.example.org/' + String.fromCodePoint(0xe9).repeat(400);
    expect(() =>
      SourceManager.saveCustomSource({ name: 'Book catalog', url }, { storage }),
    ).toThrow(expect.objectContaining({ code: CODES.INVALID_URL }));
    expect(SourceManager.listCustomSources({ storage })).toEqual([]);
  });

  it('drops tampered records when loading', () => {
    storage.setItem(
      CUSTOM_SOURCES_KEY,
      JSON.stringify([
        { id: 'good', name: 'Good', url: 'https://good.example/opds' },
        { id: 'http', name: 'Http', url: 'http://bad.example/opds' },
        { id: 'creds', name: 'Creds', url: 'https://u:p@bad.example/opds' },
        { id: 'BAD ID', name: 'Bad id', url: 'https://bad.example/opds' },
        'garbage',
      ]),
    );
    expect(SourceManager.listCustomSources({ storage })).toEqual([
      { id: 'good', name: 'Good', url: 'https://good.example/opds', providerId: 'custom:good' },
    ]);
    storage.setItem(CUSTOM_SOURCES_KEY, '{not json');
    expect(SourceManager.listCustomSources({ storage })).toEqual([]);
  });

  it('returns the catalog link for custom providers', () => {
    vi.stubGlobal('localStorage', storage);
    try {
      SourceManager.saveCustomSource(
        { name: 'Mine', url: 'https://mine.example/opds' },
        { storage },
      );
      expect(SourceManager.getSearchUrl('source-1', 'a b')).toBe('https://mine.example/opds');
      expect(SourceManager.listCustomSources()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('SourceManager.search', () => {
  let storage;

  beforeEach(() => {
    storage = new MemoryStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('searches Gutendex with omitted credentials and a bounded request', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(GUTENDEX_BODY));
    const result = await SourceManager.search('gutenberg', '  pride   prejudice ', { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://gutendex.com/books/?search=pride%20prejudice');
    expect(init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'manual' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(result.providerId).toBe('gutenberg');
    expect(result.query).toBe('pride prejudice');
    expect(result.officialUrl).toBe(
      'https://www.gutenberg.org/ebooks/search/?query=pride%20prejudice',
    );
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toEqual({
      id: '1342',
      title: 'Pride and Prejudice',
      authors: ['Austen, Jane'],
      url: 'https://www.gutenberg.org/ebooks/1342',
      formats: {
        'application/epub+zip': 'https://www.gutenberg.org/ebooks/1342.epub3.images',
        'text/html; charset=us-ascii': 'https://www.gutenberg.org/ebooks/1342.html',
      },
      summary: 'A classic.',
    });
    expect(result.entries[1].title).toBe('Alice & Wonderland');
  });

  it('replaces numeric character references outside Unicode', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        results: [{ id: 11, title: 'Alice &#1114112; Wonderland', authors: [] }],
      }),
    );
    const result = await SourceManager.search('gutenberg', 'alice', { fetchImpl });
    expect(result.entries[0].title).toBe('Alice \uFFFD Wonderland');
  });

  it('offers a direct URL fallback for browser-filtered catalog redirects', async () => {
    const fetchImpl = vi.fn(async () => ({
      type: 'opaqueredirect',
      status: 0,
      headers: new Headers(),
    }));
    await expect(
      SourceManager.search('standard-ebooks', 'alice', { fetchImpl }),
    ).rejects.toMatchObject({
      code: CODES.REDIRECTED,
      message: expect.stringContaining('final HTTPS URL'),
    });
  });

  it('reads Standard Ebooks Atom entries from the OPDS endpoint', async () => {
    const fetchImpl = vi.fn(async () => textResponse(OPDS_ATOM));
    const result = await SourceManager.search('standard-ebooks', 'eliot', { fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://standardebooks.org/feeds/opds');
    expect(result.officialUrl).toBe('https://standardebooks.org/ebooks?query=eliot');
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toEqual({
      id: 'urn:example:1',
      title: 'Middlemarch',
      authors: ['George Eliot'],
      url: 'https://books.example.org/middlemarch',
      // Relative acquisition links resolve against the feed URL; plain-HTTP links are dropped.
      formats: { 'application/epub+zip': 'https://standardebooks.org/files/middlemarch.epub' },
      summary: 'An English novel.',
    });
    expect(result.entries[1]).toMatchObject({ id: 'urn:example:2', url: '' });
  });

  it('reads custom OPDS Atom and JSON feeds', async () => {
    SourceManager.saveCustomSource({ name: 'Atom', url: 'https://atom.example/opds' }, { storage });
    SourceManager.saveCustomSource({ name: 'JSON', url: 'https://json.example/opds' }, { storage });

    const atomFetch = vi.fn(async () => textResponse(OPDS_ATOM));
    const atom = await SourceManager.search('source-1', 'x', { fetchImpl: atomFetch, storage });
    expect(atom.officialUrl).toBe('https://atom.example/opds');
    expect(atom.entries[0].formats['application/pdf']).toBeUndefined();

    const jsonFetch = vi.fn(async () =>
      jsonResponse(OPDS_JSON, { contentType: 'application/opds+json' }),
    );
    // Custom provider ids may be given with or without the `custom:` prefix.
    const json = await SourceManager.search('custom:source-2', 'x', {
      fetchImpl: jsonFetch,
      storage,
    });
    expect(json.entries).toEqual([
      {
        id: 'https://books.example.org/frankenstein',
        title: 'Frankenstein',
        authors: ['Shelley, Mary'],
        url: 'https://books.example.org/frankenstein',
        formats: { 'application/epub+zip': 'https://books.example.org/f.epub' },
        summary: 'A novel.',
      },
    ]);
  });

  it('decodes Atom text once and preserves ordinary angle-bracket text', async () => {
    const xml = OPDS_ATOM.replace('Middlemarch', 'Using &lt;book&gt; in XML &amp;amp; HTML');
    const result = await SourceManager.search('standard-ebooks', 'xml', {
      fetchImpl: async () => textResponse(xml),
    });
    expect(result.entries[0].title).toBe('Using <book> in XML &amp; HTML');
  });

  it('accepts an empty Atom catalog and rejects truncated XML and HTML pages', async () => {
    SourceManager.saveCustomSource(
      { name: 'My Library', url: 'https://catalog.example/opds' },
      { storage },
    );
    const empty = '<feed xmlns="http://www.w3.org/2005/Atom"><title>Empty</title></feed>';
    for (const providerId of ['source-1', 'standard-ebooks']) {
      await expect(
        SourceManager.search(providerId, 'fiction', {
          fetchImpl: async () => textResponse(empty),
          storage,
        }),
      ).resolves.toMatchObject({ entries: [] });

      for (const markup of [
        OPDS_ATOM.replace('</feed>', ''),
        '<html><body>Catalog</body></html>',
      ]) {
        await expect(
          SourceManager.search(providerId, 'fiction', {
            fetchImpl: async () => textResponse(markup),
            storage,
          }),
        ).rejects.toMatchObject({ code: CODES.INVALID_RESPONSE });
      }
    }
  });

  it('skips Gutendex records missing a valid title or numeric ID', async () => {
    const result = await SourceManager.search('gutenberg', 'fiction', {
      fetchImpl: async () =>
        jsonResponse({
          results: [
            { id: null, title: 'A book' },
            { id: 6, title: '   ' },
            { id: 7, title: 'Another book' },
          ],
        }),
    });
    expect(result.entries.map(({ id, title }) => ({ id, title }))).toEqual([
      { id: '7', title: 'Another book' },
    ]);
  });

  it('limits the search query without splitting UTF-16 character pairs', async () => {
    const letter = String.fromCodePoint(0x1f680);
    const query = 'x'.repeat(199) + letter;
    const result = await SourceManager.search('gutenberg', query + 'last', {
      fetchImpl: async () => jsonResponse({ results: [] }),
    });
    expect(result.query).toBe(query);
    expect(result.officialUrl.endsWith(encodeURIComponent(letter))).toBe(true);
  });

  it('cancels unread catalog response bodies on early rejection', async () => {
    for (const [status, length, code] of [
      [503, 4, CODES.HTTP],
      [200, 32, CODES.TOO_LARGE],
    ]) {
      const cancel = vi.fn();
      const fetchImpl = async () =>
        new Response(new ReadableStream({ cancel }), {
          status,
          headers: { 'content-length': String(length) },
        });
      await expect(
        SourceManager.search('gutenberg', 'fiction', { fetchImpl, maxBytes: 16 }),
      ).rejects.toMatchObject({ code });
      expect(cancel).toHaveBeenCalledOnce();
    }
  });

  it('reports membership for 401 and HTTP errors otherwise', async () => {
    SourceManager.saveCustomSource(
      { name: 'Private', url: 'https://private.example/opds' },
      { storage },
    );
    await expect(
      SourceManager.search('source-1', 'x', {
        storage,
        fetchImpl: async () => textResponse('', { status: 401 }),
      }),
    ).rejects.toMatchObject({ code: CODES.AUTH_REQUIRED, status: 401 });

    await expect(
      SourceManager.search('source-1', 'x', {
        storage,
        fetchImpl: async () => textResponse('', { status: 500 }),
      }),
    ).rejects.toMatchObject({ code: CODES.HTTP, status: 500 });
  });

  it('maps blocked requests to a CORS message', async () => {
    SourceManager.saveCustomSource(
      { name: 'Blocked', url: 'https://blocked.example/opds' },
      { storage },
    );
    await expect(
      SourceManager.search('source-1', 'x', {
        storage,
        fetchImpl: async () => {
          throw new TypeError('Failed to fetch');
        },
      }),
    ).rejects.toMatchObject({
      code: CODES.CORS,
      message: expect.stringMatching(/official catalog/),
    });
  });

  it('reports offline state without fetching', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('navigator', { onLine: false });
    await expect(SourceManager.search('gutenberg', 'x', { fetchImpl })).rejects.toMatchObject({
      code: CODES.OFFLINE,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('times out slow catalogs', async () => {
    vi.useFakeTimers();
    const fetchImpl = (url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        );
      });
    const pending = SourceManager.search('gutenberg', 'x', { fetchImpl, timeoutMs: 1000 });
    const assertion = expect(pending).rejects.toMatchObject({ code: CODES.TIMEOUT });
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
  });

  it('honors a caller abort signal', async () => {
    const controller = new AbortController();
    const fetchImpl = (url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        );
      });
    const pending = SourceManager.search('gutenberg', 'x', {
      fetchImpl,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: CODES.ABORTED });
  });

  it('rejects unreadable or oversized responses', async () => {
    await expect(
      SourceManager.search('gutenberg', 'x', {
        fetchImpl: async () => textResponse('<html>nope</html>'),
      }),
    ).rejects.toMatchObject({ code: CODES.INVALID_RESPONSE });

    await expect(
      SourceManager.search('gutenberg', 'x', {
        fetchImpl: async () =>
          new Response(JSON.stringify(GUTENDEX_BODY), {
            headers: {
              'content-type': 'application/json',
              'content-length': String(3 * 1024 * 1024),
            },
          }),
        maxBytes: 1024 * 1024,
      }),
    ).rejects.toMatchObject({ code: CODES.TOO_LARGE });
  });

  it('caps redirects and keeps them HTTPS-only', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://elsewhere.example/opds' },
        }),
    );
    await expect(SourceManager.search('gutenberg', 'x', { fetchImpl })).rejects.toMatchObject({
      code: CODES.INVALID_RESPONSE,
    });

    const downgrade = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: 'http://insecure.example/opds' } }),
    );
    await expect(
      SourceManager.search('gutenberg', 'x', { fetchImpl: downgrade }),
    ).rejects.toMatchObject({
      code: CODES.INVALID_RESPONSE,
    });
  });

  it('rejects unknown sources', async () => {
    await expect(SourceManager.search('libgen', 'x')).rejects.toMatchObject({
      code: CODES.UNKNOWN_PROVIDER,
    });
  });
});

describe('fetchBookFromUrl', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects active, HTTP, credentialed, or local URL schemes before fetching', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    await expect(SourceManager.fetchBookFromUrl('javascript:alert(1)')).rejects.toThrow(
      /Only HTTPS book URLs are supported/,
    );
    await expect(SourceManager.fetchBookFromUrl('http://example.org/book.epub')).rejects.toThrow(
      /Only HTTPS book URLs are supported/,
    );
    await expect(SourceManager.fetchBookFromUrl('https://user:pass@example.org/book.epub')).rejects.toThrow(
      /embedded credentials/,
    );
    await expect(SourceManager.fetchBookFromUrl('not a url')).rejects.toThrow(
      /Enter a valid HTTPS URL/,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns the existing { arrayBuffer, contentType, fileName } shape', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(new Uint8Array([1, 2, 3]), {
            headers: {
              'content-type': 'application/epub+zip',
              'content-disposition': 'attachment; filename="book.epub"',
            },
          }),
      ),
    );
    const result = await SourceManager.fetchBookFromUrl('https://example.org/download');
    expect(result.fileName).toBe('book.epub');
    expect(result.contentType).toBe('application/epub+zip');
    expect(result.arrayBuffer.byteLength).toBe(3);
  });
});
