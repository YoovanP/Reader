const PARAGRAPH_SELECTOR = 'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6';

export const TTS_LIMITS = Object.freeze({ minRate: 0.75, maxRate: 2, defaultRate: 1 });

export function isLocalVoice(voice) {
  return voice?.localService === true;
}

function clampRate(value, fallback) {
  const rate = Number(value);
  if (!Number.isFinite(rate)) return fallback;
  return Math.max(TTS_LIMITS.minRate, Math.min(TTS_LIMITS.maxRate, rate));
}

function collectParagraphs(container) {
  if (!container?.isConnected) return [];
  const document = container.ownerDocument;
  const filter = document.defaultView.NodeFilter;
  const walker = document.createTreeWalker(container, filter.SHOW_ELEMENT | filter.SHOW_TEXT);
  const paragraphs = [];

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const isText = node.nodeType === 3;
    if (!isText && node.tagName !== 'BR') continue;

    const paragraph = node.parentElement?.closest(PARAGRAPH_SELECTOR);
    if (!paragraph || !container.contains(paragraph)) continue;
    if (paragraph.closest('[hidden], [aria-hidden="true"]')) continue;

    const previous = paragraphs.at(-1);
    const text = isText ? node.textContent : ' ';
    if (previous?.paragraph === paragraph) previous.text += text;
    else paragraphs.push({ paragraph, text });
  }

  for (const entry of paragraphs) entry.text = entry.text.replace(/\s+/g, ' ').trim();
  return paragraphs.filter(({ text }) => text.length > 0);
}

