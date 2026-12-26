import { createHash, randomUUID } from 'node:crypto';
import { mkdir as defaultMkdir, readFile as defaultReadFile, rename as defaultRename, unlink as defaultUnlink, writeFile as defaultWriteFile } from 'node:fs/promises';
import { homedir as defaultHomedir } from 'node:os';
import { join } from 'node:path';

export const MAX_THREAD_ENTRIES = 200;

export function threadStorePathFor({ env = process.env, homedir = defaultHomedir } = {}) {
  const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
  return join(agentDir, 'perplexity-threads.json');
}

/** Non-reversible account namespace so a cookie/account switch never replays stale thread ids. */
export function accountKeyFor(cookie) {
  if (typeof cookie !== 'string' || !cookie) return null;
  return createHash('sha256').update(cookie).digest('hex').slice(0, 16);
}

function entryKey(accountKey, sessionId) {
  return `${accountKey}:${sessionId}`;
}

async function readStore(path, readFile) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    return {};
  }
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

async function writeStore(path, data, { mkdir, writeFile, rename, unlink }) {
  await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.tmp-${randomUUID()}`;
  try {
    await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(tempPath, path);
  } catch {
    try { await unlink(tempPath); } catch { /* best effort cleanup */ }
    throw new Error('Unable to write Perplexity thread store');
  }
}

function prune(data) {
  const entries = Object.entries(data)
    .sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
    .slice(0, MAX_THREAD_ENTRIES);
  return Object.fromEntries(entries);
}

export function createThreadStore({
  env = process.env,
  homedir = defaultHomedir,
  readFile = defaultReadFile,
  mkdir = defaultMkdir,
  writeFile = defaultWriteFile,
  rename = defaultRename,
  unlink = defaultUnlink,
} = {}) {
  const path = threadStorePathFor({ env, homedir });
  const deps = { mkdir, writeFile, rename, unlink };

  return {
    path,
    async get({ sessionId, cookie } = {}) {
      if (typeof sessionId !== 'string' || !sessionId) return null;
      const accountKey = accountKeyFor(cookie);
      if (!accountKey) return null;
      const data = await readStore(path, readFile);
      const entry = data[entryKey(accountKey, sessionId)];
      if (!entry || typeof entry.backendUuid !== 'string' || !entry.backendUuid) return null;
      return { backendUuid: entry.backendUuid, messageCount: Number.isSafeInteger(entry.messageCount) ? entry.messageCount : 0 };
    },
    async set({ sessionId, cookie, backendUuid, messageCount } = {}) {
      if (typeof sessionId !== 'string' || !sessionId || typeof backendUuid !== 'string' || !backendUuid) return;
      const accountKey = accountKeyFor(cookie);
      if (!accountKey) return;
      const data = await readStore(path, readFile);
      data[entryKey(accountKey, sessionId)] = {
        backendUuid,
        messageCount: Number.isSafeInteger(messageCount) ? messageCount : 0,
        updatedAt: Date.now(),
      };
      await writeStore(path, prune(data), deps);
    },
    async list({ cookie } = {}) {
      const accountKey = accountKeyFor(cookie);
      if (!accountKey) return [];
      const data = await readStore(path, readFile);
      const prefix = `${accountKey}:`;
      return Object.entries(data)
        .filter(([key, entry]) => key.startsWith(prefix) && typeof entry?.backendUuid === 'string' && entry.backendUuid)
        .map(([key, entry]) => ({
          sessionId: key.slice(prefix.length),
          backendUuid: entry.backendUuid,
          messageCount: Number.isSafeInteger(entry.messageCount) ? entry.messageCount : 0,
        }));
    },
    async remove({ sessionId, cookie } = {}) {
      if (typeof sessionId !== 'string' || !sessionId) return false;
      const accountKey = accountKeyFor(cookie);
      if (!accountKey) return false;
      const data = await readStore(path, readFile);
      const key = entryKey(accountKey, sessionId);
      if (!data[key]) return false;
      delete data[key];
      await writeStore(path, prune(data), deps);
      return true;
    },
    async clear({ sessionId } = {}) {
      if (typeof sessionId !== 'string' || !sessionId) return false;
      const data = await readStore(path, readFile);
      let removed = false;
      for (const key of Object.keys(data)) {
        if (key.endsWith(`:${sessionId}`)) { delete data[key]; removed = true; }
      }
      if (removed) await writeStore(path, prune(data), deps);
      return removed;
    },
  };
}
