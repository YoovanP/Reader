import { escapeHTML } from '../utils/html.js';
import { PARSER_ERRORS, parserError } from './errors.js';

const PDF_WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
const IMAGE_FALLBACK_SCALE = 1.25;
const IMAGE_FALLBACK_QUALITY = 0.78;

function getPdfLibrary() {
  const library = globalThis.pdfjsLib;
  if (!library?.getDocument) {
    throw parserError(
      PARSER_ERRORS.LIBRARY_UNAVAILABLE,
      'PDF support is unavailable because PDF.js did not load.',
    );
  }
  library.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;
  return library;
}

function getItemPosition(item) {
  const transform = Array.isArray(item.transform) ? item.transform : [];
  const x = Number(transform[4]) || 0;
  const y = Number(transform[5]) || 0;
  const scaleX = Number(transform[0]) || 0;
  const scaleY = Number(transform[3]) || 0;
  const height = Number(item.height) || Math.hypot(scaleX, scaleY) || 10;

  return {
    text: String(item.str || '')
      .replace(/\s+/g, ' ')
      .trim(),
    x,
    y,
    width: Math.max(0, Number(item.width) || 0),
    height,
  };
}

function joinLineItems(items) {
  const ordered = [...items].sort((a, b) => a.x - b.x);
  let result = '';
  let previous = null;

  for (const item of ordered) {
    if (!item.text) {
      continue;
    }

    if (previous) {
      const gap = item.x - (previous.x + previous.width);
      const startsWithPunctuation = /^[,.;:!?%)\]}]/.test(item.text);
      const endsWithOpeningPunctuation = /[(\[{\/$\u2018\u201c-]$/.test(previous.text);
      const separator =
        gap > Math.max(1, previous.height * 0.08) &&
        !startsWithPunctuation &&
        !endsWithOpeningPunctuation
          ? ' '
          : '';
      result += separator;
    }

    result += item.text;
    previous = item;
  }

  return result.replace(/\s{2,}/g, ' ').trim();
}

/**
 * Convert PDF.js text items into readable paragraphs while retaining line
 * breaks. PDF.js returns fragments rather than lines, and their array order
 * is not reliable for multi-column or positioned documents.
 */
export function reconstructPageText(items = []) {
  const positioned = items.map(getItemPosition).filter((item) => item.text);

  if (!positioned.length) {
    return '';
  }

  positioned.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];

  for (const item of positioned) {
    const line = lines.find((candidate) => {
      const tolerance = Math.max(2.5, Math.min(10, Math.max(candidate.height, item.height) * 0.55));
      return Math.abs(candidate.y - item.y) <= tolerance;
    });

    if (line) {
      line.items.push(item);
      line.height = Math.max(line.height, item.height);
      line.y = (line.y + item.y) / 2;
    } else {
      lines.push({ y: item.y, height: item.height, items: [item] });
    }
  }

  lines.sort((a, b) => b.y - a.y || a.items[0].x - b.items[0].x);
  const paragraphs = [];
  let currentLines = [];
  let previousLine = null;

  for (const line of lines) {
    const text = joinLineItems(line.items);
    if (!text) {
      continue;
    }

    const verticalGap = previousLine ? Math.abs(previousLine.y - line.y) : 0;
    const paragraphGap = previousLine && verticalGap > Math.max(12, previousLine.height * 1.75);
    if (paragraphGap && currentLines.length) {
      paragraphs.push(currentLines);
      currentLines = [];
    }
    currentLines.push(text);
    previousLine = line;
  }

  if (currentLines.length) {
    paragraphs.push(currentLines);
  }

  return paragraphs
    .map((paragraph) => `<p>${paragraph.map((line) => escapeHTML(line)).join('<br>')}</p>`)
    .join('');
}

