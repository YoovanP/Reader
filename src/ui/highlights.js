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
 * text (whitespace excluded), with the quote and short context for re-matching
 * after edits. Quotes, titles, and notes are only ever set as text.
 */

const SIDEBAR_ID = 'highlights-sidebar';
const POPOVER_ID = 'highlight-popover';
const STATUS_ID = 'highlights-status';
const HIGHLIGHT_ID_ATTRIBUTE = 'data-highlight-id';

const MARK_CLASS = 'reader-highlight';
const PREVIEW_CLASS = 'reader-highlight-preview';
const FOCUS_CLASS = 'reader-highlight-focus';

const MAX_TEXT_LENGTH = 2000;
const CONTEXT_LENGTH = 32;
const RESOLVE_ATTEMPTS = 8;
const RESOLVE_INTERVAL_MS = 50;
const EXPORT_REVOKE_DELAY_MS = 1000;
const FOCUS_CLEAR_DELAY_MS = 2000;

const STYLE_ID = 'readrot-highlights-styles';
const STYLES = `
.highlights-toggle-host { display: flex; justify-content: flex-end; }
.highlight-popover {
  position: fixed;
  z-index: 70;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: min(320px, calc(100vw - 16px));
  padding: 8px;
  border: 1px solid var(--border-color, rgba(127, 127, 127, 0.4));
  border-radius: 10px;
  background: var(--surface-color, Canvas);
  color: var(--text-color, CanvasText);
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
  border: 1px solid var(--border-color, rgba(127, 127, 127, 0.4));
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.highlight-popover button:focus-visible,
.highlights-sidebar button:focus-visible { outline: 2px solid var(--accent-base, currentColor); outline-offset: 1px; }
.highlight-popover label { display: flex; flex-direction: column; gap: 4px; }
.highlight-popover select,
.highlight-popover textarea,
.highlights-sidebar textarea {
  font: inherit;
  color: inherit;
  background: transparent;
  border: 1px solid var(--border-color, rgba(127, 127, 127, 0.4));
  border-radius: 6px;
  padding: 4px 6px;
}
mark.reader-highlight { background: var(--highlight-color, rgba(255, 214, 90, 0.45)); color: inherit; border-radius: 2px; }
mark.reader-highlight[data-highlight-color="green"] { --highlight-color: rgba(120, 220, 150, 0.45); }
mark.reader-highlight[data-highlight-color="blue"] { --highlight-color: rgba(120, 180, 255, 0.45); }
mark.reader-highlight[data-highlight-color="pink"] { --highlight-color: rgba(255, 150, 190, 0.45); }
mark.reader-highlight-preview { background: rgba(120, 170, 255, 0.4); }
mark.reader-highlight-focus { outline: 2px solid var(--accent-base, currentColor); outline-offset: 2px; }
.highlights-status { margin: 0; font-size: 0.8rem; opacity: 0.85; }
.highlights-status:empty { display: none; }
.highlights-sidebar { display: flex; flex-direction: column; gap: 8px; }
.highlights-sidebar.hidden { display: none; }
.highlights-sidebar-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.highlights-sidebar-header h3 { margin: 0; }
.highlights-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; max-height: 60vh; overflow-y: auto; }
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

// ------------------------------------------------------------------ helpers
// These are exported so the reader bootstrap and tests share one definition.

export function isTextCharacter(character) {
  return !/[\t\n\r\f\v/]/.test(character);
}

export function isWhitespace(character) {
  return /[\t\n\r\f\v ]/.test(character);
}

/** Text of a node subtree, keeping line breaks and image alt text. */
export function textIncludingBreaks(node) {
  let text = '';
  if (typeof node?.nodeValue === 'string') {
    return node.nodeValue;
  }
  for (const child of node?.childNodes || []) {
    if (typeof child.nodeValue === 'string' && child.nodeType !== 1) {
      text += child.nodeValue;
    } else if (child.nodeType === 1) {
      if (child.localName === 'br') {
        text += '\n';
      } else if (child.localName === 'img') {
        text += child.getAttribute('alt') || '';
      } else {
        text += textIncludingBreaks(child);
      }
    }
  }
  return text;
}

export function visibleText(node) {
  return [...textIncludingBreaks(node)].filter(isTextCharacter).join('');
}

/**
 * Up to `length` visible characters immediately before and after a range,
 * skipping the whitespace-only text nodes around it.
 */
export function surroundingText(text, startOffset, endOffset, length = CONTEXT_LENGTH) {
  const chars = [...text];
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
  return `hl_${Number(now).toString(36)}_${suffix}`;
}

/** Stable Markdown for a book's highlights, grouped by chapter. */
export function buildMarkdown(records, { title = '', chapters = [] } = {}) {
  const lines = [title ? `# Highlights: ${title.replace(/\s+/g, ' ').trim()}` : '# Highlights', ''];
  const ordered = [...(records || [])].sort(
    (left, right) =>
      integerAtLeastZero(left.chapterIndex) - integerAtLeastZero(right.chapterIndex) ||
      Number(left.startOffset) - Number(right.startOffset) ||
      Number(left.createdAt) - Number(right.createdAt),
  );
  if (!ordered.length) {
    lines.push('_No highlights yet._');
    return `${lines.join('\n')}\n`;
  }
  for (const record of ordered) {
    const index = integerAtLeastZero(record.chapterIndex);
    const label = String(chapters[index]?.title || '').trim() || `Chapter ${index + 1}`;
    lines.push(`## ${label.replace(/\s+/g, ' ')}`, '');
    const quote = String(record.quote || '').replace(/\r\n?/g, '\n');
    for (const line of quote.split('\n')) {
      lines.push(`> ${line}`);
    }
    lines.push('');
    if (record.note) {
      lines.push(`**Note:** ${String(record.note).replace(/\r\n?/g, '\n')}`, '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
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
  let popover = null;
  let pending = null;
  let sidebar = null;
  let statusElement = null;
  let styleElement = null;
  let preview = null;
  let focusTimer = null;
  let revokeTimer = null;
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
      statusElement = doc.createElement('p');
      statusElement.id = STATUS_ID;
      statusElement.className = 'highlights-status';
      statusElement.setAttribute('role', 'status');
      statusElement.setAttribute('aria-live', 'polite');
      sidebar.header.after(statusElement);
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

    const list = doc.createElement('ul');
    list.className = 'highlights-list';

    const host = doc.createElement('div');
    host.className = 'highlights-toggle-host';
    host.append(toggle);

    rootEl.prepend(host);
    rootEl.append(aside);
    aside.append(header, actionsRow, list);

    sidebar = { aside, header, actionsRow, list, host, toggle };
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

  /** Maps a DOM range to visible-text offsets within `container`. */
  function rangeToOffsets(container, range) {
    const full = textIncludingBreaks(container);
    const start = offsetWithin(container, range.startContainer, range.startOffset);
    const end = offsetWithin(container, range.endContainer, range.endOffset);
    if (start === null || end === null || end <= start) {
      return null;
    }
    const keptBefore = [...full.slice(0, start)].filter(isTextCharacter).length;
    const quote = [...full.slice(start, end)].filter(isTextCharacter).join('');
    if (!quote) {
      return null;
    }
    return { startOffset: keptBefore, endOffset: keptBefore + [...quote].length, quote };
  }

  /**
   * Raw-text offset of a DOM position inside `root`, counting text exactly as
   * `textIncludingBreaks(root)` does (1 per <br>, alt text per image). The walk
   * starts at the same element used to build `full`; anything else silently
   * mismatches the text offsets are later applied to.
   */
  function offsetWithin(root, container, offset) {
    let raw = 0;
    let reached = false;
    // Walk exactly the children that `textIncludingBreaks` walked, in the same
    // order, so offsets line up with the text this offset is applied to.
    const walkChildren = (node) => {
      for (const child of node.childNodes) {
        if (reached) {
          return;
        }
        if (isTextNode(child)) {
          if (child === container) {
            raw += Math.min(offset, child.nodeValue.length);
            reached = true;
          } else {
            raw += child.nodeValue.length;
          }
        } else if (child.nodeType === 1) {
          if (child.localName === 'br') {
            raw += 1;
          } else if (child.localName === 'img') {
            raw += (child.getAttribute('alt') || '').length;
          } else {
            walkChildren(child);
          }
        }
      }
    };
    // Walk the same subtree `textIncludingBreaks(container)` produced, so the
    // offsets always match the text the caller measured.
    walkChildren(root);
    return reached ? raw : null;
  }

  // ------------------------------------------------------------- painting

  function textWalker(node) {
    return doc.createTreeWalker(node, 4, null);
  }

  /** Locates a DOM range for an anchor, stepping over our own <mark> wrappers. */
  function rangeForAnchor(container, startOffset, endOffset) {
    const positions = textPositions(container);
    const start = positions[startOffset];
    const end = positions[endOffset - 1];
    if (!start || !end) {
      return null;
    }
    try {
      const range = doc.createRange();
      range.setStart(start.node, start.index);
      range.setEnd(end.node, end.index + 1);
      return range;
    } catch (_error) {
      return null;
    }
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

  /** Wraps a range in a <mark> without losing surrounding text nodes. */
  function wrapRange(range, className, id, color) {
    const fragment = range.extractContents();
    const mark = doc.createElement('mark');
    mark.className = className;
    if (id) {
      mark.setAttribute(HIGHLIGHT_ID_ATTRIBUTE, id);
    }
    if (color) {
      mark.setAttribute('data-highlight-color', color);
    }
    mark.append(fragment);
    range.insertNode(mark);
    return mark;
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
    const range = rangeForAnchor(container, highlight.startOffset, highlight.endOffset);
    if (!range) {
      return false;
    }
    const actual = [...range.toString()].filter(isTextCharacter).join('');
    const expected = String(highlight.quote || '');
    if (
      expected &&
      !matchesAt(container, highlight) &&
      !(actual && (actual === expected || expected.includes(actual)))
    ) {
      return false;
    }
    wrapRange(range, MARK_CLASS, highlight.id, highlight.color);
    return true;
  }

  function matchesAt(container, highlight) {
    const positions = textPositions(container);
    const actual = positions
      .slice(highlight.startOffset, highlight.endOffset)
      .map((entry) => entry.node.nodeValue[entry.index])
      .join('');
    if (actual !== highlight.quote) {
      return false;
    }
    const text = partsOf(positions);
    return contextMatches(text, highlight.startOffset, highlight.endOffset, highlight);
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
    if (preview?.isConnected) {
      preview.replaceWith(...preview.childNodes);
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
    const offsets = rangeToOffsets(found.container, found.range);
    if (!offsets) {
      return null;
    }
    const context = surroundingText(
      textIncludingBreaks(found.container),
      offsets.startOffset,
      offsets.endOffset,
    );
    return {
      ...found,
      ...offsets,
      ...context,
      rect:
        typeof found.range.getBoundingClientRect === 'function'
          ? found.range.getBoundingClientRect()
          : null,
    };
  }

  function onMouseUp(event) {
    if (disposed || popover?.contains(event.target)) {
      return;
    }
    // Wait for the browser to finish updating the selection.
    (win.setTimeout || setTimeout)(() => {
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
    if (disposed || popover || event.key !== 'Shift') {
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

    pending = {
      mode: 'select',
      range: found.range.cloneRange(),
      chapterIndex: found.index,
      startOffset: found.startOffset,
      endOffset: found.endOffset,
      quote: found.quote,
      prefix: found.prefix,
      suffix: found.suffix,
      rect: found.rect,
      note: '',
      color: 'yellow',
    };
    clearPreview();
    try {
      preview = wrapRange(found.range, PREVIEW_CLASS);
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
    try {
      if (!globalThis.navigator?.clipboard?.writeText) {
        throw new Error('Clipboard is unavailable.');
      }
      await globalThis.navigator.clipboard.writeText(text);
      setStatus('Copied the selection.');
    } catch (_error) {
      setStatus('Copy is unavailable in this browser. Select the text and press Ctrl+C.', {
        assertive: true,
      });
    }
    cancelPopover();
    win.getSelection?.()?.removeAllRanges();
  }

  async function saveFromPopover(event) {
    if (!pending || pending.mode !== 'select') {
      return;
    }
    if (event) {
      restorePreservedSelection();
    }
    const context = pending;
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
      note: context.note,
      color: context.color,
    });
  }

  async function saveNoteFromPopover() {
    const id = pending?.id;
    const note = popover?.querySelector('[data-field="note"]')?.value || '';
    closePopover();
    const updated = await updateHighlightNote(id, note);
    if (updated) {
      pending = null;
    }
  }

  function onDocumentPointerDown(event) {
    if (!popover || popover.hidden) {
      return;
    }
    if (!popover.contains(event.target)) {
      pending = null;
      closePopover();
      clearPreview();
      clearMarks();
      repaint();
    }
  }

  function onContentClick(event) {
    if (popover?.contains(event.target)) {
      return;
    }
    const mark = event.target?.closest?.(`mark.${MARK_CLASS}`);
    if (mark && chapterIndexOfNode(mark) !== null) {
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
      color: typeof record.color === 'string' ? record.color : 'yellow',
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
    if (!bookId()) {
      setStatus('Save this book to your library before adding highlights.', { assertive: true });
      return null;
    }
    const db = requireStorage();
    if (!db) {
      return null;
    }
    const chapter = chapters()[anchor.chapterIndex];
    const record = {
      id: generateHighlightId(),
      bookId: bookId(),
      chapterIndex: anchor.chapterIndex,
      startOffset: anchor.startOffset,
      endOffset: anchor.endOffset,
      quote: anchor.quote.slice(0, MAX_TEXT_LENGTH),
      createdAt: Date.now(),
      note: String(anchor.note || '').slice(0, MAX_TEXT_LENGTH),
      color: anchor.color || 'yellow',
    };
    if (isHref(chapter?.href)) {
      record.chapterHref = chapter.href;
    }
    if (anchor.prefix) {
      record.prefix = anchor.prefix.slice(-CONTEXT_LENGTH);
    }
    if (anchor.suffix) {
      record.suffix = anchor.suffix.slice(0, CONTEXT_LENGTH);
    }
    const problems = validateRecord(record);
    if (problems.length) {
      setStatus(`The highlight could not be saved: ${problems.join(', ')}.`, { assertive: true });
      return null;
    }
    try {
      await db.saveHighlight({ ...record });
    } catch (_error) {
      setStatus(
        'The highlight could not be saved. Check your browser storage settings and try again.',
        { assertive: true },
      );
      return null;
    }
    if (disposed) {
      return record;
    }
    highlights = highlights.filter((entry) => entry.id !== record.id).concat(record);
    repaint();
    renderSidebar();
    setStatus('Highlight saved.');
    return record;
  }

  async function removeHighlight(id) {
    const highlight = highlightById(id);
    if (!highlight) {
      return false;
    }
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
      setStatus('The highlight could not be removed. Try again.', { assertive: true });
      return false;
    }
    if (disposed) {
      return true;
    }
    highlights = highlights.filter((entry) => entry.id !== highlight.id);
    pending = null;
    closePopover();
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
      setStatus('The note could not be saved. Try again.', { assertive: true });
      return null;
    }
    if (disposed) {
      return updated;
    }
    highlights = highlights.map((entry) => (entry.id === id ? updated : entry));
    pending = null;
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
    if (!ordered.length) {
      const empty = doc.createElement('li');
      empty.className = 'highlight-empty';
      empty.textContent = loadFailed
        ? 'Highlights could not be loaded.'
        : 'No highlights yet. Select text in the reader to add one.';
      list.append(empty);
      return;
    }
    for (const highlight of ordered) {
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
        element.classList.remove(FOCUS_CLASS);
      }, FOCUS_CLEAR_DELAY_MS);
    }
  }

  /** Finds the stored anchor, or the same quote elsewhere if the text moved. */
  function locate(highlight, container) {
    const positions = textPositions(container);
    const total = positions.length;
    const quote = String(highlight.quote || '');
    if (!quote) {
      return null;
    }
    const start = integerAtLeastZero(highlight.startOffset);
    const end = integerAtLeastZero(highlight.endOffset);
    if (end > total || end <= start) {
      return null;
    }
    if (partsOf(positions.slice(start, end)) === quote) {
      return { start, end, exact: true };
    }
    // The text changed: look for the quote, preferring the closest match whose
    // surrounding context still agrees.
    const text = partsOf(positions);
    const candidates = [];
    for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
      candidates.push(at);
    }
    const fits = candidates.filter((at) => contextMatches(text, at, at + quote.length, highlight));
    const best = fits.length ? fits : candidates.length === 1 ? candidates : [];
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
    const index = integerAtLeastZero(highlight.chapterIndex, -1);
    if (index < 0 || index >= chapters().length) {
      setStatus('That highlight points to a chapter this book no longer has.', { assertive: true });
      return false;
    }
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
        setStatus('The reader could not open that chapter.', { assertive: true });
        return false;
      }
    }

    return new Promise((resolve) => {
      const attempt = (remaining) => {
        if (disposed) {
          resolve(false);
          return;
        }
        const container = chapterRoot(index);
        const location = container ? locate(highlight, container) : null;
        if (location) {
          if (!location.exact) {
            // The stored anchor no longer matches the text, so repainting skips
            // this highlight. Paint it where it was found so the reader can see
            // what is being jumped to.
            try {
              const found = rangeForAnchor(container, location.start, location.end);
              if (
                found &&
                !container.querySelector(
                  `mark[${HIGHLIGHT_ID_ATTRIBUTE}="${cssAttributeValue(highlight.id)}"]`,
                )
              ) {
                wrapRange(found, MARK_CLASS, highlight.id, highlight.color);
              }
            } catch (error) {
              win.console?.warn?.('Could not paint the relocated highlight.', error);
            }
          }
          const mark = rootEl.querySelector(
            `mark.${MARK_CLASS}[${HIGHLIGHT_ID_ATTRIBUTE}="${cssAttributeValue(highlight.id)}"]`,
          );
          flash(mark || container);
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
            `The highlighted text is no longer in ${chapterLabel(index)}. Its note is still in the list.`,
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
    const markdown = buildMarkdown(ordered, {
      title: String(state.bookTitle || state.book?.title || '').trim(),
      chapters: chapters(),
    });
    if (typeof win.Blob !== 'function' || typeof win.URL?.createObjectURL !== 'function') {
      setStatus('Markdown export is unavailable in this browser.', { assertive: true });
      return null;
    }
    const blob = new win.Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = win.URL.createObjectURL(blob);
    const link = doc.createElement('a');
    link.href = url;
    link.download = `${safeFileName(state.bookTitle || state.book?.title || 'highlights')} highlights.md`;
    link.rel = 'noopener';
    link.hidden = true;
    (doc.body || rootEl).appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
    }
    if (revokeTimer !== null && typeof win.clearTimeout === 'function') {
      win.clearTimeout(revokeTimer);
    }
    // The download reads the Blob URL asynchronously; revoke it afterwards.
    schedule(EXPORT_REVOKE_DELAY_MS, () => {
      try {
        win.URL.revokeObjectURL(url);
      } catch (_error) {
        // Best effort: the browser has already started the download.
      }
      revokeTimer = null;
    });
    setStatus('Markdown highlights exported.');
    return { markdown, blob, url };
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
      for (const remove of removals.splice(0)) {
        remove();
      }
      if (focusTimer !== null && typeof win.clearTimeout === 'function') {
        win.clearTimeout(focusTimer);
      }
      if (revokeTimer !== null && typeof win.clearTimeout === 'function') {
        win.clearTimeout(revokeTimer);
      }
      clearPreview();
      clearMarks();
      popover?.remove();
      sidebar?.aside.removeEventListener('click', onSidebarClick);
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
