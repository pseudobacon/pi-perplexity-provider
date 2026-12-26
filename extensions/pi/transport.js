import { randomUUID } from 'node:crypto';
import { normalizeCookie } from './auth.js';
import { decodeImageBlock, uploadAttachments } from './uploads.js';
import {
  DEFAULT_API_VERSION,
  PERPLEXITY_ORIGIN,
} from './catalogue.js';
import { providerError } from './errors.js';
import { estimateTokens } from './usage.js';
import { normalizeOrigin } from './origin.js';

export { normalizeOrigin } from './origin.js';

export const ASK_PATH = '/rest/sse/perplexity_ask';
export const DEFAULT_TIMEOUT_MS = 120000;
export const MAX_QUERY_CHARACTERS = 96000;

const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
const SUPPORTED_BLOCK_USE_CASES = Object.freeze([
  'answer_modes',
  'media_items',
  'knowledge_cards',
  'inline_entity_cards',
  'place_widgets',
  'finance_widgets',
  'sports_widgets',
  'shopping_widgets',
  'search_result_widgets',
]);

export function transportError(message, code, { status, cause } = {}) {
  return providerError(message, code, { status, cause });
}

function unsupported(code, message) {
  throw transportError(message, code);
}

/** Validate before flattening: Pi's contentText() silently drops unsupported blocks. */
function textContent(content, role = 'message', { allowImages = false } = {}) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    if (content === undefined || content === null) return '';
    unsupported('UNSUPPORTED_CONTENT', `Perplexity text v1 cannot serialize ${role} content`);
  }
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object' || Array.isArray(part)) {
      unsupported('UNSUPPORTED_CONTENT', `Perplexity text v1 cannot serialize ${role} content`);
    }
    if (part.type === 'image') {
      // In continuation mode earlier images were already uploaded in their own
      // turn and live server-side in the reused thread; only their text is needed.
      if (allowImages) continue;
      unsupported('UNSUPPORTED_ATTACHMENT', 'Perplexity image uploads are only supported in the latest user message');
    }
    if (part.type === 'toolCall') {
      unsupported('UNSUPPORTED_TOOLS', 'Perplexity text v1 does not support tool calls or tool results');
    }
    if (part.type !== 'text' || typeof part.text !== 'string') {
      unsupported('UNSUPPORTED_CONTENT', `Perplexity text v1 cannot serialize ${role} ${part.type ?? 'content'} blocks`);
    }
    parts.push(part.text);
  }
  return parts.join('\n');
}

function assertNoToolActivity(messages) {
  for (const message of messages ?? []) {
    if (!message || typeof message !== 'object') continue;
    if (['toolResult', 'tool'].includes(message.role)
      || ['function_call', 'function_call_output'].includes(message.type)
      || (message.tool_calls?.length ?? 0) > 0) {
      unsupported('UNSUPPORTED_TOOLS', 'Perplexity text v1 does not support tool calls or tool results');
    }
    // toolsAdded/toolsRemoved are declarations, not executable tool history.
    // They are deliberately ignored for ordinary text turns in v1.
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === 'toolCall') {
          unsupported('UNSUPPORTED_TOOLS', 'Perplexity text v1 does not support tool calls or tool results');
        }
      }
    }
  }
}

function foldSystemPrompt(messages, getCurrentSystemPrompt) {
  // Validate every raw system message before calling Pi's helper. The helper
  // flattens content and would otherwise hide images/tool/thinking blocks.
  for (const message of messages) {
    if (message?.role !== 'system') continue;
    textContent(message.content, 'system');
    for (const value of Object.values(message.sections ?? {})) {
      if (value !== null && typeof value !== 'string') {
        unsupported('UNSUPPORTED_CONTENT', 'Perplexity text v1 cannot serialize system prompt sections');
      }
    }
  }
  if (typeof getCurrentSystemPrompt === 'function') {
    const prompt = getCurrentSystemPrompt(messages);
    return typeof prompt === 'string' ? prompt : '';
  }

  // Match pi-ai's getCurrentSystemMessage()/getSystemMessageText() folding:
  // content chunks are appended, sections are patched by name, and null removes.
  const content = [];
  const sections = new Map();
  for (const message of messages) {
    if (message?.role !== 'system') continue;
    const text = textContent(message.content, 'system');
    if (text) content.push(text);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name);
      else sections.set(name, value);
    }
  }
  return [content.join('\n\n'), ...sections.values()]
    .filter((part) => part.length > 0)
    .join('\n\n');
}

