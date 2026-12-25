export const PROVIDER_ID = 'pplx-proxy';
export const API_ID = 'pplx-proxy-router';
export const DEFAULT_BASE_URL = 'http://127.0.0.1:8892/v1';

const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 8192;
const MIN_OUTPUT_TOKENS = 16;
const SUMMARIZATION_PROMPT_PREFIX = 'You are a context summarization assistant.';
const THINKING_LEVEL_MAP = Object.freeze({
  off: 'none',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
});

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (typeof part === 'string') return part;
    if (!part || typeof part !== 'object') return '';
    return typeof part.text === 'string' ? part.text : '';
  }).join('\n');
}

function fallbackSystemPrompt(messages) {
  return (messages ?? [])
    .filter((message) => message?.role === 'system')
    .map((message) => contentText(message.content))
    .join('\n\n');
}

function fallbackCurrentTools(messages) {
  const tools = new Map();
  for (const message of messages ?? []) {
    if (message?.role !== 'system') continue;
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool?.name);
    for (const tool of message.toolsAdded ?? []) {
      if (typeof tool?.name === 'string') tools.set(tool.name, tool);
    }
  }
  return [...tools.values()];
}

function fallbackDeclaredTools(messages) {
  const tools = new Map();
  for (const message of messages ?? []) {
    if (message?.role !== 'system') continue;
    for (const tool of message.toolsAdded ?? []) {
      if (typeof tool?.name === 'string') tools.set(tool.name, tool);
    }
  }
  return [...tools.values()];
}

function fallbackHasNonAdditiveToolChanges(messages) {
  const seen = new Set();
  for (const message of messages ?? []) {
    if (message?.role !== 'system') continue;
    if ((message.toolsRemoved?.length ?? 0) > 0) return true;
    for (const tool of message.toolsAdded ?? []) {
      if (seen.has(tool?.name)) return true;
      seen.add(tool?.name);
    }
  }
  return false;
}

function currentTools(messages, helper) {
  const tools = typeof helper === 'function' ? helper(messages) : fallbackCurrentTools(messages);
  return Array.isArray(tools) ? tools : [];
}

function declaredTools(messages, helper) {
  const tools = typeof helper === 'function' ? helper(messages) : fallbackDeclaredTools(messages);
  return Array.isArray(tools) ? tools : [];
}

function hasNonAdditiveToolChanges(messages, helper) {
  return typeof helper === 'function'
    ? Boolean(helper(messages))
    : fallbackHasNonAdditiveToolChanges(messages);
}

export function hasToolHistory(messages) {
  return (messages ?? []).some((message) => {
    if (!message || typeof message !== 'object') return false;
    if (message.role === 'toolResult' || message.role === 'tool') return true;
    if (message.type === 'function_call' || message.type === 'function_call_output') return true;
    if ((message.tool_calls?.length ?? 0) > 0) return true;
    return Array.isArray(message.content)
      && message.content.some((block) => block?.type === 'toolCall');
  });
}

function isExplicitToolRequest(choice) {
  return choice !== undefined && choice !== null && choice !== false && choice !== 'none';
}

function isSummarizationRequest(context, options, getCurrentSystemPrompt) {
  if (options?.cacheRetention !== 'none' || !options?.maxTokens) return false;
  let prompt = '';
  try {
    prompt = typeof getCurrentSystemPrompt === 'function'
      ? getCurrentSystemPrompt(context?.messages ?? [])
      : fallbackSystemPrompt(context?.messages);
  } catch {
    prompt = fallbackSystemPrompt(context?.messages);
  }
  return typeof prompt === 'string' && prompt.startsWith(SUMMARIZATION_PROMPT_PREFIX);
}

function credentialKey(credential) {
  if (typeof credential?.key === 'string' && credential.key.length > 0) return credential.key;
  if (typeof credential?.apiKey === 'string' && credential.apiKey.length > 0) return credential.apiKey;
  return undefined;
}

