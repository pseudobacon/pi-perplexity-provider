import { createPerplexityAuth, resolveCookieCredential } from './auth.js';
import {
  autoModel,
  fetchDirectCatalogue,
  PERPLEXITY_ORIGIN,
  PROVIDER_ID,
} from './catalogue.js';
import { providerError } from './errors.js';
import { normalizeOrigin } from './origin.js';
import { createPerplexityStreamHandler } from './stream.js';

export { API_ID, PROVIDER_ID } from './catalogue.js';

export function createPerplexityProvider(dependencies = {}) {
  if (typeof dependencies.createProvider !== 'function') {
    throw new TypeError('createProvider factory is required');
  }
  if (typeof dependencies.createAssistantMessageEventStream !== 'function') {
    throw new TypeError('createAssistantMessageEventStream factory is required');
  }

  const env = dependencies.env ?? process.env;
  const fetchImpl = dependencies.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required');

  const auth = dependencies.auth ?? createPerplexityAuth({
    env,
    readFile: dependencies.readFile,
  });
  const api = dependencies.api ?? createPerplexityStreamHandler({
    createAssistantMessageEventStream: dependencies.createAssistantMessageEventStream,
    getCurrentSystemPrompt: dependencies.getCurrentSystemPrompt,
    fetch: fetchImpl,
    env,
  });

  return dependencies.createProvider({
    id: PROVIDER_ID,
    name: 'Perplexity',
    baseUrl: PERPLEXITY_ORIGIN,
    auth,
    models: [autoModel()],
    fetchModels: async (context = {}) => {
      const requestEnv = { ...env, ...(context.env ?? {}) };
      const resolved = await resolveCookieCredential({
        credential: context.credential,
        ctx: context.ctx,
        env: requestEnv,
        signal: context.signal,
        readFile: dependencies.readFile,
      });
      if (!resolved) {
        throw providerError(
          'No Perplexity session cookie is configured. Run /login perplexity or set PPLX_COOKIE.',
          'COOKIE_REQUIRED',
        );
      }
      const { models } = await fetchDirectCatalogue({
        cookie: resolved.cookie,
        fetch: fetchImpl,
        env: requestEnv,
        signal: context.signal,
        origin: context.baseUrl
          ? normalizeOrigin(context.baseUrl)
          : normalizeOrigin(requestEnv.PPLX_ORIGIN ?? PERPLEXITY_ORIGIN),
      });
      return models;
    },
    api,
  });
}

export function registerPerplexityExtension(pi, dependencies = {}) {
  if (typeof pi?.registerProvider !== 'function') {
    throw new TypeError('Pi registerProvider API is required');
  }
  const provider = createPerplexityProvider(dependencies);
  pi.registerProvider(provider);
  return provider;
}
