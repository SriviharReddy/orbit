// Background service worker — handles post lookups, comments, icon updates, voting, replying, and saving

interface TargetUrlInfo {
  valid: boolean;
  isYouTube?: boolean;
  videoId?: string | null;
  cleanUrl?: string;
  fullUrlWithoutHash?: string;
  hasQuery?: boolean;
}

interface NormalizedPost {
  id: string;
  name: string;
  title: string;
  author: string;
  subreddit: string;
  created_utc: number;
  score: number;
  num_comments: number;
  permalink: string;
  url: string;
  likes: boolean | null;
  saved: boolean;
}

interface FindPostsResult {
  posts: NormalizedPost[];
  error: string | null;
}

interface SourceResult<T> {
  ok: boolean;
  data?: T[];
  posts?: NormalizedPost[];
  status?: number;
  error?: string;
}

const ARCTIC_SHIFT_BASE = 'https://arctic-shift.photon-reddit.com/api';
const POST_CACHE_TTL_MS = 2 * 60 * 1000;
const POST_CACHE_MAX_SIZE = 200;
const MODHASH_CACHE_TTL_MS = 60 * 1000;
const ARCTIC_SHIFT_MIN_GAP_MS = 1200;
const ARCHIVE_COOLDOWN_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 12_000;
const ARCHIVE_TIMEOUT_MS = 10_000;

const postCache = new Map<string, { posts: NormalizedPost[]; ts: number }>();
const inFlightPosts = new Map<string, Promise<FindPostsResult>>();

let modhashCache: { value: string | null; ts: number; fetched: boolean } = {
  value: null,
  ts: 0,
  fetched: false,
};
let arcticShiftQueue: Promise<unknown> = Promise.resolve();
let lastArcticShiftAt = 0;
let archiveCooldownUntil = 0;
let archiveCooldownReason = '';

// ---------------------------------------------------------------------------
// Storage & formatting utilities
// ---------------------------------------------------------------------------

const getStorage = (key: string): Promise<any> =>
  new Promise((resolve) => {
    chrome.storage.local.get([key], (result) => resolve(result?.[key]));
  });

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const decodeHtmlEntities = (str: string): string => {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&quot;|&#34;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
};

