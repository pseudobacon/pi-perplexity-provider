import { normalizeCookie } from './auth.js';
import { providerError } from './errors.js';
import { PERPLEXITY_ORIGIN, normalizeOrigin } from './origin.js';

export { PERPLEXITY_ORIGIN } from './origin.js';

export const PROVIDER_ID = 'perplexity';
export const API_ID = 'perplexity-native';
export const AUTH_SESSION_PATH = '/api/auth/session';
export const MODEL_CONFIG_PATH = '/rest/models/config/v2';
export const DEFAULT_API_VERSION = '2.18';

const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 8192;
const TIER_RANK = Object.freeze({ free: 0, pro: 1, max: 2 });
const SUPPORTED_ACCOUNT_TIERS = new Set(['pro', 'max']);
const MODEL_MODES = new Set([
  'search',
  'browser_agent',
  'asi',
  'research',
  'agentic_research',
  'study',
]);

function fixedError(message, code = 'CATALOGUE_INVALID') {
  return providerError(message, code);
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * v1 intentionally assumes a Pro or Max account. Free/unknown session tiers
 * fail closed instead of silently exposing paid picker entries.
 */
export function accountTierFromSession(payload) {
  const user = payload?.user;
  if (!user || typeof user !== 'object' || Array.isArray(user)) return 'free';
  const tier = user.subscription_tier;
  const status = user.subscription_status;
  if ((status === 'active' || status === 'trialing')
    && SUPPORTED_ACCOUNT_TIERS.has(tier)) return tier;
  return 'free';
}

export function modelCompat() {
  return {
    supportsDeveloperRole: false,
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
    supportsReasoningEffort: false,
    supportsUsageInStreaming: false,
    supportsStore: false,
    supportsFinishReason: false,
    sendSessionAffinityHeaders: false,
  };
}

export function mapModel(model, {
  providerId = PROVIDER_ID,
  apiId = API_ID,
  baseUrl = PERPLEXITY_ORIGIN,
} = {}) {
  if (!model || typeof model.id !== 'string' || !model.id.trim()) {
    throw new TypeError('Perplexity model contains an invalid ID');
  }
  const id = model.id.trim();
  return {
    type: 'chat',
    id,
    name: typeof model.name === 'string' && model.name.trim() ? model.name.trim() : id,
    api: apiId,
    provider: providerId,
    baseUrl: normalizeOrigin(baseUrl),
    // v2 accepts Pi image blocks in the latest user turn (image-only uploads).
    input: ['text', 'image'],
    contextWindow: positiveInteger(model.contextLength ?? model.context_length, DEFAULT_CONTEXT_WINDOW),
    maxTokens: positiveInteger(model.maxTokens ?? model.max_output_tokens, DEFAULT_MAX_TOKENS),
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: modelCompat(),
    // Kept as a wire-only hint. The id fallback in transport also handles Pi
    // model persistence stripping unknown fields.
    upstreamId: model.upstreamId ?? id,
    ...(typeof model.description === 'string' && model.description.trim()
      ? { description: model.description }
      : {}),
  };
}

export function autoModel(options = {}) {
  return mapModel({
    id: 'auto',
    name: 'Perplexity Best',
    upstreamId: 'pplx_pro',
    description: 'Perplexity automatic search model',
  }, options);
}

function validModelReference(value) {
  return value === null || value === undefined
    || (typeof value === 'string' && value.trim().length > 0);
}

/**
 * Parse the authenticated native v2 picker into models available to a Pro or
 * Max account. Every usable `search` mode picker slot is exposed, whether it
 * is the `non_reasoning_model` or the `reasoning_model`. Pi-facing reasoning
 * controls remain unsupported in v1; selecting a reasoning variant simply
 * sends that upstream model preference.
 */
export function parseCatalogue(payload, accountTier = 'pro') {
  if (!SUPPORTED_ACCOUNT_TIERS.has(accountTier)) {
    throw fixedError('A Perplexity Pro or Max subscription is required for this provider version', 'SUBSCRIPTION_REQUIRED');
  }
  if (!payload || typeof payload !== 'object' || payload.config_schema !== 'v2') {
    throw fixedError('Perplexity model catalogue: unsupported schema');
  }
  const models = payload.models;
  const choices = payload.search_config;
  if (!models || typeof models !== 'object' || Array.isArray(models) || Object.keys(models).length === 0
    || !Array.isArray(choices)) {
    throw fixedError('Perplexity model catalogue: incomplete response');
  }

  const discovered = new Map();
  for (const choice of choices) {
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) {
      throw fixedError('Perplexity model catalogue: invalid picker entry');
    }
    const requiredTier = choice.subscription_tier;
    if (TIER_RANK[requiredTier] === undefined) {
      throw fixedError('Perplexity model catalogue: unknown subscription tier');
    }
    if (typeof choice.label !== 'string' || !choice.label.trim()) {
      throw fixedError('Perplexity model catalogue: unnamed picker entry');
    }
    if (!validModelReference(choice.non_reasoning_model)
      || !validModelReference(choice.reasoning_model)) {
      throw fixedError('Perplexity model catalogue: invalid model identifier');
    }

    const slots = [
      { id: choice.non_reasoning_model, reasoningModel: false },
      { id: choice.reasoning_model, reasoningModel: true },
    ];
    for (const slot of slots) {
      if (slot.id === null || slot.id === undefined) continue;
      const metadata = models[slot.id];
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
        || typeof metadata.label !== 'string' || !metadata.label.trim()) {
        throw fixedError('Perplexity model catalogue: picker references missing model metadata');
      }
      if (typeof metadata.mode !== 'string' || !MODEL_MODES.has(metadata.mode)) {
        throw fixedError('Perplexity model catalogue: picker references an unsupported model mode');
      }
      if (metadata.mode !== 'search' || TIER_RANK[requiredTier] > TIER_RANK[accountTier]) continue;
      if (!discovered.has(slot.id)) {
        discovered.set(slot.id, {
          id: slot.id,
          name: metadata.label,
          description: typeof metadata.description === 'string' ? metadata.description : undefined,
          contextLength: metadata.context_length,
          maxTokens: metadata.max_output_tokens,
          upstreamId: slot.id,
          tier: requiredTier,
          reasoningModel: slot.reasoningModel,
        });
      }
    }
  }
  // An empty valid picker is not a reason to remove the always-available auto
  // alias; mapCatalogue() adds it after this function returns.
  return [...discovered.values()];
}

