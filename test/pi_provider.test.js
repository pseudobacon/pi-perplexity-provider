import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_ID,
  PROVIDER_ID,
  createPplxProxyProvider,
  hasToolHistory,
  mapModelCatalogue,
  normalizeBaseUrl,
  normalizeToolMode,
} from '../extensions/pi/provider.js';

const tool = {
  name: 'read',
  description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
};

function contextWithTools(messages = []) {
  return {
    messages: [
      { role: 'system', content: 'ordinary system prompt', toolsAdded: [tool], timestamp: 0 },
      ...messages,
    ],
  };
}

function currentTools(messages) {
  const tools = new Map();
  for (const message of messages ?? []) {
    if (message?.role !== 'system') continue;
    for (const removed of message.toolsRemoved ?? []) tools.delete(removed?.name);
    for (const added of message.toolsAdded ?? []) tools.set(added?.name, added);
  }
  return [...tools.values()];
}

function fakeNativeApi(kind, calls) {
  const run = async (model, context, options) => {
    const effectiveMax = options?.maxTokens ?? model.maxTokens;
    const payload = {
      model: model.id,
      stream: true,
      ...(kind === 'chat'
        ? { messages: [], max_completion_tokens: effectiveMax, stream_options: { include_usage: true } }
        : { input: [], max_output_tokens: effectiveMax }),
      tools: currentTools(context.messages),
      ...(options?.toolChoice ? { tool_choice: options.toolChoice } : {}),
      prompt_cache_key: 'pi-session',
      prompt_cache_retention: '24h',
    };
    const replacement = await options?.onPayload?.(payload, model);
    const result = {
      kind,
      model,
      context,
      options,
      payload: replacement === undefined ? payload : replacement,
    };
    calls.push(result);
    return result;
  };
  return {
    stream: run,
    streamSimple: run,
  };
}

function makeProvider({ env = {}, fetchImpl } = {}) {
  const calls = { chat: [], responses: [] };
  const chatApi = fakeNativeApi('chat', calls.chat);
  const responsesApi = fakeNativeApi('responses', calls.responses);
  const provider = createPplxProxyProvider({
    createProvider: (definition) => definition,
    env: {
      PPLX_PROXY_URL: 'http://127.0.0.1:8892',
      PPLX_PROXY_API_KEY: 'environment-key',
      ...env,
    },
    fetch: fetchImpl ?? (async () => new Response('{}', { status: 200 })),
    chatApi,
    responsesApi,
  });
  return { provider, calls };
}

function piModel() {
  return {
    id: 'test-model',
    name: 'Test model',
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: 'http://127.0.0.1:8892/v1',
    contextWindow: 128000,
    maxTokens: 8192,
    input: ['text'],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {},
  };
}

test('normalizes proxy base URLs and rejects unsafe URLs', () => {
  assert.equal(normalizeBaseUrl('http://localhost:8892'), 'http://localhost:8892/v1');
  assert.equal(normalizeBaseUrl('http://localhost:8892/v1/'), 'http://localhost:8892/v1');
  assert.equal(normalizeBaseUrl('https://proxy.example/api'), 'https://proxy.example/api/v1');
  assert.throws(() => normalizeBaseUrl('https://user:pass@example.com'), /without credentials/);
  assert.throws(() => normalizeBaseUrl('https://example.com/v1?x=1'), /query/);
  assert.equal(normalizeToolMode(undefined), 'text');
  assert.equal(normalizeToolMode('AUTO'), 'auto');
  assert.throws(() => normalizeToolMode('invalid'), /text.*auto/);
});

test('maps live model metadata without enabling prompt caching', () => {
  const models = mapModelCatalogue({
    object: 'list',
    data: [
      {
        id: 'gpt',
        name: 'GPT',
        context_length: 65536,
        max_output_tokens: 4096,
        thinking_available: true,
        capabilities: ['text', 'image'],
      },
      { id: 'auto', name: 'Perplexity Best' },
    ],
  }, 'http://127.0.0.1:8892/v1');
  assert.equal(models[0].provider, PROVIDER_ID);
  assert.equal(models[0].api, API_ID);
  assert.equal(models[0].contextWindow, 65536);
  assert.equal(models[0].maxTokens, 4096);
  assert.deepEqual(models[0].input, ['text', 'image']);
  assert.equal(models[0].reasoning, true);
  assert.equal(models[0].thinkingLevelMap.max, 'xhigh');
  assert.equal(models[0].compat.supportsMaxOutputTokens, false);
  assert.equal(models[0].compat.supportsUsageInStreaming, false);
  assert.equal('promptCache' in models[0], false);
  assert.equal(models[1].reasoning, false);
  assert.throws(() => mapModelCatalogue({ data: [{ id: 'same' }, { id: 'same' }] }, 'http://x/v1'), /Duplicate/);
});

