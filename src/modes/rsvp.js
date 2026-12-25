import { AppState, saveRsvpState } from '../utils/storage.js';

const DEFAULT_WPM = 300;
const MIN_WPM = 100;
const MAX_WPM = 800;
const PERSIST_DEBOUNCE_MS = 750;
const PROGRESS_EVENT = 'readrot:rsvp-progress';
const SKIP_WORDS = 10;
const WPM_STEP = 25;
const INTERACTIVE_SELECTOR =
  'input, textarea, select, button, [contenteditable="true"], [contenteditable=""]';

// --- pure helpers ----------------------------------------------------------

export function clampWPM(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return DEFAULT_WPM;
  }
  return Math.max(MIN_WPM, Math.min(MAX_WPM, Math.round(numeric)));
}

export function clampWordIndex(value, wordCount) {
  if (!(Number(wordCount) > 0)) {
    return 0;
  }
  const numeric = Number(value);
  const index = Number.isFinite(numeric) ? Math.trunc(numeric) : 0;
  return Math.max(0, Math.min(Math.trunc(wordCount) - 1, index));
}

export function stripHTML(text) {
  const template = document.createElement('template');
  template.innerHTML = String(text ?? '');
  for (const node of template.content.querySelectorAll('script, style, template, noscript')) {
    node.remove();
  }
  for (const block of template.content.querySelectorAll('p, div, section, li, h1, h2, h3, h4, h5, h6, br, td, blockquote, pre')) {
    block.before(document.createTextNode(' '));
    block.after(document.createTextNode(' '));
  }
  return template.content.textContent || '';
}

