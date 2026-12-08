import { sanitizeHTML } from '../utils/html.js';
import { PARSER_ERRORS, isParserError, parserError } from './errors.js';

/**
 * Supported EPUB image types. Any other archive resource referenced by an
 * `<img>` (SVG, PDF, HTML, or a mis-declared media type) is removed instead of
 * being turned into a Blob URL.
 */
const IMAGE_MEDIA_TYPES = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
});

function supportedImageType(path, declaredType = '') {
  const declared = String(declaredType).split(';')[0].trim().toLowerCase();
  if (Object.values(IMAGE_MEDIA_TYPES).includes(declared)) {
    return declared;
  }
  const extension = String(path).split('.').pop()?.toLowerCase() || '';
  return IMAGE_MEDIA_TYPES[extension] || null;
}

function typedBlob(blob, mediaType) {
  if (!blob || typeof blob !== 'object') {
    return null;
  }
  if (blob.type === mediaType || typeof Blob === 'undefined' || !(blob instanceof Blob)) {
    return blob;
  }
  return new Blob([blob], { type: mediaType });
}

/**
 * Resolves relative image paths in sanitized HTML to Blob URLs from the EPUB
 * archive. Only supported image types are resolved; every created URL is
 * pushed to `resources` so the caller owns its cleanup.
 */
