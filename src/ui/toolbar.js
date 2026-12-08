import {
  AppState,
  getChapterScroll,
  saveReaderState,
  saveProgress,
  saveSettings,
  setChapterScroll,
} from '../utils/storage.js';
import { escapeHTML } from '../utils/html.js';
import { findElement, listen, queryRoot, viewOf } from './dom.js';
import { hideAllOverlays } from './overlay.js';
import {
  decreaseWPM,
  initRSVPMode,
  increaseWPM,
  pauseRSVP,
  skipBackward,
  skipForward,
  togglePlayPause,
} from '../modes/rsvp.js';
import { applyBionicFormatting } from '../modes/bionic.js';
import { applyROTTransforms, initROTMode } from '../modes/rot.js';

export const MODE_DISPLAY = Object.freeze({
  classic: 'block',
  rot: 'block',
  bionic: 'block',
  rsvp: 'flex',
});

/**
 * Toolbar, table of contents and reader traversal controller.
 *
 * Reader-level work is delegated through `actions`:
 * - goToChapter(index)            change the active chapter (bootstrap)
 * - renderReader([], defaults)    re-render mounted content
 * - setMode(mode)                 switch modes (bootstrap)
 * - onTraversalChange()           traversal/chapter mode changed
 * - onFullscreen() / toggleFullscreen()
 * - onHideToolbar(hidden)
 * - togglePlayPause()/skipForward(n)/skipBackward(n)/increaseWPM(n)/decreaseWPM(n)
 * - getChapterHTML(index, includeHeading) for RSVP text and headings
 * - stopSpeech()/abortAI()        before content is replaced
 * - onScrollChange()/onProgressChange(percent)
 * - onSettingsChange({ field, value })
 * Missing hooks fall back to the local AppState rendering (`renderClassicReader`).
 */
