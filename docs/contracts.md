# Reader — Internal Contract Freeze (W0-B)

Status: frozen design contract for work that starts after W0-B. No runtime code changes yet.
Scope: `service-worker.js`, `src/parser/{epub,pdf,text}.js`, library/file-handle persistence,
`src/main.js` bootstrap, `src/utils/storage.js`, `src/ai/keys.js`, mode, overlay and settings modules,
bounds on rendered book HTML.
Product constraints that every item below is checked against: zero backend, vanilla ES modules,
installable PWA, local-first data.

## 0. Evidence basis

Audited twice:

- Committed base of this branch (cache `readrot-v15`, pre-W0-A code).
- The root checkout `C:/Users/Yoova/OneDrive/Dokumen/Coding/reader` (branch `chore/wave0-bootstrap`), read
  read-only. It holds substantial **uncommitted** W0-A work (modified `index.html`, `package.json`,
  `service-worker.js`, `src/main.js`, `src/parser/*`, `src/utils/storage.js`, new `src/utils/html.js`,
  `src/utils/library.js`, `src/ui/overlay.js`, tests, `scripts/check.mjs`, deletions of `src/ai/*`,
  `src/modes/classic.js`). Nothing in that checkout was edited.

Findings that are *current behaviour* describe the root checkout (cache `readrot-v16`) unless the text
says "committed base". Items marked **GAP** are defects or contract violations this freeze requires the
follow-up work to close; they are contract requirements, not invitations to keep the behaviour.

## 1. Module map and ownership

| Layer | Module(s) | Owns | Must not |
| --- | --- | --- | --- |
| Bootstrap/controller | `src/main.js` | App lifecycle, document-level listeners, file/paste/remote loading, progress persistence timers, mode switching, keyboard shortcuts, overlay coordination, TOC, wake lock, service-worker registration | Expose persistence primitives; own `AppState` field shapes beyond wiring helpers |
| State | `src/utils/storage.js` | `AppState` singleton, defaults, normalizers, localStorage persistence (`settings`, `reader-state`, `rsvp`, legacy `progress`), `applySettingsToDOM` | Touch IndexedDB; render the reader |
| Library | `src/utils/library.js` (**new**) | `LibraryDB` and its v1→v3 schema, item metadata/payload split, progress patches | Touch DOM or `AppState` |
| File handles | `src/utils/fileHandles.js` (**to be created**) | `FileHandleDB` | Fall back silently; touch DOM |
| Bounds | `src/utils/html.js` (**new**) | The only sanitizer (`sanitizeHTML`, `sanitizeURL`, `escapeHTML`, `plainTextToHTML`) | Accept a mode that emits active content |
| Parsers | `src/parser/{epub,pdf,text}.js` | Bytes → chapter array; all output sanitized at the parser boundary | Touch `AppState`, DOM outside `document.createElement('template'/'div')` scratch nodes, storage |
| Modes | `src/modes/{rot,bionic,rsvp}.js` | Text presentation transforms (ROT, Bionic) and RSVP playback engine | Read `document.getElementById` of chrome controls (GAP); persist their own timers without a destroy path |
| UI shell | `src/ui/{overlay,settings}.js` (**to be replaced by `ui/index.js`**) | Overlay focus management, settings control sync | Persist settings directly (only `saveSettings()` at Apply) |
| Remote sources | `src/sources/{manager,providers}.js` | Search-URL building, direct URL fetch (CORS-limited) | Bypass the 100 MB and scheme checks |

UI contract for the replacement shell: `init(rootEl, { state, actions })` returns `destroy()`; see §7.

## 2. Service worker and PWA cache

### 2.1 Current state

- **Base:** cache `readrot-v15`; `APP_SHELL` lists `src/ai/keys.js`, `src/ai/slopify.js`,
  `src/modes/classic.js` and omits `src/ui/overlay.js`. Fetch handler is network-first for every GET and
  writes every successful response into the cache (`cache.put(event.request, copy)` for all requests).
- **Root:** cache `readrot-v16`; correct 23-entry shell; `RUNTIME_ASSETS` (pdf.js 3.11.174 `pdf.min.js`
  and `pdf.worker.min.js`, JSZip 3.10.1, epub.js 0.3.93) are precached with `Promise.allSettled` so a CDN
  outage cannot block install; fetch handler is app-shell/known-CDN only, cache-first with network
  fallback, navigations network-first with `index.html` fallback. `scripts/check.mjs` fails the build if
  any `'./…'` entry in the shell array does not exist on disk.

### 2.2 Frozen rules

1. **One cache version string** `readrot-vN`. Any change to `index.html`, `src/**`, `icons/**`, or
   `manifest.webmanifest` that changes behaviour requires a bump; unrelated docs/tests do not.
