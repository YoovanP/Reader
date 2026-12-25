import { makeFileId } from '../utils/library.js';
import { plainTextToHTML } from '../utils/html.js';
import { findElement, listen, queryRoot, setStatus, viewOf } from './dom.js';
import { parsePDF } from '../parser/pdf.js';
import { parseEPUB } from '../parser/epub.js';
import { parseTextFormats } from '../parser/text.js';
import { hideOverlay, showOverlay } from './overlay.js';
import { confirmInline } from './inline-confirm.js';
import { SourceManager as DefaultSourceManager } from '../sources/manager.js';

export const MAX_LOCAL_FILE_BYTES = 250 * 1024 * 1024;
const UNSUPPORTED_EXTENSIONS = Object.freeze(['mobi', 'azw', 'azw3', 'fb2']);
const STATUS_PATTERNS = /(?:larger than 250 MB|support is unavailable|are not supported)/i;

/** Mirrors the library's paste ids (`paste::timestamp::random`) locally. */
function makePasteId(now = Date.now(), random = Math.random()) {
  const timestamp = Number.isSafeInteger(now) ? now : Date.now();
  const value = Number.isFinite(random) ? random : Math.random();
  return `paste::${timestamp}::${value.toString(36).slice(2) || '0'}`;
}

const MIME_EXTENSIONS = Object.freeze([
  ['pdf', 'pdf'],
  ['epub', 'epub'],
  ['markdown', 'md'],
  ['html', 'html'],
  ['xml', 'xml'],
  ['json', 'json'],
]);

export function getFileExtension(file) {
  const name = String(file?.name || '').toLowerCase();
  const ext = name.split('.').pop();
  if (ext && ext !== name) {
    return ext;
  }

  const mime = String(file?.type || '').toLowerCase();
  for (const [needle, extension] of MIME_EXTENSIONS) {
    if (mime.includes(needle)) {
      return extension;
    }
  }
  if (mime.startsWith('text/')) {
    return 'txt';
  }
  return '';
}

function revokeObjectURLs(urls, win) {
  const revoke = win?.URL?.revokeObjectURL?.bind(win.URL)
    || (typeof URL !== 'undefined' ? URL.revokeObjectURL.bind(URL) : null);
  if (!revoke) {
    return;
  }
  urls.forEach((url) => {
    try {
      revoke(url);
    } catch (_error) {
      // Ignore already-revoked or invalid object URLs.
    }
  });
}

function cleanDisplayText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function stripExtension(fileName = '') {
  return cleanDisplayText(fileName).replace(/\.[^.]+$/, '');
}

function titleKey(value) {
  return cleanDisplayText(value).toLocaleLowerCase();
}

export function normalizeChapterTitles(chapters, bookName = '') {
  const bookTitle = titleKey(stripExtension(bookName));
  const counts = chapters.reduce((acc, chapter) => {
    const key = titleKey(chapter.title);
    if (key) {
      acc[key] = (acc[key] || 0) + 1;
    }
    return acc;
  }, {});

  return chapters.map((chapter, idx) => {
    const rawTitle = cleanDisplayText(chapter.title);
    const key = titleKey(rawTitle);
    const titleLooksLikeBook = bookTitle && key === bookTitle;
    const titleIsRepeated = key && counts[key] > 1;
    const title = !rawTitle || titleLooksLikeBook || titleIsRepeated
      ? `Chapter ${idx + 1}`
      : rawTitle;

    return {
      ...chapter,
      title,
    };
  });
}

function readIsCompact(view) {
  return !!view?.matchMedia?.('(max-width: 900px), (orientation: portrait)').matches;
}

/** TOC collapsed by default on compact layouts after a new book loads. */
export function shouldCollapseTOC(view = typeof window === 'undefined' ? null : window) {
  return readIsCompact(view);
}

/**
 * Import controller: file picker, global drag and drop, paste, search/hub, and
 * direct URL loading.
 *
 * `actions` (all optional, injected by the bootstrap):
 * - onBookLoaded(book, chapters, options) payload once an import is ready
 *   (also published as the `readrot:book-loaded` CustomEvent on the document)
 *   `book` = { name, fileId, libraryId, kind, format }, `options` carries
 *   `{ libraryItem, resume: { chapter, rsvpIndex, scrollTop }, warnings,
 *   resourceUrls, notice }`
 * - onPastedText(text, title, options), onLoadState({ active, loadId })
 * - onNotice(text), onStatus(text, visible)
 * - getResumePoint({ libraryItem, fileName }) -> { chapter, rsvpIndex, scrollTop }
 * - getLibraryItem(id) (for legacy resume lookup)
 * - sourceManager (SourceManager-like class) and sources (provider list)
 * - tts / ai hooks: stopSpeech(), abortAI()
 * - onHistorySaveFailure(message) when history storage is unavailable
 */
