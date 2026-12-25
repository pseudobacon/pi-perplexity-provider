# Perplexity App2API Pi provider

This repository contains only a native Pi provider extension for a separately running `pplx-proxy` FastAPI service. It does not include or modify the proxy server. The extension delegates message conversion and streaming to Pi's OpenAI Chat Completions and Responses implementations; the proxy remains responsible for Perplexity requests.

## Start the proxy

Run your existing `pplx-proxy` service separately, using its normal Python/Docker setup. The extension defaults to:

```text
http://127.0.0.1:8892/v1
```

Set `PPLX_PROXY_URL` if the service is elsewhere. A base URL with or without `/v1` is accepted.

## Load the extension

From this checkout, pass the entry point to Pi (or `pi-bolt`):

```bash
pi --extension ./extensions/pi/index.js
# Pi-Bolt:
pi-bolt --extension ./extensions/pi/index.js
```

For a permanent setup, install the package from this checkout:

```bash
pi install ./extensions/pi
# Pi-Bolt:
pi-bolt install ./extensions/pi
```

Alternatively, add the absolute entry point to your Pi extension configuration. Only load extensions from sources you trust.

Configure the proxy credential with one of these methods:

```bash
export PPLX_PROXY_URL=http://127.0.0.1:8892
export PPLX_PROXY_API_KEY=your-proxy-api-key
```

Alternatively, run `/login pplx-proxy` in Pi and enter the proxy API key when prompted. Stored credentials take precedence over the environment. A command-line `--api-key` can also be used with `--provider pplx-proxy`.

Select a model with `/model`, or use:

```bash
pi --provider pplx-proxy --model auto --print 'Hello'
```

The always-valid `auto` model is available before the first catalogue request. Interactive Pi startup and opening `/model` refresh the live `/v1/models` catalogue; cached models can be reused offline. The first non-interactive `--list-models` invocation may therefore show only `auto` until a refresh has run.

## Upstream metadata compatibility

Reasoning controls are mapped from the proxy's `thinking` and `thinking_available` fields. Upstream `pplx-proxy` may omit `thinking_available` for some legacy thinking aliases. This repository intentionally contains no proxy patch or hardcoded model fallback, so those aliases may not advertise reasoning in Pi until the proxy exposes that metadata.

## Tool routing

- **`PPLX_PI_TOOL_MODE=text` (default):** ordinary requests use Chat Completions. Pi's tool declarations and automatic output/cache fields are removed, so plain chat does not enter the experimental function bridge.
- **`PPLX_PI_TOOL_MODE=auto`:** requests with active tools use Responses. Tool calls and results are converted by Pi's native Responses implementation and sent to the proxy's experimental, prompt-mediated function bridge. The proxy never executes Pi's tools; Pi executes them locally.
- Explicit tool choice or tool history selects Responses as needed. When a stored function continuation has lost its definitions, the extension restores the declared definitions and uses `tool_choice: "none"` for replay-only history.

There is no automatic fallback to successful text if the function bridge fails. Document input remains incomplete upstream, and Responses function proposals remain experimental; these limitations are inherited from the proxy.

The proxy rejects custom sampling and output-limit fields. Pi's automatic output caps are stripped, but an explicitly requested unsupported limit is deliberately forwarded and returns HTTP 400 rather than being silently ignored.

## Offline tests

```bash
node --test test/pi_provider.test.js
# or, from the repository root:
npm run test:pi
```

The tests use fake native streams and require neither Perplexity credentials nor a running proxy. Run them from this repository's root with `npm test` or `npm run test:pi`.
