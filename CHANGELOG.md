# Changelog

## 0.1.2 - 2026-12-26

- Strip the system prompt from single-turn and continuation queries instead of prefacing it; `instructions` are now only sent in the multi-turn stateless envelope fallback. Thread continuations no longer leak the harness prompt into Perplexity's UI.

## 0.1.1 - 2026-12-26

- Fix thread reuse: side-channel calls sharing a Pi `sessionId` with a short synthesized context (e.g. advisor consultations) no longer overwrite the session's thread root or message count.
- Single-turn requests now send a plain query with the system prompt folded in as a natural preface instead of the JSON envelope, so first turns read as natural language in Perplexity's UI. The JSON envelope is reserved for multi-turn stateless fallbacks.

## 0.1.0 - 2026-12-26

- Native Pi provider for Perplexity: direct authenticated requests to `https://www.perplexity.ai/rest/sse/perplexity_ask`, dynamic Pro/Max model discovery from the `config/v2` catalogue.
- One Perplexity thread reused per Pi session, with stateless fallback and stale-thread retry.
- Latest-turn image uploads (PNG, JPEG, GIF, WebP) via the presigned flow.
- Commands: `/perplexity-login`, `/perplexity-config`, `/perplexity-quota`, `/perplexity-incognito`, `/perplexity-clear`, `/perplexity-clear-chats`, `/perplexity-clear-all`.
- Incognito mode (`PPLX_INCOGNITO`), local token usage estimates, and forward-compatible quota reset reporting.
