// Offline fixtures for the native Perplexity provider. No network access.

export const SESSION_PRO = Object.freeze({
  user: {
    id: 'fixture-user',
    subscription_tier: 'pro',
    subscription_status: 'active',
  },
});

export const SESSION_MAX = Object.freeze({
  user: {
    id: 'fixture-user',
    subscription_tier: 'max',
    subscription_status: 'active',
  },
});

export const SESSION_FREE = Object.freeze({
  user: {
    id: 'fixture-user',
    subscription_tier: 'free',
    subscription_status: 'active',
  },
});

export const SESSION_UNAUTHENTICATED = Object.freeze({ user: null });

export const CONFIG_V2 = Object.freeze({
  config_schema: 'v2',
  models: {
    pplx_pro: {
      label: 'Perplexity Pro',
      description: 'Automatic search model',
      mode: 'search',
      context_length: 131072,
      max_output_tokens: 8192,
    },
    gpt_non_reasoning: {
      label: 'GPT Search',
      description: 'Non-reasoning search model',
      mode: 'search',
      context_length: 131072,
      max_output_tokens: 8192,
    },
    gpt_reasoning: {
      label: 'GPT Search Thinking',
      description: 'Reasoning search model',
      mode: 'search',
      context_length: 131072,
      max_output_tokens: 8192,
    },
    research_model: {
      label: 'Research',
      description: 'Research mode model',
      mode: 'research',
      context_length: 131072,
      max_output_tokens: 8192,
    },
    max_only: {
      label: 'Max Search',
      description: 'Max-only search model',
      mode: 'search',
      context_length: 262144,
      max_output_tokens: 8192,
    },
    free_model: {
      label: 'Free Search',
      description: 'Free-tier search model',
      mode: 'search',
      context_length: 131072,
      max_output_tokens: 8192,
    },
    reasoning_only: {
      label: 'Reasoning Only Search',
      description: 'Reasoning-only search model',
      mode: 'search',
      context_length: 131072,
      max_output_tokens: 8192,
    },
    max_reasoning_only: {
      label: 'Max Reasoning Only Search',
      description: 'Max-only reasoning search model',
      mode: 'search',
      context_length: 262144,
      max_output_tokens: 8192,
    },
  },
  search_config: [
    {
      label: 'Auto',
      subscription_tier: 'pro',
      non_reasoning_model: 'pplx_pro',
      reasoning_model: null,
    },
    {
      label: 'GPT',
      subscription_tier: 'pro',
      non_reasoning_model: 'gpt_non_reasoning',
      reasoning_model: 'gpt_reasoning',
    },
    {
      label: 'Research',
      subscription_tier: 'pro',
      non_reasoning_model: 'research_model',
      reasoning_model: null,
    },
    {
      label: 'Max only',
      subscription_tier: 'max',
      non_reasoning_model: 'max_only',
      reasoning_model: null,
    },
    {
      label: 'Free',
      subscription_tier: 'free',
      non_reasoning_model: 'free_model',
      reasoning_model: null,
    },
    {
      label: 'Reasoning only',
      subscription_tier: 'pro',
      non_reasoning_model: null,
      reasoning_model: 'reasoning_only',
    },
    {
      label: 'Max reasoning only',
      subscription_tier: 'max',
      non_reasoning_model: null,
      reasoning_model: 'max_reasoning_only',
    },
  ],
});

export const CONFIG_V2_MISSING_MODEL = Object.freeze({
  config_schema: 'v2',
  models: {
    present_model: {
      label: 'Present',
      mode: 'search',
      context_length: 131072,
      max_output_tokens: 8192,
    },
  },
  search_config: [
    {
      label: 'Missing',
      subscription_tier: 'pro',
      non_reasoning_model: 'not-present',
      reasoning_model: null,
    },
  ],
});

export const CONFIG_V1 = Object.freeze({
  config_schema: 'v1',
  models: {},
  search_config: [],
});

function askTextEvent({ chunks, progress = 'CONTINUE', backendUuid = 'backend-1', displayModel = 'pplx_pro' } = {}) {
  return JSON.stringify({
    backend_uuid: backendUuid,
    display_model: displayModel,
    blocks: [
      {
        intended_usage: 'ask_text',
        markdown_block: {
          chunks,
          progress,
        },
      },
    ],
  });
}

export function sseFrame(data, event = 'message') {
  return `event: ${event}\ndata: ${data}\n\n`;
}

export const SSE_TEXT_STREAM = Object.freeze([
  sseFrame(askTextEvent({ chunks: ['Hello'] })),
  sseFrame(askTextEvent({ chunks: [' world'] })),
  sseFrame(askTextEvent({ chunks: ['Hello world'], progress: 'DONE' })),
  sseFrame('{"end_of_stream": true}'),
  'data: [DONE]\n\n',
].join(''));

export const SSE_ERROR_STREAM = Object.freeze([
  sseFrame(askTextEvent({ chunks: ['Partial'] })),
  sseFrame('{"error": "upstream failed"}', 'error'),
].join(''));

export const SSE_MALFORMED_STREAM = Object.freeze([
  'data: {not-json}\n\n',
].join(''));

export const SSE_INCOMPLETE_STREAM = Object.freeze([
  sseFrame(askTextEvent({ chunks: ['No terminal event'] })),
].join(''));

export const SSE_REWRITTEN_DONE_STREAM = Object.freeze([
  sseFrame(askTextEvent({ chunks: ['First'] })),
  sseFrame(askTextEvent({ chunks: ['Different'], progress: 'DONE' })),
  sseFrame('{"end_of_stream": true}'),
].join(''));

export const SSE_EMPTY_STREAM = Object.freeze([
  sseFrame('{"end_of_stream": true}'),
  'data: [DONE]\n\n',
].join(''));

export function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function sseResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}