const escapeHtml = (str: string): string =>
  String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const markdownToHtml = (md: string): string => {
  if (!md || typeof md !== 'string') return '';
  const normalized = md.replace(/\r\n?/g, '\n');

  const codeBlocks: string[] = [];
  const withPlaceholders = normalized.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code: string) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  const formatInline = (text: string): string => {
    const inlineCodes: string[] = [];
    let s = text.replace(/`([^`\n]+)`/g, (_, code: string) => {
      const idx = inlineCodes.length;
      inlineCodes.push(`<code>${escapeHtml(code)}</code>`);
      return `\u0000INLINECODE_${idx}\u0000`;
    });

    s = escapeHtml(s)
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]+)\)/g, (_, label: string, href: string) => {
        const safeHref = href.replace(/"/g, '&quot;');
        return `<a href="${safeHref}" target="_blank" rel="noreferrer">${label}</a>`;
      })
      .replace(/\*\*\*([\s\S]+?)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*([^\n*][\s\S]*?)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^\n_][\s\S]*?)__/g, '<strong>$1</strong>')
      .replace(/\*([^\n*]+?)\*/g, '<em>$1</em>')
      .replace(/~~([^\n~]+?)~~/g, '<del>$1</del>')
      .replace(/(^|[\s(>])(https?:\/\/[^\s<)]+)/g, (_m, prefix: string, url: string) => {
        const cleanUrl = url.replace(/[.,!?;:]+$/, '');
        const trailing = url.slice(cleanUrl.length);
        return `${prefix}<a href="${cleanUrl}" target="_blank" rel="noreferrer">${cleanUrl}</a>${trailing}`;
      })
      .replace(/\u0000INLINECODE_(\d+)\u0000/g, (_, idx: string) => inlineCodes[Number(idx)] || '');

    return s;
  };

  const htmlBlocks = withPlaceholders
    .split(/\n{2,}/)
    .map((rawBlock) => {
      const block = rawBlock.trim();
      if (!block) return '';
      if (/^\u0000CODEBLOCK_\d+\u0000$/.test(block)) {
        return codeBlocks[Number(block.slice(11, -1))] || '';
      }

      const lines = block.split('\n');
      if (lines.every((line) => /^&gt;\s?|^>\s?/.test(line.trim()))) {
        const inner = lines.map((line) => formatInline(line.replace(/^\s*>\s?/, ''))).join('<br/>');
        return `<blockquote><p>${inner}</p></blockquote>`;
      }

      if (lines.every((line) => /^\s*[-*+]\s+/.test(line))) {
        const items = lines
          .map((line) => `<li>${formatInline(line.replace(/^\s*[-*+]\s+/, ''))}</li>`)
          .join('');
        return `<ul>${items}</ul>`;
      }

      if (lines.every((line) => /^\s*\d+\.\s+/.test(line))) {
        const items = lines
          .map((line) => `<li>${formatInline(line.replace(/^\s*\d+\.\s+/, ''))}</li>`)
          .join('');
        return `<ol>${items}</ol>`;
      }

      const headingMatch = block.match(/^(#{1,3})\s+([\s\S]+)$/);
      if (headingMatch && lines.length === 1) {
        const level = headingMatch[1].length;
        return `<h${level}>${formatInline(headingMatch[2])}</h${level}>`;
      }

      return `<p>${lines.map(formatInline).join('<br/>')}</p>`;
    })
    .filter(Boolean);

  return `<div class="md">${htmlBlocks.join('')}</div>`;
};

// ---------------------------------------------------------------------------
// URL parsing & matching
// ---------------------------------------------------------------------------

const normalizeUrl = (raw: string): string => {
  if (!raw || typeof raw !== 'string') return '';
  const noHash = raw.split('#')[0];
  const trimmed = noHash.endsWith('/') ? noHash.slice(0, -1) : noHash;
  return trimmed.replace(/(^\w+:|^)\/\//, '');
};

const YOUTUBE_ID_RE = /^[a-zA-Z0-9_-]{6,20}$/;

const parseTargetUrl = (rawUrl: string): TargetUrlInfo => {
  if (!rawUrl || typeof rawUrl !== 'string') return { valid: false };

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false };
  }

  const host = parsed.hostname.toLowerCase();
  let videoId: string | null = null;

  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const seg = parsed.pathname.split('/').filter(Boolean)[0];
    if (seg && YOUTUBE_ID_RE.test(seg)) videoId = seg;
  } else if (
    host === 'youtube.com' ||
    host.endsWith('.youtube.com') ||
    host === 'youtube-nocookie.com' ||
    host.endsWith('.youtube-nocookie.com')
  ) {
    if (parsed.pathname === '/watch' || parsed.pathname === '/watch/') {
      const vParam = parsed.searchParams.get('v');
      if (vParam && YOUTUBE_ID_RE.test(vParam)) videoId = vParam;
    } else {
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (
        parts.length >= 2 &&
        ['shorts', 'live', 'embed', 'v'].includes(parts[0]) &&
        YOUTUBE_ID_RE.test(parts[1])
      ) {
        videoId = parts[1];
      }
    }
  }

  const noHash = rawUrl.split('#')[0];
  const fullUrlWithoutHash = noHash.endsWith('/') ? noHash.slice(0, -1) : noHash;

  return {
    valid: true,
    isYouTube: Boolean(videoId),
    videoId,
    cleanUrl: normalizeUrl(rawUrl),
    fullUrlWithoutHash,
    hasQuery: Boolean(parsed.search && parsed.search !== '?'),
  };
};

const urlMatchesTarget = (postUrl: string, targetInfo: TargetUrlInfo): boolean => {
  if (targetInfo.isYouTube) {
    if (!postUrl) return true;
    const parsed = parseTargetUrl(postUrl);
    return !parsed.valid || !parsed.isYouTube || parsed.videoId === targetInfo.videoId;
  }
  if (!postUrl || !targetInfo.cleanUrl) return false;
  const normPost = normalizeUrl(postUrl);
  return (
    normPost === targetInfo.cleanUrl ||
    (!targetInfo.hasQuery && normPost.split('?')[0] === targetInfo.cleanUrl)
  );
};

// ---------------------------------------------------------------------------
// Bounded TTL cache
// ---------------------------------------------------------------------------

const cacheGet = (key: string): NormalizedPost[] | null => {
  const entry = postCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts >= POST_CACHE_TTL_MS) {
    postCache.delete(key);
    return null;
  }
  return entry.posts;
};

const cacheSet = (key: string, posts: NormalizedPost[]): void => {
  postCache.delete(key);
  postCache.set(key, { posts, ts: Date.now() });
  if (postCache.size > POST_CACHE_MAX_SIZE) {
    const oldestKey = postCache.keys().next().value;
    if (oldestKey !== undefined) postCache.delete(oldestKey);
  }
};

// ---------------------------------------------------------------------------
// HTTP helpers, challenge detection & error aggregation
// ---------------------------------------------------------------------------

const fetchWithTimeout = async (
  url: string,
  options: RequestInit = {},
  timeoutMs = FETCH_TIMEOUT_MS
): Promise<Response> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

const formatErrors = (errors: string[]): string => {
  const unique: string[] = [];
  for (const msg of errors) {
    if (msg && !unique.includes(msg)) unique.push(msg);
  }
  return unique.join(' | ') || 'No data sources responded.';
};

const isBlockedPage = (html: string): boolean =>
  Boolean(html && html.includes('blocked by network security'));

const isJsChallengePage = (html: string): boolean => {
  if (!html) return false;
  // Normal Reddit HTML pages include "shreddit_js_challenge_referrer_telemetry" in inline scripts.
  // An actual challenge interstitial is small and lacks real page markers.
  return (
    html.length < 50_000 &&
    html.includes('js_challenge') &&
    !html.includes('is-search-results-page') &&
    !html.includes('<shreddit-comment ')
  );
};

const safeFetchJson = async (url: string, options?: RequestInit): Promise<any> => {
  try {
    const res = await fetchWithTimeout(url, {
      credentials: 'include',
      ...options,
      headers: {
        Accept: 'application/json, text/plain, */*',
        ...(options?.headers || {}),
      },
    });
    if (res.url && res.url.includes('/login')) {
      return {
        error: `Reddit redirected to login (HTTP ${res.status || 200}). Sign in to reddit.com in this browser.`,
      };
    }
    const text = await res.text();
    const isHtml = text.trimStart().startsWith('<');
    if (!res.ok || isHtml) {
      const statusLabel = res.status ? `HTTP ${res.status}` : 'error';
      return {
        error: isHtml
          ? `Reddit JSON API blocked or rate-limited (${statusLabel}).`
          : `Reddit JSON API error (${statusLabel}): ${text.slice(0, 120)}`,
      };
    }
    try {
      return JSON.parse(text);
    } catch {
      return { error: 'Failed to parse Reddit JSON response.' };
    }
  } catch (err: any) {
    const reason = err?.name === 'AbortError' ? 'request timed out' : String(err);
    return { error: `Reddit network error: ${reason}` };
  }
};

const scheduleArcticShift = <T>(task: () => Promise<T>): Promise<T> => {
  const run = arcticShiftQueue.then(async () => {
    const waitMs = Math.max(0, lastArcticShiftAt + ARCTIC_SHIFT_MIN_GAP_MS - Date.now());
    if (waitMs > 0) await sleep(waitMs);
    lastArcticShiftAt = Date.now();
    return task();
  });
  arcticShiftQueue = run.catch(() => {});
  return run;
};

const fetchArcticShiftJson = async (url: string, retries = 1): Promise<SourceResult<any>> => {
  if (Date.now() < archiveCooldownUntil) {
    const secs = Math.ceil((archiveCooldownUntil - Date.now()) / 1000);
    return {
      ok: false,
      status: 503,
      error: `Archive API temporarily paused after error (${archiveCooldownReason}). Retrying in ~${secs}s.`,
    };
  }

  return scheduleArcticShift(async () => {
    if (Date.now() < archiveCooldownUntil) {
      const secs = Math.ceil((archiveCooldownUntil - Date.now()) / 1000);
      return {
        ok: false,
        status: 503,
        error: `Archive API temporarily paused after error (${archiveCooldownReason}). Retrying in ~${secs}s.`,
      };
    }

    let lastStatus = 0;
    let lastError = 'Archive API request failed.';

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetchWithTimeout(url, {}, ARCHIVE_TIMEOUT_MS);
        lastStatus = res.status;

        let json: any = null;
        try {
          json = await res.json();
        } catch {
          json = null;
        }

        if (res.ok && json && Array.isArray(json.data)) {
          archiveCooldownUntil = 0;
          archiveCooldownReason = '';
          return { ok: true, data: json.data };
        }

        const apiMessage =
          (json && typeof json.error === 'string' && json.error.trim()) || `HTTP ${res.status}`;
        lastError = `Archive API error (HTTP ${res.status}: ${apiMessage})`;

        const isRetryable =
          res.status === 422 ||
          res.status === 429 ||
          (res.status >= 500 && res.status <= 504);

        if (isRetryable && attempt < retries) {
          await sleep(1500 * (attempt + 1));
          lastArcticShiftAt = Date.now();
          continue;
        }

        if (res.status >= 500 && res.status <= 504) {
          archiveCooldownUntil = Date.now() + ARCHIVE_COOLDOWN_MS;
          archiveCooldownReason = `HTTP ${res.status}: ${apiMessage}`;
        }

        return { ok: false, status: res.status, error: lastError };
      } catch (err: any) {
        lastStatus = 0;
        const reason = err?.name === 'AbortError' ? 'request timed out' : String(err);
        lastError = `Archive API error: ${reason}`;
        if (attempt < retries) {
          await sleep(1500 * (attempt + 1));
          lastArcticShiftAt = Date.now();
          continue;
        }
        return { ok: false, status: lastStatus, error: lastError };
      }
    }

    return { ok: false, status: lastStatus, error: lastError };
  });
};

// ---------------------------------------------------------------------------
// Post search providers
// ---------------------------------------------------------------------------

const fetchRedditSearchJson = async (
  targetInfo: TargetUrlInfo,
  queryTerm: string
): Promise<SourceResult<NormalizedPost>> => {
  const results: any[] = [];
  const errors: string[] = [];

  // /submit.json works for both regular URLs and YouTube URLs when logged in
  const submitCandidates: string[] = [];
  if (targetInfo.isYouTube && targetInfo.videoId) {
    submitCandidates.push(`https://www.youtube.com/watch?v=${targetInfo.videoId}`);
  } else if (targetInfo.cleanUrl) {
    submitCandidates.push(targetInfo.cleanUrl);
  }

  for (const submitTarget of submitCandidates) {
    const submitUrl = `https://www.reddit.com/submit.json?url=${encodeURIComponent(submitTarget)}&raw_json=1`;
    const submitData = await safeFetchJson(submitUrl);
    if (submitData && !submitData.error && submitData.kind === 'Listing') {
      results.push(submitData);
    } else if (submitData?.error) {
      errors.push(submitData.error);
    }
  }

  if (results.length === 0) {
    const searchUrl = `https://www.reddit.com/search.json?q=url%3A'${encodeURIComponent(queryTerm)}'&include_over_18=on&sort=top&type=link&raw_json=1`;
    const searchData = await safeFetchJson(searchUrl);
    if (searchData && !searchData.error && searchData.kind === 'Listing') {
      results.push(searchData);
    } else if (searchData?.error) {
      errors.push(searchData.error);
    }
  }

  if (results.length === 0) {
    return { ok: false, posts: [], error: errors[0] || 'Reddit JSON search unavailable.' };
  }

  const posts: NormalizedPost[] = results
    .flatMap((listing) =>
      listing.data && Array.isArray(listing.data.children) ? listing.data.children : []
    )
    .map((child: any) => child?.data)
    .filter(Boolean);

  return { ok: true, posts };
};