export function tokenize(text) {
  return stripHTML(text)
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Splits a word around its optimal recognition point (legacy 30% rule). */
export function splitORP(word) {
  const safeWord = String(word ?? '');
  if (!safeWord) {
    return { left: '', orp: '', right: '' };
  }
  const orpIndex =
    safeWord.length <= 1
      ? 0
      : Math.min(Math.max(1, Math.floor(safeWord.length * 0.3)), safeWord.length - 1);
  return {
    left: safeWord.slice(0, orpIndex),
    orp: safeWord[orpIndex] || '',
    right: safeWord.slice(orpIndex + 1),
  };
}

/** The legacy status line: same string, same rounding, same fallbacks. */
export function formatRsvpStatus(index, total, wpm) {
  if (!(total > 0)) {
    return '0 / 0 - 0 min left';
  }
  const wordsLeft = Math.max(0, total - index - 1);
  const speed = Number(wpm) > 0 ? Number(wpm) : DEFAULT_WPM;
  const minutesLeft = Math.ceil(wordsLeft / speed);
  return `${index + 1} / ${total} - ${minutesLeft} min left`;
}

/** Renders one word with the ORP highlight into `el` (built as text nodes). */
export function renderRsvpWord(el, word) {
  if (!el) {
    return;
  }
  el.textContent = '';
  const parts = splitORP(word);
  const add = (className, text) => {
    if (!text) return;
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text;
    el.appendChild(span);
  };
  add('rsvp-left', parts.left);
  add('orp', parts.orp);
  add('rsvp-right', parts.right);
}

function dispatchProgress() {
  const EventCtor = globalThis.CustomEvent || globalThis.window?.CustomEvent;
  if (!EventCtor || typeof document.dispatchEvent !== 'function') {
    return;
  }
  document.dispatchEvent(new EventCtor(PROGRESS_EVENT));
}

function nextDelayFor(lastWord, intervalMs) {
  return /[.!?]$/.test(lastWord || '') ? intervalMs * 2 : intervalMs;
}

// --- engine ----------------------------------------------------------------

/**
 * Playback core. Owns at most one timeout and reports every displayed word
 * through `onWord(word, index, total)` and playback transitions through
 * `onStateChange(playing)`.
 *
 * The engine never renders during construction: the caller decides where the
 * first word goes (RSVP initial preview). The cursor starts at the saved
 * `state.index`, so a remount resumes instead of restarting.
 *
 * Options:
 * - `store`: progress store (`{wpm, index}`); read per call so a replaced
 *   `AppState.rsvp` is picked up. Defaults to `AppState.rsvp`.
 * - `onPersist(dirty)`: called with the debounce flag; the owner schedules the
 *   write so timers can be torn down with the view.
 * - `saveCheckpoint(event)`: `true` when `event` (`play`, `pause`, `skip`,
 *   `wpm`, `tick`, `seed`) should request a save. Ticks are transient markers,
 *   so a view can leave them to pagehide/unmount flushing.
 * - `onStateChange(playing)`: `true` on play and on every word, `false` once
 *   when playback stops.
 */
export class RSVPEngine {
  constructor(text, wpm = DEFAULT_WPM, onWord, options = {}) {
    this.words = tokenize(text);
    this.wpm = clampWPM(wpm);
    this.onWord = typeof onWord === 'function' ? onWord : () => {};
    this.onStateChange =
      typeof options.onStateChange === 'function' ? options.onStateChange : () => {};
    this.onPersist = typeof options.onPersist === 'function' ? options.onPersist : () => {};
    this.saveCheckpoint =
      typeof options.saveCheckpoint === 'function' ? options.saveCheckpoint : () => true;
    this.progressStore =
      options.store && typeof options.store === 'object' ? options.store : null;
    this.lastWord = '';
    this.playing = false;
    this.timerId = null;
    this.destroyed = false;
    this.index = clampWordIndex(this.progress.index, this.words.length);
  }

  /** The progress store this engine writes, resolved at call time. */
  get progress() {
    return this.progressStore || AppState.rsvp;
  }

  get total() {
    return this.words.length;
  }

  get intervalMs() {
    return 60000 / this.wpm;
  }

  get atEnd() {
    return this.index >= this.words.length;
  }

  clearTimer() {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
  }

  /**
   * Checkpoint after a progress change. The persist hook decides whether a
   * save is due for `event`, so ticks share the path without writing every
   * word while play/pause, skip and speed changes still save.
   */
  commit(event = 'seed') {
    if (this.destroyed) return;
    this.progress.wpm = this.wpm;
    if (this.saveCheckpoint(event)) {
      this.onPersist(true);
    }
  }

  /** Shows the word at `index`; with `advance`, moves the cursor past it. */
  preview(index, { advance = false, event = 'seed' } = {}) {
    if (this.destroyed) return;
    const store = this.progress;
    if (this.words.length === 0) {
      this.index = 0;
      this.lastWord = '';
      store.index = 0;
      store.wpm = this.wpm;
      this.commit(event);
      this.onWord('', 0, 0);
      return;
    }

    const currentIndex = clampWordIndex(index, this.words.length);
    const word = this.words[currentIndex];
    this.lastWord = word;
    store.index = currentIndex;
    store.wpm = this.wpm;
    this.commit(event);
    this.onWord(word, currentIndex, this.words.length);
    this.index = advance ? Math.min(this.words.length, currentIndex + 1) : currentIndex;
  }

  scheduleNext() {
    this.clearTimer();
    if (!this.playing || this.atEnd) {
      return;
    }
    const delay = nextDelayFor(this.lastWord, this.intervalMs);
    this.timerId = setTimeout(() => this.tick(), delay);
  }

  play() {
    if (this.destroyed) return false;
    if (this.playing) {
      return true;
    }
    if (this.words.length === 0) {
      this.stop();
      return false;
    }

    // Pressing play at the end restarts from the first word.
    if (this.atEnd) {
      this.index = 0;
    }

    this.playing = true;
    this.onStateChange(true);
    this.tick();
    return true;
  }

  tick() {
    if (!this.playing) {
      return;
    }
    if (this.atEnd) {
      this.stop();
      return;
    }

    const store = this.progress;
    const currentIndex = this.index;
    const word = this.words[currentIndex];
    this.lastWord = word;
    store.index = currentIndex;
    store.wpm = this.wpm;
    // Report the word before any checkpoint. Ticks are transient progress
    // markers; only the end of playback and explicit actions ask for a save.
    this.onWord(word, currentIndex, this.words.length);
    this.onStateChange(true);
    this.commit('tick');
    dispatchProgress();
    // Advance only after every callback ran, so observers of this word see
    // the word's own index and know they are mid-playback.
    this.index = currentIndex + 1;

    if (this.index >= this.words.length) {
      this.stop('end');
    } else {
      this.scheduleNext();
    }
  }

  /** Stops playback, reporting the transition at most once. */
  stop(event = 'pause') {
    this.clearTimer();
    const changed = this.playing;
    this.playing = false;
    if (changed) {
      this.onStateChange(false);
      if (this.saveCheckpoint(event)) {
        this.onPersist(true);
      }
    }
  }

  /** Flushes pending progress synchronously. */
  saveNow() {
    if (!this.destroyed) this.onPersist(false);
  }

  /** Stops playback and flushes the position; safe to call when stopped. */
  pause(event = 'pause') {
    this.stop(event);
    this.saveNow();
  }

  /** Legacy alias: parks playback and persists progress. */
  finish() {
    this.pause();
  }

  toggle() {
    if (this.playing) {
      this.pause();
      return false;
    }
    this.play();
    return this.playing;
  }

  skip(delta) {
    if (this.destroyed) return;
    const numeric = Number(delta);
    const offset = Number.isFinite(numeric) ? Math.trunc(numeric) : 0;
    const resumePlayback = this.playing;
    const targetIndex = clampWordIndex(this.progress.index + offset, this.words.length);

    this.clearTimer();
    this.preview(targetIndex, { event: 'skip' });
    this.index = targetIndex;
    dispatchProgress();

    if (resumePlayback) {
      if (this.atEnd) {
        this.stop('end');
      } else {
        this.scheduleNext();
      }
    }
  }

  setWPM(wpm) {
    if (this.destroyed) return this.wpm;
    this.wpm = clampWPM(wpm);
    this.commit('wpm');
    if (this.playing) {
      this.scheduleNext();
    }
    return this.wpm;
  }

  /** Replaces the text; playback stops. Returns true when no words remain. */
  setText(text) {
    if (this.destroyed) return this.words.length === 0;
    this.stop('text');
    this.words = tokenize(text);
    this.index = clampWordIndex(this.progress.index, this.words.length);
    this.preview(this.index, { event: 'text' });
    return this.words.length === 0;
  }

  /** Permanently stops playback and releases the pending timer. */
  destroy() {
    this.destroyed = true;
    this.clearTimer();
    this.playing = false;
  }
}

// --- persistence -----------------------------------------------------------

/**
 * Per-store progress slot. A mounted view registers a debounce timer and a
 * flush callback, so its persistence can be torn down with its listeners;
 * legacy callers have no teardown hook and write straight through.
 *
 * @type {WeakMap<object, {
 *   timer: number|null,
 *   flush: (() => void)|null,
 * }>}
 */
const persistSlots = new WeakMap();

function slotFor(store) {
  const target = store && typeof store === 'object' ? store : AppState.rsvp;
  let slot = persistSlots.get(target);
  if (!slot) {
    slot = { timer: null, flush: null };
    persistSlots.set(target, slot);
  }
  return slot;
}

function clearSlotTimer(slot) {
  if (slot.timer !== null) {
    clearTimeout(slot.timer);
    slot.timer = null;
  }
}

/** Saves the shared AppState RSVP progress. */
function writeAppState() {
  try {
    saveRsvpState();
  } catch (error) {
    console.warn('Could not persist RSVP state.', error);
  }
}

/** Flushes pending progress from the shared store. */
function persistNow(store = AppState.rsvp) {
  const slot = slotFor(store);
  clearSlotTimer(slot);
  if (slot.flush) {
    slot.flush();
  } else if (store === AppState.rsvp) {
    writeAppState();
  }
}

/** Debounces a mounted view's progress save. */
function markDirty(store) {
  const slot = slotFor(store);
  clearSlotTimer(slot);
  slot.timer = setTimeout(() => persistNow(store), PERSIST_DEBOUNCE_MS);
}

function flushShared(engine) {
  if (engine.progress === AppState.rsvp) {
    writeAppState();
  }
}

/**
 * Pagehide/visibilitychange for the legacy binding: flush the legacy store.
 * The mounted view owns per-instance listeners that flush its own store, so
 * these shared handlers must not also flush the mounted view's store.
 */
function flushLegacyStore() {
  if (legacyView?.engine) {
    persistNow(legacyView.engine.progress);
  } else {
    writeAppState();
  }
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    flushLegacyStore();
  }
}

