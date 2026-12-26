import { normalizeCookie } from './auth.js';
import { PERPLEXITY_ORIGIN } from './catalogue.js';
import { providerError } from './errors.js';
import { normalizeOrigin } from './origin.js';

// Email-OTP login via NextAuth, mirroring the flow Perplexity's own web
// login uses: fetch a CSRF token, request an OTP email, then exchange the
// code for a session token. The returned token is a raw session token, so
// callers store it with setStoredCookie (normalizeCookie wraps it as
// __Secure-next-auth.session-token).

const AUTH_BASE = '/api/auth';
const SESSION_COOKIE_NAMES = ['__Secure-next-auth.session-token', 'next-auth.session-token'];

function fixedError(message, code, { status, cause } = {}) {
  return providerError(message, code, { status, cause });
}

function authHeaders(origin, { json = false, cookie } = {}) {
  return {
    accept: 'application/json',
    ...(json ? { 'content-type': 'application/json' } : {}),
    origin,
    referer: `${origin}/`,
    'x-app-apiversion': '2.18',
    'x-app-apiclient': 'default',
    ...(cookie ? { cookie } : {}),
  };
}

async function authFetch({ fetchImpl, url, init, label }) {
  let response;
  try {
    response = await fetchImpl(url, { ...init, redirect: 'manual' });
  } catch (error) {
    throw fixedError(`Unable to ${label} (network error)`, 'UPSTREAM_NETWORK', { cause: error });
  }
  if (!response || typeof response.status !== 'number') {
    throw fixedError(`Unable to ${label}`, 'UPSTREAM_HTTP');
  }
  if (response.status >= 300 && response.status < 400) {
    throw fixedError(`Unable to ${label} (redirect refused)`, 'UPSTREAM_REDIRECT', { status: response.status });
  }
  if (response.status < 200 || response.status >= 300) {
    try { await response?.body?.cancel?.(); } catch { /* best effort */ }
    throw fixedError(
      `Unable to ${label} (HTTP ${response.status})`,
      response.status === 401 || response.status === 403 ? 'AUTH_EXPIRED' : 'UPSTREAM_HTTP',
      { status: response.status },
    );
  }
  return response;
}

async function parseJson(response, label) {
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    throw fixedError(`Perplexity returned a non-JSON response for ${label}`, 'UPSTREAM_CONTENT_TYPE');
  }
  try {
    return await response.json();
  } catch {
    throw fixedError(`Perplexity returned invalid JSON for ${label}`, 'UPSTREAM_INVALID_JSON');
  }
}

function setCookiePairs(response) {
  const getSetCookie = response.headers?.getSetCookie;
  if (typeof getSetCookie === 'function') {
    try { return getSetCookie.call(response.headers); } catch { return []; }
  }
  const single = response.headers?.get?.('set-cookie');
  return single ? [single] : [];
}

function cookieHeaderFrom(setCookies) {
  return setCookies
    .map((entry) => String(entry).split(';')[0]?.trim())
    .filter((pair) => pair && pair.includes('='))
    .join('; ');
}

function tokenFromPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  for (const key of ['token', 'accessToken', 'jwt', 'access_token']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** Extract a (possibly chunked) session token from Set-Cookie entries. */
export function sessionTokenFromSetCookies(setCookies) {
  const cookies = new Map();
  for (const entry of setCookies ?? []) {
    const pair = String(entry).split(';')[0]?.trim();
    const separator = pair?.indexOf('=');
    if (!pair || separator < 1) continue;
    cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
  }
  for (const name of SESSION_COOKIE_NAMES) {
    const direct = cookies.get(name);
    if (direct) {
      try { return decodeURIComponent(direct); } catch { return direct; }
    }
    const chunks = [];
    for (let index = 0; ; index += 1) {
      const chunk = cookies.get(`${name}.${index}`);
      if (!chunk) break;
      chunks.push(chunk);
    }
    if (chunks.length > 0) {
      const joined = chunks.join('');
      try { return decodeURIComponent(joined); } catch { return joined; }
    }
  }
  return undefined;
}

/**
 * Run the email-OTP login. `promptForOtp(email)` is called after the OTP
 * email is sent; return null/undefined to abort. Env PPLX_OTP, when set,
 * is used instead of prompting. Returns the raw session token.
 */
export async function loginWithEmailOtp({
  email,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  origin = PERPLEXITY_ORIGIN,
  signal,
  promptForOtp,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');
  const address = typeof email === 'string' ? email.trim() : '';
  if (!address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
    throw fixedError('A valid Perplexity email address is required', 'OTP_EMAIL_INVALID');
  }
  const base = normalizeOrigin(origin);
  const csrfResponse = await authFetch({
    fetchImpl,
    url: `${base}${AUTH_BASE}/csrf`,
    init: { method: 'GET', headers: authHeaders(base), signal },
    label: 'fetch CSRF token',
  });
  const csrfPayload = await parseJson(csrfResponse, 'CSRF token response');
  const csrfToken = csrfPayload?.csrfToken;
  if (typeof csrfToken !== 'string' || !csrfToken) {
    throw fixedError('Perplexity auth response did not include a CSRF token', 'OTP_CSRF_INVALID');
  }
  const cookieHeader = cookieHeaderFrom(setCookiePairs(csrfResponse));
  if (!cookieHeader) {
    throw fixedError('Perplexity auth response did not include cookies required for OTP login', 'OTP_COOKIE_MISSING');
  }
  await authFetch({
    fetchImpl,
    url: `${base}${AUTH_BASE}/signin-email`,
    init: {
      method: 'POST',
      headers: authHeaders(base, { json: true, cookie: cookieHeader }),
      body: JSON.stringify({ email: address, csrfToken }),
      signal,
    },
    label: 'send OTP email',
  });
  const otp = String(env?.PPLX_OTP ?? '').trim()
    || (typeof promptForOtp === 'function' ? await promptForOtp(address) : undefined);
  if (!otp || !String(otp).trim()) {
    throw fixedError('OTP code is required to complete Perplexity login', 'OTP_REQUIRED');
  }
  const otpResponse = await authFetch({
    fetchImpl,
    url: `${base}${AUTH_BASE}/signin-otp`,
    init: {
      method: 'POST',
      headers: authHeaders(base, { json: true, cookie: cookieHeader }),
      body: JSON.stringify({ email: address, otp: String(otp).trim(), csrfToken }),
      signal,
    },
    label: 'verify OTP code',
  });
  const payload = await parseJson(otpResponse, 'OTP verification response');
  const token = tokenFromPayload(payload) ?? sessionTokenFromSetCookies(setCookiePairs(otpResponse));
  if (!token) {
    throw fixedError('Perplexity OTP response did not include a session token', 'OTP_TOKEN_MISSING');
  }
  // Validate the token shape the same way stored credentials are validated.
  normalizeCookie(token);
  return token;
}
