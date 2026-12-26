// Local token estimates only. Perplexity's ask stream does not report usage,
// so these are deterministic character-based approximations of the wire-sent
// query and the assembled answer. Cache fields stay zero: no cache data is
// reported upstream. Costs stay zero: Perplexity usage is subscription-based
// and the catalogue carries no per-token pricing.

export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  // Roughly four characters per token, rounded up; empty input is zero.
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateUsage({ inputTokens = 0, outputText = '' } = {}) {
  const input = Number.isSafeInteger(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const output = estimateTokens(outputText);
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
