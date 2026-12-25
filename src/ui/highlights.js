/**
 * Highlights controller: reader selection popover, highlight list, local
 * Markdown export, and persistence.
 *
 *   init(rootEl, { state, actions }) -> { destroy(), refresh(bookId?) }
 *
 * `state` is the live app state, read at call time:
 *   bookId, bookTitle (or book.title), chapters: [{ title, content, href? }],
 *   currentChapter
 * `actions` is injected by the reader bootstrap:
 *   goToChapter(index)   switch chapters before locating a highlight
 *
 * Storage is injected through `actions.libraryDB`:
 *   listHighlights(bookId), saveHighlight(record), deleteHighlight(id)
 * When it is missing, highlights still render but saving reports that storage
 * is unavailable instead of silently pretending to save.
 *
 * The reader must render chapters inside chapter roots the controller can
 * find: `#chapter-panel-<index>`, `[data-chapter-index="<index>"]`, or
 * `[data-chapter-content="<index>"]`.
 *
 * Anchors are chapter index plus UTF-16 offsets into the chapter's visible
 * text, excluding line breaks and control whitespace, with the quote and short context for re-matching
 * after edits. Quotes, titles, and notes are only ever set as text.
 *
 * Highlights paint as <mark> wrappers around each text portion of the anchor.
 * When the anchor crosses block boundaries (paragraphs, headings, list items)
 * every block's own text is wrapped inside that block; the structure around
 * and between those text portions is never split or duplicated.
 *
 * Every asynchronous continuation (pending loads, saves, retries, timers, and
 * status messages) is guarded by the controller's lifetime and by the book and
 * jump it was started for, so a stale result can never touch a newer book.
 */

const SIDEBAR_ID = 'highlights-sidebar';
const POPOVER_ID = 'highlight-popover';
const STATUS_ID = 'highlights-status';
const HIGHLIGHT_ID_ATTRIBUTE = 'data-highlight-id';

const MARK_CLASS = 'reader-highlight';
const PREVIEW_CLASS = 'reader-highlight-preview';
const FOCUS_CLASS = 'reader-highlight-focus';

const MAX_TEXT_LENGTH = 2000;
/** Selections longer than this cannot be anchored without storing a wrong quote. */
const MAX_QUOTE_LENGTH = MAX_TEXT_LENGTH;
/** Highlight colors the reader can paint; anything else falls back to yellow. */
const HIGHLIGHT_COLORS = new Set(['yellow', 'green', 'blue', 'pink']);
/**
 * Markdown/HTML metacharacters that render literally when backslash-escaped.
 * The backslash comes first so it is escaped before anything else. A run of
 * backticks is escaped as one unit, so a code fence becomes one escaped run
 * instead of separately escaped ticks. Parentheses are left alone: they only
 * matter inside link destinations, which the export never produces.
 */
