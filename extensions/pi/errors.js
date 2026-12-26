const PROVIDER_ERROR = Symbol.for('pi-perplexity-provider.provider-error');

/** Create a fixed, safe-to-display provider error without retaining upstream text. */
export function providerError(message, code, { status, cause } = {}) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.code = code;
  if (status !== undefined) error.status = status;
  error[PROVIDER_ERROR] = true;
  return error;
}

export function isProviderError(error) {
  return Boolean(error && typeof error === 'object' && error[PROVIDER_ERROR] === true);
}
