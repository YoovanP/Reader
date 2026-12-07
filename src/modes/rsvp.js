import { AppState, saveRsvpState } from '../utils/storage.js';
import { escapeHTML } from '../utils/html.js';

const DEFAULT_WPM = 300;
const MIN_WPM = 100;
const MAX_WPM = 800;
const PERSIST_DEBOUNCE_MS = 750;

let persistTimer = null;
let persistDirty = false;

function clampWPM(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return DEFAULT_WPM;
  }
  return Math.max(MIN_WPM, Math.min(MAX_WPM, Math.round(numeric)));
}

function clampIndex(value, wordCount) {
  if (wordCount <= 0) {
    return 0;
  }
  const numeric = Number(value);
  const index = Number.isFinite(numeric) ? Math.trunc(numeric) : 0;
  return Math.max(0, Math.min(wordCount - 1, index));
}

function persistRsvpStateNow() {
  clearTimeout(persistTimer);
  persistTimer = null;
  if (!persistDirty) {
    return;
  }
  persistDirty = false;
  try {
    saveRsvpState();
  } catch (error) {
    persistDirty = true;
    console.warn('Could not persist RSVP state.', error);
  }
}

function scheduleRsvpStateSave() {
  persistDirty = true;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistRsvpStateNow, PERSIST_DEBOUNCE_MS);
}

function notifyRsvpProgress() {
  document.dispatchEvent(new CustomEvent('readrot:rsvp-progress'));
}

function syncPlaybackUI(playing) {
  const isPlaying = !!playing;
  AppState.rsvp.playing = isPlaying;
  const playButton = document.getElementById('rsvp-play');
  if (playButton) {
    playButton.innerText = isPlaying ? 'Pause' : 'Play';
    playButton.setAttribute('aria-pressed', String(isPlaying));
  }
}

function syncWPMUI(wpm) {
  const normalized = clampWPM(wpm);
  const slider = document.getElementById('rsvp-wpm');
  const label = document.getElementById('rsvp-wpm-label');
  if (slider) {
    slider.value = String(normalized);
  }
  if (label) {
    label.innerText = `${normalized} WPM`;
  }
  return normalized;
}

function stripHTML(text) {
  const div = document.createElement('div');
  div.innerHTML = text;
  return div.textContent || div.innerText || '';
}