const MARKDOWN_METACHARACTERS = /`+|[\\*_[\]<>|~&#+-]/g;
/** A quote line with no text of its own: only whitespace and block markers. */
const QUOTE_MARKER_ONLY = /^[\s>#*+-]+$/;
/** Horizontal white space only: line breaks are kept for the line splitters. */
const CONTEXT_LENGTH = 32;
const RESOLVE_ATTEMPTS = 8;
const RESOLVE_INTERVAL_MS = 50;
const EXPORT_REVOKE_DELAY_MS = 1000;
const FOCUS_CLEAR_DELAY_MS = 2000;

const STYLE_ID = 'readrot-highlights-styles';
const STYLES = `
.highlights-toggle-host {
  position: sticky;
  top: 0;
  z-index: 6;
  display: flex;
  justify-content: flex-end;
  padding: 0.65rem 1.25rem 0;
  pointer-events: none;
}
.highlights-toggle-host > button {
  pointer-events: auto;
  min-height: 34px;
  padding: 0.35rem 0.7rem;
  border: 1px solid var(--border, var(--border-color, rgba(127, 127, 127, 0.4)));
  border-radius: var(--radius, 4px);
  background: var(--surface, var(--surface-color, Canvas));
  color: var(--text, var(--text-color, CanvasText));
  font: inherit;
  font-size: 0.85rem;
  line-height: 1.2;
  cursor: pointer;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.18);
}
.highlights-toggle-host > button:hover {
  border-color: var(--accent, var(--accent-base, currentColor));
  color: var(--accent, var(--accent-base, currentColor));
}
.highlight-popover {
  position: fixed;
  z-index: 70;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: min(320px, calc(100vw - 16px));
  padding: 8px;
  border: 1px solid var(--border, var(--border-color, rgba(127, 127, 127, 0.4)));
  border-radius: 8px;
  background: var(--surface, var(--surface-color, Canvas));
  color: var(--text, var(--text-color, CanvasText));
  box-shadow: 0 10px 32px rgba(0, 0, 0, 0.28);
  font: inherit;
  font-size: 0.85rem;
}
.highlight-popover[hidden] { display: none; }
.highlight-popover .highlight-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.highlight-popover button,
.highlights-sidebar button {
  min-height: 32px;
  padding: 4px 10px;
  border: 1px solid var(--border, var(--border-color, rgba(127, 127, 127, 0.4)));
  border-radius: var(--radius, 6px);
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.highlight-popover button:focus-visible,
.highlights-sidebar button:focus-visible,
.highlights-toggle-host > button:focus-visible { outline: 2px solid var(--accent, var(--accent-base, currentColor)); outline-offset: 1px; }
.highlight-popover label { display: flex; flex-direction: column; gap: 4px; }
.highlight-popover select,
.highlight-popover textarea,
.highlights-sidebar textarea {
  font: inherit;
  color: inherit;
  background: transparent;
  border: 1px solid var(--border, var(--border-color, rgba(127, 127, 127, 0.4)));
  border-radius: 6px;
  padding: 4px 6px;
}
mark.reader-highlight { background: var(--highlight-color, rgba(255, 214, 90, 0.45)); color: inherit; border-radius: 2px; }
mark.reader-highlight[data-highlight-color="green"] { --highlight-color: rgba(120, 220, 150, 0.45); }
mark.reader-highlight[data-highlight-color="blue"] { --highlight-color: rgba(120, 180, 255, 0.45); }
mark.reader-highlight[data-highlight-color="pink"] { --highlight-color: rgba(255, 150, 190, 0.45); }
/* Each text portion is its own mark; adjacent portions stay flush. */
mark.reader-highlight + mark.reader-highlight { margin-left: 0; }
mark.reader-highlight-preview { background: rgba(120, 170, 255, 0.4); }
mark.reader-highlight-focus { outline: 2px solid var(--accent, var(--accent-base, currentColor)); outline-offset: 2px; }
.highlights-status { margin: 0; font-size: 0.8rem; opacity: 0.85; }
.highlights-status:empty { display: none; }
.highlights-sidebar {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 65;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(360px, 92vw);
  margin: 0;
  padding: 0.9rem;
  border-left: 1px solid var(--border, var(--border-color, rgba(127, 127, 127, 0.4)));
  background: var(--surface, var(--surface-color, Canvas));
  color: var(--text, var(--text-color, CanvasText));
  box-shadow: -12px 0 36px rgba(0, 0, 0, 0.38);
}
.highlights-sidebar.hidden { display: none; }
.highlights-filters { display: flex; flex-direction: column; gap: 6px; }
.highlights-search {
  width: 100%;
  font: inherit;
  font-size: 0.85rem;
  padding: 0.35rem 0.6rem;
  border: 1px solid var(--border, var(--border-color, rgba(127, 127, 127, 0.4)));
  border-radius: var(--radius, 6px);
  background: transparent;
  color: inherit;
}
.highlights-color-filters { display: flex; flex-wrap: wrap; gap: 4px; }
.highlights-color-filters button { font-size: 0.75rem; min-height: 28px; padding: 2px 8px; }
.highlights-color-filters button[aria-pressed='true'] {
  border-color: var(--accent, var(--accent-base, currentColor));
  color: var(--accent, var(--accent-base, currentColor));
}
.highlights-sidebar-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.highlights-sidebar-header h3 { margin: 0; }
.highlights-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; flex: 1; min-height: 0; overflow-y: auto; }
.highlight-entry { display: flex; flex-direction: column; gap: 2px; padding: 6px; border-radius: 8px; background: rgba(127, 127, 127, 0.08); }
.highlight-entry-body.jump { display: flex; flex-direction: column; gap: 2px; padding: 0; border: 0; background: none; text-align: left; }
.highlight-entry .highlight-quote { white-space: pre-wrap; overflow-wrap: anywhere; }
.highlight-entry .highlight-meta { font-size: 0.75rem; opacity: 0.75; }
.highlight-entry .highlight-note { font-size: 0.8rem; white-space: pre-wrap; overflow-wrap: anywhere; }
.highlight-entry .highlight-entry-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.highlight-empty { margin: 0; font-size: 0.85rem; opacity: 0.8; }
`;

function hasDOM() {
  return typeof document !== 'undefined' && typeof document.createElement === 'function';
}

function normalizeRange(range) {
  return range && !range.collapsed ? range : null;
}

function isTextNode(node) {
  return node?.nodeType === 3 && typeof node.nodeValue === 'string';
}

function integerAtLeastZero(value, fallback = 0) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

export function isTextCharacter(character) {
  return !/[\t\n\r\f\v]/.test(character);
}

export function isWhitespace(character) {
  return /[\t\n\r\f\v ]/.test(character);
}

export function visibleText(node) {
  return (node?.textContent || '').replace(/[\t\n\r\f\v]/g, '');
}

/**
 * Up to `length` visible characters immediately before and after a range,
 * skipping the whitespace-only text nodes around it.
 */
export function surroundingText(text, startOffset, endOffset, length = CONTEXT_LENGTH) {
  const chars = text;
  let prefix = '';
  for (let index = startOffset - 1; index >= 0 && prefix.length < length; index--) {
    if (isTextCharacter(chars[index])) {
      prefix = chars[index] + prefix;
    }
  }
  let suffix = '';
  for (let index = endOffset; index < chars.length && suffix.length < length; index++) {
    if (isTextCharacter(chars[index])) {
      suffix += chars[index];
    }
  }
  return { prefix, suffix };
}

function isHref(href) {
  const value = typeof href === 'string' ? href.trim() : '';
  return value !== '' && value !== '#' && !value.startsWith('#');
}

function chapterIndexOfNode(node) {
  const element = isTextNode(node) ? node.parentNode : node;
  if (!element || typeof element.closest !== 'function') {
    return null;
  }
  const container = element.closest(
    '[data-chapter-index], [data-chapter-content], [id^="chapter-panel-"]',
  );
  if (!container) {
    return null;
  }
  const explicit =
    container.getAttribute('data-chapter-index') ?? container.getAttribute('data-chapter-content');
  if (explicit !== null && Number.isInteger(Number(explicit))) {
    return Number(explicit);
  }
  const id = container.id || '';
  const prefix = 'chapter-panel-';
  return id.startsWith(prefix) && Number.isInteger(Number(id.slice(prefix.length)))
    ? Number(id.slice(prefix.length))
    : null;
}

export function generateHighlightId(now = Date.now(), random = Math.random()) {
  const suffix = Math.floor(random * 0xffffffff)
    .toString(36)
    .padStart(6, '0');
  return `hl-${Number(now).toString(36)}-${suffix}`;
}

/** One line of text: every inline Markdown/HTML metacharacter is escaped. */
function escapeInlineMarkdown(value) {
  return String(value ?? '')
    .trim()
    .replace(MARKDOWN_METACHARACTERS, (character) => `\\${character}`);
}

/**
 * First line of a multi-line value with the blank lines removed, so a field
 * that is written inline after its label can never break out as a new block.
 */
function inlineMarkdown(value) {
  const lines = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => escapeInlineMarkdown(line))
    .filter(Boolean);
  return lines.length ? lines[0].trimStart() : '';
}

/**
 * Quote lines inside a blockquote, one `>` line per quote line whose text is
 * copied literally. Inline markup and HTML are escaped, so a line can never
 * open HTML, an autolink, or a heading. A line with no text of its own (blank,
 * or nothing but block markers) stays a single blank quote line, and a heading
 * or quote marker at the start of a line is pushed off the line start by a
 * blank quote line, so no quoted line can open a block inside the export.
 */
function quoteMarkdownLines(value) {
  const quoted = [];
  String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .forEach((line) => {
      const escaped = escapeInlineMarkdown(line);
      if (!escaped || QUOTE_MARKER_ONLY.test(line)) {
        quoted.push('>');
        return;
      }
      if (/^[#>]/.test(line)) {
        quoted.push('>');
      }
      quoted.push('> ' + escaped);
    });
  return quoted;
}

/**
 * A note as its own paragraph after `**Note:**`: whitespace-only lines become
 * the hard-break marker (a lone backslash), so every line stays inside the
 * paragraph, and escapes keep lines from opening headings, lists, quotes,
 * rules, or HTML.
 */
function noteMarkdownLines(value) {
  const lines = [];
  String(value ?? '')
    .split(String.fromCharCode(10))
    .forEach((line) => {
      const escaped = escapeInlineMarkdown(line);
      lines.push(escaped || String.fromCharCode(92));
    });
  return lines;
}

/** Stable Markdown for a book's highlights, grouped by chapter. */
export function buildMarkdown(records, { title = '', chapters = [] } = {}) {
  const ordered = [...(records || [])].sort(
    (left, right) =>
      integerAtLeastZero(left.chapterIndex) - integerAtLeastZero(right.chapterIndex) ||
      Number(left.startOffset) - Number(right.startOffset) ||
      Number(left.createdAt) - Number(right.createdAt),
  );
  const out = [];
  const heading = inlineMarkdown(title);
  out.push(heading ? '# Highlights: ' + heading : '# Highlights', '');
  if (!ordered.length) {
    out.push('_No highlights yet._');
    return out.join(String.fromCharCode(10)) + String.fromCharCode(10);
  }
  ordered.forEach((record) => {
    const index = integerAtLeastZero(record.chapterIndex);
    const label = inlineMarkdown(chapters[index]?.title) || 'Chapter ' + (index + 1);
    out.push('## ' + label, '');
    quoteMarkdownLines(record.quote).forEach((line) => out.push(line));
    out.push('');
    if (record.note) {
      out.push('**Note:**');
      noteMarkdownLines(record.note).forEach((line) => out.push(line));
      out.push('');
    }
  });
  const text = out.join(String.fromCharCode(10)).trimEnd();
  return text + String.fromCharCode(10);
}

// ------------------------------------------------------------------ init

/**
 * Creates the highlights controller for `rootEl`. Returns `destroy()` and
 * `refresh(bookId?)`. Never throws for missing DOM/state: an inert controller
 * is returned so the reader still boots.
 */
export function init(rootEl, { state = {}, actions = {} } = {}) {
  if (!rootEl || typeof rootEl.querySelectorAll !== 'function' || !hasDOM()) {
    return { destroy() {}, refresh() {} };
  }
  return createController(rootEl, state || {}, actions || {});
}

function createController(rootEl, state, actions) {
  const doc = rootEl.ownerDocument || document;
  const win = doc.defaultView || globalThis;

  let disposed = false;
  let loadToken = 0;
  let highlights = [];
  let loadFailed = false;
  /** Incremented by every chapter jump, so stale jump retries stop early. */
  let jumpToken = 0;
  let popover = null;
  let pending = null;
  let sidebar = null;
  let statusElement = null;
  let styleElement = null;
  let preview = null;
  let focusTimer = null;
  let filterColor = 'all';
  let filterQuery = '';
  const downloadUrls = new Set();
  const removals = [];

  // --------------------------------------------------------------- state

  function bookId() {
    return state.bookId ?? state.book?.libraryId ?? state.book?.id ?? null;
  }

  function chapters() {
    return Array.isArray(state.chapters) ? state.chapters : [];
  }

  function currentChapter() {
    return integerAtLeastZero(state.currentChapter);
  }

  function chapterLabel(index) {
    return String(chapters()[index]?.title || '').trim() || `Chapter ${index + 1}`;
  }

  /**
   * True when this controller is still live for `expectedBookId`. Every async
   * continuation (loads, saves, retries, timers, status messages) checks this
   * before touching state or the DOM, so a result from a previous book can
   * never render into the book that is open now.
   */
  function isCurrent(expectedBookId) {
    return !disposed && bookId() === expectedBookId;
  }

  function library() {
    return actions.libraryDB ?? null;
  }

  function chapterRoot(index) {
    const id = `chapter-panel-${index}`;
    return (
      rootEl.querySelector(`#${id.replace(/[^a-zA-Z0-9_-]/g, '\\$&')}`) ||
      rootEl.querySelector(`[data-chapter-index="${index}"]`) ||
      rootEl.querySelector(`[data-chapter-content="${index}"]`) ||
      (chapters().length === 1
        ? rootEl.querySelector('[data-chapter-content], .chapter-section')
        : null)
    );
  }

  function sortedHighlights() {
    return [...highlights].sort(
      (left, right) =>
        integerAtLeastZero(left.chapterIndex) - integerAtLeastZero(right.chapterIndex) ||
        Number(left.startOffset) - Number(right.startOffset) ||
        Number(left.createdAt) - Number(right.createdAt),
    );
  }

  function highlightById(id) {
    return highlights.find((entry) => entry.id === id) || null;
  }

  // ------------------------------------------------------------ DOM setup

  function ensureStyles() {
    if (styleElement || doc.getElementById(STYLE_ID)) {
      styleElement = styleElement || doc.getElementById(STYLE_ID);
      return;
    }
    styleElement = doc.createElement('style');
    styleElement.id = STYLE_ID;
    styleElement.textContent = STYLES;
    (doc.head || doc.documentElement).appendChild(styleElement);
  }

  function listen(target, type, handler, options) {
    if (!target?.addEventListener) {
      return;
    }
    target.addEventListener(type, handler, options);
    removals.push(() => target.removeEventListener(type, handler, options));
  }

  function focusElement(element) {
    try {
      element?.focus({ preventScroll: true });
    } catch (_error) {
      element?.focus?.();
    }
  }

  function setStatus(message, { assertive = false } = {}) {
    ensureSidebar();
    if (!statusElement) {
      return;
    }
    statusElement.textContent = message || '';
    statusElement.setAttribute('role', assertive ? 'alert' : 'status');
    statusElement.setAttribute('aria-live', assertive ? 'assertive' : 'polite');
  }

  function ensureSidebar() {
    if (sidebar) {
      return sidebar;
    }
    ensureStyles();
    const aside = doc.createElement('aside');
    aside.id = SIDEBAR_ID;
    aside.className = 'highlights-sidebar hidden';
    aside.setAttribute('aria-label', 'Highlights');

    const header = doc.createElement('div');
    header.className = 'highlights-sidebar-header';
    const title = doc.createElement('h3');
    title.textContent = 'Highlights';
    const toggle = doc.createElement('button');
    toggle.type = 'button';
    toggle.dataset.action = 'toggle-highlights';
    toggle.textContent = 'Highlights';
    toggle.setAttribute('aria-controls', SIDEBAR_ID);
    toggle.setAttribute('aria-expanded', 'false');
    header.append(title, toggle);

    const actionsRow = doc.createElement('div');
    actionsRow.className = 'highlight-actions';
    actionsRow.append(
      makeButton('Export Markdown', 'export'),
      makeButton('Close', 'close-highlights'),
    );

    const filters = doc.createElement('div');
    filters.className = 'highlights-filters';
    const searchInput = doc.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'highlights-search';
    searchInput.placeholder = 'Filter highlights...';
    searchInput.setAttribute('aria-label', 'Filter highlights');
    searchInput.addEventListener('input', () => {
      filterQuery = searchInput.value.trim().toLowerCase();
      renderSidebar();
    });
    const colorRow = doc.createElement('div');
    colorRow.className = 'highlights-color-filters';
    colorRow.setAttribute('role', 'group');
    colorRow.setAttribute('aria-label', 'Filter by color');
    for (const color of ['all', 'yellow', 'green', 'blue', 'pink']) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.dataset.filterColor = color;
      btn.textContent = color[0].toUpperCase() + color.slice(1);
      btn.setAttribute('aria-pressed', String(color === filterColor));
      btn.addEventListener('click', () => {
        filterColor = color;
        for (const chip of colorRow.querySelectorAll('button')) {
          chip.setAttribute('aria-pressed', String(chip.dataset.filterColor === filterColor));
        }
        renderSidebar();
      });
      colorRow.append(btn);
    }
    filters.append(searchInput, colorRow);

    const list = doc.createElement('ul');
    list.className = 'highlights-list';

    // The status line is part of the sidebar chrome from the start: status
    // readers always find it, and async continuations have a stable node that
    // teardown removes exactly once.
    statusElement = doc.createElement('p');
    statusElement.id = STATUS_ID;
    statusElement.className = 'highlights-status';
    statusElement.setAttribute('role', 'status');
    statusElement.setAttribute('aria-live', 'polite');

    const host = doc.createElement('div');
    host.className = 'highlights-toggle-host';
    host.append(toggle);

    rootEl.prepend(host);
    rootEl.append(aside);
    aside.append(header, statusElement, actionsRow, filters, list);

    sidebar = { aside, header, actionsRow, filters, list, host, toggle };
    return sidebar;
  }

  function makeButton(label, action) {
    const element = doc.createElement('button');
    element.type = 'button';
    element.dataset.action = action;
    element.textContent = label;
    return element;
  }

  function makeField(datasetKey, value, tagName = 'textarea') {
    const field = doc.createElement(tagName);
    field.dataset.field = datasetKey;
    field.rows = 2;
    field.value = value;
    return field;
  }

  function makeLabel(text, field) {
    const label = doc.createElement('label');
    label.append(doc.createTextNode(text), field);
    return label;
  }

  // -------------------------------------------------------- text anchoring

  /** Maps DOM selection positions to UTF-16 offsets in the text we can paint. */
  function rangeToOffsets(container, range) {
    if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
      return null;
    }
    const quote = range.toString().replace(/[\t\n\r\f\v]/g, '');
    if (!quote.trim()) {
      return null;
    }
    const before = doc.createRange();
    before.setStart(container, 0);
    before.setEnd(range.startContainer, range.startOffset);
    const startOffset = before.toString().replace(/[\t\n\r\f\v]/g, '').length;
    return { startOffset, endOffset: startOffset + quote.length, quote };
  }

  // ------------------------------------------------------------- painting

  function textWalker(node) {
    return doc.createTreeWalker(node, 4, null);
  }

  function textPositions(container) {
    const positions = [];
    const walker = textWalker(container);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (let index = 0; index < node.nodeValue.length; index++) {
        if (isTextCharacter(node.nodeValue[index])) {
          positions.push({ node, index });
        }
      }
    }
    return positions;
  }

  function clearMarks() {
    for (const mark of rootEl.querySelectorAll(`mark.${MARK_CLASS}, mark.${PREVIEW_CLASS}`)) {
      if (mark.isConnected) {
        mark.replaceWith(...mark.childNodes);
      }
    }
    for (const root of rootEl.querySelectorAll(
      '[data-chapter-index], [data-chapter-content], [id^="chapter-panel-"]',
    )) {
      root.normalize();
    }
  }

  /** Nearest ancestor of a text node that is a structural child of `container`. */
  function topChildWithin(container, node) {
    let element = node;
    while (element.parentNode && element.parentNode !== container) {
      element = element.parentNode;
    }
    return element || null;
  }

  /**
   * Splits an anchor into the runs of text that can be wrapped on their own:
   * one run per structural top-level block of the chapter. A selection spanning
   * several paragraphs therefore yields one portion per paragraph, and the
   * block elements themselves (and everything between them) are never touched.
   * Each portion of a `<pre>` also stops at its own line.
   */
  function anchorPortions(container, startOffset, endOffset) {
    const positions = textPositions(container);
    const selected = positions.slice(startOffset, endOffset);
    const portions = [];
    let current = null;
    for (const position of selected) {
      const top = topChildWithin(container, position.node);
      const inPre =
        typeof position.node.parentNode?.closest === 'function'
          ? position.node.parentNode.closest('pre')
          : null;
      const lineStart = inPre && /[\n\r]/.test(position.node.nodeValue.slice(0, position.index));
      if (!current || current.top !== top || lineStart) {
        current = { top, first: position, last: position };
        portions.push(current);
      } else {
        current.last = position;
      }
    }
    return portions.map((portion) => {
      const range = doc.createRange();
      range.setStart(portion.first.node, portion.first.index);
      range.setEnd(portion.last.node, portion.last.index + 1);
      return range;
    });
  }

  let wrapSequence = 0;

  /**
   * Wraps every portion of an anchor in its own <mark>. All wrappers share the
   * same id and a data-wrap-index, so repainting (or removing) can find every
   * piece of one highlight while adjacent/later highlights stay independent.
   */
  function wrapPortions(container, className, id, color, startOffset, endOffset) {
    const ranges = anchorPortions(container, startOffset, endOffset);
    const sequence = wrapSequence++;
    const marks = [];
    for (const range of ranges) {
      try {
        const fragment = range.extractContents();
        const mark = doc.createElement('mark');
        mark.className = className;
        if (id) {
          mark.setAttribute(HIGHLIGHT_ID_ATTRIBUTE, id);
        }
        if (color) {
          mark.setAttribute('data-highlight-color', color);
        }
        mark.dataset.wrapIndex = String(sequence);
        mark.append(fragment);
        range.insertNode(mark);
        marks.push(mark);
      } catch (error) {
        win.console?.warn?.('Could not paint a highlight.', error);
      }
    }
    return marks;
  }

  function paintHighlight(highlight) {
    const index = integerAtLeastZero(highlight.chapterIndex, -1);
    const container = index >= 0 ? chapterRoot(index) : null;
    if (!container) {
      return false;
    }
    const chapter = chapters()[index];
    if (
      isHref(highlight.chapterHref) &&
      isHref(chapter?.href) &&
      highlight.chapterHref !== chapter.href
    ) {
      return false;
    }
    if (!anchorMatches(container, highlight)) {
      return false;
    }
    return (
      wrapPortions(
        container,
        MARK_CLASS,
        highlight.id,
        highlight.color,
        highlight.startOffset,
        highlight.endOffset,
      ).length > 0
    );
  }

  /** The text at the stored offsets must equal the quote and the context. */
  function anchorMatches(container, highlight) {
    const positions = textPositions(container);
    const start = integerAtLeastZero(highlight.startOffset);
    const end = integerAtLeastZero(highlight.endOffset);
    if (end <= start || end > positions.length) {
      return false;
    }
    if (partsOf(positions.slice(start, end)) !== String(highlight.quote || '')) {
      return false;
    }
    return contextMatches(partsOf(positions), start, end, highlight);
  }

  function partsOf(positions) {
    return positions.map((entry) => entry.node.nodeValue[entry.index]).join('');
  }

  function contextMatches(text, startOffset, endOffset, { prefix, suffix }) {
    if (
      prefix &&
      !text.slice(Math.max(0, startOffset - prefix.length), startOffset).endsWith(prefix)
    ) {
      return false;
    }
    if (suffix && !text.slice(endOffset, endOffset + suffix.length).startsWith(suffix)) {
      return false;
    }
    return true;
  }

  function repaint() {
    if (disposed) {
      return;
    }
    clearPreview();
    clearMarks();
    for (const highlight of sortedHighlights()) {
      try {
        paintHighlight(highlight);
      } catch (error) {
        win.console?.warn?.('Could not render a highlight.', error);
      }
    }
  }

  function clearPreview() {
    // `preview` holds the array of <mark> elements returned by wrapPortions().
    for (const mark of preview || []) {
      if (mark.isConnected) {
        mark.replaceWith(...mark.childNodes);
      }
    }
    preview = null;
  }

  // --------------------------------------------------------- selection UX

  function selectionInChapter() {
    const domSelection = win.getSelection?.();
    if (!domSelection || domSelection.rangeCount === 0) {
      return null;
    }
    const range = normalizeRange(domSelection.getRangeAt(0));
    if (!range) {
      return null;
    }
    const index = chapterIndexOfNode(range.commonAncestorContainer);
    if (index === null) {
      return null;
    }
    const container = chapterRoot(index);
    if (
      !container ||
      !container.contains(range.commonAncestorContainer) ||
      !container.contains(range.endContainer)
    ) {
      return null;
    }
    return { range, index, container };
  }

  function captureSelection() {
    const found = selectionInChapter();
    if (!found) {
      return null;
    }
    const offsets = alignedOffsets(found.container, found.range);
    if (!offsets) {
      return null;
    }
    const text = visibleText(found.container);
    const context = surroundingText(text, offsets.startOffset, offsets.endOffset);
    return {
      ...found,
      ...context,
      ...offsets,
      // Longer than MAX_QUOTE_LENGTH: the computed offsets are rejected before
      // a saved quote is ever truncated, so nothing is anchored to wrong text.
      oversized: offsets.quote.length > MAX_QUOTE_LENGTH,
      containerText: text,
      rect:
        typeof found.range.getBoundingClientRect === 'function'
          ? found.range.getBoundingClientRect()
          : null,
    };
  }

  /**
   * Offsets for a selection, verified against the chapter's visible text. The
   * DOM range and the text-node walk normally agree; when they don't (an
   * exotic range, or markup we did not expect), the visible quote is located
   * near the DOM position instead of storing a quote that does not match its
   * own offsets.
   */
  function alignedOffsets(container, range) {
    const offsets = rangeToOffsets(container, range);
    if (!offsets) {
      return null;
    }
    const text = visibleText(container);
    if (
      offsets.endOffset <= text.length &&
      text.slice(offsets.startOffset, offsets.endOffset) === offsets.quote
    ) {
      return offsets;
    }
    let at = text.indexOf(offsets.quote);
    let best = -1;
    while (at !== -1) {
      if (
        best === -1 ||
        Math.abs(at - offsets.startOffset) < Math.abs(best - offsets.startOffset)
      ) {
        best = at;
      }
      at = text.indexOf(offsets.quote, at + 1);
    }
    if (best === -1) {
      return null;
    }
    return { startOffset: best, endOffset: best + offsets.quote.length, quote: offsets.quote };
  }

  function onMouseUp(event) {
    if (disposed || popover?.contains(event.target)) {
      return;
    }
    // Wait for the browser to finish updating the selection.
    (win.setTimeout || setTimeout)(() => {
      // The controller may have been destroyed while waiting.
      if (disposed) {
        return;
      }
      const found = captureSelection();
      if (found) {
        showSelectionPopover(found);
      }
    });
  }

  function onKeyUp(event) {
    if (disposed || (popover && !popover.hidden) || event.key !== 'Shift') {
      return;
    }
    const found = captureSelection();
    if (found) {
      showSelectionPopover(found);
    }
  }

  function onSelectionChange() {
    if (disposed) {
      return;
    }
    if (popover) {
      // Keep the popover while the user reads it; a new selection replaces it.
      const found = captureSelection();
      if (found && !preservedRange()) {
        showSelectionPopover(found);
      }
      return;
    }
    // A browser without mouseup on shadow content still reports selections.
    const found = captureSelection();
    if (found) {
      showSelectionPopover(found);
    }
  }

  function preservedRange() {
    const range = pending?.range;
    return Boolean(range && !range.collapsed && range.startContainer?.isConnected);
  }

  function schedule(delay, callback) {
    if (typeof win.setTimeout === 'function') {
      win.setTimeout(callback, delay);
    } else {
      callback();
    }
  }

  // -------------------------------------------------------------- popover

  function ensurePopover() {
    if (popover) {
      return popover;
    }
    ensureStyles();
    popover = doc.createElement('div');
    popover.id = POPOVER_ID;
    popover.className = 'highlight-popover';
    popover.setAttribute('role', 'dialog');
    popover.hidden = true;
    popover.addEventListener('click', onPopoverClick);
    popover.addEventListener('keydown', onPopoverKeyDown);
    (doc.body || rootEl).appendChild(popover);
    return popover;
  }

  function openPopover(label) {
    const element = ensurePopover();
    element.setAttribute('aria-label', label);
    element.hidden = false;
    return element;
  }

  function closePopover({ restoreFocus = false } = {}) {
    if (!popover) {
      return;
    }
    popover.hidden = true;
    popover.replaceChildren();
    if (restoreFocus) {
      focusElement(chapterRoot(currentChapter()));
    }
  }

  function positionPopover(rect) {
    if (!popover) {
      return;
    }
    const viewportWidth = Number(win.innerWidth) || 0;
    const viewportHeight = Number(win.innerHeight) || 0;
    const width = Number(popover.offsetWidth) || 0;
    const height = Number(popover.offsetHeight) || 0;
    const center = Number(rect?.left) + (Number(rect?.width) || 0) / 2;
    const below = (Number(rect?.bottom) || 0) + 8;
    const above = (Number(rect?.top) || 0) - height - 8;
    const top = viewportHeight && below + height > viewportHeight - 8 ? Math.max(8, above) : below;
    const left = Math.max(
      8,
      Math.min(Math.max(8, viewportWidth - width - 8), (Number(center) || 0) - width / 2),
    );
    popover.style.top = `${Math.round(top)}px`;
    popover.style.left = `${Math.round(Number.isFinite(left) ? left : 8)}px`;
  }

  function showSelectionPopover(found) {
    const element = openPopover('Highlight selection');
    const actions = doc.createElement('div');
    actions.className = 'highlight-actions';

    const colors = doc.createElement('select');
    colors.dataset.field = 'color';
    colors.setAttribute('aria-label', 'Highlight color');
    for (const [value, label] of [
      ['yellow', 'Yellow'],
      ['green', 'Green'],
      ['blue', 'Blue'],
      ['pink', 'Pink'],
    ]) {
      const option = doc.createElement('option');
      option.value = value;
      option.textContent = label;
      colors.append(option);
    }

    actions.append(
      makeButton('Highlight', 'save'),
      makeButton('Copy', 'copy'),
      makeButton('Cancel', 'cancel'),
    );
    const label = makeLabel('Color', colors);
    element.replaceChildren(actions, label);
    // An overlong selection can be copied but not anchored.
    actions.querySelector('button[data-action="save"]').disabled = Boolean(found.oversized);

    pending = {
      mode: 'select',
      range: found.range.cloneRange(),
      chapterIndex: found.index,
      startOffset: found.startOffset,
      endOffset: found.endOffset,
      quote: found.quote,
      prefix: found.prefix,
      suffix: found.suffix,
      containerText: found.containerText,
      oversized: Boolean(found.oversized),
      rect: found.rect,
      note: '',
    };
    clearPreview();
    try {
      preview = wrapPortions(
        found.container,
        PREVIEW_CLASS,
        null,
        null,
        found.startOffset,
        found.endOffset,
      );
    } catch (_error) {
      preview = null;
    }
    positionPopover(found.rect);
    focusElement(actions.querySelector('button[data-action="save"]'));
  }

  function showHighlightPopover(mark) {
    const highlight = highlightById(mark.getAttribute(HIGHLIGHT_ID_ATTRIBUTE));
    if (!highlight) {
      return;
    }
    const element = openPopover('Highlight');
    pending = { mode: 'existing', id: highlight.id, rect: mark.getBoundingClientRect?.() };
    const actions = doc.createElement('div');
    actions.className = 'highlight-actions';
    actions.append(
      makeButton('Add note', 'note'),
      makeButton('Remove', 'remove'),
      makeButton('Cancel', 'cancel'),
    );
    element.replaceChildren(actions);
    positionPopover(pending.rect);
    focusElement(actions.querySelector('button'));
  }

  function showNoteEditor() {
    const highlight = pending?.id ? highlightById(pending.id) : null;
    if (!highlight || !popover) {
      return;
    }
    const field = makeField('note', highlight.note || '');
    const actions = doc.createElement('div');
    actions.className = 'highlight-actions';
    actions.append(makeButton('Save note', 'save-note'), makeButton('Cancel', 'cancel'));
    popover.setAttribute('aria-label', 'Highlight note');
    popover.replaceChildren(makeLabel('Note', field), actions);
    pending.mode = 'note';
    focusElement(field);
  }

  function restorePreservedSelection() {
    const range = pending?.range;
    if (!range || range.collapsed || !range.startContainer?.isConnected) {
      return false;
    }
    const domSelection = win.getSelection?.();
    if (!domSelection) {
      return false;
    }
    domSelection.removeAllRanges();
    domSelection.addRange(range);
    return true;
  }

  function onPopoverKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelPopover();
      return;
    }
    // Moving focus into the popover must not collapse the selection that is
    // being highlighted: restore it after the focus change.
    if (pending?.mode === 'select') {
      schedule(0, restorePreservedSelection);
    }
    if (
      event.key === 'Enter' &&
      event.target?.localName === 'textarea' &&
      (event.ctrlKey || event.metaKey)
    ) {
      event.preventDefault();
      onPopoverClick({ target: popover?.querySelector('button[data-action="save-note"]') });
    }
  }

  function onPopoverClick(event) {
    const button = event?.target?.closest?.('button[data-action]');
    if (!button || disposed) {
      return;
    }
    event.preventDefault();
    const action = button.dataset.action;
    if (action === 'save') {
      saveFromPopover(event);
    } else if (action === 'copy') {
      copySelection();
    } else if (action === 'cancel') {
      cancelPopover();
    } else if (action === 'note') {
      showNoteEditor();
    } else if (action === 'remove') {
      removeHighlight(pending?.id);
    } else if (action === 'save-note') {
      saveNoteFromPopover();
    }
  }

  function cancelPopover() {
    closePopover();
    clearPreview();
    clearMarks();
    repaint();
    pending = null;
  }

  async function copySelection() {
    const text = pending?.quote || '';
    const owner = bookId();
    try {
      if (!globalThis.navigator?.clipboard?.writeText) {
        throw new Error('Clipboard is unavailable.');
      }
      await globalThis.navigator.clipboard.writeText(text);
      if (isCurrent(owner)) {
        setStatus('Copied the selection.');
      }
    } catch (_error) {
      if (isCurrent(owner)) {
        setStatus('Copy is unavailable in this browser. Select the text and press Ctrl+C.', {
          assertive: true,
        });
      }
    }
    cancelPopover();
    win.getSelection?.()?.removeAllRanges();
  }

  async function saveFromPopover(event) {
    if (!pending || pending.mode !== 'select') {
      return;
    }
    if (pending.oversized) {
      setStatus(
        `That selection is too long to highlight (limit ${MAX_QUOTE_LENGTH} characters). Shorten it and try again.`,
        { assertive: true },
      );
      return;
    }
    if (event) {
      restorePreservedSelection();
    }
    const context = pending;
    const color = popover?.querySelector('[data-field="color"]')?.value;
    const selectionState = win.getSelection?.();
    closePopover();
    clearPreview();
    clearMarks();
    if (selectionState) {
      try {
        selectionState.removeAllRanges();
      } catch (_error) {
        // A detached selection is already cleared by the reader re-render.
      }
    }
    pending = null;
    await addHighlight({
      chapterIndex: context.chapterIndex,
      startOffset: context.startOffset,
      endOffset: context.endOffset,
      quote: context.quote,
      prefix: context.prefix,
      suffix: context.suffix,
      containerText: context.containerText,
      chapterHref: chapterHref(context.chapterIndex),
      note: context.note,
      color,
    });
  }

  async function saveNoteFromPopover() {
    const id = pending?.id;
    const note = popover?.querySelector('[data-field="note"]')?.value || '';
    closePopover();
    const updated = await updateHighlightNote(id, note);
    if (updated && isCurrent(bookId())) {
      pending = null;
    }
  }

  /**
   * Dismisses an open popover and the preview it was drawn with. Called on
   * pointerdown, before the browser updates the selection, so the selection
   * that mouseup reports for the *new* gesture is not mistaken for the one
   * the popover was about.
   */
  function dismissPopover() {
    pending = null;
    closePopover();
    clearPreview();
    clearMarks();
    repaint();
  }

  function onDocumentPointerDown(event) {
    if (!popover || popover.hidden) {
      return;
    }
    if (!popover.contains(event.target)) {
      dismissPopover();
    }
  }

  function onContentClick(event) {
    if (popover?.contains(event.target)) {
      return;
    }
    const mark = event.target?.closest?.(`mark.${MARK_CLASS}`);
    if (mark && chapterIndexOfNode(mark) !== null) {
      // A selection still around the click would be re-captured by the next
      // selectionchange; collapse it into the clicked text instead.
      const domSelection = win.getSelection?.();
      if (domSelection && domSelection.rangeCount > 0 && mark.contains(domSelection.anchorNode)) {
        try {
          domSelection.collapse(domSelection.anchorNode, domSelection.anchorOffset);
        } catch (_error) {
          // A detached selection needs no cleanup.
        }
      }
      showHighlightPopover(mark);
    }
  }

  // ---------------------------------------------------------- persistence

  function requireStorage() {
    const db = library();
    if (!db || typeof db.saveHighlight !== 'function') {
      setStatus('Saving highlights needs library storage, which is unavailable in this browser.', {
        assertive: true,
      });
      return null;
    }
    return db;
  }

  function validateRecord(record) {
    const problems = [];
    if (!record || typeof record !== 'object') {
      problems.push('record must be an object');
      return problems;
    }
    if (typeof record.id !== 'string' || !record.id.trim()) {
      problems.push('id must be a non-empty string');
    }
    if (!record.bookId) {
      problems.push('bookId is required');
    }
    if (!Number.isInteger(record.chapterIndex) || record.chapterIndex < 0) {
      problems.push('chapterIndex must be a non-negative integer');
    }
    if (!Number.isInteger(record.startOffset) || record.startOffset < 0) {
      problems.push('startOffset must be a non-negative integer');
    }
    if (!Number.isInteger(record.endOffset) || record.endOffset <= record.startOffset) {
      problems.push('endOffset must be greater than startOffset');
    }
    if (typeof record.quote !== 'string' || !record.quote.trim()) {
      problems.push('quote must be a non-empty string');
    }
    return problems;
  }

  function normalizeStored(record) {
    if (!record || typeof record !== 'object' || typeof record.id !== 'string') {
      return null;
    }
    const startOffset = integerAtLeastZero(record.startOffset, null);
    const endOffset = integerAtLeastZero(record.endOffset, null);
    if (startOffset === null || endOffset === null || endOffset <= startOffset) {
      return null;
    }
    return {
      id: record.id,
      bookId: record.bookId,
      chapterIndex: integerAtLeastZero(record.chapterIndex),
      startOffset,
      endOffset,
      quote: typeof record.quote === 'string' ? record.quote : '',
      prefix: typeof record.prefix === 'string' ? record.prefix : '',
      suffix: typeof record.suffix === 'string' ? record.suffix : '',
      chapterHref: typeof record.chapterHref === 'string' ? record.chapterHref : undefined,
      note: typeof record.note === 'string' ? record.note : '',
      color: HIGHLIGHT_COLORS.has(record.color) ? record.color : 'yellow',
      createdAt: Number.isFinite(Number(record.createdAt)) ? Number(record.createdAt) : 0,
    };
  }

  async function loadHighlights() {
    const token = ++loadToken;
    const id = bookId();
    highlights = [];
    loadFailed = false;
    repaint();
    renderSidebar();
    const db = library();
    if (!id || typeof db?.listHighlights !== 'function') {
      return;
    }
    try {
      const records = await db.listHighlights(id);
      if (disposed || token !== loadToken || bookId() !== id) {
        return;
      }
      const seen = new Set();
      highlights = (Array.isArray(records) ? records : [])
        .map(normalizeStored)
        .filter(
          (record) => record && record.bookId === id && !seen.has(record.id) && seen.add(record.id),
        );
      repaint();
      renderSidebar();
    } catch (_error) {
      if (disposed || token !== loadToken) {
        return;
      }
      loadFailed = true;
      setStatus('Highlights could not be loaded. You can keep reading; try reloading the page.', {
        assertive: true,
      });
      renderSidebar();
    }
  }

  async function addHighlight(anchor) {
    const owner = bookId();
    if (!owner) {
      setStatus('Save this book to your library before adding highlights.', { assertive: true });
      return null;
    }
    const quote = String(anchor.quote || '');
    if (quote.length > MAX_QUOTE_LENGTH) {
      // Never store a truncated quote: it would not match its own offsets.
      setStatus(
        `That selection is too long to highlight (limit ${MAX_QUOTE_LENGTH} characters). Shorten it and try again.`,
        { assertive: true },
      );
      return null;
    }
    const db = requireStorage();
    if (!db) {
      return null;
    }
    const chapter = chapters()[anchor.chapterIndex];
    const record = {
      id: generateHighlightId(),
      bookId: owner,
      chapterIndex: anchor.chapterIndex,
      startOffset: anchor.startOffset,
      endOffset: anchor.endOffset,
      quote,
      createdAt: Date.now(),
      note: String(anchor.note || '').slice(0, MAX_TEXT_LENGTH),
      color: HIGHLIGHT_COLORS.has(anchor.color) ? anchor.color : 'yellow',
    };
    if (isHref(chapter?.href) && chapter.href === anchor.chapterHref) {
      record.chapterHref = chapter.href;
    }
    if (anchor.prefix) {
      record.prefix = anchor.prefix.slice(-CONTEXT_LENGTH);
    }
    if (anchor.suffix) {
      record.suffix = anchor.suffix.slice(0, CONTEXT_LENGTH);
    }
    // Only anchor what actually rendered: the stored quote, offsets, and
    // context must describe the same visible text.
    if (!anchoredInRenderedText(record, chapter, anchor.containerText)) {
      setStatus(
        'The highlight could not be saved because the text changed while it was selected. Select it again.',
        { assertive: true },
      );
      return null;
    }
    const problems = validateRecord(record);
    if (problems.length) {
      setStatus(`The highlight could not be saved: ${problems.join(', ')}.`, { assertive: true });
      return null;
    }
    try {
      await db.saveHighlight({ ...record });
    } catch (_error) {
      if (isCurrent(owner)) {
        setStatus(
          'The highlight could not be saved. Check your browser storage settings and try again.',
          { assertive: true },
        );
      }
      return null;
    }
    if (!isCurrent(owner)) {
      return record;
    }
    highlights = highlights.filter((entry) => entry.id !== record.id).concat(record);
    repaint();
    renderSidebar();
    setStatus('Highlight saved.');
    return record;
  }

  function chapterHref(index) {
    const href = chapters()[index]?.href;
    return isHref(href) ? href : undefined;
  }

  function anchoredInRenderedText(record, chapter, capturedText) {
    const container = chapterRoot(record.chapterIndex);
    if (!container) {
      return false;
    }
    const rendered = textPositions(container);
    if (record.endOffset > rendered.length) {
      return false;
    }
    if (partsOf(rendered.slice(record.startOffset, record.endOffset)) !== record.quote) {
      return false;
    }
    // A chapter that now has a different href is a different document, even if
    // its text happens to match.
    if (
      isHref(record.chapterHref) &&
      isHref(chapter?.href) &&
      record.chapterHref !== chapter.href
    ) {
      return false;
    }
    // The prefix/suffix were taken from the text as it was before our own
    // preview wrappers, so check them against that text, not the live DOM.
    return (
      capturedText === undefined ||
      (capturedText.slice(0, record.startOffset).endsWith(record.prefix || '') &&
        capturedText.slice(record.endOffset).startsWith(record.suffix || ''))
    );
  }

  async function removeHighlight(id) {
    const highlight = highlightById(id);
    if (!highlight) {
      return false;
    }
    const owner = bookId();
    const db = library();
    if (typeof db?.deleteHighlight !== 'function') {
      setStatus(
        'Removing highlights needs library storage, which is unavailable in this browser.',
        { assertive: true },
      );
      return false;
    }
    try {
      await db.deleteHighlight(highlight.id);
    } catch (_error) {
      if (isCurrent(owner)) {
        setStatus('The highlight could not be removed. Try again.', { assertive: true });
      }
      return false;
    }
    if (!isCurrent(owner)) {
      return true;
    }
    highlights = highlights.filter((entry) => entry.id !== highlight.id);
    if (pending?.id === highlight.id) {
      pending = null;
      closePopover();
    }
    repaint();
    renderSidebar();
    setStatus('Highlight removed.');
    return true;
  }

  async function updateHighlightNote(id, note) {
    const highlight = highlightById(id);
    if (!highlight) {
      return null;
    }
    const owner = bookId();
    const db = requireStorage();
    if (!db) {
      return null;
    }
    const updated = { ...highlight, note: String(note || '').slice(0, MAX_TEXT_LENGTH) };
    const problems = validateRecord(updated);
    if (problems.length) {
      setStatus(`The note could not be saved: ${problems.join(', ')}.`, { assertive: true });
      return null;
    }
    try {
      await db.saveHighlight({ ...updated });
    } catch (_error) {
      if (isCurrent(owner)) {
        setStatus('The note could not be saved. Try again.', { assertive: true });
      }
      return null;
    }
    if (!isCurrent(owner)) {
      return updated;
    }
    highlights = highlights.map((entry) => (entry.id === id ? updated : entry));
    if (pending?.id === id) {
      pending = null;
    }
    renderSidebar();
    setStatus('Note saved.');
    return updated;
  }

  // --------------------------------------------------------------- sidebar

  /** Opens or closes the list. `force` must be a boolean; callers pass events. */
  function toggleSidebar(force) {
    const element = ensureSidebar();
    const open = typeof force === 'boolean' ? force : element.aside.classList.contains('hidden');
    element.aside.classList.toggle('hidden', !open);
    element.toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      renderSidebar();
    }
  }

  function renderSidebar() {
    if (!sidebar) {
      return;
    }
    const { list, actionsRow } = sidebar;
    list.replaceChildren();
    const exportButton = actionsRow.querySelector('[data-action="export"]');
    const ordered = sortedHighlights();
    if (exportButton) {
      exportButton.disabled = ordered.length === 0;
    }
    const visible = ordered.filter((h) => {
      if (filterColor !== 'all' && (h.color || 'yellow') !== filterColor) return false;
      if (filterQuery) {
        const hay = `${h.quote || ''} ${h.note || ''}`.toLowerCase();
        if (!hay.includes(filterQuery)) return false;
      }
      return true;
    });
    if (!visible.length) {
      const empty = doc.createElement('li');
      empty.className = 'highlight-empty';
      empty.textContent = loadFailed
        ? 'Highlights could not be loaded.'
        : ordered.length
          ? 'No highlights match this filter.'
          : 'No highlights yet. Select text in the reader to add one.';
      list.append(empty);
      return;
    }
    for (const highlight of visible) {
      const item = doc.createElement('li');
      item.className = 'highlight-entry';
      item.dataset.highlightId = highlight.id;

      const jump = doc.createElement('button');
      jump.type = 'button';
      jump.className = 'highlight-entry-body jump';
      jump.dataset.action = 'jump';
      const quote = doc.createElement('span');
      quote.className = 'highlight-quote';
      const flat = String(highlight.quote || '')
        .replace(/\s+/g, ' ')
        .trim();
      quote.textContent = flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
      jump.setAttribute(
        'aria-label',
        `Go to highlight in ${chapterLabel(highlight.chapterIndex)}: ${quote.textContent}`,
      );
      const meta = doc.createElement('span');
      meta.className = 'highlight-meta';
      meta.textContent = chapterLabel(highlight.chapterIndex);
      jump.append(quote, meta);
      item.append(jump);

      if (highlight.note) {
        const note = doc.createElement('span');
        note.className = 'highlight-note';
        note.textContent = highlight.note;
        item.append(note);
      }

      const actions = doc.createElement('div');
      actions.className = 'highlight-entry-actions';
      actions.append(
        makeButton(highlight.note ? 'Edit note' : 'Add note', 'note-entry'),
        makeButton('Remove', 'delete-entry'),
      );
      item.append(actions);
      list.append(item);
    }
  }

  function onSidebarClick(event) {
    const button = event?.target?.closest?.('button[data-action]');
    if (!button || disposed) {
      return;
    }
    const action = button.dataset.action;
    const item = button.closest('[data-highlight-id]');
    const id = item?.dataset.highlightId;
    if (action === 'toggle-highlights') {
      toggleSidebar();
    } else if (action === 'close-highlights') {
      toggleSidebar(false);
    } else if (action === 'export') {
      exportMarkdown();
    } else if (action === 'jump' && id) {
      jumpToHighlight(id);
    } else if (action === 'delete-entry' && id) {
      removeHighlight(id);
    } else if (action === 'note-entry' && id) {
      showEntryNoteEditor(item, id);
    }
  }

  function showEntryNoteEditor(item, id) {
    if (!item || item.querySelector('textarea[data-field="note"]')) {
      return;
    }
    const highlight = highlightById(id);
    if (!highlight) {
      return;
    }
    const field = makeField('note', highlight.note || '');
    const actions = doc.createElement('div');
    actions.className = 'highlight-entry-actions';
    actions.append(
      makeButton('Save note', 'save-entry-note'),
      makeButton('Cancel', 'cancel-entry-note'),
    );
    actions.querySelector('[data-action="save-entry-note"]').addEventListener('click', async () => {
      await updateHighlightNote(id, field.value);
    });
    actions.querySelector('[data-action="cancel-entry-note"]').addEventListener('click', () => {
      label.remove();
      actions.remove();
    });
    const label = makeLabel('Note', field);
    item.append(label, actions);
    focusElement(field);
  }

  // ------------------------------------------------------------- navigation

  function scrollIntoView(element) {
    if (!element || typeof element.scrollIntoView !== 'function') {
      return;
    }
    // Smooth scrolling can be cancelled mid-flight; fall back to an instant
    // jump so the target is always actually revealed.
    try {
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
    } catch (error) {
      try {
        element.scrollIntoView();
      } catch (_fallbackError) {
        win.console?.warn?.('Could not scroll to the highlight.', error);
      }
    }
  }

  function flash(element) {
    if (!element || !element.classList) {
      return;
    }
    element.classList.add(FOCUS_CLASS);
    scrollIntoView(element);
    if (focusTimer !== null && typeof win.clearTimeout === 'function') {
      win.clearTimeout(focusTimer);
    }
    if (typeof win.setTimeout === 'function') {
      focusTimer = win.setTimeout(() => {
        focusTimer = null;
        // destroy() clears the timer; a detached element is skipped anyway.
        if (!disposed) {
          element.classList.remove(FOCUS_CLASS);
        }
      }, FOCUS_CLEAR_DELAY_MS);
    }
  }

  /**
   * Finds the stored anchor, or the same quote elsewhere if the text moved.
   * A match at the stored offsets also needs its stored context when another
   * identical quote exists, so a duplicated quote never silently jumps to the
   * wrong copy.
   */
  function locate(highlight, container) {
    const positions = textPositions(container);
    const quote = String(highlight.quote || '');
    if (!quote) {
      return null;
    }
    const start = integerAtLeastZero(highlight.startOffset);
    const text = partsOf(positions);
    const candidates = [];
    for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
      candidates.push(at);
    }
    const fits = candidates.filter((at) => contextMatches(text, at, at + quote.length, highlight));
    const atStored = text.slice(start, start + quote.length) === quote ? start : -1;
    if (atStored !== -1 && (candidates.length <= 1 || fits.includes(atStored))) {
      return { start: atStored, end: atStored + quote.length, exact: true };
    }
    // The stored offsets no longer hold the quote: prefer the copy whose
    // context still agrees, and only fall back to the closest match when the
    // quote is unique. A duplicated quote without context is never guessed.
    const best = fits.length ? fits : atStored === -1 && candidates.length === 1 ? candidates : [];
    if (!best.length) {
      return null;
    }
    const chosen = best.reduce((closest, at) =>
      Math.abs(at - start) < Math.abs(closest - start) ? at : closest,
    );
    return { start: chosen, end: chosen + quote.length, exact: chosen === start };
  }

  async function jumpToHighlight(id) {
    const highlight = highlightById(id);
    if (!highlight) {
      return false;
    }
    const owner = bookId();
    const index = integerAtLeastZero(highlight.chapterIndex, -1);
    if (index < 0 || index >= chapters().length) {
      setStatus('That highlight points to a chapter this book no longer has.', { assertive: true });
      return false;
    }
    const token = ++jumpToken;
    const current = () => isCurrent(owner) && token === jumpToken;
    const label = chapterLabel(index);
    closePopover();
    win.getSelection?.()?.removeAllRanges();
    pending = null;
    if (index !== currentChapter()) {
      if (typeof actions.goToChapter !== 'function') {
        setStatus('The reader cannot open that chapter.', { assertive: true });
        return false;
      }
      try {
        await Promise.resolve(actions.goToChapter(index));
      } catch (_error) {
        if (current()) {
          setStatus('The reader could not open that chapter.', { assertive: true });
        }
        return false;
      }
      if (!current()) {
        return false;
      }
    }

    return new Promise((resolve) => {
      const attempt = (remaining) => {
        // The book changed, the controller was destroyed, or a newer jump
        // started: stop without touching status or the reader.
        if (!current()) {
          resolve(false);
          return;
        }
        const container = chapterRoot(index);
        const location = container ? locate(highlight, container) : null;
        if (location) {
          if (
            !location.exact &&
            anchoredInRenderedText(
              { ...highlight, startOffset: location.start, endOffset: location.end },
              chapters()[index],
            )
          ) {
            // The stored anchor no longer matches the text, so repainting skips
            // this highlight. Paint it where it was found so the reader can see
            // what is being jumped to.
            try {
              wrapPortions(
                container,
                MARK_CLASS,
                highlight.id,
                highlight.color,
                location.start,
                location.end,
              );
            } catch (error) {
              win.console?.warn?.('Could not paint the relocated highlight.', error);
            }
          }
          const marks = [
            ...rootEl.querySelectorAll(
              `mark.${MARK_CLASS}[${HIGHLIGHT_ID_ATTRIBUTE}="${cssAttributeValue(highlight.id)}"]`,
            ),
          ];
          flash(marks[0] || container);
          setStatus(
            location.exact ? '' : 'The chapter changed, so the highlight was located by its text.',
            {
              assertive: !location.exact,
            },
          );
          resolve(true);
          return;
        }
        if (remaining <= 0) {
          setStatus(
            `The highlighted text is no longer in ${label}. Its note is still in the list.`,
            {
              assertive: true,
            },
          );
          resolve(false);
          return;
        }
        schedule(RESOLVE_INTERVAL_MS, () => attempt(remaining - 1));
      };
      attempt(RESOLVE_ATTEMPTS);
    });
  }

  function cssAttributeValue(value) {
    return typeof globalThis.CSS?.escape === 'function'
      ? globalThis.CSS.escape(String(value))
      : String(value).replace(/["\\]/g, '\\$&');
  }

  // ---------------------------------------------------------------- export

  function exportMarkdown() {
    const ordered = sortedHighlights();
    const title = String(state.bookTitle || state.book?.title || state.book?.name || '').trim();
    const markdown = buildMarkdown(ordered, {
      title,
      chapters: chapters(),
    });
    if (typeof win.Blob !== 'function' || typeof win.URL?.createObjectURL !== 'function') {
      setStatus('Markdown export is unavailable in this browser.', { assertive: true });
      return null;
    }
    const blob = new win.Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = win.URL.createObjectURL(blob);
    downloadUrls.add(url);
    const link = doc.createElement('a');
    link.href = url;
    link.download = `${safeFileName(title || 'highlights')} highlights.md`;
    link.rel = 'noopener';
    link.hidden = true;
    (doc.body || rootEl).appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
    }
    // The download reads the Blob URL asynchronously; revoke it afterwards.
    schedule(EXPORT_REVOKE_DELAY_MS, () => releaseDownload(url));
    setStatus('Markdown highlights exported.');
    return { markdown, blob, url };
  }

  function releaseDownload(url) {
    if (!downloadUrls.delete(url)) return;
    try {
      win.URL.revokeObjectURL(url);
    } catch (_error) {
      // Best effort in browsers with restricted URL APIs.
    }
  }

  function safeFileName(value) {
    // Control characters are stripped so the download name is always valid.
    // eslint-disable-next-line no-control-regex
    const invalid = /[\\/:*?"<>|\x00-\x1f]+/g;
    return (
      String(value || 'book')
        .replace(invalid, '-')
        .replace(/\s+/g, ' ')
        .trim() || 'book'
    );
  }

  // ---------------------------------------------------------------- wiring

  ensureStyles();
  ensureSidebar();
  // The reader replaces its chapter markup on every render, so every listener
  // lives on the reader root or the document and never on chapter content.
  listen(rootEl, 'mouseup', onMouseUp);
  listen(rootEl, 'keyup', onKeyUp);
  listen(rootEl, 'click', onContentClick);
  // Bubbles from both the sidebar and the toggle button, which is a sibling of
  // the sidebar inside the reader root.
  listen(rootEl, 'click', onSidebarClick);
  listen(doc, 'selectionchange', onSelectionChange);
  listen(doc, 'mousedown', onDocumentPointerDown, true);

  loadHighlights();

  return {
    refresh(nextBookId) {
      if (disposed) {
        return;
      }
      closePopover();
      pending = null;
      clearPreview();
      if (nextBookId !== undefined && nextBookId !== bookId()) {
        // The book changed: any jump still retrying belongs to the previous
        // book. A refresh that only re-renders the current book (for example
        // after the reader swapped chapter markup mid-jump) must not cancel a
        // jump that is still resolving.
        jumpToken++;
      }
      if (nextBookId !== undefined) {
        state.bookId = nextBookId;
      }
      loadHighlights();
    },
    destroy() {
      if (disposed) {
        return;
      }
      disposed = true;
      loadToken++;
      jumpToken++;
      for (const remove of removals.splice(0)) {
        remove();
      }
      if (focusTimer !== null && typeof win.clearTimeout === 'function') {
        win.clearTimeout(focusTimer);
        focusTimer = null;
      }
      downloadUrls.forEach(releaseDownload);
      clearPreview();
      clearMarks();
      for (const root of rootEl.querySelectorAll(
        '[data-chapter-index], [data-chapter-content], [id^="chapter-panel-"]',
      )) {
        root.normalize();
      }
      popover?.removeEventListener('click', onPopoverClick);
      popover?.removeEventListener('keydown', onPopoverKeyDown);
      popover?.remove();
      sidebar?.aside.remove();
      sidebar?.host.remove();
      statusElement?.remove();
      statusElement = null;
      styleElement?.remove();
      styleElement = null;
      popover = null;
      sidebar = null;
      pending = null;
      highlights = [];
    },
  };
}
