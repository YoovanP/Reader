import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KEY_PREFIX, KeyManager, SUPPORTED_PROVIDERS } from '../../src/ai/keys.js';

const PREFIX = 'readrot-key-';

function createStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => {
      data.set(key, String(value));
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function createBrokenStore() {
  return {
    getItem: () => {
      throw new Error('SecurityError: storage is disabled');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('SecurityError: storage is disabled');
    },
  };
}

let persistent;
let session;

beforeEach(() => {
  persistent = createStore();
  session = createStore();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('KeyManager storage prefix', () => {
  it('keeps the legacy readrot-key- prefix', () => {
    expect(KEY_PREFIX).toBe(PREFIX);
    KeyManager.save('gemini', 'abc', true, { session, persistent });
    expect(persistent.data.get(`${PREFIX}gemini`)).toBe('abc');
  });

  it('supports Gemini, OpenAI, and OpenRouter', () => {
    expect([...SUPPORTED_PROVIDERS]).toEqual(['gemini', 'openai', 'openrouter']);
    for (const provider of SUPPORTED_PROVIDERS) {
      KeyManager.save(provider, `${provider}-key`, true, { session, persistent });
      expect(persistent.data.get(`${PREFIX}${provider}`)).toBe(`${provider}-key`);
    }
  });
});

describe('KeyManager.get', () => {
  it('returns null when nothing is stored', () => {
    expect(KeyManager.get('gemini', { session, persistent })).toBeNull();
  });

  it('loads legacy persisted keys', () => {
    persistent = createStore({ [`${PREFIX}openai`]: 'sk-legacy' });
    expect(KeyManager.get('openai', { session, persistent })).toBe('sk-legacy');
  });

  it('loads legacy session keys', () => {
    session = createStore({ [`${PREFIX}openrouter`]: 'or-legacy' });
    expect(KeyManager.get('openrouter', { session, persistent })).toBe('or-legacy');
  });

  it('prefers session keys over persisted keys', () => {
    persistent = createStore({ [`${PREFIX}gemini`]: 'persisted' });
    session = createStore({ [`${PREFIX}gemini`]: 'session' });
    expect(KeyManager.get('gemini', { session, persistent })).toBe('session');
  });

  it('does not read other providers or other storage keys', () => {
    persistent = createStore({
      [`${PREFIX}openai`]: 'sk-openai',
      'readrot-settings': '{}',
      gemini: 'unprefixed',
    });
    expect(KeyManager.get('gemini', { session, persistent })).toBeNull();
  });
});

describe('KeyManager.save', () => {
  it('persists by default', () => {
    KeyManager.save('gemini', 'g-key', undefined, { session, persistent });
    expect(persistent.data.get(`${PREFIX}gemini`)).toBe('g-key');
    expect(session.data.has(`${PREFIX}gemini`)).toBe(false);
    expect(KeyManager.get('gemini', { session, persistent })).toBe('g-key');
  });

  it('persist=false stores in session only', () => {
    KeyManager.save('openai', 'sk-session', false, { session, persistent });
    expect(session.data.get(`${PREFIX}openai`)).toBe('sk-session');
    expect(persistent.data.has(`${PREFIX}openai`)).toBe(false);
  });

  it('clears the other storage slot when switching from persisted to session', () => {
    KeyManager.save('gemini', 'old-persisted', true, { session, persistent });
    KeyManager.save('gemini', 'new-session', false, { session, persistent });
    expect(persistent.data.has(`${PREFIX}gemini`)).toBe(false);
    expect(session.data.get(`${PREFIX}gemini`)).toBe('new-session');
    expect(KeyManager.get('gemini', { session, persistent })).toBe('new-session');
  });

  it('clears the other storage slot when switching from session to persisted', () => {
    session = createStore({ [`${PREFIX}openrouter`]: 'legacy-session' });
    KeyManager.save('openrouter', 'new-persisted', true, { session, persistent });
    expect(session.data.has(`${PREFIX}openrouter`)).toBe(false);
    expect(persistent.data.get(`${PREFIX}openrouter`)).toBe('new-persisted');
  });

  it('clears both slots on a blank value', () => {
    persistent = createStore({ [`${PREFIX}gemini`]: 'persisted' });
    session = createStore({ [`${PREFIX}gemini`]: 'session' });
    for (const blank of ['', '   ', '\n\t', null, undefined, 42, {}]) {
      persistent.data.set(`${PREFIX}gemini`, 'persisted');
      session.data.set(`${PREFIX}gemini`, 'session');
      expect(KeyManager.save('gemini', blank, true, { session, persistent })).toBe(true);
      expect(persistent.data.has(`${PREFIX}gemini`)).toBe(false);
      expect(session.data.has(`${PREFIX}gemini`)).toBe(false);
    }
  });

  it('trims surrounding whitespace from saved values', () => {
    KeyManager.save('openai', '  sk-trimmed \n', true, { session, persistent });
    expect(KeyManager.get('openai', { session, persistent })).toBe('sk-trimmed');
  });

  it('leaves other providers untouched', () => {
    KeyManager.save('gemini', 'g', true, { session, persistent });
    KeyManager.save('openai', 'o', false, { session, persistent });
    KeyManager.clear('openrouter', { session, persistent });
    expect(KeyManager.get('gemini', { session, persistent })).toBe('g');
    expect(KeyManager.get('openai', { session, persistent })).toBe('o');
  });
});

describe('KeyManager.clear', () => {
  it('clears both storage slots', () => {
    persistent = createStore({ [`${PREFIX}gemini`]: 'persisted' });
    session = createStore({ [`${PREFIX}gemini`]: 'session' });
    expect(KeyManager.clear('gemini', { session, persistent })).toBe(true);
    expect(persistent.data.has(`${PREFIX}gemini`)).toBe(false);
    expect(session.data.has(`${PREFIX}gemini`)).toBe(false);
    expect(KeyManager.get('gemini', { session, persistent })).toBeNull();
  });

  it('is a no-op when nothing is stored', () => {
    expect(() => KeyManager.clear('openai', { session, persistent })).not.toThrow();
    expect(persistent.data.size).toBe(0);
    expect(session.data.size).toBe(0);
  });
});

describe('KeyManager safe failures', () => {
  it('rejects unsupported providers without storing anything', () => {
    expect(() => KeyManager.save('anthropic', 'x', true, { session, persistent })).toThrow(
      TypeError,
    );
    expect(() => KeyManager.get('anthropic', { session, persistent })).toThrow(TypeError);
    expect(() => KeyManager.clear('anthropic', { session, persistent })).toThrow(TypeError);
    expect(persistent.data.size).toBe(0);
    expect(session.data.size).toBe(0);
  });

  it('preserves the current key when the destination rejects the save', () => {
    KeyManager.save('openai', 'session-key', false, { session, persistent });

    expect(
      KeyManager.save('openai', 'replacement', true, {
        session,
        persistent: createBrokenStore(),
      }),
    ).toBe(false);
    expect(KeyManager.get('openai', { session, persistent })).toBe('session-key');
  });

  it('restores the destination when the old slot cannot be cleared', () => {
    const oldStore = createStore();
    oldStore.removeItem = () => {
      throw new Error('Storage write denied');
    };
    KeyManager.save('openai', 'persisted-key', true, { session: null, persistent });

    expect(
      KeyManager.save('openai', 'replacement', true, {
        session: oldStore,
        persistent,
      }),
    ).toBe(false);
    expect(KeyManager.get('openai', { session: null, persistent })).toBe('persisted-key');
  });

  it('reports an incomplete clear without reactivating the persisted key', () => {
    const key = PREFIX + 'gemini';
    session = createStore({ [key]: 'session-key' });
    persistent = createStore({ [key]: 'older-persisted-key' });
    persistent.removeItem = () => {
      throw new Error('Storage access denied');
    };

    expect(KeyManager.clear('gemini', { session, persistent })).toBe(false);
    expect(KeyManager.save('gemini', '', true, { session, persistent })).toBe(false);
    expect(KeyManager.get('gemini', { session, persistent })).toBe('session-key');
  });

  it('preserves the session key if browser storage access is blocked mid-session', () => {
    const key = PREFIX + 'gemini';
    session = createStore({ [key]: 'session-key' });
    persistent = createStore({ [key]: 'older-persisted-key' });
    vi.stubGlobal('localStorage', persistent);
    vi.stubGlobal('sessionStorage', session);
    try {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get() {
          throw new Error('Storage access denied');
        },
      });

      expect(KeyManager.save('gemini', 'replacement', false)).toBe(false);
      expect(KeyManager.clear('gemini')).toBe(false);
      expect(KeyManager.get('gemini')).toBe('session-key');
      expect(persistent.data.get(key)).toBe('older-persisted-key');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('leaves the destination untouched when it cannot be read for rollback', () => {
    const key = PREFIX + 'openrouter';
    session = createStore({ [key]: 'session-key' });
    persistent = createStore({ [key]: 'persisted-key' });
    persistent.getItem = () => {
      throw new Error('Storage read denied');
    };
    session.removeItem = () => {
      throw new Error('Storage removal denied');
    };

    expect(KeyManager.save('openrouter', 'replacement', true, { session, persistent })).toBe(false);
    expect(persistent.data.get(key)).toBe('persisted-key');
    expect(session.data.get(key)).toBe('session-key');
  });

  it('ignores whitespace-only legacy values when a persistent key exists', () => {
    session = createStore({ [PREFIX + 'openai']: '  ' });
    persistent = createStore({ [PREFIX + 'openai']: 'persisted-key' });
    expect(KeyManager.get('openai', { session, persistent })).toBe('persisted-key');
  });

  it('tolerates storage that throws', () => {
    const broken = { session: createBrokenStore(), persistent: createBrokenStore() };
    expect(KeyManager.get('gemini', broken)).toBeNull();
    expect(() => KeyManager.save('gemini', 'g', true, broken)).not.toThrow();
    expect(() => KeyManager.save('gemini', '', true, broken)).not.toThrow();
    expect(() => KeyManager.clear('gemini', broken)).not.toThrow();
  });

  it('falls back to the persisted key when the session area throws', () => {
    persistent = createStore({ [`${PREFIX}gemini`]: 'persisted' });
    expect(KeyManager.get('gemini', { session: createBrokenStore(), persistent })).toBe(
      'persisted',
    );
  });

  it('does not throw when Web Storage is unavailable', () => {
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('sessionStorage', undefined);
    try {
      expect(KeyManager.get('openai')).toBeNull();
      expect(() => KeyManager.save('openai', 'sk', true)).not.toThrow();
      expect(() => KeyManager.clear('openai')).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses the global localStorage and sessionStorage by default', () => {
    vi.stubGlobal('localStorage', persistent);
    vi.stubGlobal('sessionStorage', session);
    try {
      KeyManager.save('openrouter', 'or-key');
      expect(persistent.data.get(`${PREFIX}openrouter`)).toBe('or-key');
      KeyManager.save('openrouter', 'or-tab', false);
      expect(session.data.get(`${PREFIX}openrouter`)).toBe('or-tab');
      expect(persistent.data.has(`${PREFIX}openrouter`)).toBe(false);
      KeyManager.clear('openrouter');
      expect(KeyManager.get('openrouter')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('never logs key material', () => {
    const spies = ['log', 'info', 'warn', 'error', 'debug'].map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    const secret = 'sk-super-secret-value';
    KeyManager.save('openai', secret, true, { session, persistent });
    KeyManager.get('openai', { session, persistent });
    KeyManager.save('openai', '', true, { session, persistent });
    KeyManager.save('openai', secret, true, { session, persistent });
    KeyManager.clear('openai', { session, persistent });
    expect(spies.every((spy) => spy.mock.calls.length === 0)).toBe(true);
    expect(spies.every((spy) => !JSON.stringify(spy.mock.calls).includes(secret))).toBe(true);
  });
});
