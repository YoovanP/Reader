import {
  AppState,
  getChapterScroll,
  initStorage,
  restoreProgress,
  saveProgress,
  saveReaderState,
  saveSettings,
  setChapterScroll,
  clearResources,
} from './utils/storage.js';
import {
  clearLibraryItems,
  deleteLibraryItem,
  getLibraryItem,
  getLibraryItems,
  makeFileId,
  makePasteId,
  putLibraryItem,
  updateLibraryProgress as patchLibraryProgress,
} from './utils/library.js';
import { escapeHTML, plainTextToHTML } from './utils/html.js';
import {
  hideAllOverlays,
  hideOverlay,
  initOverlayAccessibility,
  showOverlay,
} from './ui/overlay.js';
import { parsePDF } from './parser/pdf.js';
import { parseEPUB } from './parser/epub.js';
import { parseTextFormats } from './parser/text.js';
import {
  decreaseWPM,
  increaseWPM,
  initRSVPMode,
  pauseRSVP,
  skipBackward,
  skipForward,
  togglePlayPause,
} from './modes/rsvp.js';
import { applyROTTransforms, initROTMode } from './modes/rot.js';
import { applyBionicFormatting } from './modes/bionic.js';
import { initSettings } from './ui/settings.js';
import { SourceManager } from './sources/manager.js';

let wakeLock = null;
let tocCollapsed = true;
let pagedTouchStartX = 0;
let pagedTouchStartY = 0;
let pagedSnapTimer = null;
let libraryProgressTimer = null;
let readerProgressTimer = null;
let suppressLibrarySave = false;
let activeLoadId = 0;
const MAX_LOCAL_FILE_BYTES = 250 * 1024 * 1024;

function setLoadIndicator(text = '', visible = false) {
  const el = document.getElementById('load-indicator');
  if (!el) {
    return;
  }
  el.textContent = text;
  el.classList.toggle('hidden', !visible);
}

function setReaderNotice(text = '') {
  const el = document.getElementById('reader-notice');
  if (!el) {
    return;
  }
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

function getFileExtension(file) {
  const ext = file.name.toLowerCase().split('.').pop();
  if (ext && ext !== file.name.toLowerCase()) {
    return ext;
  }

  const mime = (file.type || '').toLowerCase();
  if (mime.includes('pdf')) return 'pdf';
  if (mime.includes('epub')) return 'epub';
  if (mime.includes('markdown')) return 'md';
  if (mime.includes('html')) return 'html';
  if (mime.includes('xml')) return 'xml';
  if (mime.includes('json')) return 'json';
  if (mime.startsWith('text/')) return 'txt';
  return '';
}

function isCompactLayout() {
  return window.matchMedia('(max-width: 900px), (orientation: portrait)').matches;
}

document.addEventListener('DOMContentLoaded', () => {
  initStorage();
  initOverlayAccessibility();

  initSettings({
    onTraversalChange: () => {
      renderClassicReader();
      if (AppState.mode === 'rsvp') {
        initRSVPMode(getActiveRSVPText());
      }
    },
    onFullscreen: () => toggleFullscreen(),
    onKeepAwakeChange: () => syncWakeLock(),
    onHistoryChange: () => syncHistoryAvailability(),
  });

  registerServiceWorker();
  bindToolbar();
  bindFileInput();
  bindDropZone();
  bindKeyboardShortcuts();
  bindScrollProgress();
  bindPagedTraversal();
  bindSearchHub();
  bindIntralinks();
  bindPasteHub();
  bindLibraryHub();
  bindWakeLockLifecycle();
  window.addEventListener('resize', syncTOCVisibility);

  const modeSwitcher = document.getElementById('mode-switcher');
  modeSwitcher.addEventListener('change', (e) => {
    AppState.mode = e.target.value;
    if (AppState.mode === 'rot') {
      AppState.rot.active = true;
    } else {
      AppState.rot.active = false;
    }
    updateModeUI();
  });

  updateModeUI();
  syncWakeLock();
  syncHistoryAvailability();
});

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') {
    return;
  }

  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./service-worker.js').catch((error) => {
      console.warn('Service worker registration failed:', error);
    });
  });
}

async function syncWakeLock() {
  const shouldKeepAwake = !!AppState.settings.keepAwake && document.visibilityState === 'visible';

  if (!shouldKeepAwake || !('wakeLock' in navigator)) {
    if (wakeLock) {
      try {
        await wakeLock.release();
      } catch (_) {
        // The browser may have already released the lock.
      }
      wakeLock = null;
    }
    return;
  }

  if (wakeLock) {
    return;
  }

  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
    });
  } catch (error) {
    console.warn('Screen Wake Lock unavailable:', error);
  }
}

function bindWakeLockLifecycle() {
  document.addEventListener('visibilitychange', () => {
    syncWakeLock();
  });

  ['pointerdown', 'keydown', 'touchstart'].forEach((eventName) => {
    document.addEventListener(eventName, () => {
      syncWakeLock();
    }, { passive: true });
  });
}

