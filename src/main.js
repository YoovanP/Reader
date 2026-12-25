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

const $ = (id) => document.getElementById(id);
const MODE_KEY = 'readrot-last-mode';
const MODES = { classic, bionic, rsvp, rot };
const activeBookId = () => AppState.book?.libraryId || AppState.book?.fileId || AppState.book?.id;
let settingsCtl, libraryCtl, toolbarCtl, uploadCtl, highlightsCtl;
let activeMode = null, aiController = null, wakeLock = null, lastTapTime = 0;

initStorage();
try {
  const saved = localStorage.getItem(MODE_KEY);
  if (saved && MODES[saved]) AppState.mode = saved;
} catch { /* storage unavailable */ }
applySettingsToDOM();
initOverlayAccessibility();
for (const id of ['rsvp-reader', 'rsvp-controls', 'rot-controls']) $(id)?.remove();
const rsvpMount = Object.assign(document.createElement('div'), { id: 'rsvp-mount' });
$('reader-area')?.appendChild(rsvpMount);

function setTtsOpen(open) {
  const controls = $('tts-controls');
  if (controls) controls.hidden = !open;
  $('tts-toggle')?.setAttribute('aria-expanded', String(!!open));
}
const tts = createTTS({
  onStateChange: (s) => {
    const el = $('tts-status');
    if (s.state === 'playing') setTtsOpen(true);
    if (el) el.textContent = s.unavailable ? 'Speech unavailable.' : s.state === 'playing' ? `Reading ${s.index + 1}/${s.total}` : s.state === 'paused' ? 'Paused' : '';
  },
});
function wireTTS() {
  const controls = $('tts-controls'), select = $('tts-voice');
  if (!controls) return;
  $('tts-toggle')?.addEventListener('click', () => setTtsOpen(controls.hidden));
  const refreshVoices = () => select?.replaceChildren(...tts.getVoices().map((v) =>
    Object.assign(document.createElement('option'), { value: v.voiceURI, textContent: v.name })));
  refreshVoices();
  globalThis.speechSynthesis?.addEventListener?.('voiceschanged', refreshVoices);
  $('tts-play')?.addEventListener('click', () => tts.play(AppState.mode === 'rsvp' ? rsvpMount : $('classic-reader')));
  $('tts-pause')?.addEventListener('click', () => tts.pause());
  $('tts-stop')?.addEventListener('click', () => tts.stop());
  select?.addEventListener('change', (e) => tts.setVoice(e.target.value));
  $('tts-rate')?.addEventListener('input', (e) => tts.setRate(Number(e.target.value)));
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
function updateEta() {
  const el = $('reading-eta');
  if (!el) return;
  const chapter = AppState.chapters[AppState.currentChapter];
  const words = String(chapter?.originalContent || chapter?.content || '').replace(/<[^>]*>/g, ' ').trim().split(/\s+/).filter(Boolean).length;
  el.textContent = words ? `~${Math.max(1, Math.round(words / 230))} min` : '';
}
function teardownMode() {
  MODES[activeMode]?.unmount();
  activeMode = null;
  const dock = $('rot-dock');
  if (dock) { dock.replaceChildren(); dock.classList.add('hidden'); }
  tts.stop();
  abortAI();
}
function updateModeVisibility() {
  const mode = AppState.mode, hasBook = AppState.chapters.length > 0, classicEl = $('classic-reader');
  if (classicEl) classicEl.style.display = mode === 'rsvp' ? 'none' : 'block';
  rsvpMount.style.display = mode === 'rsvp' ? 'flex' : 'none';
  $('reader-area')?.classList.toggle('mode-rsvp', mode === 'rsvp');
  $('drop-zone')?.classList.toggle('hidden', hasBook);
  $('chapter-nav')?.classList.toggle('hidden', mode === 'rsvp' || !hasBook);
  $('rot-dock')?.classList.toggle('hidden', mode !== 'rot' || !hasBook);
  const scope = mode === 'rsvp' ? rsvpMount : classicEl;
  scope?.querySelectorAll('#rsvp-reader, #rsvp-controls').forEach((el) => { el.style.display = 'flex'; });
  const select = $('mode-switcher');
  if (select && select.value !== mode) select.value = mode;
}
function renderRot(html) {
  const host = $('classic-reader');
  if (!host) return;
  const body = host.querySelector('#rot-content') || host.appendChild(Object.assign(document.createElement('div'), { id: 'rot-content', className: 'rot-content' }));
  const idx = AppState.currentChapter;
  const safe = classic.sanitizeForInsertion(html, { chapterIndex: idx, chapters: AppState.chapters });
  body.innerHTML = `<section id="chapter-panel-${idx}" class="chapter-section" data-chapter-index="${idx}">${safe}</section>`;
}
function mountMode() {
  const name = AppState.mode;
  if (!MODES[name] || !AppState.chapters.length) return;
  const container = name === 'rsvp' ? rsvpMount : $('classic-reader');
  if (!container) return;
  activeMode = name;
  const state = name === 'rot' ? { ...AppState, render: ({ content }) => renderRot(content) } : AppState;
  MODES[name].mount(container, AppState.chapters[AppState.currentChapter], state);
  if (name === 'rot') {
    const controls = container.querySelector('#rot-controls'), dock = $('rot-dock');
    if (controls && dock) { dock.replaceChildren(controls); dock.classList.remove('hidden'); }
  }
  updateModeVisibility();
  updateEta();
}
function setMode(mode) {
  if (!MODES[mode] || mode === AppState.mode) return AppState.mode;
  teardownMode();
  AppState.mode = mode;
  AppState.rot.active = mode === 'rot';
  try { localStorage.setItem(MODE_KEY, mode); } catch { /* storage unavailable */ }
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
  tts.stop();
  abortAI();
  if (AppState.mode === 'classic' || AppState.mode === 'bionic') {
    classic.goToChapter(next);
    AppState.currentChapter = next;
    saveReaderState();
  } else {
    AppState.currentChapter = next;
    AppState.rsvp.index = 0;
    saveReaderState();
    teardownMode();
    mountMode();
  }
  updateEta();
  toolbarCtl?.updateChapterIndicator();
  toolbarCtl?.updateTOCActive();
  libraryCtl?.scheduleProgressUpdate(0);
  return next;
}
function renderReader() {
  const area = $('reader-area'), scrollTop = area?.scrollTop || 0;
  if (AppState.mode === 'classic') classic.renderClassicReader($('classic-reader'), AppState);
  else if (AppState.mode === 'bionic') bionic.render(AppState);
  else { teardownMode(); mountMode(); }
  if (area && scrollTop > 0) requestAnimationFrame(() => { area.scrollTop = scrollTop; });
  updateEta();
  toolbarCtl?.renderTOC();
  toolbarCtl?.updateChapterIndicator();
}
async function syncWakeLock() {
  const want = !!AppState.settings.keepAwake && document.visibilityState === 'visible' && 'wakeLock' in navigator;
  if (!want) { try { await wakeLock?.release(); } catch { /* released */ } wakeLock = null; return; }
  if (wakeLock) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } catch { /* unavailable */ }
}
const toggleFullscreen = () => (document.fullscreenElement ? document.exitFullscreen?.() : document.documentElement.requestFullscreen?.());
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
  highlightsCtl?.refresh(activeBookId());
  const st = options.resume?.scrollTop ?? 0;
  if (st > 0) requestAnimationFrame(() => { const a = $('reader-area'); if (a) a.scrollTop = st; });
}
function wireReaderTapToggle() {
  const area = $('reader-area');
  if (!area) return;
  const ignore = (t) => Boolean(t?.closest?.('a, button, input, select, textarea, mark, aside, #highlight-popover, #rsvp-controls, #rot-controls'));
  const centerTap = (x) => { const w = window.innerWidth || 1; return x > w * 0.25 && x < w * 0.75; };
  area.addEventListener('touchend', (e) => {
    if (!AppState.chapters.length || e.touches.length || ignore(e.target) || String(window.getSelection?.() || '').trim()) return;
    const x = e.changedTouches?.[0]?.clientX ?? 0, now = Date.now();
    if (centerTap(x) && now - lastTapTime < 300) { lastTapTime = 0; toolbarCtl?.toggleHideToolbar(); }
    else if (centerTap(x)) lastTapTime = now;
  }, { passive: true });
}
function wireControllers() {
  settingsCtl = initSettings($('settings-drawer'), {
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
        settingsCtl?.sync(); syncWakeLock(); libraryCtl?.syncAvailability(); libraryCtl?.render(); highlightsCtl?.refresh(activeBookId()); renderReader();
      },
      keyManager: KeyManager,
    },
  });
  uploadCtl = initUpload(document.body, {
    state: AppState,
    actions: { onBookLoaded, onHistorySave: (item) => LibraryDB.saveBook(item), releaseResources: () => clearResources(), getLibraryItem: (id) => LibraryDB.getBook(id), tts: { stop: () => tts.stop() }, ai: { abort: abortAI, startSlopify } },
  });
  toolbarCtl = initToolbar(document.body, {
    state: AppState,
    actions: { manageModeBindings: true, goToChapter, renderReader, setMode, onFullscreen: toggleFullscreen, onHistoryProgress: () => libraryCtl?.scheduleProgressUpdate(0), stopSpeech: () => tts.stop(), abortAI },
  });
  libraryCtl = initLibrary($('library-overlay'), {
    state: AppState,
    actions: { fileHandleDB: FileHandleDB, openFile: (file, options) => uploadCtl.handleFile(file, options), openPastedText: (text, title, options) => uploadCtl.handlePastedText(text, title, true, options) },
  });
  highlightsCtl = initHighlights($('reader-area'), { state: AppState, actions: { goToChapter, libraryDB: LibraryDB } });
}
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => { navigator.serviceWorker.register('./service-worker.js', { updateViaCache: 'none' }).then((r) => r.update?.()).catch(() => {}); });
}
window.addEventListener('pagehide', (event) => { tts.stop(); abortAI(); saveRsvpState(); saveReaderState(); if (!event.persisted) clearResources(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { saveRsvpState(); saveReaderState(); } syncWakeLock(); });
wireTTS();
wireControllers();
wireReaderTapToggle();
updateModeVisibility();
syncWakeLock();