const parseRedditSearchHtml = (html: string, fallbackUrl: string): NormalizedPost[] => {
  const chunks = html.split('data-testid="search-post-unit"');
  if (chunks.length <= 1) return [];

  const posts: NormalizedPost[] = [];
  for (let i = 1; i < chunks.length; i++) {
    const unit = chunks[i];

    let ctx: any = null;
    const ctxMatch = unit.match(/data-faceplate-tracking-context="([^"]+)"/);
    if (ctxMatch) {
      try {
        ctx = JSON.parse(decodeHtmlEntities(ctxMatch[1]));
      } catch {
        ctx = null;
      }
    }

    const hrefMatch =
      unit.match(/data-testid="post-title"[^>]*href="([^"]+)"/) ||
      unit.match(/href="([^"]+)"[^>]*data-testid="post-title"/) ||
      unit.match(/data-testid="post-title-text"[^>]*href="([^"]+)"/) ||
      unit.match(/href="(\/(?:r|user|u)\/[^"]*\/comments\/[^"]+)"/);

    const permalink = hrefMatch ? decodeHtmlEntities(hrefMatch[1]) : '';
    const idFromLink = (permalink.match(/\/comments\/([a-z0-9]+)/i) || [])[1];
    const rawPostId = ctx?.post?.id ? String(ctx.post.id).replace(/^t3_/, '') : idFromLink;

    if (!rawPostId || !permalink) continue;

    let title = ctx?.post?.title ? String(ctx.post.title) : '';
    if (!title) {
      const titleTextMatch = unit.match(/data-testid="post-title-text"[^>]*>([\s\S]*?)<\/a>/);
      if (titleTextMatch) {
        title = decodeHtmlEntities(titleTextMatch[1].replace(/<[^>]+>/g, '').trim());
      }
    }

    let subreddit = ctx?.subreddit?.name ? String(ctx.subreddit.name) : '';
    if (!subreddit) {
      const subMatch = permalink.match(/^\/r\/([^/]+)\//) || permalink.match(/^\/user\/([^/]+)\//);
      subreddit = subMatch
        ? permalink.startsWith('/user/')
          ? `u_${subMatch[1]}`
          : subMatch[1]
        : 'reddit';
    }

    const author = ctx?.profile?.name ? String(ctx.profile.name) : '[deleted]';
    const tsMatch = unit.match(/<faceplate-timeago[^>]*\bts="([^"]+)"/);
    const parsedTime = tsMatch ? Date.parse(decodeHtmlEntities(tsMatch[1])) : NaN;
    const createdUtc = Number.isFinite(parsedTime)
      ? Math.floor(parsedTime / 1000)
      : Math.floor(Date.now() / 1000);

    let score = 0;
    let numComments = 0;
    const counterIdx = unit.indexOf('data-testid="search-counter-row"');
    const counterSlice = counterIdx !== -1 ? unit.slice(counterIdx, counterIdx + 500) : unit;
    const numMatches = [...counterSlice.matchAll(/<faceplate-number[^>]*\bnumber="(-?\d+)"/g)].map(
      (m) => Number(m[1])
    );
    if (numMatches.length >= 2) {
      score = numMatches[0];
      numComments = numMatches[1];
    } else if (numMatches.length === 1) {
      if (/comments/i.test(counterSlice)) numComments = numMatches[0];
      else score = numMatches[0];
    }

    posts.push({
      id: rawPostId,
      name: `t3_${rawPostId}`,
      title: escapeHtml(title),
      author,
      subreddit,
      created_utc: createdUtc,
      score,
      num_comments: numComments,
      permalink,
      url: fallbackUrl,
      likes: null,
      saved: false,
    });
  }

  return posts;
};