/** Parse the final user message: text parts plus image attachments. */
function parseFinalTurn(message) {
  const content = message.content;
  if (typeof content === 'string') return { text: content, attachments: [] };
  if (!Array.isArray(content)) {
    if (content === undefined || content === null) return { text: '', attachments: [] };
    unsupported('UNSUPPORTED_CONTENT', 'Perplexity cannot serialize user content');
  }
  const parts = [];
  const attachments = [];
  for (const part of content) {
    if (typeof part === 'string') { parts.push(part); continue; }
    if (!part || typeof part !== 'object' || Array.isArray(part)) {
      unsupported('UNSUPPORTED_CONTENT', 'Perplexity cannot serialize user content blocks');
    }
    if (part.type === 'image') {
      attachments.push(decodeImageBlock(part, attachments.length + 1));
      continue;
    }
    if (part.type === 'toolCall') {
      unsupported('UNSUPPORTED_TOOLS', 'Perplexity does not support tool calls or tool results');
    }
    if (part.type !== 'text' || typeof part.text !== 'string') {
      unsupported('UNSUPPORTED_CONTENT', `Perplexity cannot serialize user ${part.type ?? 'content'} blocks`);
    }
    parts.push(part.text);
  }
  return { text: parts.join('\n'), attachments };
}

function normalizeTranscript(context, getCurrentSystemPrompt, { continuation = false } = {}) {
  if (!context || !Array.isArray(context.messages)) {
    unsupported('TRANSCRIPT_INVALID', 'Perplexity requires a normalized Pi transcript');
  }
  const messages = context.messages;
  assertNoToolActivity(messages);
  const systemPrompt = foldSystemPrompt(messages, getCurrentSystemPrompt);
  // The final non-system message is the only turn that may carry images.
  let finalIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role !== 'system') { finalIndex = index; break; }
  }
  const turns = [];
  let attachments = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!message || typeof message !== 'object') {
      unsupported('TRANSCRIPT_INVALID', 'Perplexity received an invalid transcript message');
    }
    if (message.role === 'system') continue;
    if (message.role !== 'user' && message.role !== 'assistant') {
      unsupported('UNSUPPORTED_CONTENT', `Perplexity cannot serialize ${message.role ?? 'unknown'} messages`);
    }
    if (index === finalIndex) {
      if (message.role !== 'user') {
        unsupported('EMPTY_QUERY', 'Perplexity requires a final user message');
      }
      const parsed = parseFinalTurn(message);
      attachments = parsed.attachments;
      if (!parsed.text && attachments.length === 0) {
        unsupported('EMPTY_QUERY', 'Perplexity requires a non-empty final user message');
      }
      turns.push({ role: 'user', content: parsed.text });
      continue;
    }
    const text = textContent(message.content, message.role, { allowImages: continuation });
    if (!text) continue;
    turns.push({ role: message.role, content: text });
  }

  if (turns.length === 0 || turns.at(-1).role !== 'user') {
    unsupported('EMPTY_QUERY', 'Perplexity requires a non-empty final user message');
  }
  const query = turns.at(-1).content;
  if (!query.trim() && attachments.length === 0) {
    unsupported('EMPTY_QUERY', 'Perplexity requires a non-empty final user message');
  }
  if (query.length > MAX_QUERY_CHARACTERS) {
    unsupported('CONTEXT_LENGTH_EXCEEDED', `Perplexity conversation exceeds ${MAX_QUERY_CHARACTERS} characters`);
  }
  const history = continuation ? [] : turns.slice(0, -1).filter((turn) => turn.content);
  if (history.length === 0) {
    // Single-turn requests stay natural language in Perplexity's UI: fold the
    // system prompt into the query as a preface instead of the JSON envelope.
    const prefaced = systemPrompt ? `${systemPrompt}\n\n${query}` : query;
    if (prefaced.length > MAX_QUERY_CHARACTERS) {
      unsupported('CONTEXT_LENGTH_EXCEEDED', `Perplexity conversation exceeds ${MAX_QUERY_CHARACTERS} characters`);
    }
    return { query: prefaced, attachments };
  }
  const serialized = { query };
  if (systemPrompt) serialized.instructions = [systemPrompt];
  serialized.history = history;
  const queryString = JSON.stringify(serialized);
  if (queryString.length > MAX_QUERY_CHARACTERS) {
    unsupported('CONTEXT_LENGTH_EXCEEDED', `Perplexity conversation exceeds ${MAX_QUERY_CHARACTERS} characters`);
  }
  return { query: queryString, attachments };
}

