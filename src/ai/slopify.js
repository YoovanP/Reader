import { escapeHTML, sanitizeHTML } from '../utils/html.js';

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
  gemini: 'gemini-3.5-flash-lite',
  openai: 'gpt-4.1-mini',
  openrouter: 'openai/gpt-4o-mini',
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
const OPENROUTER_REFERER = 'https://readrot.pages.dev';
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
  BLOCKED: 'The provider stopped the rewrite for the chapter text.',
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
 * Adjacent paragraphs share a request when they fit. Only an unbroken run
 * longer than the budget is split inside a word.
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

  const parts = [];
  let current = '';
  let separator = '';
  for (const [word] of source.matchAll(/\n+|\S+/g)) {
    if (word.startsWith('\n')) {
      separator = '\n\n';
      continue;
    }
    if (current && current.length + separator.length + word.length > maxChars) {
      parts.push(current);
      current = '';
    }

    let offset = 0;
    while (word.length - offset > maxChars) {
      const part = word
        .slice(offset, offset + maxChars)
        .replace(/[\uD800-\uDBFF]$/u, '')
        .replace(/&(?:#x[0-9a-f]{0,6}|#\d{0,7}|[a-z][a-z0-9]{0,31})?$/i, '');
      parts.push(part);
      offset += part.length;
    }
    current += (current ? separator : '') + word.slice(offset);
    separator = ' ';
  }
  if (current) parts.push(current);
  return parts;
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
    throw new SlopifyError('BLOCKED', ERROR_MESSAGES.BLOCKED, { provider: 'gemini' });
  }
  const candidate = Array.isArray(event.candidates) ? event.candidates[0] : null;
  if (!candidate) return;
  checkFinishReason(candidate.finishReason, 'gemini');
  const parts = candidate.content?.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (typeof part?.text === 'string' && part.text) state.emit(part.text);
    }
  }
}

function applyChatEvent(event, state) {
  if (event.error) {
    throw providerError(state.provider, 200, event.error);
  }
  const choice = Array.isArray(event.choices) ? event.choices[0] : null;
  checkFinishReason(choice?.finish_reason, state.provider);
  const content = choice?.delta?.content;
  if (typeof content === 'string' && content) state.emit(content);
}

const BLOCKED_FINISH_REASONS = new Set([
  'content_filter',
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
]);

function checkFinishReason(reason, provider) {
  if (
    !reason ||
    reason === 'stop' ||
    reason === 'STOP' ||
    reason === 'null' ||
    reason === 'FINISH_REASON_UNSPECIFIED'
  )
    return;

  // A terminal provider failure cannot be superseded by a later stop frame.
  if (BLOCKED_FINISH_REASONS.has(reason)) {
    throw new SlopifyError('BLOCKED', ERROR_MESSAGES.BLOCKED, { provider });
  }
  if (reason === 'error') {
    throw new SlopifyError('SERVER', ERROR_MESSAGES.SERVER, { provider, retryable: true });
  }
  throw new SlopifyError('INCOMPLETE', ERROR_MESSAGES.INCOMPLETE, { provider });
}

function providerError(provider, status, body) {
  const detail = body && typeof body === 'object' ? body.error || body : null;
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
      // Keep the code set closed for the UI and keep provider bodies out of messages.
      code = status && status < 500 ? 'INVALID_REQUEST' : 'SERVER';
    }
  }
  const retryable = code === 'RATE_LIMITED' || code === 'SERVER' || code === 'TIMEOUT';
  const fallback = ERROR_MESSAGES[code] || ERROR_MESSAGES.INTERNAL;
  return new SlopifyError(code, fallback, {
    status: status || null,
    retryable,
    provider,
  });
}