function bindToolbar() {
  const uploadTrigger = document.getElementById('upload-trigger');
  const uploadMenu = document.getElementById('upload-menu');
  const closeUploadMenu = () => {
    uploadMenu?.classList.add('hidden');
    uploadTrigger?.setAttribute('aria-expanded', 'false');
  };
  const toggleUploadMenu = () => {
    const isOpen = !uploadMenu?.classList.contains('hidden');
    uploadMenu?.classList.toggle('hidden', isOpen);
    uploadTrigger?.setAttribute('aria-expanded', String(!isOpen));
  };

  uploadTrigger?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleUploadMenu();
  });

  document.getElementById('upload-file-action')?.addEventListener('click', () => {
    closeUploadMenu();
    document.getElementById('upload-btn').click();
  });

  document.getElementById('upload-paste-action')?.addEventListener('click', () => {
    closeUploadMenu();
    document.getElementById('paste-trigger')?.click();
  });

  document.getElementById('upload-search-action')?.addEventListener('click', () => {
    closeUploadMenu();
    document.getElementById('search-trigger')?.click();
  });

  document.getElementById('drop-upload-trigger')?.addEventListener('click', () => {
    document.getElementById('upload-btn').click();
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest?.('.upload-menu')) {
      closeUploadMenu();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeUploadMenu();
    }
  });

  document.getElementById('toc-toggle')?.addEventListener('click', () => {
    tocCollapsed = !tocCollapsed;
    syncTOCVisibility();
  });

  document.getElementById('mobile-menu-btn')?.addEventListener('click', () => {
    tocCollapsed = !tocCollapsed;
    syncTOCVisibility();
  });

  document.addEventListener('click', (e) => {
    if (!isCompactLayout() || tocCollapsed) {
      return;
    }
    const target = e.target;
    const clickedTOC = target.closest?.('#toc-sidebar, #toc-toggle, #mobile-menu-btn');
    if (!clickedTOC) {
      tocCollapsed = true;
      syncTOCVisibility();
    }
  });

  document.getElementById('prev-chapter').addEventListener('click', () => {
    navigateChapter(-1);
  });

  document.getElementById('next-chapter').addEventListener('click', () => {
    navigateChapter(1);
  });

  document.getElementById('fullscreen-btn').addEventListener('click', () => {
    toggleFullscreen();
  });

  document.getElementById('hide-toolbar-btn').addEventListener('click', () => {
    AppState.settings.hideToolbar = !AppState.settings.hideToolbar;
    const checkbox = document.getElementById('hide-toolbar-setting');
    if (checkbox) {
      checkbox.checked = AppState.settings.hideToolbar;
    }
    saveSettings();
  });

  document.getElementById('restore-toolbar-btn').addEventListener('click', () => {
    AppState.settings.hideToolbar = false;
    const checkbox = document.getElementById('hide-toolbar-setting');
    if (checkbox) {
      checkbox.checked = false;
    }
    saveSettings();
  });

  initROTMode(
    () => {
      if (AppState.mode !== 'rot') {
        AppState.rot.active = false;
        return;
      }
      AppState.rot.active = true;
      renderClassicReader();
      if (AppState.mode === 'rsvp') {
        initRSVPMode(getActiveRSVPText());
      }
    },
    () => {
      AppState.rot.active = false;
      renderClassicReader();
      if (AppState.mode === 'rsvp') {
        initRSVPMode(getActiveRSVPText());
      }
    },
  );
}

function syncHistoryAvailability() {
  const enabled = AppState.settings.historyEnabled !== false;
  document.getElementById('library-trigger')?.classList.toggle('hidden', !enabled);
  if (!enabled) {
    hideOverlay('library-overlay');
  }
}

function syncTOCVisibility() {
  const hasChapters = AppState.chapters.length > 0;
  const sidebar = document.getElementById('toc-sidebar');
  const desktopToggle = document.getElementById('toc-toggle');
  const mobileToggle = document.getElementById('mobile-menu-btn');
  const mobileArrow = tocCollapsed ? '›' : '‹';

  desktopToggle?.classList.toggle('available', hasChapters);
  desktopToggle?.classList.toggle('active', hasChapters && !tocCollapsed);
  mobileToggle?.classList.toggle('hidden', !hasChapters);
  mobileToggle?.classList.toggle('active', hasChapters && !tocCollapsed);
  if (mobileToggle) {
    mobileToggle.textContent = isCompactLayout() ? mobileArrow : 'Contents';
    mobileToggle.setAttribute('aria-label', tocCollapsed ? 'Open contents' : 'Close contents');
    mobileToggle.title = tocCollapsed ? 'Open contents' : 'Close contents';
  }

  if (!hasChapters || tocCollapsed) {
    sidebar?.classList.add('hidden');
    sidebar?.classList.remove('visible');
    return;
  }

  sidebar?.classList.remove('hidden');
  sidebar?.classList.add('visible');
}

function bindPasteHub() {
  const pasteTrigger = document.getElementById('paste-trigger');
  const pasteOverlay = document.getElementById('paste-overlay');
  const closePasteBtn = document.getElementById('close-paste-btn');
  const startPasteReadBtn = document.getElementById('start-paste-read-btn');
  const pasteInput = document.getElementById('paste-input');
  const pasteTitleInput = document.getElementById('paste-title-input');

  pasteTrigger.addEventListener('click', () => {
    showOverlay(pasteOverlay, pasteInput);
  });

  closePasteBtn.addEventListener('click', () => {
    hideOverlay(pasteOverlay);
  });

  pasteOverlay.addEventListener('click', (e) => {
    if (e.target === pasteOverlay) {
      hideOverlay(pasteOverlay);
    }
  });

  startPasteReadBtn.addEventListener('click', () => {
    const text = pasteInput.value.trim();
    if (!text) return;

    const title = pasteTitleInput.value.trim() || 'Pasted Text';
    handlePastedText(text, title);
    hideOverlay(pasteOverlay);
    
    // Clear the inputs for next use
    pasteInput.value = '';
    pasteTitleInput.value = '';
  });
}

async function handlePastedText(text, title, isResume = false, options = {}) {
  activeLoadId += 1;
  clearResources();
  document.getElementById('drop-zone').classList.add('hidden');
  setLoadIndicator('Readying your text...', true);

  const libraryId = options.libraryItem?.id || makePasteId();
  AppState.book = { name: title, libraryId, kind: 'paste' };
  
  const safeText = plainTextToHTML(text);

  const chapter = {
    title: title,
    content: safeText,
    originalContent: safeText,
    href: 'paste://virtual-chapter-1',
  };

  AppState.chapters = [chapter];
  AppState.currentChapter = 0;
  AppState.rsvp.index = Number.isInteger(options.libraryItem?.rsvpIndex) ? options.libraryItem.rsvpIndex : 0;
  tocCollapsed = isCompactLayout();
  
  saveReaderState();
  renderClassicReader();
  
  if (AppState.mode === 'rsvp') {
    initRSVPMode(getActiveRSVPText());
  }
  
  if (!isResume) {
    updateHistoryProgress();
  }

  if (options.libraryItem?.scrollTop) {
    requestAnimationFrame(() => {
      document.getElementById('reader-area').scrollTop = options.libraryItem.scrollTop;
    });
  }

  if (!suppressLibrarySave && AppState.settings.historyEnabled !== false) {
    try {
      await putLibraryItem({
        ...(options.libraryItem || {}),
        id: libraryId,
        kind: 'paste',
        title,
        textContent: text,
        chapter: AppState.currentChapter,
        scrollTop: document.getElementById('reader-area').scrollTop || 0,
        rsvpIndex: AppState.rsvp.index || 0,
        lastReadAt: Date.now(),
      });
    } catch (error) {
      console.error('Failed to store pasted text in History.', error);
      alert('This text is readable now, but it could not be saved to History.');
    }
  }
  
  setLoadIndicator('', false);
}