/** Convert a normalized Pi transcript to the native endpoint's JSON-string query. */
export function serializeTranscript(context, { getCurrentSystemPrompt } = {}) {
  return normalizeTranscript(context, getCurrentSystemPrompt).query;
}

/** Like serializeTranscript, but also returns latest-turn image attachments. */
export function serializeTranscriptWithAttachments(context, { getCurrentSystemPrompt, continuation = false } = {}) {
  return normalizeTranscript(context, getCurrentSystemPrompt, { continuation });
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function normalizeTimeout(value, fallback = DEFAULT_TIMEOUT_MS) {
  if (value === undefined || value === null) return fallback;
  const timeout = Number(value);
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw transportError('Perplexity request timeout must be a positive number', 'TIMEOUT_INVALID');
  }
  return timeout;
}

function apiVersion(env) {
  const value = env?.PPLX_API_VERSION;
  return typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_API_VERSION;
}

function language(env) {
  const value = env?.PPLX_LANGUAGE;
  return typeof value === 'string' && value.trim() ? value.trim() : 'en-US';
}

function timezone(env) {
  const value = env?.PPLX_TIMEZONE;
  return typeof value === 'string' && value.trim() ? value.trim() : 'UTC';
}

export function upstreamModelId(model) {
  const id = model?.upstreamId ?? (model?.id === 'auto' ? 'pplx_pro' : model?.id);
  if (typeof id !== 'string' || !id.trim()) {
    throw transportError('Perplexity model has no upstream model preference', 'MODEL_INVALID');
  }
  return id.trim();
}

export function incognitoEnabled({ incognito, env = process.env } = {}) {
  if (typeof incognito === 'boolean') return incognito;
  const value = String(env?.PPLX_INCOGNITO ?? '').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(value);
}

export function buildAskPayload(model, query, {
  env = process.env,
  uuid = randomUUID,
  attachments = [],
  lastBackendUuid = null,
  incognito,
} = {}) {
  if (typeof query !== 'string' || (!query && attachments.length === 0)) {
    throw transportError('Perplexity query must be a non-empty string', 'PAYLOAD_INVALID');
  }
  if (!Array.isArray(attachments) || attachments.some((url) => typeof url !== 'string' || !url)) {
    throw transportError('Perplexity attachments must be uploaded URL strings', 'PAYLOAD_INVALID');
  }
  const modelPreference = upstreamModelId(model);
  const version = apiVersion(env);
  return {
    query_str: query,
    params: {
      attachments: [...attachments],
      frontend_context_uuid: uuid(),
      frontend_uuid: uuid(),
      is_incognito: incognitoEnabled({ incognito, env }),
      language: language(env),
      // v3: reuse the Perplexity thread root for a matching Pi session, else start a new thread.
      last_backend_uuid: typeof lastBackendUuid === 'string' && lastBackendUuid ? lastBackendUuid : null,
      mode: modelPreference === 'pplx_pro' ? 'concise' : 'copilot',
      model_preference: modelPreference,
      source: 'default',
      sources: ['web'],
      search_focus: 'internet',
      search_recency_filter: null,
      timezone: timezone(env),
      visitor_id: uuid(),
      user_nextauth_id: uuid(),
      prompt_source: 'user',
      query_source: 'home',
      browser_history_summary: [],
      is_related_query: false,
      is_sponsored: false,
      is_nav_suggestions_disabled: false,
      use_schematized_api: true,
      send_back_text_in_streaming_api: false,
      supported_block_use_cases: [...SUPPORTED_BLOCK_USE_CASES],
      client_coordinates: null,
      version,
    },
  };
}

