# Changelog

All notable changes to the Orbit extension will be documented in this file.

## [1.2.1] - 2026-12-31

### Fixed
- **False-Positive `js_challenge` Detection**: Normal logged-in Reddit HTML pages now include `shreddit_js_challenge_referrer_telemetry` in inline scripts, causing valid search results and shreddit comment partials to be rejected and fall through to Arctic Shift (`HTTP 500: Technical difficulties`). Challenge detection now only triggers on small pages missing expected content markers (`is-search-results-page`, `<shreddit-comment`).
- **YouTube `/submit.json` Support**: Enabled `/submit.json` as the primary structured lookup for YouTube URLs as well as regular webpages (since `/search.json` returns HTTP `403` even when signed in).
- **Error Aggregation**: Background worker now reports all unique provider failure reasons instead of overwriting earlier Reddit errors with the last fallback error.
- **Timeouts, Retries & Circuit Breaker**: Added `AbortController` timeouts (`12s` default, `10s` archive), transient `5xx` retries and a `60s` circuit breaker for Arctic Shift outages, a bounded TTL post cache (`200` entries), and the `updateSidePanel` runtime message handler.

## [1.2.0] - 2026-12-07

### Fixed
- **Reddit Unauthenticated `.json` Blocking**: Added live Reddit HTML search parsing (`www.reddit.com/search/`) and Reddit shreddit HTML comment fallback (`/svc/shreddit/comments/...`) alongside Arctic Shift archive fallbacks (`/api/posts/search`, `/api/comments/tree`, `/api/comments/ids`) when Reddit returns 403 or login redirects on `.json` endpoints.
- **False "No posts found" on API Failures**: Background post lookup now propagates errors when all upstream sources fail instead of silently returning `posts: []`.
- **YouTube Video ID Parsing**: Fixed `parseTargetUrl` to extract video IDs cleanly across multi-parameter URLs (`&list=...&index=...`), `v=` in non-first query positions, `youtu.be/`, `m.youtube.com`, `/shorts/`, `/live/`, and `/embed/`.
- **Rate Limiting & Caching**: Added a paced Arctic Shift request queue with retry/backoff, 2-minute post result caching with in-flight deduplication, 60-second `modhash` caching, and skipped archive lookups during background icon badge checks.
- **Stale User-Agent Rule Removal**: Removed the legacy `declarativeNetRequest` `Orbit/1.0` `User-Agent` override rule that could trigger Reddit network security blocks.

## [1.1.0] - 2026-07-22

### Fixed
- **Reddit API HTML Error Parsing**: Added `safeFetchJson` helper in background service worker to detect HTTP status codes and HTML error responses (403/429), preventing unhandled `SyntaxError: Unexpected token '<', "<body clas"... is not valid JSON` crashes.
- **Comment Endpoint Normalization**: Properly formatted comment lookup URLs to include the `.json` extension and `raw_json=1` parameter before query strings, resolving 403 Forbidden errors when loading post comments.
- **Session Credentials & Headers**: Enabled `credentials: 'include'` for background fetch requests and added `declarativeNetRequest` permission with a custom `User-Agent` rule to ensure compatibility with Reddit network security policies.
- **Options & UI Component Mount Target**: Resolved blank/empty options modal by fixing DOM root selector in `options.tsx`, `popup.tsx`, and `sidePanel.tsx` to match `public/options.html` container layout.

### Added
- Multi-domain fallback logic (`www.reddit.com` -> `old.reddit.com` -> `api.reddit.com`).
- User-friendly error messaging for rate-limited or blocked network requests.