const fetchRedditSearchHtml = async (
  queryTerm: string,
  fallbackUrl: string
): Promise<SourceResult<NormalizedPost>> => {
  const searchUrl = `https://www.reddit.com/search/?q=url%3A'${encodeURIComponent(queryTerm)}'&type=link&sort=top&include_over_18=1`;
  try {
    const res = await fetchWithTimeout(searchUrl, {
      credentials: 'include',
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });
    const html = await res.text();

    if (res.ok && html.includes('is-search-results-page')) {
      return { ok: true, posts: parseRedditSearchHtml(html, fallbackUrl) };
    }
    if (isBlockedPage(html)) {
      return { ok: false, posts: [], error: 'Reddit search blocked by network security.' };
    }
    if (isJsChallengePage(html)) {
      return {
        ok: false,
        posts: [],
        error: 'Reddit search returned a browser JS challenge (sign in to reddit.com in this browser).',
      };
    }
    return {
      ok: false,
      posts: [],
      error: `Reddit HTML search unavailable (HTTP ${res.status || 0}).`,
    };
  } catch (err: any) {
    const reason = err?.name === 'AbortError' ? 'request timed out' : String(err);
    return { ok: false, posts: [], error: `Reddit HTML search error: ${reason}` };
  }
};

const fetchArcticShiftPosts = async (
  targetInfo: TargetUrlInfo,
  rawUrl: string
): Promise<SourceResult<NormalizedPost>> => {
  const candidateUrls: string[] = [];
  if (targetInfo.isYouTube && targetInfo.videoId) {
    const watchUrl = `https://www.youtube.com/watch?v=${targetInfo.videoId}`;
    const shortUrl = `https://youtu.be/${targetInfo.videoId}`;
    if (rawUrl && rawUrl.includes('youtu.be')) {
      candidateUrls.push(shortUrl, watchUrl);
    } else {
      candidateUrls.push(watchUrl, shortUrl);
    }
  } else if (targetInfo.fullUrlWithoutHash && targetInfo.fullUrlWithoutHash.length >= 14) {
    candidateUrls.push(targetInfo.fullUrlWithoutHash);
  }

  if (candidateUrls.length === 0) {
    return { ok: false, posts: [], error: 'URL too short for archive lookup.' };
  }

  const collected: NormalizedPost[] = [];
  let hadSuccess = false;
  let lastError: string | undefined;

  for (const candidate of candidateUrls) {
    const endpoint = `${ARCTIC_SHIFT_BASE}/posts/search?url=${encodeURIComponent(candidate)}&limit=25&sort=desc`;
    const res = await fetchArcticShiftJson(endpoint, 1);
    if (res.ok && res.data) {
      hadSuccess = true;
      for (const post of res.data) {
        if (!post || !post.id || !post.permalink) continue;
        collected.push({
          ...post,
          name: post.name || `t3_${post.id}`,
          title: escapeHtml(post.title || ''),
          likes: null,
          saved: false,
        });
      }
      if (collected.length > 0 && targetInfo.isYouTube) break;
    } else {
      lastError = res.error;
      if (res.status === 422 || res.status === 429 || (res.status && res.status >= 500)) break;
    }
  }

  if (!hadSuccess) {
    return { ok: false, posts: [], error: lastError || 'Archive lookup failed.' };
  }
  return { ok: true, posts: collected };
};