function onPageHide() {
  flushLegacyStore();
}

// --- view + module state ---------------------------------------------------

/**
 * The one mounted view, or null. Legacy exports drive a separate legacy
 * engine bound to the document-level markers.
 *
 * @type {{
 *   engine: RSVPEngine,
 *   root: HTMLElement,
 *   token: {dead: boolean},
 *   syncFromShared: () => boolean,
 * } | null}
 */
let activeView = null;

/**
 * @type {{
 *   engine: RSVPEngine | null,
 *   boundRoot: Document,
 *   release: () => void,
 * } | null}
 */
let legacyView = null;

function chapterSource(chapter) {
  if (typeof chapter === 'string') {
    return chapter;
  }
  if (!chapter || typeof chapter !== 'object') {
    return '';
  }
  return chapter.originalContent || chapter.content || '';
}

function updatePlayButton(root, playing) {
  const playButton = root?.querySelector?.('#rsvp-play');
  if (!playButton) {
    return;
  }
  playButton.textContent = playing ? 'Pause' : 'Play';
  playButton.setAttribute('aria-pressed', String(!!playing));
}

function updateWPMInputs(root, wpm) {
  const normalized = clampWPM(wpm);
  const slider = root?.querySelector?.('#rsvp-wpm');
  const label = root?.querySelector?.('#rsvp-wpm-label');
  if (slider) {
    slider.value = String(normalized);
  }
  if (label) {
    label.textContent = `${normalized} WPM`;
  }
  return normalized;
}