2. **Precache set** = `./`, `./index.html`, `./manifest.webmanifest`, every `icons/*` referenced by the
   manifest, and every local ES module reachable from `index.html`. No dead entries; a CI check keeps the
   list equal to the import graph (current `check.mjs` rule generalised from "file exists" to "exact set").
3. **Third-party libraries** stay in `RUNTIME_ASSETS`, precached best-effort (`allSettled`), and are only
   fetched from the exact URLs `index.html` loads, with `integrity` (SRI) and `crossorigin` in the markup.
   Never cache unbounded runtime traffic (today's base handler violates this — it caches every GET).
4. **Activation** deletes every cache key other than the current one — so old `readrot-v15/16` app shells
   go away — and must never touch IndexedDB or localStorage.
5. **Update model:** keep `skipWaiting()` + `clients.claim()` only while the shell is stateless across
   reloads (in-progress reading position is checkpointed to IndexedDB/localStorage before reload). If a
   later change adds in-memory-only state that a reload would lose, replace `skipWaiting` with an explicit
   "Update ready — reload" prompt owned by the UI shell.
6. **Registration** stays in the controller (`main.js`): skip on `file:` and when `serviceWorker` is absent;
   register lazily on `load`; failures are warnings, never fatal.
7. **Offline envelope:** after install, opening the app offline must render the shell, restore settings and
   progress, and list the library. Parsing an EPUB/PDF offline requires the RUNTIME_ASSETS that were
   available at install; `epub.js` falls back to JSZip when epub.js fails, and `pdf.js` fails closed with a
   user-facing "PDF support is unavailable" error when pdf.js did not load.
8. **Version coupling:** the library schema version (§6) and the SW cache version are independent. A schema
   upgrade must work with an app shell served from an older cache (i.e. never rely on SW bump to migrate).

**GAP (base):** dead shell entries (`ai/*`, `classic.js`) would make `cache.addAll` reject and block install of
the fixed shell until the whole request-set succeeds; root checkout already fixed this via v16. Follow-up:
adopt §2.2 rules 2–3 verbatim and add the exact-set CI check.

## 3. Parser contracts

All parsers are `async` and return a **BookResult** or throw a `ParserError`.

### 3.1 Shapes

```js
// BookResult
{
  chapters: Chapter[],           // >= 1 unless the parser throws
  toc: TocEntry[],               // may be []
  warnings?: number[],           // PDF: 1-based page numbers that were unreadable
}

// Chapter
{
  title: string,                 // never empty; readers escape it when injecting
  content: string,               // sanitized HTML fragment, safe to innerHTML
  originalContent: string,       // canonical HTML for mode re-rendering; === content at parse time
  href?: string,                 // logical location: EPUB spine href, `pdf://page/N`, `paste://virtual-chapter-1`
  pageNumber?: number,           // PDF only, 1-based
  isPdfPage?: boolean,           // PDF only
}