test('resolves stored and environment API keys without exposing them in sources', async () => {
  const { provider } = makeProvider();
  const stored = await provider.auth.apiKey.resolve({
    credential: { key: 'stored-secret', env: { PPLX_PROXY_API_KEY: 'credential-env' } },
    ctx: { env: async () => 'context-secret' },
  });
  assert.equal(stored.auth.apiKey, 'stored-secret');
  assert.equal(stored.source, 'stored credential');
  assert.deepEqual(stored.env, { PPLX_PROXY_API_KEY: 'credential-env' });
  const environment = await provider.auth.apiKey.resolve({
    ctx: { env: async (name) => name === 'PPLX_PROXY_API_KEY' ? 'environment-secret' : undefined },
  });
  assert.equal(environment.auth.apiKey, 'environment-secret');
  assert.equal(environment.source, 'PPLX_PROXY_API_KEY');
  assert.deepEqual(environment.env, { PPLX_PROXY_API_KEY: 'environment-secret' });
  assert.equal((await provider.auth.apiKey.resolve()).auth.apiKey, 'environment-key');
  assert.equal(await provider.auth.apiKey.resolve({ credential: {}, env: {} }), undefined);
});

test('fetches and validates the live model catalogue with stored credentials', async () => {
  const requests = [];
  const { provider } = makeProvider({
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ object: 'list', data: [{ id: 'live-model', name: 'Live' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const models = await provider.fetchModels({
    credential: { key: 'stored-secret' },
    env: { PPLX_PROXY_API_KEY: 'environment-secret' },
    signal: new AbortController().signal,
  });
  assert.equal(models[0].id, 'live-model');
  assert.equal(requests[0].url, 'http://127.0.0.1:8892/v1/models');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer stored-secret');
  assert.equal(requests[0].init.signal.aborted, false);
});

test('catalogue HTTP errors do not include response bodies or credentials', async () => {
  const { provider } = makeProvider({
    fetchImpl: async () => new Response('secret upstream body', { status: 403 }),
  });
  await assert.rejects(
    provider.fetchModels({ credential: { key: 'stored-secret' }, signal: new AbortController().signal }),
    (error) => {
      assert.match(error.message, /HTTP 403/);
      assert.doesNotMatch(error.message, /secret upstream body|stored-secret/);
      return true;
    },
  );
});

test('default text routing removes declarations and automatic output limits', async () => {
  const { provider, calls } = makeProvider();
  const result = await provider.api.streamSimple(piModel(), contextWithTools(), { apiKey: 'key' });
  assert.equal(result.kind, 'chat');
  assert.equal(calls.responses.length, 0);
  assert.equal(result.payload.tools, undefined);
  assert.equal(result.payload.tool_choice, undefined);
  assert.equal(result.payload.max_tokens, undefined);
  assert.equal(result.payload.max_completion_tokens, undefined);
  assert.equal(result.payload.stream_options.include_usage, false);
  assert.equal(result.payload.prompt_cache_key, undefined);
  assert.equal(result.payload.prompt_cache_retention, undefined);
  assert.equal(result.options.cacheRetention, 'none');
});

test('auto mode uses Responses for declared tools without automatic caps', async () => {
  const { provider, calls } = makeProvider({ env: { PPLX_PI_TOOL_MODE: 'auto' } });
  const result = await provider.api.streamSimple(piModel(), contextWithTools(), { apiKey: 'key' });
  assert.equal(result.kind, 'responses');
  assert.equal(calls.chat.length, 0);
  assert.equal(result.payload.tools.length, 1);
  assert.equal(result.payload.max_output_tokens, undefined);
  assert.equal(result.payload.prompt_cache_key, undefined);
  assert.equal(result.payload.prompt_cache_options, undefined);
});

test('explicit tool choice opts into Responses and none retains text routing', async () => {
  const { provider } = makeProvider();
  const automatic = await provider.api.streamSimple(piModel(), contextWithTools(), {
    apiKey: 'key',
    toolChoice: 'auto',
  });
  assert.equal(automatic.kind, 'responses');
  assert.equal(automatic.payload.tools.length, 1);
  assert.equal(automatic.payload.tool_choice, 'auto');
  const disabled = await provider.api.streamSimple(piModel(), contextWithTools(), {
    apiKey: 'key',
    toolChoice: 'none',
  });
  assert.equal(disabled.kind, 'chat');
  assert.equal(disabled.payload.tools, undefined);
  assert.equal(disabled.payload.tool_choice, undefined);
});

test('tool history replays declared definitions with replay-only tool choice none', async () => {
  const context = {
    messages: [
      { role: 'system', content: '', toolsAdded: [tool], timestamp: 0 },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call_1|fc_1', name: 'read', arguments: { path: 'x' } }],
        timestamp: 1,
      },
      {
        role: 'toolResult',
        toolCallId: 'call_1|fc_1',
        toolName: 'read',
        content: [{ type: 'text', text: 'result' }],
        timestamp: 2,
      },
      { role: 'system', content: '', toolsRemoved: [{ name: 'read' }], timestamp: 3 },
      { role: 'user', content: [{ type: 'text', text: 'continue' }], timestamp: 4 },
    ],
  };
  const originalLength = context.messages.length;
  const { provider, calls } = makeProvider();
  const result = await provider.api.streamSimple(piModel(), context, { apiKey: 'key' });
  assert.equal(result.kind, 'responses');
  assert.equal(calls.chat.length, 0);
  assert.equal(context.messages.length, originalLength);
  assert.equal(result.context.messages.length, originalLength + 1);
  assert.deepEqual(result.context.messages.at(-1).toolsAdded, [tool]);
  assert.equal(result.payload.tools.length, 1);
  assert.equal(result.payload.tool_choice, 'none');
  assert.equal(hasToolHistory(context.messages), true);
});

test('explicit output limits remain visible while internal summarization caps are removed', async () => {
  const { provider } = makeProvider();
  const explicit = await provider.api.streamSimple(piModel(), contextWithTools(), {
    apiKey: 'key',
    maxTokens: 123,
  });
  assert.equal(explicit.payload.max_completion_tokens, 123);

  const summarization = {
    messages: [
      { role: 'system', content: 'You are a context summarization assistant. Produce a checkpoint.' },
      { role: 'user', content: 'summarize' },
    ],
  };
  const internal = await provider.api.streamSimple(piModel(), summarization, {
    apiKey: 'key',
    maxTokens: 123,
    cacheRetention: 'none',
  });
  assert.equal(internal.payload.max_completion_tokens, undefined);
  assert.equal(internal.payload.max_tokens, undefined);

  const ordinary = await provider.api.streamSimple(piModel(), contextWithTools(), {
    apiKey: 'key',
    maxTokens: 123,
    cacheRetention: 'none',
  });
  assert.equal(ordinary.payload.max_completion_tokens, 123);
});

test('payload instrumentation is preserved and replacement payloads are normalized', async () => {
  const { provider } = makeProvider();
  let called = false;
  const onResponse = () => {};
  const onProviderStreamEvent = () => {};
  const result = await provider.api.stream(piModel(), contextWithTools(), {
    apiKey: 'key',
    onPayload: async (payload) => {
      called = true;
      return { ...payload, custom_marker: 'preserved' };
    },
    onResponse,
    onProviderStreamEvent,
  });
  assert.equal(called, true);
  assert.equal(result.payload.custom_marker, 'preserved');
  assert.equal(result.payload.tools, undefined);
  assert.equal(result.options.onResponse, onResponse);
  assert.equal(result.options.onProviderStreamEvent, onProviderStreamEvent);
});

test('invalid tool mode fails during provider construction', () => {
  assert.throws(() => makeProvider({ env: { PPLX_PI_TOOL_MODE: 'sometimes' } }), /PPLX_PI_TOOL_MODE/);
});
