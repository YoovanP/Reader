import { AppState } from '../utils/storage.js';
import { sanitizeHTML } from '../utils/html.js';

export const ROT_TRANSFORMS = Object.freeze({
  skibidi: {
    fn: (text) =>
      text
        .replace(/\bgood\b/gi, 'sigma')
        .replace(/\bbad\b/gi, 'beta')
        .replace(/\bman\b/gi, 'sigma')
        .replace(/\bperson\b/gi, 'NPC')
        .replace(/\bpeople\b/gi, 'NPCs')
        .replace(/\bthought\b/gi, 'brainrot')
        .replace(/\bsaid\b/gi, 'yapped')
        .replace(/\bwalked\b/gi, 'did the griddy to')
        .replace(/\bran\b/gi, 'speed-ran')
        .replace(/\bfear\b/gi, 'no cap anxiety')
        .replace(/\blove\b/gi, 'W rizz energy')
        .replace(/\btruth\b/gi, 'real talk fr fr')
        .replace(/\bdeath\b/gi, "getting ratio'd permanently")
        .replace(/\blife\b/gi, 'this era')
        .replace(/\bworld\b/gi, 'the lore')
        .replace(/\bking\b/gi, 'gigachad')
        .replace(/\bgreat\b/gi, 'bussin no cap')
        .replace(/\bterrible\b/gi, 'L + ratio'),
  },
  emoji: {
    fn: (text, intensity, random) => {
      const pool = [
        '\u{1F480}',
        '\u{1F62D}',
        '\u{1F64F}',
        '\u{1F525}',
        '\u2757',
        '\u2728',
        '\u{1F5FF}',
        '\u{1F624}',
        '\u{1FAE1}',
        '\u{1F921}',
        '\u{1F485}',
      ];
      return text.replace(/([.!?,;])/g, (match) =>
        random() < 0.3 * (intensity / 100)
          ? `${match} ${pool[Math.floor(random() * pool.length)]}`
          : match,
      );
    },
  },
  caps: {
    fn: (text, intensity, random) =>
      text.replace(/[\p{L}\p{M}]+/gu, (word) =>
        random() < 0.15 * (intensity / 100) && word.length > 4 ? word.toUpperCase() : word,
      ),
  },
  abbrev: {
    fn: (text) =>
      text
        .replace(/\bto be honest\b/gi, 'ngl')
        .replace(/\bhonestly\b/gi, 'lowkey')
        .replace(/\bvery\b/gi, 'so fr')
        .replace(/\bI think\b/gi, 'imo')
        .replace(/\bbecause\b/gi, 'bc')
        .replace(/\bsomething\b/gi, 'smth')
        .replace(/\beveryone\b/gi, 'everyone fr fr')
        .replace(/\blaughed\b/gi, 'was dead')
        .replace(/\bshocked\b/gi, 'ate no crumbs')
        .replace(/\bunderstood\b/gi, 'understood the assignment'),
  },
  enders: {
    fn: (text, intensity, random) => {
      const pool = [
        ' no cap.',
        ' fr fr.',
        ' (this is real).',
        ' ratio.',
        ' W behavior.',
        ' based.',
        ' slay.',
        ' main character behavior.',
        ' on god.',
        ' NOT THE DRAMA.',
      ];
      return text.replace(/\. /g, (match) =>
        random() < 0.4 * (intensity / 100) ? `${pool[Math.floor(random() * pool.length)]} ` : match,
      );
    },
  },
  glitch: {
    fn: (text, intensity, random) => {
      const map = { e: '\u1EBD', a: '\u00E4', o: '\u00F6' };
      return text.replace(/[eao]/g, (character) =>
        random() < 0.05 * (intensity / 100) && map[character] ? map[character] : character,
      );
    },
  },
});

