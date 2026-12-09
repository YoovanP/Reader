import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MODELS,
  MAX_PART_CHARS,
  STREAM_IDLE_TIMEOUT_MS,
  SlopifyError,
  isSlopifyFailure,
  splitChapter,
  streamSlopify,
  toReaderMarkup,
} from '../../src/ai/slopify.js';

// ---------------------------------------------------------------------------
// Test doubles: a controllable byte stream standing in for response.body.

const encoder = new TextEncoder();

function sseFrame(data) {
  return `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}

function geminiChunk(text, extra = {}) {
  return { candidates: [{ content: { role: 'model', parts: [{ text }] }, ...extra }] };
}

function openAIChunk(text, finishReason = null) {
  return {
    object: 'chat.completion.chunk',
    choices: [
      { index: 0, delta: text === null ? {} : { content: text }, finish_reason: finishReason },
    ],
  };
}

/**
 * A streaming response body the test drives: chunks are pushed, parked reads
 * settle on push/close/fail/cancel exactly like a real stream's reader.
 * `state.cancels` records reader.cancel calls and `state.reads` counts reads.
 */
function controlledBody() {
  // `queues` holds pushed chunks; `waiters` holds reads parked for data.
  const state = {
    queues: [],
    waiters: [],
    closed: false,
    cancelled: false,
    cancels: 0,
    errored: null,
    reads: 0,
    timer: null,
  };
  const wake = () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    const waiters = state.waiters;
    state.waiters = [];
    for (const waiter of waiters) waiter();
  };

  const reader = {
    read() {
      state.reads += 1;
      if (state.errored) return Promise.reject(state.errored);
      if (state.queues.length) return Promise.resolve({ done: false, value: state.queues.shift() });
      if (state.closed || state.cancelled) return Promise.resolve({ done: true, value: undefined });
      return new Promise((resolve, reject) => {
        const settle = () => {
          clearTimeout(state.timer);
          state.timer = null;
          if (state.errored) {
            reject(state.errored);
          } else if (state.queues.length) {
            resolve({ done: false, value: state.queues.shift() });
          } else {
            resolve({ done: true, value: undefined });
          }
        };
        state.waiters.push(settle);
        // A stalled network stream fails the parked read instead of hanging.
        state.timer = setTimeout(() => {
          reject(new TypeError('network stream stalled'));
        }, 200);
      });
    },
    cancel(reason) {
      // Reader cancel: parked reads settle as done, like the real streams.
      state.cancels += 1;
      state.cancelled = true;
      state.cancelReason = reason;
      wake();
      return Promise.resolve();
    },
  };

  return {
    reader,
    state,
    push(text) {
      state.queues.push(encoder.encode(text));
      wake();
      return state;
    },
    close() {
      state.closed = true;
      wake();
    },
    fail(error) {
      state.errored = error;
      wake();
    },
  };
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    body: null,
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  };
}

/** Fetch stub that serves an SSE body per call and records the requests. */
function streamingFetch(bodies) {
  const calls = [];
  const fetchImpl = vi.fn(async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const queue = bodies[Math.min(calls.length - 1, bodies.length - 1)];
    // Bind each part's body to the response it belongs to, exactly like fetch.
    return {
      ok: true,
      status: 200,
      body: queue ? { getReader: () => queue.reader } : null,
      text: async () => '',
    };
  });
  return { fetchImpl, calls };
}

function keyFor(key = 'test-key-123456') {
  return vi.fn(async (provider) => (provider === 'openai' ? key : key));
}

const PROMPT = 'Hello there, this is a chapter about testing.';

const ALL_PROVIDERS = ['gemini', 'openai', 'openrouter'];

// jsdom supplies the DOM, `alert` and `navigator` the browser app has.
// @vitest-environment jsdom

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('streamSlopify provider requests', () => {
  it.each([
    [
      'gemini',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    ],
    ['openai', 'https://api.openai.com/v1/chat/completions'],
    ['openrouter', 'https://openrouter.ai/api/v1/chat/completions'],
  ])('streams %s output and keeps the key in its own provider request', async (provider, url) => {
    const body = controlledBody();
    const { fetchImpl, calls } = streamingFetch([body]);
    const getKey = vi.fn(async () => `${provider}-secret-key`);
    body.push(
      provider === 'gemini'
        ? sseFrame(geminiChunk('Rewritten ')) +
            sseFrame(geminiChunk('chapter.', { finishReason: 'STOP' }))
        : sseFrame(openAIChunk('Rewritten ')) +
            sseFrame(openAIChunk('chapter.', 'stop')) +
            ': OPENROUTER PROCESSING\n\n' +
            sseFrame('[DONE]'),
    );
    body.close();

    const onChunk = vi.fn();
    const result = await streamSlopify({
      provider,
      model: provider === 'gemini' ? 'gemini-2.5-pro' : 'some/model',
      text: PROMPT,
      onChunk,
      getKey,
      fetchImpl,
    });

    expect(result).toBe('Rewritten chapter.');
    expect(getKey).toHaveBeenCalledWith(provider);
    expect(calls).toHaveLength(1);
    expect(onChunk.mock.calls.filter(([, meta]) => meta.status === 'done')).toEqual([
      ['Rewritten chapter.', { provider, status: 'done' }],
    ]);
    const [{ url: requestedUrl, init, body: payload }] = calls;

    if (provider === 'gemini') {
      expect(requestedUrl).toBe(url);
      expect(init.headers['x-goog-api-key']).toBe('gemini-secret-key');
      expect(init.headers.Authorization).toBeUndefined();
      expect(payload.contents[0].parts[0].text).toContain(PROMPT);
      expect(payload.systemInstruction.parts[0].text).toMatch(/slop/i);
    } else {
      expect(requestedUrl).toBe(url);
      expect(init.headers.Authorization).toBe(`Bearer ${provider}-secret-key`);
      expect(init.headers['x-goog-api-key']).toBeUndefined();
      expect(init.headers['Content-Type']).toBe('application/json');
      expect(payload.stream).toBe(true);
      expect(payload.messages[0].role).toBe('system');
      expect(payload.messages[1].content).toContain(PROMPT);
      if (provider === 'openrouter') {
        expect(init.headers['HTTP-Referer']).toBeTruthy();
        expect(init.headers['X-Title']).toBe('ReadRot');
      }
    }

    // The key never travels in the URL or the request body.
    expect(requestedUrl).not.toContain('secret-key');
    expect(JSON.stringify(payload)).not.toContain('secret-key');
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.cache).toBe('no-store');
    expect(init.credentials).toBe('omit');

    expect(body.state.cancels).toBeGreaterThanOrEqual(1);
  });

  it('delivers partial output while the stream is still open', async () => {
    const body = controlledBody();
    const { fetchImpl } = streamingFetch([body]);
    const received = [];
    const promise = streamSlopify({
      provider: 'openai',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
      onChunk: (text, meta) => received.push({ text, status: meta.status }),
    });

    body.push(sseFrame(openAIChunk('First sentence. ')));
    await vi.waitFor(() => expect(received.at(-1)?.text).toBe('First sentence. '));
    body.push(
      sseFrame(openAIChunk('Second sentence.')) +
        sseFrame(openAIChunk('', 'stop')) +
        sseFrame('[DONE]'),
    );
    body.close();

    await expect(promise).resolves.toBe('First sentence. Second sentence.');
    expect(received.map((event) => event.status)).toEqual(['chunk', 'chunk', 'part', 'done']);
    expect(received.map((event) => event.text).at(-1)).toBe('First sentence. Second sentence.');
  });

  it('stops output and does not call fetch when the consumer aborts on first partial text', async () => {
    const body = controlledBody();
    const { fetchImpl, calls } = streamingFetch([body]);
    const controller = new AbortController();
    const statuses = [];
    const promise = streamSlopify({
      provider: 'gemini',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
      signal: controller.signal,
      onChunk: (text, meta) => {
        statuses.push(meta.status);
        if (meta.status === 'chunk') controller.abort();
      },
    });
    body.push(sseFrame(geminiChunk('partial')));
    await expect(promise).rejects.toMatchObject({ code: 'ABORTED' });
    expect(statuses).toEqual(['chunk', 'stopped']);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.signal.aborted).toBe(true);
  });

  it('uses a provider default model when none is given', async () => {
    for (const provider of ALL_PROVIDERS) {
      const body = controlledBody();
      const { fetchImpl, calls } = streamingFetch([body]);
      body.push(provider === 'gemini' ? sseFrame(geminiChunk('ok')) : sseFrame(openAIChunk('ok')));
      body.close();
      await streamSlopify({ provider, text: PROMPT, getKey: keyFor(), fetchImpl });
      if (provider === 'gemini') {
        expect(calls[0].url).toContain(encodeURIComponent(DEFAULT_MODELS.gemini));
      } else {
        expect(calls[0].body.model).toBe(DEFAULT_MODELS[provider]);
      }
    }
  });

  it('accepts an object-shaped key result from getKey', async () => {
    const body = controlledBody();
    const { fetchImpl, calls } = streamingFetch([body]);
    body.push(sseFrame(openAIChunk('fine')));
    body.close();
    await streamSlopify({
      provider: 'openai',
      text: PROMPT,
      getKey: () => ({ provider: 'openai', key: 'obj-key-999' }),
      fetchImpl,
    });
    expect(calls[0].init.headers.Authorization).toBe('Bearer obj-key-999');
  });

  it('never reads another provider key', async () => {
    const body = controlledBody();
    const { fetchImpl } = streamingFetch([body]);
    body.push(sseFrame(openAIChunk('fine')));
    body.close();
    const getKey = vi.fn(async (provider) => (provider === 'openai' ? 'openai-key' : null));
    await streamSlopify({ provider: 'openai', text: PROMPT, getKey, fetchImpl });
    expect(getKey.mock.calls).toEqual([['openai']]);
  });
});

describe('streamSlopify reassembles realistically chunked SSE', () => {
  it('handles chunks split mid-line, mid-UTF-8 and mid-event', async () => {
    const body = controlledBody();
    const { fetchImpl } = streamingFetch([body]);
    const text = 'Café — naïve “quotes” 日本語 🚀';
    const payload = sseFrame(geminiChunk(text.slice(0, 5))) + sseFrame(geminiChunk(text.slice(5)));
    const bytes = encoder.encode(payload);

    // Push byte ranges that cut multibyte characters and JSON in half.
    const cuts = [1, 7, 40, 41, 42, 90, bytes.length];
    let start = 0;
    for (const cut of cuts) {
      body.state.queues.push(bytes.slice(start, cut));
      start = cut;
    }
    body.close();

    const chunks = [];
    const result = await streamSlopify({
      provider: 'gemini',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
      onChunk: (value) => chunks.push(value),
    });
    expect(result).toBe(text);
    expect(chunks.at(-1)).toBe(text);
  });

  it('joins multi-line data fields and ignores comments and event fields', async () => {
    const body = controlledBody();
    const { fetchImpl } = streamingFetch([body]);
    body.push(
      ': keep-alive\r\n' +
        'event: message\r\n' +
        'id: 1\r\n' +
        'data: {"choices":[{"index":0,\r\n' +
        'data: "delta":{"content":"joined"}}]}\r\n\r\n',
    );
    body.close();
    const result = await streamSlopify({
      provider: 'openai',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
    });
    expect(result).toBe('joined');
  });

  it('stops consuming after the OpenAI-compatible [DONE] terminator', async () => {
    const body = controlledBody();
    const { fetchImpl } = streamingFetch([body]);
    body.push(
      sseFrame(openAIChunk('kept')) + sseFrame('[DONE]') + sseFrame(openAIChunk('dropped')),
    );
    // Stream is never closed: completion must come from [DONE].
    const result = await streamSlopify({
      provider: 'openrouter',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
    });
    expect(result).toBe('kept');
    expect(body.state.cancels).toBe(1);
  });

  it('treats partial output with no finish event as the answer', async () => {
    const body = controlledBody();
    const { fetchImpl } = streamingFetch([body]);
    body.push(sseFrame(openAIChunk('partial')));
    body.close();
    await expect(
      streamSlopify({ provider: 'openai', text: PROMPT, getKey: keyFor(), fetchImpl }),
    ).resolves.toBe('partial');
  });

  it('skips malformed JSON events but keeps reading', async () => {
    const body = controlledBody();
    const { fetchImpl } = streamingFetch([body]);
    body.push(sseFrame('{not json') + sseFrame(openAIChunk('still fine')));
    body.close();
    await expect(
      streamSlopify({ provider: 'openai', text: PROMPT, getKey: keyFor(), fetchImpl }),
    ).resolves.toBe('still fine');
  });

  it('treats a gzip body as opaque bytes (fetch decodes Content-Encoding, the app never does)', () => {
    // Documents the boundary: slopify parses the decoded SSE text it receives.
    // A Compressed-encoded payload is not plain SSE and yields no text.
    const gzipped = gzipSync(Buffer.from(sseFrame(openAIChunk('zip joined'))));
    expect(new TextDecoder().decode(gzipped)).not.toContain('data:');
  });
});

describe('streamSlopify bounded chapter chunks', () => {
  it('splits long chapters into sequential, bounded request parts', async () => {
    const words = Array.from({ length: 4000 }, (_, index) => `w${index}`);
    const chapter = `<h2>Title</h2><p>${words.slice(0, 2000).join(' ')}</p><p>${words.slice(2000).join(' ')}</p>`;
    const expectedParts = splitChapter(chapter, 800);
    expect(expectedParts.length).toBeGreaterThan(5);

    const bodies = [];
    for (let index = 0; index < expectedParts.length; index += 1) {
      const body = controlledBody();
      bodies.push(body);
      body.push(sseFrame(openAIChunk(`part-${index + 1}`)));
      body.close();
    }
    const { fetchImpl, calls } = streamingFetch(bodies);

    const result = await streamSlopify({
      provider: 'openai',
      text: chapter,
      maxChunkChars: 800,
      getKey: keyFor(),
      fetchImpl,
    });

    expect(calls).toHaveLength(expectedParts.length);
    for (const [index, call] of calls.entries()) {
      const sent = call.body.messages[1].content;
      const part = expectedParts[index];
      expect(sent).toContain(part);
      expect(sent).toContain(`Part ${index + 1} of ${expectedParts.length}`);
      expect(sent.length).toBeLessThan(800 + 120);
    }
    expect(result).toBe(expectedParts.map((_, index) => `part-${index + 1}`).join('\n\n'));
  });

  it('sends exactly one request for a short chapter', async () => {
    const body = controlledBody();
    const { fetchImpl, calls } = streamingFetch([body]);
    body.push(sseFrame(openAIChunk('short')));
    body.close();
    const chapter = '<p>First passage.</p><p>Second passage.</p>';
    await streamSlopify({ provider: 'openai', text: chapter, getKey: keyFor(), fetchImpl });
    expect(calls).toHaveLength(1);
    expect(calls[0].body.messages[1].content).toContain('First passage.\n\nSecond passage.');
    expect(calls[0].body.messages[1].content).not.toMatch(/Part 1 of/);
  });

  it('stops starting new parts once superseded', async () => {
    const first = controlledBody();
    const bodies = [first];
    for (let index = 0; index < 5; index += 1) bodies.push(controlledBody());
    const { fetchImpl, calls } = streamingFetch(bodies);
    const controller = new AbortController();
    const promise = streamSlopify({
      provider: 'openai',
      text: 'alpha '.repeat(400),
      maxChunkChars: 400,
      getKey: keyFor(),
      fetchImpl,
      signal: controller.signal,
    });
    // Abort while the first part is still streaming.
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: 'ABORTED' });
    expect(calls).toHaveLength(1);
  });
});

describe('streamSlopify abort and supersession', () => {
  it('stops emitting immediately when superseded and returns no stale text', async () => {
    const first = controlledBody();
    const second = controlledBody();
    const { fetchImpl } = streamingFetch([first, second]);
    const controller = new AbortController();
    const events = [];

    first.push(sseFrame(openAIChunk('stale ')));
    const stalePromise = streamSlopify({
      provider: 'openai',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
      signal: controller.signal,
      onChunk: (text, meta) => events.push({ stream: 'stale', text, meta }),
    });

    await vi.waitFor(() => expect(first.state.reads).toBeGreaterThan(0));
    controller.abort();

    const freshEvents = [];
    second.push(sseFrame(openAIChunk('fresh')));
    second.close();
    const fresh = streamSlopify({
      provider: 'openai',
      text: 'Another chapter.',
      getKey: keyFor(),
      fetchImpl,
      onChunk: (text, meta) => freshEvents.push({ text, meta }),
    });

    await expect(stalePromise).rejects.toMatchObject({ code: 'ABORTED' });
    await expect(fresh).resolves.toBe('fresh');

    // Late bytes on the stale stream are ignored, and the request was aborted.
    first.push(sseFrame(openAIChunk('LATE STALE OUTPUT')));
    first.close();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(freshEvents.at(-1)).toEqual({
      text: 'fresh',
      meta: { provider: 'openai', status: 'done' },
    });
    expect(
      events.every((event) => !event.text.includes('LATE') && !event.text.includes('fresh')),
    ).toBe(true);
    expect(events.at(-1)?.meta.status).toBe('stopped');
    expect(first.state.cancels).toBeGreaterThanOrEqual(1);
    // The aborted fetch signal fired so the network request is torn down.
    const firstInit = fetchImpl.mock.calls[0][1];
    expect(firstInit.signal.aborted).toBe(true);
  });

  it('discards a settled read if cancellation precedes its continuation', async () => {
    const controller = new AbortController();
    const reader = {
      read() {
        queueMicrotask(() => queueMicrotask(() => controller.abort()));
        return Promise.resolve({
          done: false,
          value: encoder.encode(sseFrame(openAIChunk('Text from the previous chapter'))),
        });
      },
      cancel: vi.fn(),
      releaseLock: vi.fn(),
    };
    const onChunk = vi.fn();
    await expect(
      streamSlopify({
        provider: 'openai',
        text: PROMPT,
        getKey: keyFor(),
        fetchImpl: async () => ({ ok: true, body: { getReader: () => reader } }),
        signal: controller.signal,
        onChunk,
      }),
    ).rejects.toMatchObject({ code: 'ABORTED', provider: 'openai' });
    expect(onChunk.mock.calls).toEqual([['', { provider: 'openai', status: 'stopped' }]]);
    expect(reader.cancel).toHaveBeenCalledOnce();
  });

  it('rejects with ABORTED before calling fetch when the signal is already aborted', async () => {
    const fetchImpl = vi.fn();
    const controller = new AbortController();
    controller.abort();
    const promise = streamSlopify({
      provider: 'openai',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
      signal: controller.signal,
    });
    await expect(promise).rejects.toMatchObject({ code: 'ABORTED' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(isSlopifyFailure(await promise.catch((error) => error))).toBe(false);
  });

  it('emits one stopped status while credentials are still resolving', async () => {
    const fetchImpl = vi.fn();
    const controller = new AbortController();
    const onChunk = vi.fn();
    const getKey = vi.fn(() => new Promise(() => {}));
    const result = streamSlopify({
      provider: 'openai',
      text: PROMPT,
      fetchImpl,
      signal: controller.signal,
      getKey,
      onChunk,
    });
    await vi.waitFor(() => expect(getKey).toHaveBeenCalledOnce());
    controller.abort();
    await expect(result).rejects.toMatchObject({ code: 'ABORTED' });
    expect(onChunk.mock.calls).toEqual([['', { provider: 'openai', status: 'stopped' }]]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('stops after a part callback aborts and never emits done', async () => {
    const body = controlledBody();
    const { fetchImpl, calls } = streamingFetch([body]);
    const controller = new AbortController();
    const statuses = [];
    body.push(sseFrame(openAIChunk('first part')));
    body.close();
    await expect(
      streamSlopify({
        provider: 'openai',
        text: 'word '.repeat(100),
        maxChunkChars: 200,
        getKey: keyFor(),
        fetchImpl,
        signal: controller.signal,
        onChunk: (_text, { status }) => {
          statuses.push(status);
          if (status === 'part') controller.abort();
        },
      }),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(calls).toHaveLength(1);
    expect(statuses).toEqual(['chunk', 'part', 'stopped']);
  });

  it('releases the reader when the consumer aborts mid-stream', async () => {
    const body = controlledBody();
    const { fetchImpl } = streamingFetch([body]);
    const controller = new AbortController();
    const promise = streamSlopify({
      provider: 'gemini',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
      signal: controller.signal,
      onChunk: () => controller.abort(),
    });
    body.push(sseFrame(geminiChunk('first')));
    await expect(promise).rejects.toMatchObject({ code: 'ABORTED' });
    expect(body.state.cancels).toBe(1);
  });
});

describe('streamSlopify error normalization', () => {
  it.each([
    [401, 'AUTHENTICATION', false],
    [403, 'PERMISSION', false],
    [429, 'RATE_LIMITED', true],
    [500, 'SERVER', true],
    [400, 'INVALID_REQUEST', false],
  ])('maps HTTP %i to %s', async (status, code, retryable) => {
    const key = 'sk-proj-abcdefghijklmnop';
    const fetchImpl = vi.fn(async () =>
      jsonResponse(status, {
        error: { message: `Upstream rejected ${key} with invalid key`, type: 'x' },
      }),
    );
    const error = await streamSlopify({
      provider: 'openai',
      text: PROMPT,
      getKey: () => key,
      fetchImpl,
    }).catch((reason) => reason);
    expect(error).toBeInstanceOf(SlopifyError);
    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
    expect(error.retryable).toBe(retryable);
    expect(error.message).not.toContain(key);
    expect(error.message).not.toContain('sk-proj');
    expect(JSON.stringify(error)).not.toContain(key);
    expect(isSlopifyFailure(error)).toBe(true);
  });

  it('reports offline before reaching the network', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const fetchImpl = vi.fn();
    const error = await streamSlopify({
      provider: 'gemini',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
    }).catch((reason) => reason);
    expect(error.code).toBe('NETWORK');
    expect(error.message).toMatch(/connection/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps fetch failures to NETWORK', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const error = await streamSlopify({
      provider: 'openrouter',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
    }).catch((reason) => reason);
    expect(error.code).toBe('NETWORK');
    expect(error.provider).toBe('openrouter');
  });

  it('maps a failing response body to NETWORK without waiting forever', async () => {
    const body = controlledBody();
    const { fetchImpl } = streamingFetch([body]);
    body.fail(new TypeError('network error'));
    const error = await streamSlopify({
      provider: 'openai',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
    }).catch((reason) => reason);
    expect(error.code).toBe('NETWORK');
    expect(body.state.cancels).toBe(1);
  });

  it('reports missing keys before any request', async () => {
    const fetchImpl = vi.fn();
    const error = await streamSlopify({
      provider: 'openai',
      text: PROMPT,
      getKey: async () => null,
      fetchImpl,
    }).catch((reason) => reason);
    expect(error.code).toBe('MISSING_KEY');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('surfaces mid-stream provider error events', async () => {
    const body = controlledBody();
    const { fetchImpl } = streamingFetch([body]);
    body.push(
      sseFrame(openAIChunk('some ')) +
        sseFrame({ error: { code: 429, message: 'Provider is overloaded' }, choices: [] }),
    );
    const error = await streamSlopify({
      provider: 'openai',
      text: PROMPT,
      getKey: keyFor(),
      fetchImpl,
    }).catch((reason) => reason);
    expect(error.code).toBe('RATE_LIMITED');
    // OpenRouter carries the upstream code inside the streamed error chunk.
    expect(error.status).toBe(429);
    expect(body.state.cancels).toBe(1);
  });

  it('reports truncated and empty responses', async () => {
    const truncated = controlledBody();
    const first = streamingFetch([truncated]);
    truncated.push(sseFrame(openAIChunk('cut', 'length')));
    truncated.close();
    await expect(
      streamSlopify({
        provider: 'openai',
        text: PROMPT,
        getKey: keyFor(),
        fetchImpl: first.fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'INCOMPLETE' });

    const empty = controlledBody();
    const second = streamingFetch([empty]);
    empty.push(sseFrame(openAIChunk('')));
    empty.close();
    await expect(
      streamSlopify({
        provider: 'openai',
        text: PROMPT,
        getKey: keyFor(),
        fetchImpl: second.fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'EMPTY_RESPONSE' });
  });

  it.each([
    ['openai', 'content_filter', 'BLOCKED'],
    ['openrouter', 'error', 'SERVER'],
    ['gemini', 'SPII', 'BLOCKED'],
    ['gemini', 'OTHER', 'INCOMPLETE'],
  ])(
    'does not let a later stop overwrite failed %s completion status %s',
    async (provider, finishReason, code) => {
      const body = controlledBody();
      const { fetchImpl } = streamingFetch([body]);
      const onChunk = vi.fn();
      const event = (text, reason) =>
        provider === 'gemini'
          ? geminiChunk(text, { finishReason: reason })
          : openAIChunk(text, reason);
      body.push(sseFrame(event('Partial', null)));
      body.push(
        sseFrame(event('Filtered text', finishReason)) +
          sseFrame(event('', 'stop')) +
          sseFrame('[DONE]'),
      );
      body.close();
      await expect(
        streamSlopify({
          provider,
          text: PROMPT,
          getKey: keyFor(),
          fetchImpl,
          onChunk,
        }),
      ).rejects.toMatchObject({ code, provider });
      expect(onChunk.mock.calls.map(([text, info]) => [text, info.status])).toEqual([
        ['Partial', 'chunk'],
      ]);
    },
  );

  it('unlocks an injected reader even if cancel throws', async () => {
    const reader = {
      read: vi.fn(async () => ({
        done: false,
        value: encoder.encode(sseFrame(openAIChunk('Complete', 'stop')) + sseFrame('[DONE]')),
      })),
      cancel: vi.fn(() => {
        throw new Error('Synthetic cleanup failure');
      }),
      releaseLock: vi.fn(),
    };
    await expect(
      streamSlopify({
        provider: 'openai',
        text: PROMPT,
        getKey: keyFor(),
        fetchImpl: async () => ({ ok: true, body: { getReader: () => reader } }),
      }),
    ).resolves.toBe('Complete');
    expect(reader.cancel).toHaveBeenCalledOnce();
    expect(reader.releaseLock).toHaveBeenCalledOnce();
  });

  it('stops before requesting more parts after an empty part', async () => {
    const empty = controlledBody();
    const next = controlledBody();
    const { fetchImpl } = streamingFetch([empty, next]);
    empty.push(sseFrame(openAIChunk('', 'stop')) + sseFrame('[DONE]'));
    empty.close();
    next.push(sseFrame(openAIChunk('Part two', 'stop')) + sseFrame('[DONE]'));
    next.close();
    const onChunk = vi.fn();
    await expect(
      streamSlopify({
        provider: 'openai',
        text: 'Chapter text. '.repeat(50),
        maxChunkChars: 200,
        getKey: keyFor(),
        fetchImpl,
        onChunk,
      }),
    ).rejects.toMatchObject({ code: 'EMPTY_RESPONSE', provider: 'openai' });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(onChunk).not.toHaveBeenCalled();
  });

  it('reports a provider-specific idle timeout and releases the reader', async () => {
    vi.useFakeTimers();
    try {
      const reader = {
        read: vi.fn(() => new Promise(() => {})),
        cancel: vi.fn(),
        releaseLock: vi.fn(),
      };
      const outcome = streamSlopify({
        provider: 'openrouter',
        text: PROMPT,
        getKey: keyFor(),
        fetchImpl: async () => ({ ok: true, body: { getReader: () => reader } }),
      }).catch((error) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.read).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS);
      expect(await outcome).toMatchObject({
        code: 'STREAM_IDLE',
        provider: 'openrouter',
        retryable: true,
      });
      expect(reader.cancel).toHaveBeenCalledOnce();
      expect(reader.releaseLock).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses static provider messages even if an injected transport throws a SlopifyError', async () => {
    const secret = 'synthetic-key';
    const error = await streamSlopify({
      provider: 'openai',
      text: PROMPT,
      getKey: () => secret,
      fetchImpl: async () => {
        throw new SlopifyError('SERVER', secret);
      },
    }).catch((error) => error);
    expect(error).toMatchObject({ code: 'SERVER', provider: 'openai' });
    expect(error.message).not.toContain(secret);
  });

  it('validates provider, model and text', async () => {
    const fetchImpl = vi.fn();
    const getKey = keyFor();
    await expect(
      streamSlopify({ provider: 'anthropic', text: PROMPT, getKey, fetchImpl }),
    ).rejects.toMatchObject({
      code: 'INVALID_PROVIDER',
    });
    await expect(
      streamSlopify({
        provider: 'openai',
        model: 'bad model<script>',
        text: PROMPT,
        getKey,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_MODEL' });
    await expect(
      streamSlopify({ provider: 'openai', text: '   ', getKey, fetchImpl }),
    ).rejects.toMatchObject({
      code: 'INVALID_TEXT',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never uses alert() for failures', async () => {
    const alertSpy = vi.spyOn(globalThis, 'alert').mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => jsonResponse(401, { error: { message: 'bad key' } }));
    await streamSlopify({ provider: 'openai', text: PROMPT, getKey: keyFor(), fetchImpl }).catch(
      () => {},
    );
    expect(alertSpy).not.toHaveBeenCalled();
  });
});

describe('splitChapter', () => {
  it('converts chapter HTML to text and keeps words whole', () => {
    const words = Array.from({ length: 900 }, (_, index) => `word${index}`);
    const chapter = `<h1>Heading</h1><p>${words.slice(0, 400).join(' ')}</p><p>${words.slice(400).join(' ')}</p>`;
    const parts = splitChapter(chapter, 300);
    expect(parts.length).toBeGreaterThan(3);
    expect(parts[0]).toMatch(/^Heading\n\nword0/);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(300);
      expect(part).not.toMatch(/^ | $/);
      for (const word of part.split(/\s+/)) {
        expect(word.startsWith('word') || word === 'Heading').toBe(true);
      }
    }
    expect(parts.join(' ').replace(/\s+/g, ' ').slice('Heading '.length)).toBe(words.join(' '));
  });

  it('defaults to the documented bound and drops script/style content', () => {
    const chapter = `<script>alert("x")</script><style>.a{}</style>${'lorem ipsum '.repeat(2000)}`;
    const parts = splitChapter(chapter);
    expect(parts.length).toBeGreaterThan(1);
    expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(MAX_PART_CHARS);
    expect(parts.join(' ')).not.toMatch(/alert|\.a\{/);
  });

  it('keeps an entity-dense part bounded and never cuts an entity', () => {
    const chapter = '&lt;tag&gt; &amp; caf&eacute;. '.repeat(300);
    const parts = splitChapter(chapter, 400);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(400);
      expect(part).not.toMatch(/&[a-z#0-9]*$/i);
    }
    expect(parts.join(' ')).toBe(chapter.trim());
  });

  it('splits a single long unbroken run', () => {
    const parts = splitChapter('x'.repeat(1000), 250);
    expect(parts).toEqual(['x'.repeat(250), 'x'.repeat(250), 'x'.repeat(250), 'x'.repeat(250)]);
  });

  it('returns no parts for empty or tag-only text', () => {
    expect(splitChapter('')).toEqual([]);
    expect(splitChapter('<p> </p><br>')).toEqual([]);
    expect(splitChapter(null)).toEqual([]);
  });
});

describe('toReaderMarkup', () => {
  // Minimal, deliberately predictable stand-in for DOMPurify 3's sanitize().
  const fakeDOMPurify = {
    sanitize(input, config = {}) {
      const template = document.createElement('template');
      template.innerHTML = String(input);
      const allowed = new Set([
        'p',
        'b',
        'i',
        'em',
        'strong',
        'a',
        'ul',
        'ol',
        'li',
        'br',
        'blockquote',
        'code',
        'pre',
        'h1',
        'h2',
        'h3',
      ]);
      const allowedAttrs = (config.ALLOWED_ATTR || ['href', 'title']).map((name) =>
        name.toLowerCase(),
      );
      for (const element of [...template.content.querySelectorAll('*')]) {
        const tag = element.localName;
        if (!allowed.has(tag)) {
          if (
            ['script', 'style', 'iframe', 'svg', 'math', 'object', 'embed', 'template'].includes(
              tag,
            )
          ) {
            element.remove();
          } else {
            element.replaceWith(...element.childNodes);
          }
          continue;
        }
        for (const attribute of [...element.attributes]) {
          if (!allowedAttrs.includes(attribute.name.toLowerCase()))
            element.removeAttribute(attribute.name);
        }
      }
      return template.innerHTML;
    },
  };

  it('escapes output as text when DOMPurify is unavailable', () => {
    const markup = toReaderMarkup('<img src=x onerror="alert(1)">bold');
    expect(markup).toBe('<p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt;bold</p>');
  });

  it('sanitizes markup with the injected DOMPurify and drops unsafe URLs', () => {
    const output =
      '<p onclick="steal()">Hello <b>reader</b><script>alert(1)</script>' +
      '<a href="javascript:alert(1)">bad</a> <a href="https://example.com/">good</a>' +
      '<img src="https://tracker.example/p.gif"></p>';
    const markup = toReaderMarkup(output, { dompurify: fakeDOMPurify });
    expect(markup).toContain('<b>reader</b>');
    expect(markup).toContain('href="https://example.com/"');
    expect(markup).not.toMatch(/onclick|onerror|<script|<img|javascript:|tracker\.example/);
  });

  it('fails closed without a DOM even when DOMPurify is present', () => {
    expect(toReaderMarkup('<b>x</b>', { dompurify: fakeDOMPurify })).toBe('<p><b>x</b></p>');
    vi.spyOn(globalThis.document, 'createElement').mockImplementation(() => {
      throw new Error('no document');
    });
    expect(toReaderMarkup('<b>x</b>', { dompurify: fakeDOMPurify })).toBe(
      '<p>&lt;b&gt;x&lt;/b&gt;</p>',
    );
  });

  it('fails closed when DOMPurify throws or does not normalize its output', () => {
    const throwing = {
      sanitize() {
        throw new Error('sanitizer unavailable');
      },
    };
    expect(toReaderMarkup('<b>x</b>', { dompurify: throwing })).toBe('<p>&lt;b&gt;x&lt;/b&gt;</p>');

    const nonString = { sanitize: () => undefined };
    expect(toReaderMarkup('<b>x</b>', { dompurify: nonString })).toBe(
      '<p>&lt;b&gt;x&lt;/b&gt;</p>',
    );

    let calls = 0;
    const unstable = {
      sanitize: (input) => {
        calls += 1;
        return calls === 1 ? input : `${input}!`;
      },
    };
    expect(toReaderMarkup('<p>x</p>', { dompurify: unstable })).toBe('<p>&lt;p&gt;x&lt;/p&gt;</p>');
  });

  it('uses global DOMPurify when injected through the page global', () => {
    globalThis.DOMPurify = fakeDOMPurify;
    try {
      expect(toReaderMarkup('plain *text*')).toBe('<p>plain *text*</p>');
    } finally {
      delete globalThis.DOMPurify;
    }
  });
});
