/**
 * Streamed "slopify" chapter rewrite for Gemini, OpenAI and OpenRouter.
 *
 * Contract (docs/contracts.md, "API keys and AI"):
 * - `streamSlopify` is the provider request layer. It reads the selected
 *   provider's key through the injected `getKey(provider)` so Wave 2 can
 *   supply `KeyManager.get` without this module importing W1-B code.
 * - The key travels only in the provider request headers (never a URL or
 *   body). It never appears in errors, results, or reader markup.
 * - Long chapters are split into bounded parts with word boundaries, and no
 *   HTTP round trip is started before the previous one has finished.
 * - Every request carries an AbortSignal. Superseding a stream stops output
 *   immediately, so a stale stream can never write into a newly selected
 *   chapter or mode; the reader is always released.
 * - Model output is treated as text. The optional reader markup helper renders
 *   it through DOMPurify and fails closed when DOMPurify is unavailable or the
 *   sanitizer does not prove its output safe.
 */

export const PROVIDERS = Object.freeze(['gemini', 'openai', 'openrouter']);

export const DEFAULT_MODELS = Object.freeze({
  gemini: 'gemini-2.5-flash',
  openai: 'gpt-4.1-mini',
  openrouter: 'google/gemini-2.5-flash',
});

/** Maximum source characters of a chapter sent in one request part. */
export const MAX_PART_CHARS = 6000;

/** Time allowed for the request to receive response headers. */
export const REQUEST_TIMEOUT_MS = 120_000;

/** Time allowed between successive stream reads before the stream is abandoned. */
export const STREAM_IDLE_TIMEOUT_MS = 60_000;

const OPENAI_CHAT_URL = 'https://api.openai.com/v1/chat/completions';
const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';
const OPENROUTER_REFERER = 'https://readrot.app';
const OPENROUTER_TITLE = 'ReadRot';

const SYSTEM_INSTRUCTION = [
  'You are a text transformation helper inside a reading app.',
  'Convert the chapter the user sends into lively, conversational "slop" prose:',
  'keep every fact, name, number, and argument, but make it punchy, informal,',
  'and easy to skim. Never add commentary about the transformation.',
  'Reply with the rewritten text only, as plain prose without markdown headers.',
  'If the chapter arrives in numbered parts, each part is independent: rewrite',
  'only that part and do not describe it or mention the numbering.',
].join(' ');

const ERROR_MESSAGES = Object.freeze({
  INVALID_ARGUMENT: 'The slopify request is not configured correctly.',
  INVALID_PROVIDER: 'That AI provider is not supported.',
  INVALID_MODEL: 'That AI model name is not valid.',
  INVALID_TEXT: 'There is no chapter text to rewrite.',
  INVALID_CHUNK_SIZE: 'The chapter chunk size is not valid.',
  MISSING_KEY: 'Add your API key for this provider before rewriting.',
  AUTHENTICATION: 'The provider rejected the API key. Check it in AI settings.',
  PERMISSION: 'This API key is not allowed to use the selected model.',
  RATE_LIMITED: 'The provider is rate limiting this key. Wait a moment and try again.',
  QUOTA: 'The provider reports that this account is out of credits or quota.',
  INVALID_MODEL_REQUEST: 'The provider rejected the selected model. Choose another model.',
  INVALID_REQUEST: 'The provider rejected the request.',
  NOT_FOUND: 'The provider could not find the selected model.',
  SERVER: 'The provider had a temporary problem. Try again shortly.',
  TIMEOUT: 'The provider took too long to respond. Try again.',
  STREAM_IDLE: 'The provider stopped sending data. Try again.',
  NETWORK: 'The provider could not be reached. Check your connection and try again.',
  EMPTY_RESPONSE: 'The provider returned no text.',
  BAD_RESPONSE: 'The provider returned an unreadable response.',
  INCOMPLETE: 'The provider ended the stream before the chapter was finished.',
  ABORTED: 'The rewrite was stopped.',
  INTERNAL: 'The rewrite could not be completed.',
});

