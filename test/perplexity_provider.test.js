import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeCookie,
  resolveCookieCredential,
} from '../extensions/pi/auth.js';
import {
  clearStoredCredential,
  describeConfigStatus,
  formatConfigStatus,
  registerPerplexityCommands,
  setStoredCookie,
  setStoredCookieFile,
} from '../extensions/pi/commands.js';
import {
  accountTierFromSession,
  fetchDirectCatalogue,
  mapCatalogue,
  parseCatalogue,
} from '../extensions/pi/catalogue.js';
import { normalizeOrigin } from '../extensions/pi/origin.js';
import {
  createPerplexityProvider,
  registerPerplexityExtension,
} from '../extensions/pi/provider.js';
import { createPerplexityStreamHandler } from '../extensions/pi/stream.js';
import { loginWithEmailOtp, sessionTokenFromSetCookies } from '../extensions/pi/otpLogin.js';
import { accountKeyFor, createThreadStore } from '../extensions/pi/threads.js';
import { clearAllChats, clearTrackedChats, formatClearAllResult, formatClearChatsResult } from '../extensions/pi/clearChats.js';
import {
  askHeaders,
  buildAskPayload,
  consumeAskStream,
  openAskStream,
  serializeTranscript,
  serializeTranscriptWithAttachments,
} from '../extensions/pi/transport.js';
import { estimateTokens, estimateUsage } from '../extensions/pi/usage.js';
import {
  decodeImageBlock,
  uploadAttachment,
  uploadAttachments,
  validateStorageUrl,
} from '../extensions/pi/uploads.js';
import {
  CONFIG_V1,
  CONFIG_V2,
  CONFIG_V2_MISSING_MODEL,
  SESSION_FREE,
  SESSION_MAX,
  SESSION_PRO,
  SESSION_UNAUTHENTICATED,
  SSE_EMPTY_STREAM,
  SSE_ERROR_STREAM,
  SSE_INCOMPLETE_STREAM,
  SSE_MALFORMED_STREAM,
  SSE_REWRITTEN_DONE_STREAM,
  SSE_TEXT_STREAM,
  jsonResponse,
  sseResponse,
} from './fixtures/perplexity.js';

const COOKIE = '__Secure-next-auth.session-token=fixture-token';

async function waitForTerminal(stream) {
  for (let i = 0; i < 50; i += 1) {
    const last = stream.events.at(-1);
    if (last?.type === 'done' || last?.type === 'error') return last;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`stream did not terminate: ${JSON.stringify(stream.events)}`);
}

class FakeStream {
  constructor() {
    this.events = [];
  }
  push(event) {
    this.events.push(event);
  }
  end() {}
}

function fakeCatalogueFetch(requests = []) {
  return async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith('/api/auth/session')) return jsonResponse(SESSION_PRO);
    if (url.includes('/rest/models/config/v2')) return jsonResponse(CONFIG_V2);
    return new Response('not found', { status: 404 });
  };
}

test('normalizeCookie accepts raw tokens, cookie headers, and JSON maps', () => {
  assert.equal(
    normalizeCookie('fixture-token'),
    '__Secure-next-auth.session-token=fixture-token',
  );
  assert.equal(normalizeCookie(COOKIE), COOKIE);
  assert.equal(
    normalizeCookie(JSON.stringify({ '__Secure-next-auth.session-token': 'abc', other: 'x' })),
    '__Secure-next-auth.session-token=abc; other=x',
  );
  assert.throws(() => normalizeCookie('other=x'), /must include/);
  assert.throws(() => normalizeCookie('  '), /required/);
});

test('cookie resolution prefers stored credentials and fails closed for cookie files', async () => {
  const stored = await resolveCookieCredential({
    credential: { key: 'stored-token' },
    env: { PPLX_COOKIE: 'env-token' },
  });
  assert.equal(stored.cookie, '__Secure-next-auth.session-token=stored-token');
  assert.equal(stored.source, 'stored credential');

  const fromFile = await resolveCookieCredential({
    env: { PPLX_COOKIE_FILE: '/fixture/cookie' },
    readFile: async (path) => {
      assert.equal(path, '/fixture/cookie');
      return 'file-token';
    },
  });
  assert.equal(fromFile.cookie, '__Secure-next-auth.session-token=file-token');

  await assert.rejects(
    resolveCookieCredential({
      env: { PPLX_COOKIE_FILE: '/missing/cookie' },
      readFile: async () => { throw new Error('secret read failure'); },
    }),
    (error) => {
      assert.equal(error.code, 'COOKIE_FILE_READ');
      assert.doesNotMatch(error.message, /secret read failure|\/missing\/cookie/);
      return true;
    },
  );
  await assert.rejects(
    resolveCookieCredential({
      env: { PPLX_COOKIE_FILE: '/blank/cookie' },
      readFile: async () => '   ',
    }),
    /required/,
  );
});

test('origin validation allows Perplexity HTTPS and loopback test doubles only', () => {
  assert.equal(normalizeOrigin('https://www.perplexity.ai'), 'https://www.perplexity.ai');
  assert.equal(normalizeOrigin('http://127.0.0.1:8899'), 'http://127.0.0.1:8899');
  assert.throws(() => normalizeOrigin('http://www.perplexity.ai'), /HTTPS/);
  assert.throws(() => normalizeOrigin('http://example.com'), /loopback HTTP/);
  assert.throws(() => normalizeOrigin('https://example.com'), /Perplexity host/);
  assert.throws(() => normalizeOrigin('https://www.perplexity.ai/v1'), /must not include a path/);
  assert.throws(() => normalizeOrigin('https://user:pass@www.perplexity.ai'), /without credentials/);
});

test('catalogue parsing exposes reasoning and non-reasoning slots by tier and mode', () => {
  assert.deepEqual(
    parseCatalogue(CONFIG_V2, 'pro').map((model) => model.id),
    ['pplx_pro', 'gpt_non_reasoning', 'gpt_reasoning', 'free_model', 'reasoning_only'],
  );
  assert.deepEqual(
    parseCatalogue(CONFIG_V2, 'max').map((model) => model.id),
    ['pplx_pro', 'gpt_non_reasoning', 'gpt_reasoning', 'max_only', 'free_model', 'reasoning_only', 'max_reasoning_only'],
  );
  assert.equal(parseCatalogue(CONFIG_V2, 'pro').find((model) => model.id === 'gpt_reasoning').reasoningModel, true);
  assert.equal(mapCatalogue(CONFIG_V2, 'pro').find((model) => model.id === 'gpt_reasoning').reasoning, false);
  assert.equal(parseCatalogue(CONFIG_V2, 'pro').find((model) => model.id === 'reasoning_only').reasoningModel, true);
  assert.equal(parseCatalogue(CONFIG_V2, 'pro').find((model) => model.id === 'gpt_non_reasoning').reasoningModel, false);
  assert.equal(mapCatalogue(CONFIG_V2, 'pro')[0].id, 'auto');
  assert.equal(mapCatalogue(CONFIG_V2, 'pro')[0].upstreamId, 'pplx_pro');
  assert.throws(() => parseCatalogue(CONFIG_V2, 'free'), /Pro or Max/);
  assert.throws(() => parseCatalogue(CONFIG_V2_MISSING_MODEL, 'pro'), /missing model metadata/);
  assert.throws(() => parseCatalogue(CONFIG_V1, 'pro'), /unsupported schema/);
  assert.equal(accountTierFromSession(SESSION_MAX), 'max');
  assert.equal(accountTierFromSession(SESSION_PRO), 'pro');
  assert.equal(accountTierFromSession(SESSION_FREE), 'free');
  assert.equal(accountTierFromSession(SESSION_UNAUTHENTICATED), 'free');
});

