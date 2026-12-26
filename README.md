# pi-perplexity-provider

A native [Pi](https://pi.dev) provider extension for [Perplexity](https://www.perplexity.ai). It talks directly to `www.perplexity.ai` from inside Pi — no local proxy, no proxy API key, no separate service to run.

It uses your Perplexity **Pro or Max** session cookie, discovers the models your account can actually use, and streams answers back into Pi. One Perplexity thread is reused per Pi session, so follow-ups keep server-side context instead of replaying the whole transcript.

## Install

```bash
# From npm (once published)
pi install npm:pi-perplexity-provider

# From git
pi install git:github.com/pseudobacon/pi-perplexity-provider@v0.1.0

# From a local checkout
pi install ./pi-perplexity-provider
```

Pi-Bolt uses the same commands (`pi-bolt install …`). Only install extensions from sources you trust — extensions run code inside your Pi session.

Then select the provider:

```bash
pi --provider perplexity --model auto --print 'Hello'
```

## Authenticate

The provider needs a Perplexity session cookie. Stored credentials take precedence over environment variables.

- Run `/perplexity-login` and paste a session cookie, cookie header, or raw `__Secure-next-auth.session-token` value. `/perplexity-config` shows the effective source and can set a cookie-file path or clear the stored credential.
- Or set `PPLX_COOKIE` to a session cookie, cookie header, JSON cookie map, or raw session token.
- Or set `PPLX_COOKIE_FILE` to a file containing one of those values. A missing, unreadable, or blank cookie file fails closed instead of falling back to another source.

Never commit or print session cookies.

## What you get

- **Dynamic model discovery** — every eligible `search`-mode model slot from the authenticated catalogue for your account tier, including both non-reasoning and reasoning (`*thinking`) variants. The always-available `auto` model maps to upstream `pplx_pro`.
- **Thread reuse** — the first turn stores a thread root locally (mode `0o600`, keyed by a hash of the account cookie and Pi session id, no prompt content); follow-ups send only the new query with `last_backend_uuid`. Sessions without an id stay stateless, and a stale-thread error retries once as a fresh thread with full history.
- **Image uploads** — PNG, JPEG, GIF, and WebP images in the latest user message are uploaded through Perplexity's presigned flow and attached to the ask. Max 4 per turn, 5 MiB each, 20 MiB total decoded.
- **Incognito mode** — `PPLX_INCOGNITO=1` or `/perplexity-incognito on` sends `is_incognito` and skips thread reuse/persistence.
- **Quota display** — `/perplexity-quota` shows your subscription tier and remaining query budget from `GET /rest/rate-limit` (the endpoint does not report a reset window).
- **Thread management** — `/perplexity-clear` forgets the current session's thread; `/perplexity-clear-chats` previews (and with `--confirm`, deletes) tracked threads for the account; `/perplexity-clear-all` does the same for all unpinned threads in the recent sidebar list.
- **Local usage estimates** — Perplexity's stream reports no usage, so input/output token counts are deterministic local estimates of the wire-sent query and assembled answer. Cache fields and costs stay zero; nothing is invented.

## Commands

| Command | What it does |
|---|---|
| `/perplexity-login` | Store a session cookie |
| `/perplexity-config` | Show effective credential source; set cookie-file path or clear |
| `/perplexity-quota` | Show subscription tier and remaining queries |
| `/perplexity-incognito [on\|off\|status]` | Toggle incognito mode for this session |
| `/perplexity-clear` | Forget the current session's Perplexity thread |
| `/perplexity-clear-chats [--confirm]` | Preview/delete tracked threads for this account |
| `/perplexity-clear-all [--confirm]` | Preview/delete all unpinned threads in the recent sidebar list |

## Limitations

- **Pro/Max only.** Free-tier catalogue support is not implemented; free or unauthenticated sessions fail closed during discovery.
- **No tool calling.** Perplexity's ask endpoint has no tool protocol, so actual tool calls/results are rejected. Tool declaration metadata alone does not break ordinary text turns.
- **No reasoning controls.** Pick a `*thinking` model ID instead of setting a reasoning level; reasoning controls are rejected with guidance.
- **Latest-turn images only.** Images in earlier turns are handled only when a thread is reused (they were already uploaded in their own turn). Stateless replay of earlier images is rejected explicitly.
- **No thinking display.** A live probe of a `*_thinking` model showed the stream carries only `ask_text` blocks — no reasoning content is exposed upstream, so there is nothing to display.

## Security

- Cookie-bearing requests are pinned to the exact Perplexity HTTPS origin, use `redirect: "manual"`, and validate response content types before reading bodies.
- Stored credentials are written atomically to `auth.json` with mode `0o600`, preserving other providers.
- Errors are fixed and sanitized: upstream bodies, headers, and cookie values are never included in error messages.
- Uploads never send the session cookie to the storage host, and storage URLs must be HTTPS on the allowlisted upload host.

## Development

```bash
npm test
```

Tests use fake network implementations and offline fixtures — they never contact Perplexity. Host loader checks and live smoke tests are separate, explicit steps.

See [`extensions/pi/README.md`](extensions/pi/README.md) for the full request contract and implementation notes.

## License

MIT — see [LICENSE](LICENSE).
