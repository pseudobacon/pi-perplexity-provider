import {
  openAskStream,
  consumeAskStream,
  createNativeStreamParser,
  incognitoEnabled,
  transportError,
} from './transport.js';
import { normalizeOrigin } from './origin.js';
import { createThreadStore } from './threads.js';
import { estimateUsage } from './usage.js';

const STALE_THREAD_STATUSES = new Set([400, 404, 410, 422]);

function zeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function assistantMessage(model, timestamp = Date.now()) {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroUsage(),
    stopReason: 'pending',
    timestamp,
  };
}

function errorMessage(error) {
  // Transport and parser errors are fixed/sanitized. Do not propagate arbitrary
  // fetch or callback error text, which may contain headers or upstream bodies.
  if (error && typeof error === 'object' && typeof error.code === 'string'
    && /^[A-Z][A-Z0-9_]+$/.test(error.code)) {
    return error.message;
  }
  return 'Perplexity request failed';
}

function isAbort(error, signal) {
  return signal?.aborted || error?.code === 'ABORTED';
}

function assertSupportedOptions(options) {
  const choice = options?.toolChoice;
  if (choice !== undefined && choice !== null && choice !== false && choice !== 'none') {
    throw transportError('Perplexity text v1 does not support tool choice', 'UNSUPPORTED_TOOLS');
  }
  if (Array.isArray(options?.tools) && options.tools.length > 0) {
    throw transportError('Perplexity text v1 does not support tool declarations in request options', 'UNSUPPORTED_TOOLS');
  }
  if ((options?.attachments?.length ?? 0) > 0 || (options?.images?.length ?? 0) > 0) {
    throw transportError('Perplexity does not support request-level attachments; send images in the latest user message', 'UNSUPPORTED_ATTACHMENT');
  }
  if (options?.reasoning !== undefined && options?.reasoning !== null && options.reasoning !== 'off') {
    throw transportError('Perplexity text v1 does not support reasoning controls. Set reasoning to default/off and choose a *thinking model ID (for example, geminineonthinking) instead.', 'UNSUPPORTED_REASONING');
  }
  if (options?.transport === 'websocket' || options?.transport === 'websocket-cached') {
    throw transportError('Perplexity text v1 only supports SSE transport', 'UNSUPPORTED_TRANSPORT');
  }
}

/**
 * Adapt the native Perplexity SSE turn to Pi's AssistantMessageEventStream.
 * The factory is injected so the runtime uses the host's exact stream class.
 */
