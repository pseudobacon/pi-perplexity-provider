import { randomUUID } from 'node:crypto';
import { providerError } from './errors.js';
import { normalizeOrigin } from './origin.js';
import { PERPLEXITY_ORIGIN } from './catalogue.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DELETE_PATH = '/rest/thread/delete_thread_by_entry_uuid';
const STOP_STATUSES = new Set([401, 403, 429, 500, 502, 503, 504]);

export function isThreadUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function httpFailure(status, label) {
  return providerError(`Unable to ${label} (HTTP ${status})`, status === 401 || status === 403 ? 'AUTH_EXPIRED' : 'UPSTREAM_HTTP', { status });
}

function headersFor(cookie, origin, extra = {}) {
  return {
    cookie,
    accept: 'application/json',
    origin,
    referer: `${origin}/`,
    'x-app-apiversion': '2.18',
    'x-app-apiclient': 'default',
    ...extra,
  };
}

async function fetchJson({ fetchImpl, url, cookie, origin, init = {}, label }) {
  let response;
  try {
    response = await fetchImpl(url, { ...init, headers: headersFor(cookie, origin, init.headers ?? {}), redirect: 'manual' });
  } catch {
    throw providerError(`Unable to ${label} (network error)`, 'UPSTREAM_NETWORK');
  }
  if (!response || typeof response.status !== 'number') throw providerError(`Unable to ${label}`, 'UPSTREAM_HTTP');
  if (response.status >= 300 && response.status < 400) {
    throw providerError(`Unable to ${label} (redirect refused)`, 'UPSTREAM_REDIRECT', { status: response.status });
  }
  if (response.status < 200 || response.status >= 300) {
    try { await response?.body?.cancel?.(); } catch { /* best effort */ }
    throw httpFailure(response.status, label);
  }
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    try { await response?.body?.cancel?.(); } catch { /* best effort */ }
    throw providerError(`Perplexity returned a non-JSON response for ${label}`, 'UPSTREAM_CONTENT_TYPE');
  }
  try {
    return await response.json();
  } catch {
    throw providerError(`Perplexity returned invalid JSON for ${label}`, 'UPSTREAM_INVALID_JSON');
  }
}

/** Fetch entry count and first-entry backend_uuid for one tracked thread. */
export async function fetchThreadSummary({ backendUuid, cookie, fetch: fetchImpl = globalThis.fetch, env = process.env, origin = PERPLEXITY_ORIGIN } = {}) {
  if (!isThreadUuid(backendUuid)) throw providerError('Tracked thread id is malformed', 'THREAD_ID_INVALID');
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');
  const normalized = normalizeOrigin(origin);
  const data = await fetchJson({
    fetchImpl,
    url: `${normalized}/rest/thread/${encodeURIComponent(backendUuid)}`,
    cookie,
    origin: normalized,
    label: 'read Perplexity thread',
  });
  if (!Array.isArray(data?.entries) || data.entries.length === 0) {
    throw providerError('Perplexity thread has no entries', 'THREAD_EMPTY');
  }
  const entryUuid = data.entries[0]?.backend_uuid;
  if (!isThreadUuid(entryUuid)) throw providerError('Perplexity thread entry has no valid backend uuid', 'THREAD_ENTRY_INVALID');
  return { entryCount: data.entries.length, entryBackendUuid: entryUuid };
}

/** Delete one thread by entry backend_uuid. Returns true when already missing (404). */
export async function deleteThreadByEntryUuid({ entryBackendUuid, cookie, fetch: fetchImpl = globalThis.fetch, env = process.env, origin = PERPLEXITY_ORIGIN } = {}) {
  if (!isThreadUuid(entryBackendUuid)) throw providerError('Thread entry id is malformed', 'THREAD_ID_INVALID');
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');
  const normalized = normalizeOrigin(origin);
  try {
    await fetchJson({
      fetchImpl,
      url: `${normalized}${DELETE_PATH}?version=2.18&source=default`,
      cookie,
      origin: normalized,
      init: {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entry_uuid: entryBackendUuid, read_write_token: '' }),
      },
      label: 'delete Perplexity thread',
    });
    return false;
  } catch (error) {
    if (error?.status === 404) return true;
    throw error;
  }
}

