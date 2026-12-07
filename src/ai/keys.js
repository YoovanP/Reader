/**
 * BYOK API key storage.
 *
 * Keys live only in the browser's Web Storage: the canonical slot is
 * `localStorage` (persisted), and `sessionStorage` holds keys deliberately kept
 * for the current tab only. The legacy `readrot-key-` prefix is preserved so
 * keys saved by earlier builds keep working.
 *
 * Nothing in this module logs key material.
 */

const KEY_PREFIX = 'readrot-key-';

export const SUPPORTED_PROVIDERS = Object.freeze(['gemini', 'openai', 'openrouter']);

function storageKey(provider) {
  return `${KEY_PREFIX}${provider}`;
}

function requireProvider(provider) {
  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    throw new TypeError('Unsupported API key provider.');
  }
  return provider;
}

/**
 * Resolve a Web Storage area. Storage access can throw (blocked cookies,
 * sandboxed iframes, privacy settings), so failures degrade to "unavailable".
 */
function resolveStore(name) {
  try {
    return globalThis[name] ?? null;
  } catch {
    return null;
  }
}

function read(store, key) {
  if (!store) return null;
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}

function write(store, key, value) {
  if (!store) return false;
  try {
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function remove(store, key) {
  if (!store) return true;
  try {
    store.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function normalizeValue(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export const KeyManager = {
  /**
   * Read the stored key for a provider, or `null`.
   * Session-scoped keys take precedence over persisted ones.
   */
  get(
    provider,
    { session = resolveStore('sessionStorage'), persistent = resolveStore('localStorage') } = {},
  ) {
    const key = storageKey(requireProvider(provider));
    const sessionValue = read(session, key);
    if (sessionValue) return sessionValue;
    const persistentValue = read(persistent, key);
    return persistentValue || null;
  },

  /**
   * Save a key. `persist` (default `true`) stores it in localStorage; `false`
   * keeps it in sessionStorage for this tab. Saving clears the other slot. A
   * blank value clears both slots.
   *
   * @returns {boolean} whether a non-blank key was stored.
   */
  save(
    provider,
    value,
    persist = true,
    { session = resolveStore('sessionStorage'), persistent = resolveStore('localStorage') } = {},
  ) {
    const key = storageKey(requireProvider(provider));
    const trimmed = normalizeValue(value);

    if (!trimmed) {
      remove(session, key);
      remove(persistent, key);
      return false;
    }

    const target = persist ? persistent : session;
    const other = persist ? session : persistent;
    const previous = read(target, key);
    if (!write(target, key, trimmed)) return false;
    if (remove(other, key)) return true;

    // Keep the prior selection when the other slot cannot be cleared.
    if (previous === null) remove(target, key);
    else write(target, key, previous);
    return false;
  },

  /** Remove a provider's key from both storage areas. */
  clear(
    provider,
    { session = resolveStore('sessionStorage'), persistent = resolveStore('localStorage') } = {},
  ) {
    const key = storageKey(requireProvider(provider));
    remove(session, key);
    remove(persistent, key);
  },
};

export { KEY_PREFIX };
