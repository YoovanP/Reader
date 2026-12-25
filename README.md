# ReadRot

ReadRot is a client-side reading app for PDF, EPUB, pasted text, and text-like formats.

It runs fully in the browser with no backend.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/YoovanP/Reader)

## What it does

- Upload and read: PDF, EPUB, TXT, MD, HTML, XML, JSON, CSV, RTF, and more
- Add content from one Upload menu: open a file, paste text, or search book sources
- Reading modes: Classic, Bionic, Speed (RSVP), ROT, and local Read-Aloud TTS
- Reader controls: typography, colors, width, spacing, traversal, chapter mode
- Highlights: select text in the reader, attach notes and colors, export to Markdown
- Local History: reopen uploaded files and pasted text from IndexedDB with last read position restored
- Local Backup/Restore: export and import your library, settings, and highlights as JSON (`schemaVersion: 1`)
- Mobile-friendly UI with collapsible contents, floating chapter navigation, custom themed scrollbars, and optional screen wake lock
- PWA support for installing ReadRot on mobile/desktop, with offline boot via Service Worker
- Keyboard shortcuts for playback and navigation

## Run locally

Install the development dependency and start the static server:

```sh
npm install
npm run dev
```

Then open `http://localhost:8080`.

VS Code Live Server also works because the app has no build step.

## Scripts

| Script | Command | Description |
| --- | --- | --- |
| `dev` | `http-server -c-1 -p 8080` | Start the local development server on port 8080 |
| `start` | `http-server -c-1 -p 8080` | Same as `dev`; production-style static serving |
| `lint` | `eslint .` | Lint all JavaScript files |
| `format` | `prettier --write .` | Format all files with Prettier |
| `check` | `node scripts/check.mjs && npm test` | Verify imports, service-worker shell paths, and run all tests |
| `test` | `node --test "test/*.test.mjs" && npm run test:unit` | Run Node test runner suites and Vitest unit tests |
| `test:unit` | `vitest run` | Run Vitest unit tests in `tests/unit/` |
| `test:e2e` | `playwright test` | Run Playwright end-to-end tests in `tests/e2e/` (serves on `127.0.0.1:4173`) |

## Validate changes

```sh
npm run check
```

This checks every JavaScript file, verifies local imports and service-worker shell paths, and runs the unit tests.

For end-to-end tests:

```sh
npx playwright install chromium   # first time only
npm run test:e2e
```

## Reading modes

- **Classic** — the default paginated/scrollable reader with full typography control
- **Bionic** — emphasizes the leading letters of each word (`<strong class="bionic-focus">`) to guide eye fixation
- **Speed (RSVP)** — rapid serial visual presentation, one word at a time with adjustable WPM (100–800)
- **ROT** — "Terminal Brainrot" mode that applies humorous text transforms (Skibidi, Emoji, CAPS, Abbrevs, Sign-offs, Glitch) at adjustable intensity
- **Read-Aloud TTS** — local Web Speech API voices with 0.75x–2.0x rate control; no network required

Switch modes at any time using the mode switcher in the toolbar. Progress is preserved per mode.

## Highlights and Markdown export

Select any text in the reader to highlight it. Highlights support:

- Four colors: yellow, green, blue, pink
- Plain-text notes (up to 2,000 characters)
- Jump-to-highlight navigation from the sidebar
- Markdown export: download all highlights for the current book as a `.md` file, grouped by chapter with quotes and notes

Highlights are stored in IndexedDB alongside your library and persist across sessions.

## Local Backup and Restore

Export your entire library — settings, reading progress, book payloads, and highlights — as a single JSON file (`schemaVersion: 1`). File payloads are base64-encoded with their MIME type. Restore on any browser to pick up where you left off.

File handles and API keys are device-local and are never included in backups.

## AI features (BYOK)

ReadRot supports optional AI-powered chapter rewriting ("slopify") via your own API keys. Supported providers: **Gemini**, **OpenAI**, and **OpenRouter**.

### Privacy notes

- API keys are stored **browser-local only**, using the `readrot-key-` prefix in `localStorage` (persisted) or `sessionStorage` (tab-only). Session keys take precedence over persisted keys.
- Keys are **excluded from backups, logs, and `AppState`** — they never leave your browser except as described below.
- A key is sent **only** when you explicitly start a streaming rewrite, and it goes **directly from your browser to the chosen provider** (over HTTPS, in request headers — never in URLs or bodies).
- The **selected chapter text** is sent alongside the key to perform the rewrite. No other data is transmitted.
- No proxy, no backend, no telemetry. The request goes straight from your browser to the provider's API.

## Book sources

### Built-in public-domain sources