const TRANSFORM_KEYS = Object.freeze(Object.keys(ROT_TRANSFORMS));
const EXCLUDED_SELECTOR = 'code, kbd, pre, samp, script, style, textarea';
// Seeds share one bucket per INTENSITY_BUCKET_SIZE intensity points.
const INTENSITY_BUCKET_SIZE = 11;

/** The legacy control strip order, so pills keep their known arrangement. */
const PILL_LABELS = Object.freeze({
  skibidi: 'Skibidi',
  emoji: 'Emoji',
  caps: 'CAPS',
  abbrev: 'Abbrevs',
  enders: 'Sign-offs',
  glitch: 'Glitch',
});

/** Returns the enabled transform keys in ROT_TRANSFORMS order. */
export function getEnabledTransforms(transforms) {
  return TRANSFORM_KEYS.filter((key) => !!transforms?.[key]);
}

export function intensityLabel(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 20) return 'Chronically Online';
  if (numeric <= 50) return 'Deep in the Lore';
  if (numeric <= 80) return 'Terminal Brainrot';
  return 'ACTUALLY COOKED';
}

/**
 * Deterministic PRNG (mulberry32). The same seed always yields the same
 * stream, so identical text + settings always produce identical output.
 */
export function createSeededRandom(seedSource) {
  let seed = 2166136261;
  for (const character of String(seedSource ?? '')) {
    seed ^= character.codePointAt(0);
    seed = Math.imul(seed, 16777619);
  }

  return () => {
    seed += 0x6d2b79f5;
    let value = seed;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function clampIntensity(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 50;
  }
  return Math.max(0, Math.min(100, Math.round(numeric)));
}

/**
 * A rotation token flips one transform on or off deterministically:
 * the seed picks a transform, the state decides which direction.
 */
export function nextToggle(seedSource, transforms) {
  const random = createSeededRandom(seedSource);
  const key = TRANSFORM_KEYS[Math.floor(random() * TRANSFORM_KEYS.length)];
  return Object.freeze({ key, enable: !transforms?.[key], seed: String(seedSource ?? '') });
}

/** Applies `nextToggle` to `transforms` in place and returns the token. */
export function applyToggle(transforms, token) {
  if (!transforms || !token || !TRANSFORM_KEYS.includes(token.key)) {
    return null;
  }
  transforms[token.key] = !!token.enable;
  return token;
}

/**
 * Bundles the ROT settings that influence output into a seed. Intensity is
 * bucketed so tiny slider jitters share a seed, while any real change makes
 * the output change deterministically.
 */
export function createRotSeed(text, intensity, transforms) {
  const bucket = Math.ceil(clampIntensity(intensity) / INTENSITY_BUCKET_SIZE);
  const enabled = getEnabledTransforms(transforms).join(',');
  return `${text}\u0000${bucket}\u0000${enabled}`;
}

/** Escapes text for an innerHTML assignment, including both quotes. */
export function escapeText(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Returns a deterministic ROT rendering of `input`. The input first passes
 * through the shared sanitizer, so allowed markup is preserved (only its text
 * nodes change) while unsafe tags and attributes are stripped. Without a DOM
 * the input is escaped as plain text.
 */
export function applyROTTransforms(input, intensity, transforms) {
  if (typeof input !== 'string' || !input) {
    return input || '';
  }

  const level = clampIntensity(intensity);
  const enabled = getEnabledTransforms(transforms);
  const doc = typeof document === 'undefined' ? null : document;
  const canParse = !!doc?.createElement && typeof doc.createTreeWalker === 'function';

  // With nothing to transform the contract is still safe HTML in, safe HTML
  // out: allowed markup stays intact and unsafe markup is stripped. Escaping
  // the whole string here would render literal tags when the last active pill
  // is toggled off or the intensity is set to 0 mid-session.
  if (enabled.length === 0 || level === 0) {
    return canParse ? sanitizeHTML(input) : escapeText(input);
  }

  if (!canParse) {
    return escapeText(input);
  }
  const filter = doc.defaultView?.NodeFilter ||
    globalThis.NodeFilter || {
      SHOW_TEXT: 4,
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
    };

  // Sanitize before parsing so unsafe markup never reaches a live DOM, then
  // walk an inert <template>: its content is not rendered, so parsing cannot
  // fire inline handlers or trigger remote loads.
  const sanitized = sanitizeHTML(input);
  const random = createSeededRandom(createRotSeed(sanitized, level, transforms));
  const template = doc.createElement('template');
  template.innerHTML = sanitized;

  const walker = doc.createTreeWalker(template.content, filter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      // Top-level text sits directly under the inert fragment and has no
      // parent element; only element parents can match the excluded selector.
      if (parent && parent.closest(EXCLUDED_SELECTOR)) {
        return filter.FILTER_REJECT;
      }
      if (!node.nodeValue?.trim()) {
        return filter.FILTER_REJECT;
      }
      return filter.FILTER_ACCEPT;
    },
  });

  const textNodes = [];
  let current = walker.nextNode();
  while (current) {
    textNodes.push(current);
    current = walker.nextNode();
  }

  for (const node of textNodes) {
    let result = node.nodeValue || '';
    for (const key of enabled) {
      result = ROT_TRANSFORMS[key].fn(result, level, random);
    }
    node.nodeValue = result;
  }

  return template.innerHTML;
}