export function init(rootEl, context = {}) {
  const { state = AppState, actions = {} } = context || {};
  const stateRef = state && typeof state === 'object' ? state : AppState;
  const readerActions = actions || {};
  const managedModes = readerActions.manageModeBindings === true;
  const root = queryRoot(rootEl);
  const win = viewOf(rootEl) || (typeof window === 'undefined' ? null : window);
  const doc = root?.ownerDocument || (typeof document === 'undefined' ? null : document);
  const disposers = [];

  const byId = (id) => findElement(root, id);
  const on = (target, type, handler, options) => disposers.push(listen(target, type, handler, options));
  const settings = () => stateRef.settings || AppState.settings;
  const chapters = () => stateRef.chapters || [];
  const readerArea = () => byId('reader-area');

  const isCompactLayout = () => !!win?.matchMedia?.('(max-width: 900px), (orientation: portrait)').matches;

  const stopMedia = () => {
    try {
      readerActions.stopSpeech?.();
    } catch (_error) {
      // Speech cleanup is best effort.
    }
    try {
      readerActions.abortAI?.();
    } catch (_error) {
      // AI abort is best effort.
    }
  };

  // --- shared reader HTML ---------------------------------------------------
  function getChapterHTML(index, includeHeading = true) {
    if (typeof readerActions.getChapterHTML === 'function') {
      return readerActions.getChapterHTML(index, includeHeading);
    }
    const chapter = chapters()[index];
    if (!chapter) {
      return '';
    }
    const canonicalSource = chapter.originalContent || chapter.content || '';
    let source = canonicalSource;
    if (stateRef.mode === 'rot' && stateRef.rot?.active) {
      source = applyROTTransforms(canonicalSource, stateRef.rot.intensity, stateRef.rot.transforms);
    } else if (stateRef.mode === 'bionic') {
      source = applyBionicFormatting(canonicalSource);
    }
    if (!includeHeading) {
      return source;
    }
    return `<h2>${escapeHTML(chapter.title || `Chapter ${index + 1}`)}</h2>${source}`;
  }

  function getActiveRSVPText() {
    if (typeof readerActions.getActiveRSVPText === 'function') {
      return readerActions.getActiveRSVPText();
    }
    if (!chapters().length) {
      return '';
    }
    if (settings().chapterMode === 'continuous') {
      return chapters().map((_, idx) => getChapterHTML(idx, false)).join(' ');
    }
    return getChapterHTML(stateRef.currentChapter, false);
  }

  // --- TOC ------------------------------------------------------------------
  let tocCollapsed = true;

  function syncTOCVisibility() {
    const hasChapters = chapters().length > 0;
    const sidebar = byId('toc-sidebar');
    const desktopToggle = byId('toc-toggle');
    const mobileToggle = byId('mobile-menu-btn');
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

  function setTOCLabel(label = '') {
    const element = byId('toc-current');
    if (element) {
      element.textContent = label;
    }
  }

  function toggleTOC() {
    tocCollapsed = !tocCollapsed;
    syncTOCVisibility();
  }

  function updateTOCActive() {
    const current = stateRef.currentChapter;
    root?.querySelectorAll?.('#toc-list .toc-item').forEach((button) => {
      button.classList.toggle('active', Number(button.dataset.chapterIndex) === current);
    });
    const active = chapters()[current];
    setTOCLabel(active ? cleanDisplayText(active.title) : '');
  }

  function renderTOC() {
    const container = byId('toc-list');
    if (!container) {
      syncTOCVisibility();
      return;
    }
    container.innerHTML = '';
    syncTOCVisibility();

    if (!chapters().length) {
      setTOCLabel('');
      return;
    }

    chapters().forEach((chapter, idx) => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'toc-item';
      button.dataset.chapterIndex = String(idx);
      button.classList.toggle('active', idx === stateRef.currentChapter);
      button.textContent = chapter.title || `Chapter ${idx + 1}`;
      button.addEventListener('click', () => {
        goToChapter(idx);
        if (isCompactLayout()) {
          tocCollapsed = true;
          byId('toc-sidebar')?.classList.remove('visible');
          syncTOCVisibility();
        }
      });
      container.appendChild(button);
    });
    syncTOCVisibility();
    setTOCLabel(chapters()[stateRef.currentChapter]?.title || '');
  }

  // --- chapter indicator ----------------------------------------------------
  function updateChapterIndicator() {
    const label = byId('chapter-indicator');
    const nav = byId('chapter-nav');
    const prev = byId('prev-chapter');
    const next = byId('next-chapter');
    syncTOCVisibility();

    if (!chapters().length) {
      if (label) label.textContent = 'No chapter';
      nav?.classList.add('hidden');
      if (prev) prev.disabled = true;
      if (next) next.disabled = true;
      return;
    }

    if (stateRef.mode === 'rsvp') {
      nav?.classList.add('hidden');
      return;
    }

    if (label) label.textContent = `${stateRef.currentChapter + 1} / ${chapters().length}`;
    nav?.classList.remove('hidden');
    if (prev) prev.disabled = stateRef.currentChapter <= 0;
    if (next) next.disabled = stateRef.currentChapter >= chapters().length - 1;
  }

  // --- reader rendering -----------------------------------------------------
  function renderReader() {
    if (typeof readerActions.renderReader === 'function') {
      readerActions.renderReader();
    } else {
      renderClassicReader();
    }
    renderTOC();
    updateChapterIndicator();
  }

  function schedulePagedSnap(panel = getPagedPanel(), delay = 45) {
    clearTimeout(pagedSnapTimer);
    pagedSnapTimer = setTimeout(() => snapPagedPanel(panel), delay);
  }

  function renderClassicReader() {
    const classic = byId('classic-reader');
    const area = readerArea();
    if (!classic || !area) {
      updateChapterIndicator();
      return;
    }

    if (!chapters().length) {
      classic.innerHTML = '';
      updateChapterIndicator();
      return;
    }

    const traversal = settings().traversalMode;
    const chapterMode = settings().chapterMode;

    classic.classList.remove('horizontal', 'rtl');
    area.classList.toggle('paged', traversal !== 'scroll');

    if (traversal === 'scroll') {
      area.scrollTop = 0;
      const indices = chapterMode === 'continuous'
        ? chapters().map((_, idx) => idx)
        : [stateRef.currentChapter];

      classic.innerHTML = indices.map((idx, position) => {
        const includeHeading = chapterMode === 'continuous' || stateRef.book?.format === 'pdf';
        const body = getChapterHTML(idx, includeHeading);
        const divider = chapterMode === 'continuous' && position < indices.length - 1
          ? '<div class="chapter-divider"></div>'
          : '';
        return `<section class="chapter-section" id="chapter-panel-${idx}" data-chapter-index="${idx}">${body}</section>${divider}`;
      }).join('');

      if (chapterMode === 'divided') {
        area.scrollTop = getChapterScroll(stateRef.currentChapter);
      }
    } else {
      area.scrollTop = 0;
      classic.classList.add('horizontal');
      if (traversal === 'rtl') {
        classic.classList.add('rtl');
      }

      const indices = chapterMode === 'continuous'
        ? chapters().map((_, idx) => idx)
        : [stateRef.currentChapter];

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
            scheduleProgressSave();
          };
          if (chapterMode === 'continuous' && stateRef.currentChapter > 0) {
            scrollChapterIntoView(stateRef.currentChapter, 'auto');
          }
        }
      });
    }

    updateProgress(0);
    updateChapterIndicator();
  }

  // --- paged / continuous traversal -----------------------------------------
  let pagedTouchStartX = 0;
  let pagedTouchStartY = 0;
  let pagedSnapTimer = null;

  function getPagedPanel() {
    if (settings().traversalMode === 'scroll') {
      return null;
    }
    const candidate = root?.querySelector?.('#classic-reader.horizontal .chapter-panel');
    if (candidate) {
      return candidate;
    }
    // The reader can be mounted outside the controller root (or the root can
    // be a toolbar), so fall back to the document scope.
    const doc = typeof document === 'undefined' ? null : document;
    if (doc && root !== doc) {
      return doc.querySelector('#classic-reader.horizontal .chapter-panel');
    }
    return null;
  }

  /**
   * Snaps a paged panel to the nearest page. Returns the corrected offset or
   * null when the panel is not paged.
   */
  function snapPagedPanel(panel = getPagedPanel()) {
    if (!panel || settings().traversalMode === 'scroll') {
      return null;
    }
    const pageWidth = Math.max(1, panel.clientWidth);
    const maxScroll = Math.max(0, panel.scrollWidth - panel.clientWidth);
    const currentOffset = Math.abs(panel.scrollLeft);
    const snapOffset = Math.max(0, Math.min(maxScroll, Math.round(currentOffset / pageWidth) * pageWidth));
    if (Math.abs(snapOffset - currentOffset) > 2) {
      const snapLeft = settings().traversalMode === 'rtl' ? -snapOffset : snapOffset;
      panel.scrollTo?.({ left: snapLeft, behavior: 'smooth' });
      return snapOffset;
    }
    return currentOffset;
  }

  function scrollChapterIntoView(index, behavior = 'smooth') {
    const target = byId(`chapter-panel-${index}`);
    if (!target) {
      return false;
    }

    if (settings().traversalMode === 'scroll') {
      const area = readerArea();
      const classic = byId('classic-reader');
      area?.scrollTo?.({
        top: Math.max(0, target.offsetTop - (classic?.offsetTop || 0)),
        behavior,
      });
      return true;
    }

    const panel = getPagedPanel();
    if (!panel) {
      return false;
    }
    const maxScroll = Math.max(0, panel.scrollWidth - panel.clientWidth);
    const targetOffset = Math.max(0, Math.min(maxScroll, Math.abs(target.offsetLeft - panel.offsetLeft)));
    const left = settings().traversalMode === 'rtl' ? -targetOffset : targetOffset;
    panel.scrollTo?.({ left, behavior });
    schedulePagedSnap(panel, behavior === 'auto' ? 0 : 45);
    return true;
  }

  function scrollToId(id) {
    const area = readerArea();
    if (!area) return;
    let decoded = id;
    try {
      decoded = decodeURIComponent(id);
    } catch (_error) {
      // A book may use a literal percent sign in its id.
    }
    const target = doc.getElementById(decoded) || doc.getElementById(id);
    if (area.contains(target)) {
      target.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }
  }

  /**
   * Pages the paged layout by one screen. Returns true when the key was
   * consumed (page turned, or the end of a continuous document).
   */
  function pageHorizontal(direction) {
    const panel = getPagedPanel();
    if (!panel) {
      return false;
    }

    const isRTL = settings().traversalMode === 'rtl';
    const pageWidth = Math.max(1, panel.clientWidth);
    const maxScroll = Math.max(0, panel.scrollWidth - panel.clientWidth);
    const visualForward = direction === 'right';
    const sign = visualForward === !isRTL ? 1 : -1;
    const currentOffset = Math.abs(panel.scrollLeft);
    const nextOffset = Math.max(0, Math.min(maxScroll, currentOffset + sign * pageWidth));
    const nextLeft = isRTL ? -nextOffset : nextOffset;

    if (Math.abs(nextOffset - currentOffset) > 2) {
      panel.scrollTo?.({ left: nextLeft, behavior: 'smooth' });
      schedulePagedSnap(panel, 45);
      scheduleProgressUpdate();
      return true;
    }

    if (settings().chapterMode === 'continuous') {
      return true;
    }

    changeBy(sign > 0 ? 1 : -1);
    return true;
  }

  function navigateByArrow(direction) {
    if (settings().traversalMode !== 'scroll' && pageHorizontal(direction)) {
      return true;
    }
    const isRTL = settings().traversalMode === 'rtl';
    const delta = direction === 'right' ? (isRTL ? -1 : 1) : (isRTL ? 1 : -1);
    changeBy(delta);
    return true;
  }

  function syncContinuousChapterFromScroll(area = readerArea()) {
    if (settings().chapterMode !== 'continuous' || settings().traversalMode !== 'scroll' || !area) {
      return;
    }

    const sections = [...(root?.querySelectorAll?.('#classic-reader .chapter-section') || [])];
    if (!sections.length) {
      return;
    }

    const marker = area.scrollTop + area.clientHeight * 0.25;
    let activeIndex = 0;
    for (const section of sections) {
      if (section.offsetTop > marker) {
        break;
      }
      activeIndex = Number(section.dataset.chapterIndex) || 0;
    }

    if (activeIndex !== stateRef.currentChapter) {
      stateRef.currentChapter = activeIndex;
      updateChapterIndicator();
      updateTOCActive();
    }
  }

  function syncContinuousPagedChapter(panel) {
    if (settings().chapterMode !== 'continuous' || !panel) {
      return;
    }

    const panels = [...(panel.querySelectorAll?.('.paged-chapter') || [])];
    if (!panels.length) {
      return;
    }

    const currentOffset = Math.abs(panel.scrollLeft);
    let active = panels[0];
    let distance = Number.POSITIVE_INFINITY;
    for (const chapter of panels) {
      const chapterOffset = Math.abs(chapter.offsetLeft - panel.offsetLeft);
      const nextDistance = Math.abs(chapterOffset - currentOffset);
      if (nextDistance < distance) {
        active = chapter;
        distance = nextDistance;
      }
    }

    const activeIndex = Number(active.dataset.chapterIndex) || 0;
    if (activeIndex !== stateRef.currentChapter) {
      stateRef.currentChapter = activeIndex;
      updateChapterIndicator();
      updateTOCActive();
    }
  }

  function updateProgress(percent) {
    const next = percent === undefined ? stateRef.progress?.scrollPercent || 0 : percent;
    if (stateRef.progress) {
      stateRef.progress.scrollPercent = next;
    }
    const bar = byId('progress-bar');
    if (bar) {
      bar.style.width = `${next}%`;
    }
    if (percent !== undefined) {
      readerActions.onProgressChange?.(next);
    }
  }

  // --- chapter navigation ---------------------------------------------------
  /**
   * Entry point for every chapter change. The bootstrap owns state ownership,
   * so when `goToChapter` is injected it is the single source of truth and the
   * local bookkeeping below is skipped (no double render, no ping-pong).
   */
  function goToChapter(index) {
    if (typeof readerActions.goToChapter === 'function') {
      return readerActions.goToChapter(index);
    }

    const total = chapters().length;
    const nextIndex = Math.max(0, Math.min(Math.max(0, total - 1), Number(index) || 0));
    const changed = nextIndex !== stateRef.currentChapter;
    if (changed) {
      stopMedia();
    }

    flushProgress();
    stateRef.currentChapter = nextIndex;
    if (changed && stateRef.rsvp) {
      stateRef.rsvp.index = 0;
    }
    saveReaderState();

    const continuous = settings().chapterMode === 'continuous' && stateRef.mode !== 'rsvp';
    if (continuous) {
      if (!scrollChapterIntoView(nextIndex)) {
        renderClassicReader();
      }
      updateChapterIndicator();
      renderTOC();
    } else {
      renderClassicReader();
      updateChapterIndicator();
      renderTOC();
    }

    if (stateRef.mode === 'rsvp') {
      initRSVPMode(getActiveRSVPText());
    }
    readerActions.onHistoryProgress?.();
    scheduleProgressUpdate();
    return nextIndex;
  }

  function changeBy(delta) {
    const total = chapters().length;
    if (!total) {
      return stateRef.currentChapter;
    }
    const target = Math.max(0, Math.min(total - 1, stateRef.currentChapter + delta));
    if (target === stateRef.currentChapter) {
      return stateRef.currentChapter;
    }
    return goToChapter(target);
  }

  function navigateChapter(delta) {
    return changeBy(delta);
  }

  function goToHref(href) {
    if (!href || /^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(href)) {
      return false;
    }
    if (href.startsWith('#')) {
      scrollToId(href.substring(1));
      return true;
    }
    const [path, hash] = href.split('#');
    if (path.includes('://') || !path.trim()) {
      return false;
    }
    const chapterIdx = chapters().findIndex((chapter) => (
      chapter.href === path
      || chapter.href?.endsWith(`/${path}`)
      || path.endsWith(`/${chapter.href}`)
    ));
    if (chapterIdx === -1) {
      return false;
    }
    if (typeof readerActions.goToChapter === 'function') {
      readerActions.goToChapter(chapterIdx);
    } else {
      stateRef.currentChapter = chapterIdx;
      saveReaderState();
      renderClassicReader();
      updateChapterIndicator();
      renderTOC();
      readerActions.onHistoryProgress?.();
    }
    if (hash) {
      setTimeout(() => scrollToId(hash), 50);
    }
    return true;
  }

  // --- progress persistence -------------------------------------------------
  let progressTimer = null;

  function flushProgress() {
    clearTimeout(progressTimer);
    progressTimer = null;
    if (!stateRef.book || !chapters().length) {
      return;
    }
    const area = readerArea();
    const scrollTop = area?.scrollTop || 0;
    // The per-chapter offset is stored through the shared AppState, so pass the
    // injected book id explicitly (the bootstrap may inject a different state
    // object than the storage module's singleton).
    const bookId = stateRef.book.libraryId || stateRef.book.fileId || stateRef.book.id || undefined;
    if (stateRef.settings?.chapterMode === 'divided') {
      setChapterScroll(stateRef.currentChapter, scrollTop, bookId);
    }
    saveReaderState();
    saveProgress(
      stateRef.book.name,
      stateRef.currentChapter,
      stateRef.rsvp?.index || 0,
      scrollTop,
    );
  }

  function scheduleProgressUpdate(delay = 300) {
    clearTimeout(progressTimer);
    progressTimer = setTimeout(() => {
      progressTimer = null;
      flushProgress();
      readerActions.onHistoryProgress?.();
    }, delay);
  }

  function scheduleProgressSave(delay = 300) {
    clearTimeout(progressTimer);
    progressTimer = setTimeout(() => {
      progressTimer = null;
      if (stateRef.book && stateRef.settings?.chapterMode === 'divided') {
        setChapterScroll(
          stateRef.currentChapter,
          readerArea()?.scrollTop || 0,
        );
      }
      flushProgress();
      readerActions.onScrollChange?.(stateRef.currentChapter);
    }, delay);
  }

  // --- fullscreen / toolbar visibility -------------------------------------
  function toggleFullscreen() {
    if (typeof readerActions.onFullscreen === 'function') {
      return readerActions.onFullscreen();
    }
    if (!doc?.fullscreenElement) {
      doc?.documentElement?.requestFullscreen?.();
    } else {
      doc?.exitFullscreen?.();
    }
    return undefined;
  }

  function setHideToolbar(hidden) {
    settings().hideToolbar = !!hidden;
    const checkbox = byId('hide-toolbar-setting');
    if (checkbox) {
      checkbox.checked = settings().hideToolbar;
    }
    saveSettings();
    doc?.body?.classList.toggle('hide-toolbar', settings().hideToolbar);
    readerActions.onHideToolbar?.(settings().hideToolbar);
    readerActions.onSettingsChange?.({ field: 'hideToolbar', value: settings().hideToolbar });
    return settings().hideToolbar;
  }

  function toggleHideToolbar() {
    return setHideToolbar(!settings().hideToolbar);
  }

  function closeUploadMenu() {
    byId('upload-menu')?.classList.add('hidden');
    byId('upload-trigger')?.setAttribute('aria-expanded', 'false');
  }

  function closePanels() {
    tocCollapsed = true;
    syncTOCVisibility();
    byId('settings-drawer')?.classList.remove('visible');
    hideAllOverlays();
    closeUploadMenu();
  }

  // --- modes / wiring -------------------------------------------------------
  function setMode(mode) {
    if (typeof readerActions.setMode === 'function') {
      return readerActions.setMode(mode);
    }
    if (stateRef.mode && stateRef.mode !== mode) {
      stopMedia();
    }
    stateRef.mode = mode;
    if (stateRef.rot) {
      stateRef.rot.active = mode === 'rot';
    }
    const select = byId('mode-switcher');
    if (select && select.value !== mode) {
      select.value = mode;
    }
    updateModeUI();
    return mode;
  }

  function updateModeUI() {
    const hasBook = chapters().length > 0;
    const mode = stateRef.mode;
    if (mode !== 'rot' && stateRef.rot) {
      stateRef.rot.active = false;
    }

    byId('drop-zone')?.classList.toggle('hidden', hasBook);
    readerArea()?.classList.toggle('mode-rsvp', mode === 'rsvp');
    byId('chapter-nav')?.classList.toggle('hidden', mode === 'rsvp' || !hasBook);

    const showClassic = mode === 'classic' || mode === 'rot' || mode === 'bionic';
    const classicReader = byId('classic-reader');
    const rsvpReader = byId('rsvp-reader');
    const rsvpControls = byId('rsvp-controls');
    const rotControls = byId('rot-controls');
    if (classicReader) classicReader.style.display = showClassic ? MODE_DISPLAY.classic : 'none';
    if (rsvpReader) rsvpReader.style.display = mode === 'rsvp' ? MODE_DISPLAY.rsvp : 'none';
    if (rsvpControls) rsvpControls.style.display = mode === 'rsvp' ? 'flex' : 'none';
    if (rotControls) rotControls.style.display = mode === 'rot' ? 'flex' : 'none';
    if (mode === 'rsvp') {
      if (typeof readerActions.initRSVP === 'function') {
        readerActions.initRSVP(getActiveRSVPText());
      } else {
        initRSVPMode(getActiveRSVPText());
      }
    } else if (typeof readerActions.pauseRSVP === 'function') {
      readerActions.pauseRSVP();
    } else {
      pauseRSVP();
    }

    if (showClassic) {
      renderReader();
    }
  }

  function cleanDisplayText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  // Upload menu.
  on(byId('upload-trigger'), 'click', (event) => {
    event.stopPropagation();
    const menu = byId('upload-menu');
    const isOpen = !menu?.classList.contains('hidden');
    menu?.classList.toggle('hidden', isOpen);
    byId('upload-trigger')?.setAttribute('aria-expanded', String(!isOpen));
  });
  on(byId('upload-file-action'), 'click', () => {
    closeUploadMenu();
    byId('upload-btn')?.click();
  });
  on(byId('upload-paste-action'), 'click', () => {
    closeUploadMenu();
    byId('paste-trigger')?.click();
  });
  on(byId('upload-search-action'), 'click', () => {
    closeUploadMenu();
    byId('search-trigger')?.click();
  });
  on(doc, 'click', (event) => {
    if (!event.target?.closest?.('.upload-menu')) {
      closeUploadMenu();
    }
  });

  // TOC toggles.
  on(byId('toc-toggle'), 'click', toggleTOC);
  on(byId('mobile-menu-btn'), 'click', toggleTOC);
  on(doc, 'click', (event) => {
    if (!isCompactLayout() || tocCollapsed) {
      return;
    }
    const target = event.target;
    const clickedTOC = target?.closest?.('#toc-sidebar, #toc-toggle, #mobile-menu-btn');
    if (!clickedTOC) {
      tocCollapsed = true;
      syncTOCVisibility();
    }
  });
  on(win, 'resize', () => syncTOCVisibility());

  // Chapter navigation and toolbar buttons.
  on(byId('prev-chapter'), 'click', () => changeBy(-1));
  on(byId('next-chapter'), 'click', () => changeBy(1));
  on(byId('fullscreen-btn'), 'click', () => toggleFullscreen());
  on(byId('hide-toolbar-btn'), 'click', () => {
    toggleHideToolbar();
  });
  on(byId('restore-toolbar-btn'), 'click', () => {
    setHideToolbar(false);
  });

  // Mode switcher.
  on(byId('mode-switcher'), 'change', (event) => {
    setMode(event.target.value);
  });

  // ROT controls keep their existing hooks.
  if (!managedModes && typeof initROTMode === 'function') {
    initROTMode(
      () => {
        if (stateRef.mode !== 'rot') {
          if (stateRef.rot) stateRef.rot.active = false;
          return;
        }
        if (stateRef.rot) stateRef.rot.active = true;
        if (typeof readerActions.renderReader === 'function') {
          readerActions.renderReader();
        } else {
          renderClassicReader();
        }
        if (stateRef.mode === 'rsvp') {
          initRSVPMode(getActiveRSVPText());
        }
      },
      () => {
        if (stateRef.rot) stateRef.rot.active = false;
        if (typeof readerActions.renderReader === 'function') {
          readerActions.renderReader();
        } else {
          renderClassicReader();
        }
        if (stateRef.mode === 'rsvp') {
          initRSVPMode(getActiveRSVPText());
        }
      },
    );
  }

  // Intro chapter links route through goToHref.
  on(readerArea(), 'click', (event) => {
    if (event.defaultPrevented) return;
    const link = event.target?.closest?.('a');
    const href = link?.getAttribute('href');
    if (!href) {
      return;
    }
    if (goToHref(href)) {
      event.preventDefault();
    }
  });

  // Scroll tracking with divided/continuous aware persistence.
  on(readerArea(), 'scroll', () => {
    const mode = stateRef.mode;
    if (mode !== 'classic' && mode !== 'rot' && mode !== 'bionic') {
      return;
    }
    const area = readerArea();
    if (!area) return;

    const max = Math.max(1, area.scrollHeight - area.clientHeight);
    const pct = Math.max(0, Math.min(100, (area.scrollTop / max) * 100));
    updateProgress(pct);

    if (settings().traversalMode === 'scroll') {
      if (!managedModes) syncContinuousChapterFromScroll(area);
      if (settings().chapterMode === 'divided') {
        setChapterScroll(stateRef.currentChapter, area.scrollTop);
      }
    }
    scheduleProgressSave();
  }, { passive: true });

  if (!managedModes) {
    // Paged snapping and swipe gestures.
    on(readerArea(), 'scroll', () => {
      schedulePagedSnap();
    }, { passive: true });

    on(readerArea(), 'touchstart', (event) => {
      if (settings().traversalMode === 'scroll' || event.touches.length !== 1) {
        return;
      }
      pagedTouchStartX = event.touches[0].clientX;
      pagedTouchStartY = event.touches[0].clientY;
    }, { passive: true });

    on(readerArea(), 'touchend', (event) => {
      if (settings().traversalMode === 'scroll' || !event.changedTouches.length) {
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

  // Flush progress when the page is hidden.
  on(win, 'pagehide', () => {
    flushProgress();
    readerActions.onHistoryProgress?.();
  });
  on(doc, 'visibilitychange', () => {
    if (doc.visibilityState === 'hidden') {
      flushProgress();
      readerActions.onHistoryProgress?.();
    }
  });

  // Keyboard shortcuts, including the RSVP controls.
  on(doc, 'keydown', (event) => {
    if (event.key === 'Escape') {
      closePanels();
      return;
    }

    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }

    const target = event.target;
    if (target?.closest?.('input, textarea, select, button, [contenteditable="true"]')) {
      return;
    }

    if (
      managedModes &&
      stateRef.mode === 'rsvp' &&
      [' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)
    ) {
      return;
    }

    const rsvpActions = {
      togglePlayPause: () => (typeof readerActions.togglePlayPause === 'function'
        ? readerActions.togglePlayPause()
        : togglePlayPause()),
      skipForward: (n) => (typeof readerActions.skipForward === 'function'
        ? readerActions.skipForward(n)
        : skipForward(n)),
      skipBackward: (n) => (typeof readerActions.skipBackward === 'function'
        ? readerActions.skipBackward(n)
        : skipBackward(n)),
      increaseWPM: (n) => (typeof readerActions.increaseWPM === 'function'
        ? readerActions.increaseWPM(n)
        : increaseWPM(n)),
      decreaseWPM: (n) => (typeof readerActions.decreaseWPM === 'function'
        ? readerActions.decreaseWPM(n)
        : decreaseWPM(n)),
    };

    switch (event.key) {
      case ' ':
        if (stateRef.mode === 'rsvp') {
          event.preventDefault();
          rsvpActions.togglePlayPause();
        }
        break;
      case 'ArrowRight':
        event.preventDefault();
        if (stateRef.mode === 'rsvp') {
          rsvpActions.skipForward(10);
        } else {
          navigateByArrow('right');
        }
        break;
      case 'ArrowLeft':
        event.preventDefault();
        if (stateRef.mode === 'rsvp') {
          rsvpActions.skipBackward(10);
        } else {
          navigateByArrow('left');
        }
        break;
      case 'ArrowUp':
        if (stateRef.mode === 'rsvp') {
          event.preventDefault();
          rsvpActions.increaseWPM(25);
        }
        break;
      case 'ArrowDown':
        if (stateRef.mode === 'rsvp') {
          event.preventDefault();
          rsvpActions.decreaseWPM(25);
        }
        break;
      case 'r':
      case 'R': {
        const select = byId('mode-switcher');
        const next = select?.value === 'rot' ? 'classic' : 'rot';
        if (select) select.value = next;
        if (typeof readerActions.setMode === 'function') {
          readerActions.setMode(next);
        } else {
          setMode(next);
        }
        break;
      }
      case 'f':
        toggleFullscreen();
        break;
      case 't':
      case 'T':
        toggleHideToolbar();
        break;
      default:
        break;
    }
  });

  // Initial paint.
  updateProgress(undefined);
  syncTOCVisibility();
  updateChapterIndicator();

  return {
    renderTOC,
    updateTOCActive,
    updateChapterIndicator,
    syncTOCVisibility,
    setTOCLabel,
    toggleTOC,
    /** Collapses or expands the sidebar (new books start collapsed on mobile). */
    setTOCCollapsed(collapsed) {
      tocCollapsed = !!collapsed;
      syncTOCVisibility();
    },
    isTOCCollapsed: () => tocCollapsed,
    goToChapter,
    navigateChapter,
    goToHref,
    scrollToId,
    /** Scrolls the mounted content to `href` or `id` (highlight anchors). */
    scrollToAnchor(target) {
      const value = String(target || '');
      if (value.includes('#') && !value.startsWith('#')) {
        return goToHref(value);
      }
      const id = value.startsWith('#') ? value.slice(1) : value;
      if (!id) return false;
      scrollToId(id);
      return true;
    },
    pageHorizontal,
    navigateByArrow,
    snapPagedPanel,
    schedulePagedSnap,
    renderReader,
    renderClassicReader,
    updateModeUI,
    setMode,
    getActiveRSVPText,
    getChapterHTML,
    toggleFullscreen,
    toggleHideToolbar,
    setHideToolbar,
    closePanels,
    closeUploadMenu,
    flushProgress,
    scheduleProgressUpdate,
    updateProgress,
    updateChapterPercent(percent) {
      updateProgress(percent);
    },
    destroy() {
      clearTimeout(progressTimer);
      clearTimeout(pagedSnapTimer);
      progressTimer = null;
      pagedSnapTimer = null;
      disposers.splice(0).forEach((dispose) => dispose());
    },
  };
}