const findPosts = async (
  rawUrl: string,
  options: { allowArchive?: boolean } = {}
): Promise<FindPostsResult> => {
  const allowArchive = options.allowArchive !== false;
  const targetInfo = parseTargetUrl(rawUrl);
  if (!targetInfo.valid || !targetInfo.cleanUrl) {
    return { posts: [], error: null };
  }

  const hidePosts = await getStorage('hidePosts');
  const minComments = hidePosts ? 1 : 0;
  const queryTerm =
    targetInfo.isYouTube && targetInfo.videoId ? targetInfo.videoId : targetInfo.cleanUrl;
  const cacheKey = `${minComments}:${queryTerm}`;

  const cached = cacheGet(cacheKey);
  if (cached) return { posts: cached, error: null };

  const inflightKey = `${cacheKey}:${allowArchive ? 1 : 0}`;
  const existing = inFlightPosts.get(inflightKey);
  if (existing) return existing;

  const runPromise = (async (): Promise<FindPostsResult> => {
    const mergedById = new Map<string, NormalizedPost>();
    const errors: string[] = [];
    let anySourceSucceeded = false;

    const addPosts = (list: NormalizedPost[] | undefined, filterByUrl: boolean) => {
      if (!list) return;
      for (const p of list) {
        if (!p || !p.id) continue;
        if (filterByUrl && !urlMatchesTarget(p.url, targetInfo)) continue;
        if ((p.num_comments || 0) < minComments) continue;
        if (!mergedById.has(p.id)) mergedById.set(p.id, p);
      }
    };

    // 1. Structured Reddit JSON (/submit.json, then /search.json)
    const jsonRes = await fetchRedditSearchJson(targetInfo, queryTerm);
    if (jsonRes.ok) {
      anySourceSucceeded = true;
      addPosts(jsonRes.posts, !targetInfo.isYouTube);
    } else if (jsonRes.error) {
      errors.push(jsonRes.error);
    }

    // 2. Reddit HTML search (fallback if JSON API is unavailable)
    if (mergedById.size === 0 && !anySourceSucceeded) {
      const htmlRes = await fetchRedditSearchHtml(queryTerm, rawUrl);
      if (htmlRes.ok) {
        anySourceSucceeded = true;
        addPosts(htmlRes.posts, false);
      } else if (htmlRes.error) {
        errors.push(htmlRes.error);
      }
    }

    // 3. Arctic Shift fallback (only for explicit UI requests, not background badge checks)
    if (mergedById.size === 0 && allowArchive) {
      const archiveRes = await fetchArcticShiftPosts(targetInfo, rawUrl);
      if (archiveRes.ok) {
        anySourceSucceeded = true;
        addPosts(archiveRes.posts, true);
      } else if (archiveRes.error) {
        errors.push(archiveRes.error);
      }
    }

    const posts = Array.from(mergedById.values()).sort(
      (a, b) => (b.num_comments || 0) - (a.num_comments || 0)
    );

    if (posts.length === 0 && !anySourceSucceeded && errors.length > 0) {
      return { posts: [], error: formatErrors(errors) };
    }

    if (anySourceSucceeded) cacheSet(cacheKey, posts);
    return { posts, error: null };
  })();

  inFlightPosts.set(inflightKey, runPromise);
  try {
    return await runPromise;
  } finally {
    inFlightPosts.delete(inflightKey);
  }
};

