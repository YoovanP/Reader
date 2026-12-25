import { expect, test } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');

const FIXTURES = {
  simpleTxt: path.join(FIXTURES_DIR, 'simple.txt'),
  sanitizerHtml: path.join(FIXTURES_DIR, 'sanitizer-input.html'),
  sampleEpub: path.join(FIXTURES_DIR, 'sample.epub'),
  epubImage: path.join(FIXTURES_DIR, 'epub-image.epub'),
  epubImageOnly: path.join(FIXTURES_DIR, 'epub-image-only.epub'),
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Collects uncaught page errors for the duration of a test. Any entry left in
 * the array at assertion time fails the test.
 */
function trackPageErrors(page) {
  const errors = [];
  page.on('pageerror', (error) => {
    errors.push(error.message);
  });
  return errors;
}

/** Uploads a local fixture through the hidden file input. */
async function uploadFixture(page, fixturePath) {
  await page.setInputFiles('#upload-btn', fixturePath);
}

/**
 * Waits until the classic reader has rendered chapter content. The final
 * Wave 2 bootstrap mounts chapters as `#chapter-panel-<index>` sections
 * inside `#classic-reader`.
 */
async function waitForClassicContent(page, timeout = 15_000) {
  await page.waitForSelector('#classic-reader .chapter-section, #classic-reader [data-chapter-index]', {
    timeout,
  });
}

/** Returns the visible text of the classic reader. */
async function classicReaderText(page) {
  return (await page.locator('#classic-reader').textContent()) || '';
}

/**
 * Selects a text range inside the classic reader by walking text nodes.
 * Returns the selected quote string.
 */
async function selectTextInReader(page, searchText) {
  const selected = await page.evaluate((needle) => {
    const root = document.getElementById('classic-reader');
    if (!root) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const index = (node.nodeValue || '').indexOf(needle);
      if (index !== -1) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + needle.length);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        // Dispatch mouseup so the highlights controller captures the selection.
        root.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return needle;
      }
      node = walker.nextNode();
    }
    return null;
  }, searchText);
  return selected;
}

// ---------------------------------------------------------------------------
// Test configuration
// ---------------------------------------------------------------------------

test.beforeEach(async ({ page }) => {
  // Fail fast on any uncaught exception during page load.
  page.on('pageerror', (error) => {
    throw new Error(`Uncaught page error: ${error.message}`);
  });
});

// ---------------------------------------------------------------------------
// 1. Upload simple.txt and verify readable content renders
// ---------------------------------------------------------------------------