// TocEntry
{ label: string, chapterIndex: number, pageNumber?: number }
```

`main.js` normalizes every returned chapter into the 5-field shape (`title, content, originalContent, href,
pageNumber, isPdfPage`) and drops chapters whose content is blank. That normalization is the controller-side
acceptance check; parsers must tolerate it.

### 3.2 Entry points

- `parseEPUB(arrayBuffer, onProgress?, resources = [])` — `resources` is an in/out array of Blob URLs the
  caller must revoke via `clearResources()`. Strategy: epub.js first, JSZip fallback. The parser keeps its own
  staging array and only appends to the caller's array on success; object URLs from a failed strategy are
  revoked before the fallback or before throwing.
- `parsePDF(arrayBuffer, onProgress?)` — one chapter per page, outline titles when available, image fallback
  for pages without selectable text, `warnings` for pages that stayed empty or threw.
- `parseTextFormats(arrayBuffer, fileName)` — extension decides the path (`txt/log/csv/json/ini/yaml/yml`,
  `md/markdown`, `html/htm/xml/xhtml`, `rtf`, otherwise generic chunks). Every branch emits escaped or
  sanitized HTML; plain text never becomes markup.
- `onProgress(done, total)` is advisory: must be cheap, may be called with `total >= 1` even when items are
  skipped, and must not be called after the parser has settled a failure.

### 3.3 Error contract

```js
class ParserError extends Error {     // exported from src/parser/errors.js
  name = 'ParserError';
  code;                               // see codes below
  cause?: unknown;                    // original error, never user HTML
}
```

| Code | Meaning | User-facing message |
| --- | --- | --- |
| `EPUB_UNAVAILABLE` | epub.js and JSZip both unusable | "EPUB support is unavailable because its parser library did not load." |
| `EPUB_INVALID` | container.xml/opf missing or malformed, or zero readable chapters | "Could not open <name>. Try EPUB, PDF, or text." |
| `PDF_UNAVAILABLE` | `pdfjsLib` absent (offline first run) | "PDF support is unavailable because PDF.js did not load." |
| `PDF_INVALID` | `getDocument` rejects | same generic open message |
| `FORMAT_UNSUPPORTED` | controller rejects extension (today: `mobi/azw/azw3/fb2`) | message from controller's allowlist |
| `TOO_LARGE` | over the controller size cap | "Files larger than 250 MB are not supported." |

Rules: when epub.js fails *and* JSZip yields chapters, return the JSZip result and **do not** surface the
epub.js error (today's behaviour). When JSZip also fails, throw the JSZip `ParserError` (the actionable one),
not the epub.js error. Never return an empty `chapters` array; throw instead. Partial-success is expressed
only via `warnings`.

**Current behaviour to preserve:** PDF page failures never abort the document; EPUB per-spine-item failures
and unload failures are logged and skipped; PDF.js and stale-load races are resolved by `activeLoadId`
(controller revokes the parser's pending `resources` when a newer load started).

### 3.4 Fallback shapes and invariants

- **EPUB image resolution:** relative `img[src]` (query/hash stripped) → `joinPath(baseDir, src)` →
  epub.js archive blob or JSZip `file(fullPath)` / `file(safeDecodeURIComponent(fullPath))` → `URL.createObjectURL`.
  Absolute, `data:` and protocol URLs are not fetched. Failures are `console.warn` only.
- **EPUB titles:** TOC label (flattened `nav.toc`, `href` matched without fragment) → first `h1..h3` →
  `<title>` → filename stem → `Chapter N`; the book title itself is never used as a chapter title.
- **Text fallback for undecodable formats:** `mobi/azw/azw3/fb2` are rejected by the controller with
  `FORMAT_UNSUPPORTED` (the committed base's experimental branch and its `warning` field are retired).
  Unknown extensions fall through to generic chunking. `warning` on a BookResult is no longer part of the shape.
- **Sanitizer boundary:** parsers call `sanitizeHTML()` from `src/utils/html.js` on **every** HTML string
  before it enters `content` (EPUB is cleaned twice: once inert with `allowRelativeImages` so only relative
  image refs survive to the resolver, then again after blob rewriting). `originalContent` must be the same
  sanitized string. No parser may concatenate unescaped text into HTML (PDF lines are `escapeHTML`-ed;
  markdown runs on escaped text only).

### 3.5 Current-behaviour findings (documented, not bugs to fix in W0-B)

- **PDF paragraph reconstruction (root)** keeps hard `<br>` inside `<p>` (deliberate: ampersands like "M&M"
  must stay one line). Committed base instead regroups lines with a >14pt gap heuristic. Root is the
  contract; the base's heuristic is retired.
- **PDF "empty" detection (root)** treats content as missing whenever `reconstructPageText` returns `''`; the
  image fallback runs only for text-less pages. This resolved the base's false page warnings.
- **EPUB extraction** now also handles `parsererror`, `safeDecodeURIComponent`, and `book.destroy()` in a
  `finally` — contract: no leaked epub.js state across opens.
- **Text HTML path** (html/htm/xml/xhtml) maps the whole sanitized document to a **single** chapter and splits
  only to derive the title; this is existing behaviour and stays until the user requests multi-chapter HTML.
- `parseTextFormats` on a `.md` file keeps one chapter per heading run; titles stay `Section N`.

## 4. Library schema (`readrot-library`) and v3 upgrade for highlights

### 4.1 Versions in the wild

| DB version | Location | Stores | Shipped |
| --- | --- | --- | --- |
| v1 | — | single `items` store `{keyPath:'id'}`, full record incl. `blob`/`textContent` | historical (pre-W0-A) |
| v2 | root `src/utils/library.js`, uncommitted | `items` (payload: `id`, `blob?`, `textContent?`), `metadata` (keyPath `id`, index `lastReadAt`) | user's **local state today** — must be preserved |
| v3 | **this contract (proposed)** | v2 + `highlights`, `probe`, schema marker | next migration |

v2 upgrade path: `openLibraryDatabase()` opens `readrot-library` at version 2; `onupgradeneeded` creates
missing stores, and for `oldVersion < 2` runs `migrateV1Items(transaction)` which cursors `items` and
`metadataStore.put(toLibraryMetadata(record))`. Metadata excludes `HEAVY_FIELDS` (`blob`, `textContent`,
`arrayBuffer`, `chapters`, `content`, `originalContent`); paste items get derived `textLength`; reads merge
payload then metadata (metadata wins). `database.onversionchange = () => database.close()`.

**v1→v2 caveat (GAP):** `migrateV1Items` calls `metadataStore.put(...)` in a cursor's `onsuccess` on the same
`versionchange` transaction. Any `request.onerror` arriving before a `put` can abort the upgrade, leaving a
visited-but-not-migrated v1 DB. The v3 upgrader must therefore be written so a v1 DB is handled explicitly
(**re-derive metadata while upgrading v1→v3**), and v2→v3 must copy any still-missing metadata from `items`.

### 4.2 v3 schema

```
DB  readrot-library  @ version 3
 ├─ items       keyPath 'id'          { id, blob?, textContent? }                  (unchanged from v2)
 ├─ metadata    keyPath 'id'          { id, kind, title, …, chapter, scrollTop,     (unchanged from v2)
 │                                     rsvpIndex, lastReadAt, progressPercent? }
 │             idx lastReadAt (non-unique)                                         (unchanged)
 ├─ highlights  keyPath 'id'          see HighlightRecord                         (new)
 │             idx byBookId      ('bookId', 'createdAt')
 │             idx byBookChapter ('bookId', 'chapterIndex')
 └─ probe       keyPath 'id'          { id:'schema', version:3, createdAt }        (new)
