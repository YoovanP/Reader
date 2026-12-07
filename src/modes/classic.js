/**
 * Classic reading mode.
 *
 * Owns the chapter DOM shared by Classic, Bionic and ROT: divided and
 * continuous chapters, scroll and paged (including RTL) traversal, stable
 * chapter section IDs (`chapter-panel-<index>`), chapter focus and scroll
 * restoration, and the sanitizer gate every piece of untrusted chapter HTML
 * passes through before it is inserted.
 *
 * Reusable rendering entries (`getChapterHTML`, `renderClassicReader`,
 * `sanitizeForInsertion`, `applyModeTransforms`, `goToChapter`,
 * `pageHorizontal`) are exported for the Bionic and ROT modes, so modes never
 * import each other and no circular imports are introduced.
 */
import { escapeHTML, sanitizeHTML } from '../utils/html.js';

export const READER_ID = 'classic-reader';
export const CHAPTER_PANEL_PREFIX = 'chapter-panel-';

const STYLE_ELEMENT_ID = 'classic-reader-styles';

const READER_STYLES = [
  '#classic-reader{max-width:var(--reading-width,72ch);margin:0 auto;padding:2rem 1rem 7rem;',
  'font-family:var(--font-main,serif);font-size:var(--font-size,1.05rem);',
  'line-height:var(--line-height,1.6);color:var(--font-color,inherit);',
  'letter-spacing:var(--letter-spacing,0);background:var(--reader-bg,transparent);display:block;}',
  '#classic-reader p{margin:0 0 var(--paragraph-spacing,0.9rem);}',
  '#classic-reader a{color:var(--accent,inherit);text-decoration:underline;text-underline-offset:2px;}',
  '#classic-reader img{max-width:100%;height:auto;}',
  '#classic-reader .bionic-focus{font-weight:var(--bionic-weight,700);}',
  '#classic-reader.horizontal{max-width:none;width:100%;height:100%;margin:0;padding:0;overflow:hidden;}',
  '#classic-reader.horizontal .chapter-panel{width:100%;height:100%;overflow-x:auto;overflow-y:hidden;',
  'padding:2rem max(1rem,calc((100vw - var(--reading-width,72ch)) / 2)) 7rem;',
  'columns:calc(min(var(--reading-width,72ch),100vw - 2rem)) auto;',
  'column-gap:max(2rem,calc(100vw - min(var(--reading-width,72ch),100vw - 2rem)));',
  'column-fill:auto;scrollbar-width:none;scroll-behavior:smooth;overscroll-behavior:contain;}',
  '#classic-reader.horizontal.rtl{direction:rtl;}',
  '#classic-reader .chapter-panel{min-width:0;}',
  '#classic-reader .chapter-divider{height:1px;background:var(--border,currentColor);margin:2rem 0;}',
  '#classic-reader .reader-unavailable{color:var(--text-muted,inherit);font-style:italic;}',
  '#classic-reader .reader-text-fallback{white-space:pre-wrap;overflow-wrap:anywhere;}',
  '.reader-area.paged{overflow:hidden;padding-bottom:0;touch-action:pan-y;}',
  '.reader-area.paged #classic-reader{padding-bottom:0;}',
].join('');

// DOMPurify configuration for reader markup. `ADD_ATTR` keeps the language
// tags importers emit; the shared import policy in `utils/html.js` then
// validates links and applies the existing reader image policy.
const PURIFY_CONFIG = {
  ADD_ATTR: ['xml:lang'],
  SANITIZE_DOM: true,
  SANITIZE_NAMED_PROPS: true,
};

// Elements that must never be inserted, and which of them lose their content
// instead of being unwrapped. This scrub runs on every sanitized fragment, so
// an injected sanitizer with a permissive config still cannot reach the DOM.
const BLOCKED_ELEMENTS = new Set([
  'script', 'style', 'noscript', 'template', 'iframe', 'frame', 'frameset',
  'object', 'embed', 'applet', 'link', 'meta', 'base', 'form', 'input',
  'textarea', 'button', 'select', 'option', 'source', 'track', 'audio',
  'video', 'canvas', 'svg', 'math',
]);
const DROP_CONTENT_ELEMENTS = new Set([
  'script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed',
  'applet', 'svg', 'math', 'form', 'select', 'option', 'textarea', 'canvas',
]);