test('fetchDirectCatalogue sends cookie headers and returns discovered models', async () => {
  const requests = [];
  const result = await fetchDirectCatalogue({
    cookie: 'fixture-token',
    fetch: fakeCatalogueFetch(requests),
    env: {},
  });
  assert.equal(result.accountTier, 'pro');
  assert.equal(result.models[0].id, 'auto');
  assert.equal(requests[0].url, 'https://www.perplexity.ai/api/auth/session');
  assert.equal(requests[0].init.headers.cookie, '__Secure-next-auth.session-token=fixture-token');
  assert.equal(requests[0].init.redirect, 'manual');
  assert.equal(
    requests[1].url,
    'https://www.perplexity.ai/rest/models/config/v2?version=2.18&source=default',
  );
});

test('fetchDirectCatalogue rejects free sessions, HTTP errors, and non-JSON bodies safely', async () => {
  await assert.rejects(
    fetchDirectCatalogue({
      cookie: COOKIE,
      fetch: async (url) => url.endsWith('/api/auth/session') ? jsonResponse(SESSION_FREE) : jsonResponse(CONFIG_V2),
      env: {},
    }),
    /Pro or Max/,
  );
  await assert.rejects(
    fetchDirectCatalogue({
      cookie: COOKIE,
      fetch: async () => new Response('secret upstream body', { status: 403 }),
      env: {},
    }),
    (error) => {
      assert.equal(error.code, 'AUTH_EXPIRED');
      assert.doesNotMatch(error.message, /secret upstream body/);
      return true;
    },
  );
  await assert.rejects(
    fetchDirectCatalogue({
      cookie: COOKIE,
      fetch: async (url) => url.endsWith('/api/auth/session')
        ? jsonResponse(SESSION_PRO)
        : new Response('secret html', { status: 200, headers: { 'content-type': 'text/html' } }),
      env: {},
    }),
    (error) => {
      assert.match(error.message, /non-JSON/);
      assert.doesNotMatch(error.message, /secret html/);
      return true;
    },
  );
});

test('serializeTranscript folds system prompts, preserves history, and rejects non-text content', () => {
  const context = {
    messages: [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
    ],
  };
  const parsed = JSON.parse(serializeTranscript(context, {
    getCurrentSystemPrompt: () => 'folded prompt',
  }));
  assert.equal(parsed.query, 'second');
  assert.deepEqual(parsed.instructions, ['folded prompt']);
  assert.deepEqual(parsed.history, [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'answer' },
  ]);

  assert.throws(
    () => serializeTranscript({
      messages: [{ role: 'user', content: [{ type: 'toolCall', id: '1', name: 'read', arguments: {} }] }],
    }),
    /tool calls/,
  );
  assert.throws(
    () => serializeTranscript({
      messages: [{ role: 'user', content: [{ type: 'image', data: 'x' }] }],
    }),
    /image/,
  );
  assert.throws(
    () => serializeTranscript({ messages: [{ role: 'assistant', content: 'only assistant' }] }),
    /final user/,
  );
});

test('serializeTranscript strips the system prompt for single-turn and continuation requests', () => {
  assert.equal(
    serializeTranscript({ messages: [{ role: 'user', content: 'just a question' }] }, { getCurrentSystemPrompt: () => 'folded prompt' }),
    'just a question',
  );
  const continuation = serializeTranscriptWithAttachments({
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'second' },
    ],
  }, { getCurrentSystemPrompt: () => 'folded prompt', continuation: true });
  assert.equal(continuation.query, 'second');
});

test('buildAskPayload uses the native stateless envelope and mode mapping', () => {
  const autoPayload = buildAskPayload({ id: 'auto' }, '{"query":"hi"}', { env: {}, uuid: () => 'uuid' });
  assert.equal(autoPayload.query_str, '{"query":"hi"}');
  assert.equal(autoPayload.params.mode, 'concise');
  assert.equal(autoPayload.params.model_preference, 'pplx_pro');
  assert.equal(autoPayload.params.last_backend_uuid, null);
  assert.deepEqual(autoPayload.params.attachments, []);

  const otherPayload = buildAskPayload({ id: 'gpt_non_reasoning' }, '{"query":"hi"}', { env: {}, uuid: () => 'uuid' });
  assert.equal(otherPayload.params.mode, 'copilot');
  assert.equal(otherPayload.params.model_preference, 'gpt_non_reasoning');
  assert.equal(autoPayload.params.is_incognito, false);
  assert.equal(buildAskPayload({ id: 'auto' }, '{"query":"hi"}', { env: {}, uuid: () => 'uuid', incognito: true }).params.is_incognito, true);
  assert.equal(buildAskPayload({ id: 'auto' }, '{"query":"hi"}', { env: { PPLX_INCOGNITO: 'true' }, uuid: () => 'uuid' }).params.is_incognito, true);
  assert.equal(buildAskPayload({ id: 'auto' }, '{"query":"hi"}', { env: { PPLX_INCOGNITO: '1' }, uuid: () => 'uuid', incognito: false }).params.is_incognito, false);
});

test('askHeaders cannot be overridden for authentication or endpoint fields', () => {
  const headers = askHeaders(COOKIE, {
    env: {},
    headers: {
      cookie: 'attacker=x',
      origin: 'https://example.com',
      'x-perplexity-request-endpoint': 'https://example.com',
      'x-custom': 'ok',
    },
  });
  assert.equal(headers.cookie, COOKIE);
  assert.equal(headers.origin, 'https://www.perplexity.ai');
  assert.equal(headers['x-perplexity-request-endpoint'], 'https://www.perplexity.ai/rest/sse/perplexity_ask');
  assert.equal(headers['x-custom'], 'ok');
});

async function openAndConsume(body) {
  const request = await openAskStream({
    model: { id: 'auto' },
    context: { messages: [{ role: 'user', content: 'hi' }] },
    cookie: COOKIE,
    fetch: async () => sseResponse(body),
    env: {},
  });
  return consumeAskStream({ request });
}

