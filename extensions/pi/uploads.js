import { normalizeCookie } from './auth.js';
import { DEFAULT_API_VERSION, PERPLEXITY_ORIGIN } from './catalogue.js';
import { providerError } from './errors.js';
import { normalizeOrigin } from './origin.js';

export const UPLOAD_PATH = '/rest/uploads/create_upload_url';
export const MAX_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 60000;

const MIME_EXTENSIONS = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
});

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
// Verified live on a Pro account: presigned uploads go to this S3 bucket.
// Keep the allowlist narrow; production storage URLs must be HTTPS, carry no
// credentials, and use one of these hosts. Loopback storage hosts are only
// accepted when the configured Perplexity origin is itself loopback (test seam).
const STORAGE_HOSTS = new Set(['ppl-ai-file-upload.s3.amazonaws.com']);

function uploadError(message, code, { status, cause } = {}) {
  return providerError(message, code, { status, cause });
}

export function isLoopbackOrigin(origin) {
  try {
    return LOOPBACK_HOSTS.has(new URL(normalizeOrigin(origin)).hostname);
  } catch {
    return false;
  }
}

function isPrivateOrLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (LOOPBACK_HOSTS.has(hostname) || LOOPBACK_HOSTS.has(host)) return true;
  if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!match) return false;
  const [a, b] = match.slice(1).map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || a === 169 && b === 254 || a === 0;
}

export function validateStorageUrl(value, { allowLoopback = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw uploadError('Perplexity returned an invalid upload URL', 'UPLOAD_INVALID');
  }
  if (url.protocol !== 'https:' && !(allowLoopback && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw uploadError('Perplexity returned a non-HTTPS upload URL', 'UPLOAD_INVALID');
  }
  if (url.username || url.password) {
    throw uploadError('Perplexity returned an upload URL with embedded credentials', 'UPLOAD_INVALID');
  }
  if (isPrivateOrLoopbackHost(url.hostname) && !allowLoopback) {
    throw uploadError('Perplexity returned an upload URL on a private or loopback host', 'UPLOAD_INVALID');
  }
  if (allowLoopback && LOOPBACK_HOSTS.has(url.hostname)) return url.href;
  if (!STORAGE_HOSTS.has(url.hostname)) {
    throw uploadError('Perplexity returned an upload URL on an unexpected host', 'UPLOAD_INVALID');
  }
  return url.href;
}

/** Strict base64 decode: reject data URLs, whitespace, and non-canonical input. */
export function decodeBase64(data) {
  if (typeof data !== 'string' || !data || data.includes(',') && data.startsWith('data:')) {
    throw uploadError('Perplexity image attachment has invalid base64 data', 'UPLOAD_INVALID');
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
    throw uploadError('Perplexity image attachment has invalid base64 data', 'UPLOAD_INVALID');
  }
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.toString('base64') !== data) {
    throw uploadError('Perplexity image attachment has invalid base64 data', 'UPLOAD_INVALID');
  }
  return bytes;
}

/** Validate one Pi image block and return a wire-ready attachment descriptor. */
export function decodeImageBlock(block, index = 1) {
  if (!block || typeof block !== 'object' || Array.isArray(block) || block.type !== 'image') {
    throw uploadError('Perplexity image attachment is not an image block', 'UPLOAD_INVALID');
  }
  const mimeType = typeof block.mimeType === 'string' ? block.mimeType.trim().toLowerCase() : '';
  const extension = MIME_EXTENSIONS[mimeType];
  if (!extension) {
    throw uploadError('Perplexity image attachment has an unsupported image type', 'UPLOAD_INVALID');
  }
  const bytes = decodeBase64(block.data);
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    throw uploadError('Perplexity image attachment exceeds the maximum size', 'UPLOAD_INVALID');
  }
  return { filename: `image-${index}.${extension}`, mimeType, bytes };
}

export function validateAttachmentSet(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    throw uploadError('Perplexity image attachment set is empty', 'UPLOAD_INVALID');
  }
  if (attachments.length > MAX_ATTACHMENTS) {
    throw uploadError('Perplexity image attachment count exceeds the maximum', 'UPLOAD_INVALID');
  }
  let total = 0;
  for (const attachment of attachments) {
    if (!attachment || typeof attachment.filename !== 'string' || !attachment.filename
      || typeof attachment.mimeType !== 'string' || !MIME_EXTENSIONS[attachment.mimeType]
      || !(attachment.bytes instanceof Uint8Array) || attachment.bytes.length === 0
      || attachment.bytes.length > MAX_ATTACHMENT_BYTES) {
      throw uploadError('Perplexity image attachment is invalid', 'UPLOAD_INVALID');
    }
    total += attachment.bytes.length;
  }
  if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
    throw uploadError('Perplexity image attachments exceed the maximum total size', 'UPLOAD_INVALID');
  }
}

function validatePresignInfo(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    throw uploadError('Perplexity upload returned an invalid response', 'UPLOAD_INVALID');
  }
  if (info.rate_limited === true) {
    throw uploadError('Perplexity upload is rate limited', 'UPLOAD_RATE_LIMITED');
  }
  const fields = info.fields;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    throw uploadError('Perplexity upload returned invalid presigned fields', 'UPLOAD_INVALID');
  }
  for (const [key, value] of Object.entries(fields)) {
    if (!key || typeof value !== 'string') {
      throw uploadError('Perplexity upload returned invalid presigned fields', 'UPLOAD_INVALID');
    }
  }
  if (typeof info.s3_bucket_url !== 'string' || typeof info.s3_object_url !== 'string') {
    throw uploadError('Perplexity upload returned missing upload URLs', 'UPLOAD_INVALID');
  }
  return fields;
}

