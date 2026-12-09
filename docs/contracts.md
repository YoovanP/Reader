# ReadRot implementation contracts

The shipped baseline is `8c92639`. The integration baseline `0108bd3` preserves the existing local Reader changes, including the split library schema and restricted service worker cache. Production serves static files and native ES modules. The tooling and tests run in development.

## Service worker

- The shipped `readrot-v15` shell lists the old AI stubs and Classic file. Its fetch handler caches successful GET responses broadly. The integration baseline `readrot-v16` limits caching to the shell and known CDN assets.
- Wave 2 bumps the cache version and precaches the entry page, manifest, icons, stylesheets, and every local module required for offline boot. `scripts/check.mjs` verifies listed paths exist. Check completeness against the final import graph at the integration gate.
- Keep pinned CDN URLs in sync with the HTML, CSP, integrity attributes, and runtime cache list. The v16 assets are PDF.js and its worker 3.11.174, JSZip 3.10.1, and epub.js 0.3.93. Add DOMPurify in Wave 1 and update its cache URL in Wave 2.
- Precache CDN dependencies on a best-effort basis. Handle unavailable parser libraries in the file import flow. Navigation falls back to the cached entry page offline. On activation, remove old ReadRot caches and claim clients. Preserve IndexedDB and browser settings.
- Keep API calls, catalog queries, and user-supplied URLs outside the service worker cache allowlist.

## Parser and chapter shapes

```js
// Chapter
{ title, content, originalContent, href?, pageNumber?, isPdfPage? }

// BookResult
{ chapters, toc, warnings? }
// TOC entries have label, chapterIndex, and optional pageNumber.
// PDF warnings contain 1-based page numbers. EPUB spine hrefs are stored on chapters.
```

`content` and `originalContent` are sanitized HTML strings. The initial values match. Titles and labels are plain text. A successful import returns at least one readable chapter. Errors carry an actionable message and a stable code for missing libraries, invalid files, or empty content. Display errors as text. Preserve existing signatures and successful return fields.

| Export | Baseline behavior to preserve |
| --- | --- |
| `parseEPUB(arrayBuffer, onProgress?, resources = [])` | Try epub.js first, then JSZip. Retain spine order, titles, TOC links, and relative archive images. Revoke Blob URLs created by a failed attempt. Transfer successful URLs to the caller for cleanup. |
| `parsePDF(arrayBuffer, onProgress?)` | Preserve one navigable location per page, outline labels where available, scanned-page image fallback, and warnings when individual pages fail. |
| `parseTextFormats(arrayBuffer, fileName)` | Escape plain text, preserve Markdown chapter splitting and RTF fallback, and sanitize imported HTML. Existing HTML/XML imports produce one chapter. |

Restrict EPUB image resolution to supported image types. A stalled or superseded import must release its Blob URLs. Keep the existing 250 MB local file limit and the conversion guidance for unsupported MOBI, AZW, AZW3, and FB2.

## Rendered content

Use the existing HTML and URL policy in `src/utils/html.js` for imports, including its image policy and relative EPUB resource handling. Use the pinned DOMPurify dependency at the Bionic markup boundary and for streamed AI output wherever markup is rendered. If DOMPurify is unavailable, render plain text or report that the mode is unavailable. Keep links subject to safe URL handling and titles, highlights, errors, status messages, and catalog metadata in text nodes. Preserve the CSP and reject remote book images and SVG data images under the existing reader policy. Use harmless fixtures to verify removed elements and attributes.

## Storage and backup

`src/utils/storage.js` is the public entry point for `LibraryDB`, `FileHandleDB`, `AppState`, and the existing settings and progress helpers. `src/utils/library.js` already holds the shared library implementation and compatibility exports. W1-E owns that file as part of the storage migration, so callers share one schema and existing tests keep their imports.

| Database | Shipped schema | Integration schema |
| --- | --- | --- |
| `readrot-library` v1 | `items` with key path `id` and full file or paste records | v2 keeps `items` and adds `metadata` with key path `id` and non-unique `lastReadAt` index |
| `readrot-library` v3 | Upgrade from either version above | Add `highlights` with key path `id` and a non-unique `bookId` index |
| `readrot-fh` v1 | `handles` with out-of-line file ID keys and raw file handle values | Open the same database, version, and store |

Open library v3 on fresh installs and on both upgrade paths. Backfill lightweight metadata from v1 records in the version-change transaction. Preserve v2 metadata and payloads. A failed upgrade rolls back transactionally. Report errors and retain stored data. Close open connections on `versionchange` and handle blocked opens and incompatible versions without resetting either database.

```js
export const LibraryDB = {
  open, listBooks, getBook, saveBook, deleteBook,
  listHighlights, saveHighlight, deleteHighlight,
};

export const FileHandleDB = { open, getHandle, saveHandle, deleteHandle };
```

Library methods return promises. `listBooks()` returns lightweight summaries sorted by recent use, and `getBook(id)` joins the existing payload and metadata. Preserve IDs such as `file::name::size::lastModified` and `paste::timestamp::random`, progress patches, compatibility exports, and the full record shape. File records contain `id, kind, title, fileName, fileId, mimeType, format, size, lastModified, blob, chapter, scrollTop, rsvpIndex, lastReadAt`. Paste records contain `id, kind, title, textContent, chapter, scrollTop, rsvpIndex, lastReadAt`. A missing book or handle resolves to `null`. Delete associated highlights alongside book records and clear highlights when clearing history. Keep stored-blob and manual-file paths where reopening from a handle is unavailable.