test('transport consumes native SSE text and rejects invalid streams safely', async () => {
  assert.equal((await openAndConsume(SSE_TEXT_STREAM)).answer, 'Hello world');
  await assert.rejects(() => openAndConsume(SSE_ERROR_STREAM), /stream error/);
  await assert.rejects(() => openAndConsume(SSE_MALFORMED_STREAM), /malformed SSE JSON/);
  await assert.rejects(() => openAndConsume(SSE_INCOMPLETE_STREAM), /before end_of_stream/);
  await assert.rejects(() => openAndConsume(SSE_REWRITTEN_DONE_STREAM), /rewrote text/);
  await assert.rejects(() => openAndConsume(SSE_EMPTY_STREAM), /empty answer/);
  await assert.rejects(
    () => openAskStream({
      model: { id: 'auto' },
      context: { messages: [{ role: 'user', content: 'hi' }] },
      cookie: COOKIE,
      fetch: async () => new Response('secret html', { status: 200, headers: { 'content-type': 'text/html' } }),
      env: {},
    }),
    (error) => {
      assert.equal(error.code, 'UPSTREAM_CONTENT_TYPE');
      assert.doesNotMatch(error.message, /secret html/);
      return true;
    },
  );
});

test('stream adapter emits balanced text events and terminates exactly once', async () => {
  const handler = createPerplexityStreamHandler({
    createAssistantMessageEventStream: () => new FakeStream(),
    getCurrentSystemPrompt: () => '',
    fetch: async () => sseResponse(SSE_TEXT_STREAM),
    env: {},
  });
  const stream = handler.stream(
    { id: 'auto', api: 'perplexity-native', provider: 'perplexity', baseUrl: 'https://www.perplexity.ai' },
    { messages: [{ role: 'user', content: 'hi' }] },
    { apiKey: COOKIE },
  );
  const terminal = await waitForTerminal(stream);
  assert.equal(terminal.type, 'done');
  assert.deepEqual(
    stream.events.map((event) => event.type),
    ['start', 'text_start', 'text_delta', 'text_delta', 'text_end', 'done'],
  );
  assert.equal(terminal.message.content[0].text, 'Hello world');
  assert.equal(terminal.message.stopReason, 'stop');
  // 'hi' (2 chars) -> 1 input token; 'Hello world' (11 chars) -> 3 output tokens.
  assert.deepEqual(terminal.message.usage, {
    input: 1, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 4,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
});

test('token estimation is a deterministic char-based approximation', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('hi'), 1);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens(undefined), 0);
  assert.deepEqual(estimateUsage({ inputTokens: 5, outputText: 'Hello world' }), {
    input: 5, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 8,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  assert.deepEqual(estimateUsage({}), {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
});

test('stream adapter rejects unsupported options before opening a request', async () => {
  const handler = createPerplexityStreamHandler({
    createAssistantMessageEventStream: () => new FakeStream(),
    getCurrentSystemPrompt: () => '',
    fetch: async () => { throw new Error('fetch must not be called'); },
    env: {},
  });
  const stream = handler.stream(
    { id: 'auto', api: 'perplexity-native', provider: 'perplexity' },
    { messages: [{ role: 'user', content: 'hi' }] },
    { apiKey: COOKIE, tools: [{ name: 'read' }] },
  );
  const terminal = await waitForTerminal(stream);
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.error.stopReason, 'error');
  assert.match(terminal.error.errorMessage, /tool declarations/);
});

test('provider registers auto initially and fetches the native catalogue', async () => {
  const provider = createPerplexityProvider({
    createProvider: (definition) => definition,
    createAssistantMessageEventStream: () => new FakeStream(),
    getCurrentSystemPrompt: () => '',
    env: { PPLX_COOKIE: 'fixture-token' },
    fetch: fakeCatalogueFetch(),
  });
  assert.equal(provider.id, 'perplexity');
  assert.equal(provider.models[0].id, 'auto');
  const models = await provider.fetchModels({});
  assert.deepEqual(models.map((model) => model.id), ['auto', 'pplx_pro', 'gpt_non_reasoning', 'gpt_reasoning', 'free_model', 'reasoning_only']);
  await assert.rejects(
    createPerplexityProvider({
      createProvider: (definition) => definition,
      createAssistantMessageEventStream: () => new FakeStream(),
      getCurrentSystemPrompt: () => '',
      env: {},
      fetch: fakeCatalogueFetch(),
    }).fetchModels({}),
    /session cookie is configured/,
  );
});

test('stored credential file resolves through credential env without shell PPLX_COOKIE_FILE', async () => {
  const resolved = await resolveCookieCredential({
    credential: { type: 'api_key', env: { PPLX_COOKIE_FILE: '/fixture/.pplx-cookie' } },
    env: {},
    readFile: async (path) => {
      assert.equal(path, '/fixture/.pplx-cookie');
      return 'fixture-token';
    },
  });
  assert.deepEqual(resolved, {
    cookie: '__Secure-next-auth.session-token=fixture-token',
    source: 'stored credential file',
  });
});

function makeAuthDeps(files, env = {}) {
  const writes = [];
  return {
    env,
    homedir: () => '/fixture/home',
    readFile: async (path) => {
      if (!files.has(path)) { const error = new Error('missing'); error.code = 'ENOENT'; throw error; }
      return files.get(path);
    },
    mkdir: async () => {},
    writeFile: async (path, contents, options) => {
      writes.push({ path, contents, options });
      files.set(path, contents);
    },
    rename: async (from, to) => {
      if (!files.has(from)) { const error = new Error('missing'); error.code = 'ENOENT'; throw error; }
      files.set(to, files.get(from));
      files.delete(from);
    },
    unlink: async (path) => { files.delete(path); },
    writes,
  };
}

test('perplexity commands store credentials without exposing cookie values', async () => {
  const files = new Map();
  const deps = makeAuthDeps(files);
  const stored = await setStoredCookie({ value: 'fixture-token', ...deps });
  assert.equal(stored.path, '/fixture/home/.pi/agent/auth.json');
  const parsed = JSON.parse(files.get(stored.path));
  assert.equal(parsed.perplexity.type, 'api_key');
  assert.equal(parsed.perplexity.key, '__Secure-next-auth.session-token=fixture-token');
  assert.deepEqual(await describeConfigStatus(deps), {
    authPath: stored.path,
    hasStoredCredential: true,
    storedCookie: true,
    storedCookieValid: true,
    storedEnvCookie: false,
    storedEnvCookieValid: false,
    storedCookieFile: false,
    storedCookieFileValid: false,
    envCookie: false,
    envCookieValid: false,
    envCookieFile: false,
    envCookieFileValid: false,
    activeSource: 'stored-inline',
    activeConfigured: true,
    activeValid: true,
    shadowedEnv: false,
  });
  // Atomic write: temp file with 0o600, then rename onto auth.json.
  assert.equal(deps.writes[0].path.includes('.tmp-'), true);
  assert.equal(deps.writes[0].options.mode, 0o600);
  assert.equal([...files.keys()].some((key) => key.includes('.tmp-')), false);

  await setStoredCookieFile({ path: '/fixture/.pplx-cookie', ...deps });
  files.set('/fixture/.pplx-cookie', 'fixture-token');
  const fileParsed = JSON.parse(files.get(stored.path));
  assert.equal(fileParsed.perplexity.key, undefined);
  assert.equal(fileParsed.perplexity.env.PPLX_COOKIE_FILE, '/fixture/.pplx-cookie');
  assert.equal((await describeConfigStatus(deps)).storedCookieFileValid, true);
  assert.equal((await clearStoredCredential(deps)).cleared, true);
  assert.equal('perplexity' in JSON.parse(files.get(stored.path)), false);
});

test('formatConfigStatus leads with the effective source and hides unset validity', () => {
  assert.equal(formatConfigStatus({
    hasStoredCredential: true,
    storedCookieValid: false,
    storedCookieFileValid: true,
    activeSource: 'stored-file',
    activeConfigured: true,
    activeValid: true,
  }), 'Status: Ready — using stored cookie file (local check only)\n\nSaved credential: cookie file (readable, valid format)\nEnv overrides: ignored while a saved credential exists');
  assert.equal(formatConfigStatus({
    hasStoredCredential: false,
    activeSource: null,
    activeConfigured: false,
    activeValid: false,
  }), 'Status: Not configured\n\nSaved credential: none\nEnv overrides: none (PPLX_COOKIE, PPLX_COOKIE_FILE unset)');
});

test('perplexity commands register login and config handlers', () => {
  const registered = [];
  assert.equal(registerPerplexityCommands({ registerCommand: (name, definition) => registered.push({ name, ...definition }) }), true);
  assert.deepEqual(registered.map((command) => command.name), ['perplexity-login', 'perplexity-config', 'perplexity-quota', 'perplexity-incognito', 'perplexity-clear', 'perplexity-clear-chats', 'perplexity-clear-all']);
  assert.match(registered[0].description, /email OTP/);
  assert.match(registered[1].description, /configuration/);
});

test('cookie resolution precedence: stored owns resolution and stored files fail closed', async () => {
  const env = { PPLX_COOKIE: 'env-token', PPLX_COOKIE_FILE: '/env/cookie' };
  const readFile = async (path) => {
    if (path === '/stored/cookie') return 'stored-file-token';
    throw new Error('unexpected read');
  };
  assert.equal((await resolveCookieCredential({
    credential: { key: 'stored-token' }, env, readFile,
  })).cookie, '__Secure-next-auth.session-token=stored-token');
  assert.equal((await resolveCookieCredential({
    credential: { env: { PPLX_COOKIE: 'stored-env-token' } }, env, readFile,
  })).cookie, '__Secure-next-auth.session-token=stored-env-token');
  assert.equal((await resolveCookieCredential({
    credential: { env: { PPLX_COOKIE_FILE: '/stored/cookie' } }, env, readFile,
  })).cookie, '__Secure-next-auth.session-token=stored-file-token');
  // A stored credential with no usable source does not fall back to ambient env.
  assert.equal(await resolveCookieCredential({ credential: { type: 'api_key' }, env, readFile }), undefined);
  // Stored cookie files fail closed: missing or blank never falls back to env.
  await assert.rejects(
    resolveCookieCredential({
      credential: { env: { PPLX_COOKIE_FILE: '/missing/cookie' } },
      env,
      readFile: async () => { const e = new Error('secret'); e.code = 'ENOENT'; throw e; },
    }),
    (error) => error.code === 'COOKIE_FILE_READ' && !/secret/.test(error.message),
  );
  await assert.rejects(
    resolveCookieCredential({
      credential: { env: { PPLX_COOKIE_FILE: '/blank/cookie' } },
      env,
      readFile: async () => '  ',
    }),
    /required/,
  );
});

test('auth.json writes preserve other providers and fail closed on malformed JSON', async () => {
  const files = new Map([
    ['/fixture/home/.pi/agent/auth.json', JSON.stringify({ other: { type: 'api_key', key: 'other' } })],
  ]);
  const deps = makeAuthDeps(files);
  await setStoredCookie({ value: 'fixture-token', ...deps });
  const parsed = JSON.parse(files.get('/fixture/home/.pi/agent/auth.json'));
  assert.equal(parsed.other.key, 'other');
  assert.equal(parsed.perplexity.key, '__Secure-next-auth.session-token=fixture-token');

  const badFiles = new Map([['/fixture/home/.pi/agent/auth.json', '{not json']]);
  const badDeps = makeAuthDeps(badFiles);
  await assert.rejects(
    setStoredCookie({ value: 'fixture-token', ...badDeps }),
    (error) => error.code === 'AUTH_STORAGE_INVALID',
  );
  assert.equal(badFiles.get('/fixture/home/.pi/agent/auth.json'), '{not json');
  assert.equal(badDeps.writes.length, 0);
});

test('auth.json rename failure cleans up the temp file and fails safely', async () => {
  const files = new Map();
  const deps = makeAuthDeps(files);
  deps.rename = async () => { throw new Error('secret rename failure'); };
  await assert.rejects(
    setStoredCookie({ value: 'fixture-token', ...deps }),
    (error) => error.code === 'AUTH_STORAGE_WRITE' && !/secret rename failure/.test(error.message),
  );
  assert.equal([...files.keys()].some((key) => key.includes('.tmp-')), false);
  assert.equal(files.has('/fixture/home/.pi/agent/auth.json'), false);
});

test('formatConfigStatus warns when ambient env vars are shadowed by a saved credential', () => {
  assert.match(formatConfigStatus({
    hasStoredCredential: true,
    storedCookieValid: true,
    activeSource: 'stored-inline',
    activeConfigured: true,
    activeValid: true,
    shadowedEnv: true,
  }), /shadowed by the saved credential/);
});

test('command handlers tolerate missing ctx.ui and cancelled prompts', async () => {
  const files = new Map();
  const deps = makeAuthDeps(files);
  const registered = [];
  registerPerplexityCommands(
    { registerCommand: (name, definition) => registered.push({ name, ...definition }) },
    deps,
  );
  const login = registered.find((c) => c.name === 'perplexity-login');
  const config = registered.find((c) => c.name === 'perplexity-config');
  await login.handler({}, {});
  await login.handler({}, { ui: {} });
  await config.handler({}, {});
  await config.handler({}, { ui: {} });
  const notifications = [];
  const ctx = {
    ui: {
      input: async () => '',
      select: async () => undefined,
      notify: (message, severity) => notifications.push({ message, severity }),
    },
  };
  await login.handler({}, ctx);
  await config.handler({}, ctx);
  assert.deepEqual(notifications, [{ message: 'Perplexity login cancelled', severity: 'warning' }]);
  assert.equal(files.size, 0);
});

function otpFetch({ otpToken = 'fixture-jwt-token', chunked = false } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined, cookie: init.headers?.cookie });
    if (String(url).endsWith('/api/auth/csrf')) {
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('set-cookie', 'next-auth.csrf-token=csrf-cookie; Path=/; HttpOnly');
      return new Response(JSON.stringify({ csrfToken: 'csrf-123' }), { status: 200, headers });
    }
    if (String(url).endsWith('/api/auth/signin-email')) {
      return new Response(JSON.stringify({ success: 'Email sign in triggered' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).endsWith('/api/auth/signin-otp')) {
      if (chunked) {
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append('set-cookie', `__Secure-next-auth.session-token.0=${otpToken.slice(0, 8)}; Path=/`);
        headers.append('set-cookie', `__Secure-next-auth.session-token.1=${otpToken.slice(8)}; Path=/`);
        return new Response(JSON.stringify({}), { status: 200, headers });
      }
      return new Response(JSON.stringify({ token: otpToken, status: 'success' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  };
  return { calls, fetch };
}

test('email OTP login exchanges CSRF + code for a session token', async () => {
  const { calls, fetch } = otpFetch();
  const token = await loginWithEmailOtp({
    email: 'user@test.com', fetch, env: {}, origin: 'https://www.perplexity.ai',
    promptForOtp: async (address) => { assert.equal(address, 'user@test.com'); return '123456'; },
  });
  assert.equal(token, 'fixture-jwt-token');
  assert.deepEqual(calls.map((c) => c.url), [
    'https://www.perplexity.ai/api/auth/csrf',
    'https://www.perplexity.ai/api/auth/signin-email',
    'https://www.perplexity.ai/api/auth/signin-otp',
  ]);
  assert.deepEqual(calls[1].body, { email: 'user@test.com', csrfToken: 'csrf-123' });
  assert.deepEqual(calls[2].body, { email: 'user@test.com', otp: '123456', csrfToken: 'csrf-123' });
  assert.equal(calls[1].cookie, 'next-auth.csrf-token=csrf-cookie');
});

test('email OTP login accepts chunked Set-Cookie session tokens and env OTP', async () => {
  const { fetch } = otpFetch({ chunked: true });
  const token = await loginWithEmailOtp({ email: 'user@test.com', fetch, env: { PPLX_OTP: '654321' }, origin: 'https://www.perplexity.ai' });
  assert.equal(token, 'fixture-jwt-token');
  assert.equal(sessionTokenFromSetCookies(['__Secure-next-auth.session-token=abc%20def; Path=/']), 'abc def');
  await assert.rejects(
    () => loginWithEmailOtp({ email: 'not-an-email', fetch, env: {} }),
    (error) => error.code === 'OTP_EMAIL_INVALID',
  );
});

test('stream adapter gives actionable guidance for reasoning controls', async () => {
  const handler = createPerplexityStreamHandler({
    createAssistantMessageEventStream: () => new FakeStream(),
    getCurrentSystemPrompt: () => '',
    fetch: async () => { throw new Error('fetch must not be called'); },
    env: {},
  });
  const stream = handler.stream(
    { id: 'auto', api: 'perplexity-native', provider: 'perplexity' },
    { messages: [{ role: 'user', content: 'hi' }] },
    { apiKey: COOKIE, reasoning: 'xhigh' },
  );
  const terminal = await waitForTerminal(stream);
  assert.equal(terminal.type, 'error');
  assert.match(terminal.error.errorMessage, /default\/off/);
  assert.match(terminal.error.errorMessage, /\*thinking model ID/);
});

test('catalogue fetch rejects redirects and aborts without leaking bodies', async () => {
  await assert.rejects(
    fetchDirectCatalogue({
      cookie: COOKIE,
      fetch: async (url, init) => {
        assert.equal(init.redirect, 'manual');
        return new Response('secret redirect body', { status: 302, headers: { location: 'https://example.com' } });
      },
      env: {},
    }),
    (error) => error.code === 'UPSTREAM_HTTP' && !/secret redirect body/.test(error.message),
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    fetchDirectCatalogue({
      cookie: COOKIE,
      fetch: async () => { throw new Error('secret abort detail'); },
      env: {},
      signal: controller.signal,
    }),
    (error) => error.code === 'ABORTED' && !/secret abort detail/.test(error.message),
  );
  await assert.rejects(
    openAskStream({
      model: { id: 'auto' },
      context: { messages: [{ role: 'user', content: 'hi' }] },
      cookie: COOKIE,
      fetch: async () => new Response('secret', { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } }),
      env: {},
      signal: controller.signal,
    }),
    (error) => error.code === 'ABORTED',
  );
});

test('catalogue parsing deduplicates repeated picker entries', () => {
  const duplicate = {
    ...CONFIG_V2,
    search_config: [
      CONFIG_V2.search_config[1],
      CONFIG_V2.search_config[1],
      CONFIG_V2.search_config[5],
    ],
  };
  assert.deepEqual(parseCatalogue(duplicate, 'pro').map((m) => m.id), ['gpt_non_reasoning', 'gpt_reasoning', 'reasoning_only']);
});

test('registerPerplexityExtension registers the provider with Pi', () => {
  const registered = [];
  const provider = registerPerplexityExtension({
    registerProvider: (value) => registered.push(value),
  }, {
    createProvider: (definition) => definition,
    createAssistantMessageEventStream: () => new FakeStream(),
    getCurrentSystemPrompt: () => '',
    env: { PPLX_COOKIE: 'fixture-token' },
    fetch: fakeCatalogueFetch(),
  });
  assert.equal(registered.length, 1);
  assert.equal(registered[0], provider);
  assert.equal(provider.id, 'perplexity');
});

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z/CwAAXAQAoBPMW/igAAAABJRU5ErkJggg==';

function uploadFetch({ presignStatus = 200, storageStatus = 204, presignBody, bucketHost = 'ppl-ai-file-upload.s3.amazonaws.com' } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (String(url).includes('/rest/uploads/create_upload_url')) {
      if (presignStatus !== 200) return new Response('nope', { status: presignStatus });
      return jsonResponse(presignBody ?? {
        fields: { key: 'fixture-key', acl: 'private', 'Content-Type': 'image/png' },
        s3_bucket_url: `https://${bucketHost}/`,
        s3_object_url: `https://${bucketHost}/web/direct-files/attachments/fixture.png`,
      });
    }
    return new Response(storageStatus === 204 ? null : '', { status: storageStatus });
  };
  return { fetch, calls };
}

test('decodeImageBlock validates MIME, base64, and size', () => {
  const decoded = decodeImageBlock({ type: 'image', data: PNG_1X1, mimeType: 'image/png' }, 2);
  assert.equal(decoded.filename, 'image-2.png');
  assert.equal(decoded.mimeType, 'image/png');
  assert.ok(decoded.bytes.length > 0);
  assert.throws(() => decodeImageBlock({ type: 'image', data: PNG_1X1, mimeType: 'image/bmp' }), /unsupported image type/);
  assert.throws(() => decodeImageBlock({ type: 'image', data: 'not base64!!', mimeType: 'image/png' }), /invalid base64/);
  assert.throws(() => decodeImageBlock({ type: 'image', data: `data:image/png;base64,${PNG_1X1}`, mimeType: 'image/png' }), /invalid base64/);
});

test('validateStorageUrl requires HTTPS allowlisted hosts', () => {
  assert.equal(
    validateStorageUrl('https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/x.png'),
    'https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/x.png',
  );
  assert.throws(() => validateStorageUrl('https://evil.example.com/x'), /unexpected host/);
  assert.throws(() => validateStorageUrl('http://ppl-ai-file-upload.s3.amazonaws.com/x'), /non-HTTPS/);
  assert.throws(() => validateStorageUrl('https://user:pass@ppl-ai-file-upload.s3.amazonaws.com/x'), /embedded credentials/);
  assert.throws(() => validateStorageUrl('https://127.0.0.1/x'), /private or loopback/);
});

test('uploadAttachment presigns, posts fields before file, and never sends the cookie to storage', async () => {
  const { fetch, calls } = uploadFetch();
  const url = await uploadAttachment({
    attachment: decodeImageBlock({ type: 'image', data: PNG_1X1, mimeType: 'image/png' }, 1),
    cookie: COOKIE,
    fetch,
    env: {},
  });
  assert.equal(url, 'https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/fixture.png');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes('/rest/uploads/create_upload_url?version=2.18&source=default'));
  const presignBody = JSON.parse(calls[0].init.body);
  assert.equal(presignBody.content_type, 'image/png');
  assert.equal(presignBody.force_image, true);
  assert.equal(presignBody.filename, 'image-1.png');
  assert.equal(presignBody.file_size, Buffer.from(PNG_1X1, 'base64').length);
  assert.equal(calls[0].init.headers.cookie, COOKIE);
  assert.equal(calls[1].init.headers?.cookie, undefined);
  assert.ok(calls[1].init.body instanceof FormData);
  assert.deepEqual([...calls[1].init.body.keys()], ['key', 'acl', 'Content-Type', 'file']);
});

test('uploadAttachment rejects non-JSON presign responses and HTTP errors without leaking bodies', async () => {
  const html = uploadFetch();
  html.fetch = async (url) => String(url).includes('/rest/uploads/')
    ? new Response('<html>secret</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    : new Response('', { status: 204 });
  await assert.rejects(
    () => uploadAttachment({ attachment: decodeImageBlock({ type: 'image', data: PNG_1X1, mimeType: 'image/png' }), cookie: COOKIE, fetch: html.fetch, env: {} }),
    (error) => error.code === 'UPLOAD_CONTENT_TYPE' && !/secret/.test(error.message),
  );
  const failing = uploadFetch({ presignStatus: 500 });
  await assert.rejects(
    () => uploadAttachment({ attachment: decodeImageBlock({ type: 'image', data: PNG_1X1, mimeType: 'image/png' }), cookie: COOKIE, fetch: failing.fetch, env: {} }),
    (error) => error.code === 'UPLOAD_HTTP' && error.status === 500,
  );
});

test('serializeTranscriptWithAttachments only allows images in the latest user turn', () => {
  const { query, attachments } = serializeTranscriptWithAttachments({
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'user', content: [{ type: 'text', text: 'describe this' }, { type: 'image', data: PNG_1X1, mimeType: 'image/png' }] },
    ],
  });
  assert.equal(JSON.parse(query).query, 'describe this');
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].filename, 'image-1.png');
  assert.throws(
    () => serializeTranscriptWithAttachments({
      messages: [
        { role: 'user', content: [{ type: 'image', data: PNG_1X1, mimeType: 'image/png' }] },
        { role: 'user', content: 'second turn' },
      ],
    }),
    /latest user message/,
  );
});