/** The active mounted instance (the reader mounts one Classic surface). */
let active = null;
/** The reader state published to the render helpers. */
let readerState = null;

function hasDOM() {
  return typeof document !== 'undefined' && typeof document.createElement === 'function';
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function toIndex(value, fallback = 0) {
  const index = Number(value);
  return Number.isFinite(index) ? Math.max(0, Math.trunc(index)) : fallback;
}

function clampChapter(value, total) {
  return Math.min(Math.max(0, toIndex(value)), Math.max(0, total - 1));
}

function chapterTitle(chapter, index) {
  const title = String(chapter?.title ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return title || `Chapter ${index + 1}`;
}

function isReaderState(value) {
  return Boolean(value) && typeof value === 'object' && Array.isArray(value.chapters);
}

/* ------------------------------------------------------------------------- */
/* Sanitizer gate                                                            */
/* ------------------------------------------------------------------------- */

function resolveDOMPurify(options) {
  const candidates = [
    options.DOMPurify,
    globalThis.DOMPurify,
    typeof window !== 'undefined' ? window.DOMPurify : null,
  ];
  return candidates.find((candidate) => typeof candidate?.sanitize === 'function') || null;
}

/**
 * Defence-in-depth scrub for sanitized markup: removes elements that must
 * never be inserted (active elements lose their content rather than being
 * unwrapped) and inline event handlers.
 */
export function scrubReaderMarkup(markup) {
  const template = document.createElement('template');
  template.innerHTML = markup;
  for (const element of [...template.content.querySelectorAll('*')]) {
    const tag = element.localName?.toLowerCase() || '';
    if (BLOCKED_ELEMENTS.has(tag)) {
      if (DROP_CONTENT_ELEMENTS.has(tag)) {
        element.remove();
      } else if (element.parentNode) {
        element.replaceWith(...element.childNodes);
      }
      continue;
    }
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcset' || name === 'formaction') {
        element.removeAttribute(attribute.name);
      }
    }
    // Never emit an active URL, even when an injected sanitizer missed it.
    for (const name of ['href', 'src', 'cite', 'action', 'poster', 'background']) {
      const value = element.getAttribute(name);
      // `data:` is only ever allowed for raster images, below.
      const compact = value === null ? '' : value.replace(/\s/g, '');
      const unsafe = /(?:javascript|vbscript|data)\s*:/i.test(compact)
        && !(name === 'src' && tag === 'img' && /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i.test(compact));
      if (unsafe) {
        element.removeAttribute(name);
      }
    }
    if (tag === 'img' && !element.getAttribute('src')) {
      // An image without a src carries no content and only an alt string.
      element.remove();
    }
  }
  return template.innerHTML;
}

/**
 * DOMPurify-backed sanitizer that also applies the shared import policy.
 * Returns sanitized markup, or `null` when no sanitizer is supplied.
 */
export function createSanitizer(purifier) {
  if (typeof purifier?.sanitize !== 'function') {
    return null;
  }
  return function sanitizeMarkup(markup) {
    const once = purifier.sanitize(markup, PURIFY_CONFIG);
    const scrubbed = scrubReaderMarkup(typeof once === 'string' ? once : '');
    return sanitizeHTML(scrubbed, {});
  };
}

/**
 * Sanitize untrusted HTML before insertion.
 *
 * - Returns sanitized markup for safe content.
 * - Returns `''` when no sanitizer is available (fail closed) or the markup
 *   cannot be displayed.
 * - Never throws.
 *
 * A DOMPurify-compatible instance can be injected through `options.DOMPurify`
 * or a sanitize function on `options.sanitizeHTML`; otherwise the global
 * DOMPurify loaded by the page is used. The shared import policy in
 * `utils/html.js` validates links and applies the existing image policy (no
 * remote images; blob and base64 raster images only) to sanitized output.
 */
