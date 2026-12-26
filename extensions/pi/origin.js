export const PERPLEXITY_ORIGIN = 'https://www.perplexity.ai';

const PERPLEXITY_HOSTS = new Set(['www.perplexity.ai', 'perplexity.ai']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function originError(message) {
  const error = new Error(message);
  error.code = 'ORIGIN_INVALID';
  return error;
}

/**
 * Normalize the only origins that may receive a Perplexity session cookie.
 * Remote origins must be HTTPS Perplexity hosts. Loopback HTTP is retained for
 * isolated local test doubles; it is never a remote gateway or proxy setting.
 */
export function normalizeOrigin(value = PERPLEXITY_ORIGIN) {
  if (value === undefined) value = PERPLEXITY_ORIGIN;
  if (typeof value !== 'string' || !value.trim()) {
    throw originError('Perplexity origin must be a non-empty URL string');
  }
  const raw = value.trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw originError('Perplexity origin must be a valid URL');
  }

  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    || url.username || url.password || url.search || url.hash
    || raw.includes('?') || raw.includes('#')) {
    throw originError('Perplexity origin must use HTTPS (or loopback HTTP), without credentials, query, or fragment');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw originError('Perplexity origin must not include a path');
  }
  if (!loopback && !PERPLEXITY_HOSTS.has(url.hostname)) {
    throw originError('Perplexity origin must be a Perplexity host');
  }
  if (!loopback && url.port && url.port !== '443') {
    throw originError('Perplexity origin must use the default HTTPS port');
  }
  return url.origin;
}