const STATUS_ERROR_CODES = Object.freeze({
  400: 'INVALID_REQUEST',
  401: 'AUTHENTICATION',
  402: 'QUOTA',
  403: 'PERMISSION',
  404: 'NOT_FOUND',
  413: 'INVALID_REQUEST',
  422: 'INVALID_REQUEST',
  429: 'RATE_LIMITED',
});

export class SlopifyError extends Error {
  constructor(code, message, { status = null, retryable = false, provider = null } = {}) {
    super(message || ERROR_MESSAGES[code] || ERROR_MESSAGES.INTERNAL);
    this.name = 'SlopifyError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.provider = provider;
  }
}

export function isAbortError(error) {
  if (!error) return false;
  if (error instanceof SlopifyError) return error.code === 'ABORTED';
  return error.name === 'AbortError';
}

/** Abort errors are the expected outcome of supersession/cancel, never failures. */
export function isSlopifyFailure(error) {
  return error instanceof SlopifyError && error.code !== 'ABORTED';
}

function throwIfAborted(signal, provider) {
  if (signal?.aborted) {
    throw new SlopifyError('ABORTED', ERROR_MESSAGES.ABORTED, { provider });
  }
}

function sanitizeModelName(model) {
  if (typeof model !== 'string' || !model.trim()) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(model.trim())) return null;
  return model.trim();
}

function credentialFromKey(raw) {
  if (raw === null || raw === undefined) return null;
  let credential = typeof raw === 'string' ? raw.trim() : '';
  if (!credential && typeof raw === 'object') {
    credential = typeof raw.key === 'string' ? raw.key.trim() : '';
  }
  return credential || null;
}

function credentialHeaders(provider, credential) {
  if (provider === 'gemini') {
    // Google's documented header alternative to the `?key=` query parameter.
    // Headers avoid leaking the key into URLs, referrers, and logs.
    return { 'x-goog-api-key': credential };
  }
  const headers = { Authorization: `Bearer ${credential}` };
  if (provider === 'openrouter') {
    // Optional attribution headers documented by OpenRouter.
    headers['HTTP-Referer'] = OPENROUTER_REFERER;
    headers['X-Title'] = OPENROUTER_TITLE;
  }
  return headers;
}