```

`probe` lets a future version detect "DB exists but empty/partial" without relying on the ambiguity of
`onupgradeneeded` fresh-create vs upgrade. Backfill rule: if `probe` is absent and `items`/`metadata` are
empty, write `probe` only; if data exists but `probe` is absent, write `probe` after backfill.

### 4.3 `HighlightRecord`

```js
{
  id: string,                 // crypto.randomUUID() or `${bookId}::${startOffset}` fallback
  bookId: string,             // same id space as LibraryDB ids: `file::name::size::lastModified` | `paste::ts::r`
  chapterIndex: number,       // non-negative integer, index into BookResult.chapters
  chapterHref: string,        // Chapter.href at creation time; locator fallback if index drifts
  startOffset: number,        // character offset into plain text of Chapter.content
  endOffset: number,          // > startOffset
  quote: string,              // exact selected text (plain text), max 4000 chars
  prefix: string,             // up to 64 chars of plain text before the selection
  suffix: string,             // up to 64 chars after the selection
  color: 'yellow'|'green'|'blue'|'pink'|'purple'|null,  // presentation only
  note: string,               // '' if none; plain text, max 4000 chars
  createdAt: number,          // ms epoch
  updatedAt: number,          // ms epoch
  schema: 3,
}
```

Invariants: `quote`, `note`, `prefix`, `suffix` are **plain text** (never HTML); offsets are measured on
`textContent` of the sanitized chapter so a re-sanitize is stable; deleting the library item cascades to all
highlights for that `bookId` inside the same `readwrite` transaction (plus orphan sweep on open of the
Library view). A highlight whose anchor cannot be found again is surfaced as "orphaned" (not deleted
silently) with the stored `quote`/`prefix`/`suffix` used for a fuzzy re-search (security note in §5.4).

Storage footprint is small (a few KB per highlight); highlights do **not** live in `metadata` (keeps the
list query cheap, consistent with the v2 payload/metadata split).

### 4.4 Migration rules (v1, v2 → v3)

1. `open()` is the only place that opens the DB; each public method opens, uses, and closes (current v2
   pattern) so a `versionchange` from a second tab never blocks.
2. `onupgradeneeded(oldVersion)`:
   - 0 → 3: create `items`, `metadata`, `lastReadAt` index, `highlights` + both indexes, `probe`.
   - 1 → 3: create `metadata`, indexes, `highlights`, `probe`; cursor `items` and `metadataStore.put(toLibraryMetadata(record))`
     for each; write `probe`.
   - 2 → 3: create `highlights`, indexes, `probe`; for every `items` key without `metadata`, put derived
     metadata; write `probe`.
   - Each put is guarded (`request.onerror = () => {}` with a per-record skip) so one bad record cannot abort
     the upgrade; a successful-but-empty `metadata` for a v1 DB is treated as "needs re-derivation" on next open.
3. **Never delete or rewrite `items`/`metadata` rows** during v2→v3. A downgraded app (old SW cache serving
   v16 shell) sees a DB at version 3: `open(name, 2)` fails with `VersionError`; clients must catch that and
   show "History was upgraded by a newer Reader version; reload to update" — never fall back to wiping stores.
4. `deleteBook(id)` deletes `items[id]`, `metadata[id]` and every `highlights` row with `byBookId` == id in
   one `readwrite` transaction over all three stores.
5. Migration is idempotent: re-running the upgrader on an already-migrated DB is a no-op because every store
   is created by presence check and every metadata `put` is keyed.

### 4.5 `LibraryDB` public API (frozen)

`src/utils/library.js` exports one object plus pure helpers. All methods are `async`; all return `null`/
`false`/`[]` on *not found*, and **throw** on storage failure (IndexedDB unavailable, quota, aborted txn),
except where noted.

```js
export const LibraryDB = {
  open(): Promise<IDBDatabase>,                    // opens v3, migrates, sets onversionchange close
  listBooks(): Promise<BookSummary[]>,             // metadata store, sorted lastReadAt desc
  getBook(id): Promise<BookRecord|null>,           // merge(payload, metadata); metadata wins
  saveBook(book): Promise<BookRecord>,             // put metadata; put payload only if blob/textContent present
  deleteBook(id): Promise<boolean>,                // cascades highlights (§4.4.5)
  listHighlights(bookId): Promise<HighlightRecord[]>,
  saveHighlight(highlight): Promise<HighlightRecord>, // validates + normalizes; upserts by id
  deleteHighlight(id): Promise<boolean>,
};