test('continuation skips earlier-turn images (already uploaded); stateless rejects them', () => {
  const context = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'describe this' }, { type: 'image', data: PNG_1X1, mimeType: 'image/png' }] },
      { role: 'assistant', content: 'It is a pixel.' },
      { role: 'user', content: 'what color?' },
    ],
  };
  const { query, attachments } = serializeTranscriptWithAttachments(context, { continuation: true });
  assert.equal(query, 'what color?');
  assert.equal(attachments.length, 0);
  assert.throws(
    () => serializeTranscriptWithAttachments(context),
    /latest user message/,
  );
});

test('openAskStream uploads latest-turn images before asking and fails without asking on upload failure', async () => {
  const seen = [];
  const { fetch: uploadFetchImpl } = uploadFetch();
  const fetch = async (url, init = {}) => {
    seen.push(String(url));
    if (String(url).includes('/rest/uploads/') || String(url).startsWith('https://ppl-ai-file-upload')) {
      return uploadFetchImpl(url, init);
    }
    const payload = JSON.parse(init.body);
    assert.deepEqual(payload.params.attachments, ['https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/fixture.png']);
    return sseResponse(SSE_TEXT_STREAM);
  };
  const result = await consumeAskStream({
    request: await openAskStream({
      model: { id: 'auto' },
      context: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', data: PNG_1X1, mimeType: 'image/png' }] }] },
      cookie: COOKIE,
      fetch,
      env: {},
    }),
  });
  assert.equal(result.answer, 'Hello world');
  assert.ok(seen.some((url) => url.includes('/rest/uploads/create_upload_url')));
  assert.ok(seen.some((url) => url.includes('/rest/sse/perplexity_ask')));

  const failingFetch = async (url) => String(url).includes('/rest/uploads/')
    ? new Response('nope', { status: 500 })
    : sseResponse(SSE_TEXT_STREAM);
  await assert.rejects(
    () => openAskStream({
      model: { id: 'auto' },
      context: { messages: [{ role: 'user', content: [{ type: 'image', data: PNG_1X1, mimeType: 'image/png' }] }] },
      cookie: COOKIE,
      fetch: failingFetch,
      env: {},
    }),
    (error) => error.code === 'UPLOAD_HTTP',
  );
});

