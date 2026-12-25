import { AppState, FileHandleDB, LibraryDB, applySettingsToDOM, clearResources, initStorage, saveReaderState, saveRsvpState } from './utils/storage.js';
import { exportBackup, importBackup } from './utils/backup.js';
import { initOverlayAccessibility } from './ui/overlay.js';
import { init as initSettings } from './ui/settings.js';
import { init as initLibrary } from './ui/library.js';
import { init as initToolbar } from './ui/toolbar.js';
import { init as initUpload } from './ui/upload.js';
import { init as initHighlights } from './ui/highlights.js';
import * as classic from './modes/classic.js';
import * as bionic from './modes/bionic.js';
import * as rsvp from './modes/rsvp.js';
import * as rot from './modes/rot.js';
import { createTTS } from './modes/tts.js';
import { KeyManager } from './ai/keys.js';
import { streamSlopify } from './ai/slopify.js';
let settingsCtl, libraryCtl, toolbarCtl, uploadCtl, highlightsCtl;
let activeMode = null, aiController = null, wakeLock = null;
initStorage();
applySettingsToDOM();
initOverlayAccessibility();
for (const id of ['rsvp-reader', 'rsvp-controls', 'rot-controls']) document.getElementById(id)?.remove();
const rsvpMount = document.createElement('div');
rsvpMount.id = 'rsvp-mount';
document.getElementById('reader-area')?.appendChild(rsvpMount);
const tts = createTTS({
  onStateChange: (s) => {
    const el = document.getElementById('tts-status');
    if (el) el.textContent = s.unavailable ? 'Speech unavailable.'
      : s.state === 'playing' ? `Reading ${s.index + 1}/${s.total}`
      : s.state === 'paused' ? 'Paused' : '';
  },
});
function wireTTS() {
  const controls = document.getElementById('tts-controls');
  if (!controls) return;
  controls.hidden = false;
  const select = document.getElementById('tts-voice');
  const refreshVoices = () => select && select.replaceChildren(...tts.getVoices().map((v) =>
    Object.assign(document.createElement('option'), { value: v.voiceURI, textContent: v.name })));
  refreshVoices();
  globalThis.speechSynthesis?.addEventListener?.('voiceschanged', refreshVoices);
  document.getElementById('tts-play')?.addEventListener('click', () => {
    tts.play(AppState.mode === 'rsvp' ? rsvpMount : document.getElementById('classic-reader'));
  });
  document.getElementById('tts-pause')?.addEventListener('click', () => tts.pause());
  document.getElementById('tts-stop')?.addEventListener('click', () => tts.stop());
  select?.addEventListener('change', (e) => tts.setVoice(e.target.value));
  document.getElementById('tts-rate')?.addEventListener('input', (e) => tts.setRate(Number(e.target.value)));
}
function abortAI() {
  aiController?.abort();
  aiController = null;
}
const startSlopify = (provider, text, onChunk) => {
  abortAI();
  aiController = new AbortController();
  return streamSlopify({ provider, text, onChunk, signal: aiController.signal, getKey: KeyManager.get })
    .finally(() => { aiController = null; });
};
const MODES = { classic, bionic, rsvp, rot };
function teardownMode() {
  MODES[activeMode]?.unmount();
  activeMode = null;
  tts.stop();
  abortAI();
}
function updateModeVisibility() {
  const mode = AppState.mode;
  const hasBook = AppState.chapters.length > 0;
  const classicEl = document.getElementById('classic-reader');
  if (classicEl) classicEl.style.display = mode === 'rsvp' ? 'none' : 'block';
  rsvpMount.style.display = mode === 'rsvp' ? 'block' : 'none';
  document.getElementById('reader-area')?.classList.toggle('mode-rsvp', mode === 'rsvp');
  document.getElementById('drop-zone')?.classList.toggle('hidden', hasBook);
  document.getElementById('chapter-nav')?.classList.toggle('hidden', mode === 'rsvp' || !hasBook);
  const scope = mode === 'rsvp' ? rsvpMount : classicEl;
  scope?.querySelectorAll('#rsvp-reader, #rsvp-controls, #rot-controls').forEach((el) => {
    el.style.display = 'flex';
  });
}
function mountMode() {
  const name = AppState.mode;
  if (!MODES[name] || !AppState.chapters.length) return;
  const container = name === 'rsvp' ? rsvpMount : document.getElementById('classic-reader');
  if (!container) return;
  activeMode = name;
  MODES[name].mount(container, AppState.chapters[AppState.currentChapter], AppState);
  updateModeVisibility();
}
function setMode(mode) {
  if (!MODES[mode] || mode === AppState.mode) return AppState.mode;
  teardownMode();
  AppState.mode = mode;
  AppState.rot.active = mode === 'rot';
  const select = document.getElementById('mode-switcher');
  if (select && select.value !== mode) select.value = mode;
  mountMode();
  toolbarCtl?.renderTOC();
  toolbarCtl?.updateChapterIndicator();
  return mode;
}
function goToChapter(index) {
  const total = AppState.chapters.length;
  if (!total) return 0;
  const next = Math.max(0, Math.min(total - 1, Number(index) || 0));
  if (next === AppState.currentChapter) return next;
  saveReaderState();
  tts.stop();
  abortAI();
  if (AppState.mode === 'classic' || AppState.mode === 'bionic') {
    classic.goToChapter(next);
  } else {
    AppState.currentChapter = next;
    AppState.rsvp.index = 0;
    saveReaderState();
    teardownMode();
    mountMode();
  }
  toolbarCtl?.updateChapterIndicator();
  toolbarCtl?.updateTOCActive();
  libraryCtl?.scheduleProgressUpdate(0);
  return next;
}
function renderReader() {
  const area = document.getElementById('reader-area');
  const scrollTop = area?.scrollTop || 0;
  if (AppState.mode === 'classic') {
    classic.renderClassicReader(document.getElementById('classic-reader'), AppState);
  } else if (AppState.mode === 'bionic') {
    bionic.render(AppState);
  } else {
    teardownMode();
    mountMode();
  }
  if (area && scrollTop > 0) requestAnimationFrame(() => { area.scrollTop = scrollTop; });
  toolbarCtl?.renderTOC();
  toolbarCtl?.updateChapterIndicator();
}
async function syncWakeLock() {
  const want = !!AppState.settings.keepAwake && document.visibilityState === 'visible' && 'wakeLock' in navigator;
  if (!want) { try { await wakeLock?.release(); } catch { /* released */ } wakeLock = null; return; }
  if (wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* unavailable */ }
}
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.();
}
function onBookLoaded(book, chapters, options = {}) {
  teardownMode();
  AppState.book = book;
  AppState.chapters = chapters;
  AppState.currentChapter = options.resume?.chapter ?? 0;
  AppState.rsvp.index = options.resume?.rsvpIndex ?? 0;
  saveReaderState();
  mountMode();
  toolbarCtl?.renderTOC();
  toolbarCtl?.updateChapterIndicator();
  highlightsCtl?.refresh(book.libraryId || book.fileId || book.id);
  const st = options.resume?.scrollTop ?? 0;
  if (st > 0) requestAnimationFrame(() => { const a = document.getElementById('reader-area'); if (a) a.scrollTop = st; });
}
function wireControllers() {
  settingsCtl = initSettings(document.getElementById('settings-drawer'), {
    state: AppState,
    actions: {
      onTraversalChange: () => renderReader(),
      onFullscreen: toggleFullscreen,
      onHistoryChange: () => libraryCtl?.syncAvailability(),
      onKeepAwakeChange: () => syncWakeLock(),
      exportBackup: async () => {
        const url = URL.createObjectURL(new Blob([await exportBackup()], { type: 'application/json' }));
        Object.assign(document.createElement('a'), { href: url, download: `readrot-backup-${new Date().toISOString().slice(0, 10)}.json` }).click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      },
      importBackup: async (file) => {
        await importBackup(await file.text());
        settingsCtl?.sync();
        libraryCtl?.render();
      },
      keyManager: KeyManager,
    },
  });
  uploadCtl = initUpload(document.body, {
    state: AppState,
    actions: {
      onBookLoaded,
      onHistorySave: (item) => LibraryDB.saveBook(item),
      releaseResources: () => clearResources(),
      getLibraryItem: (id) => LibraryDB.getBook(id),
      tts: { stop: () => tts.stop() },
      ai: { abort: abortAI, startSlopify },
    },
  });
  toolbarCtl = initToolbar(document.body, {
    state: AppState,
    actions: {
      manageModeBindings: true,
      goToChapter,
      renderReader,
      setMode,
      onFullscreen: toggleFullscreen,
      onHistoryProgress: () => libraryCtl?.scheduleProgressUpdate(0),
      stopSpeech: () => tts.stop(),
      abortAI,
    },
  });
  libraryCtl = initLibrary(document.getElementById('library-overlay'), {
    state: AppState,
    actions: {
      fileHandleDB: FileHandleDB,
      openFile: (file, options) => uploadCtl.handleFile(file, options),
      openPastedText: (text, title, options) => uploadCtl.handlePastedText(text, title, true, options),
    },
  });
  highlightsCtl = initHighlights(document.getElementById('reader-area'), {
    state: AppState,
    actions: { goToChapter, libraryDB: LibraryDB },
  });
}
function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./service-worker.js').catch(() => {});
  });
}
window.addEventListener('pagehide', () => {
  tts.stop();
  abortAI();
  saveRsvpState();
  saveReaderState();
  clearResources();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    saveRsvpState();
    saveReaderState();
  }
  syncWakeLock();
});
wireTTS();
wireControllers();
updateModeVisibility();
syncWakeLock();
registerServiceWorker();
