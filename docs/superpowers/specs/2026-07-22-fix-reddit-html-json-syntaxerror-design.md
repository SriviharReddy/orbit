# Technical Design: Fixing Reddit API HTML Response SyntaxError in Orbit Extension

## Overview
When Reddit rate-limits, blocks, or redirects unauthenticated API requests (e.g. `api.reddit.com`, `www.reddit.com/search.json`), it returns an HTTP status 403/429/302 error page formatted as HTML (`<body class="...">...` or `<!DOCTYPE html>...`).
Because Orbit's background script (`src/background.ts`) blindly invokes `response.json()` on every fetch response, JavaScript's JSON parser throws `SyntaxError: Unexpected token '<', "<body clas"... is not valid JSON`.

This design introduces a resilient `fetchJson` helper with HTML detection, HTTP status validation, fallback endpoint querying (`old.reddit.com`), and clear user-facing error reporting.

## Proposed Changes

### Background Script (`src/background.ts`)

1. **Implement `fetchJson(url: string, options?: RequestInit)` Helper**:
   - Add default headers `Accept: 'application/json, text/plain, */*'`.
   - Read response text via `res.text()` first.
   - Check `res.ok` (HTTP status range 200–299). If false, format a descriptive error containing status code.
   - Test if text starts with `<` or fails `JSON.parse()`.
   - Return `{ ok: true, data: parsedJSON }` or `{ ok: false, error: 'Descriptive error message' }`.

2. **Endpoint Fallback Strategy**:
   - For `searchPosts` and `getSubmitPage`, if primary request to `www.reddit.com` fails with HTTP 429/403/block, attempt fallback fetch from `old.reddit.com`.

3. **Update API Handlers**:
   - Replace raw `.then(r => r.json())` in `searchPosts`, `getSubmitPage`, `getModhash`, `commentsUrl`, and API action handlers (`vote`, `reply`, `save`) with `fetchJson`.

### Frontend Components (`src/components/App.tsx`, `src/utils.ts`)

1. **User-Friendly Error Formatting**:
   - When background script returns an error response, format the error in `App.tsx` and `fetchComments` into clear user guidance instead of raw `SyntaxError` strings.

## Verification Plan

### Automated Build Verification
- Execute `npm run build` to verify TypeScript compilation and bundle generation.

### Manual Verification
- Test background script behavior when receiving non-JSON/HTML mock responses.
- Verify error states render cleanly in Orbit UI without JSON syntax errors.