function bindSearchHub() {
  const trigger = document.getElementById('search-trigger');
  const overlay = document.getElementById('search-overlay');
  const closeBtn = document.getElementById('close-search-btn');
  const clearBtn = document.getElementById('clear-search-btn');
  const searchInput = document.getElementById('universal-search-input');
  const grid = document.getElementById('source-grid');
  const directUrlInput = document.getElementById('direct-url-input');
  const directLoadBtn = document.getElementById('direct-load-btn');

  const openHub = () => {
    renderSources();
    showOverlay(overlay, searchInput);
  };

  const closeHub = () => {
    hideOverlay(overlay);
  };

  const renderSources = () => {
    const query = searchInput.value.trim();
    grid.innerHTML = '';
    
    SourceManager.Providers.forEach((provider) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'source-card';
      card.innerHTML = `
        <h4>${provider.name}</h4>
        <p>${provider.description}</p>
        <div class="source-tags">
          ${provider.categories.map(cat => `<span class="source-tag">${cat}</span>`).join('')}
        </div>
      `;
      
      card.addEventListener('click', () => {
        const url = SourceManager.getSearchUrl(provider.id, query || 'books');
        window.open(url, '_blank', 'noopener,noreferrer');
      });
      
      grid.appendChild(card);
    });
  };

  trigger?.addEventListener('click', openHub);
  closeBtn?.addEventListener('click', closeHub);
  overlay?.addEventListener('click', (e) => {
    if (e.target === overlay) closeHub();
  });

  searchInput?.addEventListener('input', renderSources);
  clearBtn?.addEventListener('click', () => {
    searchInput.value = '';
    renderSources();
  });

  let directLoadInFlight = false;
  const loadDirectBook = async () => {
    const url = directUrlInput.value.trim();
    if (!url || directLoadInFlight) return;

    directLoadInFlight = true;
    directLoadBtn.disabled = true;
    let fileLoadStarted = false;
    setLoadIndicator('Attempting to fetch book...', true);
    try {
      const remoteFile = await SourceManager.fetchBookFromUrl(url);
      const file = new File([remoteFile.arrayBuffer], remoteFile.fileName, {
        type: remoteFile.contentType || 'application/octet-stream',
      });
      fileLoadStarted = true;
      if (await handleFile(file)) {
        closeHub();
      }
    } catch (error) {
      alert(error.message);
    } finally {
      directLoadInFlight = false;
      directLoadBtn.disabled = false;
      if (!fileLoadStarted) {
        setLoadIndicator('', false);
      }
    }
  };

  directLoadBtn?.addEventListener('click', loadDirectBook);
  directUrlInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      loadDirectBook();
    }
  });
}

function bindFileInput() {
  const uploadBtn = document.getElementById('upload-btn');
  uploadBtn.addEventListener('change', async (e) => {
    try {
      if (e.target.files.length) {
        await handleFile(e.target.files[0]);
      }
    } finally {
      // Allow choosing the same file again after a failed or cancelled parse.
      e.target.value = '';
    }
  });
}

function bindDropZone() {
  const dropZone = document.getElementById('drop-zone');
  const uploadInput = document.getElementById('upload-btn');
  let dragDepth = 0;

  const openFilePicker = () => {
    uploadInput?.click();
  };

  dropZone.addEventListener('click', (e) => {
    const interactive = e.target.closest('a, button, input, select, textarea');
    if (interactive) {
      return;
    }
    openFilePicker();
  });

  const hasFiles = (event) => {
    const types = Array.from(event.dataTransfer?.types || []);
    return types.includes('Files');
  };

  const showDropOverlay = () => {
    dropZone.classList.remove('hidden');
    dropZone.classList.add('dragover');
  };

  const hideDropOverlay = () => {
    dropZone.classList.remove('dragover');
    if (AppState.chapters.length > 0) {
      dropZone.classList.add('hidden');
    }
  };

  const onDragEnter = (e) => {
    if (!hasFiles(e)) {
      return;
    }
    e.preventDefault();
    dragDepth += 1;
    showDropOverlay();
  };

  const onDragOver = (e) => {
    if (!hasFiles(e)) {
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    showDropOverlay();
  };

  const onDragLeave = (e) => {
    if (!hasFiles(e)) {
      return;
    }
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      hideDropOverlay();
    }
  };

  const onDrop = async (e) => {
    if (!hasFiles(e)) {
      return;
    }
    e.preventDefault();
    dragDepth = 0;
    hideDropOverlay();
    if (e.dataTransfer.files.length) {
      await handleFile(e.dataTransfer.files[0]);
    }
  };

  ['dragenter', 'dragover', 'dragleave', 'drop'].forEach((eventName) => {
    window.addEventListener(eventName, (e) => {
      if (hasFiles(e)) {
        e.preventDefault();
      }
    });
  });

  window.addEventListener('dragenter', onDragEnter);
  window.addEventListener('dragover', onDragOver);
  window.addEventListener('dragleave', onDragLeave);
  window.addEventListener('drop', onDrop);

}