test('fetchRateLimit returns remaining and rejects invalid responses', async () => {
  const { fetchRateLimit, formatQuotaDisplay } = await import('../extensions/pi/quota.js');
  assert.equal((await fetchRateLimit({ cookie: COOKIE, fetch: async () => jsonResponse({ remaining: 42 }), env: {} })).remaining, 42);
  assert.equal((await fetchRateLimit({ cookie: COOKIE, fetch: async () => jsonResponse({ remaining: 42 }), env: {} })).resetAt, undefined);
  assert.equal((await fetchRateLimit({ cookie: COOKIE, fetch: async () => jsonResponse({ remaining: 42, reset_at: '2030-01-02T03:04:05Z' }), env: {} })).resetAt, '2030-01-02T03:04:05.000Z');
  assert.match(formatQuotaDisplay({ remaining: 42, resetAt: '2030-01-02T03:04:05Z' }), /Resets: 2030-01-02T03:04:05\.000Z/);
  assert.match(formatQuotaDisplay({ remaining: 42, accountTier: 'pro' }), /Remaining queries: 42/);
  assert.match(formatQuotaDisplay({ remaining: 42 }), /Reset window is not reported/);
  await assert.rejects(
    () => fetchRateLimit({ cookie: COOKIE, fetch: async () => jsonResponse({ remaining: '42' }), env: {} }),
    (error) => error.code === 'QUOTA_INVALID',
  );
  await assert.rejects(
    () => fetchRateLimit({ cookie: COOKIE, fetch: async () => new Response('nope', { status: 403 }), env: {} }),
    (error) => error.code === 'AUTH_EXPIRED',
  );
  await assert.rejects(
    () => fetchRateLimit({ cookie: COOKIE, fetch: async () => new Response('<html>x</html>', { status: 200, headers: { 'content-type': 'text/html' } }), env: {} }),
    (error) => error.code === 'UPSTREAM_CONTENT_TYPE',
  );
});