function environmentKey(env) {
  const key = env?.PPLX_PROXY_API_KEY;
  return typeof key === 'string' && key.trim().length > 0 ? key : undefined;
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function hasImageCapability(capabilities) {
  if (Array.isArray(capabilities)) {
    return capabilities.some((capability) => {
      if (typeof capability === 'string') return /image|vision|multimodal/i.test(capability);
      return capability && typeof capability === 'object'
        && /image|vision|multimodal/i.test(String(capability.type ?? capability.name ?? ''));
    });
  }
  if (capabilities && typeof capabilities === 'object') {
    return capabilities.image === true || capabilities.images === true || capabilities.vision === true;
  }
  return false;
}

function modelCompat() {
  return {
    supportsDeveloperRole: true,
    supportsMidConvoSystemMessages: false,
    supportsMidConvoToolAdditions: false,
    supportsMidConvoEffort: false,
    supportsLongCacheRetention: false,
    supportsExplicitPromptCacheMode: false,
    supportsStrictMode: false,
    supportsOpenAIGrammarTools: false,
    supportsAdditionalTools: false,
    supportsToolSearch: false,
    supportsMaxOutputTokens: false,
    supportsReasoningEffort: true,
    supportsUsageInStreaming: false,
    supportsStore: false,
    supportsFinishReason: true,
    sendSessionAffinityHeaders: false,
    maxTokensField: 'max_completion_tokens',
    thinkingFormat: 'openai',
  };
}

export function normalizeBaseUrl(value = DEFAULT_BASE_URL) {
  const raw = typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('PPLX_PROXY_URL must be a valid HTTP URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError('PPLX_PROXY_URL must use HTTP(S), without credentials, query, or fragment');
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (!path) url.pathname = '/v1';
  else if (!path.endsWith('/v1')) url.pathname = `${path}/v1`;
  else url.pathname = path;
  return url.toString();
}

export function normalizeToolMode(value) {
  const mode = typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : 'text';
  if (mode !== 'text' && mode !== 'auto') {
    throw new TypeError('PPLX_PI_TOOL_MODE must be "text" or "auto"');
  }
  return mode;
}

export function mapModel(model, baseUrl) {
  if (!model || typeof model.id !== 'string' || !model.id.trim()) {
    throw new TypeError('Perplexity model catalogue contains an invalid model ID');
  }
  const id = model.id.trim();
  const reasoning = Boolean(model.thinking || model.thinking_available);
  const input = hasImageCapability(model.capabilities)
    || (Array.isArray(model.input) && model.input.includes('image'))
    ? ['text', 'image']
    : ['text'];
  return {
    type: 'chat',
    id,
    name: typeof model.name === 'string' && model.name.trim() ? model.name : id,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl,
    contextWindow: positiveInteger(model.context_length, DEFAULT_CONTEXT_WINDOW),
    maxTokens: positiveInteger(model.max_output_tokens, DEFAULT_MAX_TOKENS),
    input,
    reasoning,
    ...(reasoning ? { thinkingLevelMap: { ...THINKING_LEVEL_MAP } } : {}),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: modelCompat(),
    ...(typeof model.description === 'string' ? { description: model.description } : {}),
  };
}

export function mapModelCatalogue(payload, baseUrl) {
  if (!payload || !Array.isArray(payload.data) || payload.data.length === 0) {
    throw new TypeError('Perplexity model catalogue is empty or malformed');
  }
  const seen = new Set();
  return payload.data.map((model) => {
    const mapped = mapModel(model, baseUrl);
    if (seen.has(mapped.id)) throw new TypeError(`Duplicate Perplexity model ID: ${mapped.id}`);
    seen.add(mapped.id);
    return mapped;
  });
}

function explicitMaxTokens(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(MIN_OUTPUT_TOKENS, numeric) : value;
}

export function normalizePayload(payload, {
  api = 'chat',
  hasExplicitMax = false,
  internal = false,
  stripTools = false,
  maxTokens,
} = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const next = { ...payload };
  delete next.prompt_cache_key;
  delete next.prompt_cache_retention;
  delete next.prompt_cache_options;

  if (api === 'chat') {
    next.stream_options = { ...(next.stream_options ?? {}), include_usage: false };
    delete next.store;
    delete next.max_tokens;
    delete next.max_completion_tokens;
    if (hasExplicitMax && !internal) next.max_completion_tokens = explicitMaxTokens(maxTokens);
    if (stripTools) {
      delete next.tools;
      delete next.tool_choice;
      delete next.functions;
      delete next.function_call;
    }
  } else {
    delete next.max_output_tokens;
    if (hasExplicitMax && !internal) next.max_output_tokens = explicitMaxTokens(maxTokens);
  }
  return next;
}

function adaptOptions(options, {
  api,
  stripTools,
  internal,
  replayToolChoice,
  getCurrentSystemPrompt,
  context,
}) {
  const originalOnPayload = options?.onPayload;
  const hasExplicitMax = Boolean(options?.maxTokens);
  const next = {
    ...options,
    cacheRetention: 'none',
    onPayload: async (payload, model) => {
      const replacement = typeof originalOnPayload === 'function'
        ? await originalOnPayload(payload, model)
        : undefined;
      return normalizePayload(replacement === undefined ? payload : replacement, {
        api,
        hasExplicitMax,
        internal,
        stripTools,
        maxTokens: options?.maxTokens,
      });
    },
  };
  if (replayToolChoice !== undefined) next.toolChoice = replayToolChoice;
  return next;
}

function replayToolContext(context, options, helpers) {
  const messages = context?.messages ?? [];
  if (!hasToolHistory(messages)) return { context, toolChoice: options?.toolChoice };
  const current = currentTools(messages, helpers.getCurrentTools);
  const declared = declaredTools(messages, helpers.getDeclaredTools);
  const nonAdditive = hasNonAdditiveToolChanges(messages, helpers.hasNonAdditiveToolChanges);
  const currentNames = new Set(current.map((tool) => tool?.name).filter(Boolean));
  const additions = nonAdditive
    ? declared
    : declared.filter((tool) => !currentNames.has(tool?.name));
  let nextContext = context;
  if (additions.length > 0) {
    nextContext = {
      ...context,
      messages: [
        ...messages,
        { role: 'system', content: '', toolsAdded: additions, timestamp: 0 },
      ],
    };
  }
  const replayOnly = nonAdditive || current.length === 0 || additions.length > 0;
  const originalChoice = options?.toolChoice;
  const toolChoice = replayOnly && declared.length > 0
    && (originalChoice === undefined || originalChoice === 'auto')
    ? 'none'
    : originalChoice;
  return { context: nextContext, toolChoice };
}

function createRoutingApi({ chatApi, responsesApi, mode, helpers }) {
  const route = (model, context, options, simple) => {
    const messages = context?.messages ?? [];
    const history = hasToolHistory(messages);
    const tools = currentTools(messages, helpers.getCurrentTools);
    const choice = options?.toolChoice;
    const explicitToolRequest = isExplicitToolRequest(choice);
    const useResponses = history || explicitToolRequest
      || (mode === 'auto' && tools.length > 0 && choice !== 'none');
    const internal = isSummarizationRequest(context, options, helpers.getCurrentSystemPrompt);
    if (!useResponses) {
      const adapted = adaptOptions(options, {
        api: 'chat',
        stripTools: true,
        internal,
        replayToolChoice: choice,
        getCurrentSystemPrompt: helpers.getCurrentSystemPrompt,
        context,
      });
      return chatApi[simple ? 'streamSimple' : 'stream'](model, context, adapted);
    }
    const replay = replayToolContext(context, options, helpers);
    const adapted = adaptOptions(options, {
      api: 'responses',
      stripTools: false,
      internal,
      replayToolChoice: replay.toolChoice,
      getCurrentSystemPrompt: helpers.getCurrentSystemPrompt,
      context,
    });
    return responsesApi[simple ? 'streamSimple' : 'stream'](model, replay.context, adapted);
  };
  return {
    stream: (model, context, options) => route(model, context, options, false),
    streamSimple: (model, context, options) => route(model, context, options, true),
  };
}

export function createPplxProxyProvider(dependencies = {}) {
  if (typeof dependencies.createProvider !== 'function') {
    throw new TypeError('createProvider factory is required');
  }
  const env = dependencies.env ?? process.env;
  const baseUrl = normalizeBaseUrl(env.PPLX_PROXY_URL);
  const mode = normalizeToolMode(env.PPLX_PI_TOOL_MODE);
  const fetchImpl = dependencies.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');
  const chatApi = dependencies.chatApi ?? dependencies.openAICompletionsApi?.();
  const responsesApi = dependencies.responsesApi ?? dependencies.openAIResponsesApi?.();
  if (typeof chatApi?.stream !== 'function' || typeof chatApi?.streamSimple !== 'function') {
    throw new TypeError('openAICompletionsApi factory is required');
  }
  if (typeof responsesApi?.stream !== 'function' || typeof responsesApi?.streamSimple !== 'function') {
    throw new TypeError('openAIResponsesApi factory is required');
  }
  const helpers = {
    getCurrentTools: dependencies.getCurrentTools,
    getDeclaredTools: dependencies.getDeclaredTools,
    getCurrentSystemPrompt: dependencies.getCurrentSystemPrompt,
    hasNonAdditiveToolChanges: dependencies.hasNonAdditiveToolChanges,
  };
  const api = createRoutingApi({ chatApi, responsesApi, mode, helpers });

  return dependencies.createProvider({
    id: PROVIDER_ID,
    name: 'Perplexity Proxy',
    baseUrl,
    auth: {
      apiKey: {
        name: 'Perplexity proxy API key',
        async login(interaction) {
          interaction.signal?.throwIfAborted();
          const key = await interaction.prompt({ type: 'secret', message: 'Perplexity proxy API key' });
          interaction.signal?.throwIfAborted();
          if (typeof key !== 'string' || !key) throw new Error('An API key is required');
          return { type: 'api_key', key };
        },
        async resolve({ ctx, credential, signal, env: requestEnv } = {}) {
          signal?.throwIfAborted();
          const stored = credentialKey(credential);
          if (stored) {
            return {
              auth: { apiKey: stored },
              env: credential?.env,
              source: 'stored credential',
            };
          }
          if (credential) return undefined;
          let key;
          if (typeof ctx?.env === 'function') key = await ctx.env('PPLX_PROXY_API_KEY');
          else if (requestEnv) key = environmentKey(requestEnv);
          else key = environmentKey(env);
          signal?.throwIfAborted();
          if (typeof key !== 'string' || !key) return undefined;
          return { auth: { apiKey: key }, env: { PPLX_PROXY_API_KEY: key }, source: 'PPLX_PROXY_API_KEY' };
        },
      },
    },
    models: [mapModel({ id: 'auto', name: 'Perplexity Best' }, baseUrl)],
    fetchModels: async (context = {}) => {
      const key = credentialKey(context.credential) ?? environmentKey(context.env ?? env);
      if (!key) throw new Error('PPLX_PROXY_API_KEY is not configured');
      const catalogueBaseUrl = context.baseUrl ? normalizeBaseUrl(context.baseUrl) : baseUrl;
      let response;
      try {
        response = await fetchImpl(`${catalogueBaseUrl}/models`, {
          headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
          signal: context.signal,
        });
      } catch (error) {
        if (context.signal?.aborted) throw error;
        throw new Error('Unable to fetch Perplexity model catalogue (network error)');
      }
      const status = response?.status;
      if (!response || response.ok === false || (typeof status === 'number' && (status < 200 || status >= 300))) {
        throw new Error(`Unable to fetch Perplexity model catalogue (HTTP ${status ?? 'unknown'})`);
      }
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error('Perplexity model catalogue returned invalid JSON');
      }
      return mapModelCatalogue(payload, catalogueBaseUrl);
    },
    api,
  });
}

export function registerPplxProxyExtension(pi, dependencies = {}) {
  if (typeof pi?.registerProvider !== 'function') {
    throw new TypeError('Pi registerProvider API is required');
  }
  const provider = createPplxProxyProvider(dependencies);
  pi.registerProvider(provider);
  return provider;
}
