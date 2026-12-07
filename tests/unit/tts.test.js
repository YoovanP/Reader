import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

import { createTTS, isLocalVoice, TTS_LIMITS } from '../../src/modes/tts.js';

const LOCAL_VOICES = [
  { voiceURI: 'local:en-us', name: 'Local US', lang: 'en-US', localService: true },
  { voiceURI: 'local:en-gb', name: 'Local UK', lang: 'en-GB', localService: true },
  { voiceURI: 'cloud:en-us', name: 'Cloud US', lang: 'en-US', localService: false },
];

function createUtteranceFactory(created) {
  return function Utterance(text) {
    this.text = text;
    this.rate = 1;
    this.lang = '';
    this.voice = null;
    this.onstart = null;
    this.onboundary = null;
    this.onpause = null;
    this.onresume = null;
    this.onend = null;
    this.onerror = null;
    created.push(this);
  };
}

function createSynthesis(voices = LOCAL_VOICES) {
  const spoken = [];
  let paused = false;
  const synth = {
    spoken,
    speak: vi.fn((utterance) => {
      spoken.push(utterance);
      paused = false;
      if (typeof utterance.onstart === 'function') {
        utterance.onstart({ type: 'start' });
      }
    }),
    pause: vi.fn(() => {
      paused = true;
    }),
    resume: vi.fn(() => {
      paused = false;
    }),
    cancel: vi.fn(),
    getIsPaused: () => paused,
    getVoices: vi.fn(() => voices),
  };
  return synth;
}

function makeContainer(html) {
  const dom = new JSDOM(`<div id="reader">${html}</div>`);
  return { dom, container: dom.window.document.getElementById('reader') };
}

const TWO_CHAPTERS = {
  first: '<p>First paragraph.</p><p>Second paragraph.</p><p>Third paragraph.</p>',
  second: '<p>New chapter one.</p><p>New chapter two.</p>',
};