function bindIntralinks() {
  const readerArea = document.getElementById('reader-area');
  readerArea.addEventListener('click', (e) => {
    const link = e.target.closest('a');
    if (!link) return;

    const href = link.getAttribute('href');
    if (!href) return;

    // Handle internal anchors (starts with #)
    if (href.startsWith('#')) {
      e.preventDefault();
      scrollToId(href.substring(1));
      return;
    }

    // Handle cross-chapter or external-to-internal links
    // typical EPUB href="chapter1.xhtml#part2"
    const [path, hash] = href.split('#');
    if (!path.includes('://') && path.trim().length > 0) {
      // Find chapter by href
      const chapterIdx = AppState.chapters.findIndex(c => 
        c.href === path || 
        c.href.endsWith('/' + path) || 
        path.endsWith('/' + c.href)
      );

      if (chapterIdx !== -1) {
        e.preventDefault();
        AppState.currentChapter = chapterIdx;
        saveReaderState();
        renderClassicReader();
        
        if (hash) {
          // Wait for render to complete
          setTimeout(() => scrollToId(hash), 50);
        }
      }
    }
  });
}

function scrollToId(id) {
  const readerArea = document.getElementById('reader-area');
  const target = document.getElementById(id);
  if (target) {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else {
    // Fallback: search within the chapter panel if multi-panel mode
    const panel = document.querySelector(`.chapter-panel [id="${id}"]`);
    panel?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function bindScrollProgress() {
  const readerArea = document.getElementById('reader-area');
  document.addEventListener('readrot:rsvp-progress', () => {
    scheduleLibraryProgressUpdate(750);
  });
  readerArea.addEventListener('scroll', () => {
    if (AppState.mode !== 'classic' && AppState.mode !== 'rot' && AppState.mode !== 'bionic') {
      return;
    }

    const max = Math.max(1, readerArea.scrollHeight - readerArea.clientHeight);
    const pct = Math.max(0, Math.min(100, (readerArea.scrollTop / max) * 100));
    AppState.progress.scrollPercent = pct;
    document.getElementById('progress-bar').style.width = `${pct}%`;

    if (AppState.settings.traversalMode === 'scroll') {
      syncContinuousChapterFromScroll(readerArea);
      if (AppState.settings.chapterMode === 'divided') {
        setChapterScroll(AppState.currentChapter, readerArea.scrollTop);
      }
      scheduleReaderProgressSave();
    }
  }, { passive: true });

  window.addEventListener('pagehide', flushReaderProgress);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushReaderProgress();
    }
  });
}

function scheduleReaderProgressSave(delay = 300) {
  clearTimeout(readerProgressTimer);
  readerProgressTimer = setTimeout(flushReaderProgress, delay);
}

function flushReaderProgress() {
  clearTimeout(readerProgressTimer);
  readerProgressTimer = null;
  if (!AppState.book || !AppState.chapters.length) {
    return;
  }

  const readerArea = document.getElementById('reader-area');
  const scrollTop = readerArea?.scrollTop || 0;
  saveReaderState();
  saveProgress(AppState.book.name, AppState.currentChapter, AppState.rsvp.index, scrollTop);
  scheduleLibraryProgressUpdate(0);
}

function syncContinuousChapterFromScroll(readerArea) {
  if (AppState.settings.chapterMode !== 'continuous' || AppState.settings.traversalMode !== 'scroll') {
    return;
  }

  const sections = [...document.querySelectorAll('#classic-reader .chapter-section')];
  if (!sections.length) {
    return;
  }

  const marker = readerArea.scrollTop + readerArea.clientHeight * 0.25;
  let activeIndex = 0;
  for (const section of sections) {
    if (section.offsetTop > marker) {
      break;
    }
    activeIndex = Number(section.dataset.chapterIndex) || 0;
  }

  if (activeIndex !== AppState.currentChapter) {
    AppState.currentChapter = activeIndex;
    updateChapterIndicator();
    updateTOCActive();
  }
}

function bindKeyboardShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      tocCollapsed = true;
      syncTOCVisibility();
      document.getElementById('settings-drawer')?.classList.remove('visible');
      hideAllOverlays();
      return;
    }

    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }

    const target = e.target;
    if (target?.closest?.('input, textarea, select, button, [contenteditable="true"]')) {
      return;
    }

    switch (e.key) {
      case ' ':
        if (AppState.mode === 'rsvp') {
          e.preventDefault();
          togglePlayPause();
        }
        break;
      case 'ArrowRight':
        e.preventDefault();
        if (AppState.mode === 'rsvp') {
          skipForward(10);
        } else {
          navigateByArrow('right');
        }
        break;
      case 'ArrowLeft':
        e.preventDefault();
        if (AppState.mode === 'rsvp') {
          skipBackward(10);
        } else {
          navigateByArrow('left');
        }
        break;
      case 'ArrowUp':
        if (AppState.mode === 'rsvp') {
          e.preventDefault();
          increaseWPM(25);
        }
        break;
      case 'ArrowDown':
        if (AppState.mode === 'rsvp') {
          e.preventDefault();
          decreaseWPM(25);
        }
        break;
      case 'r': {
        const modeSelect = document.getElementById('mode-switcher');
        if (modeSelect.value === 'rot') {
          modeSelect.value = 'classic';
          AppState.rot.active = false;
        } else {
          modeSelect.value = 'rot';
          AppState.rot.active = true;
        }
        modeSelect.dispatchEvent(new Event('change'));
        break;
      }
      case 'f':
        toggleFullscreen();
        break;
      case 't':
      case 'T': {
        AppState.settings.hideToolbar = !AppState.settings.hideToolbar;
        const checkbox = document.getElementById('hide-toolbar-setting');
        if (checkbox) {
          checkbox.checked = AppState.settings.hideToolbar;
        }
        saveSettings();
        break;
      }
      default:
        break;
    }
  });
}

function navigateByArrow(direction) {
  if (AppState.settings.traversalMode !== 'scroll' && pageHorizontal(direction)) {
    return;
  }
  const isRTL = AppState.settings.traversalMode === 'rtl';
  const delta = direction === 'right' ? (isRTL ? -1 : 1) : (isRTL ? 1 : -1);
  navigateChapter(delta);
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.();
  } else {
    document.exitFullscreen?.();
  }
}

function navigateChapter(delta) {
  if (!AppState.chapters.length) {
    return;
  }

  const nextIndex = Math.max(0, Math.min(AppState.chapters.length - 1, AppState.currentChapter + delta));
  if (nextIndex === AppState.currentChapter) {
    return;
  }

  goToChapter(nextIndex);
}