```js
// HighlightRecord
{ id, bookId, chapterIndex, chapterHref?, startOffset, endOffset, quote, prefix?, suffix?, createdAt, note?, color? }
```

Anchor offsets use UTF-16 indices into the sanitized chapter's DOM text in document order, skipping line breaks and control whitespace. Store the quote and optional surrounding text as plain text to confirm a match when navigating. Sidebar entries can still show their quote if the chapter content changed. A highlight can carry a plain-text note of up to 2,000 UTF-16 code units and a color of yellow, green, blue, or pink. Markdown export includes existing notes in reader order and uses a local Blob download.

Keep `AppState` and the existing setting/progress keys and normalization, including per-book and per-chapter progress. Preserve the v2 reader-state shape and present-day CSS variables such as `--accent-base`.

Use `schemaVersion: 1` for backup JSON. Include normalized settings, library summaries and supported payloads, progress, and highlights. Encode file payloads as bounded base64 with their MIME type. File handles and API keys are device-local and outside the backup payload. Validate shape, record sizes, filenames, IDs, and referential integrity before writes, including unsafe object keys. A failed import must avoid partial writes where a transaction can cover the affected records.

## Reading modes and UI controllers

```js
// src/modes/{classic,bionic,rsvp,rot}.js
export function mount(container, chapter, state) {}
export function unmount() {}

// src/ui/{settings,library,toolbar,upload,highlights}.js
export function init(rootEl, { state, actions }) {
  return { destroy() {} };
}
```

Modes own the DOM they mount, local listeners, timers, and observers. `unmount()` is idempotent. `state` includes the active mode, chapter index, book chapters, traversal/chapter settings, and the existing RSVP and ROT state. Classic and Bionic share reading layout and keep chapter section IDs, chapter boundaries, and scroll or paged traversal, including RTL and continuous book modes. RSVP and ROT preserve the current keyboard controls and progress semantics while detaching mode-specific listeners on exit.

| Owner | Responsibilities and integration hooks |
| --- | --- |
| `ui/settings.js` | Delegated `data-setting` controls, style changes and reset, traversal settings, key controls, and backup import/export. Use `onSettingsChange`, `onTraversalChange`, `onFullscreen`, `onHistoryChange`, and `onKeepAwakeChange` for app coordination. |
| `ui/library.js` | History overlay, open/remove/clear, file and paste resume, and book progress persistence. Use `openFile(file, options)` and `openPastedText(text, title, options)` to resume. |
| `ui/toolbar.js` | Toolbar, TOC, fullscreen and shortcuts, paged gestures, and scroll tracking. Delegate `setMode(mode)`, `goToChapter(index)`, and reader-level actions to the bootstrap. |
| `ui/upload.js` | File, paste, drop, and search entry points. Keep stale-load guards, object URL cleanup, parser status and notices, and use `onBookLoaded(book, chapters, options)` once an import is ready. |
| `ui/highlights.js` | Reader selection, sidebar, persistence, and Markdown export. Use `goToChapter(index)` before locating an anchor in mounted content. |
| `main.js` | Thin bootstrap, state and controller coordination, mode transitions, service worker registration, and wake lock when appropriate. |

Reuse the existing accessible overlay helpers and DOM locations. Each controller scopes listeners to its root or explicitly removes document/window listeners on destroy. Controller callbacks and direct imports can point down to leaf modules. No module imports `main.js`. Mode or chapter changes must stop speech and abort active AI before replacing mounted content. Preserve progress flushing on page hide.

`src/modes/tts.js` exports `createTTS(options?)` with `play(container)`, `pause()`, `stop()`, `setVoice(voiceURI)`, `setRate(rate)`, `getVoices()`, and `destroy()`. Use local Web Speech voices where available, support 0.75x–2.0x, and mark the active paragraph with `tts-active`. Ignore utterance events from a stopped or replaced session.

## API keys and AI

The integration baseline removed the legacy AI UI and stubs. The requested Wave 1 work restores working BYOK streaming for Gemini, OpenAI, and OpenRouter.

```js
export const KeyManager = { get, save, clear };
// get(provider) -> string | null
// save(provider, value, persist = true) -> boolean
// clear(provider) -> boolean
```

Preserve the `readrot-key-` storage prefix and load existing session keys before local keys. Saving a key clears the other storage slot. A blank value or `clear` clears both. `save` and `clear` return `true` when the operation completes. If either returns `false`, reread the stored key before updating the UI. Provider keys stay in browser storage and are excluded from backup, logs, and `AppState`.

Implement the provider-specific streaming request in `src/ai/slopify.js`. Accept an abort signal, process bounded chapter chunks, and prevent stale streams from updating a newly selected chapter or mode. Prompt the user explicitly to start a request and present provider errors in the reader UI. The selected provider receives the selected chapter text and its own key. Document that behavior in the README.

## Book sources

Use Project Gutenberg via Gutendex and Standard Ebooks as the built-ins. Bound catalog fetch time and retain links to the official public catalogs plus manual file import. Standard Ebooks' full OPDS feed requires membership and its public Atom endpoint did not expose a readable CORS response in the Wave 0 browser check. Gutendex timed out in that environment.

Support user-managed HTTPS custom OPDS endpoints saved in localStorage. Validate catalog and acquisition URLs, reject embedded credentials, and use browser fetch with omitted credentials. Show a readable message for offline/catalog/CORS failures and a membership or sign-in message for an accessible `401`.

## Verification

Wave 0 runs lint and unit tests. Wave 1 reviews check scoped diffs and branch tests. Wave 2 runs lint, unit tests and Playwright against the final static app, including imports, mode changes, highlights and history persistence, and offline boot.