test('uploadAttachment rejects rate_limited presign responses before storage', async () => {
  const { fetch, calls } = uploadFetch({
    presignBody: { rate_limited: true, fields: {}, s3_bucket_url: 'https://ppl-ai-file-upload.s3.amazonaws.com/', s3_object_url: 'https://ppl-ai-file-upload.s3.amazonaws.com/x.png' },
  });
  await assert.rejects(
    () => uploadAttachment({ attachment: decodeImageBlock({ type: 'image', data: PNG_1X1, mimeType: 'image/png' }), cookie: COOKIE, fetch, env: {} }),
    (error) => error.code === 'UPLOAD_RATE_LIMITED',
  );
  assert.equal(calls.length, 1);
});

function memoryThreadStore(initial = {}) {
  const entries = new Map(Object.entries(initial));
  const calls = { get: [], set: [] };
  return {
    calls,
    async get({ sessionId }) { calls.get.push(sessionId); return entries.get(sessionId) ?? null; },
    async set({ sessionId, backendUuid, messageCount }) { calls.set.push({ sessionId, backendUuid, messageCount }); entries.set(sessionId, { backendUuid, messageCount }); },
    async clear({ sessionId }) { return entries.delete(sessionId); },
  };
}

function recordingFetch(payloads, { failFirstStatus } = {}) {
  let calls = 0;
  return async (_url, init) => {
    calls += 1;
    payloads.push(JSON.parse(init.body));
    if (failFirstStatus && calls === 1) return new Response('gone', { status: failFirstStatus });
    return sseResponse(SSE_TEXT_STREAM);
  };
}