/** Chapter text for ROT, preferring the untouched source. */
function chapterSource(chapter) {
  if (typeof chapter === 'string') {
    return chapter;
  }
  if (!chapter || typeof chapter !== 'object') {
    return '';
  }
  return chapter.originalContent || chapter.content || '';
}

/**
 * Renders the ROT fallback content: the heading as inert text plus the chapter
 * body after the shared HTML/URL sanitizer has run, so only allowed markup
 * reaches the innerHTML assignment.
 */
function renderFallback(target, title, content) {
  target.textContent = '';
  const safeTitle = String(title ?? '');
  if (safeTitle) {
    const heading = document.createElement('h2');
    heading.textContent = safeTitle;
    target.appendChild(heading);
  }
  const body = document.createElement('div');
  body.className = 'rot-body';
  const safeBody = sanitizeHTML(content);
  if (safeBody) {
    body.innerHTML = safeBody;
  }
  target.appendChild(body);
}

/** Builds the ROT control strip and returns it with its tracked listeners. */
function buildControls(doc, handlers) {
  const controls = doc.createElement('section');
  controls.id = 'rot-controls';
  const listeners = [];
  const listen = (element, type, handler) => {
    element.addEventListener(type, handler);
    listeners.push([element, type, handler]);
  };

  const pills = TRANSFORM_KEYS.map((key) => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'rot-pill';
    btn.dataset.transform = key;
    btn.textContent = PILL_LABELS[key] || key;
    listen(btn, 'click', (event) => {
      event.stopPropagation();
      handlers.onTransformToggle(key);
    });
    controls.appendChild(btn);
    return btn;
  });

  const intensity = doc.createElement('input');
  intensity.type = 'range';
  intensity.id = 'rot-intensity';
  intensity.min = '0';
  intensity.max = '100';
  intensity.step = '1';
  intensity.setAttribute('aria-label', 'ROT intensity');
  listen(intensity, 'input', (event) => {
    event.stopPropagation();
    handlers.onIntensity(Number(event.target.value));
  });
  // Slider arrows must not leak into page shortcuts.
  listen(intensity, 'keydown', (event) => event.stopPropagation());

  const label = doc.createElement('span');
  label.id = 'rot-label';

  const apply = doc.createElement('button');
  apply.type = 'button';
  apply.id = 'rot-apply';
  apply.textContent = 'Apply ROT';
  listen(apply, 'click', (event) => {
    event.stopPropagation();
    handlers.onApply();
  });

  const restore = doc.createElement('button');
  restore.type = 'button';
  restore.id = 'rot-restore';
  restore.textContent = 'Restore';
  listen(restore, 'click', (event) => {
    event.stopPropagation();
    handlers.onRestore();
  });

  controls.append(intensity, label, apply, restore);
  return { controls, pills, intensity, label, listeners };
}

