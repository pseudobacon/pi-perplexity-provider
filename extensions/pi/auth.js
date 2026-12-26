import { readFile as defaultReadFile } from 'node:fs/promises';
import { providerError } from './errors.js';

export const COOKIE_ENV = 'PPLX_COOKIE';
export const COOKIE_FILE_ENV = 'PPLX_COOKIE_FILE';
export const SESSION_COOKIE_NAME = '__Secure-next-auth.session-token';

function fixedError(message, code) {
  return providerError(message, code);
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw fixedError('Request was aborted', 'ABORTED');
}

function validCookiePart(part) {
  return typeof part === 'string' && part.length > 0 && !/[\x00-\x1f\x7f;]/.test(part);
}

function cookieEntries(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const entries = Object.entries(parsed);
  if (entries.length === 0 || entries.some(([name, entry]) =>
    !/^[A-Za-z0-9_.-]+$/.test(name) || !validCookiePart(entry))) return undefined;
  return entries.map(([name, entry]) => `${name}=${entry}`);
}

function sessionCookieValue(header) {
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === SESSION_COOKIE_NAME) {
      const value = part.slice(separator + 1).trim();
      return validCookiePart(value) ? value : undefined;
    }
  }
  return undefined;
}

/**
 * Accept a complete Cookie header, a JSON cookie map, or a raw session token.
 * The returned value is always suitable for the HTTP Cookie header.
 */
export function normalizeCookie(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw fixedError('A Perplexity session cookie is required', 'COOKIE_REQUIRED');
  }
  const trimmed = value.trim().replace(/^Cookie:\s*/i, '');
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw fixedError('Perplexity cookie contains invalid control characters', 'COOKIE_INVALID');
  }
  const entries = cookieEntries(trimmed);
  const header = entries ? entries.join('; ') : trimmed;
  const hasSessionCookie = sessionCookieValue(header) !== undefined;
  if (hasSessionCookie) return header;

  // A raw token is distinct from a complete cookie header. Do not guess when
  // the value looks like a cookie map containing other names.
  const looksLikeCookieHeader = header.includes(';')
    || /^[A-Za-z0-9_.-]+=/.test(header);
  if (looksLikeCookieHeader) {
    throw fixedError(
      `Perplexity cookie must include ${SESSION_COOKIE_NAME}`,
      'COOKIE_INVALID',
    );
  }
  if (!validCookiePart(header)) {
    throw fixedError('Perplexity session token is invalid', 'COOKIE_INVALID');
  }
  return `${SESSION_COOKIE_NAME}=${header}`;
}

async function readCookieFile(path, readFile, signal) {
  if (typeof path !== 'string' || !path.trim()) {
    throw fixedError('Perplexity cookie file path is empty', 'COOKIE_FILE_INVALID');
  }
  throwIfAborted(signal);
  let contents;
  try {
    contents = await readFile(path, 'utf8');
  } catch {
    throw fixedError('Unable to read the Perplexity cookie file', 'COOKIE_FILE_READ');
  }
  throwIfAborted(signal);
  return normalizeCookie(contents);
}

async function environmentValue(ctx, env, name) {
  if (typeof ctx?.env === 'function') {
    const value = await ctx.env(name);
    // A concrete ctx answer owns the variable, even when blank. Do not fall
    // through to the process environment for the same name.
    if (value !== undefined && value !== null) return value;
  }
  return env?.[name];
}

/**
 * Resolve a cookie without ever including its value in an error or source label.
 * A stored credential owns resolution; ambient variables are used only when no
 * stored credential exists, matching Pi's auth semantics.
 */
export async function resolveCookieCredential({
  credential,
  ctx,
  env = process.env,
  signal,
  readFile = defaultReadFile,
} = {}) {
  throwIfAborted(signal);
  if (credential) {
    if (typeof credential.key === 'string' && credential.key.trim()) {
      return { cookie: normalizeCookie(credential.key), source: 'stored credential' };
    }
    if (typeof credential.apiKey === 'string' && credential.apiKey.trim()) {
      return { cookie: normalizeCookie(credential.apiKey), source: 'stored credential' };
    }
    const storedEnv = credential.env ?? {};
    if (typeof storedEnv[COOKIE_ENV] === 'string' && storedEnv[COOKIE_ENV].trim()) {
      return { cookie: normalizeCookie(storedEnv[COOKIE_ENV]), source: 'stored credential' };
    }
    if (typeof storedEnv[COOKIE_FILE_ENV] === 'string' && storedEnv[COOKIE_FILE_ENV].trim()) {
      return {
        cookie: await readCookieFile(storedEnv[COOKIE_FILE_ENV], readFile, signal),
        source: 'stored credential file',
      };
    }
    return undefined;
  }

  const direct = await environmentValue(ctx, env, COOKIE_ENV);
  throwIfAborted(signal);
  if (typeof direct === 'string' && direct.trim()) {
    return { cookie: normalizeCookie(direct), source: COOKIE_ENV };
  }

  const path = await environmentValue(ctx, env, COOKIE_FILE_ENV);
  throwIfAborted(signal);
  if (typeof path === 'string' && path.trim()) {
    return {
      cookie: await readCookieFile(path, readFile, signal),
      source: COOKIE_FILE_ENV,
    };
  }
  return undefined;
}

export async function resolveCookie(options = {}) {
  return (await resolveCookieCredential(options))?.cookie;
}

export function createPerplexityAuth({ env = process.env, readFile = defaultReadFile } = {}) {
  return {
    apiKey: {
      name: 'Perplexity session cookie',
    async login(interaction) {
      throwIfAborted(interaction.signal);
      const value = await interaction.prompt({
        type: 'secret',
        message: 'Perplexity session cookie, cookie header, or session token',
      });
      throwIfAborted(interaction.signal);
      return { type: 'api_key', key: normalizeCookie(value) };
    },
    async resolve({ ctx, credential, signal, env: requestEnv } = {}) {
      const resolved = await resolveCookieCredential({
        credential,
        ctx,
        env: { ...env, ...(requestEnv ?? {}) },
        signal,
        readFile,
      });
      if (!resolved) return undefined;
      return {
        auth: { apiKey: resolved.cookie },
        env: credential?.env,
        source: resolved.source,
      };
    },
    },
  };
}