// ---------------------------------------------------------------------------
// Comments fetching & normalization
// ---------------------------------------------------------------------------

const normalizeCommentNode = (node: any, depth = 0): any => {
  if (!node || !node.data) return null;
  if (node.kind === 'more') {
    return {
      kind: 'more',
      data: {
        ...node.data,
        depth: typeof node.data.depth === 'number' ? node.data.depth : depth,
      },
    };
  }

  const data = node.data;
  const rawChildren =
    data.replies && data.replies.data && Array.isArray(data.replies.data.children)
      ? data.replies.data.children
      : [];
  const normalizedChildren = rawChildren
    .map((child: any) => normalizeCommentNode(child, depth + 1))
    .filter(Boolean);

  return {
    kind: node.kind || 't1',
    data: {
      ...data,
      id: data.id,
      name: data.name || (data.id ? `t1_${data.id}` : ''),
      author: data.author || '[deleted]',
      score: typeof data.score === 'number' ? data.score : 0,
      created_utc:
        typeof data.created_utc === 'number' ? data.created_utc : Math.floor(Date.now() / 1000),
      likes: typeof data.likes === 'boolean' ? data.likes : null,
      saved: Boolean(data.saved),
      depth: typeof data.depth === 'number' ? data.depth : depth,
      body_html: data.body_html || markdownToHtml(data.body || ''),
      replies:
        normalizedChildren.length > 0
          ? { kind: 'Listing', data: { children: normalizedChildren } }
          : '',
    },
  };
};

const sortCommentTree = (nodes: any[], sortType: string): any[] => {
  const sorted = [...nodes].sort((a, b) => {
    if (a.kind === 'more' && b.kind !== 'more') return 1;
    if (b.kind === 'more' && a.kind !== 'more') return -1;
    if (a.kind === 'more' && b.kind === 'more') return 0;

    const da = a.data;
    const db = b.data;
    if (sortType === 'new') return (db.created_utc || 0) - (da.created_utc || 0);
    if (sortType === 'old') return (da.created_utc || 0) - (db.created_utc || 0);
    if (sortType === 'controversial') {
      const cDiff = (db.controversiality || 0) - (da.controversiality || 0);
      return cDiff !== 0 ? cDiff : (da.score || 0) - (db.score || 0);
    }
    return (db.score || 0) - (da.score || 0);
  });

  for (const node of sorted) {
    if (node.kind !== 'more' && node.data?.replies?.data?.children) {
      node.data.replies.data.children = sortCommentTree(node.data.replies.data.children, sortType);
    }
  }
  return sorted;
};

