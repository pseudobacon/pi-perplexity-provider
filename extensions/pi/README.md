# Perplexity App2API Pi provider

This package is a native Pi provider extension for Perplexity. It talks directly to `https://www.perplexity.ai` and does not require a local proxy or proxy API key.

## Load the extension

From this checkout, pass the entry point to base Pi or Pi-Bolt:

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

Only load extensions from sources you trust.

## Authentication

The provider uses a Perplexity session cookie. Stored Pi credentials take precedence over ambient environment values.

- Run `/perplexity-login` for email + OTP login: it requests a code from Perplexity's NextAuth (`/api/auth/csrf` → `signin-email` → `signin-otp`) and stores the resulting session token. Set `PPLX_EMAIL` / `PPLX_OTP` to skip the prompts. `/perplexity-login --browser` keeps the old paste-a-cookie flow. `/perplexity-config` shows whether a credential is stored and can set a cookie-file path or clear the stored credential. `/login perplexity` is also supported when the host exposes it. `/perplexity-quota` shows the subscription tier and remaining query budget from `GET /rest/rate-limit` (the reset window is not reported by that endpoint).
- Set `PPLX_COOKIE` to a session cookie, cookie header, JSON cookie map, or raw session token.
- Set `PPLX_COOKIE_FILE` to a file containing one of those values. A missing, unreadable, or blank cookie file fails closed; it does not fall back to another source.

Never commit or print session cookies.

## Models

The provider is written for Pro or Max accounts. Free or unauthenticated sessions fail closed during catalogue discovery.

The always-available `auto` model maps to upstream `pplx_pro`. Dynamic discovery uses the authenticated native `config_schema: "v2"` catalogue and exposes every eligible `search`-mode picker slot available to the account tier, including both `non_reasoning_model` and `reasoning_model` entries. Non-search modes and Pi-facing reasoning controls are not advertised or forwarded; selecting a reasoning variant sends that upstream thinking model preference. If a reasoning control is set, use default/off reasoning and pick a `*thinking` model ID instead. Models advertise `input: ["text", "image"]`.

Select a model with `/model`, or use:

```bash
pi --provider perplexity --model auto --print 'Hello'
```

## Request contract

- Requests go to `https://www.perplexity.ai/rest/sse/perplexity_ask` using the native `query_str` and `params` envelope.
- v3 reuses one Perplexity thread per Pi session: the first turn stores the thread root `backend_uuid` in `perplexity-threads.json` (mode `0o600`, keyed by a hash of the account cookie and the Pi session id, no prompt content), and follow-ups send it as `last_backend_uuid` with only the new query (system instructions are still sent; history is held by the thread). Sessions without an id stay stateless. A stale-thread HTTP error (400/404/410/422) retries once as a fresh thread with full history. `/perplexity-clear` forgets the current session's mapping. `/perplexity-clear-chats` previews (and with `--confirm`, deletes) only the threads tracked in `perplexity-threads.json` for the current account, via `DELETE /rest/thread/delete_thread_by_entry_uuid`.
- Actual tools, tool results, reasoning controls, and unsupported non-text history are rejected. Tool declaration metadata alone does not break an ordinary text turn. Stored credentials are written atomically to `auth.json` with mode `0o600` and preserve other providers; malformed `auth.json` fails closed.
- Image uploads (v2): Pi image blocks in the latest user message are uploaded through the two-step presigned flow (`POST /rest/uploads/create_upload_url` then a multipart POST to the presigned storage URL, with presigned fields before the `file` part), and the resulting URLs are sent in `params.attachments`. Supported image types are PNG, JPEG, GIF, and WebP (max 4 per turn, 5 MiB each, 20 MiB total decoded). The session cookie is never sent to the storage host, and storage URLs must be HTTPS on the allowlisted upload host. Images in earlier turns are rejected explicitly rather than silently dropped or re-uploaded. If any upload fails, the turn fails without calling `perplexity_ask`. Pi has no non-image file content block, so arbitrary file uploads remain unsupported.
- Cookie-bearing requests use the exact Perplexity HTTPS origin (loopback HTTP is only for isolated test doubles), reject redirects, and validate response content types before reading bodies.
- Errors are fixed and sanitized; upstream response bodies and cookie values are not included in errors.

## Offline tests

```bash
npm test
# or:
npm run test:pi
```

The tests use fake network implementations and offline fixtures. They do not contact Perplexity. Host loader checks and live smoke tests are separate acceptance steps and must be run explicitly.
