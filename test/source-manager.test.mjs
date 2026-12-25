import test from 'node:test';
import assert from 'node:assert/strict';

import { SourceManager } from '../src/sources/manager.js';

test('detectIdentifier preserves the identifier type', () => {
  assert.deepEqual(SourceManager.detectIdentifier('978-0-306-40615-7'), {
    type: 'isbn',
    value: '9780306406157',
  });
  assert.deepEqual(SourceManager.detectIdentifier('A'.repeat(32)), {
    type: 'md5',
    value: 'a'.repeat(32),
  });
  assert.deepEqual(SourceManager.detectIdentifier('Gutenberg: 1342'), {
    type: 'gutenberg',
    value: '1342',
  });
  assert.equal(SourceManager.detectIdentifier('1984'), null);
});

test('direct identifiers are only used by compatible built-in providers', () => {
  assert.equal(
    SourceManager.getSearchUrl('gutenberg', 'Gutenberg: 1342'),
    'https://www.gutenberg.org/ebooks/1342',
  );
  assert.equal(
    SourceManager.getSearchUrl('gutenberg', 'pride and prejudice'),
    'https://www.gutenberg.org/ebooks/search/?query=pride%20and%20prejudice',
  );
  assert.equal(
    SourceManager.getSearchUrl('standard-ebooks', 'eliot'),
    'https://standardebooks.org/ebooks?query=eliot',
  );
  // Shadow-library mirrors were removed from the built-in provider list.
  assert.equal(SourceManager.getSearchUrl('libgen', '1342'), null);
  assert.equal(SourceManager.getSearchUrl('z-lib-gd', '1342'), null);
});

test('built-in providers are the public-domain catalogs only', () => {
  assert.deepEqual(
    SourceManager.Providers.map((provider) => provider.id),
    ['gutenberg', 'standard-ebooks'],
  );
});

test('custom sources require HTTPS and no embedded credentials', () => {
  const storage = {
    values: new Map(),
    getItem(key) {
      return this.values.has(key) ? this.values.get(key) : null;
    },
    setItem(key, value) {
      this.values.set(key, String(value));
    },
  };

  assert.throws(
    () =>
      SourceManager.saveCustomSource(
        { name: 'Plain', url: 'http://example.org/opds' },
        { storage },
      ),
    { code: 'INVALID_URL' },
  );
  assert.throws(
    () =>
      SourceManager.saveCustomSource(
        { name: 'Creds', url: 'https://user:pass@example.org/opds' },
        { storage },
      ),
    { code: 'INVALID_URL' },
  );
  const saved = SourceManager.saveCustomSource(
    { name: 'Mine', url: 'https://example.org/opds' },
    { storage },
  );
  assert.deepEqual(SourceManager.listCustomSources({ storage }), [
    {
      id: saved.id,
      name: 'Mine',
      url: 'https://example.org/opds',
      providerId: `custom:${saved.id}`,
    },
  ]);
  assert.deepEqual(SourceManager.deleteCustomSource(saved.id, { storage }), {
    id: saved.id,
    name: 'Mine',
    url: 'https://example.org/opds',
    providerId: `custom:${saved.id}`,
  });
  assert.equal(SourceManager.deleteCustomSource(saved.id, { storage }), null);
});

test('remote loading rejects active, HTTP, credentialed, or local URL schemes before fetching', async () => {
  await assert.rejects(
    SourceManager.fetchBookFromUrl('javascript:alert(1)'),
    /Only HTTPS book URLs are supported/,
  );
  await assert.rejects(
    SourceManager.fetchBookFromUrl('http://example.org/book.epub'),
    /Only HTTPS book URLs are supported/,
  );
  await assert.rejects(
    SourceManager.fetchBookFromUrl('https://user:pass@example.org/book.epub'),
    /embedded credentials/,
  );
});
