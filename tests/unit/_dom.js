import { JSDOM } from 'jsdom';

const GLOBALS = [
  'window',
  'document',
  'DOMParser',
  'Node',
  'Element',
  'HTMLElement',
  'DocumentFragment',
  'NodeFilter',
  'getComputedStyle',
];

const objectURLs = new Set();
const blobContents = new Map();
let activeDom = null;
let counter = 0;

/**
 * Installs a fresh jsdom document as the global DOM for a test and returns a
 * small handle: `createObjectURL`/`revokeObjectURL` are tracked so tests can
 * prove that parser resources were released, and `restore()` removes every
 * global and listener installed by `installDOM()`.
 */
export function installDOM() {
  restoreDOM();

  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://reader.test/',
  });
  const { window } = dom;
  const saved = new Map();
  const downloads = [];

  for (const name of GLOBALS) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    if (name === 'window') {
      Object.defineProperty(globalThis, name, {
        value: window,
        configurable: true,
        writable: true,
      });
    } else if (name in window) {
      Object.defineProperty(globalThis, name, {
        value: window[name],
        configurable: true,
        writable: true,
      });
    }
  }

  window.URL.createObjectURL = (blob) => {
    const url = `blob:https://reader.test/${blob?.type || 'blob'}/${++counter}`;
    objectURLs.add(url);
    if (blob && typeof blob.text === 'function') {
      blobContents.set(url, blob);
    }
    return url;
  };
  window.URL.revokeObjectURL = (url) => {
    objectURLs.delete(url);
    blobContents.delete(url);
  };

  // jsdom does not implement link downloads; record them instead of navigating.
  const originalAnchorClick = window.HTMLAnchorElement.prototype.click;
  window.HTMLAnchorElement.prototype.click = function click() {
    downloads.push({
      filename: this.download,
      href: this.href,
      url: this.href,
      blob: blobContents.get(this.href),
      text: async () => (blobContents.has(this.href) ? blobContents.get(this.href).text() : ''),
    });
  };

  Object.defineProperty(globalThis, 'URL', {
    value: window.URL,
    configurable: true,
    writable: true,
  });

  saved.set(
    'requestAnimationFrame',
    Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame'),
  );
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: (callback) => window.setTimeout(() => callback(Date.now()), 0),
    configurable: true,
    writable: true,
  });

  activeDom = { dom, saved, window, downloads };
  return {
    window,
    document: window.document,
    /** Downloads triggered by `anchor.click()`, newest last. */
    downloads,
    liveObjectURLs: () => [...objectURLs],
    /** Defines a global (e.g. `libraryDB`) for the duration of the test. */
    setGlobal(name, value) {
      saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    },
    restore() {
      window.HTMLAnchorElement.prototype.click = originalAnchorClick;
      restoreDOM();
      downloads.length = 0;
      blobContents.clear();
    },
  };
}

export function restoreDOM() {
  if (!activeDom) {
    objectURLs.clear();
    blobContents.clear();
    return;
  }

  const { saved, window } = activeDom;
  for (const [name, descriptor] of saved) {
    if (descriptor) {
      Object.defineProperty(globalThis, name, descriptor);
    } else {
      delete globalThis[name];
    }
  }
  window.close();
  objectURLs.clear();
  blobContents.clear();
  activeDom = null;
}

export function resetObjectURLTracking() {
  objectURLs.clear();
}