function cookieValue(cookie, name) {
  for (const part of cookie.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return undefined;
}

export function askHeaders(cookie, {
  origin = PERPLEXITY_ORIGIN,
  env = process.env,
  headers,
} = {}) {
  const normalizedOrigin = normalizeOrigin(origin);
  const version = apiVersion(env);
  const normalizedCookie = normalizeCookie(cookie);
  const account = cookieValue(normalizedCookie, '__Host-pplx-last-active-account');
  const next = {
    cookie: normalizedCookie,
    accept: 'text/event-stream',
    'accept-language': 'en-US,en;q=0.9',
    'cache-control': 'no-cache',
    'content-type': 'application/json',
    origin: normalizedOrigin,
    referer: `${normalizedOrigin}/`,
    pragma: 'no-cache',
    'user-agent': USER_AGENT,
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'x-app-apiversion': version,
    'x-perplexity-request-endpoint': `${normalizedOrigin}${ASK_PATH}`,
    'x-perplexity-request-reason': 'ask-query-state-provider',
    'x-perplexity-request-try-number': '1',
    'x-request-id': randomUUID(),
    ...(account ? { 'x-pplx-account': account } : {}),
  };
  // Caller headers are allowed for diagnostics/custom browser metadata, but
  // never allow them to replace authentication or native endpoint fields.
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (['cookie', 'authorization', 'origin', 'referer', 'host', 'content-length', 'content-type', 'accept'].includes(lower)) continue;
    if (lower.startsWith('x-perplexity-request-') || lower === 'x-request-id') continue;
    if (value !== null && value !== undefined) next[name] = String(value);
  }
  return next;
}

function responseStatus(response) {
  const status = response?.status;
  return typeof status === 'number' ? status : 'unknown';
}

function httpError(response, label) {
  const status = responseStatus(response);
  const code = status === 401 || status === 403 ? 'AUTH_EXPIRED' : 'UPSTREAM_HTTP';
  return transportError(`Unable to ${label} (HTTP ${status})`, code, { status });
}

async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // The response is already being discarded; cancellation is best effort.
  }
}

/**
 * Open one direct ask request. The returned request owns its timeout and abort
 * listener until consumeAskStream() finishes, so the deadline covers body reads.
 */