export function sanitizeForInsertion(html, options = {}) {
  if (typeof html !== 'string' || !html.trim() || !hasDOM()) {
    return '';
  }
  const config = asObject(options);
  const sanitize = typeof config.sanitizeHTML === 'function'
    ? config.sanitizeHTML
    : createSanitizer(config.DOMPurify || resolveDOMPurify(config));
  if (!sanitize) {
    return '';
  }
  try {
    const cleaned = sanitize(html);
    return typeof cleaned === 'string' ? scrubReaderMarkup(cleaned) : '';
  } catch (_error) {
    return '';
  }
}

/* ------------------------------------------------------------------------- */
/* Renderer helpers                                                          */
/* ------------------------------------------------------------------------- */

function settings(state = readerState) {
  return asObject(state?.settings);
}

function isContinuous(state = readerState) {
  return settings(state).chapterMode === 'continuous';
}

function isDivided(state = readerState) {
  return !isContinuous(state);
}

function isPaged(state = readerState) {
  return settings(state).traversalMode !== 'scroll';
}

function isRtl(state = readerState) {
  return settings(state).traversalMode === 'rtl';
}

function includeHeadings(state) {
  return isContinuous(state) || state?.book?.format === 'pdf';
}

function chapterIndices(state) {
  const chapters = state?.chapters || [];
  return isContinuous(state)
    ? chapters.map((_, index) => index)
    : [toIndex(state?.currentChapter)];
}

/**
 * Apply the active mode's transforms to sanitized chapter markup: the injected
 * `applyTransform`, or Bionic's `state.bionic.apply` in Bionic mode.
 *
 * A transform may return markup, or `{ markup, nodes }` with the transformed
 * DOM itself; the nodes are moved into place by the renderer so formatted
 * content never has to survive a second parse.
 */
export function applyModeTransforms(markup, state = readerState) {
  const transform =
    (state && typeof state.applyTransform === 'function' ? state.applyTransform : null) ||
    (state?.mode === 'bionic' && typeof state.bionic?.apply === 'function'
      ? state.bionic.apply
      : null);
  if (!transform) {
    return { markup, nodes: null };
  }
  try {
    const transformed = transform(markup);
    if (typeof transformed === 'string') {
      return { markup: transformed, nodes: null };
    }
    if (transformed && typeof transformed === 'object' && typeof transformed.markup === 'string') {
      return { markup: transformed.markup, nodes: transformNodes(transformed.nodes) };
    }
  } catch (_error) {
    // Fall back to the untransformed (sanitized) markup.
  }
  return { markup, nodes: null };
}

function sanitizerOptions(state) {
  return {
    DOMPurify: state?.DOMPurify || null,
    sanitizeHTML: typeof state?.sanitizeHTML === 'function' ? state.sanitizeHTML : null,
  };
}

/**
 * Reusable Classic rendering entry: the sanitized chapter body (with the
 * active mode's transforms applied and re-sanitized) and optionally an escaped
 * chapter heading. Without a sanitizer the body is escaped plain text.
 *
 * `state` renders a specific reader state (for callers that do not render
 * through the mounted instance); it defaults to the mounted reader state.
 */
export function getChapterHTML(index, includeHeading, state = null) {
  const source = state || readerState;
  const chapterIndex = toIndex(index);
  const chapter = source?.chapters?.[chapterIndex];
  if (!chapter) {
    return '';
  }
  const withHeading = includeHeading ?? includeHeadings(source);
  const raw = String(chapter.content ?? chapter.originalContent ?? '');
  const options = sanitizerOptions(source);
  let body = '';
  if (hasSanitizer(source)) {
    const safe = sanitizeForInsertion(raw, options);
    // Mode transforms run on sanitized markup only; their output is sanitized
    // again in its own parse, and raw originals are never inserted. Formatted
    // DOM returned by the transform is re-scrubbed and moved in directly.
    const transformed = safe ? applyModeTransforms(safe, source) : { markup: '', nodes: null };
    if (transformed.nodes) {
      body = scrubNodesForInsertion(transformed.nodes);
    } else if (transformed.markup) {
      body = sanitizeForInsertion(transformed.markup, options);
    }
  }
  if (!body) {
    // Fail closed: escaped plain text, built as DOM nodes rather than parsed,
    // so no sanitizer is required and no markup can be injected.
    body = textFallbackMarkup(raw);
  }
  if (!withHeading) {
    return body;
  }
  return `<h2>${escapeHTML(chapterTitle(chapter, chapterIndex))}</h2>${body}`;
}