async function resolveEpubResources(html, bookOrZip, baseDir, resources) {
  const container = document.createElement('div');
  container.innerHTML = html;

  const images = container.querySelectorAll('img');
  for (const img of images) {
    const src = img.getAttribute('src');
    if (!src || src.includes('://') || src.startsWith('data:')) {
      continue;
    }

    const resourcePath = src.split(/[?#]/, 1)[0];
    const fullPath = joinPath(baseDir, resourcePath);
    let found = false;
    try {
      let blob;
      // Handle epub.js Archive
      if (bookOrZip.archive && typeof bookOrZip.archive.getBlob === 'function') {
        blob = await bookOrZip.archive.getBlob(fullPath, supportedImageType(fullPath) || undefined);
      } else if (typeof bookOrZip.file === 'function') {
        // Handle JSZip
        const file = bookOrZip.file(fullPath) || bookOrZip.file(safeDecodeURIComponent(fullPath));
        if (file) {
          blob = await file.async('blob');
        }
      }

      const mediaType = supportedImageType(fullPath, blob?.type || '');
      const imageBlob = mediaType ? typedBlob(blob, mediaType) : null;
      if (imageBlob && typeof URL.createObjectURL === 'function') {
        const url = URL.createObjectURL(imageBlob);
        resources.push(url);
        img.src = url;
        found = true;
      }
    } catch (e) {
      console.warn('Failed to resolve image', fullPath, e);
    }

    if (!found) {
      // Leave no unresolvable or unsupported source for the reader to request.
      img.remove();
    }
  }

  return container.innerHTML;
}

function normalizeToHtmlFragment(loaded) {
  if (!loaded) {
    return '';
  }

  if (typeof loaded === 'string') {
    return loaded;
  }

  if (loaded.documentElement?.innerHTML) {
    return loaded.documentElement.innerHTML;
  }

  if (loaded.content && typeof loaded.content === 'string') {
    return loaded.content;
  }

  return '';
}

function flattenToc(entries, acc = []) {
  for (const entry of entries || []) {
    acc.push(entry);
    if (Array.isArray(entry.subitems) && entry.subitems.length) {
      flattenToc(entry.subitems, acc);
    }
  }
  return acc;
}

function findTocTitle(href, toc) {
  if (!href) {
    return null;
  }

  const normalized = href.split('#')[0];
  const hit = toc.find((entry) => {
    const tocHref = (entry.href || '').split('#')[0];
    return tocHref && (normalized.includes(tocHref) || tocHref.includes(normalized));
  });
  return hit?.label || null;
}

function cleanTitle(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleFromPath(path, fallback) {
  const leaf = safeDecodeURIComponent(
    String(path || '')
      .split('/')
      .pop() || '',
  )
    .replace(/\.(xhtml|html|htm|xml)$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  return cleanTitle(leaf) || fallback;
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch (_error) {
    return value;
  }
}

function getEpubJsBookTitle(book) {
  return cleanTitle(
    book?.packaging?.metadata?.title ||
      book?.package?.metadata?.title ||
      book?.metadata?.title ||
      '',
  );
}

function getPackageTitle(opfDoc) {
  const titleNode = [...opfDoc.getElementsByTagName('*')].find(
    (node) => (node.localName || '').toLowerCase() === 'title',
  );
  return cleanTitle(titleNode?.textContent || '');
}

function isBookTitleRepeat(candidate, bookTitle) {
  if (!candidate || !bookTitle) {
    return false;
  }
  return candidate.toLocaleLowerCase() === bookTitle.toLocaleLowerCase();
}

function getSpineItems(book) {
  if (Array.isArray(book?.spine?.items)) {
    return book.spine.items;
  }
  if (Array.isArray(book?.spine?.spineItems)) {
    return book.spine.spineItems;
  }
  return [];
}

async function loadSpineItem(book, item) {
  const load = typeof book?.load === 'function' ? book.load.bind(book) : undefined;
  if (item && typeof item.load === 'function') {
    const loaded = await item.load(load);
    return {
      html: normalizeToHtmlFragment(loaded),
      unload: () => {
        if (typeof item.unload === 'function') {
          item.unload();
        }
      },
      href: item.href || '',
      idref: item.idref || '',
    };
  }

  let section = null;
  if (book?.spine && typeof book.spine.get === 'function') {
    section = book.spine.get(item?.href || item?.idref || item?.index);
    if (!section && Number.isInteger(item?.index)) {
      section = book.spine.get(item.index);
    }
  }

  if (section && typeof section.load === 'function') {
    const loaded = await section.load(load);
    return {
      html: normalizeToHtmlFragment(loaded),
      unload: () => {
        if (typeof section.unload === 'function') {
          section.unload();
        }
      },
      href: section.href || item?.href || '',
      idref: section.idref || item?.idref || '',
    };
  }

  if (item?.href && typeof book?.load === 'function') {
    const loaded = await book.load(item.href);
    return {
      html: normalizeToHtmlFragment(loaded),
      unload: () => {},
      href: item.href,
      idref: item?.idref || '',
    };
  }

  return {
    html: '',
    unload: () => {},
    href: item?.href || '',
    idref: item?.idref || '',
  };
}

async function parseWithEpubJs(arrayBuffer, onProgress, resources = []) {
  if (typeof ePub !== 'function') {
    throw parserError(
      PARSER_ERRORS.LIBRARY_UNAVAILABLE,
      'EPUB.js is not available to open this book.',
    );
  }

  const book = ePub(arrayBuffer);
  try {
    await book.ready;

    const toc = flattenToc(book.navigation?.toc || []);
    const bookTitle = getEpubJsBookTitle(book);
    const chapters = [];
    const spineItems = getSpineItems(book);

    for (let i = 0; i < spineItems.length; i++) {
      const item = spineItems[i];
      let loaded;
      try {
        loaded = await loadSpineItem(book, item);
        const html = loaded.html;
        if (html) {
          const bodyContent = extractBodyHtml(html);
          const inertSource = sanitizeHTML(bodyContent, {
            allowRelativeImages: true,
            allowBlobImages: false,
          });
          const baseDir = loaded.href.includes('/')
            ? loaded.href.slice(0, loaded.href.lastIndexOf('/'))
            : '';
          const resolved = await resolveEpubResources(inertSource, book, baseDir, resources);
          const safe = sanitizeHTML(resolved);

          if (safe.trim()) {
            const tocTitle = cleanTitle(findTocTitle(loaded.href, toc));
            const headingTitle = chapterTitleFromHtml(html, '', bookTitle);
            const fallbackTitle = titleFromPath(
              loaded.href || loaded.idref,
              `Chapter ${chapters.length + 1}`,
            );
            chapters.push({
              title: isBookTitleRepeat(tocTitle, bookTitle)
                ? headingTitle || fallbackTitle
                : tocTitle || headingTitle || fallbackTitle,
              content: safe,
              originalContent: safe,
              href: loaded.href,
            });
          }
        }
      } catch (error) {
        // One unreadable spine item must not discard the rest of the book.
        console.warn(`Could not read EPUB spine item ${i + 1}.`, error);
      } finally {
        if (loaded) {
          try {
            loaded.unload();
          } catch (error) {
            console.warn('Failed to unload EPUB spine item.', error);
          }
        }
      }

      if (typeof onProgress === 'function') {
        onProgress(i + 1, Math.max(1, spineItems.length));
      }
    }

    return {
      chapters,
      toc: chapters.map((chapter, idx) => ({
        label: chapter.title,
        chapterIndex: idx,
      })),
    };
  } finally {
    if (typeof book.destroy === 'function') {
      try {
        await book.destroy();
      } catch (error) {
        console.warn('Failed to destroy EPUB parser state.', error);
      }
    }
  }
}

function parseXml(xmlText) {
  const parser = new DOMParser();
  const document = parser.parseFromString(xmlText, 'application/xml');
  if (document.querySelector('parsererror')) {
    throw new Error('Invalid EPUB XML document.');
  }
  return document;
}

function getFirstByLocalName(doc, name) {
  const all = doc.getElementsByTagName('*');
  for (const node of all) {
    if ((node.localName || node.nodeName || '').toLowerCase() === name.toLowerCase()) {
      return node;
    }
  }
  return null;
}

function normalizePath(path) {
  const parts = [];
  for (const segment of path.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') {
      continue;
    }
    if (segment === '..') {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join('/');
}

function joinPath(baseDir, relative) {
  if (!baseDir) {
    return normalizePath(relative);
  }
  return normalizePath(`${baseDir}/${relative}`);
}

/**
 * Removes document-level `<title>` and `<body>` tags before parsing: titles
 * become chapter labels rather than content, and the literal <body> wrapper
 * is stripped here because parsers handle it inconsistently.
 */
function chapterBodySource(html) {
  return String(html ?? '')
    .replace(/<title\b[^>]*>[^<]*<\/title\s*>/gi, '')
    .replace(/<body\b[^>]*>/gi, '');
}

function extractBodyHtml(html) {
  // Parse with an inert <template> so text outside a <body> wrapper is never
  // discarded. Some parsers ignore the literal <body> even inside <template>,
  // so a documentElement result means the body content was already unwrapped.
  const template = document.createElement('template');
  template.innerHTML = chapterBodySource(html);
  const body = template.content.querySelector('body');
  return body ? body.innerHTML : template.innerHTML;
}

function chapterTitleFromHtml(html, fallback, bookTitle = '') {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const headings = [...doc.querySelectorAll('h1, h2, h3')];
  for (const heading of headings) {
    const text = cleanTitle(heading.textContent);
    if (text && !isBookTitleRepeat(text, bookTitle)) {
      return text;
    }
  }

  const title = cleanTitle(doc.querySelector('title')?.textContent);
  if (title && !isBookTitleRepeat(title, bookTitle)) {
    return title;
  }

  return fallback;
}

async function parseWithJsZip(arrayBuffer, onProgress, resources = []) {
  if (typeof globalThis.JSZip?.loadAsync !== 'function') {
    throw parserError(
      PARSER_ERRORS.LIBRARY_UNAVAILABLE,
      'JSZip is not available to open this EPUB.',
    );
  }

  const zip = await globalThis.JSZip.loadAsync(arrayBuffer);
  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) {
    throw new Error('Invalid EPUB: META-INF/container.xml not found.');
  }

  const containerXml = await containerFile.async('text');
  const containerDoc = parseXml(containerXml);
  const rootfile = getFirstByLocalName(containerDoc, 'rootfile');
  const opfPath = rootfile?.getAttribute('full-path');
  if (!opfPath) {
    throw new Error('Invalid EPUB: root package path not found.');
  }

  const opfFile = zip.file(opfPath);
  if (!opfFile) {
    throw new Error(`Invalid EPUB: package file not found at ${opfPath}.`);
  }

  const opfXml = await opfFile.async('text');
  const opfDoc = parseXml(opfXml);
  const bookTitle = getPackageTitle(opfDoc);

  const manifest = {};
  const manifestNodes = [...opfDoc.getElementsByTagName('*')].filter(
    (node) => (node.localName || '').toLowerCase() === 'item',
  );
  for (const node of manifestNodes) {
    const id = node.getAttribute('id');
    if (!id) {
      continue;
    }
    manifest[id] = {
      href: node.getAttribute('href') || '',
      mediaType: node.getAttribute('media-type') || '',
      properties: node.getAttribute('properties') || '',
    };
  }

  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const spineNodes = [...opfDoc.getElementsByTagName('*')].filter(
    (node) => (node.localName || '').toLowerCase() === 'itemref',
  );

  const chapters = [];
  for (let i = 0; i < spineNodes.length; i++) {
    const idref = spineNodes[i].getAttribute('idref');
    const item = manifest[idref || ''];
    if (!item) {
      if (typeof onProgress === 'function') {
        onProgress(i + 1, Math.max(1, spineNodes.length));
      }
      continue;
    }

    const mediaType = (item.mediaType || '').toLowerCase();
    const likelyDocument =
      mediaType.includes('xhtml') ||
      mediaType.includes('html') ||
      mediaType.includes('xml') ||
      mediaType === '';
    if (!likelyDocument) {
      if (typeof onProgress === 'function') {
        onProgress(i + 1, Math.max(1, spineNodes.length));
      }
      continue;
    }

    const fullPath = joinPath(opfDir, item.href);
    let file = zip.file(fullPath);
    if (!file) {
      try {
        file = zip.file(safeDecodeURIComponent(fullPath));
      } catch (_) {
        // A malformed percent escape should not abort the rest of the spine.
      }
    }
    if (!file) {
      if (typeof onProgress === 'function') {
        onProgress(i + 1, Math.max(1, spineNodes.length));
      }
      continue;
    }

    const html = await file.async('text');
    const body = extractBodyHtml(html);
    const inertSource = sanitizeHTML(body, {
      allowRelativeImages: true,
      allowBlobImages: false,
    });
    const chapterDir = fullPath.includes('/') ? fullPath.slice(0, fullPath.lastIndexOf('/')) : '';
    const resolved = await resolveEpubResources(inertSource, zip, chapterDir, resources);
    const safe = sanitizeHTML(resolved);

    if (safe.trim()) {
      const fallbackTitle = titleFromPath(item.href, `Chapter ${chapters.length + 1}`);
      chapters.push({
        title: chapterTitleFromHtml(html, fallbackTitle, bookTitle),
        content: safe,
        originalContent: safe,
        href: item.href,
      });
    }

    if (typeof onProgress === 'function') {
      onProgress(i + 1, Math.max(1, spineNodes.length));
    }
  }

  return {
    chapters,
    toc: chapters.map((chapter, idx) => ({
      label: chapter.title,
      chapterIndex: idx,
    })),
  };
}

function revokeResourceURLs(resources) {
  for (const resource of resources) {
    try {
      globalThis.URL?.revokeObjectURL?.(resource);
    } catch (_) {
      // Ignore cleanup failures for an already-revoked or invalid URL.
    }
  }
  resources.length = 0;
}

/**
 * Opens an EPUB with epub.js and falls back to JSZip. Both attempts keep their
 * own Blob URLs; only the URLs of the successful attempt are transferred to
 * `resources`, and the failed attempt's URLs are revoked immediately.
 */
export async function parseEPUB(arrayBuffer, onProgress, resources = []) {
  let epubJsError;
  const epubJsResources = [];

  try {
    const parsed = await parseWithEpubJs(arrayBuffer, onProgress, epubJsResources);
    if ((parsed.chapters || []).length > 0) {
      resources.push(...epubJsResources);
      return parsed;
    }
    epubJsError = parserError(
      PARSER_ERRORS.EMPTY_CONTENT,
      'This EPUB has no readable text to display.',
    );
  } catch (error) {
    epubJsError = error;
  }
  revokeResourceURLs(epubJsResources);

  if (typeof globalThis.JSZip?.loadAsync !== 'function') {
    // No fallback is possible. Report the most specific reason: EPUB.js read
    // the book but found nothing displayable, or EPUB.js itself is missing or
    // failed. A missing EPUB.js is already that specific.
    if (epubJsError?.code === PARSER_ERRORS.EMPTY_CONTENT) {
      throw epubJsError;
    }
    if (epubJsError?.code === PARSER_ERRORS.LIBRARY_UNAVAILABLE) {
      throw epubJsError;
    }
    throw parserError(
      PARSER_ERRORS.LIBRARY_UNAVAILABLE,
      `EPUB support is unavailable (EPUB.js failed: ${epubJsError?.message || 'unknown error'}; JSZip did not load)`,
    );
  }

  const zipResources = [];
  let zipParsed;
  try {
    zipParsed = await parseWithJsZip(arrayBuffer, onProgress, zipResources);
    if ((zipParsed.chapters || []).length > 0) {
      resources.push(...zipResources);
      return zipParsed;
    }
  } catch (error) {
    revokeResourceURLs(zipResources);
    if (isParserError(error)) {
      throw error;
    }
    throw parserError(
      PARSER_ERRORS.INVALID_FILE,
      'This EPUB could not be opened. Check that it is a valid EPUB file and try again.',
      error,
    );
  }
  revokeResourceURLs(zipResources);

  throw parserError(PARSER_ERRORS.EMPTY_CONTENT, 'This EPUB has no readable text to display.');
}