export async function openAskStream({
  model,
  context,
  cookie,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  origin = PERPLEXITY_ORIGIN,
  signal,
  timeoutMs,
  uuid = randomUUID,
  getCurrentSystemPrompt,
  onPayload,
  onResponse,
  headers,
  lastBackendUuid,
  continuation = false,
  incognito,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');
  const normalizedOrigin = normalizeOrigin(origin);
  const { query, attachments } = serializeTranscriptWithAttachments(context, { getCurrentSystemPrompt, continuation });
  const attachmentUrls = attachments.length > 0
    ? await uploadAttachments(attachments, {
      cookie,
      fetch: fetchImpl,
      env,
      origin: normalizedOrigin,
      signal,
      timeoutMs,
    })
    : [];
  let payload = buildAskPayload(model, query, { env, uuid, attachments: attachmentUrls, lastBackendUuid, incognito });
  if (typeof onPayload === 'function') {
    const replacement = await onPayload(payload, model);
    if (replacement !== undefined) payload = replacement;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || typeof payload.query_str !== 'string' || !payload.params || typeof payload.params !== 'object') {
    throw transportError('Perplexity request payload is invalid', 'PAYLOAD_INVALID');
  }
  // Instrumentation must not be able to smuggle un-uploaded attachments or
  // tool fields into the wire contract. Native extension fields are allowed.
  if (Array.isArray(payload.params.attachments)
    && JSON.stringify(payload.params.attachments) !== JSON.stringify(attachmentUrls)) {
    throw transportError('Perplexity attachments must come from uploaded image attachments', 'UNSUPPORTED_ATTACHMENT');
  }
  for (const key of ['tools', 'tool_choice', 'functions', 'function_call']) {
    if (payload.params[key] !== undefined && payload.params[key] !== null && payload.params[key] !== false) {
      throw transportError('Perplexity text v1 does not support tool calls', 'UNSUPPORTED_TOOLS');
    }
  }

  const controller = new AbortController();
  const timeout = normalizeTimeout(timeoutMs);
  let timedOut = false;
  let callerAborted = false;
  const abort = () => {
    callerAborted = true;
    controller.abort(signal?.reason);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(transportError('Perplexity request timed out', 'UPSTREAM_TIMEOUT'));
  }, timeout);
  timer.unref?.();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });

  const request = {
    response: undefined,
    // Estimate from the final wire payload (after any onPayload replacement),
    // not from the pre-serialization transcript.
    estimatedInputTokens: estimateTokens(payload.query_str),
    signal: controller.signal,
    timedOut: () => timedOut,
    callerAborted: () => callerAborted,
    cleanup: async () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      await cancelBody(request.response);
    },
  };

  try {
    if (signal?.aborted) {
      throw transportError('Request was aborted', 'ABORTED');
    }
    try {
      request.response = await fetchImpl(`${normalizedOrigin}${ASK_PATH}`, {
        method: 'POST',
        headers: askHeaders(cookie, { origin: normalizedOrigin, env, headers }),
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch (error) {
      if (timedOut) throw transportError('Perplexity request timed out', 'UPSTREAM_TIMEOUT', { cause: error });
      if (callerAborted || signal?.aborted) throw transportError('Request was aborted', 'ABORTED');
      throw transportError('Unable to request Perplexity (network error)', 'UPSTREAM_NETWORK', { cause: error });
    }
    if (!request.response
      || request.response.ok === false
      || (typeof request.response.status === 'number' && (request.response.status < 200 || request.response.status >= 300))) {
      // Do not read or include the upstream body: it may reflect credentials or
      // HTML challenge content. Status and a fixed label are sufficient.
      await cancelBody(request.response);
      throw httpError(request.response, 'request Perplexity');
    }
    const contentType = request.response.headers?.get?.('content-type') ?? '';
    if (!/^text\/event-stream(?:\s*;|$)/i.test(contentType)) {
      await cancelBody(request.response);
      throw transportError('Perplexity returned a non-SSE response', 'UPSTREAM_CONTENT_TYPE');
    }
    await onResponse?.({
      status: request.response.status,
      headers: Object.fromEntries(request.response.headers?.entries?.() ?? []),
    }, model);
    if (!request.response.body || typeof request.response.body.getReader !== 'function') {
      throw transportError('Perplexity returned no streaming body', 'UPSTREAM_STREAM_INVALID');
    }
    return request;
  } catch (error) {
    await request.cleanup();
    throw error;
  }
}

/** Decode SSE records without exposing upstream payload contents in errors. */
export function createSseParser({ onEvent } = {}) {
  let buffer = '';
  const decoder = new TextDecoder();
  let eventName = 'message';
  let dataLines = [];

  const dispatch = () => {
    const name = eventName;
    const data = dataLines.join('\n');
    eventName = 'message';
    dataLines = [];
    if (!data && name === 'message') return;
    onEvent?.(name, data);
  };

  const line = (raw) => {
    const value = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (value === '') {
      dispatch();
      return;
    }
    if (value.startsWith(':')) return;
    const colon = value.indexOf(':');
    const field = colon === -1 ? value : value.slice(0, colon);
    let fieldValue = colon === -1 ? '' : value.slice(colon + 1);
    if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1);
    if (field === 'event') eventName = fieldValue;
    else if (field === 'data') dataLines.push(fieldValue);
  };

  return {
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        line(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    },
    end() {
      buffer += decoder.decode();
      if (buffer) {
        line(buffer);
        buffer = '';
      }
      dispatch();
    },
  };
}

function answerBlock(blocks, selectedUsage) {
  if (!Array.isArray(blocks)) return undefined;
  const candidates = blocks.filter((block) =>
    typeof block?.intended_usage === 'string'
    && block.intended_usage.startsWith('ask_text')
    && block.markdown_block
    && typeof block.markdown_block === 'object');
  if (candidates.length === 0) return undefined;
  if (selectedUsage) {
    return candidates.find((block) => block.intended_usage === selectedUsage)
      ?? candidates.find((block) => block.intended_usage === 'ask_text')
      ?? candidates[0];
  }
  return candidates.find((block) => block.intended_usage === 'ask_text') ?? candidates[0];
}

function chunkText(markdownBlock) {
  const chunks = markdownBlock?.chunks;
  if (!Array.isArray(chunks)) return '';
  if (chunks.some((chunk) => typeof chunk !== 'string')) {
    throw transportError('Perplexity returned invalid answer chunks', 'UPSTREAM_STREAM_INVALID');
  }
  return chunks.join('');
}

/** Parse native events and return text deltas plus response metadata. */
export function createNativeStreamParser({
  onDelta = () => {},
  onMetadata = () => {},
} = {}) {
  let answer = '';
  let selectedUsage;
  let backendUuid;
  let displayModel;
  let ended = false;
  let failure;

  const fail = (message, code = 'UPSTREAM_STREAM_INVALID') => {
    if (failure || ended) return;
    failure = transportError(message, code);
  };

  const event = (name, raw) => {
    if (failure || ended) return;
    if (name === 'end_of_stream') {
      ended = true;
      return;
    }
    if (name === 'error') {
      fail('Perplexity returned a stream error', 'UPSTREAM_STREAM_ERROR');
      return;
    }
    if (name !== 'message') return;
    if (raw === '[DONE]') {
      ended = true;
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(raw);
    } catch {
      fail('Perplexity returned malformed SSE JSON');
      return;
    }
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
      fail('Perplexity returned a non-object SSE message');
      return;
    }
    if (chunk.error || chunk.errors) {
      fail('Perplexity returned a stream error', 'UPSTREAM_STREAM_ERROR');
      return;
    }
    if (typeof chunk.backend_uuid === 'string' && chunk.backend_uuid) backendUuid = chunk.backend_uuid;
    if (typeof chunk.display_model === 'string' && chunk.display_model) displayModel = chunk.display_model;
    onMetadata({ answer, backendUuid, displayModel });
    if (chunk.end_of_stream === true || chunk.type === 'end_of_stream') {
      ended = true;
      return;
    }
    const block = answerBlock(chunk.blocks, selectedUsage);
    if (!block) return;
    selectedUsage = block.intended_usage;
    const markdown = block.markdown_block;
    let text;
    try {
      text = chunkText(markdown);
    } catch (error) {
      fail(error.message, error.code);
      return;
    }
    if (!text) return;
    if (markdown.progress === 'DONE') {
      if (!text.startsWith(answer)) {
        fail('Perplexity rewrote text already sent in the stream');
        return;
      }
      const delta = text.slice(answer.length);
      answer = text;
      if (delta) onDelta(delta);
    } else {
      answer += text;
      onDelta(text);
    }
  };

  return {
    event,
    get answer() { return answer; },
    get backendUuid() { return backendUuid; },
    get displayModel() { return displayModel; },
    get ended() { return ended; },
    get failure() { return failure; },
  };
}