function cleanOutlineTitle(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function resolveOutlinePageIndex(pdf, item) {
  let destination = item?.dest;
  if (typeof destination === 'string' && typeof pdf.getDestination === 'function') {
    try {
      destination = await pdf.getDestination(destination);
    } catch (_error) {
      return null;
    }
  }
  if (!Array.isArray(destination)) {
    return null;
  }

  const pageRef = destination[0];
  if (Number.isInteger(pageRef)) {
    return pageRef;
  }
  if (pageRef && typeof pdf.getPageIndex === 'function') {
    try {
      return await pdf.getPageIndex(pageRef);
    } catch (_error) {
      return null;
    }
  }
  return null;
}

async function buildOutlineTitles(pdf) {
  if (typeof pdf.getOutline !== 'function') {
    return new Map();
  }

  let outline;
  try {
    outline = await pdf.getOutline();
  } catch (_error) {
    return new Map();
  }

  const titles = new Map();
  const seen = new Set();
  const visit = async (entries) => {
    if (!Array.isArray(entries)) {
      return;
    }
    for (const entry of entries) {
      // Malformed outlines can reference themselves; stop at repeats.
      if (!entry || typeof entry !== 'object' || seen.has(entry)) {
        continue;
      }
      seen.add(entry);
      const pageIndex = await resolveOutlinePageIndex(pdf, entry);
      const title = cleanOutlineTitle(entry.title);
      if (Number.isInteger(pageIndex) && title && !titles.has(pageIndex)) {
        titles.set(pageIndex, title);
      }
      await visit(entry.items);
    }
  };

  await visit(outline);
  return titles;
}

async function renderImageFallback(page, pageNumber) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return '';
  }

  try {
    const viewport = page.getViewport({ scale: IMAGE_FALLBACK_SCALE });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) {
      return '';
    }

    await page.render({ canvasContext: context, viewport }).promise;
    const image = canvas.toDataURL('image/jpeg', IMAGE_FALLBACK_QUALITY);
    canvas.width = 1;
    canvas.height = 1;
    return `<figure class="pdf-page-image"><img src="${escapeHTML(image)}" alt="Scanned PDF page ${pageNumber}" loading="lazy" decoding="async"><figcaption>This page is shown as an image because it has no selectable text.</figcaption></figure>`;
  } catch (error) {
    console.warn(`Could not render scanned PDF page ${pageNumber}.`, error);
    return '';
  }
}

export async function parsePDF(arrayBuffer, onProgress) {
  if (!(arrayBuffer instanceof ArrayBuffer) && !ArrayBuffer.isView(arrayBuffer)) {
    throw parserError(PARSER_ERRORS.INVALID_FILE, 'This file could not be read as a PDF.');
  }

  const library = getPdfLibrary();
  let pdf;
  const loadingTask = library.getDocument({ data: arrayBuffer, isEvalSupported: false });
  try {
    pdf = await loadingTask.promise;
  } catch (error) {
    // A rejected document leaves its worker running; tear the loading task
    // down before reporting so a retry does not stack up PDF.js workers.
    await destroyPdfLoadingTask(loadingTask);
    throw parserError(
      PARSER_ERRORS.INVALID_FILE,
      'This PDF could not be opened. Check that the file is a valid, unencrypted PDF.',
      error,
    );
  }

  const numPages = Math.max(0, Number(pdf?.numPages) || 0);
  if (!numPages) {
    await destroyPdfDocument(pdf);
    throw parserError(PARSER_ERRORS.EMPTY_CONTENT, 'This PDF has no readable pages to display.');
  }

  try {
    return await readPdfPages(pdf, numPages, onProgress);
  } finally {
    await destroyPdfDocument(pdf);
  }
}

async function destroyPdfDocument(pdf) {
  if (typeof pdf?.destroy !== 'function') {
    return;
  }
  try {
    await pdf.destroy();
  } catch (error) {
    // Releasing the worker is best-effort; the parsed pages are already read.
    console.warn('Could not release the PDF document.', error);
  }
}

/**
 * Releases a loading task that never produced a document (for example a
 * corrupt or password-protected file). PDF.js keeps a worker alive behind a
 * failed `promise`, so every rejected load is destroyed here.
 */
async function destroyPdfLoadingTask(loadingTask) {
  if (typeof loadingTask?.destroy !== 'function') {
    return;
  }
  try {
    await loadingTask.destroy();
  } catch (error) {
    // The load already failed; a failed cleanup must not mask that error.
    console.warn('Could not release the failed PDF loading task.', error);
  }
}
async function readPdfPages(pdf, numPages, onProgress) {
  const outlineTitles = await buildOutlineTitles(pdf);
  const chapters = [];
  const warnings = [];

  for (let i = 1; i <= numPages; i++) {
    const pageTitle = outlineTitles.get(i - 1) || `Page ${i}`;
    let content = '';

    try {
      const page = await pdf.getPage(i);
      const textContent = await page.getTextContent();
      content = reconstructPageText(textContent.items);

      if (!content) {
        content = await renderImageFallback(page, i);
        if (!content) {
          warnings.push(i);
          content = `<p class="pdf-page-empty">Page ${i} contains no selectable text. It may be a scanned or image-only page.</p>`;
        }
      }
    } catch (error) {
      warnings.push(i);
      console.warn(`Could not read PDF page ${i}.`, error);
      content = `<p class="pdf-page-empty">Page ${i} could not be read. The rest of the document is still available.</p>`;
    }

    chapters.push({
      title: pageTitle,
      content,
      originalContent: content,
      href: `pdf://page/${i}`,
      pageNumber: i,
      isPdfPage: true,
    });

    if (typeof onProgress === 'function') {
      onProgress(i, numPages);
    }
  }

  return {
    chapters,
    toc: chapters.map((chapter, idx) => ({
      label: chapter.title,
      chapterIndex: idx,
      pageNumber: chapter.pageNumber,
    })),
    warnings,
  };
}