test.describe('text import', () => {
  test('uploads simple.txt and renders readable content in #classic-reader', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto('/');

    await uploadFixture(page, FIXTURES.simpleTxt);
    await waitForClassicContent(page);

    const text = await classicReaderText(page);
    expect(text).toContain('The Quiet Shelf');
    expect(text).toContain('Chapter One: Morning');
    expect(text).toContain('The lamp was still warm');
    expect(text).toContain('Chapter Three: Evening');

    // Chapter panels follow the contract: #chapter-panel-<index> sections.
    const panels = page.locator('#classic-reader [id^="chapter-panel-"]');
    await expect(panels.first()).toBeAttached();

    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. Upload sanitizer-input.html and verify XSS payloads are inert
// ---------------------------------------------------------------------------

test.describe('HTML sanitization', () => {
  test('uploads sanitizer-input.html and verifies XSS payloads are inert', async ({ page }) => {
    const errors = trackPageErrors(page);
    const dialogs = [];
    page.on('dialog', (dialog) => {
      dialogs.push(dialog.message());
      dialog.dismiss();
    });

    // Flag any script execution attempt before app scripts run.
    await page.addInitScript(() => {
      window.__xssExecuted = false;
      const originalAlert = window.alert;
      window.alert = (...args) => {
        window.__xssExecuted = true;
        return originalAlert.apply(window, args);
      };
      document.addEventListener(
        'DOMContentLoaded',
        () => {
          // Catch inline event handler execution.
          document.querySelectorAll('[onerror],[onclick],[onload]').forEach((el) => {
            el.addEventListener('error', () => {
              window.__xssExecuted = true;
            });
            el.addEventListener('click', () => {
              window.__xssExecuted = true;
            });
          });
        },
        { once: true },
      );
    });

    await page.goto('/');
    await uploadFixture(page, FIXTURES.sanitizerHtml);
    await waitForClassicContent(page);

    const reader = page.locator('#classic-reader');

    // Readable text survives sanitization.
    const text = await classicReaderText(page);
    expect(text).toContain('The Quiet Shelf');
    expect(text).toContain('Readable text survives import');
    expect(text).toContain('The last page was still waiting');

    // No script elements rendered.
    await expect(reader.locator('script')).toHaveCount(0);

    // No iframe elements rendered (DROP_CONTENT_ELEMENTS).
    await expect(reader.locator('iframe')).toHaveCount(0);

    // No svg elements rendered.
    await expect(reader.locator('svg')).toHaveCount(0);

    // No object/embed elements rendered.
    await expect(reader.locator('object, embed')).toHaveCount(0);

    // No inline event handler attributes survive.
    const eventHandlerAttrs = await reader.evaluate((root) => {
      const found = [];
      for (const el of root.querySelectorAll('*')) {
        for (const attr of el.attributes) {
          if (attr.name.startsWith('on')) {
            found.push(`${el.tagName}[${attr.name}]`);
          }
        }
      }
      return found;
    });
    expect(eventHandlerAttrs).toEqual([]);

    // No inline style attributes survive.
    const styleAttrs = await reader.evaluate((root) => {
      const found = [];
      for (const el of root.querySelectorAll('*')) {
        if (el.hasAttribute('style')) {
          found.push(el.tagName);
        }
      }
      return found;
    });
    expect(styleAttrs).toEqual([]);

    // No javascript: URLs in hrefs.
    const jsHrefs = await reader.evaluate((root) => {
      const found = [];
      for (const a of root.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href') || '';
        if (/^\s*javascript:/i.test(href)) {
          found.push(href);
        }
      }
      return found;
    });
    expect(jsHrefs).toEqual([]);

    // No unsafe data: URLs in img srcs (only safe image data URLs allowed).
    const unsafeDataSrcs = await reader.evaluate((root) => {
      const found = [];
      for (const img of root.querySelectorAll('img[src]')) {
        const src = img.getAttribute('src') || '';
        if (/^\s*data:/i.test(src) && !/^data:image\/(?:avif|gif|jpe?g|png|webp);base64,/i.test(src)) {
          found.push(src.slice(0, 80));
        }
      }
      return found;
    });
    expect(unsafeDataSrcs).toEqual([]);

    // No script execution flag was tripped.
    const xssExecuted = await page.evaluate(() => window.__xssExecuted === true);
    expect(xssExecuted).toBe(false);

    // No unexpected dialogs appeared.
    expect(dialogs).toEqual([]);

    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. Upload sample.epub and verify chapter renders
// ---------------------------------------------------------------------------

test.describe('EPUB import', () => {
  test('uploads sample.epub and renders chapter content', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto('/');

    await uploadFixture(page, FIXTURES.sampleEpub);
    await waitForClassicContent(page, 20_000);

    const text = await classicReaderText(page);
    // sample.epub chapter 1 contains "First Chapter" heading and body text.
    expect(text.length).toBeGreaterThan(0);
    expect(text).toMatch(/first chapter/i);

    expect(errors).toEqual([]);
  });

  test('uploads epub-image.epub and renders image with blob: or data: src', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto('/');

    await uploadFixture(page, FIXTURES.epubImage);
    await waitForClassicContent(page, 20_000);

    const text = await classicReaderText(page);
    // epub-image.epub chapter 1 has readable text: "The lamp sits under a picture:"
    expect(text).toMatch(/lamp/i);

    // The chapter contains an <img> referencing ../Images/lamp.png.
    const img = page.locator('#classic-reader img').first();
    await expect(img).toBeAttached({ timeout: 10_000 });

    const src = await img.getAttribute('src');
    expect(src).toBeTruthy();
    // EPUB images are resolved to blob: or data: URLs by the parser.
    expect(src).toMatch(/^(blob:|data:image\/)/);

    // Wait for the lazy-loaded image to finish decoding (naturalWidth > 0).
    await expect
      .poll(() => img.evaluate((el) => (el.complete ? el.naturalWidth : 0)), { timeout: 10_000 })
      .toBeGreaterThan(0);

    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. Switch across all 4 reading modes
// ---------------------------------------------------------------------------

test.describe('reading modes', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await uploadFixture(page, FIXTURES.simpleTxt);
    await waitForClassicContent(page);
  });

  test('classic mode renders chapter sections', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.selectOption('#mode-switcher', 'classic');

    await expect(page.locator('#classic-reader')).toBeVisible();
    await expect(page.locator('#classic-reader .chapter-section, #classic-reader [data-chapter-index]').first()).toBeAttached();

    // RSVP and ROT controls are hidden in classic mode.
    await expect(page.locator('#rsvp-controls')).toBeHidden();
    await expect(page.locator('#rot-controls')).toBeHidden();

    expect(errors).toEqual([]);
  });

  test('bionic mode renders bionic-focus emphasis markup', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.selectOption('#mode-switcher', 'bionic');

    await expect(page.locator('#classic-reader')).toBeVisible();
    // Bionic wraps leading letters in <strong class="bionic-focus">.
    await expect(page.locator('#classic-reader strong.bionic-focus').first()).toBeAttached({
      timeout: 10_000,
    });

    expect(errors).toEqual([]);
  });

  test('rsvp mode mounts #rsvp-reader and #rsvp-controls', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.selectOption('#mode-switcher', 'rsvp');

    await expect(page.locator('#rsvp-reader')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#rsvp-controls')).toBeVisible();
    await expect(page.locator('#rsvp-word')).toBeAttached();
    await expect(page.locator('#rsvp-play')).toBeVisible();
    // Verify #rsvp-reader does not cover #rsvp-controls (real click must land).
    await page.locator('#rsvp-play').click({ timeout: 5_000 });

    // Classic reader is hidden in RSVP mode.
    await expect(page.locator('#classic-reader')).toBeHidden();

    expect(errors).toEqual([]);
  });

  test('rot mode mounts #rot-controls', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.selectOption('#mode-switcher', 'rot');

    await expect(page.locator('#rot-controls')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#rot-controls .rot-pill').first()).toBeAttached();
    await expect(page.locator('#rot-apply')).toBeVisible();
    await expect(page.locator('#rot-restore')).toBeVisible();

    expect(errors).toEqual([]);
  });

  test('switches through all four modes without errors', async ({ page }) => {
    const errors = trackPageErrors(page);
    const modes = ['classic', 'bionic', 'rsvp', 'rot', 'classic'];

    for (const mode of modes) {
      await page.selectOption('#mode-switcher', mode);
      // Give the mode transition a moment to settle.
      await page.waitForTimeout(300);
    }

    // Back in classic mode, content is still readable.
    await expect(page.locator('#classic-reader')).toBeVisible();
    const text = await classicReaderText(page);
    expect(text).toContain('The Quiet Shelf');

    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. Create a highlight, add a note, and export Markdown
// ---------------------------------------------------------------------------

test.describe('highlights', () => {
  test('creates a highlight, adds a note, and exports Markdown', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto('/');
    await uploadFixture(page, FIXTURES.simpleTxt);
    await waitForClassicContent(page);

    // Select a phrase from the rendered text.
    const quote = 'The lamp was still warm';
    const selected = await selectTextInReader(page, quote);
    expect(selected).toBe(quote);

    // The highlights popover appears with a "Highlight" save button.
    const popover = page.locator('#highlight-popover');
    await expect(popover).toBeVisible({ timeout: 5_000 });

    const saveButton = popover.locator('button[data-action="save"]');
    await expect(saveButton).toBeVisible();
    await saveButton.click();

    // The highlight paints as <mark class="reader-highlight">.
    const mark = page.locator('#classic-reader mark.reader-highlight').first();
    await expect(mark).toBeAttached({ timeout: 5_000 });

    // Open the highlights sidebar.
    const sidebarToggle = page.locator('button[data-action="toggle-highlights"]').first();
    await sidebarToggle.click();
    const sidebar = page.locator('#highlights-sidebar');
    await expect(sidebar).toBeVisible();

    // The highlight entry appears in the sidebar list.
    await expect(sidebar.locator('.highlight-entry').first()).toBeAttached();

    // Click the mark to open the existing-highlight popover and add a note.
    await mark.click();
    const existingPopover = page.locator('#highlight-popover');
    await expect(existingPopover).toBeVisible();

    const noteButton = existingPopover.locator('button[data-action="note"]');
    await noteButton.click();

    const noteField = existingPopover.locator('textarea[data-field="note"]');
    await expect(noteField).toBeVisible();
    await noteField.fill('Remember this passage.');

    const saveNoteButton = existingPopover.locator('button[data-action="save-note"]');
    await saveNoteButton.click();

    // The note appears in the sidebar entry.
    await expect(sidebar.locator('.highlight-note').first()).toContainText('Remember this passage');

    // Export Markdown and verify the download.
    const exportButton = sidebar.locator('button[data-action="export"]');
    await expect(exportButton).toBeEnabled();

    const [download] = await Promise.all([page.waitForEvent('download'), exportButton.click()]);

    // Filename ends with .md and contains "highlights".
    const filename = download.suggestedFilename();
    expect(filename).toMatch(/\.md$/);
    expect(filename.toLowerCase()).toContain('highlight');

    // Read the downloaded content and verify it contains the quote and note.
    const stream = await download.createReadStream();
    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    const content = Buffer.concat(chunks).toString('utf-8');

    expect(content).toContain('# Highlights');
    expect(content).toContain(quote);
    expect(content).toContain('Remember this passage');

    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 6. Reload and verify IndexedDB persistence
// ---------------------------------------------------------------------------

test.describe('persistence', () => {
  test('library history and highlights persist across reload', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto('/');
    await uploadFixture(page, FIXTURES.simpleTxt);
    await waitForClassicContent(page);

    // Create a highlight so we can verify it persists.
    const quote = 'The lamp was still warm';
    await selectTextInReader(page, quote);
    const popover = page.locator('#highlight-popover');
    await expect(popover).toBeVisible({ timeout: 5_000 });
    await popover.locator('button[data-action="save"]').click();
    await expect(page.locator('#classic-reader mark.reader-highlight').first()).toBeAttached({
      timeout: 5_000,
    });

    // Give IndexedDB a moment to flush.
    await page.waitForTimeout(500);

    // Reload the page.
    await page.reload();
    await page.waitForLoadState('domcontentloaded');

    // Open the library overlay.
    await page.locator('#library-trigger').click();
    const libraryOverlay = page.locator('#library-overlay');
    await expect(libraryOverlay).toBeVisible({ timeout: 5_000 });

    // The book appears in the library list.
    const libraryList = page.locator('#library-list');
    await expect(libraryList.locator('.empty-library')).toHaveCount(0);
    const bookEntry = libraryList.locator('button, [data-book-id], li').first();
    await expect(bookEntry).toBeAttached({ timeout: 5_000 });

    // The entry references the uploaded book (simple.txt / The Quiet Shelf).
    const libraryText = (await libraryList.textContent()) || '';
    expect(libraryText.length).toBeGreaterThan(0);

    // Close the library overlay.
    await page.locator('#close-library-btn').click();

    // Reopen the book from history by clicking its entry.
    await page.locator('#library-trigger').click();
    await expect(libraryOverlay).toBeVisible();
    await libraryList.locator('button, [data-book-id], li').first().click();

    // The book reopens and the highlight is still painted.
    await waitForClassicContent(page);
    await expect(page.locator('#classic-reader mark.reader-highlight').first()).toBeAttached({
      timeout: 10_000,
    });

    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 7. Offline Service Worker boot
// ---------------------------------------------------------------------------

test.describe('offline support', () => {
  test('service worker boots and app shell loads offline', async ({ page, context }) => {
    const errors = trackPageErrors(page);
    await page.goto('/');

    // Wait for the service worker to be ready.
    await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return;
      await navigator.serviceWorker.ready;
    });

    // Go offline and reload.
    await context.setOffline(true);
    await page.reload();

    // The app shell still loads from the service worker cache.
    await expect(page.locator('#app')).toBeAttached({ timeout: 15_000 });
    await expect(page.locator('#classic-reader')).toBeAttached();

    // The toolbar and mode switcher are present.
    await expect(page.locator('#mode-switcher')).toBeAttached();
    await expect(page.locator('#toolbar')).toBeAttached();

    await context.setOffline(false);
    expect(errors).toEqual([]);
  });
});