function transformNodes(nodes) {
  if (nodes && typeof nodes.length === 'number' && nodes.length > 0) {
    return nodes;
  }
  return nodes && nodes.nodeType ? nodes : null;
}

/** Markup of detached nodes: the browser's own serialization, no parse. */
function serializeNodes(nodes) {
  if (!hasDOM()) {
    return '';
  }
  if (nodes.nodeType) {
    return nodes.outerHTML ?? nodes.textContent ?? '';
  }
  const holder = document.createElement('div');
  holder.append(...nodes);
  return holder.innerHTML;
}

/**
 * Serialize formatted DOM nodes and pass them through the sanitizer-gate
 * scrub. Only the browser's own serialization is involved, so nothing the
 * sanitizer already allowed is dropped by a further parse.
 */
function scrubNodesForInsertion(nodes) {
  const markup = serializeNodes(nodes);
  return markup ? scrubReaderMarkup(markup) : '';
}

function hasSanitizer(state) {
  return Boolean(
    typeof state?.sanitizeHTML === 'function'
    || (state?.DOMPurify && typeof state.DOMPurify.sanitize === 'function')
    || resolveDOMPurify({}),
  );
}

function textFallbackMarkup(raw) {
  if (!hasDOM()) {
    return '';
  }
  const text = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) {
    return '<p></p>';
  }
  const container = document.createElement('div');
  container.className = 'reader-text-fallback';
  for (const paragraph of text.split(/\n{2,}/)) {
    const element = document.createElement('p');
    element.textContent = paragraph.trim();
    container.appendChild(element);
  }
  return container.outerHTML;
}

function sectionMarkup(state, index, continuous) {
  const divider = continuous ? '<div class="chapter-divider"></div>' : '';
  return `<section class="chapter-section" id="${CHAPTER_PANEL_PREFIX}${index}" data-chapter-index="${index}">${getChapterHTML(index, undefined, state)}</section>${divider}`;
}

function pagedChapterMarkup(state, index, continuous) {
  const divider = continuous ? '<div class="chapter-divider"></div>' : '';
  return `<div class="paged-chapter" id="${CHAPTER_PANEL_PREFIX}${index}" data-chapter-index="${index}">${getChapterHTML(index, true, state)}</div>${divider}`;
}

function readerAreaFor(root) {
  return root.closest('#reader-area, .reader-area') || root.parentElement;
}

function pagedPanelFor(root) {
  return root.querySelector('.chapter-panel');
}

/** Apply the traversal classes to the reader root and its scrolling area. */
export function applyTraversalClasses(root, traversal = settings().traversalMode, state = null) {
  const paged = traversal !== 'scroll';
  root.classList.toggle('horizontal', paged);
  root.classList.toggle('rtl', paged && traversal === 'rtl');
  readerAreaFor(root)?.classList.toggle('paged', paged);
  root.dataset.traversal = traversal === 'rtl' ? 'rtl' : paged ? 'paged' : 'scroll';
  if (state) {
    root.classList.toggle('continuous', isContinuous(state));
    root.classList.toggle('divided', isDivided(state));
    root.dataset.chapterIndex = String(toIndex(state.currentChapter));
  }
  return root;
}

function scrollChapterIntoView(root, index, state, behavior = 'smooth') {
  const target = root.querySelector(`#${CHAPTER_PANEL_PREFIX}${index}`);
  if (!target) {
    return;
  }
  if (!isPaged(state)) {
    const area = readerAreaFor(root);
    if (area) {
      area.scrollTop = Math.max(0, target.offsetTop - root.offsetTop);
    }
    return;
  }
  const panel = pagedPanelFor(root);
  if (!panel) {
    return;
  }
  const maxScroll = Math.max(0, panel.scrollWidth - panel.clientWidth);
  const offset = Math.max(0, Math.min(maxScroll, Math.abs(target.offsetLeft - panel.offsetLeft)));
  panel.scrollTo({ left: isRtl(state) ? -offset : offset, behavior });
}