const MODEL = { id: 'auto', api: 'perplexity-native', provider: 'perplexity', baseUrl: 'https://www.perplexity.ai' };

test('v3 first turn starts a new thread and persists the root backend uuid', async () => {
  const store = memoryThreadStore();
  const payloads = [];
  const handler = createPerplexityStreamHandler({
    createAssistantMessageEventStream: () => new FakeStream(),
    getCurrentSystemPrompt: () => '',
    fetch: recordingFetch(payloads),
    env: {},
    threadStore: store,
  });
  const stream = handler.stream(MODEL, { messages: [{ role: 'user', content: 'hi' }] }, { apiKey: COOKIE, sessionId: 'sess-1' });
  assert.equal((await waitForTerminal(stream)).type, 'done');
  assert.equal(payloads[0].params.last_backend_uuid, null);
  assert.deepEqual(store.calls.set, [{ sessionId: 'sess-1', backendUuid: 'backend-1', messageCount: 1 }]);
});

test('v3 follow-up reuses the stored thread root without replaying history', async () => {
  const store = memoryThreadStore({ 'sess-1': { backendUuid: 'backend-1', messageCount: 1 } });
  const payloads = [];
  const handler = createPerplexityStreamHandler({
    createAssistantMessageEventStream: () => new FakeStream(),
    getCurrentSystemPrompt: () => '',
    fetch: recordingFetch(payloads),
    env: {},
    threadStore: store,
  });
  const stream = handler.stream(MODEL, {
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello world' },
      { role: 'user', content: 'again' },
    ],
  }, { apiKey: COOKIE, sessionId: 'sess-1' });
  assert.equal((await waitForTerminal(stream)).type, 'done');
  assert.equal(payloads[0].params.last_backend_uuid, 'backend-1');
  assert.equal(payloads[0].query_str, 'again');
  assert.deepEqual(store.calls.set, [{ sessionId: 'sess-1', backendUuid: 'backend-1', messageCount: 3 }]);
});

test('v3 side-channel call with a short context does not clobber the session thread', async () => {
  // Advisor consultations share the Pi sessionId but send a single synthesized
  // message; persisting them would reset messageCount and hijack the thread root.
  const store = memoryThreadStore({ 'sess-1': { backendUuid: 'backend-1', messageCount: 3 } });
  const payloads = [];
  const handler = createPerplexityStreamHandler({
    createAssistantMessageEventStream: () => new FakeStream(),
    getCurrentSystemPrompt: () => 'advisor prompt',
    fetch: recordingFetch(payloads),
    env: {},
    threadStore: store,
  });
  const stream = handler.stream(MODEL, {
    messages: [{ role: 'user', content: 'consult the advisor' }],
  }, { apiKey: COOKIE, sessionId: 'sess-1' });
  assert.equal((await waitForTerminal(stream)).type, 'done');
  assert.equal(payloads[0].params.last_backend_uuid, null);
  assert.equal(payloads[0].query_str, 'consult the advisor');
  assert.deepEqual(store.calls.set, []);
});

test('v3 stale thread (404) retries once with a fresh thread', async () => {
  const store = memoryThreadStore({ 'sess-1': { backendUuid: 'backend-1', messageCount: 1 } });
  const payloads = [];
  const handler = createPerplexityStreamHandler({
    createAssistantMessageEventStream: () => new FakeStream(),
    getCurrentSystemPrompt: () => '',
    fetch: recordingFetch(payloads, { failFirstStatus: 404 }),
    env: {},
    threadStore: store,
  });
  const stream = handler.stream(MODEL, {
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello world' },
      { role: 'user', content: 'again' },
    ],
  }, { apiKey: COOKIE, sessionId: 'sess-1' });
  assert.equal((await waitForTerminal(stream)).type, 'done');
  assert.equal(payloads.length, 2);
  assert.equal(payloads[0].params.last_backend_uuid, 'backend-1');
  assert.equal(payloads[1].params.last_backend_uuid, null);
  assert.equal(JSON.parse(payloads[1].query_str).history.length, 2);
});

test('incognito turns do not reuse or persist a thread', async () => {
  const store = memoryThreadStore({ 'sess-1': { backendUuid: 'backend-1', messageCount: 1 } });
  const payloads = [];
  const handler = createPerplexityStreamHandler({
    createAssistantMessageEventStream: () => new FakeStream(),
    getCurrentSystemPrompt: () => '',
    fetch: recordingFetch(payloads),
    env: {},
    threadStore: store,
  });
  const stream = handler.stream(MODEL, {
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello world' },
      { role: 'user', content: 'again' },
    ],
  }, { apiKey: COOKIE, sessionId: 'sess-1', incognito: true });
  assert.equal((await waitForTerminal(stream)).type, 'done');
  assert.equal(payloads[0].params.is_incognito, true);
  assert.equal(payloads[0].params.last_backend_uuid, null);
  assert.equal(store.calls.get.length, 0);
  assert.equal(store.calls.set.length, 0);
});

test('perplexity-incognito command toggles PPLX_INCOGNITO for the session', async () => {
  const registered = [];
  const env = {};
  registerPerplexityCommands(
    { registerCommand: (name, definition) => registered.push({ name, ...definition }) },
    { env },
  );
  const command = registered.find((c) => c.name === 'perplexity-incognito');
  const notes = [];
  const ctx = { ui: { notify: (message) => notes.push(message) } };
  await command.handler('on', ctx);
  assert.equal(env.PPLX_INCOGNITO, '1');
  await command.handler('', ctx);
  assert.match(notes.at(-1), /incognito is on/);
  await command.handler('off', ctx);
  assert.equal(env.PPLX_INCOGNITO, '0');
  await command.handler('bogus', ctx);
  assert.match(notes.at(-1), /Usage:/);
});