describe('createTTS', () => {
  let createdAt;
  let Utterance;
  let synthesis;
  let states;

  beforeEach(() => {
    vi.useFakeTimers();
    createdAt = [];
    Utterance = createUtteranceFactory(createdAt);
    synthesis = createSynthesis();
    states = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeTTS(overrides = {}) {
    return createTTS({
      synthesis,
      Utterance,
      onStateChange: (snapshot) => states.push(snapshot),
      ...overrides,
    });
  }

  it('builds the documented API without speaking on creation', () => {
    const tts = makeTTS();
    for (const method of [
      'play',
      'pause',
      'stop',
      'resume',
      'toggle',
      'setVoice',
      'setRate',
      'getVoices',
      'destroy',
    ]) {
      expect(typeof tts[method]).toBe('function');
    }
    expect(synthesis.speak).not.toHaveBeenCalled();
    expect(tts.getState()).toBe('idle');
    expect(states).toEqual([]);
  });

  it('queues one utterance per paragraph on play and marks the active one', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    expect(tts.play(container)).toBe(true);

    expect(synthesis.speak).toHaveBeenCalledTimes(1);
    expect(createdAt[0].text).toBe('First paragraph.');
    expect(container.children[0].classList.contains('tts-active')).toBe(true);
    expect(container.children[1].classList.contains('tts-active')).toBe(false);
    expect(tts.getState()).toBe('playing');
    expect(states.at(-1)).toMatchObject({ state: 'playing', index: 0, total: 3 });
  });

  it('advances to the next paragraph on end, moving tts-active', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);

    createdAt[0].onend();
    expect(createdAt[1].text).toBe('Second paragraph.');
    expect(container.children[0].classList.contains('tts-active')).toBe(false);
    expect(container.children[1].classList.contains('tts-active')).toBe(true);

    createdAt[1].onend();
    createdAt[2].onend();
    expect(tts.getState()).toBe('ended');
    expect(container.querySelectorAll('.tts-active')).toHaveLength(0);
  });

  it('pauses and resumes with matching synthesis state', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);

    expect(tts.pause()).toBe(true);
    expect(synthesis.pause).toHaveBeenCalledTimes(1);
    expect(tts.getState()).toBe('paused');
    expect(tts.isPaused()).toBe(true);

    createdAt[0].onpause?.();
    expect(tts.getState()).toBe('paused');

    expect(tts.toggle()).toBe(true);
    expect(synthesis.resume).toHaveBeenCalledTimes(1);
    expect(tts.getState()).toBe('playing');

    createdAt[0].onresume?.();
    expect(tts.getState()).toBe('playing');
    // Pause/resume never re-speak the same paragraph.
    expect(synthesis.speak).toHaveBeenCalledTimes(1);
  });

  it('ignores pause when idle and resume when not paused', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    expect(tts.pause()).toBe(false);
    expect(tts.resume()).toBe(false);
    tts.play(container);
    expect(tts.resume()).toBe(false);
    expect(synthesis.resume).not.toHaveBeenCalled();
  });

  it('clamps the rate to 0.75–2.0 and applies it to the next utterance', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    expect(TTS_LIMITS).toEqual({ minRate: 0.75, maxRate: 2, defaultRate: 1 });

    expect(tts.setRate(0.1)).toBe(0.75);
    expect(tts.setRate(9)).toBe(2);
    expect(tts.setRate('1.25')).toBe(1.25);
    expect(tts.setRate('nope')).toBe(1.25);

    tts.play(container);
    expect(createdAt[0].rate).toBe(1.25);
    tts.setRate(1.75);
    expect(createdAt[0].rate).toBe(1.25);
    createdAt[0].onend();
    expect(createdAt[1].rate).toBe(1.75);
  });

  it('reports only local voices and rejects cloud voices', () => {
    const tts = makeTTS();
    expect(tts.getVoices().map((voice) => voice.voiceURI)).toEqual(['local:en-us', 'local:en-gb']);
    expect(isLocalVoice({ localService: false })).toBe(false);
    expect(isLocalVoice({})).toBe(false);
    expect(isLocalVoice({ localService: true })).toBe(true);

    expect(tts.setVoice('cloud:en-us')).toBe(false);
    expect(tts.setVoice('missing')).toBe(false);
    expect(tts.setVoice('local:en-gb')).toBe(true);
  });

  it('refuses to play when the selected voice is not available locally', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS({ voiceURI: 'cloud:en-us' });
    expect(tts.play(container)).toBe(false);
    expect(synthesis.speak).not.toHaveBeenCalled();
    expect(tts.getState()).toBe('idle');
  });

  it('speaks with the selected local voice and falls back to the default when cleared', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    expect(tts.setVoice('local:en-gb')).toBe(true);
    tts.play(container);
    expect(createdAt[0].voice).toBe(LOCAL_VOICES[1]);
    expect(createdAt[0].lang).toBe('en-GB');

    tts.stop();
    tts.setVoice(null);
    tts.play();
    expect(createdAt[1].voice).toBe(LOCAL_VOICES[0]);
  });

  it('stops speech, clears tts-active and drops stale end/error events', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);
    const stale = createdAt[0];
    const staleHandlers = {
      end: stale.onend,
      error: stale.onerror,
      start: stale.onstart,
      boundary: stale.onboundary,
      pause: stale.onpause,
    };

    tts.stop();
    expect(synthesis.cancel).toHaveBeenCalledTimes(1);
    expect(tts.getState()).toBe('idle');
    expect(container.querySelectorAll('.tts-active')).toHaveLength(0);
    // Handlers may stay attached, but every late event is dropped by the
    // session check instead of restarting or advancing speech.
    for (const handler of Object.values(staleHandlers)) {
      if (typeof handler === 'function') {
        handler({ charIndex: 3, error: 'network' });
      }
    }
    expect(synthesis.speak).toHaveBeenCalledTimes(1);
    expect(tts.getState()).toBe('idle');
  });

  it('cleans up the previous chapter when a new play() replaces it', () => {
    const { dom, container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS({ rate: 1 });
    tts.play(container);
    const oldParagraph = container.children[0];
    const staleUtterance = createdAt[0];

    // Chapter switch: content replaced, then play() called on the new container.
    container.innerHTML = TWO_CHAPTERS.second;
    tts.play(container);

    expect(synthesis.cancel).toHaveBeenCalledTimes(1);
    expect(oldParagraph.classList.contains('tts-active')).toBe(false);
    expect(container.children[0].classList.contains('tts-active')).toBe(true);
    expect(createdAt[1].text).toBe('New chapter one.');

    // A late end from the old chapter must not advance the new one.
    staleUtterance.onend?.();
    expect(createdAt[2]).toBeUndefined();
    expect(synthesis.speak).toHaveBeenCalledTimes(2);
    expect(tts.getIndex()).toBe(0);
    dom.window.close();
  });

  it('starts the new chapter after replacing a paused chapter in the same container', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);
    tts.pause();
    const previous = createdAt[0];
    container.innerHTML = TWO_CHAPTERS.second;

    expect(tts.play(container)).toBe(true);
    expect(createdAt[1].text).toBe('New chapter one.');
    expect(synthesis.cancel).toHaveBeenCalledTimes(1);
    previous.onend();
    expect(tts.getIndex()).toBe(0);
    expect(synthesis.speak).toHaveBeenCalledTimes(2);
  });

  it('keeps the submitted speech rate and its watchdog through a pause', () => {
    const words = Array(100).fill('word').join(' ');
    const { container } = makeContainer('<p>' + words + '</p><p>Next paragraph.</p>');
    const tts = makeTTS({ rate: 0.75 });
    tts.play(container);
    tts.pause();
    tts.setRate(2);
    tts.resume();

    vi.advanceTimersByTime(60_000);
    expect(tts.getState()).toBe('playing');
    expect(createdAt[0].rate).toBe(0.75);

    createdAt[0].onend();
    expect(createdAt[1].rate).toBe(2);
  });

  it('stops instead of speaking when the container content is replaced without play()', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);
    const first = createdAt[0];
    container.innerHTML = TWO_CHAPTERS.second;
    // The detached paragraph's end event arrives after the swap.
    first.onend();
    // The next paragraph no longer belongs to the container, so speech stops.
    expect(tts.getState()).toBe('idle');
    expect(synthesis.speak).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll('.tts-active')).toHaveLength(0);
  });

  it('ignores a stale event from a superseded utterance in the same session', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);
    const first = createdAt[0];
    first.onerror({ error: 'synthesis-failed' });
    expect(createdAt[1].text).toBe('Second paragraph.');
    first.onend();
    expect(tts.getIndex()).toBe(1);
    expect(synthesis.speak).toHaveBeenCalledTimes(2);
  });

  it('reads nested paragraphs once while preserving the outer list text', () => {
    const { container } = makeContainer(
      '<blockquote><p>Quote</p></blockquote><ul><li>Outer<ul><li>Inner</li></ul>After</li></ul>',
    );
    const tts = makeTTS();
    tts.play(container);
    for (let index = 0; index < 4; index += 1) createdAt[index].onend();
    expect(createdAt.map(({ text }) => text)).toEqual(['Quote', 'Outer', 'Inner', 'After']);
    expect(tts.getState()).toBe('ended');
  });

  it('requires an explicit local voice before speaking', () => {
    synthesis = createSynthesis([LOCAL_VOICES[2]]);
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    expect(tts.play(container)).toBe(false);
    expect(synthesis.speak).not.toHaveBeenCalled();
    expect(states.at(-1).unavailable).toBe(true);
  });

  it('stops a stalled utterance and releases its highlight', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);
    expect(tts.getState()).toBe('playing');

    vi.advanceTimersByTime(30_000);
    expect(tts.getState()).toBe('idle');
    expect(states.at(-1).unavailable).toBe(true);
    expect(synthesis.cancel).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.tts-active')).toBeNull();
  });

  it('suspends the watchdog on pause and resumes the same paragraph on play', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);
    tts.pause();
    vi.advanceTimersByTime(60_000);
    expect(tts.getState()).toBe('paused');
    expect(tts.play(container)).toBe(true);
    expect(synthesis.speak).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_000);
    expect(tts.getState()).toBe('idle');
  });

  it('bubbles playback state to the reader shell', () => {
    const { container, dom } = makeContainer(TWO_CHAPTERS.first);
    const events = [];
    dom.window.document.addEventListener('readrot:tts-state', (event) => events.push(event.detail));
    const tts = makeTTS();
    tts.play(container);
    expect(events.at(-1)).toMatchObject({ state: 'playing', index: 0, total: 3 });
  });

  it('returns to idle when the speech engine cancels an active utterance', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);
    createdAt[0].onerror({ error: 'canceled' });
    expect(synthesis.speak).toHaveBeenCalledTimes(1);
    expect(tts.getState()).toBe('idle');
  });

  it('advances past a paragraph whose utterance errors', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);
    createdAt[0].onerror({ error: 'synthesis-failed' });
    expect(createdAt[1].text).toBe('Second paragraph.');
  });

  it('returns false for empty containers and idle state', () => {
    const { container } = makeContainer('<div><span>inline only</span></div>');
    const tts = makeTTS();
    expect(tts.play(container)).toBe(false);
    expect(synthesis.speak).not.toHaveBeenCalled();
    expect(tts.getState()).toBe('idle');
  });

  it('reports unavailable when Web Speech is missing', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS({ synthesis: {}, Utterance });
    expect(tts.play(container)).toBe(false);
    expect(tts.getVoices()).toEqual([]);
    expect(states.at(-1).unavailable).toBe(true);
  });

  it('destroy() stops speech and makes the controller inert', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);
    const first = createdAt[0];
    const end = first.onend;

    tts.destroy();
    expect(synthesis.cancel).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll('.tts-active')).toHaveLength(0);
    end();
    expect(synthesis.speak).toHaveBeenCalledTimes(1);

    expect(tts.play(container)).toBe(false);
    expect(tts.pause()).toBe(false);
    expect(tts.setVoice('local:en-us')).toBe(false);
    expect(synthesis.speak).toHaveBeenCalledTimes(1);
    expect(() => tts.destroy()).not.toThrow();
  });

  it('keeps a single running session when play() is called twice', () => {
    const { container } = makeContainer(TWO_CHAPTERS.first);
    const tts = makeTTS();
    tts.play(container);
    const first = createdAt[0];
    tts.play(container);
    first.onend();
    expect(createdAt[1].text).toBe('First paragraph.');
    expect(synthesis.speak).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll('.tts-active')).toHaveLength(1);
  });
});