function setAttr(element, name, value) {
  if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value);
  }
}

// --- module state ----------------------------------------------------------

/** @type {{ root: HTMLElement, teardown: () => void } | null} */
let activeView = null;

/**
 * Mounts ROT into `container`, which the mode then owns.
 *
 * - `state.rot` (`active`, `intensity`, `transforms`) is the source of truth.
 * - The chapter comes from `chapter`, else `state.chapters[state.currentChapter]`.
 * - With a `state.render({title, content, chapter, mode, active})` callback the
 *   app owns the reading layout; without one the mode renders the chapter into
 *   its own `.rot-content` element through the shared sanitizer.
 *
 * @param {HTMLElement} container
 * @param {object|string} [chapter]
 * @param {object|null} [state]
 * @returns {{ unmount(): void, sync(): void, renderMode(): void }}
 */
export function mount(container, chapter, state) {
  if (!container?.ownerDocument) return null;
  unmount();

  const appState = state && typeof state === 'object' ? state : AppState;
  const doc = container.ownerDocument || document;
  const render = typeof appState.render === 'function' ? appState.render : null;
  const debug = appState.debug === true;

  const resolveChapter = () => {
    if (chapter && typeof chapter === 'object') {
      return { title: chapter.title || '', content: chapterSource(chapter) };
    }
    if (typeof chapter === 'string') {
      return { title: '', content: chapter };
    }
    const list = Array.isArray(appState.chapters) ? appState.chapters : null;
    const index = Number(appState.currentChapter) || 0;
    const fromList = list?.[index] || appState.chapter;
    if (fromList && typeof fromList === 'object') {
      return { title: fromList.title || '', content: chapterSource(fromList) };
    }
    return { title: '', content: '' };
  };

  const resolved = resolveChapter();
  const currentRot = () =>
    appState.rot && typeof appState.rot === 'object' ? appState.rot : AppState.rot;

  const transformedHTML = (source) =>
    applyROTTransforms(source, currentRot().intensity, currentRot().transforms);

  container.textContent = '';
  container.classList.add('rot-mode');

  let content = null;
  const { controls, pills, intensity, label, listeners } = buildControls(doc, {
    onTransformToggle: (key) => {
      const rot = currentRot();
      if (!rot.transforms || typeof rot.transforms !== 'object') {
        rot.transforms = { ...(AppState.rot.transforms || {}) };
      }
      rot.transforms[key] = !rot.transforms[key];
      // Active ROT redraws deterministically; inactive only syncs the strip.
      if (rot.active) {
        renderMode();
      } else {
        sync();
      }
    },
    onIntensity: (value) => {
      currentRot().intensity = clampIntensity(value);
      sync();
    },
    onApply: () => {
      currentRot().active = true;
      renderMode();
    },
    onRestore: () => {
      currentRot().active = false;
      renderMode();
    },
  });
  container.appendChild(controls);

  if (!render) {
    content = doc.createElement('div');
    content.className = 'rot-content';
    container.appendChild(content);
  }

  /** Renders the chapter (ROT-applied when active) into the layout owner. */
  function renderChapterInto() {
    const rot = currentRot();
    const source = resolved.content;
    const output = rot.active ? transformedHTML(source) : source;
    if (render) {
      // main.js owns classic layout; it draws `content` into its own nodes.
      render({
        title: resolved.title,
        content: output,
        chapter: resolved,
        mode: 'rot',
        active: !!rot.active,
      });
      return;
    }
    renderFallback(content, resolved.title, output);
  }

  function sync() {
    if (!mounted) return;
    const rot = currentRot();
    const level = clampIntensity(rot.intensity);
    rot.intensity = level;
    container.classList.toggle('rot-active', !!rot.active);
    container.dataset.rotActive = String(!!rot.active);
    if (intensity.value !== String(level)) {
      intensity.value = String(level);
    }
    setAttr(intensity, 'value', String(level));
    label.textContent = intensityLabel(level);
    for (const pill of pills) {
      const active = !!rot.transforms?.[pill.dataset.transform];
      pill.classList.toggle('active', active);
      setAttr(pill, 'aria-pressed', String(active));
    }
    if (debug) {
      container.dataset.rotOutput = transformedHTML(resolved.content);
    }
  }

  function renderMode() {
    if (!mounted) return;
    renderChapterInto();
    sync();
  }

  let mounted = true;
  const teardown = () => {
    if (!mounted) {
      return;
    }
    mounted = false;
    for (const [element, type, handler] of listeners) {
      element.removeEventListener(type, handler);
    }
    if (activeView?.root === container || activeView?.teardown === teardown) {
      activeView = null;
    }
    container.classList.remove('rot-mode', 'rot-active');
    delete container.dataset.rotActive;
    if (debug) {
      delete container.dataset.rotOutput;
    }
    container.textContent = '';
  };

  activeView = { root: container, teardown };
  renderMode();

  return { unmount: teardown, sync, renderMode };
}