function pulse(el) {
  el.classList.remove('rsvp-word-pulse');
  // Force a style flush so the pulse re-applies on every word.
  void el.offsetWidth;
  el.classList.add('rsvp-word-pulse');
}

function buildView(root, chapter) {
  root.classList.add('rsvp-mode');
  root.textContent = '';

  const reader = document.createElement('div');
  reader.id = 'rsvp-reader';

  const word = document.createElement('span');
  word.id = 'rsvp-word';
  word.setAttribute('aria-live', 'polite');
  word.setAttribute('aria-atomic', 'true');

  const title = document.createElement('p');
  title.id = 'rsvp-chapter-title';
  title.className = 'rsvp-chapter-title';
  title.textContent = chapter && typeof chapter === 'object' ? chapter.title || '' : '';

  const controls = document.createElement('section');
  controls.id = 'rsvp-controls';

  const status = document.createElement('span');
  status.id = 'rsvp-status';

  const button = (id, text, label) => {
    const element = document.createElement('button');
    element.id = id;
    element.type = 'button';
    element.textContent = text;
    element.setAttribute('aria-label', label);
    return element;
  };
  const back = button('rsvp-skip-back', '-10', 'Back 10 words');
  const play = button('rsvp-play', 'Play', 'Play or pause');
  play.setAttribute('aria-pressed', 'false');
  const forward = button('rsvp-skip-fwd', '+10', 'Forward 10 words');

  const wpm = document.createElement('input');
  wpm.id = 'rsvp-wpm';
  wpm.type = 'range';
  wpm.min = String(MIN_WPM);
  wpm.max = String(MAX_WPM);
  wpm.step = String(WPM_STEP);
  wpm.setAttribute('aria-label', 'Reading speed in words per minute');

  const wpmLabel = document.createElement('span');
  wpmLabel.id = 'rsvp-wpm-label';

  reader.append(word, title);
  controls.append(status, back, play, forward, wpm, wpmLabel);
  root.append(reader, controls);
  return { word, status };
}

function isEditableTarget(target) {
  // isContentEditable also catches contenteditable="plaintext-only", which the
  // attribute selector below cannot match.
  if (target?.isContentEditable) {
    return true;
  }
  return !!target?.closest?.(INTERACTIVE_SELECTOR);
}

function applyKey(view, event) {
  const target = view.engine;
  switch (event.key) {
    case ' ':
    case 'Space':
      event.preventDefault();
      target.toggle();
      break;
    case 'ArrowRight':
      event.preventDefault();
      target.skip(SKIP_WORDS);
      break;
    case 'ArrowLeft':
      event.preventDefault();
      target.skip(-SKIP_WORDS);
      break;
    case 'ArrowUp':
      event.preventDefault();
      view.setWPM(target.wpm + WPM_STEP);
      break;
    case 'ArrowDown':
      event.preventDefault();
      view.setWPM(target.wpm - WPM_STEP);
      break;
    case 'Home':
      event.preventDefault();
      target.skip(-target.total);
      break;
    case 'End':
      event.preventDefault();
      target.skip(target.total);
      break;
    case 'Escape':
      if (target.playing) {
        event.preventDefault();
        target.pause();
      }
      break;
    default:
      break;
  }
}