- **Project Gutenberg** via the [Gutendex](https://gutendex.com) JSON catalog
- **Standard Ebooks** via its OPDS catalog

Both link to the official public catalogs. Catalog fetches are bounded by timeout and size caps. If a catalog is unreachable or blocks browser requests (CORS), a readable message is shown and manual file import remains available.

### Custom OPDS endpoints

You can add your own HTTPS OPDS catalog endpoints. Custom sources are saved in `localStorage` under `readrot-source-custom-v1`.

- URLs must be HTTPS without embedded credentials
- Requests use `credentials: 'omit'` — saved cookies and HTTP auth are never sent
- CORS caveat: the catalog server must allow cross-origin browser requests; otherwise a readable error is shown
- `401` responses display a membership/sign-in message

## Project structure

```text
index.html                  Entry page (DOM contract, CSP, CDN script tags)
manifest.webmanifest        PWA manifest
service-worker.js           Offline shell caching (readrot-v20)
playwright.config.js        Playwright E2E configuration
vitest.config.js            Vitest unit test configuration
eslint.config.js            ESLint flat config
scripts/
  check.mjs                 Import graph and SW shell path verifier
icons/
  readrot.svg
  readrot-192.png
  readrot-512.png
  apple-touch-icon.png
styles/
  tokens.css                CSS custom properties (colors, spacing)
  layout.css                App shell and responsive layout
  modes.css                 Mode-specific styles (RSVP, ROT, bionic)
src/
  main.js                   Bootstrap: state, controller coordination, mode transitions
  ai/
    keys.js                 BYOK key storage (readrot-key- prefix, session before local)
    slopify.js              Streaming rewrite requests for Gemini/OpenAI/OpenRouter
  modes/
    classic.js              Classic reader: layout, traversal, sanitizer gate
    bionic.js               Bionic emphasis transform (delegates to classic)
    rsvp.js                 RSVP speed reader engine and view
    rot.js                  ROT text transforms and control strip
    tts.js                  Local Web Speech read-aloud
  parser/
    epub.js                 EPUB parsing (epub.js first, then JSZip fallback)
    pdf.js                  PDF parsing (one navigable location per page)
    text.js                 TXT/MD/RTF/HTML import and sanitization
    errors.js               Stable error codes for import failures
  sources/
    providers.js            Built-in source definitions (Gutenberg, Standard Ebooks)
    manager.js              Catalog search, custom OPDS sources, direct URL fetch
  ui/
    dom.js                  Shared DOM helpers
    overlay.js              Accessible overlay/dialog helpers
    inline-confirm.js       Inline confirmation prompts
    settings.js             Settings drawer controller
    library.js              History overlay controller
    toolbar.js              Toolbar, TOC, fullscreen, shortcuts
    upload.js               File/paste/drop/search entry points
    highlights.js           Selection popover, sidebar, persistence, Markdown export
  utils/
    html.js                 HTML sanitizer and URL safety policy
    storage.js              Public entry: LibraryDB, FileHandleDB, AppState, settings
    library.js              Shared library implementation (IndexedDB schema v3)
    backup.js               Local backup export/import (schemaVersion: 1)
docs/
  contracts.md              Wave 2 implementation contracts
test/
  html.test.mjs             Node test runner: HTML sanitizer
  library.test.mjs          Node test runner: library storage
  pdf.test.mjs              Node test runner: PDF parser
  source-manager.test.mjs   Node test runner: source manager
  storage.test.mjs          Node test runner: storage helpers
  fixtures/
    two-chapter.md          Markdown fixture for parser tests
tests/
  e2e/
    reader.spec.js          Playwright E2E: import, sanitize, modes, highlights, offline
  fixtures/
    simple.txt              Plain text fixture (3 chapters)
    sanitizer-input.html    XSS sanitization fixture
    sample.epub             Two-chapter EPUB with readable text
    epub-image.epub         EPUB with inline image (blob:/data: src)
    epub-image-only.epub    EPUB with image-only chapter
    epub-invalid.epub       Invalid EPUB for error handling
  unit/
    _dom.js                 DOM test harness
    backup.test.js          Backup export/import tests
    bionic.test.js          Bionic transform tests
    highlights.test.js      Highlights controller tests
    keys.test.js            API key storage tests
    library-controller.test.mjs  Library UI controller tests
    parser.test.js          Parser tests
    rot.test.js             ROT transform tests
    search-hub.test.mjs     Search hub tests
    slopify.test.js         AI streaming tests
    sources.test.js         Book source tests
    tts.test.js             TTS tests
    ui-controllers.test.mjs UI controller tests
```

## Deploy to Cloudflare Pages

### One-click

Use the Deploy to Cloudflare button above.

### Manual

1. Go to Cloudflare Dashboard -> Workers & Pages -> Create -> Pages -> Connect to Git.
2. Select this repository.
3. Configure build:
   - Framework preset: **None**
   - Build command: *(leave empty)*
   - Build output directory: `.`
4. Deploy.

No build step is required — the app is served as static files with native ES modules.

## Notes

- History is local-only and stored in IndexedDB. It can be disabled in Settings.
- Imported HTML is sanitized through a strict allowlist (elements, attributes, URL schemes); pasted and PDF-extracted text is escaped before rendering.
- EPUB parsing uses robust fallback logic (epub.js first, then JSZip) for compatibility across different EPUB files. Relative archive images are resolved to `blob:` URLs.
- PDFs are parsed one page at a time, preserve outline labels when available, and fall back to a readable page image for scanned pages without selectable text.
- The Service Worker precaches the app shell for offline boot. CDN parser libraries (PDF.js, JSZip, epub.js, DOMPurify) are cached on a best-effort basis.
- Local file imports are limited to 250 MB. MOBI, AZW, AZW3, and FB2 are not supported — convert to EPUB first.
