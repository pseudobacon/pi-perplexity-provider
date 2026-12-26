import { normalizeCookie } from './auth.js';
import { AUTH_SESSION_PATH, DEFAULT_API_VERSION, PERPLEXITY_ORIGIN, accountTierFromSession } from './catalogue.js';
import { providerError } from './errors.js';
import { normalizeOrigin } from './origin.js';

export const RATE_LIMIT_PATH = '/rest/rate-limit';

function quotaError(message, code, { status, cause } = {}) {
  return providerError(message, code, { status, cause });
}

async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // Best effort only; no upstream body is read or included in errors.
  }
}

/**
 * Fetch the server-reported remaining query budget. Verified live on a Pro
 * account: GET /rest/rate-limit returns JSON { remaining: <integer> }, and
 * `remaining` decrements by 1 per ask. The reset window is not reported by
 * the endpoint, so callers must not invent one.
 */
export async function fetchRateLimit({
  cookie,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  signal,
  origin = PERPLEXITY_ORIGIN,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');
  const base = normalizeOrigin(origin);
  const version = typeof env?.PPLX_API_VERSION === 'string' && env.PPLX_API_VERSION.trim()
    ? env.PPLX_API_VERSION.trim() : DEFAULT_API_VERSION;
  let response;
  try {
    response = await fetchImpl(`${base}${RATE_LIMIT_PATH}`, {
      headers: {
        cookie: normalizeCookie(cookie),
        accept: 'application/json',
        'x-app-apiversion': version,
        origin: base,
        referer: `${base}/`,
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
      },
      signal,
      redirect: 'manual',
    });
  } catch (error) {
    if (signal?.aborted) throw quotaError('Request was aborted', 'ABORTED');
    throw quotaError('Unable to fetch Perplexity rate limit (network error)', 'UPSTREAM_NETWORK', { cause: error });
  }
  const status = typeof response?.status === 'number' ? response.status : 'unknown';
  if (!response || response.ok === false || (typeof status === 'number' && (status < 200 || status >= 300))) {
    await cancelBody(response);
    throw quotaError(
      `Unable to fetch Perplexity rate limit (HTTP ${status})`,
      status === 401 || status === 403 ? 'AUTH_EXPIRED' : 'UPSTREAM_HTTP',
      { status },
    );
  }
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    await cancelBody(response);
    throw quotaError('Perplexity rate limit returned a non-JSON response', 'UPSTREAM_CONTENT_TYPE');
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    if (signal?.aborted) throw quotaError('Request was aborted', 'ABORTED');
    throw quotaError('Perplexity rate limit returned invalid JSON', 'QUOTA_INVALID');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || !Number.isSafeInteger(payload.remaining) || payload.remaining < 0) {
    throw quotaError('Perplexity rate limit returned an invalid remaining count', 'QUOTA_INVALID');
  }
  return { remaining: payload.remaining };
}

/** Best-effort subscription tier from the authenticated session. Returns undefined on any failure. */
export async function fetchAccountTier({ cookie, fetch: fetchImpl = globalThis.fetch, env = process.env, signal, origin = PERPLEXITY_ORIGIN } = {}) {
  try {
    const base = normalizeOrigin(origin);
    const version = typeof env?.PPLX_API_VERSION === 'string' && env.PPLX_API_VERSION.trim()
      ? env.PPLX_API_VERSION.trim() : DEFAULT_API_VERSION;
    const response = await fetchImpl(`${base}${AUTH_SESSION_PATH}`, {
      headers: {
        cookie: normalizeCookie(cookie),
        accept: 'application/json',
        'x-app-apiversion': version,
        origin: base,
        referer: `${base}/`,
      },
      signal,
      redirect: 'manual',
    });
    if (!response || response.ok === false) return undefined;
    const contentType = response.headers?.get?.('content-type') ?? '';
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return undefined;
    const payload = await response.json();
    const tier = accountTierFromSession(payload);
    return tier === 'free' ? undefined : tier;
  } catch {
    return undefined;
  }
}

/** Human-readable quota summary. Never claims a reset time the API does not report. */
export function formatQuotaDisplay({ remaining, accountTier } = {}) {
  const lines = ['Perplexity quota:'];
  if (typeof accountTier === 'string' && accountTier.trim()) {
    lines.push(`Subscription: ${accountTier.trim()}`);
  }
  lines.push(`Remaining queries: ${remaining}`);
  lines.push('Reset window is not reported by the rate-limit endpoint.');
  return lines.join('\n');
}