/** Consume the complete response body and enforce terminal/error semantics. */
export async function consumeAskStream({
  request,
  parser = createNativeStreamParser(),
  onEvent,
} = {}) {
  if (!request?.response?.body || typeof request.response.body.getReader !== 'function') {
    throw transportError('Perplexity returned no streaming body', 'UPSTREAM_STREAM_INVALID');
  }
  const reader = request.response.body.getReader();
  const sse = createSseParser({
    onEvent: (name, data) => {
      onEvent?.(name, data);
      parser.event(name, data);
    },
  });
  let readError;
  try {
    while (true) {
      if (request.signal?.aborted) {
        if (request.timedOut?.()) throw transportError('Perplexity request timed out', 'UPSTREAM_TIMEOUT');
        if (request.callerAborted?.()) throw transportError('Request was aborted', 'ABORTED');
        throw transportError('Request was aborted', 'ABORTED');
      }
      const { done, value } = await reader.read();
      if (done) break;
      sse.push(value);
      if (parser.failure) throw parser.failure;
    }
    sse.end();
  } catch (error) {
    readError = error;
  } finally {
    try {
      await reader.cancel?.();
    } catch {
      // Best-effort cancellation after a read/parser failure.
    }
    await request.cleanup?.();
  }
  if (readError) {
    if (request.signal?.aborted && !request.timedOut?.() && !request.callerAborted?.()) {
      throw transportError('Request was aborted', 'ABORTED');
    }
    if (request.timedOut?.()) throw transportError('Perplexity request timed out', 'UPSTREAM_TIMEOUT');
    if (request.callerAborted?.()) throw transportError('Request was aborted', 'ABORTED');
    if (readError?.code) throw readError;
    throw transportError('Perplexity stream read failed', 'UPSTREAM_STREAM_READ');
  }
  if (parser.failure) throw parser.failure;
  if (!parser.ended) throw transportError('Perplexity stream ended before end_of_stream', 'UPSTREAM_INCOMPLETE');
  if (!parser.answer.trim()) throw transportError('Perplexity returned an empty answer', 'UPSTREAM_EMPTY');
  return {
    answer: parser.answer,
    backendUuid: parser.backendUuid,
    displayModel: parser.displayModel,
  };
}