function handleKeyDown(event) {
  if (!activeView) {
    return;
  }
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) {
    return;
  }
  if (isEditableTarget(event.target)) {
    return;
  }
  // An open modal dialog owns the keyboard; overlays mark their open state
  // with the `visible` class (see src/ui/overlay.js).
  const doc = activeView.root?.ownerDocument;
  if (doc?.querySelector?.('[role="dialog"].visible')) {
    return;
  }
  applyKey(activeView, event);
}

/**
 * Mounts the RSVP speed reader into `container`, which this mode then owns.
 * `state` is the app state; its `rsvp` fields (wpm, index) seed the starting
 * position and follow every change. Without a state object the shared
 * AppState is used.
 *
 * @param {HTMLElement} container
 * @param {{title?: string, content?: string, originalContent?: string}|string} chapter
 * @param {{rsvp?: {wpm?: number, index?: number}}|null} [state]
 * @returns {{
 *   unmount(): void, destroy(): void, engine: RSVPEngine,
 *   sync(): void, toggle(): boolean, skip(n: number): void, setWPM(wpm: number): number,
 * }}
 */
export function mount(container, chapter, state) {
  if (!container?.ownerDocument) return null;
  unmount();

  const provided = state?.rsvp;
  const usesShared = !provided || provided === AppState.rsvp;
  const { word: wordEl, status: statusEl } = buildView(container, chapter);

  const token = { dead: false };
  let currentWpm;

  const draw = (word, index, total) => {
    if (token.dead) {
      return;
    }
    renderRsvpWord(wordEl, word);
    if (total > 0) {
      pulse(wordEl);
    }
    statusEl.textContent = formatRsvpStatus(index, total, currentWpm);
  };
  const onStateChange = (playing) => {
    if (token.dead) {
      return;
    }
    updatePlayButton(container, playing);
    updateWPMInputs(container, currentWpm);
  };
  const refresh = (engine) => {
    if (!token.dead) {
      draw(engine.lastWord, engine.progress.index, engine.total);
    }
  };

  // Progress lives in the caller-provided state; the shared store mirrors it
  // so legacy helpers and pagehide flushing stay coherent. A non-dirty save
  // checkpoint means another path wrote the shared store (pagehide, the
  // legacy engine), so re-read it instead of overwriting it.
  const syncFromShared = () => {
    const engine = activeView?.engine;
    if (!engine || token.dead || !usesShared) {
      return false;
    }
    const shared = engine.progress;
    const nextIndex = clampWordIndex(shared.index, engine.total);
    if (nextIndex !== engine.index || clampWPM(shared.wpm) !== engine.wpm) {
      currentWpm = clampWPM(shared.wpm);
      engine.wpm = currentWpm;
      engine.index = nextIndex;
      engine.lastWord = engine.words[nextIndex] || '';
      refresh(engine);
      return true;
    }
    return false;
  };

  const initialWpm = clampWPM(provided?.wpm ?? AppState.rsvp.wpm);
  const engine = new RSVPEngine(chapterSource(chapter), initialWpm, draw, {
    store: provided,
    onStateChange,
    // Ticks are transient markers: pagehide/unmount flush the exact position,
    // so only play, pause/end, skip, speed and text changes debounce a save.
    saveCheckpoint: (event) => event !== 'tick' && event !== 'seed',
    onPersist: (dirty) => {
      if (token.dead) return;
      if (dirty) {
        markDirty(engine.progress);
        return;
      }
      persistNow(engine.progress);
      if (usesShared) {
        syncFromShared();
      }
    },
  });
  currentWpm = engine.wpm;
  const store = engine.progress;
  const setWPM = (wpm) => {
    if (token.dead) return currentWpm;
    currentWpm = engine.setWPM(wpm);
    updateWPMInputs(container, currentWpm);
    refresh(engine);
    return currentWpm;
  };
  activeView = { engine, root: container, token, syncFromShared, setWPM };

  // A mounted view owns persistence: debounced while reading and flushed on
  // pagehide/unmount. Caller-provided stores are written by their owner.
  const slot = slotFor(store);
  slot.flush = () => flushShared(engine);

  // Initial preview lands on the resumed word before any timer is armed. The
  // resumed position is a real progress fact, so it is saved once.
  engine.preview(engine.index, { event: 'skip' });

  updatePlayButton(container, false);
  updateWPMInputs(container, currentWpm);

  const listeners = [];
  const listen = (id, type, handler) => {
    const element = container.querySelector(`#${id}`);
    if (!element) return;
    element.addEventListener(type, handler);
    listeners.push([element, type, handler]);
  };
  listen('rsvp-play', 'click', () => {
    if (!token.dead) engine.toggle();
  });
  listen('rsvp-skip-back', 'click', () => {
    if (!token.dead) engine.skip(-SKIP_WORDS);
  });
  listen('rsvp-skip-fwd', 'click', () => {
    if (!token.dead) engine.skip(SKIP_WORDS);
  });
  listen('rsvp-wpm', 'input', (event) => {
    if (!token.dead) setWPM(event.target.value);
  });
  // Arrow keys adjust the slider natively; stop them reaching page shortcuts.
  listen('rsvp-wpm', 'keydown', (event) => event.stopPropagation());

  // Per-view page lifecycle listeners bound to this view's own document and
  // window. Teardown removes exactly these instances, so unmounting a mounted
  // view can never detach the legacy binding's shared handlers (and vice
  // versa). They flush only this view's store.
  const doc = container.ownerDocument;
  const win = doc.defaultView || window;
  const onPageHide = () => persistNow(store);
  const onVisibilityChange = () => {
    if (doc.visibilityState === 'hidden') {
      persistNow(store);
    }
  };
  win.addEventListener('pagehide', onPageHide);
  doc.addEventListener('visibilitychange', onVisibilityChange);
  doc.addEventListener('keydown', handleKeyDown);

  const teardown = () => {
    if (token.dead) {
      return;
    }
    token.dead = true;
    engine.destroy();
    doc.removeEventListener('keydown', handleKeyDown);
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    win.removeEventListener('pagehide', onPageHide);
    for (const [element, type, handler] of listeners) {
      element.removeEventListener(type, handler);
    }
    // Persist the final position once, before the owned markup goes away.
    persistNow(store);
    persistSlots.delete(store);
    if (activeView?.token === token) {
      activeView = null;
    }
    container.classList.remove('rsvp-mode');
    container.textContent = '';
  };
  token.teardown = teardown;

  return {
    unmount: teardown,
    destroy: teardown,
    engine,
    sync: () => {
      if (token.dead) return;
      updatePlayButton(container, engine.playing);
      updateWPMInputs(container, currentWpm);
    },
    toggle: () => engine.toggle(),
    skip: (amount) => engine.skip(amount),
    setWPM,
  };
}

