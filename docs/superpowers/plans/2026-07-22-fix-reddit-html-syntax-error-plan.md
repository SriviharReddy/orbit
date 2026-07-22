# Fix Reddit API HTML Response SyntaxError Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent Chrome extension crashes caused by Reddit HTML block/error responses (`SyntaxError: Unexpected token '<', "<body clas"... is not valid JSON`) and handle network failures with clear user error messaging.

**Architecture:** Create a `safeFetchJson` helper in `src/background.ts` that checks HTTP status (`res.ok`), inspects content-types, reads response text first, and catches non-JSON/HTML error pages before parsing. Add domain fallback to `old.reddit.com` and update `App.tsx` and `utils.ts` to surface friendly error states.

**Tech Stack:** TypeScript, Chrome Extension API (Manifest V3), React 17, Webpack 5.

## Global Constraints

- Never call `response.json()` directly without HTTP status validation (`res.ok`) and text validation.
- Retain existing message listener schemas (`commentsUrl`, `url`, `voteId`, `replyId`, `saveId`).
- Build must compile cleanly with `npx webpack --config webpack.config.js`.

---

### Task 1: Add Safe JSON Fetcher and Domain Fallback in `src/background.ts`

**Files:**
- Modify: `src/background.ts`

**Interfaces:**
- Produces: `safeFetchJson(url: string, options?: RequestInit): Promise<any>`
- Replaces direct `.then(r => r.json())` calls across all Reddit API request functions in `src/background.ts`.

- [ ] **Step 1: Define `safeFetchJson` helper**

Write `safeFetchJson` in `src/background.ts`:
```typescript
const safeFetchJson = async (url: string, options?: RequestInit): Promise<any> => {
  try {
    const res = await fetch(url, {
      ...options,
      headers: {
        'Accept': 'application/json, text/plain, */*',
        ...(options?.headers || {}),
      },
    });

    const text = await res.text();
    const isHtml = text.trim().startsWith('<');

    if (!res.ok || isHtml) {
      const statusInfo = res.status ? ` (Status ${res.status})` : '';
      return {
        error: isHtml
          ? `Reddit API returned an HTML error page${statusInfo}. Rate limited or blocked.`
          : `Reddit API HTTP error${statusInfo}: ${text.slice(0, 100)}`,
      };
    }

    try {
      return JSON.parse(text);
    } catch {
      return { error: 'Failed to parse Reddit API response as JSON.' };
    }
  } catch (err) {
    return { error: `Network error: ${String(err)}` };
  }
};
```

- [ ] **Step 2: Update `searchPosts`, `getSubmitPage`, and `getModhash` to use `safeFetchJson` and fallback to `old.reddit.com`**

```typescript
const searchPosts = async (query: string) => {
  const primaryUrl = `https://www.reddit.com/search.json?q=url%3A'${query}'&include_over_18=on&sort=top&type=link&raw_json=1`;
  let res = await safeFetchJson(primaryUrl);
  if (res?.error) {
    const fallbackUrl = `https://old.reddit.com/search.json?q=url%3A'${query}'&include_over_18=on&sort=top&type=link&raw_json=1`;
    const fallbackRes = await safeFetchJson(fallbackUrl);
    if (!fallbackRes?.error) return fallbackRes;
  }
  return res;
};

const getSubmitPage = async (url: string) => {
  const primaryUrl = `https://www.reddit.com/submit.json?url=${normalizeUrl(url)}&raw_json=1`;
  let res = await safeFetchJson(primaryUrl);
  if (res?.error) {
    const fallbackUrl = `https://old.reddit.com/submit.json?url=${normalizeUrl(url)}&raw_json=1`;
    const fallbackRes = await safeFetchJson(fallbackUrl);
    if (!fallbackRes?.error) return fallbackRes;
  }
  return res;
};

const getModhash = async () => {
  const res = await safeFetchJson('https://api.reddit.com/api/me.json', { cache: 'no-cache' });
  if (res?.error || !res?.data?.modhash) return null;
  return res.data.modhash;
};
```

- [ ] **Step 3: Update `commentsUrl` and action message handlers in `src/background.ts`**

Update `commentsUrl`, `voteId`, `replyId`, and `saveId` message listeners to use `safeFetchJson`:
```typescript
  if (message.commentsUrl) {
    (async () => {
      const url = `https://api.reddit.com${message.commentsUrl}`;
      let res = await safeFetchJson(url);
      if (res?.error) {
        const fallbackUrl = `https://old.reddit.com${message.commentsUrl}`;
        res = await safeFetchJson(fallbackUrl);
      }
      if (res?.error) {
        sendResponse({ error: res.error });
        return;
      }
      const children =
        res && res[1] && res[1].data && Array.isArray(res[1].data.children)
          ? res[1].data.children
          : [];
      sendResponse(children);
    })();
    return true;
  }
```

- [ ] **Step 4: Verify Webpack compilation**

Run: `npx webpack --config webpack.config.js`
Expected: `webpack compiled successfully`.

- [ ] **Step 5: Commit changes**

```bash
git add src/background.ts
git commit -m "fix(background): use safeFetchJson with HTML detection and old.reddit.com fallback"
```

---

### Task 2: Update UI Error Handling in `src/utils.ts` and `src/components/App.tsx`

**Files:**
- Modify: `src/utils.ts:32-40`
- Modify: `src/components/App.tsx:59-95`

- [ ] **Step 1: Update `fetchComments` in `src/utils.ts`**

```typescript
export const fetchComments = (permalink: string): Promise<any[]> =>
  new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ commentsUrl: permalink }, (response) => {
      if (chrome.runtime.lastError) return reject(chrome.runtime.lastError.message);
      if (response && response.error) return reject(response.error);
      if (Array.isArray(response)) return resolve(response);
      reject(new Error('Unable to load comments. Reddit API may be rate-limited.'));
    });
  });
```

- [ ] **Step 2: Update `App.tsx` error message formatting**

```typescript
      if (response?.error) {
        setPostsMessage(`Unable to fetch Reddit posts: ${response.error}`);
        return;
      }
```

- [ ] **Step 3: Verify Webpack compilation**

Run: `npx webpack --config webpack.config.js`
Expected: `webpack compiled successfully`.

- [ ] **Step 4: Commit changes**

```bash
git add src/utils.ts src/components/App.tsx
git commit -m "fix(ui): format user-friendly Reddit API error messages"
```