function snapPagedPanel(root, state) {
  const panel = pagedPanelFor(root);
  if (!panel || !isPaged(state)) {
    return;
  }
  const pageWidth = Math.max(1, panel.clientWidth);
  const maxScroll = Math.max(0, panel.scrollWidth - panel.clientWidth);
  const currentOffset = Math.abs(panel.scrollLeft);
  const snapOffset = Math.max(
    0,
    Math.min(maxScroll, Math.round(currentOffset / pageWidth) * pageWidth),
  );
  if (Math.abs(snapOffset - currentOffset) > 2) {
    panel.scrollTo({ left: isRtl(state) ? -snapOffset : snapOffset, behavior: 'smooth' });
  }
}

function activeChapterFromScroll(root, state) {
  const area = readerAreaFor(root);
  const sections = [...root.querySelectorAll('.chapter-section')];
  if (!area || !sections.length) {
    return toIndex(state.currentChapter);
  }
  const marker = area.scrollTop + area.clientHeight * 0.25;
  let activeIndex = 0;
  for (const section of sections) {
    if (section.offsetTop - root.offsetTop > marker) {
      break;
    }
    activeIndex = toIndex(section.dataset.chapterIndex);
  }
  return activeIndex;
}

function activeChapterFromPagedOffset(root, state) {
  const panel = pagedPanelFor(root);
  const chapters = panel ? [...panel.querySelectorAll('.paged-chapter')] : [];
  if (!panel || !chapters.length) {
    return toIndex(state.currentChapter);
  }
  const currentOffset = Math.abs(panel.scrollLeft);
  let nearest = chapters[0];
  let distance = Number.POSITIVE_INFINITY;
  for (const chapter of chapters) {
    const chapterOffset = Math.abs(chapter.offsetLeft - panel.offsetLeft);
    const nextDistance = Math.abs(chapterOffset - currentOffset);
    if (nextDistance < distance) {
      nearest = chapter;
      distance = nextDistance;
    }
  }
  return toIndex(nearest.dataset.chapterIndex);
}

function focusChapter(root, area, state) {
  if (!area) {
    return;
  }
  const section = root.querySelector(`#${CHAPTER_PANEL_PREFIX}${toIndex(state.currentChapter)}`);
  if (section) {
    area.scrollTop = Math.max(0, section.offsetTop - root.offsetTop);
  }
}

/**
 * Render `state` into `root`.
 *
 * - divided + scroll: one section, restoring the stored offset (or focusing
 *   the chapter start) and never rendering the rest of the book;
 * - continuous + scroll: every chapter as `.chapter-section`, scrolled to the
 *   active chapter;
 * - paged (RTL or LTR): every chapter inside `.chapter-panel`, scrolled to the
 *   active chapter for continuous books.
 */
function renderInto(root, state, restoreScroll) {
  const area = readerAreaFor(root);
  const continuous = isContinuous(state);
  const paged = isPaged(state);
  const indices = chapterIndices(state);

  applyTraversalClasses(root, state.settings?.traversalMode, state);

  if (!state.chapters.length) {
    root.innerHTML = '';
    const empty = document.createElement('p');
    empty.className = 'reader-unavailable';
    empty.textContent = 'No chapter loaded.';
    root.appendChild(empty);
    return null;
  }

  if (paged) {
    root.innerHTML = `<section class="chapter-panel">${indices
      .map((index) => pagedChapterMarkup(state, index, continuous))
      .join('')}</section>`;
    if (area) {
      area.scrollTop = 0;
    }
    const panel = pagedPanelFor(root);
    if (panel) {
      panel.scrollLeft = 0;
      if (continuous && toIndex(state.currentChapter) > 0) {
        scrollChapterIntoView(root, toIndex(state.currentChapter), state, 'auto');
      }
    }
    return panel;
  }

  root.innerHTML = indices.map((index) => sectionMarkup(state, index, continuous)).join('');
  if (!area) {
    return null;
  }
  area.scrollTop = 0;
  if (continuous) {
    // Continuous scroll: restore the active chapter's position.
    if (toIndex(state.currentChapter) > 0) {
      scrollChapterIntoView(root, toIndex(state.currentChapter), state, 'auto');
    }
    return null;
  }
  // Divided scroll: restore the stored offset, otherwise start at the chapter.
  const stored = Number(restoreScroll);
  if (Number.isFinite(stored) && stored > 0) {
    area.scrollTop = stored;
  } else {
    focusChapter(root, area, state);
  }
  return null;
}