test('v3 without sessionId stays stateless', async () => {
  const store = memoryThreadStore();
  const payloads = [];
  const handler = createPerplexityStreamHandler({
    createAssistantMessageEventStream: () => new FakeStream(),
    getCurrentSystemPrompt: () => '',
    fetch: recordingFetch(payloads),
    env: {},
    threadStore: store,
  });
  const stream = handler.stream(MODEL, { messages: [{ role: 'user', content: 'hi' }] }, { apiKey: COOKIE });
  assert.equal((await waitForTerminal(stream)).type, 'done');
  assert.equal(payloads[0].params.last_backend_uuid, null);
  assert.equal(store.calls.get.length, 0);
  assert.equal(store.calls.set.length, 0);
});

test('thread store namespaces by account hash and recovers from corrupt JSON', async () => {
  const files = new Map();
  const store = createThreadStore({
    env: { PI_CODING_AGENT_DIR: '/agent' },
    homedir: () => '/home/test',
    readFile: async (path) => { if (!files.has(path)) { const e = new Error('no'); e.code = 'ENOENT'; throw e; } return files.get(path); },
    mkdir: async () => {},
    writeFile: async (path, data) => { files.set(path, data); },
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); },
    unlink: async (path) => { files.delete(path); },
  });
  await store.set({ sessionId: 's1', cookie: 'cookie-a', backendUuid: 'root-a', messageCount: 1 });
  assert.equal((await store.get({ sessionId: 's1', cookie: 'cookie-a' })).backendUuid, 'root-a');
  assert.equal(await store.get({ sessionId: 's1', cookie: 'cookie-b' }), null);
  assert.notEqual(accountKeyFor('cookie-a'), accountKeyFor('cookie-b'));
  files.set(store.path, '{corrupt');
  assert.equal(await store.get({ sessionId: 's1', cookie: 'cookie-a' }), null);
  await store.set({ sessionId: 's1', cookie: 'cookie-a', backendUuid: 'root-a2', messageCount: 2 });
  assert.equal(await store.clear({ sessionId: 's1' }), true);
  assert.equal(await store.get({ sessionId: 's1', cookie: 'cookie-a' }), null);
});

const UUID_A = '11111111-2222-4333-8444-555555555501';
const UUID_B = '11111111-2222-4333-8444-555555555502';

function clearChatsStore(entries) {
  const map = new Map(entries.map((e) => [`${e.sessionId}`, { ...e }]));
  return {
    async list() { return [...map.values()]; },
    async remove({ sessionId }) { return map.delete(sessionId); },
    remaining() { return [...map.keys()]; },
  };
}

function threadFetch({ deleteStatus = 200 } = {}) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET' });
      if (String(url).includes('delete_thread_by_entry_uuid')) {
        return new Response('{}', { status: deleteStatus, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ entries: [{ backend_uuid: UUID_A }, { backend_uuid: UUID_B }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    },
  };
}

test('clearTrackedChats previews without deleting', async () => {
  const store = clearChatsStore([{ sessionId: 's1', backendUuid: UUID_A }]);
  const { calls, fetch } = threadFetch();
  const result = await clearTrackedChats({ cookie: COOKIE, fetch, env: {}, origin: 'https://www.perplexity.ai', store });
  assert.equal(result.results[0].status, 'preview');
  assert.equal(result.results[0].entryCount, 2);
  assert.equal(calls.some((c) => c.method === 'DELETE'), false);
  assert.deepEqual(store.remaining(), ['s1']);
  assert.match(formatClearChatsResult(result), /--confirm/);
});

test('clearTrackedChats with confirm deletes via GET then DELETE and removes mapping', async () => {
  const store = clearChatsStore([{ sessionId: 's1', backendUuid: UUID_A }]);
  const { calls, fetch } = threadFetch();
  const result = await clearTrackedChats({ cookie: COOKIE, fetch, env: {}, origin: 'https://www.perplexity.ai', store, confirm: true, currentSessionId: 's1' });
  assert.equal(result.results[0].status, 'deleted');
  assert.equal(result.results[0].current, true);
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'DELETE']);
  assert.deepEqual(store.remaining(), []);
});

test('clearTrackedChats keeps mapping on delete failure', async () => {
  const store = clearChatsStore([{ sessionId: 's1', backendUuid: UUID_A }]);
  const { fetch } = threadFetch({ deleteStatus: 500 });
  const result = await clearTrackedChats({ cookie: COOKIE, fetch, env: {}, origin: 'https://www.perplexity.ai', store, confirm: true });
  assert.equal(result.results[0].status, 'failed');
  assert.equal(result.stopped, true);
  assert.deepEqual(store.remaining(), ['s1']);
});

function sidebarFetch() {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET' });
    if (String(url).includes('/api/graphql')) {
      const payload = { data: { sidebar: { recents: { data: { edges: [
        { node: { title: 'Pinned chat', object: { __typename: 'Thread', threadIsPinned: true, contextUUID: UUID_A, entryId: UUID_B } } },
        { node: { title: 'First chat', object: { __typename: 'Thread', threadIsPinned: false, contextUUID: UUID_A, entryId: UUID_B } } },
        { node: { title: 'Duplicate', object: { __typename: 'Thread', threadIsPinned: false, contextUUID: UUID_A, entryId: UUID_B } } },
        { node: { title: 'Not a thread', object: { __typename: 'Automation', contextUUID: UUID_A, entryId: UUID_B } } },
      ] } } } } };
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('delete_thread_by_entry_uuid')) {
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ entries: [{ backend_uuid: UUID_B }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetch };
}

test('clearAllChats previews unpinned sidebar threads without deleting', async () => {
  const { calls, fetch } = sidebarFetch();
  const result = await clearAllChats({ cookie: COOKIE, fetch, env: {}, origin: 'https://www.perplexity.ai' });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].status, 'preview');
  assert.equal(result.results[0].title, 'First chat');
  assert.equal(calls.some((c) => c.method === 'DELETE'), false);
  assert.match(formatClearAllResult(result), /--confirm/);
});

test('clearAllChats with confirm deletes and drops matching local mappings', async () => {
  const { calls, fetch } = sidebarFetch();
  const store = clearChatsStore([{ sessionId: 's1', backendUuid: UUID_A }]);
  const result = await clearAllChats({ cookie: COOKIE, fetch, env: {}, origin: 'https://www.perplexity.ai', store, confirm: true });
  assert.equal(result.results[0].status, 'deleted');
  assert.deepEqual(calls.map((c) => c.method), ['POST', 'GET', 'DELETE']);
  assert.deepEqual(store.remaining(), []);
});

test('clearTrackedChats skips malformed tracked ids without requesting', async () => {
  const store = clearChatsStore([{ sessionId: 's1', backendUuid: 'not-a-uuid' }]);
  const { calls, fetch } = threadFetch();
  const result = await clearTrackedChats({ cookie: COOKIE, fetch, env: {}, origin: 'https://www.perplexity.ai', store, confirm: true });
  assert.equal(result.results[0].status, 'skipped');
  assert.equal(calls.length, 0);
});