// Retained compatibility aliases (current v2 names keep working):
export const get = getLibraryItem, list = getLibraryItems, put = putLibraryItem,
  remove = deleteLibraryItem, clear = clearLibraryItems,
  updateLibraryProgress = updateProgress, deleteLibraryItem;
export const updateProgress, clearLibraryItems, makeFileId, makePasteId;   // progress + id helpers
export { toLibraryMetadata, toLibraryPayload, mergeLibraryRecord, normalizeProgressPatch };
export const LIBRARY_DB_NAME, LIBRARY_DB_VERSION = 3, LIBRARY_CONTENT_STORE, LIBRARY_METADATA_STORE,
  LIBRARY_HIGHLIGHTS_STORE = 'highlights';
```

`updateProgress(id, {chapter, scrollTop, rsvpIndex, lastReadAt, progressPercent})`: patch is normalized
(`normalizeProgressPatch`), `lastReadAt` defaults to `Date.now()`, unknown fields dropped, no-op (`null`)
when the book is missing. This replaces the controller's `persistLibraryProgress` internals unchanged.

`clearLibraryItems()` (Clear All History) clears `items`, `metadata`, **and** `highlights` — user text and
anchors to it are removed together.

`saveBook` accepts the controller's current record shape verbatim so the follow-up is a call-site rename:

```js
// file item
{ id: 'file::Book.epub::2048::1234', kind: 'file', title, fileName, fileId, mimeType, format, size,
  lastModified, blob, chapter, scrollTop, rsvpIndex, lastReadAt }
// paste item
{ id: 'paste::1234::i', kind: 'paste', title, textContent, chapter, scrollTop, rsvpIndex, lastReadAt }
```

### 4.6 `FileHandleDB` (new module `src/utils/fileHandles.js`)

A separate DB, so `LibraryDB` versioning never couples to handle availability.

```
DB  readrot-file-handles  @ version 1
 └─ handles  keyPath 'key'    { key, handle, name, mimeType, size, lastModified, createdAt }
```

- `key` is the same id space as `LibraryDB` (`file::name::size::lastModified`). Store handles only for items
  that are also in the library, so "Delete" can revoke both.
- Handles require the File System Access API and user activation; on browsers without it the module is a
  no-op (`open()` resolves `null`, list returns `[]`).

```js
export const FileHandleDB = {
  open(): Promise<IDBDatabase|null>,
  getHandle(key): Promise<FileSystemFileHandle|null>,
  saveHandle(key, handle, meta?): Promise<boolean>,   // validates handle.kind === 'file'
  deleteHandle(key): Promise<boolean>,
  // retained convenience:
  listHandles(): Promise<HandleRecord[]>,
};
```

Behaviour: saving a handle never opens the file; opening a stored handle re-verifies permissions with
`queryPermission({mode:'read'})` and only then `requestPermission()` on an explicit user action. The
returned file must be re-checked against `size`/`lastModified`; a mismatch falls back to the v2 `blob`
payload and, if that is missing, asks the user to re-pick the file. Deleting a book deletes its handle in the
same flow (best effort, logged). Handles are device/browser-bound and are **not** a sync mechanism — no
backend exists.

## 5. Fail-closed bounds on rendered HTML (sanitizer boundary)

### 5.1 Boundary definition

Untrusted HTML (EPUB XHTML, HTML/XML files, XHTML pasted via remote URL) is untrusted at all times. The only
place it may become DOM is `src/utils/html.js#sanitizeHTML`. Everything downstream (`getChapterHTML`,
ROT, Bionic, RSVP `stripHTML`, library title rendering) may assume the string came from this function.

### 5.2 Rules (frozen)

1. **Allowlist**, not denylist: element allowlist and per-element attribute allowlist (`html.js` sets) plus
   `aria-*`, `id`, `title`, `lang`, `xml:lang`, `dir`. Disallowed structural elements are unwrapped to their
   children; disallowed content-bearing elements (`script`, `style`, `iframe`, `svg`, `math`, `form`,
   `template`, `object`, `embed`, `base`, `meta`, `link`, …) are dropped with their content.
2. Every attribute starting with `on` is removed before any other check. `href`/`cite` pass `sanitizeURL`
   (`javascript:`, `vbscript:`, `data:`, `file:` rejected; control characters and whitespace stripped before
   scheme detection). Remote `http(s)` links get `target=_blank rel="noopener noreferrer"`.