async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // Best effort only.
  }
}

function httpError(response, label) {
  const status = typeof response?.status === 'number' ? response.status : 'unknown';
  const code = status === 401 || status === 403 ? 'AUTH_EXPIRED' : 'UPLOAD_HTTP';
  return uploadError(`Unable to ${label} (HTTP ${status})`, code, { status });
}

/** Upload one validated attachment; returns the URL for params.attachments. */
export async function uploadAttachment({
  attachment,
  cookie,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  origin = PERPLEXITY_ORIGIN,
  signal,
  timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');
  const base = normalizeOrigin(origin);
  const allowLoopback = isLoopbackOrigin(base);
  const version = typeof env?.PPLX_API_VERSION === 'string' && env.PPLX_API_VERSION.trim()
    ? env.PPLX_API_VERSION.trim() : DEFAULT_API_VERSION;
  const normalizedCookie = normalizeCookie(cookie);

  const controller = new AbortController();
  let timedOut = false;
  let callerAborted = false;
  const abort = () => { callerAborted = true; controller.abort(signal?.reason); };
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(uploadError('Perplexity upload timed out', 'UPSTREAM_TIMEOUT'));
  }, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_UPLOAD_TIMEOUT_MS);
  timer.unref?.();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });

  try {
    let presign;
    try {
      presign = await fetchImpl(`${base}${UPLOAD_PATH}?version=${encodeURIComponent(version)}&source=default`, {
        method: 'POST',
        headers: {
          cookie: normalizedCookie,
          accept: 'application/json',
          'content-type': 'application/json',
          origin: base,
          referer: `${base}/`,
          'x-app-apiversion': version,
        },
        body: JSON.stringify({
          content_type: attachment.mimeType,
          file_size: attachment.bytes.length,
          filename: attachment.filename,
          force_image: true,
          source: 'default',
        }),
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch (error) {
      if (timedOut) throw uploadError('Perplexity upload timed out', 'UPSTREAM_TIMEOUT', { cause: error });
      if (callerAborted || signal?.aborted) throw uploadError('Request was aborted', 'ABORTED');
      throw uploadError('Unable to request Perplexity upload (network error)', 'UPLOAD_NETWORK', { cause: error });
    }
    if (!presign || presign.ok === false || (typeof presign.status === 'number' && (presign.status < 200 || presign.status >= 300))) {
      await cancelBody(presign);
      throw httpError(presign, 'request Perplexity upload');
    }
    const contentType = presign.headers?.get?.('content-type') ?? '';
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
      await cancelBody(presign);
      throw uploadError('Perplexity upload returned a non-JSON response', 'UPLOAD_CONTENT_TYPE');
    }
    let info;
    try {
      info = await presign.json();
    } catch {
      if (signal?.aborted) throw uploadError('Request was aborted', 'ABORTED');
      throw uploadError('Perplexity upload returned invalid JSON', 'UPLOAD_INVALID');
    }
    const fields = validatePresignInfo(info);
    const bucketUrl = validateStorageUrl(info.s3_bucket_url, { allowLoopback });
    const objectUrl = validateStorageUrl(info.s3_object_url, { allowLoopback });

    // Presigned fields strictly before the file part; never send the
    // Perplexity session cookie to the storage host.
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    form.append('file', new Blob([attachment.bytes], { type: attachment.mimeType }), attachment.filename);

    let storage;
    try {
      storage = await fetchImpl(bucketUrl, {
        method: 'POST',
        body: form,
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch (error) {
      if (timedOut) throw uploadError('Perplexity upload timed out', 'UPSTREAM_TIMEOUT', { cause: error });
      if (callerAborted || signal?.aborted) throw uploadError('Request was aborted', 'ABORTED');
      throw uploadError('Unable to upload to storage (network error)', 'UPLOAD_NETWORK', { cause: error });
    }
    if (!storage || storage.ok === false || (typeof storage.status === 'number' && (storage.status < 200 || storage.status >= 300))) {
      await cancelBody(storage);
      throw httpError(storage, 'upload to storage');
    }
    // Image uploads may return a secure_url that must be normalized; other
    // uploads use s3_object_url directly. Only parse JSON when it looks like
    // one; presigned S3 POSTs normally return 204 with no body.
    if (objectUrl.includes('image/upload') && storage.status !== 204) {
      try {
        const body = await storage.json();
        if (body && typeof body.secure_url === 'string') {
          return body.secure_url.replace(/\/private\/s--.*?--\/v\d+\/user_uploads\//, '/private/user_uploads/');
        }
      } catch {
        // Fall through to the presigned object URL.
      }
    }
    return objectUrl;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** Upload every attachment in order; any failure aborts the whole turn. */
export async function uploadAttachments(attachments, options = {}) {
  validateAttachmentSet(attachments);
  const urls = [];
  for (const attachment of attachments) {
    if (options.signal?.aborted) throw uploadError('Request was aborted', 'ABORTED');
    urls.push(await uploadAttachment({ ...options, attachment }));
  }
  return urls;
}
