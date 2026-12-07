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
 * Keep a blocked storage area distinct from an absent area. A blocked area
 * may contain a credential that still needs to be cleared.
 */
function resolveStore(name) {
  try {
    return globalThis[name] ?? null;
  } catch {
    return undefined;
  }
}

function read(store, key) {
  if (store === null) return null;
  try {
    return store?.getItem(key);
  } catch {
    return undefined;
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
  if (store === null) return true;
  if (!store) return false;
  try {
    store.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function clearKey(key, session, persistent) {
  // Remove the fallback first so a partial clear cannot reactivate it.
  return remove(persistent, key) && remove(session, key);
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
    return normalizeValue(read(session, key)) || normalizeValue(read(persistent, key)) || null;
  },

  /**
   * Save a key. `persist` (default `true`) stores it in localStorage; `false`
   * keeps it in sessionStorage for this tab. Saving clears the other slot. A
   * blank value clears both slots.
   *
   * @returns {boolean} whether the requested save or clear completed.
   */
  save(
    provider,
    value,
    persist = true,
    { session = resolveStore('sessionStorage'), persistent = resolveStore('localStorage') } = {},
  ) {
    const key = storageKey(requireProvider(provider));
    const trimmed = normalizeValue(value);

    if (!trimmed) return clearKey(key, session, persistent);

    const target = persist ? persistent : session;
    const other = persist ? session : persistent;
    const previous = read(target, key);
    if (previous === undefined || other === undefined || !write(target, key, trimmed)) {
      return false;
    }
    if (remove(other, key)) return true;

    // Keep the prior selection when the other slot cannot be cleared.
    if (previous === null) remove(target, key);
    else write(target, key, previous);
    return false;
  },

  /** Return whether a provider's key was cleared from both storage areas. */
  clear(
    provider,
    { session = resolveStore('sessionStorage'), persistent = resolveStore('localStorage') } = {},
  ) {
    const key = storageKey(requireProvider(provider));
    return clearKey(key, session, persistent);
  },
};

export { KEY_PREFIX };