3. **Images** use a separate policy: `blob:` from this origin (allowed for parser-produced object URLs),
   `data:image/(png|jpeg|webp|avif|gif);base64` (PDF scans), relative only during the parser's inert pre-pass,
   remote never (`img-src 'self' blob: data:` CSP agrees). Images get `loading=lazy decoding=async
   referrerpolicy=no-referrer`. `data:image/svg+xml` is rejected (SVG script surface).
4. Numeric attributes (`width/height/colspan/rowspan/span/start/value`) accept only `-?\d{1,6}`; `id` must
   match `^[^\s"'<>`=]{1,128}$`; other text attributes are truncated to 2048 chars. `dir` and table `scope`
   are enum-checked.
5. **Fail closed:** if `document` is unavailable the sanitizer throws rather than returning input; if a future
   parser is added it must call the sanitizer or the parser must be rejected in review. No `innerHTML =` of a
   parser-produced string is allowed outside `html.js` scratch templates. Plain text always goes through
   `escapeHTML`/`plainTextToHTML`.
6. **RSVP/Bionic/ROT** transforms operate on already-sanitized chapter HTML and write to scratch
   `document.createElement('div')`; they must not introduce attributes/URLs, and ROT is hard-gated to ROT mode
   (`AppState.rot.active` forced false otherwise). RSVP `stripHTML` may only run on sanitized content.
7. **CSP** stays as in root `index.html`: `default-src 'self'; script-src 'self' + pinned CDNs; worker-src
   'self' blob: cdnjs; object-src 'none'; base-uri 'none'; form-action 'none'`. New features must not loosen it.
   Any new CDN host must be added to the CSP, `RUNTIME_ASSETS`, and SRI in the markup together.

### 5.3 Defensive findings to close (no exploit detail provided)

- **F1 (root, orthogonal to sanitizer):** the EPUB blob-URL pass sets `img.src` from archive-relative paths.
  Non-image members (e.g. an `.html` or `.js` file in the ZIP) can become `blob:` image sources.
  Requirement: restrict resolution to image media types (by extension and/or archive MIME) and keep
  `allowBlobImages` scoped to that pass.
- **F2:** `sanitizeURL` allows `blob:` only when the caller opts in; ensure the final (post-resolve) sanitize
  never re-enables `allowRelativeImages`.
- **F3:** parser error `cause`/messages must not embed raw user markup or full archive paths into user-facing
  text (paths are acceptable in `console.warn` only).
- **F4:** stored `title` strings from files (`file.name`, pasted title) are user
  input rendered in the library list; they must always go through `escapeHTML`/`textContent` (current root
  uses `textContent` for the title and `escapeHTML` for badges — keep).

## 6. Local state: `src/utils/storage.js` and `AppState`

### 6.1 localStorage keys (frozen)

| Key | Shape | Notes |
| --- | --- | --- |
| `readrot-settings` | `DEFAULT_SETTINGS` shape, normalized | unknown keys dropped, every value bounded (§6.2) |
| `readrot-reader-state` | `{version:2, currentChapter, currentBookId, scrollTopByBook: {[bookId]: {[chapter]:top}}}` | v1 global `scrollTopByChapter` migrated only when a book id exists |
| `readrot-rsvp` | `{wpm, index}` | wpm 100–800, index ≥ 0 |
| `readrot-progress` | `{fileName, chapter, wordIndex, scrollTop, savedAt}` | legacy single-book fallback, read only when no library item |
| `readrot-history` | legacy array | **deleted** by `initStorage()`; never read by app logic |
| `readrot-ai-provider`, `readrot-key-*` | legacy AI keys | removed with AI (§8); `initStorage` may delete them |

Writes are best-effort: `writeStoredJson` returns `false` on quota/private-mode failure instead of throwing.
`initStorage()` tolerates corrupt JSON (`safeParseStoredJson`) and always applies normalized settings to the DOM.

### 6.2 Settings (normalizeSettings bounds)

`fontSize 12–72`, `lineHeight 1.2–2.8`, `theme ∈ {dark, light}`, `fontFamily ∈ {Lora, Georgia, Times New
Roman, system-ui, JetBrains Mono}`, `fontColor/accentColor/readerBg` `#RRGGBB` (readerBg default depends on
theme), `readingWidth 460–1100`, `letterSpacing -0.5–3`, `paragraphSpacing 0.3–2.5`,
`traversalMode ∈ {scroll, ltr, rtl}`, `chapterMode ∈ {divided, continuous}`, booleans `hideToolbar`,
`keepAwake`, `historyEnabled`, weights `100–900` (`boldWeight`, `bionicWeight`). CSS custom properties are set
only from these normalized values. Note: root `applySettingsToDOM` emits `--accent-base`, the base emitted
`--accent`; the follow-up must keep whichever `index.html` uses and document the alias.