function providerRequest(provider, model, instruction, headers) {
  const baseHeaders = { 'Content-Type': 'application/json', ...headers };
  if (provider === 'gemini') {
    return {
      url: `${GEMINI_BASE_URL}${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      headers: baseHeaders,
      body: {
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents: [{ role: 'user', parts: [{ text: instruction }] }],
      },
    };
  }
  return {
    url: provider === 'openrouter' ? OPENROUTER_CHAT_URL : OPENAI_CHAT_URL,
    headers: baseHeaders,
    body: {
      model,
      stream: true,
      messages: [
        { role: 'system', content: SYSTEM_INSTRUCTION },
        { role: 'user', content: instruction },
      ],
    },
  };
}

function buildInstruction(part, index, total) {
  const heading = part.title ? `Chapter title: ${part.title}\n\n` : '';
  if (total <= 1) {
    return `${heading}Chapter text to rewrite:\n\n${part.text}`;
  }
  return `Part ${index + 1} of ${total} of the chapter.\n\n${heading}Chapter text to rewrite:\n\n${part.text}`;
}

/**
 * Split chapter HTML into bounded plain-text parts without cutting words.
 * Block-level tags become newlines so paragraphs survive the text conversion.
 * Parts are measured in source characters; entity-heavy text shrinks the
 * budget by its worst-case decoding ratio so decoded text never exceeds
 * `maxChars` either. Only a single run longer than the budget is hard-split.
 */
export function splitChapter(text, maxChars = MAX_PART_CHARS) {
  if (!Number.isInteger(maxChars) || maxChars < 200) {
    throw new SlopifyError('INVALID_CHUNK_SIZE', ERROR_MESSAGES.INVALID_CHUNK_SIZE);
  }

  const source = String(text ?? '')
    .replace(/<(?:script|style|template)\b[\s\S]*?<\/(?:script|style|template)\s*>/gi, ' ')
    // Block boundaries first, otherwise a closer's " " glues the next block
    // to the previous one ("Heading" + "Text").
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|tr|section|article|blockquote|figcaption|pre)>/gi, '\n\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!source) {
    return [];
  }

  const entityPattern = /&(?:#x[a-f0-9]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});/gi;
  const entities = source.match(entityPattern) || [];
  const entityChars = entities.reduce((sum, entity) => sum + entity.length, 0);
  const longestEntity = entities.reduce((longest, entity) => Math.max(longest, entity.length), 0);
  // Source characters per decoded character is at least 1 - entityChars/source.
  let budget = (maxChars * (source.length - entityChars)) / source.length;
  if (longestEntity > 64 && entityChars) {
    budget = Math.min(budget, maxChars - entityChars);
  }
  budget = Math.max(Math.floor(budget), 1);

  // A "word" is an entity, or any run of non-space characters.
  const parts = [];
  for (const paragraph of source.split(/\n+/)) {
    let current = '';
    let weight = 0;
    for (const match of paragraph.matchAll(/\S+/g)) {
      const word = match[0];
      if (current && weight + 1 + word.length > budget) {
        parts.push(current);
        current = '';
        weight = 0;
      }
      // A single run longer than the budget (e.g. a URL) stays whole.
      current += (current ? ' ' : '') + word;
      weight += word.length + (weight ? 1 : 0);
    }
    if (current) parts.push(current);
  }

  // Safety net: an entity never decodes to more characters than its source
  // length, so hard-splitting an over-long part keeps every decoded part bounded.
  return parts.flatMap((part) => {
    if (part.length <= maxChars) return [part];
    const slices = [];
    for (let start = 0; start < part.length; start += maxChars) {
      slices.push(part.slice(start, start + maxChars));
    }
    return slices;
  });
}

function createSSEProcessor(onEvent) {
  let buffer = '';
  let dataLines = [];
  let skipRest = false;

  const dispatch = () => {
    if (dataLines.length) {
      const data = dataLines.join('\n');
      dataLines = [];
      if (onEvent(data) === false) skipRest = true;
    }
  };

  const processLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return; // keep-alive comment, e.g. OpenRouter's
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== 'data') return; // event/id/retry fields are not needed
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    dataLines.push(value);
  };

  return {
    push(text) {
      if (skipRest) return;
      buffer += text;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        processLine(line);
        if (skipRest) {
          buffer = '';
          return;
        }
        newline = buffer.indexOf('\n');
      }
    },
    flush() {
      if (!skipRest && buffer) {
        processLine(buffer);
        buffer = '';
      }
      if (!skipRest) dispatch();
    },
    get done() {
      return skipRest;
    },
  };
}

function parseJSON(data) {
  try {
    return JSON.parse(data);
  } catch {
    return { __readrotUnparsed: data };
  }
}

function applyEvent(data, provider, state) {
  if (state.done) return false;
  if (data === '[DONE]') {
    // OpenAI-compatible terminators: nothing after this belongs to the answer.
    state.done = true;
    return false;
  }
  if (!data) return true;

  const event = parseJSON(data);
  if (typeof event !== 'object' || event === null) return true;

  if (provider === 'gemini') {
    applyGeminiEvent(event, state);
  } else {
    applyChatEvent(event, state);
  }
  return !state.done;
}

function applyGeminiEvent(event, state) {
  if (event.error) {
    throw providerError('gemini', 200, event.error);
  }
  const blockReason = event.promptFeedback?.blockReason;
  if (blockReason) {
    throw new SlopifyError('INVALID_REQUEST', 'The provider blocked the chapter text.', {
      provider: 'gemini',
    });
  }
  const candidate = Array.isArray(event.candidates) ? event.candidates[0] : null;
  if (!candidate) return;
  const parts = candidate.content?.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (typeof part?.text === 'string' && part.text) state.emit(part.text);
    }
  }
  if (candidate.finishReason) {
    state.finishReason = candidate.finishReason;
  }
}

function applyChatEvent(event, state) {
  if (event.error) {
    throw providerError(state.provider, 200, event.error);
  }
  const choice = Array.isArray(event.choices) ? event.choices[0] : null;
  const content = choice?.delta?.content;
  if (typeof content === 'string' && content) state.emit(content);
  const finish = choice?.finish_reason;
  if (finish === 'error') return;
  if (finish && finish !== 'null') {
    state.finishReason = finish;
  }
}

const BLOCKED_FINISH_REASONS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT']);
const TRUNCATED_FINISH_REASONS = new Set(['length', 'MAX_TOKENS', 'LENGTH']);

function providerError(provider, status, body) {
  const detail = body && typeof body === 'object' ? body.error || body : null;
  const message = sanitizeProviderMessage(detail?.message);
  // Mid-stream error events carry a 200 status but keep the upstream code
  // (OpenRouter reports e.g. 429 inside the chunk), so honour it when present.
  const embedded = Number(detail?.code);
  if ((!status || status === 200) && Number.isInteger(embedded) && embedded >= 400) {
    status = embedded;
  }
  let code = status ? STATUS_ERROR_CODES[status] : undefined;
  if (!code) {
    if (detail?.code === 'API_KEY_INVALID' || detail?.status === 'UNAUTHENTICATED') {
      code = 'AUTHENTICATION';
    } else if (detail?.status === 'RESOURCE_EXHAUSTED' || detail?.code === 'RATE_LIMIT') {
      code = 'RATE_LIMITED';
    } else {
      // Keep the code set closed for the UI; the provider text still shows.
      code = status && status < 500 ? 'INVALID_REQUEST' : 'SERVER';
    }
  }
  const retryable = code === 'RATE_LIMITED' || code === 'SERVER' || code === 'TIMEOUT';
  const fallback = ERROR_MESSAGES[code] || ERROR_MESSAGES.INTERNAL;
  return new SlopifyError(code, message || fallback, {
    status: status || null,
    retryable,
    provider,
  });
}

/** Provider messages are display strings; strip anything that looks secret-like. */
function sanitizeProviderMessage(message) {
  if (typeof message !== 'string') return '';
  return message
    .replace(/\b(?:Bearer\s+)?(?:sk|gsk|xai|AIza)[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function withTimeout(promise, ms, onTimeout, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timedOut = true;
      onTimeout();
      reject(new SlopifyError('TIMEOUT', ERROR_MESSAGES.TIMEOUT, { retryable: true }));
    }, ms);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new SlopifyError('ABORTED', ERROR_MESSAGES.ABORTED));
    };
    const finish = (fn) => (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      // A read that settles after its deadline or abort may only resolve.
      if (fn === reject && (timedOut || signal?.aborted)) {
        resolve(value);
        return;
      }
      fn(value);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    promise.then(finish(resolve), finish(reject));
  });
}

function normalizeThrown(error, provider, signal, controller, teardownCode = 'TIMEOUT') {
  if (error instanceof SlopifyError) return error;
  // The fetch was aborted by the caller even if the stream surfaced it as a
  // generic TypeError before our own abort checks ran.
  if (signal?.aborted) {
    return new SlopifyError('ABORTED', ERROR_MESSAGES.ABORTED, { provider });
  }
  if (isAbortError(error)) {
    return new SlopifyError('ABORTED', ERROR_MESSAGES.ABORTED, { provider });
  }
  if (controller?.signal.aborted) {
    // An abort after a successful response was our own teardown (a deadline,
    // an idle stream or a completed part), not a network failure.
    return new SlopifyError(teardownCode, ERROR_MESSAGES[teardownCode], {
      provider,
      retryable: true,
    });
  }
  return new SlopifyError('NETWORK', ERROR_MESSAGES.NETWORK, { provider, retryable: true });
}

function isOffline() {
  const navigatorObject = typeof globalThis !== 'undefined' ? globalThis.navigator : undefined;
  return navigatorObject?.onLine === false;
}

async function readErrorBody(response) {
  try {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return { error: { message: sanitizeProviderMessage(text) } };
    }
  } catch {
    return null;
  }
}

async function requestPart({
  provider,
  model,
  instruction,
  credential,
  fetchImpl,
  signal,
  onPartial,
}) {
  throwIfAborted(signal, provider);
  if (isOffline()) {
    throw new SlopifyError('NETWORK', ERROR_MESSAGES.NETWORK, { provider, retryable: true });
  }

  const controller = new AbortController();
  let timedOut = false;
  const forwardAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  signal?.addEventListener?.('abort', forwardAbort, { once: true });

  const { url, headers, body } = providerRequest(
    provider,
    model,
    instruction,
    credentialHeaders(provider, credential),
  );

  let response;
  try {
    response = await withTimeout(
      Promise.resolve().then(() =>
        fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
          cache: 'no-store',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
        }),
      ),
      REQUEST_TIMEOUT_MS,
      () => {
        timedOut = true;
        controller.abort();
      },
      null,
    );
  } catch (error) {
    signal?.removeEventListener?.('abort', forwardAbort);
    controller.abort();
    if (timedOut) {
      throw new SlopifyError('TIMEOUT', ERROR_MESSAGES.TIMEOUT, { provider, retryable: true });
    }
    throw normalizeThrown(error, provider, signal);
  }

  if (!response || response.ok !== true) {
    const status = Number(response?.status) || 0;
    const payload = await readErrorBody(response);
    signal?.removeEventListener?.('abort', forwardAbort);
    controller.abort();
    throw providerError(provider, status, payload);
  }

  const reader = response.body?.getReader?.();
  if (!reader) {
    signal?.removeEventListener?.('abort', forwardAbort);
    controller.abort();
    throw new SlopifyError('BAD_RESPONSE', ERROR_MESSAGES.BAD_RESPONSE, { provider });
  }

  const state = {
    provider,
    done: false,
    finishReason: null,
    text: '',
    emit(chunk) {
      state.text += chunk;
      state.dirty = true;
    },
    dirty: false,
  };
  const sse = createSSEProcessor((data) => applyEvent(data, provider, state));
  const decoder = new TextDecoder('utf-8');
  let timedOutReading = false;

  try {
    for (;;) {
      throwIfAborted(signal, provider);
      if (timedOutReading) {
        throw new SlopifyError('STREAM_IDLE', ERROR_MESSAGES.STREAM_IDLE, {
          provider,
          retryable: true,
        });
      }
      let read;
      try {
        read = await withTimeout(
          reader.read(),
          STREAM_IDLE_TIMEOUT_MS,
          () => {
            timedOutReading = true;
            controller.abort();
          },
          null,
        );
      } catch (error) {
        throw normalizeThrown(error, provider, signal, controller, 'STREAM_IDLE');
      }
      if (read.done) {
        sse.push(decoder.decode());
        sse.flush();
        break;
      }
      if (read.value) {
        sse.push(decoder.decode(read.value, { stream: true }));
      }
      if (state.dirty) {
        state.dirty = false;
        if (onPartial) onPartial(state.text, false);
        // Surfacing text is also the cancellation point: a consumer that
        // aborts (chapter/mode change) stops the stream on this tick.
        throwIfAborted(signal, provider);
      }
      if (sse.done) break;
    }
  } finally {
    signal?.removeEventListener?.('abort', forwardAbort);
    // Cancel first: this unblocks a pending read with `done` without aborting
    // the request under a normal finish.
    try {
      const released = reader.cancel?.();
      if (released && typeof released.catch === 'function') released.catch(() => {});
    } catch {
      // Reader already released.
    }
    if (!state.done) controller.abort(signal?.reason);
  }

  throwIfAborted(signal, provider);

  const finishReason = state.finishReason;
  if (finishReason && BLOCKED_FINISH_REASONS.has(finishReason)) {
    throw new SlopifyError('BLOCKED', 'The provider stopped the rewrite for the chapter text.', {
      provider,
    });
  }
  if (finishReason && TRUNCATED_FINISH_REASONS.has(finishReason)) {
    throw new SlopifyError('INCOMPLETE', ERROR_MESSAGES.INCOMPLETE, { provider });
  }
  return state.text;
}

/**
 * Stream a provider rewrite of `text`.
 *
 * @param {object} options
 * @param {'gemini'|'openai'|'openrouter'} options.provider
 * @param {string} [options.model] provider model id (defaults per provider)
 * @param {string} options.text chapter text or HTML
 * @param {AbortSignal} [options.signal] supersession/cancel signal
 * @param {(text: string, meta: {provider: string, status: 'chunk'|'part'|'done'|'stopped'}) => void} [options.onChunk]
 *   Incremental delivery. `text` is always the full output so far: `chunk` as
 *   text streams in, `part` when a bounded request part completes, then `done`.
 *   Exactly one `stopped` follows every abort, and nothing follows it. Calls
 *   are synchronous, so a consumer that aborts here stops output immediately.
 * @param {(provider: string) => (string|null|{key?: string}|Promise<string|null|{key?: string}>)} options.getKey
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.maxChunkChars]
 * @param {string} [options.title] optional plain-text chapter title for context
 * @returns {Promise<string>} the full rewritten text; rejects with SlopifyError on failure
 */
export async function streamSlopify({
  provider,
  model,
  text,
  signal,
  onChunk,
  getKey,
  fetchImpl,
  maxChunkChars = MAX_PART_CHARS,
  title,
} = {}) {
  if (!PROVIDERS.includes(provider)) {
    throw new SlopifyError('INVALID_PROVIDER', ERROR_MESSAGES.INVALID_PROVIDER);
  }
  const selectedModel =
    model === undefined || model === null || model === ''
      ? DEFAULT_MODELS[provider]
      : sanitizeModelName(model);
  if (!selectedModel) {
    throw new SlopifyError('INVALID_MODEL', ERROR_MESSAGES.INVALID_MODEL, { provider });
  }
  if (typeof text !== 'string' || !text.trim()) {
    throw new SlopifyError('INVALID_TEXT', ERROR_MESSAGES.INVALID_TEXT, { provider });
  }
  if (!Number.isInteger(maxChunkChars) || maxChunkChars < 200) {
    throw new SlopifyError('INVALID_CHUNK_SIZE', ERROR_MESSAGES.INVALID_CHUNK_SIZE, { provider });
  }
  if (onChunk !== undefined && onChunk !== null && typeof onChunk !== 'function') {
    throw new SlopifyError('INVALID_ARGUMENT', ERROR_MESSAGES.INVALID_ARGUMENT, { provider });
  }
  if (title !== undefined && title !== null && typeof title !== 'string') {
    throw new SlopifyError('INVALID_ARGUMENT', ERROR_MESSAGES.INVALID_ARGUMENT, { provider });
  }
  throwIfAborted(signal, provider);

  let requestFetch = fetchImpl;
  if (requestFetch === undefined) {
    requestFetch = typeof fetch === 'function' ? fetch.bind(globalThis) : null;
  }
  if (typeof requestFetch !== 'function') {
    throw new SlopifyError('INVALID_ARGUMENT', ERROR_MESSAGES.INVALID_ARGUMENT, { provider });
  }

  if (typeof getKey !== 'function') {
    throw new SlopifyError('INVALID_ARGUMENT', ERROR_MESSAGES.INVALID_ARGUMENT, { provider });
  }
  let credential;
  try {
    credential = credentialFromKey(await getKey(provider));
  } catch {
    credential = null;
  }
  if (!credential) {
    throw new SlopifyError('MISSING_KEY', ERROR_MESSAGES.MISSING_KEY, { provider });
  }

  const cleanTitle = sanitizeProviderMessage(title);
  const parts = splitChapter(text, maxChunkChars).map((partText) => ({
    text: partText,
    title: cleanTitle.slice(0, 200),
  }));
  if (!parts.length) {
    throw new SlopifyError('INVALID_TEXT', ERROR_MESSAGES.INVALID_TEXT, { provider });
  }

  let full = '';

  // A consumer callback must never break or bleed into the stream.
  const notify = (value, status) => {
    if (typeof onChunk !== 'function') return;
    try {
      onChunk(value, { provider, status });
    } catch {
      // Ignored on purpose.
    }
  };

  for (let index = 0; index < parts.length; index += 1) {
    throwIfAborted(signal, provider);
    const separator = full && !full.endsWith('\n') ? '\n\n' : '';
    let partText;
    try {
      partText = await requestPart({
        provider,
        model: selectedModel,
        instruction: buildInstruction(parts[index], index, parts.length),
        credential,
        fetchImpl: requestFetch,
        signal,
        onPartial: (text) => notify(full + separator + text, 'chunk'),
      });
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        // Exactly one terminal update for every aborted stream.
        notify(full, 'stopped');
        throw new SlopifyError('ABORTED', ERROR_MESSAGES.ABORTED, { provider });
      }
      throw error instanceof SlopifyError ? error : normalizeThrown(error, provider, signal);
    }
    throwIfAborted(signal, provider);
    full += separator + partText;
    notify(full, 'part');
  }

  throwIfAborted(signal, provider);
  if (!full.trim()) {
    throw new SlopifyError('EMPTY_RESPONSE', ERROR_MESSAGES.EMPTY_RESPONSE, { provider });
  }
  notify(full, 'done');
  return full;
}

/**
 * Markup safe to inject into the reader for an AI result.
 * Fails closed: DOM absent, DOMPurify absent/throwing, or a sanitizer that does
 * not return a string yields plain escaped text instead of HTML.
 */
export function toReaderMarkup(output, { dompurify } = {}) {
  const plain = `<p>${escapeReaderText(output)}</p>`;
  const purify =
    dompurify || (typeof globalThis !== 'undefined' ? globalThis.DOMPurify : undefined);
  const dom = typeof globalThis !== 'undefined' ? globalThis.document : undefined;
  if (
    !dom ||
    typeof dom.createElement !== 'function' ||
    !purify ||
    typeof purify.sanitize !== 'function'
  ) {
    return plain;
  }

  const source = String(output ?? '').trim();
  if (!source) return plain;

  const lastParagraph = /<\/p>\s*$/i.test(source);
  const raw = lastParagraph ? source : `<p>${source}</p>`;
  const config = Object.freeze({
    USE_PROFILES: Object.freeze({ html: true }),
    ALLOWED_ATTR: Object.freeze(['href', 'title']),
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    FORBID_TAGS: Object.freeze(['img', 'svg', 'math', 'style', 'form', 'input', 'button']),
  });

  try {
    const clean = purify.sanitize(raw, { ...config });
    if (typeof clean !== 'string' || !clean.trim()) return plain;
    const template = dom.createElement('template');
    template.innerHTML = clean;
    if (template.content.querySelector('script, style, iframe, object, embed, svg, math')) {
      return plain;
    }
    // Idempotence check: output that the sanitizer would change again is not trusted.
    if (purify.sanitize(clean, { ...config }) !== clean) return plain;
    for (const anchor of template.content.querySelectorAll('a')) {
      const href = anchor.getAttribute('href');
      if (href && !isSafeLink(href)) anchor.removeAttribute('href');
      anchor.removeAttribute('target');
      anchor.removeAttribute('rel');
    }
    const serialized = template.innerHTML;
    if (/javascript:|data:text\/html|<script|<style|<iframe|<object|<embed/i.test(serialized)) {
      return plain;
    }
    return serialized;
  } catch {
    return plain;
  }
}

function escapeReaderText(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// Control characters inside a URL mask its real scheme; the URL policy helper
// in src/utils/html.js strips the same ranges.
const CONTROL_AND_SPACE = /[\u0000-\u0020\u007f-\u009f]/g;

function isSafeLink(href) {
  const compact = String(href).replace(CONTROL_AND_SPACE, '');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1]?.toLowerCase();
  if (!scheme) return !compact.startsWith('//') && !compact.startsWith('\\\\');
  return scheme === 'https' || scheme === 'http' || scheme === 'mailto';
}

export const SLOPIFY_ERROR_MESSAGES = ERROR_MESSAGES;