export function createPerplexityStreamHandler({
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  fetch: defaultFetch,
  env: defaultEnv = process.env,
  openStream = openAskStream,
  consumeStream = consumeAskStream,
  parserFactory = createNativeStreamParser,
  threadStore: injectedThreadStore,
} = {}) {
  const threadStore = injectedThreadStore ?? createThreadStore({ env: defaultEnv });
  if (typeof createAssistantMessageEventStream !== 'function') {
    throw new TypeError('createAssistantMessageEventStream factory is required');
  }

  function execute(model, context, options = {}) {
    const stream = createAssistantMessageEventStream();
    const startedAt = Date.now();
    const output = assistantMessage(model, startedAt);
    let started = false;
    let textBlock = null;

    const fail = (error) => {
      const aborted = isAbort(error, options?.signal);
      output.stopReason = aborted ? 'aborted' : 'error';
      output.errorMessage = aborted ? 'Request was aborted' : errorMessage(error);
      stream.push({
        type: 'error',
        reason: output.stopReason,
        error: output,
      });
      stream.end();
    };

    (async () => {
      try {
        assertSupportedOptions(options);
        if (!options?.apiKey) {
          throw transportError('No Perplexity session cookie is configured. Run /login perplexity or set PPLX_COOKIE.', 'COOKIE_REQUIRED');
        }
        // Incognito turns are not saved upstream, so they must not reuse or
        // persist a Perplexity thread. Env PPLX_INCOGNITO is the session default;
        // an explicit options.incognito wins.
        const incognito = incognitoEnabled({
          incognito: options?.incognito,
          env: { ...defaultEnv, ...(options.env ?? {}) },
        });
        // v3 thread reuse: one Perplexity thread per Pi session. No sessionId
        // means stateless behavior, exactly as v1.
        let lastBackendUuid;
        let continuation = false;
        let rootBackendUuid;
        if (!incognito && typeof options?.sessionId === 'string' && options.sessionId && threadStore) {
          try {
            const entry = await threadStore.get({ sessionId: options.sessionId, cookie: options.apiKey });
            if (entry?.backendUuid && Array.isArray(context?.messages)
              && context.messages.length > entry.messageCount) {
              lastBackendUuid = entry.backendUuid;
              rootBackendUuid = entry.backendUuid;
              continuation = true;
            }
          } catch { /* thread store is best-effort; fall through to a fresh thread */ }
        }
        const openRequest = (uuid, cont) => openStream({
          model,
          context,
          cookie: options.apiKey,
          fetch: options.fetch ?? defaultFetch,
          env: { ...defaultEnv, ...(options.env ?? {}) },
          origin: defaultEnv.PPLX_ORIGIN
            ? normalizeOrigin(defaultEnv.PPLX_ORIGIN)
            : model.baseUrl || defaultEnv.PPLX_ORIGIN,
          signal: options.signal,
          timeoutMs: options.timeoutMs,
          getCurrentSystemPrompt,
          onPayload: options.onPayload,
          onResponse: options.onResponse,
          headers: options.headers,
          lastBackendUuid: uuid,
          continuation: cont,
          incognito,
        });
        let request;
        try {
          request = await openRequest(lastBackendUuid, continuation);
        } catch (error) {
          // A stale thread id is only retryable before any SSE bytes reach Pi,
          // and only for statuses that indicate the thread is gone.
          if (!continuation || !STALE_THREAD_STATUSES.has(error?.status)) throw error;
          lastBackendUuid = undefined;
          continuation = false;
          rootBackendUuid = undefined;
          request = await openRequest(undefined, false);
        }
        started = true;
        stream.push({ type: 'start', partial: output });

        let firstBackendUuid;
        const parser = parserFactory({
          onDelta: (delta) => {
            if (!textBlock) {
              textBlock = { type: 'text', text: '' };
              output.content.push(textBlock);
              stream.push({ type: 'text_start', contentIndex: 0, partial: output });
            }
            textBlock.text += delta;
            stream.push({ type: 'text_delta', contentIndex: 0, delta, partial: output });
          },
          onMetadata: ({ backendUuid, displayModel }) => {
            if (backendUuid && !firstBackendUuid) firstBackendUuid = backendUuid;
            if (backendUuid) output.responseId = backendUuid;
            if (displayModel && displayModel !== model.id) output.responseModel = displayModel;
          },
        });
        await consumeStream({ request, parser, onEvent: options.onProviderStreamEvent });
        output.usage = estimateUsage({
          inputTokens: request?.estimatedInputTokens,
          outputText: parser.answer ?? textBlock?.text ?? '',
        });
        if (!incognito && typeof options?.sessionId === 'string' && options.sessionId && threadStore) {
          const persistUuid = rootBackendUuid ?? firstBackendUuid;
          const messageCount = Array.isArray(context?.messages) ? context.messages.length : 0;
          if (persistUuid) {
            try {
              // Side-channel calls (e.g. advisor consultations) share the Pi
              // sessionId but carry a short synthesized context. A shorter
              // context must not overwrite the session's thread root or
              // message count, or the next real turn loses its thread.
              const existing = await threadStore.get({ sessionId: options.sessionId, cookie: options.apiKey });
              if (!existing || messageCount >= existing.messageCount) {
                await threadStore.set({
                  sessionId: options.sessionId,
                  cookie: options.apiKey,
                  backendUuid: persistUuid,
                  messageCount,
                });
              }
            } catch { /* best-effort; a failed persist only loses thread reuse */ }
          }
        }
        if (output.stopReason === 'pending') output.stopReason = 'stop';
        if (textBlock) {
          stream.push({
            type: 'text_end',
            contentIndex: 0,
            content: textBlock.text,
            partial: output,
      });
        }
        stream.push({ type: 'done', reason: 'stop', message: output });
        stream.end();
      } catch (error) {
        if (textBlock && started) {
          // Do not emit a second terminal event or leave an open text block in
          // the partial message exposed to Pi. The error terminal is authoritative.
          output.content = output.content.filter((block) => block !== textBlock);
        }
        fail(error);
      }
    })();

    return stream;
  }

  return {
    stream: execute,
    streamSimple: execute,
  };
}