export function createTTS({
  synthesis = globalThis.speechSynthesis,
  Utterance = globalThis.SpeechSynthesisUtterance,
  onStateChange,
  voiceURI: initialVoice = null,
  rate: initialRate = TTS_LIMITS.defaultRate,
} = {}) {
  let container = null;
  let queue = [];
  let index = 0;
  let state = 'idle';
  let unavailable = false;
  let destroyed = false;
  let voiceURI = initialVoice;
  let rate = clampRate(initialRate, TTS_LIMITS.defaultRate);
  let activeUtterance = null;
  let activeNode = null;
  let watchdog = null;

  function getVoices() {
    if (typeof synthesis?.speak !== 'function' || typeof Utterance !== 'function') return [];
    try {
      return (synthesis.getVoices?.() ?? []).filter(isLocalVoice);
    } catch (_error) {
      return [];
    }
  }

  function resolveVoice() {
    const voices = getVoices();
    if (voiceURI) return voices.find((voice) => voice.voiceURI === voiceURI);
    return voices.find((voice) => voice.default) ?? voices[0];
  }

  function emit() {
    if (destroyed) return;
    const snapshot = {
      state,
      rate,
      voiceURI,
      index,
      total: queue.length,
      paragraph: activeNode,
      unavailable,
    };
    onStateChange?.(snapshot);
    const document = container?.ownerDocument ?? globalThis.document;
    const CustomEvent = document?.defaultView?.CustomEvent;
    if (CustomEvent) {
      (container ?? document).dispatchEvent(
        new CustomEvent('readrot:tts-state', {
          bubbles: true,
          detail: snapshot,
        }),
      );
    }
  }

  function clearWatchdog() {
    clearTimeout(watchdog);
    watchdog = null;
  }

  function markActive(node) {
    activeNode?.classList.remove('tts-active');
    activeNode = node;
    activeNode?.classList.add('tts-active');
  }

  function resetPlayback() {
    const wasPaused = state === 'paused';
    const wasActive = wasPaused || state === 'playing';
    clearWatchdog();
    activeUtterance = null;
    markActive(null);
    queue = [];
    index = 0;
    state = 'idle';
    if (wasActive) {
      if (wasPaused || synthesis?.paused) synthesis?.resume?.();
      synthesis?.cancel?.();
    }
  }

  function stop() {
    resetPlayback();
    unavailable = false;
    emit();
  }

  function speechUnavailable() {
    resetPlayback();
    unavailable = true;
    emit();
  }

  function armWatchdog(utterance) {
    clearWatchdog();
    if (state !== 'playing' || activeUtterance !== utterance) return;
    const words = utterance.text.split(' ').length;
    const duration = Math.max(30_000, (words * 1_200) / utterance.rate);
    watchdog = setTimeout(() => {
      if (activeUtterance === utterance) speechUnavailable();
    }, duration);
  }

  function isMounted(paragraph) {
    return paragraph?.isConnected && container?.contains(paragraph);
  }

  function speakParagraph() {
    const entry = queue[index];
    if (!entry) {
      state = 'ended';
      markActive(null);
      emit();
      return;
    }
    if (!isMounted(entry.paragraph)) {
      stop();
      return;
    }
    const voice = resolveVoice();
    if (!voice) {
      speechUnavailable();
      return;
    }

    try {
      const utterance = new Utterance(entry.text);
      utterance.voice = voice;
      utterance.lang = voice.lang;
      utterance.rate = rate;
      activeUtterance = utterance;
      markActive(entry.paragraph);

      const advance = () => {
        if (activeUtterance !== utterance) return;
        clearWatchdog();
        activeUtterance = null;
        index += 1;
        if (state === 'playing') speakParagraph();
      };
      utterance.onend = advance;
      utterance.onerror = ({ error } = {}) => {
        if (activeUtterance !== utterance) return;
        if (error === 'canceled' || error === 'interrupted') stop();
        else if (error === 'not-allowed' || error === 'audio-busy') speechUnavailable();
        else advance();
      };
      armWatchdog(utterance);
      synthesis.speak(utterance);
    } catch (_error) {
      speechUnavailable();
      return;
    }
    emit();
  }

  function play(target = container) {
    if (destroyed) return false;
    if (target === container && state === 'paused' && isMounted(queue[index]?.paragraph)) {
      return resume();
    }

    resetPlayback();
    container = target;
    unavailable = false;
    const paragraphs = collectParagraphs(container);
    if (!resolveVoice()) {
      speechUnavailable();
      return false;
    }
    if (!paragraphs.length) {
      emit();
      return false;
    }

    queue = paragraphs;
    state = 'playing';
    speakParagraph();
    return state === 'playing' || state === 'ended';
  }

  function pause() {
    if (destroyed || state !== 'playing') return false;
    clearWatchdog();
    state = 'paused';
    synthesis.pause?.();
    emit();
    return true;
  }

  function resume() {
    if (destroyed || state !== 'paused') return false;
    if (queue[index] && !isMounted(queue[index].paragraph)) {
      stop();
      return false;
    }
    state = 'playing';
    synthesis.resume?.();
    if (activeUtterance) armWatchdog(activeUtterance);
    else speakParagraph();
    emit();
    return true;
  }

  function setVoice(nextVoiceURI) {
    if (destroyed) return false;
    if (nextVoiceURI && !getVoices().some((voice) => voice.voiceURI === nextVoiceURI)) {
      return false;
    }
    voiceURI = nextVoiceURI || null;
    emit();
    return true;
  }

  function setRate(nextRate) {
    if (destroyed) return rate;
    rate = clampRate(nextRate, rate);
    emit();
    return rate;
  }

  function onVoicesChanged() {
    if (state === 'idle' && resolveVoice()) unavailable = false;
    emit();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    synthesis?.removeEventListener?.('voiceschanged', onVoicesChanged);
    resetPlayback();
    container = null;
  }

  synthesis?.addEventListener?.('voiceschanged', onVoicesChanged);

  return {
    play,
    pause,
    resume,
    stop,
    setVoice,
    setRate,
    getVoices,
    destroy,
    toggle: () => (state === 'playing' ? pause() : play()),
    getState: () => state,
    isPaused: () => state === 'paused',
    getIndex: () => index,
  };
}
