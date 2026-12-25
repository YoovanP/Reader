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

const BOOK_ID_PREFIX = 'user-content-';
const BIONIC_MARKER = 'aria-readrot-bionic-focus';
const PUBLISHER_ID = 'data-readrot-publisher-id';
const PURIFY_CONFIG = {
  USE_PROFILES: { html: true },
  SANITIZE_DOM: true,
  ADD_ATTR: ['xml:lang'],
  // DOMPurify's relative-URL pattern plus the schemes admitted by the
  // reader policy. The final allowlist admits blob URLs only on images.
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|blob):|[^a-z]|[-a-z+.]+(?:[^a-z+.:-]|$))/i,
};
const ID_REFERENCE_ATTRIBUTES = [
  'headers', 'aria-activedescendant', 'aria-controls', 'aria-describedby',
  'aria-details', 'aria-errormessage', 'aria-flowto', 'aria-labelledby', 'aria-owns',
];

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

function parseInertMarkup(markup) {
  const template = document.createElement('template');
  template.innerHTML = markup;
  return template;
}

/** Enforce the shared reader URL and element policy on all sanitizer output. */
export function scrubReaderMarkup(markup, preserveEmphasis = false, restorePublisherIds = false) {
  const prepared = parseInertMarkup(markup);
  for (const element of prepared.content.querySelectorAll('[' + PUBLISHER_ID + ']')) {
    if (restorePublisherIds) element.setAttribute('id', element.getAttribute(PUBLISHER_ID));
    element.removeAttribute(PUBLISHER_ID);
  }
  prepared.content.querySelectorAll('[' + BIONIC_MARKER + ']').forEach((element) => {
    element.removeAttribute(BIONIC_MARKER);
  });
  if (preserveEmphasis) {
    for (const focus of prepared.content.querySelectorAll('strong.bionic-focus')) {
      focus.setAttribute(BIONIC_MARKER, '');
    }
  }

  const safe = parseInertMarkup(sanitizeHTML(prepared.innerHTML));
  for (const image of safe.content.querySelectorAll('img:not([src])')) {
    image.remove();
  }
  for (const focus of safe.content.querySelectorAll('strong[' + BIONIC_MARKER + ']')) {
    focus.removeAttribute(BIONIC_MARKER);
    focus.classList.add('bionic-focus');
  }
  return safe.innerHTML;
}

const BOOK_PATH_BASE = 'https://readrot-book.invalid/';

function bookPath(href, base = BOOK_PATH_BASE) {
  try {
    const url = new URL(href, base);
    return url.href.startsWith(BOOK_PATH_BASE) ? url.pathname : null;
  } catch (_error) {
    return null;
  }
}

function bookFragment(index, fragment) {
  return BOOK_ID_PREFIX + index + '-' + fragment;
}

/**
 * Scope IDs per chapter and use the same names for internal references.
 * Ordinary external links stay equal to the publisher's link.
 */
function scopeChapterAnchors(markup, chapterIndex = 0, chapters = []) {
  const template = parseInertMarkup(markup);
  for (const target of template.content.querySelectorAll('[id]')) {
    target.id = bookFragment(chapterIndex, target.id);
  }
  for (const link of template.content.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href');
    const hash = href.indexOf('#');
    if (hash < 0 || hash === href.length - 1) continue;

    const path = href.slice(0, hash);
    const fragment = href.slice(hash + 1);
    if (!path) {
      link.setAttribute('href', '#' + bookFragment(chapterIndex, fragment));
      continue;
    }

    if (/^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(path)) continue;
    const chapterPath = bookPath(chapters[chapterIndex]?.href || '');
    const base = chapterPath ? BOOK_PATH_BASE + chapterPath.slice(1) : BOOK_PATH_BASE;
    const targetPath = bookPath(path, base);
    if (!targetPath) continue;
    const targetIndex = chapters.findIndex((chapter) => chapter?.href && bookPath(chapter.href) === targetPath);
    if (targetIndex !== -1) {
      link.setAttribute('href', chapters[targetIndex].href + '#' + bookFragment(targetIndex, fragment));
    }
  }
  for (const attribute of ID_REFERENCE_ATTRIBUTES) {
    for (const element of template.content.querySelectorAll('[' + attribute + ']')) {
      const ids = element.getAttribute(attribute).trim();
      if (ids) {
        element.setAttribute(attribute, ids.split(/\s+/).map((id) => bookFragment(chapterIndex, id)).join(' '));
      }
    }
  }
  return template.innerHTML;
}

