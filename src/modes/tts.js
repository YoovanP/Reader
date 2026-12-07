/**
 * Offline-friendly read-aloud controller built on the Web Speech API.
 *
 * Local (on-device) voices only: an utterance is never started with a
 * `localService: false` voice, and when a specific `voiceURI` resolves to a
 * remote voice it is refused rather than silently spoken by a cloud engine.
 *
 * The module keeps no timers and never autoplays. `play(container)` queues one
 * utterance per paragraph and is the only entry point that starts speech.
 * Utterance event handlers are bound to their session; any event arriving after
 * `stop()`, `play()` again, or `destroy()` is ignored so a replaced chapter can
 * never re-highlight or advance the new one.
 */

const DEFAULT_RATE = 1;
const MIN_RATE = 0.75;
const MAX_RATE = 2;
const ACTIVE_CLASS = 'tts-active';
const PARAGRAPH_SELECTOR = 'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6';

function clampRate(value, fallback = DEFAULT_RATE) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.max(MIN_RATE, Math.min(MAX_RATE, Math.round(numeric * 100) / 100));
}

function normalizeText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function isLocalVoice(voice) {
  if (!voice) {
    return false;
  }
  if (typeof voice.localService === 'boolean') {
    return voice.localService;
  }
  // Older engines omit localService; treat the unknown case as remote.
  return false;
}

function isUtterance(value) {
  return !!value && typeof value === 'object' && 'text' in value;
}

function getEnvironment() {
  return typeof globalThis === 'undefined' ? {} : globalThis;
}

function resolveSynth(env, provided) {
  const speech = provided || env.speechSynthesis;
  return speech && typeof speech.speak === 'function' ? speech : null;
}

function resolveUtterance(env, provided) {
  if (typeof provided === 'function') {
    return provided;
  }
  if (env.SpeechSynthesisUtterance) {
    return env.SpeechSynthesisUtterance;
  }
  // Minimal fallback so the controller stays usable in engines that only
  // expose `speechSynthesis`. The host is expected to accept it in `speak`.
  return function FallbackUtterance(text) {
    this.text = text;
    this.lang = '';
    this.rate = 1;
    this.pitch = 1;
    this.volume = 1;
    this.voice = null;
    this.onstart = null;
    this.onend = null;
    this.onerror = null;
    this.onpause = null;
    this.onresume = null;
    this.onboundary = null;
  };
}

function collectParagraphs(container) {
  if (!container) {
    return [];
  }
  if (!container.querySelectorAll) {
    return [];
  }
  const nodes = Array.from(container.querySelectorAll(PARAGRAPH_SELECTOR));
  return nodes.filter((node) => {
    if (!node || node.isConnected === false) {
      return false;
    }
    if (normalizeText(node.textContent)) {
      return true;
    }
    // Image-only blocks (figures, separators) still get a beat of reading time.
    return !!(node.querySelector && node.querySelector('img, svg, figure'));
  });
}

function findParagraph(from) {
  if (!from) {
    return null;
  }
  const node = from.nodeType === 1 ? from : from.parentElement;
  if (!node) {
    return null;
  }
  if (typeof node.closest === 'function') {
    return node.closest(PARAGRAPH_SELECTOR);
  }
  return null;
}

function estimateDurationMs(node, text, rate) {
  const images = node && node.querySelectorAll ? node.querySelectorAll('img').length : 0;
  if (!text) {
    return Math.max(400, Math.min(3000, images * 800)) / rate;
  }
  // ~180 words per minute at rate 1, with a small fixed start-up cost.
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.max(600, (words / 180) * 60000 + 350) / rate;
}

