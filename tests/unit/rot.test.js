// W1-G: deterministic tests for the RSVP and ROT reading modes.
// Everything here is driven by fake timers and seeded randomness.
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppState, saveRsvpState } from '../../src/utils/storage.js';
import * as storageModule from '../../src/utils/storage.js';
import * as rsvpModule from '../../src/modes/rsvp.js';
import * as rotModule from '../../src/modes/rot.js';

const {
  RSVPEngine,
  clampWPM,
  clampWordIndex,
  formatRsvpStatus,
  splitORP,
  tokenize,
  mount: mountRSVP,
  unmount: unmountRSVP,
  pauseRSVP,
  togglePlayPause,
  skipForward,
  skipBackward,
  increaseWPM,
  decreaseWPM,
  initRSVPMode,
} = rsvpModule;

const {
  ROT_TRANSFORMS,
  applyROTTransforms,
  createRotSeed,
  createSeededRandom,
  getEnabledTransforms,
  intensityLabel,
  nextToggle,
  applyToggle,
  mount: mountROT,
  unmount: unmountROT,
  initROTMode,
} = rotModule;

const DOM_METHODS = ['addEventListener', 'removeEventListener'];
const WINDOW_METHODS = ['addEventListener', 'removeEventListener'];

let dom;
let document;
let window;
let listenerCounts;
let storage;

/** Installs a fresh jsdom document and tracks every listener add/remove. */
function installDom(html = '<body></body>') {
  dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: 'https://reader.test/',
  });
  document = dom.window.document;
  window = dom.window;
  listenerCounts = { document: 0, window: 0 };

  globalThis.window = window;
  globalThis.document = document;
  globalThis.NodeFilter = window.NodeFilter;
  globalThis.CustomEvent = window.CustomEvent;
  globalThis.HTMLElement = window.HTMLElement;

  // Wrap in place rather than vi.spyOn: spying on jsdom event targets replaces
  // bound DOM methods and drops the inherited top-level accessors
  // (document.body, document.visibilityState) that the modes rely on.
  const track = (target, bucket, methods) => {
    for (const method of methods) {
      const original = target[method];
      target[method] = function trackedListener(type, handler, options) {
        const appListener = bucket === 'window'
          ? type === 'pagehide' && handler?.name === 'onPageHide'
          : type === 'keydown' || (type === 'visibilitychange' && handler?.name === 'onVisibilityChange');
        if (appListener) {
          const delta = method === 'addEventListener' ? 1 : -1;
          listenerCounts[bucket] += delta;
        }
        return original.call(this, type, handler, options);
      };
    }
  };
  track(document, 'document', DOM_METHODS);
  track(window, 'window', WINDOW_METHODS);
}

/** Reverts caller-provided state back to pristine defaults between tests. */
function resetAppState() {
  AppState.currentChapter = 0;
  AppState.chapters = [];
  AppState.mode = 'classic';
  AppState.rsvp.wpm = 300;
  AppState.rsvp.index = 0;
  AppState.rot.active = false;
  AppState.rot.intensity = 50;
  Object.assign(AppState.rot.transforms, {
    skibidi: true,
    emoji: true,
    caps: false,
    abbrev: true,
    enders: true,
    glitch: false,
  });
}

function createChapterState(overrides = {}) {
  return {
    mode: 'rsvp',
    currentChapter: 0,
    chapters: [
      {
        title: 'Opening',
        content: '<p>The good man said nothing.</p>',
        originalContent: '<p>The good man said nothing.</p>',
      },
      {
        title: 'Second',
        content: '<p>Second chapter.</p>',
        originalContent: '<p>Second chapter.</p>',
      },
    ],
    rsvp: { wpm: 300, index: 0 },
    rot: {
      active: false,
      intensity: 50,
      transforms: {
        skibidi: true,
        emoji: true,
        caps: false,
        abbrev: true,
        enders: true,
        glitch: false,
      },
    },
    render: vi.fn((payload) => {
      // Mirrors main.js: replaces classic layout with the supplied content.
      const target = document.getElementById('classic-reader');
      if (target) target.innerHTML = payload.content;
    }),
    ...overrides,
  };
}