export function init(rootEl, context = {}) {
  const { state = {}, actions = {} } = context || {};
  const stateRef = state && typeof state === 'object' ? state : {};
  const root = queryRoot(rootEl);
  const win = viewOf(rootEl) || (typeof window === 'undefined' ? null : window);
  const doc = root?.ownerDocument || (typeof document === 'undefined' ? null : document);
  const sources = actions.sourceManager || DefaultSourceManager;
  const disposers = [];

  const byId = (id) => findElement(root, id);
  const settings = () => stateRef.settings || {};
  const chapters = () => stateRef.chapters || [];
  const on = (target, type, handler, options) => disposers.push(listen(target, type, handler, options));

  let activeLoadId = 0;
  let directLoadInFlight = false;

  const loadIndicator = byId('load-indicator');
  const readerNotice = byId('reader-notice');
  const dropZone = byId('drop-zone');

  const setLoadIndicator = (text = '', visible = false) => {
    if (loadIndicator) {
      loadIndicator.textContent = text;
      loadIndicator.classList.toggle('hidden', !visible);
    }
    actions.onStatus?.(text, visible);
  };

  const setReaderNotice = (text = '') => {
    setStatus(readerNotice, text);
    actions.onNotice?.(text);
  };

  const stopActiveMedia = () => {
    try {
      actions.tts?.stop?.();
    } catch (_error) {
      // Speech is best-effort cleanup.
    }
    try {
      actions.ai?.abort?.();
    } catch (_error) {
      // AI requests are best-effort cleanup.
    }
  };

  const stopMode = () => {
    stopActiveMedia();
  };

  const showDropZone = (show) => {
    dropZone?.classList.toggle('hidden', !show);
  };

  const canUseHistory = () => settings().historyEnabled !== false;

  const publishBookLoaded = (book, bookChapters, options) => {
    if (typeof actions.onBookLoaded === 'function') {
      actions.onBookLoaded(book, bookChapters, options);
    }
    try {
      doc?.dispatchEvent?.(new win.CustomEvent('readrot:book-loaded', {
        detail: { book, chapters: bookChapters, options },
      }));
    } catch (_error) {
      // Custom events are unavailable in non-browser hosts.
    }
  };

  const reportSavingFailure = (kind) => {
    if (typeof actions.onHistorySaveFailure === 'function') {
      actions.onHistorySaveFailure(kind);
    } else {
      setReaderNotice('This item is readable now, but it could not be saved to History.');
    }
  };

  const getResume = async (libraryItem, fileName) => {
    if (typeof actions.getResumePoint === 'function') {
      return (await actions.getResumePoint({ libraryItem, fileName })) || {};
    }
    return {
      chapter: libraryItem?.chapter ?? 0,
      rsvpIndex: libraryItem?.rsvpIndex ?? 0,
      scrollTop: libraryItem?.scrollTop ?? 0,
    };
  };

  // --- file import ----------------------------------------------------------
  async function handleFile(file, options = {}) {
    if (!file) {
      return false;
    }
    activeLoadId += 1;
    const loadId = activeLoadId;
    const pendingResources = [];
    const fileId = options.libraryItem?.fileId || makeFileId(file);
    const libraryId = options.libraryItem?.id || fileId;
    let keepStatusMessage = false;

    stopMode();
    showDropZone(false);
    setReaderNotice('');
    setLoadIndicator(`Loading ${file.name}...`, true);
    actions.onLoadState?.({ active: true, loadId });

    const isStale = () => loadId !== activeLoadId;

    try {
      if (file.size > MAX_LOCAL_FILE_BYTES) {
        throw new Error('Files larger than 250 MB are not supported.');
      }
      const arrayBuffer = await file.arrayBuffer();
      if (isStale()) {
        return false;
      }

      const ext = getFileExtension(file);
      let parsed = { chapters: [], toc: [] };
      if (ext === 'pdf') {
        parsed = await parsePDF(arrayBuffer, (page, total) => {
          if (!isStale()) {
            setLoadIndicator(`Parsing PDF ${page}/${total}`, true);
          }
        });
      } else if (ext === 'epub') {
        parsed = await parseEPUB(arrayBuffer, (idx, total) => {
          if (!isStale()) {
            setLoadIndicator(`Parsing EPUB ${idx}/${total}`, true);
          }
        }, pendingResources);
      } else if (UNSUPPORTED_EXTENSIONS.includes(ext)) {
        throw new Error('MOBI, AZW, and FB2 are not supported. Convert the book to EPUB or TXT first.');
      } else {
        parsed = await parseTextFormats(arrayBuffer, file.name);
      }

      if (isStale()) {
        // A newer load superseded this one: release what this import created.
        revokeObjectURLs(pendingResources, win);
        return false;
      }

      const parsedChapters = (parsed.chapters || []).map((chapter, idx) => ({
        title: chapter.title || `Chapter ${idx + 1}`,
        content: chapter.content || '<p></p>',
        originalContent: chapter.originalContent || chapter.content || '<p></p>',
        href: chapter.href || '',
        pageNumber: chapter.pageNumber || null,
        isPdfPage: chapter.isPdfPage === true,
      })).filter((chapter) => (String(chapter.content || '')).trim().length > 0);

      const normalized = normalizeChapterTitles(parsedChapters, file.name);
      if (!normalized.length) {
        normalized.push({
          title: 'Chapter 1',
          content: '<p>No readable content found in this file.</p>',
          originalContent: '<p>No readable content found in this file.</p>',
          href: '',
        });
      }

      let libraryItem = options.resume === false ? null : options.libraryItem || null;
      if (options.resume !== false && !libraryItem && canUseHistory() && typeof actions.getLibraryItem === 'function') {
        libraryItem = await Promise.resolve(actions.getLibraryItem(libraryId)).catch(() => null);
      }
      if (isStale()) {
        revokeObjectURLs(pendingResources, win);
        return false;
      }

      const resume = options.resume === false ? {} : await getResume(libraryItem, file.name);
      if (isStale()) {
        revokeObjectURLs(pendingResources, win);
        return false;
      }
      libraryItem = libraryItem || null;
      const resumeChapter = resume?.chapter ?? 0;
      const resumeIndex = resume?.rsvpIndex ?? 0;
      const resumeScroll = resume?.scrollTop ?? 0;

      // Successful resources are transferred to the app for later cleanup.
      actions.releaseResources?.();
      stateRef.resources = pendingResources;
      const book = {
        name: file.name,
        fileId,
        libraryId,
        kind: 'file',
        format: ext,
        size: file.size,
        lastModified: file.lastModified,
        mimeType: file.type || 'application/octet-stream',
      };

      let notice = '';
      if (ext === 'pdf' && parsed.warnings?.length) {
        const pageWord = parsed.warnings.length === 1 ? 'page' : 'pages';
        notice = `${parsed.warnings.length} PDF ${pageWord} had no selectable text and may be incomplete. Image-only pages are shown when possible.`;
      } else if (ext === 'pdf') {
        notice = `${normalized.length} PDF pages are ready. Use Contents or Prev/Next to move through the document.`;
      } else if (ext === 'epub' && parsed.warnings?.length) {
        notice = parsed.warnings.join(' ');
      }
      setReaderNotice(notice);

      publishBookLoaded(book, normalized, {
        libraryItem,
        resume: {
          chapter: Math.max(0, Math.min(normalized.length - 1, Number(resumeChapter) || 0)),
          rsvpIndex: Math.max(0, Number(resumeIndex) || 0),
          scrollTop: Number(resumeScroll) || 0,
        },
        warnings: parsed.warnings || [],
        resourceUrls: pendingResources,
        notice,
      });

      if (canUseHistory() && typeof actions.onHistorySave === 'function') {
        try {
          await actions.onHistorySave({
            ...(libraryItem || {}),
            id: libraryId,
            kind: 'file',
            title: file.name,
            fileName: file.name,
            fileId,
            mimeType: file.type || 'application/octet-stream',
            format: ext,
            size: file.size,
            lastModified: file.lastModified,
            blob: file,
            chapter: Math.max(0, Number(resumeChapter) || 0),
            scrollTop: Number(resumeScroll) || 0,
            rsvpIndex: Math.max(0, Number(resumeIndex) || 0),
            lastReadAt: Date.now(),
          }, { isNew: !options.libraryItem });
        } catch (error) {
          console.error('Failed to store file in History.', error);
          reportSavingFailure('file');
        }
      }

      return true;
    } catch (error) {
      revokeObjectURLs(pendingResources, win);
      if (isStale()) {
        return false;
      }

      console.error('Failed to parse file.', error);
      showDropZone(chapters().length === 0);
      dropZone?.classList.remove('dragover');
      const detail = STATUS_PATTERNS.test(error?.message || '')
        ? error.message
        : `Could not open ${file.name}. Try EPUB, PDF, or text.`;
      setLoadIndicator(detail, true);
      keepStatusMessage = true;
      return false;
    } finally {
      if (!isStale()) {
        actions.onLoadState?.({ active: false, loadId });
        if (!keepStatusMessage) {
          setLoadIndicator('', false);
        }
      }
    }
  }

  // --- pasted text ----------------------------------------------------------
  async function handlePastedText(text, title, isResume = false, options = {}) {
    activeLoadId += 1;
    stopMode();
    actions.releaseResources?.();
    showDropZone(false);
    setLoadIndicator('Readying your text...', true);

    const libraryId = options.libraryItem?.id || makePasteId();
    const safeText = plainTextToHTML(text);
    const book = {
      name: title,
      libraryId,
      kind: 'paste',
      textLength: String(text || '').length,
    };
    const chapter = {
      title,
      content: safeText,
      originalContent: safeText,
      href: 'paste://virtual-chapter-1',
    };
    const rsvpIndex = Number.isInteger(options.libraryItem?.rsvpIndex)
      ? Math.max(0, options.libraryItem.rsvpIndex)
      : 0;
    const resume = options.libraryItem
      ? { chapter: options.libraryItem.chapter ?? 0, rsvpIndex, scrollTop: options.libraryItem.scrollTop ?? 0 }
      : { chapter: 0, rsvpIndex, scrollTop: 0 };

    let handled = false;
    if (typeof actions.onPastedText === 'function') {
      actions.onPastedText(text, title, { libraryItem: options.libraryItem, isResume, resume });
      handled = true;
    }
    publishBookLoaded(book, [chapter], {
      libraryItem: options.libraryItem || null,
      resume,
      kind: 'paste',
      text,
      handled,
      isResume,
    });

    if (canUseHistory() && typeof actions.onHistorySave === 'function') {
      try {
        await actions.onHistorySave({
          ...(options.libraryItem || {}),
          id: libraryId,
          kind: 'paste',
          title,
          textContent: text,
          chapter: resume.chapter,
          scrollTop: resume.scrollTop,
          rsvpIndex: rsvpIndex || 0,
          lastReadAt: Date.now(),
        }, { isNew: !options.libraryItem });
      } catch (error) {
        console.error('Failed to store pasted text in History.', error);
        reportSavingFailure('paste');
      }
    }

    setLoadIndicator('', false);
    return true;
  }

  // --- file picker ----------------------------------------------------------
  const uploadInput = byId('upload-btn');
  on(uploadInput, 'change', async (event) => {
    try {
      if (event.target.files?.length) {
        await handleFile(event.target.files[0]);
      }
    } finally {
      // Allow choosing the same file again after a failed or cancelled parse.
      event.target.value = '';
    }
  });

  // --- drag and drop --------------------------------------------------------
  let dragDepth = 0;

  const hasFiles = (event) => {
    const types = Array.from(event.dataTransfer?.types || []);
    return types.includes('Files');
  };

  const showDropOverlay = () => {
    dropZone?.classList.remove('hidden');
    dropZone?.classList.add('dragover');
  };

  const hideDropOverlay = () => {
    dropZone?.classList.remove('dragover');
    if (chapters().length > 0) {
      dropZone?.classList.add('hidden');
    }
  };

  const onDragEnter = (event) => {
    if (!hasFiles(event)) {
      return;
    }
    event.preventDefault();
    dragDepth += 1;
    showDropOverlay();
  };

  const onDragOver = (event) => {
    if (!hasFiles(event)) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
    showDropOverlay();
  };

  const onDragLeave = (event) => {
    if (!hasFiles(event)) {
      return;
    }
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      hideDropOverlay();
    }
  };

  const onDrop = async (event) => {
    if (!hasFiles(event)) {
      return;
    }
    event.preventDefault();
    dragDepth = 0;
    hideDropOverlay();
    if (event.dataTransfer?.files?.length) {
      await handleFile(event.dataTransfer.files[0]);
    }
  };

  if (win?.addEventListener) {
    ['dragenter', 'dragover', 'dragleave', 'drop'].forEach((type) => {
      on(win, type, (event) => {
        if (hasFiles(event)) {
          event.preventDefault();
        }
      });
    });
    on(win, 'dragenter', onDragEnter);
    on(win, 'dragover', onDragOver);
    on(win, 'dragleave', onDragLeave);
    on(win, 'drop', onDrop);
  }

  on(dropZone, 'click', (event) => {
    const interactive = event.target.closest?.('a, button, input, select, textarea');
    if (interactive) {
      return;
    }
    uploadInput?.click();
  });

  on(byId('drop-upload-trigger'), 'click', () => uploadInput?.click());

  // --- paste overlay --------------------------------------------------------
  const pasteOverlay = byId('paste-overlay');
  const pasteInput = byId('paste-input');
  const pasteTitleInput = byId('paste-title-input');

  const closePaste = () => hideOverlay(pasteOverlay);
  on(byId('paste-trigger'), 'click', () => showOverlay(pasteOverlay, pasteInput));
  on(byId('close-paste-btn'), 'click', closePaste);
  on(pasteOverlay, 'click', (event) => {
    if (event.target === pasteOverlay) {
      closePaste();
    }
  });

  on(byId('start-paste-read-btn'), 'click', () => {
    const text = pasteInput?.value?.trim();
    if (!text) {
      return;
    }
    const title = pasteTitleInput?.value?.trim() || 'Pasted Text';
    handlePastedText(text, title).catch((error) => {
      console.error('Failed to open pasted text.', error);
      setReaderNotice('Could not open the pasted text.');
    });
    closePaste();
    if (pasteInput) pasteInput.value = '';
    if (pasteTitleInput) pasteTitleInput.value = '';
  });

  // --- search hub / sources UI ---------------------------------------------
  const searchOverlay = byId('search-overlay');
  const searchInput = byId('universal-search-input');
  const sourceGrid = byId('source-grid');
  const directUrlInput = byId('direct-url-input');
  const directLoadBtn = byId('direct-load-btn');

  // Built-in source cards open the official catalog in a new tab. Custom OPDS
  // sources and catalog search use SourceManager when it offers those methods
  // (W1-D); without them the cards still link out and no extra UI appears.
  const CUSTOM_PROVIDER_PREFIX = 'custom:';
  const MAX_CATALOG_LINKS = 4;
  const FORMAT_LABELS = Object.freeze({
    'application/epub+zip': 'EPUB',
    'application/pdf': 'PDF',
    'text/html': 'HTML',
    'application/xhtml+xml': 'HTML',
    'text/plain': 'TXT',
  });
  const SEARCH_IDLE_TEXT =
    'Type a title, author, or ISBN, then choose a source. Sources open their official catalog when an in-app search is unavailable.';
  const SOURCES_EMPTY_TEXT =
    'Book sources are unavailable. Use Open File or a direct URL instead.';

  const searchBody = searchOverlay
    ? (searchOverlay.querySelector('.search-body') || searchOverlay)
    : null;
  const docQuery = (selector) => searchOverlay?.querySelector?.(selector) || null;

  let searchSeq = 0;
  let searchController = null;
  let searchTimer = null;
  let lastQuery = '';
  let lastProviderId = '';

  // Created on first render into the existing `.search-body` (ids no-op if the
  // markup already ships them). Cached because renders rebuild the manager.
  let searchStatus = docQuery('#search-status');
  let searchResults = docQuery('#search-results');
  let customForm = docQuery('#custom-source-form');
  let editingSourceId = null;
  let customConfirmation = null;
  const nameField = () => docQuery('#custom-source-name');
  const urlField = () => docQuery('#custom-source-url');
  const submitButton = () => customForm?.querySelector('button[type="submit"]');
  on(customForm, 'submit', onSubmitCustomSource);

  const setSearchError = (text) => {
    const statusEl = searchStatus
      || byId('direct-load-status')
      || byId('search-error')
      || byId('search-status')
      || docQuery('.search-status');
    if (statusEl) {
      statusEl.textContent = text || '';
      statusEl.classList.toggle('hidden', !text);
      return;
    }
    // No status element shipped yet: surface the message where users look.
    setReaderNotice(text);
  };

  /** Text-only node; existing style hooks rely on the `hidden` class. */
  const makeTextLine = (tag, className, text) => {
    const node = doc.createElement(tag);
    node.className = className;
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  };

  const setCustomError = (text = '') => {
    const node = docQuery('#custom-source-error');
    if (node) {
      node.textContent = text;
      node.classList.toggle('hidden', !text);
    } else if (text) {
      setSearchError(text);
    }
  };

  const clearCustomInputs = () => {
    const name = nameField();
    const url = urlField();
    const submit = submitButton();
    editingSourceId = null;
    if (name) name.value = '';
    if (url) url.value = '';
    if (submit) submit.textContent = 'Add OPDS source';
  };

  const isHttpsUrl = (value) => {
    if (typeof value !== 'string' || !value.trim()) {
      return false;
    }
    try {
      const parsed = new URL(value.trim());
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch (_error) {
      return false;
    }
  };

  const managerHas = (...names) => {
    try {
      return names.every((name) => typeof sources?.[name] === 'function');
    } catch (_error) {
      return false;
    }
  };

  const hasCatalogSearch = () => managerHas('search');
  const hasCustomSources = () =>
    managerHas('listCustomSources', 'saveCustomSource', 'deleteCustomSource');

  const listCustomSources = () => {
    if (!hasCustomSources()) {
      return [];
    }
    try {
      const rows = sources.listCustomSources();
      return Array.isArray(rows)
        ? rows.filter((row) => row && typeof row === 'object' && isHttpsUrl(row.url))
        : [];
    } catch (_error) {
      return [];
    }
  };

  const listProviders = () => {
    let providers;
    try {
      providers = sources?.Providers || actions.sources || [];
    } catch (_error) {
      providers = [];
    }
    if (!Array.isArray(providers)) {
      return [];
    }
    return providers.filter((provider) => provider && provider.id);
  };

  const customProviderId = (row) => String(row.providerId || `${CUSTOM_PROVIDER_PREFIX}${row.id}`);

  const makeCard = (provider) => {
    const card = doc.createElement('button');
    card.type = 'button';
    card.className = 'source-card';
    card.dataset.providerId = String(provider.id);
    if (provider.custom) {
      card.classList.add('source-custom');
    }

    const name = doc.createElement('h4');
    name.textContent = provider.name || 'Source';
    const description = doc.createElement('p');
    description.textContent = provider.description || '';
    const tags = doc.createElement('div');
    tags.className = 'source-tags';
    (Array.isArray(provider.categories) ? provider.categories : []).forEach((category) => {
      const tag = doc.createElement('span');
      tag.className = 'source-tag';
      tag.textContent = String(category);
      tags.appendChild(tag);
    });
    card.append(name, description, tags);
    return card;
  };

  const makeButton = (text, className, onClick) => {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = text;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      onClick();
    });
    return button;
  };

  const abortSearch = () => {
    if (searchTimer !== null) {
      win?.clearTimeout?.(searchTimer);
      searchTimer = null;
    }
    searchSeq += 1;
    searchController?.abort?.();
    searchController = null;
  };

  const setSearchIdle = () => {
    if (!searchResults) {
      return;
    }
    searchResults.textContent = '';
    searchResults.classList.add('hidden');
    searchResults.removeAttribute('aria-busy');
  };

  const resetSearchResults = () => {
    abortSearch();
    setSearchIdle();
    setSearchError('');
    setCustomError('');
  };

  /** Adds the status line and results region below the source grid once. */
  const ensureSearchRegion = () => {
    if (!searchBody || searchResults?.isConnected) {
      return;
    }
    searchStatus = searchStatus || makeTextLine('p', 'search-status', '');
    searchResults = searchResults || makeTextLine('div', 'search-results hidden', '');
    const region = doc.createElement('div');
    region.className = 'search-region';
    if (!searchStatus.parentNode) {
      searchStatus.id = 'search-status';
      searchStatus.setAttribute('role', 'status');
      searchStatus.setAttribute('aria-live', 'polite');
      region.appendChild(searchStatus);
    }
    if (!searchResults.parentNode) {
      searchResults.id = 'search-results';
      searchResults.setAttribute('aria-live', 'polite');
      region.appendChild(searchResults);
    }
    if (!region.childNodes.length) {
      return;
    }
    const anchor = sourceGrid?.nextSibling;
    if (anchor && anchor.parentNode === searchBody) {
      searchBody.insertBefore(region, anchor);
    } else {
      searchBody.appendChild(region);
    }
  };

  const providerFor = (providerId) => {
    const builtIn = listProviders().find((candidate) => String(candidate.id) === providerId);
    if (builtIn) {
      return builtIn;
    }
    const row = listCustomSources().find((candidate) => customProviderId(candidate) === providerId
      || String(candidate.id) === providerId);
    return row ? { id: customProviderId(row), name: row.name, custom: true } : null;
  };

  const renderCustomCards = () => {
    listCustomSources().forEach((row) => {
      const provider = {
        id: customProviderId(row),
        name: row.name,
        description: `Custom OPDS catalog: ${new URL(row.url.trim()).hostname}`,
        categories: ['Custom', 'OPDS'],
        custom: true,
      };
      const card = makeCard(provider);
      card.addEventListener('click', () => {
        if (hasCatalogSearch()) {
          runSearch(provider).catch(() => {});
        } else if (isHttpsUrl(row.url)) {
          win?.open?.(row.url.trim(), '_blank', 'noopener,noreferrer');
        }
      });
      sourceGrid.appendChild(card);
    });
  };

  const renderCustomManager = () => {
    if (!hasCustomSources() || !searchBody) {
      return;
    }
    const section = docQuery('#custom-sources') || doc.createElement('section');
    section.className = 'custom-sources';
    section.id = 'custom-sources';

    const list = doc.createElement('div');
    list.className = 'custom-source-list';
    list.id = 'custom-source-list';

    const rows = listCustomSources();
    if (!rows.length) {
      const empty = doc.createElement('p');
      empty.className = 'custom-source-empty';
      empty.textContent = 'No custom OPDS catalogs yet.';
      list.appendChild(empty);
    }
    rows.forEach((row) => {
      const item = doc.createElement('div');
      item.className = 'custom-source-item';
      item.dataset.sourceId = String(row.id);
      const label = doc.createElement('span');
      label.className = 'custom-source-name';
      label.textContent = row.name;
      const edit = makeButton('Edit', 'custom-source-edit', () => {
        const name = nameField();
        const url = urlField();
        const submit = submitButton();
        editingSourceId = row.id;
        if (name) name.value = row.name;
        if (url) url.value = row.url;
        if (submit) submit.textContent = 'Save OPDS source';
        setCustomError('');
        (name || url)?.focus?.();
      });
      edit.setAttribute('aria-label', `Edit ${row.name}`);
      const remove = makeButton('Delete', 'custom-source-delete', () => {
        customConfirmation?.cancel();
        customConfirmation = confirmInline({
          doc,
          focusTarget: remove,
          message: `Delete "${row.name}"?`,
          confirmLabel: 'Delete',
          onConfirm: () => deleteCustomSource(row),
          onResolve: () => { customConfirmation = null; },
        });
      });
      remove.setAttribute('aria-label', `Delete ${row.name}`);
      item.append(label, edit, remove);
      list.appendChild(item);
    });

    customForm ||= createCustomForm();
    section.replaceChildren(list, customForm);

    const anchor = docQuery('.url-load-section');
    if (anchor && anchor.parentNode === searchBody) {
      searchBody.insertBefore(section, anchor);
    } else {
      searchBody.appendChild(section);
    }
    customForm.classList.remove('hidden');
  };

  function createCustomForm() {
    const form = doc.createElement('form');
    form.id = 'custom-source-form';
    form.className = 'custom-source-form';
    const nameField = doc.createElement('input');
    nameField.type = 'text';
    nameField.id = 'custom-source-name';
    nameField.maxLength = 80;
    nameField.placeholder = 'Catalog name';
    nameField.setAttribute('aria-label', 'Catalog name');
    const urlField = doc.createElement('input');
    urlField.type = 'url';
    urlField.id = 'custom-source-url';
    urlField.placeholder = 'https://example.org/opds';
    urlField.setAttribute('aria-label', 'HTTPS OPDS catalog URL');
    const add = doc.createElement('button');
    add.type = 'submit';
    add.textContent = 'Add OPDS source';
    const error = doc.createElement('p');
    error.id = 'custom-source-error';
    error.className = 'custom-source-error hidden';
    error.setAttribute('role', 'alert');
    form.append(nameField, urlField, add, error);
    on(form, 'submit', onSubmitCustomSource);
    return form;
  }

  const appendLink = (parent, className, href, text) => {
    const link = doc.createElement('a');
    link.className = className;
    link.href = href.trim();
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = text;
    parent.appendChild(link);
  };

  const renderResults = (provider, result) => {
    if (!searchResults) {
      return;
    }
    abortSearch();
    setSearchError('');
    searchResults.textContent = '';
    searchResults.classList.remove('hidden');
    searchResults.removeAttribute('aria-busy');

    const entries = Array.isArray(result?.entries) ? result.entries : [];
    if (!entries.length) {
      const empty = doc.createElement('p');
      empty.className = 'search-empty';
      empty.textContent = lastQuery
        ? `No results for "${lastQuery}" in ${provider.name || 'this source'}.`
        : `No books are listed in ${provider.name || 'this source'}.`;
      searchResults.appendChild(empty);
    }

    entries.forEach((entry) => {
      if (!entry || typeof entry !== 'object') {
        return;
      }
      const item = doc.createElement('div');
      item.className = 'search-result';
      const title = doc.createElement('h4');
      title.className = 'search-result-title';
      title.textContent = String(entry.title || 'Untitled');
      item.appendChild(title);

      const authors = (Array.isArray(entry.authors) ? entry.authors : [])
        .map((author) => String(author || '').trim())
        .filter(Boolean);
      if (authors.length) {
        const byline = doc.createElement('p');
        byline.className = 'search-result-authors';
        byline.textContent = authors.join(', ');
        item.appendChild(byline);
      }
      if (entry.summary) {
        const summary = doc.createElement('p');
        summary.className = 'search-result-summary';
        summary.textContent = String(entry.summary);
        item.appendChild(summary);
      }

      const actionsRow = doc.createElement('div');
      actionsRow.className = 'search-result-actions';
      const formats = entry.formats && typeof entry.formats === 'object' ? entry.formats : {};
      Object.entries(formats)
        .filter(([, href]) => isHttpsUrl(href))
        .slice(0, MAX_CATALOG_LINKS)
        .forEach(([mime, href]) => {
          const label = FORMAT_LABELS[mime] || 'file';
          appendLink(actionsRow, 'search-result-link', href, `Download ${label}`);
        });
      if (isHttpsUrl(entry.url)) {
        appendLink(actionsRow, 'search-result-link', entry.url, 'Open page');
      }
      if (actionsRow.childNodes.length) {
        item.appendChild(actionsRow);
      }
      searchResults.appendChild(item);
    });

    if (isHttpsUrl(result?.officialUrl)) {
      const footer = doc.createElement('p');
      footer.className = 'search-official';
      appendLink(footer, 'search-official-link', result.officialUrl, 'Open the official catalog');
      searchResults.appendChild(footer);
    }
  };

  const renderSources = () => {
    if (!sourceGrid) {
      return;
    }
    const providers = listProviders();
    sourceGrid.textContent = '';
    providers.forEach((provider) => {
      const card = makeCard(provider);
      card.addEventListener('click', () => {
        const query = (searchInput?.value || '').trim();
        if (hasCatalogSearch()) {
          runSearch(provider).catch(() => {});
          return;
        }
        const url = sources?.getSearchUrl?.(provider.id, query || 'books');
        if (!isHttpsUrl(url)) {
          setSearchError(`No search link is available for ${provider.name || 'this source'}.`);
          return;
        }
        win?.open?.(url.trim(), '_blank', 'noopener,noreferrer');
      });
      sourceGrid.appendChild(card);
    });

    renderCustomCards();

    if (!providers.length && !listCustomSources().length) {
      const empty = doc.createElement('p');
      empty.className = 'source-empty';
      empty.textContent = SOURCES_EMPTY_TEXT;
      sourceGrid.appendChild(empty);
    }

    renderCustomManager();
    ensureSearchRegion();
    if (searchStatus && !searchStatus.textContent) {
      setSearchError(SEARCH_IDLE_TEXT);
    }
  };

  const describeSearchError = (error, provider) => {
    const name = provider.name || 'This source';
    const message = String(error?.message || '').trim();
    return message || `Could not search ${name}.`;
  };

  const runSearch = (provider) => {
    if (!provider || !hasCatalogSearch() || !searchResults) {
      return Promise.resolve(false);
    }
    abortSearch();
    const seq = searchSeq;
    const controller = new win.AbortController();
    searchController = controller;
    const query = (searchInput?.value || '').trim();
    lastQuery = query;
    lastProviderId = String(provider.id);

    setSearchError('');
    searchResults.textContent = '';
    searchResults.classList.remove('hidden');
    searchResults.setAttribute('aria-busy', 'true');
    const loading = doc.createElement('p');
    loading.className = 'search-loading';
    loading.textContent = query
      ? `Searching ${provider.name || 'catalog'}...`
      : `Loading ${provider.name || 'catalog'}...`;
    searchResults.appendChild(loading);

    const current = () => seq === searchSeq && controller === searchController;
    const started = Promise.resolve().then(() =>
      sources.search(String(provider.id), query, { signal: controller.signal }));
    return started
      .then((result) => {
        if (!current()) {
          return false;
        }
        searchController = null;
        lastQuery = String(result?.query ?? query);
        renderResults(provider, result);
        return true;
      })
      .catch((error) => {
        if (!current()) {
          return false;
        }
        searchController = null;
        if (error?.name === 'AbortError' || error?.code === 'ABORTED') {
          return false;
        }
        setSearchIdle();
        setSearchError(describeSearchError(error, provider));
        const official = listCustomSources().find((row) => customProviderId(row) === provider.id)?.url
          || sources.getSearchUrl?.(provider.id, query || 'books');
        if (isHttpsUrl(official)) {
          searchResults.classList.remove('hidden');
          appendLink(searchResults, 'search-official-link', official, 'Open the official catalog');
        }
        return false;
      });
  };

  const scheduleSearch = () => {
    const provider = providerFor(lastProviderId);
    if (!provider || !hasCatalogSearch()) {
      setSearchError(SEARCH_IDLE_TEXT);
      return;
    }
    abortSearch();
    const seq = searchSeq;
    searchTimer = win?.setTimeout?.(() => {
      searchTimer = null;
      if (seq === searchSeq) {
        runSearch(provider).catch(() => {});
      }
    }, 300) ?? null;
  };

  function saveCustomSource(input) {
    setCustomError('');
    if (!isHttpsUrl(input?.url)) {
      setCustomError('Enter an HTTPS OPDS catalog URL.');
      return false;
    }
    try {
      sources.saveCustomSource(input);
    } catch (error) {
      setCustomError(String(error?.message || 'Could not save this source.'));
      return false;
    }
    clearCustomInputs();
    resetSearchResults();
    renderSources();
    return true;
  }

  function deleteCustomSource(row) {
    try {
      sources.deleteCustomSource(row.id);
    } catch (error) {
      setCustomError(String(error?.message || 'Could not delete this source.'));
      return false;
    }
    if (lastProviderId === customProviderId(row) || lastProviderId === String(row.id)) {
      lastProviderId = '';
      resetSearchResults();
    }
    renderSources();
    return true;
  }

  function onSubmitCustomSource(event) {
    event?.preventDefault?.();
    saveCustomSource({
      name: (nameField()?.value || '').trim(),
      url: (urlField()?.value || '').trim(),
      ...(editingSourceId ? { id: editingSourceId } : {}),
    });
  }

  const openHub = () => {
    resetSearchResults();
    renderSources();
    showOverlay(searchOverlay, searchInput);
  };

  const closeHub = () => hideOverlay(searchOverlay);
  on(searchOverlay, 'readrot:overlay-hidden', () => {
    resetSearchResults();
    customConfirmation?.cancel();
  });

  on(byId('search-trigger'), 'click', openHub);
  on(byId('close-search-btn'), 'click', closeHub);
  on(searchOverlay, 'click', (event) => {
    if (event.target === searchOverlay) {
      closeHub();
    }
  });
  on(searchInput, 'input', scheduleSearch);
  on(byId('clear-search-btn'), 'click', () => {
    if (searchInput) searchInput.value = '';
    resetSearchResults();
  });

  const loadDirectBook = async () => {
    const url = (directUrlInput?.value || '').trim();
    if (!url || directLoadInFlight) {
      return false;
    }

    directLoadInFlight = true;
    const requestVersion = activeLoadId;
    if (directLoadBtn) directLoadBtn.disabled = true;
    let fileLoadStarted = false;
    setSearchError('');
    setLoadIndicator('Attempting to fetch book...', true);
    try {
      const remoteFile = await sources.fetchBookFromUrl(url);
      if (requestVersion !== activeLoadId) return false;
      const file = new win.File([remoteFile.arrayBuffer], remoteFile.fileName, {
        type: remoteFile.contentType || 'application/octet-stream',
      });
      fileLoadStarted = true;
      if (await handleFile(file)) {
        closeHub();
        return true;
      }
      return false;
    } catch (error) {
      if (requestVersion !== activeLoadId) return false;
      const message = error?.message || 'Could not fetch that book.';
      setSearchError(message);
      setReaderNotice(message);
      return false;
    } finally {
      directLoadInFlight = false;
      if (directLoadBtn) directLoadBtn.disabled = false;
      if (!fileLoadStarted && requestVersion === activeLoadId) {
        setLoadIndicator('', false);
      }
    }
  };

  on(directLoadBtn, 'click', () => loadDirectBook());
  on(directUrlInput, 'keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      loadDirectBook();
    }
  });

  // Delegated shortcut for markup added after init (e.g. upload menu rows).
  on(root, 'click', (event) => {
    const trigger = event.target?.closest?.('[data-upload-action]');
    if (trigger) {
      const action = trigger.dataset.uploadAction;
      if (action === 'file') uploadInput?.click();
      if (action === 'paste') showOverlay(pasteOverlay, pasteInput);
      if (action === 'search') openHub();
    }
  });

  const setDropZoneVisible = (visible) => {
    dropZone?.classList.toggle('hidden', !visible);
  };

  return {
    handleFile,
    handlePastedText,
    openHub,
    closeHub,
    renderSources,
    loadDirectBook,
    searchSource: (provider) => runSearch(provider),
    saveCustomSource,
    deleteCustomSource,
    /** Cancels any in-flight catalog search and drops its late result. */
    abortSearch,
    openFilePicker: () => uploadInput?.click(),
    showDropZone: setDropZoneVisible,
    setLoadIndicator,
    setNotice: setReaderNotice,
    getExtension: getFileExtension,
    /** Invalidates any in-flight import so its results are discarded. */
    cancelLoads() {
      activeLoadId += 1;
      return activeLoadId;
    },
    getActiveLoadId: () => activeLoadId,
    destroy() {
      // Resolve any pending fetch so its late result cannot apply.
      activeLoadId += 1;
      directLoadInFlight = false;
      abortSearch();
      customConfirmation?.cancel();
      disposers.splice(0).forEach((dispose) => dispose());
    },
  };
}