function tokenize(text) {
  return text
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

class RSVPEngine {
  constructor(text, wpm = 300, onWord) {
    this.words = tokenize(stripHTML(text));
    this.wpm = clampWPM(wpm);
    this.index = 0;
    this.playing = false;
    this.timerId = null;
    this.onWord = onWord;
    this.lastWord = '';

    AppState.rsvp.wpm = this.wpm;
    this.preview(AppState.rsvp.index);
    syncPlaybackUI(false);
    scheduleRsvpStateSave();
  }

  get intervalMs() { return 60000 / this.wpm; }

  clearTimer() {
    clearTimeout(this.timerId);
    this.timerId = null;
  }

  preview(index, { advance = false } = {}) {
    if (this.words.length === 0) {
      this.index = 0;
      this.lastWord = '';
      AppState.rsvp.index = 0;
      this.onWord('', 0, 0);
      return;
    }

    const currentIndex = clampIndex(index, this.words.length);
    const word = this.words[currentIndex];
    AppState.rsvp.index = currentIndex;
    this.lastWord = word;
    this.onWord(word, currentIndex, this.words.length);
    this.index = advance ? Math.min(this.words.length, currentIndex + 1) : currentIndex;
  }

  scheduleNext() {
    this.clearTimer();
    if (!this.playing || this.index >= this.words.length) {
      return;
    }
    const delay = /[.!?]$/.test(this.lastWord) ? this.intervalMs * 2 : this.intervalMs;
    this.timerId = setTimeout(() => this.tick(), delay);
  }

  play() {
    if (this.playing) {
      return true;
    }
    if (this.words.length === 0) {
      this.finish();
      return false;
    }

    if (this.index >= this.words.length) {
      this.index = 0;
    }

    this.playing = true;
    syncPlaybackUI(true);
    this.tick();
    return true;
  }

  tick() {
    if (!this.playing) {
      return;
    }
    if (this.index >= this.words.length) {
      this.finish();
      return;
    }

    const currentIndex = this.index;
    const word = this.words[currentIndex];
    this.onWord(word, currentIndex, this.words.length);
    AppState.rsvp.index = currentIndex;
    this.lastWord = word;
    this.index = currentIndex + 1;
    scheduleRsvpStateSave();
    notifyRsvpProgress();

    if (this.index >= this.words.length) {
      this.finish();
    } else {
      this.scheduleNext();
    }
  }

  pause({ flush = true } = {}) {
    this.clearTimer();
    this.playing = false;
    syncPlaybackUI(false);
    if (flush) {
      persistRsvpStateNow();
    }
  }

  finish() {
    this.clearTimer();
    this.playing = false;
    syncPlaybackUI(false);
    persistRsvpStateNow();
  }

  skip(n) {
    if (this.words.length === 0) {
      this.preview(0);
      scheduleRsvpStateSave();
      return;
    }

    const numeric = Number(n);
    const offset = Number.isFinite(numeric) ? Math.trunc(numeric) : 0;
    const currentIndex = clampIndex(AppState.rsvp.index, this.words.length);
    const targetIndex = clampIndex(currentIndex + offset, this.words.length);
    const resumePlayback = this.playing;

    this.clearTimer();
    this.preview(targetIndex, { advance: true });
    scheduleRsvpStateSave();
    notifyRsvpProgress();

    if (resumePlayback) {
      if (this.index >= this.words.length) {
        this.finish();
      } else {
        this.scheduleNext();
      }
    }
  }

  setWPM(wpm) {
    this.wpm = clampWPM(wpm);
    AppState.rsvp.wpm = this.wpm;
    syncWPMUI(this.wpm);
    scheduleRsvpStateSave();
    if (this.playing) {
      this.scheduleNext();
    }
    return this.wpm;
  }

  setText(text) {
    this.pause({ flush: false });
    this.words = tokenize(stripHTML(text));
    this.preview(AppState.rsvp.index);
    scheduleRsvpStateSave();
  }
}

let engine = null;
let initialized = false;

function renderWord(word, index, total) {
  const wordEl = document.getElementById('rsvp-word');
  const statusEl = document.getElementById('rsvp-status');
  if (!wordEl || !statusEl) {
    return;
  }

  if (total <= 0) {
    wordEl.textContent = '';
    wordEl.classList.remove('rsvp-word-pulse');
    statusEl.innerText = '0 / 0 - 0 min left';
    return;
  }

  const safeWord = String(word || '');
  const orpIndex = safeWord.length <= 1
    ? 0
    : Math.min(Math.max(1, Math.floor(safeWord.length * 0.3)), safeWord.length - 1);
  const w1 = safeWord.slice(0, orpIndex);
  const orp = safeWord[orpIndex] || '';
  const w2 = safeWord.slice(orpIndex + 1);

  wordEl.innerHTML = `<span class="rsvp-left">${escapeHTML(w1)}</span><span class="orp">${escapeHTML(orp)}</span><span class="rsvp-right">${escapeHTML(w2)}</span>`;
  wordEl.classList.remove('rsvp-word-pulse');
  void wordEl.offsetWidth;
  wordEl.classList.add('rsvp-word-pulse');

  const wordsLeft = Math.max(0, total - index - 1);
  const minutesLeft = AppState.rsvp.wpm > 0 ? Math.ceil(wordsLeft / AppState.rsvp.wpm) : 0;
  statusEl.innerText = `${index + 1} / ${total} - ${minutesLeft} min left`;
}

function bindControls() {
  if (initialized) {
    return;
  }

  const playButton = document.getElementById('rsvp-play');
  const backButton = document.getElementById('rsvp-skip-back');
  const forwardButton = document.getElementById('rsvp-skip-fwd');
  const wpmSlider = document.getElementById('rsvp-wpm');

  if (playButton) playButton.onclick = () => togglePlayPause();
  if (backButton) backButton.onclick = () => skipBackward(10);
  if (forwardButton) forwardButton.onclick = () => skipForward(10);

  AppState.rsvp.wpm = syncWPMUI(AppState.rsvp.wpm);
  if (wpmSlider) {
    wpmSlider.oninput = (e) => {
      const next = engine
        ? engine.setWPM(e.target.value)
        : clampWPM(e.target.value);
      if (!engine) {
        AppState.rsvp.wpm = next;
        syncWPMUI(next);
        scheduleRsvpStateSave();
      }
    };
  }

  syncPlaybackUI(false);
  window.addEventListener('pagehide', persistRsvpStateNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      persistRsvpStateNow();
    }
  });

  initialized = true;
}

export function initRSVPMode(text) {
  bindControls();

  if (engine) {
    engine.setText(text);
    return;
  }

  engine = new RSVPEngine(text, AppState.rsvp.wpm, renderWord);
}

export function pauseRSVP() {
  if (!engine) {
    syncPlaybackUI(false);
    persistRsvpStateNow();
    return;
  }
  engine.pause();
}

export function togglePlayPause() {
  if (!engine) {
    return;
  }
  if (engine.playing) {
    pauseRSVP();
    return;
  }

  engine.play();
}

export function skipForward(amount = 10) {
  if (!engine) {
    return;
  }
  engine.skip(Math.abs(Number(amount) || 10));
}

export function skipBackward(amount = 10) {
  if (!engine) {
    return;
  }
  engine.skip(-(Math.abs(Number(amount) || 10)));
}

export function increaseWPM(step = 25) {
  const numericStep = Number(step);
  const delta = Number.isFinite(numericStep) ? Math.abs(numericStep) : 25;
  const next = clampWPM(clampWPM(AppState.rsvp.wpm) + delta);
  if (engine) {
    engine.setWPM(next);
  } else {
    AppState.rsvp.wpm = next;
    syncWPMUI(next);
    scheduleRsvpStateSave();
  }
}

export function decreaseWPM(step = 25) {
  const numericStep = Number(step);
  const delta = Number.isFinite(numericStep) ? Math.abs(numericStep) : 25;
  const next = clampWPM(clampWPM(AppState.rsvp.wpm) - delta);
  if (engine) {
    engine.setWPM(next);
  } else {
    AppState.rsvp.wpm = next;
    syncWPMUI(next);
    scheduleRsvpStateSave();
  }
}
