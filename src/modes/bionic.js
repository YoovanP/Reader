/**
 * Bionic reading mode.
 *
 * Bionic is the Classic layout with the first few letters of each word
 * emphasised (`<strong class="bionic-focus">`). The layout, traversal, chapter
 * section IDs, focus and scroll restoration all come from the Classic
 * renderer; this module owns only the emphasis transform and delegates
 * rendering to `classic.js` (no circular imports between modes).
 */
import {
  getChapterHTML,
  getMounted as getClassicMounted,
  mount as mountClassic,
  renderClassicReader,
  unmount as unmountClassic,
} from './classic.js';

/** Elements whose text never receives the bionic emphasis. */
const EXCLUDED_TAGS = new Set(['CODE', 'PRE', 'SAMP', 'KBD', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA']);

function isExcluded(element) {
  for (let current = element; current && current.nodeType === 1; current = current.parentNode) {
    if (EXCLUDED_TAGS.has(current.tagName)) {
      return true;
    }
  }
  return false;
}

const WORD_PATTERN = /\p{L}[\p{L}\p{M}'’\u2010-\u2015-]*/gu;

const GRAPHEME_SEGMENTER =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

let mounted = null;

function hasDOM() {
  return typeof document !== 'undefined' && typeof document.createElement === 'function';
}

/** Number of leading graphemes emphasised for a word of `wordLength`. */
export function getFocusLength(wordLength) {
  if (wordLength <= 3) return 1;
  if (wordLength <= 6) return 2;
  if (wordLength <= 10) return 3;
  return Math.max(4, Math.floor(wordLength * 0.4));
}

function splitGraphemes(value) {
  if (!GRAPHEME_SEGMENTER) {
    return Array.from(value);
  }
  return [...GRAPHEME_SEGMENTER.segment(value)].map((part) => part.segment);
}

/**
 * Emphasise the leading letters of every word in a DOM subtree. Only text
 * nodes are rewritten: markup, attributes and text content are preserved.
 */
export function formatContainer(container) {
  if (!container || !hasDOM()) {
    return container ?? null;
  }
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      // Walk only the local parent chain so an unattached or replaced host
      // tree cannot veto every text node.
      const parent = node.parentNode?.nodeType === 1 ? node.parentNode : null;
      if (!parent || isExcluded(parent)) {
        return NodeFilter.FILTER_REJECT;
      }
      if (parent.classList.contains('bionic-focus') || !node.nodeValue?.trim()) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const textNodes = [];
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    textNodes.push(current);
  }

  for (const textNode of textNodes) {
    const source = textNode.nodeValue || '';
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    let match = WORD_PATTERN.exec(source);

    while (match) {
      const start = match.index;
      const word = match[0];
      if (start > cursor) {
        fragment.appendChild(document.createTextNode(source.slice(cursor, start)));
      }
      const graphemes = splitGraphemes(word);
      const focusLength = Math.min(getFocusLength(graphemes.length), graphemes.length);
      const focus = document.createElement('strong');
      focus.className = 'bionic-focus';
      focus.textContent = graphemes.slice(0, focusLength).join('');
      fragment.appendChild(focus);
      const tail = graphemes.slice(focusLength).join('');
      if (tail) {
        fragment.appendChild(document.createTextNode(tail));
      }
      cursor = start + word.length;
      match = WORD_PATTERN.exec(source);
    }
    WORD_PATTERN.lastIndex = 0;

    if (cursor > 0) {
      if (cursor < source.length) {
        fragment.appendChild(document.createTextNode(source.slice(cursor)));
      }
      textNode.replaceWith(fragment);
    }
  }

  return container;
}

function formatSource(markup) {
  const container = document.createElement('div');
  container.innerHTML = markup;
  formatContainer(container);
  return container;
}

function unsupportedMarkup(html) {
  return html === null || html === undefined ? '' : html;
}

/**
 * Bionic formatting for HTML strings, preserved for legacy callers in
 * `main.js`. Attributes, tags and text content are preserved; only text nodes
 * gain emphasis markup. Non-string input is returned unchanged.
 */
export function applyBionicFormatting(html) {
  if (!html || typeof html !== 'string' || !hasDOM()) {
    return unsupportedMarkup(html);
  }
  return formatSource(html).innerHTML;
}

/**
 * Reader-facing transform. It returns `{ markup, nodes }`: the formatted
 * markup and the detached nodes. The reader applies its insertion policy
 * while preserving the known Bionic emphasis class.
 */
export function formatMarkup(html) {
  if (!html || typeof html !== 'string' || !hasDOM()) {
    return { markup: unsupportedMarkup(html), nodes: null };
  }
  const container = formatSource(html);
  return { markup: container.innerHTML, nodes: container.childNodes };
}

/**
 * Mount Bionic mode into `container` for `chapter`.
 *
 * `state` is the full reader state when available (`chapters`,
 * `currentChapter`, `settings`, `book`, ...); the layout is Classic's, with
 * the bionic emphasis applied to each chapter body.
 */
export function mount(container, chapter, state = {}) {
  if (!container || !hasDOM()) {
    return null;
  }
  unmount();
  // Bionic is the Classic layout plus its emphasis transform, applied to the
  // same reader state object so chapter changes and settings stay in sync.
  const options = { ...(state && typeof state === 'object' ? state : {}) };
  options.mode = 'bionic';
  options.applyTransform = formatMarkup;
  mounted = mountClassic(container, chapter, options);
  if (!mounted) {
    return null;
  }
  mounted.options = options;
  mounted.root.classList.add('bionic');
  return mounted;
}

/** Idempotent: unmounts the Bionic reader if one is mounted. */
export function unmount() {
  const instance = mounted;
  mounted = null;
  return Boolean(instance && getClassicMounted() === instance && unmountClassic());
}

/** The mounted Bionic instance, or null. */
export function getMounted() {
  return getClassicMounted() === mounted ? mounted : null;
}

/** Re-render the mounted Bionic reader (e.g. after a setting change). */
export function render(readerState = null) {
  const instance = getMounted();
  if (!instance) {
    return null;
  }
  const source = readerState || instance.state;
  const nextState = {
    ...(source && typeof source === 'object' ? source : {}),
    mode: 'bionic',
    applyTransform: formatMarkup,
  };
  return renderClassicReader(instance.root, nextState, {
    bodyClass: 'bionic',
  });
}

export { getChapterHTML };