const parseShredditCommentsHtml = (html: string): any[] => {
  const parts = html.split('<shreddit-comment ');
  if (parts.length <= 1) return [];

  const flat: any[] = [];
  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i];
    const openEnd = chunk.indexOf('>');
    if (openEnd === -1) continue;
    const attrStr = chunk.slice(0, openEnd);
    const rest = chunk.slice(openEnd + 1);

    const getAttr = (name: string): string => {
      const m = attrStr.match(new RegExp(`\\b${name}="([^"]*)"`));
      return m ? decodeHtmlEntities(m[1]) : '';
    };

    const thingId = getAttr('thingid');
    const id = thingId.replace(/^t1_/, '');
    if (!id) continue;

    const author = getAttr('author') || '[deleted]';
    const parentId = getAttr('parentid') || '';
    const depth = Number(getAttr('depth') || 0);
    const score = Number(getAttr('score') || 0);
    const createdStr = getAttr('created');
    const createdUtc = createdStr
      ? Math.floor(Date.parse(createdStr) / 1000)
      : Math.floor(Date.now() / 1000);

    let bodyHtml = '';
    const bodyOpenMatch = rest.match(/<div\b[^>]*\bid="t1_[^"]*-post-rtjson-content"[^>]*>/);
    if (bodyOpenMatch && bodyOpenMatch.index !== undefined) {
      const start = bodyOpenMatch.index + bodyOpenMatch[0].length;
      let divDepth = 1;
      const tagRe = /<\/?div\b[^>]*>/gi;
      tagRe.lastIndex = start;
      let tag: RegExpExecArray | null;
      while ((tag = tagRe.exec(rest)) !== null) {
        if (tag[0].startsWith('</')) {
          divDepth--;
          if (divDepth === 0) {
            bodyHtml = `<div class="md">${rest.slice(start, tag.index).trim()}</div>`;
            break;
          }
        } else if (!tag[0].endsWith('/>')) {
          divDepth++;
        }
      }
    }

    flat.push({
      kind: 't1',
      parentId,
      data: {
        id,
        name: thingId || `t1_${id}`,
        author,
        score: Number.isFinite(score) ? score : 0,
        created_utc: Number.isFinite(createdUtc) ? createdUtc : Math.floor(Date.now() / 1000),
        likes: null,
        saved: false,
        depth: Number.isFinite(depth) ? depth : 0,
        body_html: bodyHtml,
        replies: '',
      },
    });
  }

  const byName = new Map(flat.map((c) => [c.data.name, c]));
  const roots: any[] = [];
  for (const c of flat) {
    if (c.parentId && byName.has(c.parentId)) {
      const parent = byName.get(c.parentId);
      if (!parent.data.replies) {
        parent.data.replies = { kind: 'Listing', data: { children: [] } };
      }
      parent.data.replies.data.children.push(c);
    } else {
      roots.push(c);
    }
    delete c.parentId;
  }
  return roots;
};

const getModhash = async (): Promise<string | null> => {
  if (modhashCache.fetched && Date.now() - modhashCache.ts < MODHASH_CACHE_TTL_MS) {
    return modhashCache.value;
  }
  const me = await safeFetchJson('https://www.reddit.com/api/me.json', { cache: 'no-cache' });
  const uh = me && !me.error && me.data && me.data.modhash ? me.data.modhash : null;
  modhashCache = { value: uh, ts: Date.now(), fetched: true };
  return uh;
};