function goToChapter(index) {
  const nextIndex = Math.max(0, Math.min(AppState.chapters.length - 1, Number(index) || 0));
  const changed = nextIndex !== AppState.currentChapter;
  flushReaderProgress();
  AppState.currentChapter = nextIndex;
  if (changed) {
    AppState.rsvp.index = 0;
  }
  saveReaderState();

  if (AppState.settings.chapterMode === 'continuous' && AppState.mode !== 'rsvp') {
    scrollChapterIntoView(nextIndex);
    updateChapterIndicator();
    updateTOCActive();
  } else {
    renderClassicReader();
  }

  if (AppState.mode === 'rsvp') {
    initRSVPMode(getActiveRSVPText());
  }
  updateHistoryProgress();
}

function scrollChapterIntoView(index, behavior = 'smooth') {
  const target = document.getElementById(`chapter-panel-${index}`);
  if (!target) {
    return;
  }

  if (AppState.settings.traversalMode === 'scroll') {
    const readerArea = document.getElementById('reader-area');
    const classic = document.getElementById('classic-reader');
    readerArea?.scrollTo({
      top: Math.max(0, target.offsetTop - (classic?.offsetTop || 0)),
      behavior,
    });
    return;
  }

  const panel = getPagedPanel();
  if (!panel) {
    return;
  }
  const maxScroll = Math.max(0, panel.scrollWidth - panel.clientWidth);
  const targetOffset = Math.max(0, Math.min(maxScroll, Math.abs(target.offsetLeft - panel.offsetLeft)));
  const left = AppState.settings.traversalMode === 'rtl' ? -targetOffset : targetOffset;
  panel.scrollTo({ left, behavior });
  schedulePagedSnap(panel, behavior === 'auto' ? 0 : 45);
}

function getPagedPanel() {
  if (AppState.settings.traversalMode === 'scroll') {
    return null;
  }
  return document.querySelector('#classic-reader.horizontal .chapter-panel');
}

function pageHorizontal(direction) {
  const panel = getPagedPanel();
  if (!panel) {
    return false;
  }

  const isRTL = AppState.settings.traversalMode === 'rtl';
  const pageWidth = Math.max(1, panel.clientWidth);
  const maxScroll = Math.max(0, panel.scrollWidth - panel.clientWidth);
  const visualForward = direction === 'right';
  const sign = visualForward === !isRTL ? 1 : -1;
  const currentOffset = Math.abs(panel.scrollLeft);
  const nextOffset = Math.max(0, Math.min(maxScroll, currentOffset + sign * pageWidth));
  const nextLeft = isRTL ? -nextOffset : nextOffset;

  if (Math.abs(nextOffset - currentOffset) > 2) {
    panel.scrollTo({ left: nextLeft, behavior: 'smooth' });
    schedulePagedSnap(panel, 45);
    updateHistoryProgress();
    return true;
  }

  if (AppState.settings.chapterMode === 'continuous') {
    return true;
  }

  navigateChapter(sign > 0 ? 1 : -1);
  return true;
}

function snapPagedPanel(panel = getPagedPanel()) {
  if (!panel || AppState.settings.traversalMode === 'scroll') {
    return;
  }
  const pageWidth = Math.max(1, panel.clientWidth);
  const maxScroll = Math.max(0, panel.scrollWidth - panel.clientWidth);
  const currentOffset = Math.abs(panel.scrollLeft);
  const snapOffset = Math.max(0, Math.min(maxScroll, Math.round(currentOffset / pageWidth) * pageWidth));
  if (Math.abs(snapOffset - currentOffset) > 2) {
    const snapLeft = AppState.settings.traversalMode === 'rtl' ? -snapOffset : snapOffset;
    panel.scrollTo({ left: snapLeft, behavior: 'smooth' });
  }
}

function schedulePagedSnap(panel = getPagedPanel(), delay = 45) {
  clearTimeout(pagedSnapTimer);
  pagedSnapTimer = setTimeout(() => snapPagedPanel(panel), delay);
}