### 6.3 Progress helpers (retained)

- `setChapterScroll(chapterIndex, scrollTop, bookId = getActiveBookId())` → `boolean`
- `getChapterScroll(chapterIndex, bookId = getActiveBookId())` → `number` (0 when unknown)
- `saveReaderState()`, `saveProgress(fileName, chapter, wordIndex, scrollTop)`, `restoreProgress(fileName)`
- `getActiveBookId(book = AppState.book)` → `book.libraryId || book.fileId || book.id` (trimmed ≤1000 chars,
  prototype names rejected)
- `clearResources()` revokes every Blob URL in `AppState.resources`.
- Ownership: `saveReaderState/saveProgress` calls stay in the controller (`flushReaderProgress`,
  `saveRsvpState` debounced in RSVP). Duplicate writers are forbidden.

### 6.4 `AppState` notes

`AppState.ai` is removed (§8). `AppState.history` is removed (base). `AppState.resources` is runtime-only and
never persisted. Canvas/Blob URLs never go to localStorage.

## 7. Mode and UI lifecycle

### 7.1 Modes

| Mode | Export | Lifetime |
| --- | --- | --- |
| ROT | `initROTMode(onApply, onRestore)`, `applyROTTransforms(html, intensity, transforms)` | pure transform + controls binding |
| Bionic | `applyBionicFormatting(html)` | pure transform |
| RSVP | `initRSVPMode(text)`, `pauseRSVP()`, `togglePlayPause()`, `skipForward/Backward(n)`, `increase/decreaseWPM(step)` | module-level singleton `RSVPEngine` with debounced persistence and a `pagehide`/`visibilitychange` flush |

Frozen mode contract (the shape the follow-up guard `modes/` will land):

```js
// each mode module exports one factory
export function mount(container, chapter, state) -> { destroy(): void }
export function unmount(handle) -> void          // equivalent, frozen for symmetry
```

`container` is the DOM element owned by the UI shell; `chapter` is the frozen Chapter shape (§3.1) for the
current chapter (or the joined text in continuous chapter mode — resolved by the controller before mounting);
`state` is the read-only view `{ mode, settings, rsvp:{wpm,index}, rot:{intensity,transforms} }`. `mount`
must not read `document.getElementById` for chrome controls and must not persist; it reports user intent
through the controller-owned actions (§7.3). `destroy()` cancels timers, removes listeners, and leaves the
container empty. `unmount(handle)` calls `handle.destroy()` and is idempotent.

**GAP:** current `rsvp.js`/`rot.js` bind and mutate chrome elements (`#rsvp-play`, `#rsvp-wpm`, `#rot-*`)
directly, use module-level `initialized`/`controlsBound` flags and a singleton engine with no destroy path,
and RSVP persists via `saveRsvpState` on its own timers. These violate the mount contract and must be routed
through `init(rootEl, {state, actions})` in the follow-up (RSVP persistence becomes an `actions.onRsvpProgress`
callback with debounce owned by the shell).

### 7.2 Reader UI shell (frozen)

```js
export function init(rootEl, { state, actions }) -> { destroy(): void }
```

- `rootEl`: element the shell may own (today `<main id="main">`). The shell must not query outside `rootEl`
  except `document.body` for the theme classes already set by `applySettingsToDOM`.
- `state`: the `AppState` view (settings, book, chapters, currentChapter, mode, progress) — read-only.
- `actions` (controller-provided, **the only way the shell changes app state**):

```js
{
  openFile(file), openPastedText(text, title), openRemoteUrl(url),
  openBookFromLibrary(id), deleteBook(id), clearLibrary(),
  goToChapter(index), setMode(mode), setTraversal(mode), setChapterMode(mode),
  setSetting(field, value), applySettings(), resetStyle(), toggleFullscreen(), toggleToolbar(),
  rsvp: { toggle(), skip(n), setWpm(n) },
  rot: { apply(), restore(), setIntensity(n), toggleTransform(key) },
  reportProgress(),                      // controller persists; shell debounces
  saveHighlight(highlight), deleteHighlight(id),
}
```

- `destroy()` removes all listeners, timers, observers and overlays it created and leaves `rootEl` intact for
  a new `init`. No globals left behind.
- **GAP:** today `main.js` binds all of this with module-level state and element ids; `settings.js` keeps a
  module-level `settingsDirty`; `overlay.js` keeps `activeOverlay`/`initialized`. The follow-up moves them
  behind the shell so `init` can be called twice in tests without cross-talk.

### 7.3 Action/controller ownership