export async function clearTrackedChats({
  cookie,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  origin = PERPLEXITY_ORIGIN,
  store,
  confirm = false,
  currentSessionId,
} = {}) {
  if (!store || typeof store.list !== 'function' || typeof store.remove !== 'function') {
    throw new TypeError('A thread store with list/remove is required');
  }
  const tracked = await store.list({ cookie });
  const results = [];
  let stopped = false;
  for (const entry of tracked) {
    if (!isThreadUuid(entry.backendUuid)) {
      results.push({ sessionId: entry.sessionId, status: 'skipped', reason: 'malformed id' });
      continue;
    }
    let summary;
    try {
      summary = await fetchThreadSummary({ backendUuid: entry.backendUuid, cookie, fetch: fetchImpl, env, origin });
    } catch (error) {
      if (STOP_STATUSES.has(error?.status)) stopped = true;
      results.push({ sessionId: entry.sessionId, status: 'failed', reason: 'read failed' });
      if (stopped) break;
      continue;
    }
    const preview = { sessionId: entry.sessionId, backendUuid: entry.backendUuid, entryCount: summary.entryCount, current: entry.sessionId === currentSessionId };
    if (!confirm) {
      results.push({ ...preview, status: 'preview' });
      continue;
    }
    try {
      const alreadyMissing = await deleteThreadByEntryUuid({ entryBackendUuid: summary.entryBackendUuid, cookie, fetch: fetchImpl, env, origin });
      await store.remove({ sessionId: entry.sessionId, cookie });
      results.push({ ...preview, status: alreadyMissing ? 'already-missing' : 'deleted' });
    } catch (error) {
      if (STOP_STATUSES.has(error?.status)) stopped = true;
      results.push({ sessionId: entry.sessionId, status: 'failed', reason: 'delete failed' });
      if (stopped) break;
    }
  }
  return { confirm: Boolean(confirm), stopped, results };
}

const SIDEBAR_QUERY_HASH = '6c8c89b198227c67a94f5260e5245dabe6dbfa993d8b8fba92a90650ba0547c8';