function afterLayoutHandler(options) {
  return typeof options.afterLayout === 'function' ? options.afterLayout : null;
}

function notifyAfterLayout(options, root, state) {
  const afterLayout = afterLayoutHandler(options);
  if (afterLayout) {
    afterLayout(root, state);
  }
}

/**
 * Render the Classic reader. Reusable entry for Classic, Bionic and ROT:
 *
 * - `renderClassicReader(root, options)` re-renders the mounted reader state.
 * - `renderClassicReader(root, state, options)` re-renders `root` using
 *   `state` (the caller keeps ownership of that state object).
 *
 * `options.bodyClass` adds space-separated mode classes;
 * `options.afterLayout(root, state)` runs once the DOM is in place.
 */
export function renderClassicReader(root = null, state = {}, options = undefined) {
  let target = root;
  let config = state;
  if (state && typeof state === 'object' && typeof state.closest === 'function' && !isReaderState(state)) {
    // Called as renderClassicReader(options) with no explicit root.
    config = state;
    target = null;
  }
  target = target || active?.root;
  if (!target) {
    return null;
  }
  const instance = active && active.root === target ? active : null;
  let source = instance?.state || readerState;
  if (isReaderState(state)) {
    source = state;
    config = options;
    if (instance) {
      instance.state = state;
    }
  }
  if (!isReaderState(source)) {
    return null;
  }
  readerState = source;
  config = asObject(config);

  if (typeof config.bodyClass === 'string') {
    for (const name of config.bodyClass.split(/\s+/)) {
      if (name) {
        target.classList.add(name);
      }
    }
  }
  const restoreScroll = instance ? instance.restoreScroll : Number(config.scrollTop) || 0;
  renderInto(target, source, restoreScroll);
  notifyAfterLayout(config, target, source);
  return target;
}

function setChapter(index) {
  const instance = active;
  if (!instance?.state) {
    return;
  }
  const next = clampChapter(index, instance.state.chapters.length);
  if (next === instance.state.currentChapter) {
    return;
  }
  instance.state.currentChapter = next;
  instance.root.dataset.chapterIndex = String(next);
  if (typeof instance.state.onChapterChange === 'function') {
    instance.state.onChapterChange(next);
  }
}

/**
 * Navigate the mounted reader to `index`. Continuous layouts scroll to the
 * section so section IDs and the chapter indicator stay in sync; divided
 * layouts re-render at the chapter, resetting scroll and focusing its start.
 */
export function goToChapter(index, options = {}) {
  const instance = active;
  if (!instance?.state) {
    return false;
  }
  const state = instance.state;
  const next = clampChapter(index, state.chapters.length);
  const changed = next !== state.currentChapter;
  state.currentChapter = next;
  if (changed && options.resetRsvp !== false && state.rsvp) {
    state.rsvp.index = 0;
  }
  if (isContinuous(state)) {
    instance.root.dataset.chapterIndex = String(next);
    scrollChapterIntoView(instance.root, next, state, 'smooth');
  } else {
    instance.restoreScroll = 0;
    renderInto(instance.root, state, 0);
  }
  // Keep the chapter indicator and hosts in sync with programmatic moves.
  if (typeof state.onChapterChange === 'function') {
    state.onChapterChange(next);
  }
  if (changed && typeof options.onChange === 'function') {
    options.onChange(next);
  }
  return next;
}