const fetchComments = async (commentsUrl: string): Promise<any> => {
  const errors: string[] = [];
  let anySourceSucceeded = false;

  let urlPart = commentsUrl;
  if (!urlPart.includes('.json')) {
    const [pathOnly, queryOnly] = urlPart.split('?');
    const cleanPath = pathOnly.endsWith('/') ? pathOnly.slice(0, -1) : pathOnly;
    const query = queryOnly ? `?${queryOnly}&raw_json=1` : '?raw_json=1';
    urlPart = `${cleanPath}.json${query}`;
  } else if (!urlPart.includes('raw_json=')) {
    urlPart += urlPart.includes('?') ? '&raw_json=1' : '?raw_json=1';
  }

  // 1. Try Reddit .json first when logged in
  const uh = await getModhash();
  if (uh) {
    const data = await safeFetchJson(`https://www.reddit.com${urlPart}`);
    if (data && !data.error && Array.isArray(data) && Array.isArray(data[1]?.data?.children)) {
      return data[1].data.children;
    }
    if (data?.error) errors.push(data.error);
  }

  const [rawPath, rawQuery = ''] = commentsUrl.split('?');
  const sortParam = new URLSearchParams(rawQuery).get('sort') || 'best';
  const commentMatch = rawPath.match(/\/comments\/([a-z0-9]+)(?:\/[^/]*\/([a-z0-9]+))?/i);
  const linkId = commentMatch ? commentMatch[1] : null;
  const specificCommentId = commentMatch?.[2] || null;
  const subMatch = rawPath.match(/\/(?:r|user)\/([^/]+)\/comments\//i);
  const subreddit = subMatch ? subMatch[1] : null;

  // 2. Try Arctic Shift
  if (linkId) {
    if (specificCommentId) {
      const idRes = await fetchArcticShiftJson(
        `${ARCTIC_SHIFT_BASE}/comments/ids?ids=${encodeURIComponent(specificCommentId)}`,
        1
      );
      if (idRes.ok && idRes.data) {
        anySourceSucceeded = true;
        if (idRes.data.length > 0) {
          const first = normalizeCommentNode({ kind: 't1', data: idRes.data[0] }, 0);
          if (first) return [first];
        }
      } else if (idRes.error) {
        errors.push(idRes.error);
      }
    } else {
      const treeRes = await fetchArcticShiftJson(
        `${ARCTIC_SHIFT_BASE}/comments/tree?link_id=${encodeURIComponent(linkId)}&limit=200`,
        1
      );
      if (treeRes.ok && treeRes.data) {
        anySourceSucceeded = true;
        if (treeRes.data.length > 0) {
          const normalized = treeRes.data
            .map((node) => normalizeCommentNode(node, 0))
            .filter(Boolean);
          return sortCommentTree(normalized, sortParam);
        }
      } else if (treeRes.error) {
        errors.push(treeRes.error);
      }
    }
  }

  // 3. Fallback to Reddit shreddit HTML comments
  if (linkId && subreddit && !specificCommentId) {
    try {
      const svcUrl = `https://www.reddit.com/svc/shreddit/comments/r/${encodeURIComponent(subreddit)}/t3_${encodeURIComponent(linkId)}?sort=${encodeURIComponent(sortParam)}`;
      const res = await fetchWithTimeout(svcUrl, { credentials: 'include' });
      const html = await res.text();
      if (res.ok && !isBlockedPage(html) && !isJsChallengePage(html)) {
        anySourceSucceeded = true;
        const parsed = parseShredditCommentsHtml(html);
        if (parsed.length > 0) return parsed;
      } else if (isJsChallengePage(html)) {
        errors.push('Reddit comments returned a browser JS challenge.');
      } else {
        errors.push(`Reddit comment HTML unavailable (HTTP ${res.status || 0}).`);
      }
    } catch (err: any) {
      const reason = err?.name === 'AbortError' ? 'request timed out' : String(err);
      errors.push(`Reddit comment HTML error: ${reason}`);
    }
  }

  if (!anySourceSucceeded && errors.length > 0) {
    return { error: formatErrors(errors) };
  }
  return [];
};

// ---------------------------------------------------------------------------
// Authenticated actions, icon badge & message listeners
// ---------------------------------------------------------------------------

const buildUrl = (base: string, params: Record<string, any>) => {
  const url = new URL(base);
  Object.keys(params).forEach((k) => url.searchParams.append(k, params[k]));
  return url;
};

const setExtensionIcon = (hasPosts: boolean) => {
  const iconDef = { path: { 48: hasPosts ? '../icon48.png' : '../iconGrey48.png' } };
  try {
    chrome.action.setIcon(iconDef);
  } catch {
    (chrome as any).browserAction.setIcon(iconDef);
  }
};

const updateIcon = async (tabUrl: string) => {
  if (!tabUrl || !/^https?:\/\//i.test(tabUrl)) return;
  if (await getStorage('noPopupCheck')) return;
  const { posts } = await findPosts(tabUrl, { allowArchive: false });
  setExtensionIcon(posts.length > 0);
};

const onNavigate = (details: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
  if ((details as any).frameType !== 'outermost_frame' && details.frameId !== 0) return;
  updateIcon(details.url).catch(() => {});
};

chrome.webNavigation.onHistoryStateUpdated.addListener(onNavigate);
chrome.webNavigation.onBeforeNavigate.addListener(onNavigate);

chrome.tabs.onActivated.addListener(() => {
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
    if (tabs[0]?.url) updateIcon(tabs[0].url).catch(() => {});
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.commentsUrl) {
    fetchComments(message.commentsUrl)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ error: String(err) }));
    return true;
  }

  if (message.url) {
    Promise.all([findPosts(message.url, { allowArchive: true }), getModhash()])
      .then(([result, modhash]) => {
        if (result.error && result.posts.length === 0) {
          sendResponse({ error: result.error });
        } else {
          setExtensionIcon(result.posts.length > 0);
          sendResponse({ posts: result.posts, modhash });
        }
      })
      .catch((err) => sendResponse({ error: String(err) }));
    return true;
  }

  if (message.voteId) {
    (async () => {
      const modhash = await getModhash();
      if (!modhash) return;
      const url = buildUrl('https://www.reddit.com/api/vote.json', {
        dir: message.direction,
        id: message.voteId,
        rank: 2,
        uh: modhash,
      });
      await fetchWithTimeout(url.toString(), { method: 'POST', credentials: 'include' });
    })().catch(() => {});
    return false;
  }

  if (message.replyId) {
    (async () => {
      const modhash = await getModhash();
      const url = buildUrl('https://www.reddit.com/api/comment.json', {
        api_type: 'json',
        text: message.replyText,
        thing_id: message.replyId,
        uh: modhash,
      });
      const res = await safeFetchJson(url.toString(), { method: 'POST' });
      sendResponse(res);
    })().catch((err) => sendResponse({ error: String(err) }));
    return true;
  }

  if (message.saveId) {
    (async () => {
      const modhash = await getModhash();
      const url = buildUrl(`https://www.reddit.com/api/${message.action}.json`, {
        id: message.saveId,
        uh: modhash,
      });
      const res = await safeFetchJson(url.toString(), { method: 'POST' });
      sendResponse(res.ok || !res.error ? { success: true } : { error: res.error });
    })().catch((err) => sendResponse({ error: String(err) }));
    return true;
  }

  if (typeof message.updateSidePanel === 'boolean') {
    (chrome as any).sidePanel
      ?.setPanelBehavior({ openPanelOnActionClick: message.updateSidePanel })
      .catch(console.error);
    return false;
  }

  return false;
});

// Side panel default behaviour
chrome.storage.local.get(['sidePanelDefault'], (result) => {
  if (result?.sidePanelDefault) {
    (chrome as any).sidePanel
      ?.setPanelBehavior({ openPanelOnActionClick: true })
      .catch(console.error);
  }
});

// Remove the legacy User-Agent override rule that triggered Reddit security blocks
if (chrome.declarativeNetRequest) {
  chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [1] }).catch(() => {});
}