/** Removes the mounted RSVP view and all of its listeners and timers. */
export function unmount() {
  const view = activeView;
  if (!view) {
    return;
  }
  // Tear down through this module's live reference: the view may have been
  // replaced before the teardown is requested, and its token is the only
  // guard against a second unmount.
  view.token.teardown();
  if (activeView === view) {
    activeView = null;
  }
}

/** The engine owned by the mounted view, or null when nothing is mounted. */
export function getEngine() {
  return activeView?.engine || null;
}

// --- legacy exports (removed once main.js mounts the mode in Wave 2) ------

/**
 * Binds the document-level `#rsvp-*` controls once per document and tracks
 * the legacy pagehide/visibility listeners so they can be released too.
 */
function bindLegacyControls() {
  const doc = document;
  if (legacyView && legacyView.boundRoot === doc) {
    return;
  }
  // A previous document (tests, re-init) must not keep its listeners.
  legacyView?.engine?.destroy();
  legacyView?.release?.();
  const listeners = [];
  const listen = (id, type, handler) => {
    const element = doc.getElementById(id);
    if (!element) return;
    element.addEventListener(type, handler);
    listeners.push([element, type, handler]);
  };
  listen('rsvp-play', 'click', () => togglePlayPause());
  listen('rsvp-skip-back', 'click', () => skipBackward(SKIP_WORDS));
  listen('rsvp-skip-fwd', 'click', () => skipForward(SKIP_WORDS));
  listen('rsvp-wpm', 'input', (event) => setLegacyWPM(event.target.value));
  const win = window;
  win.addEventListener('pagehide', onPageHide);
  doc.addEventListener('visibilitychange', onVisibilityChange);
  legacyView = {
    engine: null,
    boundRoot: doc,
    release: () => {
      for (const [element, type, handler] of listeners) {
        element.removeEventListener(type, handler);
      }
      win.removeEventListener('pagehide', onPageHide);
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}

function setLegacyWPM(next) {
  const target = legacyView?.engine;
  const wpm = target ? target.setWPM(next) : clampWPM(next);
  AppState.rsvp.wpm = wpm;
  updateWPMInputs(document, wpm);
  persistNow(AppState.rsvp);
}

function legacyRenderWord(engineRef, word, index, total) {
  renderRsvpWord(document.getElementById('rsvp-word'), word);
  const statusEl = document.getElementById('rsvp-status');
  if (statusEl) {
    statusEl.textContent = formatRsvpStatus(index, total, engineRef.wpm);
  }
}

/**
 * Legacy entry point: drives the document-level `#rsvp-reader` markers used by
 * the pre-mount layout. Kept until main.js calls mount() in Wave 2. Repeated
 * calls with the same chapter keep the current position; changed text re-seeds
 * the view from the saved position.
 */
export function initRSVPMode(text) {
  bindLegacyControls();
  const source = String(text ?? '');

  if (legacyView.engine) {
    const current = legacyView.engine;
    const nextWords = tokenize(source);
    current.stop();
    if (current.words.join(' ') !== nextWords.join(' ')) {
      current.words = nextWords;
      current.index = clampWordIndex(AppState.rsvp.index, nextWords.length);
      current.preview(current.index);
    }
    updateWPMInputs(document, current.wpm);
    updatePlayButton(document, current.playing);
    return;
  }

  const engineRef = new RSVPEngine(source, AppState.rsvp.wpm, null, {
    onStateChange: (playing) => {
      if (legacyView?.engine !== engineRef) return;
      updatePlayButton(document, playing);
      updateWPMInputs(document, engineRef.wpm);
    },
    onPersist: (dirty) => {
      if (legacyView?.engine !== engineRef) return;
      persistNow(AppState.rsvp);
      if (dirty) return;
      // A mounted view on the shared store re-reads it at this checkpoint, so
      // legacy navigation reaches the mounted markers.
      activeView?.syncFromShared();
    },
  });
  engineRef.onWord = (word, index, total) => legacyRenderWord(engineRef, word, index, total);
  legacyView.engine = engineRef;
  engineRef.wpm = clampWPM(AppState.rsvp.wpm);
  engineRef.index = clampWordIndex(AppState.rsvp.index, engineRef.total);
  AppState.rsvp.wpm = engineRef.wpm;
  engineRef.preview(engineRef.index);
  updateWPMInputs(document, engineRef.wpm);
  updatePlayButton(document, false);
}

export function pauseRSVP() {
  if (!legacyView?.engine) {
    updatePlayButton(document, false);
    persistNow(AppState.rsvp);
    return;
  }
  legacyView.engine.pause();
}

export function togglePlayPause() {
  const target = legacyView?.engine;
  return target ? target.toggle() : false;
}

export function skipForward(amount = SKIP_WORDS) {
  legacyView?.engine?.skip(Math.abs(Number(amount) || SKIP_WORDS));
}

export function skipBackward(amount = SKIP_WORDS) {
  legacyView?.engine?.skip(-Math.abs(Number(amount) || SKIP_WORDS));
}

export function increaseWPM(step = WPM_STEP) {
  const numericStep = Number(step);
  const delta = Number.isFinite(numericStep) ? Math.abs(numericStep) : WPM_STEP;
  const current = legacyView?.engine?.wpm ?? AppState.rsvp.wpm;
  setLegacyWPM(clampWPM(current) + delta);
}

export function decreaseWPM(step = WPM_STEP) {
  const numericStep = Number(step);
  const delta = Number.isFinite(numericStep) ? Math.abs(numericStep) : WPM_STEP;
  const current = legacyView?.engine?.wpm ?? AppState.rsvp.wpm;
  setLegacyWPM(clampWPM(current) - delta);
}