function bindPagedTraversal() {
  const readerArea = document.getElementById('reader-area');
  readerArea.addEventListener('scroll', () => {
    schedulePagedSnap();
  }, { passive: true });

  readerArea.addEventListener('touchstart', (event) => {
    if (AppState.settings.traversalMode === 'scroll' || event.touches.length !== 1) {
      return;
    }
    pagedTouchStartX = event.touches[0].clientX;
    pagedTouchStartY = event.touches[0].clientY;
  }, { passive: true });

  readerArea.addEventListener('touchend', (event) => {
    if (AppState.settings.traversalMode === 'scroll' || !event.changedTouches.length) {
      return;
    }
    const touch = event.changedTouches[0];
    const dx = touch.clientX - pagedTouchStartX;
    const dy = touch.clientY - pagedTouchStartY;
    if (Math.abs(dx) < 42 || Math.abs(dx) < Math.abs(dy) * 1.25) {
      schedulePagedSnap(undefined, 30);
      return;
    }
    pageHorizontal(dx < 0 ? 'right' : 'left');
  }, { passive: true });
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

function normalizeChapterTitles(chapters, bookName = '') {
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

function formatBytes(bytes = 0) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(size >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatLibraryDate(value) {
  if (!value) return 'Never opened';
  return new Date(value).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getLibraryProgressLabel(item) {
  const chapter = Number.isInteger(item.chapter) ? item.chapter + 1 : 1;
  return `Ch. ${chapter}`;
}

function bindLibraryHub() {
  const trigger = document.getElementById('library-trigger');
  const overlay = document.getElementById('library-overlay');
  const closeBtn = document.getElementById('close-library-btn');
  const clearBtn = document.getElementById('clear-library-btn');

  const close = () => hideOverlay(overlay);
  const open = async () => {
    if (AppState.settings.historyEnabled === false) {
      return;
    }
    await renderLibrary();
    showOverlay(overlay, closeBtn);
  };

  trigger?.addEventListener('click', open);
  closeBtn?.addEventListener('click', close);
  overlay?.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  clearBtn?.addEventListener('click', async () => {
    if (!confirm('Clear all locally stored History items?')) return;
    try {
      await clearLibraryItems();
      await renderLibrary();
    } catch (error) {
      console.error('Failed to clear History.', error);
      alert('Could not clear History.');
    }
  });
}

async function renderLibrary() {
  const list = document.getElementById('library-list');
  const count = document.getElementById('library-count');
  if (!list || !count) return;

  let items = [];
  try {
    items = await getLibraryItems();
  } catch (error) {
    console.error('Failed to read History.', error);
    list.innerHTML = '<div class="empty-library">Could not open History.</div>';
    count.textContent = '0 items';
    return;
  }

  count.textContent = `${items.length} item${items.length === 1 ? '' : 's'}`;
  if (!items.length) {
    list.innerHTML = '<div class="empty-library">Your History is empty.</div>';
    return;
  }

  list.innerHTML = '';
  items.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'library-item';
    row.dataset.id = item.id;

    const badge = item.kind === 'paste' ? 'Pasted Text' : (item.fileName || '').split('.').pop()?.toUpperCase() || 'File';
    const detail = item.kind === 'paste'
      ? `${(item.textLength || 0).toLocaleString()} chars`
      : formatBytes(item.size);

    row.innerHTML = `
      <div class="library-item-main">
        <div class="library-item-title"></div>
        <div class="library-item-meta">
          <span class="library-badge">${escapeHTML(badge)}</span>
          <span>${escapeHTML(detail)}</span>
          <span>${escapeHTML(getLibraryProgressLabel(item))}</span>
          <span>${escapeHTML(formatLibraryDate(item.lastReadAt))}</span>
        </div>
      </div>
      <div class="library-item-actions">
        <button class="library-open" type="button">Open</button>
        <button class="library-delete" type="button">Delete</button>
      </div>
    `;
    row.querySelector('.library-item-title').textContent = item.title || item.fileName || 'Untitled';
    row.querySelector('.library-open').addEventListener('click', () => openLibraryItem(item.id));
    row.querySelector('.library-delete').addEventListener('click', async () => {
      try {
        await deleteLibraryItem(item.id);
        await renderLibrary();
      } catch (error) {
        console.error('Failed to delete History item.', error);
        alert('Could not delete this History item.');
      }
    });
    row.addEventListener('dblclick', (event) => {
      if (!event.target.closest('button')) {
        openLibraryItem(item.id);
      }
    });
    list.appendChild(row);
  });
}

async function openLibraryItem(id) {
  const overlay = document.getElementById('library-overlay');
  let item = null;
  try {
    item = await getLibraryItem(id);
  } catch (error) {
    console.error('Failed to open History item.', error);
  }

  if (!item) {
    alert('This History item could not be found.');
    await renderLibrary();
    return;
  }

  hideOverlay(overlay);
  suppressLibrarySave = true;

  try {
    if (item.kind === 'paste') {
      if (typeof item.textContent !== 'string') {
        throw new Error('The saved pasted-text payload is missing.');
      }
      await handlePastedText(item.textContent, item.title || 'Pasted Text', true, { libraryItem: item });
    } else {
      if (!(item.blob instanceof Blob)) {
        throw new Error('The saved file payload is missing.');
      }
      const file = new File([item.blob], item.fileName || item.title || 'book', {
        type: item.mimeType || 'application/octet-stream',
        lastModified: item.lastModified || Date.now(),
      });
      await handleFile(file, { libraryItem: item });
    }
  } catch (error) {
    console.error('Failed to open History item.', error);
    alert('Could not open this History item.');
  } finally {
    suppressLibrarySave = false;
    scheduleLibraryProgressUpdate(0);
  }
}

async function handleFile(file, options = {}) {
  const loadId = ++activeLoadId;
  const pendingResources = [];
  const dropZone = document.getElementById('drop-zone');
  const fileId = options.libraryItem?.fileId || makeFileId(file);
  const libraryId = options.libraryItem?.id || fileId;
  let keepStatusMessage = false;

  dropZone.classList.add('hidden');
  setReaderNotice('');
  setLoadIndicator(`Loading ${file.name}...`, true);
  try {
    if (file.size > MAX_LOCAL_FILE_BYTES) {
      throw new Error('Files larger than 250 MB are not supported.');
    }
    const arrayBuffer = await file.arrayBuffer();
    if (loadId !== activeLoadId) {
      return false;
    }

    const ext = getFileExtension(file);
    let parsed = { chapters: [], toc: [] };
    if (ext === 'pdf') {
      parsed = await parsePDF(arrayBuffer, (page, total) => {
        if (loadId === activeLoadId) {
          setLoadIndicator(`Parsing PDF ${page}/${total}`, true);
        }
      });
    } else if (ext === 'epub') {
      parsed = await parseEPUB(arrayBuffer, (idx, total) => {
        if (loadId === activeLoadId) {
          setLoadIndicator(`Parsing EPUB ${idx}/${total}`, true);
        }
      }, pendingResources);
    } else if (['mobi', 'azw', 'azw3', 'fb2'].includes(ext)) {
      throw new Error('MOBI, AZW, and FB2 are not supported. Convert the book to EPUB or TXT first.');
    } else {
      parsed = await parseTextFormats(arrayBuffer, file.name);
    }

    if (loadId !== activeLoadId) {
      revokeObjectURLs(pendingResources);
      return false;
    }

    const parsedChapters = (parsed.chapters || []).map((chapter, idx) => ({
      title: chapter.title || `Chapter ${idx + 1}`,
      content: chapter.content || '<p></p>',
      originalContent: chapter.originalContent || chapter.content || '<p></p>',
      href: chapter.href || '',
      pageNumber: chapter.pageNumber || null,
      isPdfPage: chapter.isPdfPage === true,
    })).filter((chapter) => (chapter.content || '').trim().length > 0);

    const chapters = normalizeChapterTitles(parsedChapters, file.name);
    if (!chapters.length) {
      chapters.push({
        title: 'Chapter 1',
        content: '<p>No readable content found in this file.</p>',
        originalContent: '<p>No readable content found in this file.</p>',
        href: '',
      });
    }

    const libraryItem = options.libraryItem || (
      AppState.settings.historyEnabled !== false
        ? await getLibraryItem(libraryId).catch(() => null)
        : null
    );
    if (loadId !== activeLoadId) {
      revokeObjectURLs(pendingResources);
      return false;
    }

    const legacyProgress = libraryItem ? null : restoreProgress(file.name);
    const resumeChapter = libraryItem?.chapter ?? legacyProgress?.chapter ?? 0;
    const resumeIndex = libraryItem?.rsvpIndex ?? legacyProgress?.wordIndex ?? 0;
    const resumeScroll = libraryItem?.scrollTop ?? legacyProgress?.scrollTop ?? 0;

    clearResources();
    AppState.resources = pendingResources;
    AppState.book = { name: file.name, fileId, libraryId, kind: 'file', format: ext };
    AppState.chapters = chapters;
    AppState.currentChapter = Math.max(0, Math.min(chapters.length - 1, Number(resumeChapter) || 0));
    AppState.rsvp.index = Math.max(0, Number(resumeIndex) || 0);
    tocCollapsed = isCompactLayout();

    if (ext === 'pdf' && parsed.warnings?.length) {
      const pageWord = parsed.warnings.length === 1 ? 'page' : 'pages';
      setReaderNotice(`${parsed.warnings.length} PDF ${pageWord} had no selectable text and may be incomplete. Image-only pages are shown when possible.`);
    } else if (ext === 'pdf') {
      setReaderNotice(`${chapters.length} PDF pages are ready. Use Contents or Prev/Next to move through the document.`);
    }

    updateModeUI();
    renderTOC();

    if (resumeScroll > 0) {
      requestAnimationFrame(() => {
        if (loadId === activeLoadId) {
          document.getElementById('reader-area').scrollTop = resumeScroll;
        }
      });
    }

    if (!suppressLibrarySave && AppState.settings.historyEnabled !== false) {
      try {
        await putLibraryItem({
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
          chapter: AppState.currentChapter,
          scrollTop: resumeScroll,
          rsvpIndex: AppState.rsvp.index,
          lastReadAt: Date.now(),
        });
      } catch (error) {
        console.error('Failed to store file in History.', error);
        alert('This book is readable now, but it could not be saved to History.');
      }
    }

    updateHistoryProgress();
    return true;
  } catch (error) {
    revokeObjectURLs(pendingResources);
    if (loadId !== activeLoadId) {
      return false;
    }

    console.error('Failed to parse file.', error);
    dropZone.classList.toggle('hidden', AppState.chapters.length > 0);
    dropZone.classList.remove('dragover');
    const detail = /(?:larger than 250 MB|support is unavailable|are not supported)/i.test(error.message || '')
      ? error.message
      : `Could not open ${file.name}. Try EPUB, PDF, or text.`;
    setLoadIndicator(detail, true);
    keepStatusMessage = true;
    return false;
  } finally {
    if (loadId === activeLoadId && !keepStatusMessage) {
      setLoadIndicator('', false);
    }
  }
}

function revokeObjectURLs(resources) {
  resources.forEach((url) => {
    try {
      URL.revokeObjectURL(url);
    } catch (_error) {
      // Ignore already-revoked or invalid object URLs.
    }
  });
}

function updateHistoryProgress() {
  scheduleLibraryProgressUpdate();
}

function scheduleLibraryProgressUpdate(delay = 250) {
  if (!AppState.book?.libraryId || suppressLibrarySave || AppState.settings.historyEnabled === false) return;
  clearTimeout(libraryProgressTimer);
  libraryProgressTimer = setTimeout(() => {
    persistLibraryProgress().catch((error) => {
      console.warn('Could not update History progress:', error);
    });
  }, delay);
}

async function persistLibraryProgress() {
  if (!AppState.book?.libraryId || suppressLibrarySave || AppState.settings.historyEnabled === false) return;

  const readerArea = document.getElementById('reader-area');
  await patchLibraryProgress(AppState.book.libraryId, {
    chapter: AppState.currentChapter,
    scrollTop: readerArea?.scrollTop || 0,
    rsvpIndex: AppState.rsvp.index || 0,
    lastReadAt: Date.now(),
  });
}

function getChapterHTML(index, includeHeading = true) {
  const chapter = AppState.chapters[index];
  if (!chapter) {
    return '';
  }

  const canonicalSource = chapter.originalContent || chapter.content || '';

  let source = canonicalSource;
  if (AppState.mode === 'rot' && AppState.rot.active) {
    source = applyROTTransforms(canonicalSource, AppState.rot.intensity, AppState.rot.transforms);
  } else if (AppState.mode === 'bionic') {
    source = applyBionicFormatting(canonicalSource);
  }

  if (!includeHeading) {
    return source;
  }

  return `<h2>${escapeHTML(chapter.title || `Chapter ${index + 1}`)}</h2>${source}`;
}

function renderTOC() {
  const container = document.getElementById('toc-list');
  container.innerHTML = '';
  syncTOCVisibility();

  if (!AppState.chapters.length) {
    return;
  }

  AppState.chapters.forEach((chapter, idx) => {
    const button = document.createElement('button');
    button.className = 'toc-item';
    button.dataset.chapterIndex = String(idx);
    button.classList.toggle('active', idx === AppState.currentChapter);
    button.textContent = chapter.title || `Chapter ${idx + 1}`;
    button.addEventListener('click', () => {
      goToChapter(idx);
      if (isCompactLayout()) {
        tocCollapsed = true;
        document.getElementById('toc-sidebar')?.classList.remove('visible');
      }
    });
    container.appendChild(button);
  });
  syncTOCVisibility();
}

function updateTOCActive() {
  document.querySelectorAll('#toc-list .toc-item').forEach((button) => {
    button.classList.toggle('active', Number(button.dataset.chapterIndex) === AppState.currentChapter);
  });
}

function renderClassicReader() {
  const classic = document.getElementById('classic-reader');
  const readerArea = document.getElementById('reader-area');

  if (!AppState.chapters.length) {
    classic.innerHTML = '';
    updateChapterIndicator();
    return;
  }

  const traversal = AppState.settings.traversalMode;
  const chapterMode = AppState.settings.chapterMode;

  classic.classList.remove('horizontal', 'rtl');
  readerArea.classList.toggle('paged', traversal !== 'scroll');

  if (traversal === 'scroll') {
    readerArea.scrollTop = 0;
    const indices = chapterMode === 'continuous'
      ? AppState.chapters.map((_, idx) => idx)
      : [AppState.currentChapter];

    classic.innerHTML = indices.map((idx, position) => {
      const includeHeading = chapterMode === 'continuous' || AppState.book?.format === 'pdf';
      const body = getChapterHTML(idx, includeHeading);
      const divider = chapterMode === 'continuous' && position < indices.length - 1
        ? '<div class="chapter-divider"></div>'
        : '';
      return `<section class="chapter-section" id="chapter-panel-${idx}" data-chapter-index="${idx}">${body}</section>${divider}`;
    }).join('');

    if (chapterMode === 'divided') {
      const stored = getChapterScroll(AppState.currentChapter);
      readerArea.scrollTop = stored;
    }
  } else {
    readerArea.scrollTop = 0;
    classic.classList.add('horizontal');
    if (traversal === 'rtl') {
      classic.classList.add('rtl');
    }

    const indices = chapterMode === 'continuous'
      ? AppState.chapters.map((_, idx) => idx)
      : [AppState.currentChapter];

    const pagedContent = indices.map((idx, position) => {
      const content = getChapterHTML(idx, true);
      const divider = chapterMode === 'continuous' && position < indices.length - 1
        ? '<div class="chapter-divider"></div>'
        : '';
      return `<div class="paged-chapter" id="chapter-panel-${idx}" data-chapter-index="${idx}">${content}</div>${divider}`;
    }).join('');
    classic.innerHTML = `<section class="chapter-panel">${pagedContent}</section>`;

    requestAnimationFrame(() => {
      const panel = getPagedPanel();
      if (panel) {
        panel.scrollLeft = 0;
        panel.onscroll = () => {
          schedulePagedSnap(panel);
          syncContinuousPagedChapter(panel);
          scheduleLibraryProgressUpdate();
        };
        if (chapterMode === 'continuous' && AppState.currentChapter > 0) {
          scrollChapterIntoView(AppState.currentChapter, 'auto');
        }
      }
    });
  }

  updateChapterIndicator();
  renderTOC();
}

function syncContinuousPagedChapter(panel) {
  if (AppState.settings.chapterMode !== 'continuous') {
    return;
  }

  const chapters = [...panel.querySelectorAll('.paged-chapter')];
  if (!chapters.length) {
    return;
  }

  const currentOffset = Math.abs(panel.scrollLeft);
  let active = chapters[0];
  let distance = Number.POSITIVE_INFINITY;
  for (const chapter of chapters) {
    const chapterOffset = Math.abs(chapter.offsetLeft - panel.offsetLeft);
    const nextDistance = Math.abs(chapterOffset - currentOffset);
    if (nextDistance < distance) {
      active = chapter;
      distance = nextDistance;
    }
  }

  const activeIndex = Number(active.dataset.chapterIndex) || 0;
  if (activeIndex !== AppState.currentChapter) {
    AppState.currentChapter = activeIndex;
    updateChapterIndicator();
    updateTOCActive();
  }
}

function getActiveRSVPText() {
  if (!AppState.chapters.length) {
    return '';
  }
  if (AppState.settings.chapterMode === 'continuous') {
    return AppState.chapters.map((_, idx) => getChapterHTML(idx, false)).join(' ');
  }
  return getChapterHTML(AppState.currentChapter, false);
}

function updateChapterIndicator() {
  const label = document.getElementById('chapter-indicator');
  const nav = document.getElementById('chapter-nav');
  const prev = document.getElementById('prev-chapter');
  const next = document.getElementById('next-chapter');
  syncTOCVisibility();

  if (!AppState.chapters.length) {
    label.textContent = 'No chapter';
    nav?.classList.add('hidden');
    if (prev) prev.disabled = true;
    if (next) next.disabled = true;
    return;
  }

  if (AppState.mode === 'rsvp') {
    nav?.classList.add('hidden');
    return;
  }

  label.textContent = `${AppState.currentChapter + 1} / ${AppState.chapters.length}`;
  nav?.classList.remove('hidden');
  if (prev) prev.disabled = AppState.currentChapter <= 0;
  if (next) next.disabled = AppState.currentChapter >= AppState.chapters.length - 1;
}

function updateModeUI() {
  const hasBook = AppState.chapters.length > 0;
  const classicReader = document.getElementById('classic-reader');
  const rsvpReader = document.getElementById('rsvp-reader');
  const rsvpControls = document.getElementById('rsvp-controls');
  const rotControls = document.getElementById('rot-controls');

  // Hard gate: replacements can never be active outside ROT mode.
  if (AppState.mode !== 'rot') {
    AppState.rot.active = false;
  }

  document.getElementById('drop-zone').classList.toggle('hidden', hasBook);
  document.getElementById('reader-area').classList.toggle('mode-rsvp', AppState.mode === 'rsvp');
  document.getElementById('chapter-nav')?.classList.toggle('hidden', AppState.mode === 'rsvp' || !hasBook);

  const showClassic = AppState.mode === 'classic' || AppState.mode === 'rot' || AppState.mode === 'bionic';
  classicReader.style.display = showClassic ? 'block' : 'none';
  rsvpReader.style.display = AppState.mode === 'rsvp' ? 'flex' : 'none';
  rsvpControls.style.display = AppState.mode === 'rsvp' ? 'flex' : 'none';
  rotControls.style.display = AppState.mode === 'rot' ? 'flex' : 'none';
  if (AppState.mode === 'rsvp') {
    initRSVPMode(getActiveRSVPText());
  } else {
    pauseRSVP();
  }

  if (showClassic) {
    renderClassicReader();
  }
}