function withTimeout(promise, ms, { provider, signal, code = 'TIMEOUT', onTimeout }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settle(value);
    };
    const onAbort = () =>
      finish(reject, new SlopifyError('ABORTED', ERROR_MESSAGES.ABORTED, { provider }));
    const timer = setTimeout(() => {
      finish(reject, new SlopifyError(code, ERROR_MESSAGES[code], { provider, retryable: true }));
      onTimeout?.();
    }, ms);

    promise.then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeThrown(error, provider, signal, controller, teardownCode = 'TIMEOUT') {
  if (error instanceof SlopifyError && Object.hasOwn(ERROR_MESSAGES, error.code)) {
    return new SlopifyError(error.code, ERROR_MESSAGES[error.code], {
      provider,
      status: Number.isInteger(error.status) ? error.status : null,
      retryable: error.retryable === true,
    });
  }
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
          redirect: 'error',
          referrerPolicy: 'no-referrer',
        }),
      ),
      REQUEST_TIMEOUT_MS,
      { provider, signal, onTimeout: () => controller.abort() },
    );
  } catch (error) {
    signal?.removeEventListener?.('abort', forwardAbort);
    controller.abort();
    throw normalizeThrown(error, provider, signal);
  }

  if (!response || response.ok !== true) {
    const status = Number(response?.status) || 0;
    signal?.removeEventListener?.('abort', forwardAbort);
    controller.abort();
    throw providerError(provider, status);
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
    text: '',
    emit(chunk) {
      state.text += chunk;
      state.dirty = true;
    },
    dirty: false,
  };
  const sse = createSSEProcessor((data) => applyEvent(data, provider, state));
  const decoder = new TextDecoder('utf-8');

  try {
    for (;;) {
      throwIfAborted(signal, provider);
      let read;
      try {
        read = await withTimeout(reader.read(), STREAM_IDLE_TIMEOUT_MS, {
          provider,
          signal,
          code: 'STREAM_IDLE',
          onTimeout: () => controller.abort(),
        });
      } catch (error) {
        throw normalizeThrown(error, provider, signal, controller, 'STREAM_IDLE');
      }
      throwIfAborted(signal, provider);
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
      const cancelled = reader.cancel?.();
      if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(() => {});
    } catch {
      // Still release the lock if an injected reader throws during cancel.
    }
    try {
      reader.releaseLock?.();
    } catch {
      // The reader may already have released its lock.
    }
    if (!state.done) controller.abort(signal?.reason);
  }

  throwIfAborted(signal, provider);

  if (!state.text.trim()) {
    throw new SlopifyError('EMPTY_RESPONSE', ERROR_MESSAGES.EMPTY_RESPONSE, { provider });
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
 *   are synchronous, so a consumer that aborts before 'done' stops output
 *   immediately. 'done' means the rewrite is already complete.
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
  const requestFetch = fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (typeof requestFetch !== 'function' || typeof getKey !== 'function') {
    throw new SlopifyError('INVALID_ARGUMENT', ERROR_MESSAGES.INVALID_ARGUMENT, { provider });
  }

  let full = '';
  const notify = (value, status) => {
    if (typeof onChunk !== 'function') return;
    try {
      onChunk(value, { provider, status });
    } catch {
      // The consumer cannot interrupt transfer by throwing.
    }
  };

  try {
    throwIfAborted(signal, provider);
    let credential;
    try {
      const key = await withTimeout(
        Promise.resolve().then(() => getKey(provider)),
        REQUEST_TIMEOUT_MS,
        { provider, signal },
      );
      credential = credentialFromKey(key);
    } catch (error) {
      if (signal?.aborted || isAbortError(error) || error?.code === 'TIMEOUT') throw error;
      throw new SlopifyError('MISSING_KEY', ERROR_MESSAGES.MISSING_KEY, { provider });
    }
    throwIfAborted(signal, provider);
    if (!credential) {
      throw new SlopifyError('MISSING_KEY', ERROR_MESSAGES.MISSING_KEY, { provider });
    }

    const cleanTitle = (title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    const parts = splitChapter(text, maxChunkChars);
    if (!parts.length) {
      throw new SlopifyError('INVALID_TEXT', ERROR_MESSAGES.INVALID_TEXT, { provider });
    }

    for (const [index, part] of parts.entries()) {
      throwIfAborted(signal, provider);
      const separator = full && !full.endsWith('\n') ? '\n\n' : '';
      const rewritten = await requestPart({
        provider,
        model: selectedModel,
        instruction: buildInstruction({ text: part, title: cleanTitle }, index, parts.length),
        credential,
        fetchImpl: requestFetch,
        signal,
        onPartial: (text) => notify(full + separator + text, 'chunk'),
      });
      throwIfAborted(signal, provider);
      full += separator + rewritten;
      notify(full, 'part');
    }

    throwIfAborted(signal, provider);
    notify(full, 'done');
    return full;
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      notify(full, 'stopped');
      throw new SlopifyError('ABORTED', ERROR_MESSAGES.ABORTED, { provider });
    }
    throw normalizeThrown(error, provider, signal);
  }
}

/**
 * Markup safe to inject into the reader for an AI result.
 * Fails closed: DOM absent, DOMPurify absent/throwing, or a sanitizer that does
 * not return a string yields plain escaped text instead of HTML.
 */
export function toReaderMarkup(output, { dompurify } = {}) {
  const plain = `<p>${escapeHTML(output)}</p>`;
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
    return sanitizeHTML(clean, { allowBlobImages: false, allowDataImages: false });
  } catch {
    return plain;
  }
}

export const SLOPIFY_ERROR_MESSAGES = ERROR_MESSAGES;
