import assert from 'node:assert/strict';
import test from 'node:test';

import * as library from '../src/utils/library.js';

test('file and paste ids remain stable and deterministic', () => {
  assert.equal(
    library.makeFileId({ name: 'Book.epub', size: 2048, lastModified: 1234 }),
    'file::Book.epub::2048::1234',
  );
  assert.equal(library.makePasteId(1234, 0.5), 'paste::1234::i');
});

test('v1 library records split into lightweight metadata and payload', () => {
  const blob = new Blob(['book']);
  const v1Item = {
    id: 'file::book',
    kind: 'file',
    title: 'Book',
    blob,
    textContent: 'large pasted text',
    chapter: 4,
    scrollTop: 320,
    rsvpIndex: 90,
    lastReadAt: 500,
    chapters: ['large parsed chapter cache'],
  };

  assert.deepEqual(library.toLibraryMetadata(v1Item), {
    id: 'file::book',
    kind: 'file',
    title: 'Book',
    chapter: 4,
    scrollTop: 320,
    rsvpIndex: 90,
    lastReadAt: 500,
  });
  assert.deepEqual(library.toLibraryPayload(v1Item), {
    id: 'file::book',
    blob,
    textContent: 'large pasted text',
  });
});

test('pasted text exposes only its length in list metadata', () => {
  const metadata = library.toLibraryMetadata({
    id: 'paste::1',
    kind: 'paste',
    title: 'Notes',
    textContent: 'private text',
  });

  assert.equal(metadata.textLength, 12);
  assert.equal('textContent' in metadata, false);
});

test('metadata wins over stale v1 fields when records are rejoined', () => {
  const merged = library.mergeLibraryRecord(
    { id: 'book', blob: new Blob(['book']), chapter: 1, lastReadAt: 10 },
    { id: 'book', title: 'Current title', chapter: 7, lastReadAt: 50 },
  );

  assert.equal(merged.title, 'Current title');
  assert.equal(merged.chapter, 7);
  assert.equal(merged.lastReadAt, 50);
  assert.ok(merged.blob instanceof Blob);
});

test('progress patches retain only normalized lightweight fields', () => {
  assert.deepEqual(library.normalizeProgressPatch({
    chapter: '2',
    scrollTop: -50,
    rsvpIndex: 8.5,
    lastReadAt: 200,
    progressPercent: 140,
    blob: new Blob(['must not pass through']),
    title: 'must not change through progress updates',
  }), {
    chapter: 2,
    scrollTop: 0,
    lastReadAt: 200,
    progressPercent: 100,
  });
});

test('library module exposes both concise and compatibility CRUD names', () => {
  assert.equal(library.get, library.getLibraryItem);
  assert.equal(library.list, library.getLibraryItems);
  assert.equal(library.put, library.putLibraryItem);
  assert.equal(library.delete, library.deleteLibraryItem);
  assert.equal(library.clear, library.clearLibraryItems);
  assert.equal(library.updateLibraryProgress, library.updateProgress);
});