export function mapCatalogue(payload, accountTier = 'pro', options = {}) {
  const discovered = parseCatalogue(payload, accountTier).map((model) => mapModel(model, options));
  return [autoModel(options), ...discovered];
}

function responseStatus(response) {
  const status = response?.status;
  return typeof status === 'number' ? status : 'unknown';
}

async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // Best effort only; no upstream body is read or included in errors.
  }
}

async function responseJson(response, label, signal) {
  const status = responseStatus(response);
  if (!response || response.ok === false || (typeof status === 'number' && (status < 200 || status >= 300))) {
    await cancelBody(response);
    throw fixedError(
      `Unable to ${label} (HTTP ${status})`,
      status === 401 || status === 403 ? 'AUTH_EXPIRED' : 'UPSTREAM_HTTP',
    );
  }
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    await cancelBody(response);
    throw fixedError(`Perplexity ${label} returned a non-JSON response`);
  }
  try {
    return await response.json();
  } catch {
    if (signal?.aborted) throw fixedError('Request was aborted', 'ABORTED');
    throw fixedError(`Perplexity ${label} returned invalid JSON`);
  }
}

function discoveryHeaders(cookie, version, origin) {
  return {
    cookie,
    accept: 'application/json',
    'x-app-apiversion': version,
    origin,
    referer: `${origin}/`,
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
  };
}

async function fetchJson(fetchImpl, url, { headers, signal, label }) {
  let response;
  try {
    response = await fetchImpl(url, { headers, signal, redirect: 'manual' });
  } catch {
    if (signal?.aborted) throw fixedError('Request was aborted', 'ABORTED');
    throw fixedError(`Unable to ${label} (network error)`, 'UPSTREAM_NETWORK');
  }
  return responseJson(response, label, signal);
}

/** Fetch and validate the authenticated session and native v2 model catalogue. */
export async function fetchDirectCatalogue({
  cookie: suppliedCookie,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  signal,
  origin = PERPLEXITY_ORIGIN,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');
  const base = normalizeOrigin(origin);
  const cookie = normalizeCookie(suppliedCookie);
  const version = typeof env?.PPLX_API_VERSION === 'string' && env.PPLX_API_VERSION.trim()
    ? env.PPLX_API_VERSION.trim()
    : DEFAULT_API_VERSION;
  const headers = discoveryHeaders(cookie, version, base);

  const session = await fetchJson(fetchImpl, `${base}${AUTH_SESSION_PATH}`, {
    headers,
    signal,
    label: 'validate Perplexity session',
  });
  if (!session || typeof session !== 'object' || !session.user || typeof session.user !== 'object') {
    throw fixedError('Perplexity session is not authenticated', 'AUTH_EXPIRED');
  }
  const accountTier = accountTierFromSession(session);
  if (!SUPPORTED_ACCOUNT_TIERS.has(accountTier)) {
    throw fixedError('A Perplexity Pro or Max subscription is required for this provider version', 'SUBSCRIPTION_REQUIRED');
  }

  const payload = await fetchJson(
    fetchImpl,
    `${base}${MODEL_CONFIG_PATH}?version=${encodeURIComponent(version)}&source=default`,
    { headers, signal, label: 'fetch Perplexity model catalogue' },
  );
  return {
    models: mapCatalogue(payload, accountTier, { baseUrl: base }),
    accountTier,
  };
}