export async function fetchSidebarRecents({
  cookie,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  origin = PERPLEXITY_ORIGIN,
  recentFirst = 200,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');
  const normalized = normalizeOrigin(origin);
  const accountId = String(cookie ?? '').split(';').map((part) => part.trim()).find((part) => part.startsWith('__Host-pplx-last-active-account='))?.slice('__Host-pplx-last-active-account='.length);
  const body = {
    operationName: 'SidebarInitialRelayQuery',
    variables: {
      types: ['THREAD', 'AUTOMATION', 'ARTIFACT', 'TEAMMATE'],
      pinsFirst: 50, projectsFirst: 10, projectsSort: 'LAST_OPENED',
      pinnedOnly: false, includeHistory: true,
      excludePinnedProjects: false, excludePinnedTeammates: true, excludePinnedRecents: true,
      includeTeammates: true, includeChannelUnread: false, includeChannelNotifications: false,
      includeProjectThreads: false, includeAnswerPreviews: false,
      recentTypes: ['THREAD'], recentFirst,
    },
    extensions: { persistedQuery: { version: 1, sha256Hash: SIDEBAR_QUERY_HASH } },
  };
  const headers = {
    cookie, accept: 'application/json', 'content-type': 'application/json',
    origin: normalized, referer: `${normalized}/`,
    'x-app-apiversion': '2.18', 'x-app-apiclient': 'default',
    'x-perplexity-request-endpoint': `${normalized}/api/graphql`,
    'x-perplexity-request-reason': 'graphql:SidebarInitialRelayQuery',
    'x-perplexity-request-try-number': '1', 'x-request-id': randomUUID(),
    ...(accountId ? { 'x-pplx-account': accountId } : {}),
  };
  const data = await fetchJson({
    fetchImpl, url: `${normalized}/api/graphql`, cookie, origin: normalized,
    init: { method: 'POST', headers, body: JSON.stringify(body) },
    label: 'read Perplexity sidebar',
  });
  const edges = data?.data?.sidebar?.recents?.data?.edges;
  if (!Array.isArray(edges)) throw providerError('Perplexity sidebar response is malformed', 'UPSTREAM_INVALID_JSON');
  const seen = new Set();
  const threads = [];
  for (const edge of edges) {
    const node = edge?.node; const obj = node?.object;
    if (!node || typeof node.title !== 'string' || !obj || obj.__typename !== 'Thread') continue;
    if (obj.threadIsPinned === true) continue;
    if (!isThreadUuid(obj.contextUUID) || !isThreadUuid(obj.entryId)) continue;
    if (seen.has(obj.contextUUID)) continue;
    seen.add(obj.contextUUID);
    threads.push({ title: node.title, backendUuid: obj.contextUUID, entryId: obj.entryId });
  }
  return threads;
}

export async function clearAllChats({
  cookie,
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  origin = PERPLEXITY_ORIGIN,
  store,
  confirm = false,
  recentFirst = 200,
} = {}) {
  const threads = await fetchSidebarRecents({ cookie, fetch: fetchImpl, env, origin, recentFirst });
  const results = [];
  let stopped = false;
  for (const thread of threads) {
    if (!confirm) { results.push({ ...thread, status: 'preview' }); continue; }
    let summary;
    try {
      summary = await fetchThreadSummary({ backendUuid: thread.backendUuid, cookie, fetch: fetchImpl, env, origin });
    } catch (error) {
      if (STOP_STATUSES.has(error?.status)) stopped = true;
      results.push({ ...thread, status: 'failed', reason: 'read failed' });
      if (stopped) break;
      continue;
    }
    try {
      const alreadyMissing = await deleteThreadByEntryUuid({ entryBackendUuid: summary.entryBackendUuid, cookie, fetch: fetchImpl, env, origin });
      if (store?.list && store?.remove) {
        for (const entry of await store.list({ cookie })) {
          if (entry.backendUuid === thread.backendUuid) await store.remove({ sessionId: entry.sessionId, cookie });
        }
      }
      results.push({ ...thread, status: alreadyMissing ? 'already-missing' : 'deleted' });
    } catch (error) {
      if (STOP_STATUSES.has(error?.status)) stopped = true;
      results.push({ ...thread, status: 'failed', reason: 'delete failed' });
      if (stopped) break;
    }
  }
  return { confirm: Boolean(confirm), stopped, total: threads.length, results };
}

export function formatClearAllResult({ confirm, results, stopped, total }) {
  if (!results?.length) return 'No unpinned Perplexity threads found in the recent sidebar list.';
  if (!confirm) return `Preview: ${results.length} unpinned Perplexity thread(s) in the recent sidebar list (up to ${total ?? results.length} returned). Re-run with --confirm to delete them upstream.`;
  const counts = { deleted: 0, 'already-missing': 0, failed: 0 };
  for (const result of results) counts[result.status] = (counts[result.status] ?? 0) + 1;
  return `Deleted ${counts.deleted}, already missing ${counts['already-missing']}, failed ${counts.failed}${stopped ? ' (stopped early on an upstream error)' : ''}.`;
}

export function formatClearChatsResult({ confirm, results, stopped }) {
  if (results.length === 0) return 'No tracked Perplexity threads for this account.';
  if (!confirm) {
    const lines = [`Preview: ${results.length} tracked Perplexity thread(s). Re-run with --confirm to delete them upstream.`];
    for (const result of results) {
      lines.push(`- session ${result.sessionId}${result.current ? ' (current session)' : ''}: ${result.entryCount ?? '?'} entr${result.entryCount === 1 ? 'y' : 'ies'}`);
    }
    return lines.join('\n');
  }
  const counts = { deleted: 0, 'already-missing': 0, failed: 0, skipped: 0 };
  for (const result of results) counts[result.status] = (counts[result.status] ?? 0) + 1;
  return `Deleted ${counts.deleted}, already missing ${counts['already-missing']}, failed ${counts.failed}, skipped ${counts.skipped}${stopped ? ' (stopped early on an upstream error)' : ''}.`;
}