/** DOMPurify-backed gate. The output must still pass the shared policy. */
export function createSanitizer(purifier) {
  if (typeof purifier?.sanitize !== 'function') {
    return null;
  }
  return (markup) => {
    // Keep publisher IDs inert until the output is validated and namespaced.
    // Values such as "title" collide with DOM properties when left in id.
    const prepared = parseInertMarkup(markup);
    for (const element of prepared.content.querySelectorAll('[' + PUBLISHER_ID + '], [id]')) {
      element.removeAttribute(PUBLISHER_ID);
      if (element.hasAttribute('id')) {
        element.setAttribute(PUBLISHER_ID, element.getAttribute('id'));
        element.removeAttribute('id');
      }
    }
    return purifier.sanitize(prepared.innerHTML, PURIFY_CONFIG);
  };
}

function cleanMarkup(html, options, preserveEmphasis = false) {
  if (typeof html !== 'string' || !html.trim() || !hasDOM()) {
    return '';
  }
  const injectedSanitize = options.sanitizeHTML;
  const sanitize = injectedSanitize ?? createSanitizer(resolveDOMPurify(options));
  if (typeof sanitize !== 'function') {
    return '';
  }
  try {
    const cleaned = sanitize(html);
    return typeof cleaned === 'string'
      ? scrubReaderMarkup(cleaned, preserveEmphasis, !injectedSanitize)
      : '';
  } catch (_error) {
    return '';
  }
}

/** Returns chapter markup safe for insertion, or an empty string on failure. */
export function sanitizeForInsertion(html, options = {}) {
  const opts = asObject(options);
  const safe = cleanMarkup(html, opts);
  return safe ? scopeChapterAnchors(safe, opts.chapterIndex, opts.chapters) : '';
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
 * A transform may return markup or detached nodes. Both forms go through
 * the same sanitizer and reader policy before insertion.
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
  const safe = cleanMarkup(raw, options);
  let body = '';
  if (safe) {
    const transformed = applyModeTransforms(safe, source);
    const markup = transformed.nodes ? serializeNodes(transformed.nodes) : transformed.markup;
    // Transform output must pass the same policy regardless of its type.
    const checked = markup === safe ? safe : cleanMarkup(markup, options, true);
    body = scopeChapterAnchors(checked || safe, chapterIndex, source.chapters);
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

/** Serialize detached nodes in an inert template, including text nodes. */
function serializeNodes(nodes) {
  const holder = document.createElement('template');
  holder.content.append(...(nodes.nodeType ? [nodes] : [...nodes]));
  return holder.innerHTML;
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

function bindInstanceEvents(instance) {
  const { root, area } = instance;
  let frame = null;
  const schedule = (callback) => (target) => {
    if (typeof requestAnimationFrame !== 'function') {
      return;
    }
    if (frame !== null) {
      cancelAnimationFrame(frame);
    }
    frame = requestAnimationFrame(() => {
      frame = null;
      if (active === instance) {
        callback(target);
      }
    });
  };

  instance.cleanup = [];
  const updateScroll = schedule((target) => {
    const state = instance.state;
    if (isPaged(state)) {
      if (target !== pagedPanelFor(root)) return;
      if (isContinuous(state)) setChapter(activeChapterFromPagedOffset(root, state));
      snapPagedPanel(root, state);
    } else {
      if (target !== area) return;
      if (isContinuous(state)) setChapter(activeChapterFromScroll(root, state));
    }
    instance.options.onScroll?.(root, target, state);
  });
  const onPanelScroll = (event) => {
    if (event.target === pagedPanelFor(root)) updateScroll(event.target);
  };
  // Capturing reaches the inner non-bubbling scroll event and survives a
  // chapter change that replaces the panel.
  root.addEventListener('scroll', onPanelScroll, { capture: true, passive: true });
  instance.cleanup.push(() => root.removeEventListener('scroll', onPanelScroll, true));

  if (area) {
    const onAreaScroll = () => {
      if (!isPaged(instance.state)) updateScroll(area);
    };
    area.addEventListener('scroll', onAreaScroll, { passive: true });
    instance.cleanup.push(() => area.removeEventListener('scroll', onAreaScroll));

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
  const readerStateForMount = stateForMount(chapter, options);
  const area = readerAreaFor(root);
  const restore = options.scrollTop ?? area?.scrollTop;
  const instance = {
    root,
    area,
    options,
    state: readerStateForMount,
    restoreScroll: Number(restore) || 0,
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