/** Removes the mounted ROT view, its listeners, and its owned markup. */
export function unmount() {
  if (!activeView) {
    return;
  }
  const { teardown } = activeView;
  activeView = null;
  teardown?.();
}

/**
 * Legacy entry point kept until main.js mounts the mode in Wave 2. Binds the
 * document-level `#rot-*` controls exactly once per document and refreshes
 * their state on every call.
 */
// The legacy binding tracks its listeners so they can be released on a new
// document (tests) without ever double-binding the same one.
let legacyBinding = null;

function bindLegacyControls(doc, onApply, onRestore) {
  if (legacyBinding && legacyBinding.doc === doc) {
    legacyBinding.onApply = onApply;
    legacyBinding.onRestore = onRestore;
    return;
  }
  legacyBinding?.dispose();
  const listeners = [];
  const listen = (element, type, handler) => {
    if (!element) return;
    element.addEventListener(type, handler);
    listeners.push([element, type, handler]);
  };
  const binding = {
    doc,
    onApply,
    onRestore,
    dispose() {
      for (const [element, type, handler] of listeners) {
        element.removeEventListener(type, handler);
      }
    },
  };
  legacyBinding = binding;

  doc.querySelectorAll('.rot-pill').forEach((btn) => {
    listen(btn, 'click', () => {
      const key = btn.dataset.transform;
      AppState.rot.transforms[key] = !AppState.rot.transforms[key];
      const active = !!AppState.rot.transforms[key];
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  });

  listen(doc.getElementById('rot-intensity'), 'input', (event) => {
    AppState.rot.intensity = clampIntensity(event.target.value);
    const labelEl = doc.getElementById('rot-label');
    if (labelEl) labelEl.innerText = intensityLabel(AppState.rot.intensity);
  });

  listen(doc.getElementById('rot-apply'), 'click', () => binding.onApply?.());
  listen(doc.getElementById('rot-restore'), 'click', () => {
    AppState.rot.active = false;
    binding.onRestore?.();
  });


}

export function initROTMode(onApply, onRestore) {
  const doc = typeof document === 'undefined' ? null : document;
  if (!doc) {
    return false;
  }
  if (!doc.getElementById('rot-intensity')) {
    return false;
  }

  bindLegacyControls(doc, onApply, onRestore);

  const slider = doc.getElementById('rot-intensity');
  slider.value = String(AppState.rot.intensity);
  const labelEl = doc.getElementById('rot-label');
  if (labelEl) labelEl.innerText = intensityLabel(Number(AppState.rot.intensity));

  doc.querySelectorAll('.rot-pill').forEach((btn) => {
    const active = !!AppState.rot.transforms[btn.dataset.transform];
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  return true;
}