export function createTTS(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = getEnvironment();
  const synthesis = resolveSynth(env, opts.synthesis);
  const Utterance = resolveUtterance(env, opts.Utterance);
  const externalOnStateChange =
    typeof opts.onStateChange === 'function' ? opts.onStateChange : null;

  let state = 'idle';
  let destroyed = false;
  let session = 0;
  let queue = [];
  let index = 0;
  let container = null;
  let activeNode = null;
  let activeUtterance = null;
  let paused = false;
  let rate = clampRate(opts.rate, DEFAULT_RATE);
  let voiceURI = typeof opts.voiceURI === 'string' ? opts.voiceURI : null;
  let resolvedVoice = null;
  let unavailable = false;
  let fallbackTimer = null;

  function clearFallbackTimer() {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  }

  function getVoices() {
    if (!synthesis || typeof synthesis.getVoices !== 'function') {
      return [];
    }
    let voices;
    try {
      voices = synthesis.getVoices();
    } catch (_error) {
      voices = null;
    }
    if (!Array.isArray(voices)) {
      return [];
    }
    return voices.filter((voice) => isLocalVoice(voice));
  }

  function emit() {
    const snapshot = {
      state,
      rate,
      voiceURI,
      index,
      total: queue.length,
      paragraph: activeNode,
      unavailable,
    };
    if (externalOnStateChange) {
      try {
        externalOnStateChange(snapshot);
      } catch (error) {
        console.warn('TTS state callback failed.', error);
      }
    }
    const target = container || (typeof document !== 'undefined' ? document : null);
    if (target && typeof target.dispatchEvent === 'function' && env.CustomEvent) {
      try {
        target.dispatchEvent(new env.CustomEvent('readrot:tts-state', { detail: snapshot }));
      } catch (_error) {
        // CustomEvent unavailable in this engine; the callback still ran.
      }
    }
  }

  function setState(next) {
    if (state === next) {
      return;
    }
    state = next;
    emit();
  }

  function markActive(node) {
    if (activeNode && activeNode !== node && activeNode.classList) {
      activeNode.classList.remove(ACTIVE_CLASS);
    }
    activeNode = node || null;
    if (activeNode && activeNode.classList) {
      activeNode.classList.add(ACTIVE_CLASS);
    }
  }

  function clearActive() {
    markActive(null);
  }

  function cancelSpeech() {
    if (!synthesis) {
      return;
    }
    try {
      if (typeof synthesis.cancel === 'function') {
        synthesis.cancel();
      }
    } catch (_error) {
      // Cancel can throw while the engine is shutting down; nothing to do.
    }
  }

  function readParagraphText(node) {
    return normalizeText(node && node.textContent);
  }

  function resolveVoice() {
    if (!voiceURI) {
      return null;
    }
    const match = getVoices().find((voice) => voice && voice.voiceURI === voiceURI) || null;
    return match;
  }

  function startUtterance(activeSession) {
    if (!synthesis || destroyed || activeSession !== session) {
      return;
    }
    const node = queue[index];
    if (!node) {
      finishSession();
      return;
    }

    if (node.isConnected === false || (container && !container.contains(node))) {
      // The content was replaced underneath us: end quietly.
      stop();
      return;
    }

    markActive(node);
    const text = readParagraphText(node);
    const model = {
      node,
      text,
      spoken: normalizeText(text),
      done: false,
      charIndex: 0,
    };

    if (!text) {
      // Nothing speakable (e.g. an image-only block): hold briefly, then advance.
      scheduleFallback(model, activeSession, true);
      return;
    }

    let utterance;
    try {
      utterance = new Utterance(text);
    } catch (error) {
      console.warn('Could not create a speech utterance.', error);
      stop();
      return;
    }
    utterance.text = text;
    utterance.rate = rate;
    utterance.lang = (resolvedVoice && resolvedVoice.lang) || utterance.lang || '';

    if (resolvedVoice) {
      utterance.voice = resolvedVoice;
    } else if (voiceURI) {
      // Requested voice is missing or remote-only: refuse rather than fall back
      // to an unavailable or cloud voice.
      stop();
      return;
    }

    model.utterance = utterance;
    activeUtterance = utterance;

    utterance.onstart = () => {
      if (activeSession !== session) {
        return;
      }
      model.started = true;
      clearFallbackTimer();
      emit();
    };
    utterance.onboundary = (event) => {
      if (activeSession !== session) {
        return;
      }
      const charIndex = Number(event && event.charIndex);
      if (!Number.isFinite(charIndex) || charIndex <= 0) {
        return;
      }
      const consumed = model.spoken.slice(0, Math.trunc(charIndex) + 1);
      model.charIndex = consumed.replace(/\s+$/u, '').length;
      model.spokenProgress = model.spoken.slice(0, model.charIndex).trim();
    };
    utterance.onpause = () => {
      if (activeSession !== session) {
        return;
      }
      paused = true;
      emit();
    };
    utterance.onresume = () => {
      if (activeSession !== session) {
        return;
      }
      paused = false;
      emit();
    };
    utterance.onerror = (event) => {
      if (activeSession !== session) {
        return;
      }
      const error = event && event.error;
      if (error === 'interrupted' || error === 'canceled') {
        return;
      }
      if (error === 'not-allowed' || error === 'audio-busy') {
        unavailable = true;
        stop();
        return;
      }
      advance(activeSession, model);
    };
    utterance.onend = () => {
      if (activeSession !== session) {
        return;
      }
      advance(activeSession, model);
    };

    try {
      synthesis.speak(utterance);
    } catch (error) {
      console.warn('Speech synthesis refused the utterance.', error);
      unavailable = true;
      stop();
      return;
    }
    // A mocked or partially implemented engine may never fire events. Without
    // an explicit finish, move on after a conservative duration estimate.
    scheduleFallback(model, activeSession, false);
  }

  function scheduleFallback(model, activeSession, silent) {
    clearFallbackTimer();
    if (typeof setTimeout !== 'function') {
      return;
    }
    const duration = estimateDurationMs(model.node, model.text, rate);
    if (silent) {
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null;
        if (activeSession === session) {
          advance(activeSession, model);
        }
      }, duration);
      return;
    }
    // Long guard: only rescues engines that never emit onend. Real engines
    // finish first and advance() clears this timer.
    fallbackTimer = setTimeout(
      () => {
        fallbackTimer = null;
        if (activeSession === session && model.started && !model.done) {
          advance(activeSession, model);
        }
      },
      Math.max(30000, duration * 6),
    );
  }

  function advance(activeSession, model) {
    if (activeSession !== session || model.done) {
      return;
    }
    model.done = true;
    clearFallbackTimer();
    activeUtterance = null;
    index += 1;
    if (index >= queue.length) {
      finishSession();
      return;
    }
    startUtterance(activeSession);
    emit();
  }

  function finishSession() {
    clearFallbackTimer();
    index = queue.length;
    paused = false;
    clearActive();
    emit();
    setState('ended');
  }

  /**
   * Stops any speech in progress and starts a fresh session for `container`.
   * Never called automatically: speech only begins on an explicit play().
   */
  function play(target) {
    if (destroyed) {
      return false;
    }
    if (!synthesis) {
      unavailable = true;
      emit();
      return false;
    }
    const wasSpeaking = state === 'playing' || state === 'paused';
    if (wasSpeaking) {
      cancelSpeech();
    }
    clearFallbackTimer();
    session += 1;
    const activeSession = session;
    paused = false;
    unavailable = false;

    if (target !== undefined) {
      container = target || null;
    }
    queue = collectParagraphs(container);
    index = 0;
    activeUtterance = null;
    clearActive();

    if (!queue.length) {
      setState('idle');
      emit();
      return false;
    }

    resolvedVoice = resolveVoice();
    if (voiceURI && !resolvedVoice) {
      // Unknown or remote-only voice: stay idle and report it.
      setState('idle');
      emit();
      return false;
    }

    setState('playing');
    startUtterance(activeSession);
    emit();
    return true;
  }

  function pause() {
    if (destroyed || state !== 'playing') {
      return false;
    }
    paused = true;
    if (synthesis && typeof synthesis.pause === 'function') {
      try {
        synthesis.pause();
      } catch (_error) {
        // Ignore engines that reject pause before speech starts.
      }
    }
    setState('paused');
    return true;
  }

  function resume() {
    if (destroyed || state !== 'paused') {
      return false;
    }
    paused = false;
    if (synthesis && typeof synthesis.resume === 'function') {
      try {
        synthesis.resume();
      } catch (_error) {
        // Resume may be unsupported; state still reflects the intent.
      }
    }
    setState('playing');
    return true;
  }

  function toggle() {
    if (state === 'playing') {
      return pause();
    }
    if (state === 'paused') {
      return resume();
    }
    if (container) {
      return play();
    }
    return false;
  }

  function stop() {
    // Invalidate the session first so late events from the engine are dropped.
    // The handlers stay attached on purpose: the session check in each one is
    // what drops them, which keeps them harmless for engines that fire late.
    session += 1;
    clearFallbackTimer();
    activeUtterance = null;
    cancelSpeech();
    paused = false;
    index = 0;
    clearActive();
    if (!destroyed && state !== 'idle') {
      setState('idle');
      return;
    }
    if (!destroyed) {
      emit();
    }
  }

  /**
   * Selects a local voice by `voiceURI`. Returns false (and keeps speaking the
   * previous voice, if any) when the voice is unknown or cloud-hosted.
   */
  function setVoice(nextVoiceURI) {
    if (destroyed) {
      return false;
    }
    if (nextVoiceURI === null || nextVoiceURI === undefined || nextVoiceURI === '') {
      voiceURI = null;
      resolvedVoice = null;
      return true;
    }
    const match = getVoices().find((voice) => voice && voice.voiceURI === nextVoiceURI);
    if (!match) {
      return false;
    }
    voiceURI = nextVoiceURI;
    resolvedVoice = match;
    if (state === 'playing' || state === 'paused') {
      // The current utterance finishes in the old voice; the next one uses the
      // newly selected voice.
      emit();
    }
    return true;
  }

  function setRate(nextRate) {
    if (destroyed) {
      return rate;
    }
    rate = clampRate(nextRate, rate);
    if (activeUtterance) {
      activeUtterance.rate = rate;
    }
    emit();
    return rate;
  }

  function getState() {
    return state;
  }

  function isPaused() {
    return state === 'paused' && paused;
  }

  function getIndex() {
    return index;
  }

  function destroy() {
    if (destroyed) {
      return;
    }
    session += 1;
    clearFallbackTimer();
    activeUtterance = null;
    cancelSpeech();
    clearActive();
    queue = [];
    index = 0;
    paused = false;
    state = 'idle';
    destroyed = true;
  }

  return {
    play,
    pause,
    resume,
    toggle,
    stop,
    setVoice,
    setRate,
    getVoices,
    getState,
    isPaused,
    getIndex,
    destroy,
  };
}

export const TTS_LIMITS = Object.freeze({
  minRate: MIN_RATE,
  maxRate: MAX_RATE,
  defaultRate: DEFAULT_RATE,
});
export { isLocalVoice, findParagraph, isUtterance, clampRate };
