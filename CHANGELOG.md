# Changelog

## 0.1.0 - 2026-12-26

- Native Pi provider for Perplexity: direct authenticated requests to `https://www.perplexity.ai/rest/sse/perplexity_ask`, dynamic Pro/Max model discovery from the `config/v2` catalogue.
- One Perplexity thread reused per Pi session, with stateless fallback and stale-thread retry.
- Latest-turn image uploads (PNG, JPEG, GIF, WebP) via the presigned flow.
- Commands: `/perplexity-login`, `/perplexity-config`, `/perplexity-quota`, `/perplexity-incognito`, `/perplexity-clear`, `/perplexity-clear-chats`, `/perplexity-clear-all`.
- Incognito mode (`PPLX_INCOGNITO`), local token usage estimates, and forward-compatible quota reset reporting.
