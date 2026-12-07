const ALLOWED_ELEMENTS = new Set([
  'a', 'abbr', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br',
  'caption', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details', 'dfn',
  'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer', 'h1', 'h2',
  'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'i', 'ins', 'kbd', 'li', 'main',
  'mark', 'nav', 'ol', 'p', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'samp',
  'section', 'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table',
  'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'u', 'ul', 'var',
  'wbr', 'img',
]);

const DROP_CONTENT_ELEMENTS = new Set([
  'audio', 'base', 'button', 'canvas', 'embed', 'form', 'iframe', 'input',
  'link', 'math', 'meta', 'noscript', 'object', 'option', 'script', 'select',
  'source', 'style', 'svg', 'template', 'textarea', 'track', 'video',
]);

const GLOBAL_ATTRIBUTES = new Set(['id', 'title', 'lang', 'xml:lang', 'dir']);

const ELEMENT_ATTRIBUTES = {
  a: new Set(['href']),
  blockquote: new Set(['cite']),
  col: new Set(['span']),
  colgroup: new Set(['span']),
  details: new Set(['open']),
  img: new Set(['src', 'alt', 'width', 'height']),
  ins: new Set(['cite', 'datetime']),
  del: new Set(['cite', 'datetime']),
  li: new Set(['value']),
  ol: new Set(['start', 'reversed', 'type']),
  q: new Set(['cite']),
  td: new Set(['colspan', 'rowspan', 'headers']),
  th: new Set(['colspan', 'rowspan', 'headers', 'scope']),
  time: new Set(['datetime']),
};

const INTEGER_ATTRIBUTES = new Set([
  'colspan', 'height', 'rowspan', 'span', 'start', 'value', 'width',
]);

const SAFE_DATA_IMAGE = /^data:image\/(?:avif|gif|jpe?g|png|webp);base64,[a-z0-9+/=\s]+$/i;
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;

export function escapeHTML(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function plainTextToHTML(value) {
  const normalized = String(value ?? '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    return '<p></p>';
  }

  return normalized
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHTML(paragraph.trim()).replaceAll('\n', '<br>')}</p>`)
    .join('');
}

export function sanitizeURL(value, options = {}) {
  const {
    kind = 'link',
    allowRelative = true,
    allowFragment = true,
    allowRemote = kind === 'link',
    allowBlob = false,
    allowDataImage = false,
  } = options;

  const candidate = String(value ?? '').trim();
  if (!candidate) {
    return null;
  }

  const compact = candidate.replace(/[\u0000-\u0020\u007f-\u009f]/g, '');
  if (!compact) {
    return null;
  }

  if (compact.startsWith('#')) {
    return allowFragment ? candidate : null;
  }

  const slashNormalized = compact.replaceAll('\\', '/');
  if (slashNormalized.startsWith('//')) {
    return allowRemote ? candidate : null;
  }

  const scheme = compact.match(SCHEME)?.[1]?.toLowerCase();
  if (!scheme) {
    return allowRelative ? candidate : null;
  }

  if (scheme === 'http' || scheme === 'https') {
    return allowRemote ? candidate : null;
  }

  if (kind === 'link' && (scheme === 'mailto' || scheme === 'tel')) {
    return candidate;
  }

  if (kind === 'image' && scheme === 'blob') {
    return allowBlob ? candidate : null;
  }

  if (kind === 'image' && scheme === 'data') {
    return allowDataImage && SAFE_DATA_IMAGE.test(compact) ? candidate : null;
  }

  return null;
}

export function isSafeURL(value, options = {}) {
  return sanitizeURL(value, options) !== null;
}

function isAllowedAttribute(tagName, attributeName) {
  return GLOBAL_ATTRIBUTES.has(attributeName)
    || attributeName.startsWith('aria-')
    || ELEMENT_ATTRIBUTES[tagName]?.has(attributeName);
}

function sanitizeAttributeValue(element, name, value, options) {
  if (name === 'href' || name === 'cite') {
    return sanitizeURL(value, {
      kind: 'link',
      allowRelative: true,
      allowFragment: name === 'href',
      allowRemote: options.allowRemoteLinks,
    });
  }

  if (name === 'src' && element.localName === 'img') {
    return sanitizeURL(value, {
      kind: 'image',
      allowRelative: options.allowRelativeImages,
      allowFragment: false,
      allowRemote: options.allowRemoteImages,
      allowBlob: options.allowBlobImages,
      allowDataImage: options.allowDataImages,
    });
  }

  if (INTEGER_ATTRIBUTES.has(name)) {
    return /^-?\d{1,6}$/.test(value.trim()) ? value.trim() : null;
  }

  if (name === 'dir') {
    const direction = value.trim().toLowerCase();
    return ['auto', 'ltr', 'rtl'].includes(direction) ? direction : null;
  }

  if (name === 'scope') {
    const scope = value.trim().toLowerCase();
    return ['col', 'colgroup', 'row', 'rowgroup'].includes(scope) ? scope : null;
  }

  if (name === 'id') {
    return /^[^\s"'<>`=]{1,128}$/.test(value) ? value : null;
  }

  return value.slice(0, 2048);
}

export function sanitizeHTML(html, options = {}) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    throw new Error('sanitizeHTML requires a browser DOM.');
  }

  const policy = {
    allowRemoteLinks: options.allowRemoteLinks !== false,
    allowRemoteImages: options.allowRemoteImages === true,
    allowRelativeImages: options.allowRelativeImages === true,
    allowBlobImages: options.allowBlobImages !== false,
    allowDataImages: options.allowDataImages !== false,
  };

  const template = document.createElement('template');
  template.innerHTML = String(html ?? '');

  const elements = [...template.content.querySelectorAll('*')];
  for (const element of elements) {
    const tagName = element.localName?.toLowerCase() || '';
    if (!ALLOWED_ELEMENTS.has(tagName)) {
      if (DROP_CONTENT_ELEMENTS.has(tagName)) {
        element.remove();
      } else {
        element.replaceWith(...element.childNodes);
      }
      continue;
    }

    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on') || !isAllowedAttribute(tagName, name)) {
        element.removeAttribute(attribute.name);
        continue;
      }

      const safeValue = sanitizeAttributeValue(element, name, attribute.value, policy);
      if (safeValue === null) {
        element.removeAttribute(attribute.name);
      } else if (safeValue !== attribute.value) {
        element.setAttribute(attribute.name, safeValue);
      }
    }

    if (tagName === 'a' && element.hasAttribute('href')) {
      const href = element.getAttribute('href') || '';
      if (/^(?:https?:|\/\/)/i.test(href.replace(/[\u0000-\u0020]/g, ''))) {
        element.setAttribute('target', '_blank');
        element.setAttribute('rel', 'noopener noreferrer');
      }
    }

    if (tagName === 'img' && element.hasAttribute('src')) {
      element.setAttribute('loading', 'lazy');
      element.setAttribute('decoding', 'async');
      element.setAttribute('referrerpolicy', 'no-referrer');
    }
  }

  return template.innerHTML;
}