function press(key, target = document.body) {
  const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

// Vitest does not hoist `beforeEach` aliases above helper references the way it
// hoists mock factories, so register hooks through the `vi` methods directly.
// Unmounting first guarantees module-level mount state never leaks across
// tests, even when a previous test failed before its own cleanup.
beforeEach(() => {
  resetAppState();
  installDom();
  if (vi.isFakeTimers()) {
    vi.useRealTimers();
  }
  vi.useFakeTimers();
  storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  unmountRSVP();
  unmountROT();
});

afterEach(() => {
  try {
    unmountRSVP();
    unmountROT();
  } catch {
    // unmount must be idempotent; failures surface in the explicit tests.
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  dom?.window.close();
  delete globalThis.window;
  delete globalThis.document;
  delete globalThis.NodeFilter;
  delete globalThis.CustomEvent;
  delete globalThis.HTMLElement;
  delete globalThis.localStorage;
});

// --- RSVP helpers ----------------------------------------------------------

describe('RSVP helpers', () => {
  it('bounds WPM to 100-800 and rejects non-numeric input', () => {
    expect(clampWPM(50)).toBe(100);
    expect(clampWPM(5000)).toBe(800);
    expect(clampWPM('250.6')).toBe(251);
    expect(clampWPM('nope')).toBe(300);
    expect(clampWPM(undefined)).toBe(300);
  });

  it('clamps word indexes into the text', () => {
    expect(clampWordIndex(-5, 10)).toBe(0);
    expect(clampWordIndex(99, 10)).toBe(9);
    expect(clampWordIndex(2.9, 10)).toBe(2);
    expect(clampWordIndex(3, 0)).toBe(0);
    expect(clampWordIndex('x', 4)).toBe(0);
  });

  it('tokenizes HTML into words and drops markup', () => {
    expect(tokenize('<p>Hello   <b>world</b>!</p>\n<p>Again</p>')).toEqual([
      'Hello',
      'world!',
      'Again',
    ]);
    expect(tokenize('')).toEqual([]);
  });

  it('places the ORP at 30% of the word', () => {
    expect(splitORP('a')).toEqual({ left: '', orp: 'a', right: '' });
    expect(splitORP('reading')).toEqual({ left: 're', orp: 'a', right: 'ding' });
    // 19 characters: floor(19 * 0.3) = 5, still before the final letter.
    expect(splitORP('incomprehensibility')).toEqual({
      left: 'incom',
      orp: 'p',
      right: 'rehensibility',
    });
    expect(splitORP('')).toEqual({ left: '', orp: '', right: '' });
  });

  it('formats the same progress string as the legacy status line', () => {
    expect(formatRsvpStatus(0, 0, 300)).toBe('0 / 0 - 0 min left');
    expect(formatRsvpStatus(0, 300, 300)).toBe('1 / 300 - 1 min left');
    expect(formatRsvpStatus(299, 300, 300)).toBe('300 / 300 - 0 min left');
    expect(formatRsvpStatus(5, 100, 800)).toBe('6 / 100 - 1 min left');
  });
});

// --- RSVP engine -----------------------------------------------------------

describe('RSVPEngine playback and progress', () => {
  it('advances one word per interval and stores progress in AppState', () => {
    const seen = [];
    const engine = new RSVPEngine('<p>One Two Three Four.</p>', 600, (word, index, total) => {
      seen.push([word, index, total]);
    });
    engine.preview(0);
    expect(seen.at(-1)).toEqual(['One', 0, 4]);

    engine.play();
    // Observable sequence: preview(0) then tick(0). A tick counts as displayed
    // as soon as it renders, so the loop runs one word per interval from there.
    expect(seen).toEqual([
      ['One', 0, 4],
      ['One', 0, 4],
    ]);
    expect(AppState.rsvp.index).toBe(0);

    vi.advanceTimersByTime(99);
    expect(seen).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(seen.at(-1)).toEqual(['Two', 1, 4]);
    expect(AppState.rsvp.index).toBe(1);
  });

  it('doubles the delay after sentence-ending punctuation', () => {
    const words = [];
    const engine = new RSVPEngine('Stop. Go on', 600, (word) => words.push(word));
    engine.index = 0;
    engine.playing = true;
    engine.tick(); // displays "Stop."
    expect(words).toEqual(['Stop.']);
    vi.advanceTimersByTime(199);
    expect(words).toEqual(['Stop.']);
    vi.advanceTimersByTime(1);
    expect(words).toEqual(['Stop.', 'Go']);
  });

  it('plays each word exactly once, then stops at the end', () => {
    const words = [];
    const states = [];
    const engine = new RSVPEngine('a b c', 600, (word) => words.push(word), {
      onStateChange: (playing) => states.push(playing),
    });
    engine.play();
    vi.advanceTimersByTime(1000);

    expect(words).toEqual(['a', 'b', 'c']);
    expect(engine.playing).toBe(false);
    // play() reports true, then each displayed word's tick reports true; only
    // the end-of-text stop reports false.
    expect(states).toEqual([true, true, true, true, false]);
    expect(AppState.rsvp.index).toBe(2);
    expect(engine.timerId).toBeNull();
  });

  it('skips forward and backward with clamping and resumes playback', () => {
    const words = [];
    const engine = new RSVPEngine(
      'a b c d e f g h i j k l m n o p q r s t u v w x y',
      600,
      (word) => words.push(word),
    );
    engine.preview(0);
    // A paused skip shows the clamped target and leaves the cursor there.
    engine.skip(-10);
    expect(AppState.rsvp.index).toBe(0);
    expect(words.at(-1)).toBe('a');
    engine.skip(10);
    expect(AppState.rsvp.index).toBe(10);
    expect(words.at(-1)).toBe('k');
    engine.skip(10);
    expect(AppState.rsvp.index).toBe(20);
    expect(words.at(-1)).toBe('u');
    engine.skip(10);
    expect(AppState.rsvp.index).toBe(24);
    engine.skip(10);
    expect(AppState.rsvp.index).toBe(24);
  });

  it('restarts from the beginning when play is pressed at the end', () => {
    const words = [];
    const engine = new RSVPEngine('a b', 600, (word) => words.push(word));
    engine.play();
    vi.advanceTimersByTime(1000);
    expect(engine.playing).toBe(false);
    expect(AppState.rsvp.index).toBe(1);

    expect(engine.play()).toBe(true);
    // The cursor was at the end, so play rewinds to the first word.
    expect(AppState.rsvp.index).toBe(0);
    expect(words).toEqual(['a', 'b', 'a']);
    engine.pause();
  });

  it('returns false and pauses without starting when empty', () => {
    const engine = new RSVPEngine('', 300);
    expect(engine.play()).toBe(false);
    expect(engine.playing).toBe(false);
  });

  it('changes speed and reschedules while playing', () => {
    const engine = new RSVPEngine('a b c d', 300);
    engine.onStateChange = vi.fn();
    engine.play();
    vi.advanceTimersByTime(100);
    engine.setWPM(600);
    expect(engine.wpm).toBe(600);
    expect(AppState.rsvp.wpm).toBe(600);
    vi.advanceTimersByTime(100);
    expect(AppState.rsvp.index).toBe(1);
    engine.setWPM(10);
    expect(engine.wpm).toBe(100);
    engine.pause();
  });

  it('pausing clears the pending timer so no further words appear', () => {
    const words = [];
    const engine = new RSVPEngine('a b c', 600, (word) => words.push(word));
    engine.play();
    engine.pause();
    vi.advanceTimersByTime(5000);
    expect(words).toEqual(['a']);
    expect(engine.timerId).toBeNull();
  });

  it('toggle plays, then pauses', () => {
    const engine = new RSVPEngine('a b c', 600);
    expect(engine.toggle()).toBe(true);
    expect(engine.playing).toBe(true);
    expect(engine.toggle()).toBe(false);
    expect(engine.playing).toBe(false);
  });

  it('setText reports emptiness and stops playback', () => {
    const engine = new RSVPEngine('a b', 600);
    engine.play();
    expect(engine.setText('')).toBe(true);
    expect(engine.playing).toBe(false);
    expect(engine.timerId).toBeNull();
    expect(engine.setText('<p>x</p>')).toBe(false);
  });

  it('is fully deterministic under fake timers', () => {
    const run = () => {
      const words = [];
      const engine = new RSVPEngine('Alpha beta. Gamma delta epsilon', 450, (word, index) =>
        words.push(`${index}:${word}`),
      );
      engine.play();
      vi.advanceTimersByTime(2000);
      return words;
    };
    const first = run();
    resetAppState();
    const second = run();
    expect(second).toEqual(first);
    expect(first).toEqual(['0:Alpha', '1:beta.', '2:Gamma', '3:delta', '4:epsilon']);
  });
});

// --- RSVP mount ------------------------------------------------------------

describe('RSVP mount', () => {
  it('renders the chapter into the owned container', () => {
    const container = document.createElement('div');
    const state = createChapterState({ rsvp: { wpm: 300, index: 2 } });

    mountRSVP(container, state.chapters[0], state);

    const words = tokenize(state.chapters[0].content);
    expect(words).toEqual(['The', 'good', 'man', 'said', 'nothing.']);
    expect(words.length).toBe(5);
    expect(container.querySelector('#rsvp-word').textContent).toBe(words[2]);
    expect(container.querySelector('#rsvp-status').textContent).toBe(
      formatRsvpStatus(2, words.length, 300),
    );
    expect(container.querySelector('#rsvp-wpm').value).toBe('300');
    expect(container.querySelector('#rsvp-wpm-label').textContent).toBe('300 WPM');
    expect(container.querySelector('#rsvp-chapter-title').textContent).toBe('Opening');
    expect(state.rsvp.index).toBe(2);
  });

  it('resumes from the state provided, not the global AppState', () => {
    AppState.rsvp.index = 0;
    const container = document.createElement('div');
    const state = createChapterState({ rsvp: { wpm: 500, index: 3 } });
    mountRSVP(container, state.chapters[0], state);
    expect(container.querySelector('#rsvp-word').textContent).toBe('said');
    expect(state.rsvp.wpm).toBe(500);
  });

  it('plays, pauses, skips and changes speed from the controls', () => {
    const container = document.createElement('div');
    const state = createChapterState();
    mountRSVP(container, state.chapters[0], state);

    container.querySelector('#rsvp-play').click();
    expect(container.querySelector('#rsvp-play').textContent).toBe('Pause');
    expect(AppState.rsvp.playing).toBe(false); // persisted state never keeps `playing`

    // Playing shows word 0 immediately; the next word lands one interval later.
    expect(state.rsvp.index).toBe(0);
    vi.advanceTimersByTime(200);
    expect(state.rsvp.index).toBe(1);

    container.querySelector('#rsvp-play').click();
    expect(container.querySelector('#rsvp-play').textContent).toBe('Play');
    const pausedAt = state.rsvp.index;
    vi.advanceTimersByTime(5000);
    expect(state.rsvp.index).toBe(pausedAt);

    container.querySelector('#rsvp-skip-fwd').click();
    expect(state.rsvp.index).toBe(Math.min(pausedAt + 10, 4));
    container.querySelector('#rsvp-skip-back').click();
    expect(state.rsvp.index).toBe(0);

    const slider = container.querySelector('#rsvp-wpm');
    slider.value = '450';
    slider.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(state.rsvp.wpm).toBe(450);
    expect(container.querySelector('#rsvp-wpm-label').textContent).toBe('450 WPM');
  });

  it('supports the legacy keyboard controls', () => {
    const container = document.createElement('div');
    const state = createChapterState();
    mountRSVP(container, state.chapters[0], state);

    let event = press(' ');
    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector('#rsvp-play').textContent).toBe('Pause');

    vi.advanceTimersByTime(200);
    const beforeSkip = state.rsvp.index;
    press('ArrowRight');
    expect(state.rsvp.index).toBe(Math.min(beforeSkip + 10, 4));
    press('ArrowLeft');
    expect(state.rsvp.index).toBe(0);

    press('ArrowUp');
    expect(state.rsvp.wpm).toBe(325);
    expect(container.querySelector('#rsvp-wpm-label').textContent).toBe('325 WPM');
    press('ArrowDown');
    press('ArrowDown');
    expect(state.rsvp.wpm).toBe(275);

    press('End');
    expect(state.rsvp.index).toBe(4);
    press('Home');
    expect(state.rsvp.index).toBe(0);

    press('Escape');
    expect(container.querySelector('#rsvp-play').textContent).toBe('Play');
  });

  it('ignores keys typed into editable controls and modified shortcuts', () => {
    const container = document.createElement('div');
    const state = createChapterState();
    mountRSVP(container, state.chapters[0], state);

    const slider = container.querySelector('#rsvp-wpm');
    press('ArrowRight', slider);
    expect(AppState.rsvp.index).toBe(0);

    const input = document.createElement('input');
    document.body.appendChild(input);
    press(' ', input);
    expect(container.querySelector('#rsvp-play').textContent).toBe('Play');

    const modified = new window.KeyboardEvent('keydown', {
      key: ' ',
      ctrlKey: true,
      bubbles: true,
    });
    document.body.dispatchEvent(modified);
    expect(container.querySelector('#rsvp-play').textContent).toBe('Play');
  });

  it('ignores keys from contenteditable targets via isContentEditable', () => {
    const container = document.createElement('div');
    const state = createChapterState();
    mountRSVP(container, state.chapters[0], state);

    const editable = document.createElement('div');
    // jsdom does not implement isContentEditable, so stub the property the
    // guard reads; browsers derive it from any contenteditable value,
    // including plaintext-only, which the attribute selector cannot match.
    Object.defineProperty(editable, 'isContentEditable', { value: true });
    document.body.appendChild(editable);

    press(' ', editable);
    expect(container.querySelector('#rsvp-play').textContent).toBe('Play');
  });

  it('ignores page shortcuts while a modal overlay is open', () => {
    const container = document.createElement('div');
    const state = createChapterState();
    mountRSVP(container, state.chapters[0], state);

    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.classList.add('visible');
    document.body.appendChild(overlay);

    const blocked = press(' ');
    expect(blocked.defaultPrevented).toBe(false);
    expect(container.querySelector('#rsvp-play').textContent).toBe('Play');

    overlay.classList.remove('visible');
    const allowed = press(' ');
    expect(allowed.defaultPrevented).toBe(true);
    expect(container.querySelector('#rsvp-play').textContent).toBe('Pause');
  });

  it('keeps legacy pagehide flushing alive after a mounted view unmounts', () => {
    installDom(`
      <span id="rsvp-word"></span>
      <span id="rsvp-status"></span>
      <button id="rsvp-play"></button>
      <span id="rsvp-wpm-label"></span>`);
    initRSVPMode('Alpha beta gamma');

    const container = document.createElement('div');
    document.body.appendChild(container);
    const state = createChapterState();
    const handle = mountRSVP(container, state.chapters[0], state);
    handle.unmount();

    // The mount used per-instance pagehide listeners, so its teardown must not
    // have detached the legacy binding's shared listener.
    const saveSpy = vi.spyOn(storageModule, 'saveRsvpState');
    window.dispatchEvent(new window.Event('pagehide'));
    expect(saveSpy).toHaveBeenCalled();
  });

  it('stops document shortcuts from firing on its own controls', () => {
    const onRotToggle = vi.fn();
    document.addEventListener('keydown', (event) => {
      if (event.key === 'r' && !event.defaultPrevented) onRotToggle();
    });
    const container = document.createElement('div');
    mountRSVP(container, createChapterState().chapters[0], createChapterState());

    container
      .querySelector('#rsvp-wpm')
      .dispatchEvent(new window.KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    expect(onRotToggle).not.toHaveBeenCalled();
    press('r');
    expect(onRotToggle).toHaveBeenCalledTimes(1);
  });

  it('removes every listener and timer on unmount, idempotently', () => {
    const container = document.createElement('div');
    const state = createChapterState();
    document.addEventListener('keydown', () => {}); // the ROT-toggle spy above
    const baselineDocument = listenerCounts.document;
    const baselineWindow = listenerCounts.window;

    const handle = mountRSVP(container, state.chapters[0], state);
    // Owned listeners: document keydown + visibilitychange, window pagehide.
    expect(listenerCounts.document).toBe(baselineDocument + 2);
    expect(listenerCounts.window).toBe(baselineWindow + 1);

    container.querySelector('#rsvp-play').click();
    const indexAtUnmount = state.rsvp.index;

    handle.unmount();
    expect(listenerCounts.document).toBe(baselineDocument);
    expect(listenerCounts.window).toBe(baselineWindow);
    expect(container.childNodes).toHaveLength(0);
    expect(container.classList.contains('rsvp-mode')).toBe(false);

    vi.advanceTimersByTime(10000);
    expect(state.rsvp.index).toBe(indexAtUnmount);

    // Idempotent: a fresh lifecycle returns an idempotent unmount too.
    const replacement = mountRSVP(container, state.chapters[1], state);
    expect(() => replacement.unmount()).not.toThrow();
    expect(() => replacement.unmount()).not.toThrow();
    expect(() => unmountRSVP()).not.toThrow();
    expect(listenerCounts.document).toBe(baselineDocument);
    expect(listenerCounts.window).toBe(baselineWindow);
  });

  it('detached controls no longer drive playback after unmount', () => {
    const container = document.createElement('div');
    const state = createChapterState();
    const handle = mountRSVP(container, state.chapters[0], state);
    const play = container.querySelector('#rsvp-play');
    handle.unmount();
    // The detached button is inert and the document no longer owns RSVP keys.
    play.click();
    expect(container.querySelector('#rsvp-play')).toBeNull();
    expect(press(' ').defaultPrevented).toBe(false);
    expect(AppState.rsvp.playing).toBe(false);
  });

  it('keeps an unmounted RSVP handle inert', () => {
    const container = document.createElement('div');
    const state = createChapterState();
    const handle = mountRSVP(container, state.chapters[0], state);
    handle.unmount();
    const saved = { ...state.rsvp };

    expect(handle.toggle()).toBe(false);
    handle.skip(2);
    handle.setWPM(450);
    handle.engine.play();
    handle.engine.setText('Another chapter');
    vi.advanceTimersByTime(1000);
    expect(state.rsvp).toEqual(saved);
    expect(container.childNodes).toHaveLength(0);
  });

  it('flushes debounced progress on debounce, pagehide and unmount', () => {
    const saveSpy = vi.spyOn(storageModule, 'saveRsvpState');
    let writes = 0;
    globalThis.localStorage.setItem = (key, value) => {
      writes += 1;
      storage.set(key, String(value));
    };
    const container = document.createElement('div');
    const state = createChapterState({ rsvp: AppState.rsvp });
    mountRSVP(container, state.chapters[0], state);
    // The mount seeds the resumed position, so start counting from there.
    writes = 0;

    const setSpeed = (value) => {
      container.querySelector('#rsvp-wpm').value = value;
      container
        .querySelector('#rsvp-wpm')
        .dispatchEvent(new window.Event('input', { bubbles: true }));
    };

    setSpeed('400');
    expect(writes).toBe(0); // debounced while mounted

    window.dispatchEvent(new window.Event('pagehide'));
    expect(JSON.parse(globalThis.localStorage.getItem('readrot-rsvp')).wpm).toBe(400);
    expect(writes).toBe(1);

    setSpeed('425');
    vi.advanceTimersByTime(750);
    expect(JSON.parse(globalThis.localStorage.getItem('readrot-rsvp')).wpm).toBe(425);
    expect(writes).toBe(2);

    setSpeed('450');
    unmountRSVP();
    expect(JSON.parse(globalThis.localStorage.getItem('readrot-rsvp')).wpm).toBe(450);
    expect(writes).toBe(3);
    expect(saveSpy).toHaveBeenLastCalledWith();
    expect(AppState.rsvp.wpm).toBe(450);

    // Nothing more is written once unmounted.
    unmountRSVP();
    expect(writes).toBe(3);
  });

  it('replacing a mount tears the previous one down first', () => {
    const first = document.createElement('div');
    const second = document.createElement('div');
    const state = createChapterState();
    const baseline = listenerCounts.document;
    mountRSVP(first, state.chapters[0], state);
    first.querySelector('#rsvp-play').click();
    mountRSVP(second, state.chapters[1], state);

    expect(first.childNodes).toHaveLength(0);
    expect(second.querySelector('#rsvp-chapter-title').textContent).toBe('Second');
    expect(second.querySelector('#rsvp-word').textContent).toBe('Second');
    // The replacement is parked, so nothing plays.
    vi.advanceTimersByTime(5000);
    expect(second.querySelector('#rsvp-play').textContent).toBe('Play');
    // Only the new mount holds listeners: document keydown + visibilitychange.
    expect(listenerCounts.document).toBe(baseline + 2);
  });

  it('supports continuous chapter text and empty chapters', () => {
    const container = document.createElement('div');
    const state = createChapterState({ mode: 'rsvp', rsvp: { wpm: 300, index: 0 } });
    const text = state.chapters.map((chapter) => chapter.originalContent).join(' ');
    mountRSVP(container, text, state);
    expect(container.querySelector('#rsvp-status').textContent.endsWith('min left')).toBe(true);
    unmountRSVP();

    mountRSVP(container, { title: 'Blank', content: '' }, state);
    expect(container.querySelector('#rsvp-status').textContent).toBe('0 / 0 - 0 min left');
    expect(container.querySelector('#rsvp-play').click).toBeTypeOf('function');
  });
});

// --- RSVP legacy exports ---------------------------------------------------

describe('RSVP legacy exports', () => {
  it('drive document-level markers when no mount is active', () => {
    installDom(`
      <span id="rsvp-word"></span>
      <span id="rsvp-status"></span>
      <button id="rsvp-play"></button>
      <span id="rsvp-wpm-label"></span>`);
    AppState.rsvp.wpm = 200;
    initRSVPMode('Alpha beta gamma');

    expect(document.getElementById('rsvp-word').textContent).toBe('Alpha');
    expect(document.getElementById('rsvp-wpm-label').textContent).toBe('200 WPM');

    togglePlayPause();
    expect(document.getElementById('rsvp-play').textContent).toBe('Pause');
    vi.advanceTimersByTime(300);
    expect(document.getElementById('rsvp-word').textContent).toBe('beta');

    skipForward(10);
    expect(AppState.rsvp.index).toBe(2);
    skipBackward(10);
    expect(AppState.rsvp.index).toBe(0);

    increaseWPM(25);
    expect(AppState.rsvp.wpm).toBe(225);
    decreaseWPM(100);
    expect(AppState.rsvp.wpm).toBe(125);

    pauseRSVP();
    expect(document.getElementById('rsvp-play').textContent).toBe('Play');
    expect(pauseRSVP).toBeTypeOf('function');
  });

  it('exports the legacy named API unchanged', () => {
    for (const name of [
      'initRSVPMode',
      'pauseRSVP',
      'togglePlayPause',
      'skipForward',
      'skipBackward',
      'increaseWPM',
      'decreaseWPM',
      'mount',
      'unmount',
    ]) {
      expect(rsvpModule[name]).toBeTypeOf('function');
    }
  });
});

// --- ROT determinism -------------------------------------------------------

const ALL_TRANSFORMS = {
  skibidi: true,
  emoji: true,
  caps: true,
  abbrev: true,
  enders: true,
  glitch: true,
};

describe('ROT deterministic transforms', () => {
  it('produces identical output for identical input', () => {
    const html = '<p>The good people said to be honest. Something shocked everyone.</p>';
    const a = applyROTTransforms(html, 100, ALL_TRANSFORMS);
    const b = applyROTTransforms(html, 100, ALL_TRANSFORMS);
    expect(b).toBe(a);
    expect(a).not.toBe(html);
    expect(a).toContain('sigma');
    expect(a).toContain('NPCs');
  });

  it('honours enabled transforms only', () => {
    const onlySkibidi = { skibidi: true };
    const out = applyROTTransforms('<p>The good man said.</p>', 100, onlySkibidi);
    expect(out).toBe('<p>The sigma sigma yapped.</p>');
    const onlyAbbrev = applyROTTransforms('I think it is very something.', 100, { abbrev: true });
    expect(onlyAbbrev).toBe('imo it is so fr smth.');
  });

  it('is deterministic per transform combination, independent of stale random state', () => {
    const text = '<p>Great king of the world. Very good.</p>';
    const combos = [
      { caps: true },
      { emoji: true },
      { enders: true },
      { glitch: true },
      { caps: true, emoji: true, enders: true },
    ];
    for (const combo of combos) {
      const first = applyROTTransforms(text, 100, combo);
      // Interleaving other calls must not perturb the seeded stream.
      applyROTTransforms(text, 10, ALL_TRANSFORMS);
      expect(applyROTTransforms(text, 100, combo)).toBe(first);
    }
  });

  it('bundles text, bucketed intensity and enabled transforms into the seed', () => {
    expect(createRotSeed('<p>x</p>', 50, { skibidi: true })).toBe(
      createRotSeed('<p>x</p>', 52, { skibidi: true }),
    );
    expect(createRotSeed('<p>x</p>', 50, { skibidi: true })).not.toBe(
      createRotSeed('<p>x</p>', 60, { skibidi: true }),
    );
    expect(createRotSeed('<p>x</p>', 50, { skibidi: true })).not.toBe(
      createRotSeed('<p>y</p>', 50, { skibidi: true }),
    );
    expect(createRotSeed('<p>x</p>', 50, { skibidi: true })).not.toBe(
      createRotSeed('<p>x</p>', 50, { skibidi: true, caps: true }),
    );
    expect(applyROTTransforms('e', 0, ALL_TRANSFORMS)).toBe('e');
    expect(applyROTTransforms('nothing to change', 50, {})).toBe('nothing to change');
  });

  it('leaves excluded elements untouched and escapes plain text', () => {
    const html = '<p>The good man.</p><pre>The good man</pre><code>good</code>';
    const out = applyROTTransforms(html, 100, { skibidi: true });
    expect(out).toBe('<p>The sigma sigma.</p><pre>The good man</pre><code>good</code>');

    expect(applyROTTransforms(null, 50, ALL_TRANSFORMS)).toBe('');
  });

  it('keeps safe markup and strips unsafe markup when no transform applies', () => {
    // No enabled transforms: the safe <b> is preserved and & is escaped
    // cleanly instead of the whole string being escaped into literal tags.
    const escaped = applyROTTransforms('Use <b> and & carefully.', 100, {});
    expect(escaped).toBe('Use <b> and &amp; carefully.</b>');

    // Unsafe tags and inline handlers are stripped by the shared sanitizer.
    const unsafe = applyROTTransforms(
      '<p>Hi</p><script>alert(1)</script><img src="x" onerror="alert(1)">',
      100,
      {},
    );
    expect(unsafe).toContain('<p>Hi</p>');
    expect(unsafe).not.toContain('<script>');
    expect(unsafe).not.toContain('onerror');

    // The active transform path sanitizes before parsing too.
    const transformed = applyROTTransforms(
      '<p>The good man.</p><script>alert(1)</script>',
      100,
      { skibidi: true },
    );
    expect(transformed).toBe('<p>The sigma sigma.</p>');
  });

  it('preserves safe markup when every pill is off or the intensity is 0', () => {
    // Toggling off the last active pill or zeroing the intensity must not turn
    // sanitized HTML into literal escaped tags.
    expect(applyROTTransforms('<p>The good man.</p>', 50, {})).toBe('<p>The good man.</p>');
    expect(applyROTTransforms('<p>The good man.</p>', 0, ALL_TRANSFORMS)).toBe(
      '<p>The good man.</p>',
    );
  });

  it('seeded PRNG is reproducible and in [0, 1)', () => {
    const a = createSeededRandom('seed');
    const b = createSeededRandom('seed');
    const draws = Array.from({ length: 8 }, () => a());
    expect(Array.from({ length: 8 }, () => b())).toEqual(draws);
    draws.forEach((value) => {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    });
  });

  it('rotation toggles are deterministic and flip exactly one transform', () => {
    for (let i = 0; i < 20; i += 1) {
      const transforms = {
        skibidi: true,
        emoji: false,
        caps: true,
        abbrev: false,
        enders: true,
        glitch: false,
      };
      const tokenA = nextToggle(`trigger-${i}`, transforms);
      const tokenB = nextToggle(`trigger-${i}`, transforms);
      expect(tokenB).toEqual(tokenA);

      const next = { ...transforms };
      applyToggle(next, tokenA);
      const changed = Object.keys(next).filter((key) => next[key] !== transforms[key]);
      expect(changed).toEqual([tokenA.key]);
    }
    expect(applyToggle(null, { key: 'skibidi', enable: true })).toBeNull();
    expect(applyToggle({}, { key: 'unknown', enable: true })).toBeNull();
  });

  it('lists enabled transforms in a stable order and labels intensity', () => {
    expect(Object.isFrozen(ROT_TRANSFORMS)).toBe(true);
    expect(getEnabledTransforms({ glitch: true, skibidi: true })).toEqual(['skibidi', 'glitch']);
    expect(getEnabledTransforms(undefined)).toEqual([]);
    expect(intensityLabel(10)).toBe('Chronically Online');
    expect(intensityLabel(40)).toBe('Deep in the Lore');
    expect(intensityLabel(70)).toBe('Terminal Brainrot');
    expect(intensityLabel(100)).toBe('ACTUALLY COOKED');
  });
});

// --- ROT mount -------------------------------------------------------------

describe('ROT mount', () => {
  function rotFixture(overrides = {}) {
    const container = document.createElement('div');
    const classic = document.createElement('article');
    classic.id = 'classic-reader';
    document.body.append(container, classic);
    const state = createChapterState({ mode: 'rot', ...overrides });
    return { container, classic, state };
  }

  it('builds the control strip with current state', () => {
    const { container, state } = rotFixture();
    state.rot.intensity = 70;
    state.rot.transforms.caps = true;
    mountROT(container, state.chapters[0], state);

    expect(container.querySelector('#rot-intensity').value).toBe('70');
    expect(container.querySelector('#rot-label').textContent).toBe('Terminal Brainrot');
    const pills = [...container.querySelectorAll('.rot-pill')];
    expect(pills.map((pill) => pill.dataset.transform)).toEqual(Object.keys(ROT_TRANSFORMS));
    const caps = container.querySelector('.rot-pill[data-transform="caps"]');
    expect(caps.classList.contains('active')).toBe(true);
    expect(caps.getAttribute('aria-pressed')).toBe('true');
    // The render callback owns the reading layout, so the initial render goes
    // into `classic-reader`, not the strip's own (absent) `.rot-content`.
    expect(state.render).toHaveBeenCalledTimes(1);
    expect(state.render.mock.calls[0][0]).toMatchObject({ title: 'Opening', active: false });
    expect(document.getElementById('classic-reader').textContent).toBe(
      'The good man said nothing.',
    );
    expect(container.querySelector('.rot-content')).toBeNull();
  });

  it('renders identical markup through the injected render callback each time', () => {
    const { container, state } = rotFixture();
    state.rot.intensity = 100;
    mountROT(container, state.chapters[0], state);

    const outputs = () => state.render.mock.calls.map(([payload]) => payload.content);
    container.querySelector('#rot-apply').click();
    const applied = outputs().at(-1);
    expect(state.rot.active).toBe(true);
    expect(applied).toContain('sigma');
    expect(applied).toBe(applyROTTransforms(state.chapters[0].content, 100, state.rot.transforms));

    // Toggling one transform off and on restores the exact same markup.
    const skibidi = container.querySelector('.rot-pill[data-transform="skibidi"]');
    skibidi.click();
    expect(skibidi.classList.contains('active')).toBe(false);
    const off = outputs().at(-1);
    expect(off).not.toContain('sigma');
    skibidi.click();
    expect(skibidi.getAttribute('aria-pressed')).toBe('true');
    expect(outputs().at(-1)).toBe(applied);
  });

  it('ignores stale ROT render calls after unmount', () => {
    const { container, state } = rotFixture();
    const old = mountROT(container, state.chapters[0], state);
    old.unmount();
    const callCount = state.render.mock.calls.length;
    old.sync();
    old.renderMode();
    expect(state.render).toHaveBeenCalledTimes(callCount);
    expect(container.hasAttribute('data-rot-active')).toBe(false);
  });

  it('applies and restores, keeping the callback payload shape stable', () => {
    const { classic, state } = rotFixture();
    const container = classic.parentElement.querySelector('div');
    mountROT(container, state.chapters[0], state);
    expect(state.render).toHaveBeenCalledTimes(1);
    expect(state.render.mock.calls[0][0]).toMatchObject({
      title: 'Opening',
      mode: 'rot',
      active: false,
    });

    container.querySelector('#rot-apply').click();
    expect(classic.innerHTML).toContain('sigma');
    expect(container.dataset.rotActive).toBe('true');

    container.querySelector('#rot-restore').click();
    expect(state.rot.active).toBe(false);
    expect(classic.innerHTML).toBe(state.chapters[0].content);
    expect(container.classList.contains('rot-active')).toBe(false);
  });

  it('change transform toggles update state deterministically without firing page keys', () => {
    const { container, state } = rotFixture();
    mountROT(container, state.chapters[0], state);
    const rsvpKey = vi.fn();
    document.addEventListener('keydown', rsvpKey);

    container.querySelector('#rot-intensity').value = '40';
    container
      .querySelector('#rot-intensity')
      .dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(state.rot.intensity).toBe(40);
    expect(container.querySelector('#rot-label').textContent).toBe('Deep in the Lore');

    const emoji = container.querySelector('.rot-pill[data-transform="emoji"]');
    emoji.click();
    expect(state.rot.transforms.emoji).toBe(false);
    expect(rsvpKey).not.toHaveBeenCalled();
  });

  it('renders its own chapter when no render callback is provided', () => {
    const container = document.createElement('div');
    const state = createChapterState();
    delete state.render;
    state.rot.transforms.skibidi = true;
    mountROT(container, { title: 'Kings', content: '<p>The good king.</p>' }, state);
    expect(container.querySelector('.rot-content h2').textContent).toBe('Kings');
    container.querySelector('#rot-apply').click();
    expect(container.querySelector('.rot-content p').textContent).toBe('The sigma gigachad.');
  });

  it('unmounts idempotently, removes listeners and owned markup', () => {
    const { container, state } = rotFixture();
    const baseline = listenerCounts.document;
    const handle = mountROT(container, state.chapters[0], state);
    expect(container.childNodes.length).toBeGreaterThan(0);

    handle.unmount();
    handle.unmount();
    expect(container.childNodes).toHaveLength(0);
    expect(container.classList.contains('rot-mode')).toBe(false);
    expect(container.dataset.rotActive).toBeUndefined();
    expect(listenerCounts.document).toBe(baseline);
    expect(() => unmountROT()).not.toThrow();
  });
});

// --- ROT legacy exports ----------------------------------------------------

describe('ROT legacy exports', () => {
  it('binds document controls once and preserves legacy behaviour', () => {
    installDom(`
      <button class="rot-pill" data-transform="caps">CAPS</button>
      <input type="range" id="rot-intensity" min="0" max="100" value="50">
      <span id="rot-label"></span>
      <button id="rot-apply"></button>
      <button id="rot-restore"></button>`);
    const onApply = vi.fn();
    const onRestore = vi.fn();

    initROTMode(onApply, onRestore);
    initROTMode(onApply, onRestore);
    const pill = document.querySelector('.rot-pill');
    expect(pill.getAttribute('aria-pressed')).toBe('false');

    pill.click();
    expect(pill.getAttribute('aria-pressed')).toBe('true');

    document.getElementById('rot-apply').click();
    document.getElementById('rot-restore').click();
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(AppState.rot.active).toBe(false);
  });

  it('exports the legacy named API unchanged', () => {
    for (const name of ['initROTMode', 'applyROTTransforms', 'mount', 'unmount']) {
      expect(rotModule[name]).toBeTypeOf('function');
    }
    expect(saveRsvpState).toBeTypeOf('function');
  });
});