/** Turn one reader page. Returns false when the reader is not paged. */
export function pageHorizontal(direction) {
  const instance = active;
  const panel = instance ? pagedPanelFor(instance.root) : null;
  const state = instance?.state;
  if (!panel || !state || !isPaged(state)) {
    return false;
  }
  const pageWidth = Math.max(1, panel.clientWidth);
  const maxScroll = Math.max(0, panel.scrollWidth - panel.clientWidth);
  const visualForward = direction === 'right' || direction === 'next';
  const sign = visualForward === !isRtl(state) ? 1 : -1;
  const currentOffset = Math.abs(panel.scrollLeft);
  const nextOffset = Math.max(0, Math.min(maxScroll, currentOffset + sign * pageWidth));
  if (Math.abs(nextOffset - currentOffset) > 2) {
    panel.scrollTo({ left: isRtl(state) ? -nextOffset : nextOffset, behavior: 'smooth' });
    return true;
  }
  if (isContinuous(state)) {
    return true;
  }
  goToChapter(toIndex(state.currentChapter) + sign);
  return true;
}

/* ------------------------------------------------------------------------- */
/* Mount / unmount                                                           */
/* ------------------------------------------------------------------------- */

function createReaderState(options = {}) {
  return {
    mode: typeof options.mode === 'string' ? options.mode : 'classic',
    chapters: [],
    book: asObject(options.book),
    currentChapter: 0,
    chapterFocus: options.chapterFocus === true,
    settings: { chapterMode: 'divided', traversalMode: 'scroll', ...asObject(options.settings) },
    rsvp: { index: 0, ...asObject(options.rsvp) },
    rot: { active: false, intensity: 50, transforms: {}, ...asObject(options.rot) },
    bionic: asObject(options.bionic),
    applyTransform: typeof options.applyTransform === 'function' ? options.applyTransform : null,
    DOMPurify: options.DOMPurify || null,
    sanitizeHTML: typeof options.sanitizeHTML === 'function' ? options.sanitizeHTML : null,
    onChapterChange: typeof options.onChapterChange === 'function' ? options.onChapterChange : null,
  };
}

function stateForMount(chapter, options) {
  if (isReaderState(options)) {
    // The caller owns its reader state object: the mounted reader and its
    // callbacks (chapter changes, settings, highlights) share it.
    options.mode = typeof options.mode === 'string' ? options.mode : 'classic';
    options.settings = { chapterMode: 'divided', traversalMode: 'scroll', ...asObject(options.settings) };
    options.currentChapter = clampChapter(
      options.currentChapter ?? options.chapterIndex,
      options.chapters.length,
    );
    return options;
  }
  const state = createReaderState(options);
  state.chapters = Array.isArray(chapter)
    ? chapter.slice()
    : chapter && typeof chapter === 'object'
      ? [chapter]
      : [];
  state.currentChapter = Array.isArray(chapter)
    ? clampChapter(options.currentChapter, state.chapters.length)
    : 0;
  return state;
}

function ensureStyles() {
  if (!document.getElementById(STYLE_ELEMENT_ID)) {
    const style = document.createElement('style');
    style.id = STYLE_ELEMENT_ID;
    style.textContent = READER_STYLES;
    document.head?.appendChild(style);
  }
}

