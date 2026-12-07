// Small DOM helpers shared by the UI controllers. They belong to the leaf layer:
// they import nothing, so controllers can depend on them without cycles.

export function toElement(target) {
  if (!target) {
    return null;
  }
  if (typeof target === 'string') {
    return typeof document === 'undefined' ? null : document.getElementById(target);
  }
  return target;
}

export function queryRoot(target) {
  if (!target) {
    return typeof document === 'undefined' ? null : document;
  }
  return target;
}

/**
 * Document-level element lookup for a controller root. Accepts an element,
 * `document`, or a string id. The document is preferred so a controller
 * mounted at a toolbar (or any subtree) still reaches its overlays and
 * dialogs, which live at the document level.
 */
export function findElement(target, id) {
  if (!id) {
    return null;
  }
  const doc = typeof target === 'string'
    ? (typeof document === 'undefined' ? null : document)
    : (target?.ownerDocument || (typeof document === 'undefined' ? null : document));
  const found = doc?.getElementById?.(id) || null;
  if (found) {
    return found;
  }
  return typeof target?.querySelector === 'function' ? target.querySelector(`[id="${id}"]`) : null;
}

export function viewOf(target) {
  const root = typeof target === 'string' ? document : (target?.ownerDocument || target);
  return root?.defaultView || (typeof window === 'undefined' ? null : window);
}

export function getById(target, id) {
  return findElement(target, id);
}

/**
 * Attaches listeners and returns a disposer. Every controller records its
 * disposers so `destroy()` can remove document/window listeners explicitly.
 */
export function listen(target, type, handler, options) {
  if (!target?.addEventListener) {
    return () => {};
  }
  target.addEventListener(type, handler, options);
  return () => target.removeEventListener(type, handler, options);
}

export function isCompactLayout(view = typeof window === 'undefined' ? null : window) {
  if (!view?.matchMedia) {
    return false;
  }
  return view.matchMedia('(max-width: 900px), (orientation: portrait)').matches;
}

export function createNode(doc, tag, options = {}) {
  const node = doc.createElement(tag);
  if (options.className) {
    node.className = options.className;
  }
  if (options.text !== undefined) {
    node.textContent = options.text;
  }
  if (options.type && 'type' in node) {
    node.type = options.type;
  }
  return node;
}

export function setStatus(el, text = '') {
  if (!el) {
    return;
  }
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}
