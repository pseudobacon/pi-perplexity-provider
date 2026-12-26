import { randomUUID } from 'node:crypto';
import { mkdir as defaultMkdir, readFile as defaultReadFile, rename as defaultRename, unlink as defaultUnlink, writeFile as defaultWriteFile } from 'node:fs/promises';
import { homedir as defaultHomedir } from 'node:os';
import { join } from 'node:path';
import { normalizeCookie } from './auth.js';
import { providerError } from './errors.js';
import { fetchAccountTier, fetchRateLimit, formatQuotaDisplay } from './quota.js';
import { normalizeOrigin } from './origin.js';
import { PERPLEXITY_ORIGIN } from './catalogue.js';
import { createThreadStore } from './threads.js';
import { clearAllChats, clearTrackedChats, formatClearAllResult, formatClearChatsResult } from './clearChats.js';
import { loginWithEmailOtp } from './otpLogin.js';

export const PROVIDER_ID = 'perplexity';

function fixedError(message, code) {
  return providerError(message, code);
}

export function authPathFor({ env = process.env, homedir = defaultHomedir } = {}) {
  const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
  return join(agentDir, 'auth.json');
}

async function readAuthFile(path, readFile) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw fixedError('Unable to read Pi authentication storage', 'AUTH_STORAGE_READ');
  }
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw fixedError('Pi authentication storage is invalid', 'AUTH_STORAGE_INVALID');
    }
    return parsed;
  } catch (error) {
    if (error?.code) throw error;
    throw fixedError('Pi authentication storage is invalid', 'AUTH_STORAGE_INVALID');
  }
}

async function writeAuthFile(path, data, { mkdir, writeFile, rename, unlink }) {
  await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
  const raw = `${JSON.stringify(data, null, 2)}\n`;
  // Write to a sibling temp file with restrictive permissions, then rename
  // atomically. A direct write would leave a partially written auth.json if
  // interrupted and would not tighten the mode of an existing file.
  const tempPath = `${path}.tmp-${randomUUID()}`;
  try {
    await writeFile(tempPath, raw, { encoding: 'utf8', mode: 0o600 });
    await rename(tempPath, path);
  } catch {
    try { await unlink(tempPath); } catch { /* best effort cleanup */ }
    throw fixedError('Unable to write Pi authentication storage', 'AUTH_STORAGE_WRITE');
  }
}

export async function setStoredCookie({ value, env = process.env, homedir = defaultHomedir, readFile = defaultReadFile, mkdir = defaultMkdir, writeFile = defaultWriteFile, rename = defaultRename, unlink = defaultUnlink } = {}) {
  const cookie = normalizeCookie(value);
  const path = authPathFor({ env, homedir });
  const data = await readAuthFile(path, readFile);
  data[PROVIDER_ID] = { type: 'api_key', key: cookie };
  await writeAuthFile(path, data, { mkdir, writeFile, rename, unlink });
  return { path, source: 'stored credential' };
}

export async function setStoredCookieFile({ path: cookieFile, env = process.env, homedir = defaultHomedir, readFile = defaultReadFile, mkdir = defaultMkdir, writeFile = defaultWriteFile, rename = defaultRename, unlink = defaultUnlink } = {}) {
  if (typeof cookieFile !== 'string' || !cookieFile.trim()) {
    throw fixedError('Perplexity cookie file path is required', 'COOKIE_FILE_INVALID');
  }
  const path = authPathFor({ env, homedir });
  const data = await readAuthFile(path, readFile);
  const entry = data[PROVIDER_ID] && typeof data[PROVIDER_ID] === 'object' && !Array.isArray(data[PROVIDER_ID])
    ? { ...data[PROVIDER_ID] }
    : { type: 'api_key' };
  delete entry.key;
  delete entry.apiKey;
  entry.env = { ...(entry.env ?? {}), PPLX_COOKIE_FILE: cookieFile.trim() };
  data[PROVIDER_ID] = entry;
  await writeAuthFile(path, data, { mkdir, writeFile, rename, unlink });
  return { path, source: 'stored credential file' };
}