function bindInstanceEvents(instance) {
  const { root, area } = instance;
  let frame = null;
  const schedule = (callback) => () => {
    if (typeof requestAnimationFrame !== 'function') {
      return;
    }
    if (frame !== null) {
      cancelAnimationFrame(frame);
    }
    frame = requestAnimationFrame(() => {
      frame = null;
      if (active === instance) {
        callback();
      }
    });
  };

  instance.cleanup = [];
  if (area) {
    const onScroll = schedule(() => {
      const state = instance.state;
      if (!state) {
        return;
      }
      if (isPaged(state)) {
        if (isContinuous(state)) {
          setChapter(activeChapterFromPagedOffset(root, state));
        }
        snapPagedPanel(root, state);
      } else {
        setChapter(activeChapterFromScroll(root, state));
      }
      if (typeof instance.options.onScroll === 'function') {
        instance.options.onScroll(root, area, state);
      }
    });
    area.addEventListener('scroll', onScroll, { passive: true });
    instance.cleanup.push(() => area.removeEventListener('scroll', onScroll));

    let touchX = 0;
    let touchY = 0;
    const onTouchStart = (event) => {
      if (event.touches?.length !== 1 || !instance.state || !isPaged(instance.state)) {
        return;
      }
      touchX = event.touches[0].clientX;
      touchY = event.touches[0].clientY;
    };
    const onTouchEnd = (event) => {
      if (!instance.state || !isPaged(instance.state) || !event.changedTouches?.length) {
        return;
      }
      const touch = event.changedTouches[0];
      const dx = touch.clientX - touchX;
      const dy = touch.clientY - touchY;
      if (Math.abs(dx) >= 42 && Math.abs(dx) >= Math.abs(dy) * 1.25) {
        pageHorizontal(dx < 0 ? 'right' : 'left');
      } else {
        snapPagedPanel(root, instance.state);
      }
    };
    area.addEventListener('touchstart', onTouchStart, { passive: true });
    area.addEventListener('touchend', onTouchEnd, { passive: true });
    instance.cleanup.push(() => area.removeEventListener('touchstart', onTouchStart));
    instance.cleanup.push(() => area.removeEventListener('touchend', onTouchEnd));
  }

  if (typeof instance.options.onLinkClick === 'function') {
    const onClick = (event) => {
      const link = event.target?.closest?.('a');
      if (link) {
        instance.options.onLinkClick(link, event, instance.state);
      }
    };
    root.addEventListener('click', onClick);
    instance.cleanup.push(() => root.removeEventListener('click', onClick));
  }

  instance.cleanup.push(() => {
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
  });
}

/**
 * Mount the Classic reader into `container`.
 *
 * `mount(container, chapter, state)` renders `state.chapters` at
 * `state.currentChapter`. Plain options configure the mode: `mode`,
 * `settings`, `book`, `chapterFocus`, `DOMPurify`/`sanitizeHTML`,
 * `applyTransform`, `onChapterChange`, `onScroll`, `onLinkClick`,
 * `afterLayout`, `bodyClass`, and `scrollTop` (the restore offset for divided
 * scroll chapters; defaults to the area's current offset). With no reader
 * state the `chapter` argument itself is rendered.
 */
export function mount(container, chapter, state = {}) {
  const root = typeof container === 'string' ? document.getElementById(container) : container;
  const options = asObject(state);
  if (!root || !hasDOM()) {
    return null;
  }
  if (active) {
    unmount();
  }
  ensureStyles();

  const readerStateForMount = stateForMount(chapter, options);
  const area = readerAreaFor(root);
  const restore = options.scrollTop ?? area?.scrollTop;
  const instance = {
    root,
    area,
    options,
    state: readerStateForMount,
    restoreScroll: Number(restore) || 0,
    pagedPanel: null,
    cleanup: [],
  };
  active = instance;
  readerState = readerStateForMount;
  root.classList.add('mode-classic', `mode-${readerStateForMount.mode}`);
  if (typeof options.bodyClass === 'string') {
    for (const name of options.bodyClass.split(/\s+/)) {
      if (name) {
        root.classList.add(name);
      }
    }
  }
  root.setAttribute('role', 'document');

  renderClassicReader(root, readerStateForMount, options);
  bindInstanceEvents(instance);
  return instance;
}

/**
 * Remove the mounted Classic reader, its listeners, frame and mode classes.
 * Idempotent: repeated calls, or calls with nothing mounted, do nothing.
 */
export function unmount() {
  const instance = active;
  if (!instance) {
    return false;
  }
  active = null;
  readerState = null;
  for (const dispose of instance.cleanup.splice(0)) {
    try {
      dispose();
    } catch (_error) {
      // Detached nodes are safe to skip during teardown.
    }
  }
  for (const name of [...instance.root.classList]) {
    if (name === 'mode-classic' || name.startsWith('mode-') || name === 'bionic') {
      instance.root.classList.remove(name);
    }
  }
  instance.root.classList.remove('horizontal', 'rtl', 'continuous', 'divided');
  instance.root.removeAttribute('role');
  instance.root.removeAttribute('data-chapter-index');
  instance.root.removeAttribute('data-traversal');
  instance.root.innerHTML = '';
  instance.area?.classList.remove('paged');
  return true;
}

export function getMounted() {
  return active;
}

export function getReaderState() {
  return readerState;
}

export { createReaderState, isContinuous, isDivided, isPaged, isRtl, chapterTitle };



