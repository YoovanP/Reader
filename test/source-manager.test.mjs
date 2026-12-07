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

test('direct identifiers are only used by compatible providers', () => {
  assert.equal(
    SourceManager.getSearchUrl('gutenberg', 'Gutenberg: 1342'),
    'https://www.gutenberg.org/ebooks/1342',
  );
  assert.equal(
    SourceManager.getSearchUrl('libgen', '1342'),
    'https://libgen.is/search.php?req=1342',
  );
  assert.equal(
    SourceManager.getSearchUrl('libgen', 'a'.repeat(32)),
    `https://libgen.is/book/index.php?md5=${'a'.repeat(32)}`,
  );
});

test('remote loading rejects active or local URL schemes before fetching', async () => {
  await assert.rejects(
    SourceManager.fetchBookFromUrl('javascript:alert(1)'),
    /Only HTTP and HTTPS book URLs are supported/,
  );
});