export async function clearStoredCredential({ env = process.env, homedir = defaultHomedir, readFile = defaultReadFile, mkdir = defaultMkdir, writeFile = defaultWriteFile, rename = defaultRename, unlink = defaultUnlink } = {}) {
  const path = authPathFor({ env, homedir });
  const data = await readAuthFile(path, readFile);
  if (!(PROVIDER_ID in data)) return { path, cleared: false };
  delete data[PROVIDER_ID];
  await writeAuthFile(path, data, { mkdir, writeFile, rename, unlink });
  return { path, cleared: true };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function inlineCookieValid(value) {
  if (!isNonEmptyString(value)) return false;
  try {
    normalizeCookie(value);
    return true;
  } catch {
    return false;
  }
}

async function cookieFileValid(path, readFile) {
  if (!isNonEmptyString(path)) return false;
  try {
    normalizeCookie(await readFile(path, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

export async function describeConfigStatus({ env = process.env, homedir = defaultHomedir, readFile = defaultReadFile } = {}) {
  const path = authPathFor({ env, homedir });
  const data = await readAuthFile(path, readFile);
  const entry = data[PROVIDER_ID];
  const stored = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null;
  const storedInline = stored?.key ?? stored?.apiKey;
  const storedEnv = stored?.env && typeof stored.env === 'object' && !Array.isArray(stored.env) ? stored.env : {};
  const storedEnvCookie = storedEnv.PPLX_COOKIE;
  const storedCookieFile = storedEnv.PPLX_COOKIE_FILE;
  const envCookie = env.PPLX_COOKIE;
  const envCookieFile = env.PPLX_COOKIE_FILE;

  const storedCookie = isNonEmptyString(storedInline);
  const storedEnvCookieSet = isNonEmptyString(storedEnvCookie);
  const storedCookieFileSet = isNonEmptyString(storedCookieFile);
  const envCookieSet = isNonEmptyString(envCookie);
  const envCookieFileSet = isNonEmptyString(envCookieFile);

  let activeSource = null;
  if (stored) {
    if (storedCookie) activeSource = 'stored-inline';
    else if (storedEnvCookieSet) activeSource = 'stored-env-cookie';
    else if (storedCookieFileSet) activeSource = 'stored-file';
  } else if (envCookieSet) {
    activeSource = 'env-cookie';
  } else if (envCookieFileSet) {
    activeSource = 'env-file';
  }

  const activeValid = activeSource === 'stored-inline' ? inlineCookieValid(storedInline)
    : activeSource === 'stored-env-cookie' ? inlineCookieValid(storedEnvCookie)
    : activeSource === 'stored-file' ? await cookieFileValid(storedCookieFile, readFile)
    : activeSource === 'env-cookie' ? inlineCookieValid(envCookie)
    : activeSource === 'env-file' ? await cookieFileValid(envCookieFile, readFile)
    : false;

  return {
    authPath: path,
    hasStoredCredential: Boolean(stored),
    storedCookie,
    storedCookieValid: inlineCookieValid(storedInline),
    storedEnvCookie: storedEnvCookieSet,
    storedEnvCookieValid: inlineCookieValid(storedEnvCookie),
    storedCookieFile: storedCookieFileSet,
    storedCookieFileValid: await cookieFileValid(storedCookieFile, readFile),
    envCookie: envCookieSet,
    envCookieValid: inlineCookieValid(envCookie),
    envCookieFile: envCookieFileSet,
    envCookieFileValid: await cookieFileValid(envCookieFile, readFile),
    activeSource,
    activeConfigured: Boolean(activeSource),
    activeValid,
    // A saved credential owns resolution, so ambient variables are ignored
    // while one exists. Surface that shadowing explicitly instead of
    // implying the env values are consulted.
    shadowedEnv: Boolean(stored) && (envCookieSet || envCookieFileSet),
  };
}

const ACTIVE_SOURCE_LABELS = {
  'stored-inline': 'stored cookie',
  'stored-env-cookie': 'stored PPLX_COOKIE',
  'stored-file': 'stored cookie file',
  'env-cookie': 'PPLX_COOKIE',
  'env-file': 'PPLX_COOKIE_FILE',
};

function validityLabel(valid) {
  return valid ? 'readable, valid format' : 'unreadable or invalid';
}

export function formatConfigStatus(status) {
  const lines = [];
  if (!status.activeConfigured) {
    lines.push('Status: Not configured');
    lines.push('');
    lines.push(status.hasStoredCredential
      ? 'Saved credential: no usable cookie source'
      : 'Saved credential: none');
    if (status.shadowedEnv) {
      lines.push('Warning: PPLX_COOKIE / PPLX_COOKIE_FILE are set but shadowed by the saved credential');
    }
    lines.push(status.hasStoredCredential
      ? 'Env overrides: ignored while a saved credential exists'
      : 'Env overrides: none (PPLX_COOKIE, PPLX_COOKIE_FILE unset)');
    return lines.join('\n');
  }

  const label = ACTIVE_SOURCE_LABELS[status.activeSource] ?? status.activeSource;
  lines.push(status.activeValid
    ? `Status: Ready — using ${label} (local check only)`
    : `Status: Error — ${label} is unreadable or invalid`);
  lines.push('');

  if (status.hasStoredCredential) {
    const saved = status.activeSource === 'stored-inline'
      ? `inline cookie (${validityLabel(status.storedCookieValid)})`
      : status.activeSource === 'stored-env-cookie'
        ? `PPLX_COOKIE (${validityLabel(status.storedEnvCookieValid)})`
        : status.activeSource === 'stored-file'
          ? `cookie file (${validityLabel(status.storedCookieFileValid)})`
          : 'saved credential';
    lines.push(`Saved credential: ${saved}`);
    if (status.shadowedEnv) {
      lines.push('Warning: PPLX_COOKIE / PPLX_COOKIE_FILE are set but shadowed by the saved credential');
    }
    lines.push('Env overrides: ignored while a saved credential exists');
  } else {
    const envLines = [];
    if (status.envCookie) envLines.push(`  PPLX_COOKIE: set (${validityLabel(status.envCookieValid)})`);
    if (status.envCookieFile) envLines.push(`  PPLX_COOKIE_FILE: set (${validityLabel(status.envCookieFileValid)})`);
    lines.push(envLines.length ? `Env overrides:\n${envLines.join('\n')}` : 'Env overrides: none (PPLX_COOKIE, PPLX_COOKIE_FILE unset)');
  }
  return lines.join('\n');
}

/** Resolve a usable cookie for command handlers: stored credential first, then env. */
async function resolveCommandCookie({ env = process.env, homedir = defaultHomedir, readFile = defaultReadFile } = {}) {
  try {
    const data = await readAuthFile(authPathFor({ env, homedir }), readFile);
    const entry = data[PROVIDER_ID] && typeof data[PROVIDER_ID] === 'object' && !Array.isArray(data[PROVIDER_ID]) ? data[PROVIDER_ID] : null;
    if (entry) {
      if (typeof entry.key === 'string' && entry.key.trim()) return normalizeCookie(entry.key);
      if (typeof entry.apiKey === 'string' && entry.apiKey.trim()) return normalizeCookie(entry.apiKey);
      const storedEnv = entry.env && typeof entry.env === 'object' ? entry.env : {};
      if (typeof storedEnv.PPLX_COOKIE === 'string' && storedEnv.PPLX_COOKIE.trim()) return normalizeCookie(storedEnv.PPLX_COOKIE);
      if (typeof storedEnv.PPLX_COOKIE_FILE === 'string' && storedEnv.PPLX_COOKIE_FILE.trim()) {
        return normalizeCookie(await readFile(storedEnv.PPLX_COOKIE_FILE, 'utf8'));
      }
    }
  } catch {
    // Fall through to ambient env values.
  }
  if (typeof env.PPLX_COOKIE === 'string' && env.PPLX_COOKIE.trim()) return normalizeCookie(env.PPLX_COOKIE);
  if (typeof env.PPLX_COOKIE_FILE === 'string' && env.PPLX_COOKIE_FILE.trim()) {
    return normalizeCookie(await readFile(env.PPLX_COOKIE_FILE, 'utf8'));
  }
  return undefined;
}

export function registerPerplexityCommands(pi, dependencies = {}) {
  if (typeof pi?.registerCommand !== 'function') return false;
  const deps = {
    env: dependencies.env ?? process.env,
    homedir: dependencies.homedir ?? defaultHomedir,
    readFile: dependencies.readFile ?? defaultReadFile,
    mkdir: dependencies.mkdir ?? defaultMkdir,
    writeFile: dependencies.writeFile ?? defaultWriteFile,
    rename: dependencies.rename ?? defaultRename,
    unlink: dependencies.unlink ?? defaultUnlink,
  };

  pi.registerCommand('perplexity-login', {
    description: 'Log in to Perplexity via email OTP (or --browser to paste a cookie)',
    handler: async (args, ctx) => {
      if (!ctx?.ui || typeof ctx.ui.input !== 'function' || typeof ctx.ui.notify !== 'function') return;
      const tokens = String(args ?? '').trim().split(/\s+/).filter(Boolean);
      if (tokens.includes('--help') || tokens.includes('-h')) {
        ctx.ui.notify('Usage: /perplexity-login [--browser]\n\nDefault: email + OTP code. --browser: paste a session cookie, cookie header, or token.', 'info');
        return;
      }
      const browser = tokens.includes('--browser') || tokens.includes('--cookie') || tokens.includes('--manual');
      if (browser) {
        let value;
        try {
          value = await ctx.ui.input(
            'Perplexity session cookie, cookie header, or session token',
            'Paste a session cookie or token',
          );
        } catch {
          return;
        }
        if (!value?.trim()) {
          ctx.ui.notify('Perplexity login cancelled', 'warning');
          return;
        }
        try {
          await setStoredCookie({ value, ...deps });
          ctx.ui.notify('Perplexity credential stored', 'info');
          if (deps.env.PPLX_COOKIE || deps.env.PPLX_COOKIE_FILE) {
            ctx.ui.notify('Saved credential shadows PPLX_COOKIE / PPLX_COOKIE_FILE', 'warning');
          }
        } catch {
          ctx.ui.notify('Perplexity login failed', 'error');
        }
        return;
      }
      // Email OTP flow: request a code, prompt for it, store the session token.
      let email = String(deps.env.PPLX_EMAIL ?? '').trim();
      if (!email) {
        try {
          email = (await ctx.ui.input('Perplexity email', 'you@example.com'))?.trim() ?? '';
        } catch {
          return;
        }
      }
      if (!email) {
        ctx.ui.notify('Perplexity login cancelled', 'warning');
        return;
      }
      try {
        const token = await loginWithEmailOtp({
          email,
          fetch: dependencies.fetch ?? globalThis.fetch,
          env: deps.env,
          origin: deps.env.PPLX_ORIGIN ? normalizeOrigin(deps.env.PPLX_ORIGIN) : PERPLEXITY_ORIGIN,
          promptForOtp: async (address) => (await ctx.ui.input(`OTP code sent to ${address}`, '123456'))?.trim() || undefined,
        });
        await setStoredCookie({ value: token, ...deps });
        ctx.ui.notify('Perplexity login successful. Credential stored.', 'info');
        if (deps.env.PPLX_COOKIE || deps.env.PPLX_COOKIE_FILE) {
          ctx.ui.notify('Saved credential shadows PPLX_COOKIE / PPLX_COOKIE_FILE', 'warning');
        }
      } catch {
        ctx.ui.notify('Perplexity login failed', 'error');
      }
    },
  });

  pi.registerCommand('perplexity-config', {
    description: 'Show or change Perplexity provider configuration',
    handler: async (_args, ctx) => {
      if (!ctx?.ui || typeof ctx.ui.select !== 'function' || typeof ctx.ui.notify !== 'function') return;
      let status;
      try {
        status = await describeConfigStatus(deps);
      } catch {
        ctx.ui.notify('Unable to read Perplexity configuration', 'error');
        return;
      }
      let choice;
      try {
        choice = await ctx.ui.select('Perplexity configuration', [
          'Show status',
          'Set cookie file path',
          'Clear stored credential',
          'Cancel',
        ]);
      } catch {
        return;
      }
      if (!choice || choice === 'Cancel') return;
      if (choice === 'Set cookie file path') {
        if (typeof ctx.ui.input !== 'function') return;
        let cookieFile;
        try {
          cookieFile = await ctx.ui.input('Perplexity cookie file path', '/path/to/.pplx-cookie');
        } catch {
          return;
        }
        if (!cookieFile?.trim()) {
          ctx.ui.notify('Perplexity cookie file configuration cancelled', 'warning');
          return;
        }
        try {
          await setStoredCookieFile({ path: cookieFile, ...deps });
          ctx.ui.notify('Perplexity cookie file stored', 'info');
          if (deps.env.PPLX_COOKIE || deps.env.PPLX_COOKIE_FILE) {
            ctx.ui.notify('Saved credential shadows PPLX_COOKIE / PPLX_COOKIE_FILE', 'warning');
          }
        } catch {
          ctx.ui.notify('Unable to store Perplexity cookie file', 'error');
        }
        return;
      }
      if (choice === 'Clear stored credential') {
        try {
          const result = await clearStoredCredential(deps);
          ctx.ui.notify(result.cleared ? 'Perplexity credential cleared' : 'No Perplexity credential stored', 'info');
        } catch {
          ctx.ui.notify('Unable to clear Perplexity credential', 'error');
        }
        return;
      }
      if (choice === 'Show status') {
        const severity = status.activeValid ? 'info' : status.activeConfigured ? 'error' : 'warning';
        ctx.ui.notify(formatConfigStatus(status), severity);
      }
    },
  });

  pi.registerCommand('perplexity-quota', {
    description: 'Show remaining Perplexity query budget from /rest/rate-limit',
    handler: async (_args, ctx) => {
      if (!ctx?.ui || typeof ctx.ui.notify !== 'function') return;
      const fetchImpl = dependencies.fetch ?? globalThis.fetch;
      let cookie;
      try {
        cookie = await resolveCommandCookie(deps);
      } catch {
        ctx.ui.notify('Unable to resolve Perplexity credential for quota check', 'error');
        return;
      }
      if (!cookie) {
        ctx.ui.notify('No Perplexity session cookie is configured. Run /perplexity-login or set PPLX_COOKIE.', 'warning');
        return;
      }
      const origin = deps.env.PPLX_ORIGIN ? normalizeOrigin(deps.env.PPLX_ORIGIN) : PERPLEXITY_ORIGIN;
      try {
        const { remaining, resetAt } = await fetchRateLimit({ cookie, fetch: fetchImpl, env: deps.env, origin });
        const accountTier = await fetchAccountTier({ cookie, fetch: fetchImpl, env: deps.env, origin });
        ctx.ui.notify(formatQuotaDisplay({ remaining, accountTier, resetAt }), remaining === 0 ? 'warning' : 'info');
      } catch {
        ctx.ui.notify('Unable to fetch Perplexity quota', 'error');
      }
    },
  });

  pi.registerCommand('perplexity-incognito', {
    description: 'Toggle incognito mode (PPLX_INCOGNITO): on/off/status',
    handler: async (args, ctx) => {
      if (!ctx?.ui || typeof ctx.ui.notify !== 'function') return;
      const arg = String(args ?? '').trim().toLowerCase();
      const current = ['1', 'true', 'yes', 'on'].includes(String(deps.env.PPLX_INCOGNITO ?? '').trim().toLowerCase());
      if (arg === '' || arg === 'status') {
        ctx.ui.notify(`Perplexity incognito is ${current ? 'on' : 'off'}`, 'info');
        return;
      }
      if (['on', '1', 'true', 'yes'].includes(arg)) {
        deps.env.PPLX_INCOGNITO = '1';
        ctx.ui.notify('Perplexity incognito on (threads not saved upstream)', 'info');
        return;
      }
      if (['off', '0', 'false', 'no'].includes(arg)) {
        deps.env.PPLX_INCOGNITO = '0';
        ctx.ui.notify('Perplexity incognito off', 'info');
        return;
      }
      ctx.ui.notify('Usage: /perplexity-incognito [on|off|status]', 'warning');
    },
  });

  pi.registerCommand('perplexity-clear', {
    description: 'Forget the Perplexity thread for this Pi session (next prompt starts a new thread)',
    handler: async (_args, ctx) => {
      if (!ctx?.ui || typeof ctx.ui.notify !== 'function') return;
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (typeof sessionId !== 'string' || !sessionId) {
        ctx.ui.notify('No Pi session id available to clear', 'warning');
        return;
      }
      try {
        const store = dependencies.threadStore ?? createThreadStore({ env: deps.env, homedir: deps.homedir, readFile: deps.readFile, mkdir: deps.mkdir, writeFile: deps.writeFile, rename: deps.rename, unlink: deps.unlink });
        const removed = await store.clear({ sessionId });
        ctx.ui.notify(removed ? 'Perplexity thread for this session cleared' : 'No Perplexity thread stored for this session', 'info');
      } catch {
        ctx.ui.notify('Unable to clear Perplexity thread mapping', 'error');
      }
    },
  });

  pi.registerCommand('perplexity-clear-chats', {
    description: 'Preview or delete tracked Perplexity threads for this account (use --confirm to delete)',
    handler: async (args, ctx) => {
      if (!ctx?.ui || typeof ctx.ui.notify !== 'function') return;
      const confirm = String(args ?? '').trim().split(/\s+/).includes('--confirm');
      let cookie;
      try {
        cookie = await resolveCommandCookie(deps);
      } catch {
        ctx.ui.notify('Unable to resolve Perplexity credential for clear-chats', 'error');
        return;
      }
      if (!cookie) {
        ctx.ui.notify('No Perplexity session cookie is configured. Run /perplexity-login or set PPLX_COOKIE.', 'warning');
        return;
      }
      const origin = deps.env.PPLX_ORIGIN ? normalizeOrigin(deps.env.PPLX_ORIGIN) : PERPLEXITY_ORIGIN;
      try {
        const store = dependencies.threadStore ?? createThreadStore({ env: deps.env, homedir: deps.homedir, readFile: deps.readFile, mkdir: deps.mkdir, writeFile: deps.writeFile, rename: deps.rename, unlink: deps.unlink });
        const result = await clearTrackedChats({
          cookie,
          fetch: dependencies.fetch ?? globalThis.fetch,
          env: deps.env,
          origin,
          store,
          confirm,
          currentSessionId: ctx.sessionManager?.getSessionId?.(),
        });
        ctx.ui.notify(formatClearChatsResult(result), confirm ? 'info' : 'warning');
      } catch {
        ctx.ui.notify('Unable to clear Perplexity chats', 'error');
      }
    },
  });

  pi.registerCommand('perplexity-clear-all', {
    description: 'Preview or delete all unpinned Perplexity threads in the recent sidebar list (use --confirm to delete)',
    handler: async (args, ctx) => {
      if (!ctx?.ui || typeof ctx.ui.notify !== 'function') return;
      const confirm = String(args ?? '').trim().split(/\s+/).includes('--confirm');
      let cookie;
      try { cookie = await resolveCommandCookie(deps); } catch {
        ctx.ui.notify('Unable to resolve Perplexity credential for clear-all', 'error');
        return;
      }
      if (!cookie) {
        ctx.ui.notify('No Perplexity session cookie is configured. Run /perplexity-login or set PPLX_COOKIE.', 'warning');
        return;
      }
      const origin = deps.env.PPLX_ORIGIN ? normalizeOrigin(deps.env.PPLX_ORIGIN) : PERPLEXITY_ORIGIN;
      try {
        const store = dependencies.threadStore ?? createThreadStore({ env: deps.env, homedir: deps.homedir, readFile: deps.readFile, mkdir: deps.mkdir, writeFile: deps.writeFile, rename: deps.rename, unlink: deps.unlink });
        const result = await clearAllChats({ cookie, fetch: dependencies.fetch ?? globalThis.fetch, env: deps.env, origin, store, confirm });
        ctx.ui.notify(formatClearAllResult(result), confirm ? 'info' : 'warning');
      } catch {
        ctx.ui.notify('Unable to clear all Perplexity threads', 'error');
      }
    },
  });

  return true;
}