Controller = `main.js` (later: `app/controller.js`). It owns `AppState` writes, `activeLoadId` race control,
`clearResources()`, `saveReaderState()`, `saveProgress()`, `LibraryDB.saveBook/updateProgress`, wake lock,
service-worker registration, and keyboard shortcuts. The shell owns DOM only. Parsers never see either.

### 7.4 Overlay and settings helpers

`ui/overlay.js` (`showOverlay`, `hideOverlay`, `hideAllOverlays`, `initOverlayAccessibility`) stays as a
focus-trap utility until folded into the shell; it must be explicitly destroyed by its caller. `ui/settings.js`
keeps its `SETTING_CONTROLS` mapping (id → `AppState.settings` field → parser → callback) but become part of
`init()`.

## 8. Key management (frozen, currently unused)

`src/ai/keys.js` is still in the committed base but is not imported by `main.js`; `main.js` (base) still
imports `handleSlopify` and reads `readrot-ai-provider`; the root checkout deleted `src/ai/*`.

Frozen shape for any future AI-adjacent feature and for safe removal:

```js
export const KeyManager = {
  get(provider) -> string|null,        // sessionStorage first, then localStorage
  save(provider, key, persist = false) -> void,   // persist=false clears the localStorage copy
  clear(provider) -> void,             // both stores  (base name: remove)
  hasKey(provider) -> boolean,
};
export function clearAllKeys(providers = ['gemini','openai','openrouter']) -> void;
```

Rules: keys live only in browser storage; `save` with `persist=false` must not leave a localStorage copy;
`get` must never return a key whose provider is not in the allowlist; keys are never logged, never put in
`AppState`, never in IndexedDB; the PWA cache never includes a keys module. `readrot-key-*` and
`readrot-ai-provider` are removed on `initStorage()` migration when they exist.

## 9. AI feature removal — explicit reconciliation

| Area | Committed base (`readrot-v15`) | Root checkout (v16) | Required end state |
| --- | --- | --- | --- |
| Modules | `src/ai/keys.js` (`KeyManager`, `removeAllKeys`), `src/ai/slopify.js` (`tokenEstimate`, `handleSlopify` — alert stub) | deleted | deleted |
| `main.js` | `import { handleSlopify }`, `#ai-btn` change handler, `AppState.ai.provider` from localStorage | absent | absent |
| `AppState` | `ai: { provider, geminiKey, openaiKey, loading, activeFeature }` | absent | absent |
| `index.html` | `<select id="ai-btn">` + "Slopify" option | absent | absent |
| Service worker | caches `src/ai/*` | not cached (v16) | not cached |
| README | "API keys (Gemini/OpenAI/OpenRouter) are stored in browser storage only" | (README modified; verify the line is gone) | remove/replace the API-key note; note that AI features were removed (see this contract) |
| Storage | `readrot-ai-provider`, `readrot-key-*` may exist on users' devices | not read | `initStorage()` deletes them |
| `KeyManager` contract | exists in base | absent | keep the §8 contract frozen until the user asks for AI features back |

**Reconciliation rule:** the user's request defines the app as zero-backend and does not ask for AI. The
removal is therefore accepted, but any reintroduction (or a decision to keep a dead `keys.js`) must be an
explicit user decision recorded in this document, and must follow §8 + §5.7 (CSP/CDN/SRI) plus a privacy
note (keys are third-party credentials; no backend means the browser calls the provider directly).

## 10. Open decisions (require the user's word)

1. **Highlights anchoring** — character offsets on sanitized `textContent` (cheap, drift on re-parse) vs.
   quote + prefix/suffix fuzzy matching (robust, slower). Contract currently stores both; renderer may use
   either.
2. **HTML/XML files** — keep single-chapter (§3.5) or split on headings like EPUB.
3. **SW update UX** — keep auto-`skipWaiting` or switch to "reload to update" prompt.
4. **KeyManager** — keep frozen contract or delete `keys.js` entirely.
5. **`MOBI/AZW/FB2`** — keep controller rejection or restore experimental text fallback.
6. **File handles** — which browsers to support (Chromium-only File System Access vs. blob-only fallback).

## 11. Checklist for the follow-up implementation

- [ ] SW: bump cache on behaviour change; exact-set shell check; no caching of unbounded runtime requests.
- [ ] Parsers: export `ParserError`, never return empty `chapters`, keep JSZip-over-epub.js precedence.
- [ ] Library: bump `LIBRARY_DB_VERSION` to 3, add `highlights`/`probe`, v1→v3 and v2→v3 branches (no abort),
      cascade delete, keep v2 aliases, tests for every migration path and for `VersionError` handling.
- [ ] File handles: new module + tests using an injected fake IDB.
- [ ] UI/modes: `init(rootEl, {state, actions})`; `mount/unmount` for each mode; no globals in modules.
- [ ] AI: confirm all §9 rows; `initStorage()` deletes legacy AI keys.
- [ ] Docs: update README "Notes" to match §9.
