// Background service worker — reconstructed from background.bundle.js
// Handles: post lookups, icon updates, voting, replying, saving, commentsUrl fetch

const getStorage = (key: string): Promise<any> =>
  new Promise((resolve) => {
    chrome.storage.local.get([key], (result) => resolve(result[key]));
  });

const YOUTUBE_WATCH = 'www.youtube.com/watch?v=';

const safeFetchJson = async (url: string, options?: RequestInit): Promise<any> => {
  try {
    const res = await fetch(url, {
      credentials: 'include',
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

const searchPosts = async (query: string) => {
  const primaryUrl = `https://www.reddit.com/search.json?q=url%3A'${query}'&include_over_18=on&sort=top&type=link&raw_json=1`;
  let res = await safeFetchJson(primaryUrl);
  if (res?.error) {
    const fallbackUrl = `https://old.reddit.com/search.json?q=url%3A'${query}'&include_over_18=on&sort=top&type=link&raw_json=1`;
    res = await safeFetchJson(fallbackUrl);
  }
  return res;
};

const getSubmitPage = async (url: string) => {
  const primaryUrl = `https://www.reddit.com/submit.json?url=${normalizeUrl(url)}&raw_json=1`;
  let res = await safeFetchJson(primaryUrl);
  if (res?.error) {
    const fallbackUrl = `https://old.reddit.com/submit.json?url=${normalizeUrl(url)}&raw_json=1`;
    res = await safeFetchJson(fallbackUrl);
  }
  return res;
};

const normalizeUrl = (url: string) =>
  (url.endsWith('/') ? url.slice(0, -1) : url)
    .replace(/(^\w+:|^)\/\//, '')
    .split('#')[0];

const extractVideoId = (idx: number, url: string) =>
  url.indexOf('&') === -1
    ? url.substring(idx + YOUTUBE_WATCH.length)
    : url.substring(idx + YOUTUBE_WATCH.length, url.lastIndexOf('&'));

const sortByComments = (a: any, b: any) => b.num_comments - a.num_comments;

const processPosts = (
  results: any[],
  normalizedUrl: string,
  isYouTube: boolean,
  hidePosts: boolean
) => {
  let posts = results
    .filter((r) => r.kind === 'Listing' && r.data.children.length > 0)
    .reduce((acc: any[], r: any) => acc.concat(r.data.children), [])
    .reduce((acc: any[], c: any) => acc.concat(c.data), [])
    .filter((p: any) => p.num_comments >= (hidePosts ? 1 : 0));

  if (!isYouTube) {
    posts = posts.filter((p: any) => normalizeUrl(p.url) === normalizedUrl);
  }

  // Deduplicate by id
  posts = [...new Map(posts.map((p: any) => [p.id, p])).values()];
  posts = posts.sort(sortByComments);
  return posts;
};

const fetchPosts = async (url: string) => {
  const hidePosts = await getStorage('hidePosts');
  const ytIdx = url.indexOf(YOUTUBE_WATCH);
  const isYouTube = ytIdx !== -1;
  const normalized = normalizeUrl(url);

  let results: any[];
  if (isYouTube) {
    const videoId = extractVideoId(ytIdx, url);
    results = [await searchPosts(videoId)];
  } else {
    results = await Promise.all([searchPosts(normalized), getSubmitPage(normalized)]);
  }

  return processPosts(results, normalized, isYouTube, hidePosts);
};

const getModhash = async () => {
  const res = await safeFetchJson('https://api.reddit.com/api/me.json', { cache: 'no-cache' });
  if (res?.error || !res?.data?.modhash) {
    return null;
  }
  return res.data.modhash;
};

const buildUrl = (base: string, params: Record<string, any>) => {
  const url = new URL(base);
  Object.keys(params).forEach((k) => url.searchParams.append(k, params[k]));
  return url;
};

const updateIcon = async (tabUrl: string) => {
  const noPopupCheck = await getStorage('noPopupCheck');
  if (noPopupCheck) return;

  const posts = await fetchPosts(tabUrl);
  const iconPath = posts.length ? '../icon48.png' : '../iconGrey48.png';
  const iconDef = { path: { 48: iconPath } };
  try {
    chrome.action.setIcon(iconDef);
  } catch {
    (chrome as any).browserAction.setIcon(iconDef);
  }
};

const onNavigate = (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => {
  if (details.frameType !== 'outermost_frame' && details.frameId !== 0) return;
  updateIcon((details as any).url);
};

chrome.webNavigation.onHistoryStateUpdated.addListener(onNavigate);
chrome.webNavigation.onBeforeNavigate.addListener(onNavigate);

chrome.tabs.onActivated.addListener(() => {
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
    if (tabs[0]?.url) updateIcon(tabs[0].url);
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  // Fetch comments (from content script on YouTube — avoids CORS)
  if (message.commentsUrl) {
    (async () => {
      let path = message.commentsUrl;
      if (!path.includes('.json')) {
        const parts = path.split('?');
        const basePath = parts[0].endsWith('/') ? parts[0].slice(0, -1) : parts[0];
        const queryParams = parts[1] ? `?${parts[1]}&raw_json=1` : '?raw_json=1';
        path = `${basePath}.json${queryParams}`;
      } else if (!path.includes('raw_json=')) {
        path += path.includes('?') ? '&raw_json=1' : '?raw_json=1';
      }

      let res = await safeFetchJson(`https://www.reddit.com${path}`);
      if (res?.error) {
        res = await safeFetchJson(`https://old.reddit.com${path}`);
      }
      if (res?.error) {
        res = await safeFetchJson(`https://api.reddit.com${path}`);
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

  // Fetch posts for a URL
  if (message.url) {
    Promise.all([fetchPosts(message.url), getModhash()])
      .then(([posts, modhash]) => sendResponse({ posts, modhash }))
      .catch((err) => sendResponse({ error: String(err) }));
    return true;
  }

  // Vote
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
      await fetch(url.toString(), { method: 'POST' });
    })();
  }

  // Reply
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
    })();
    return true;
  }

  // Save / Unsave
  if (message.saveId) {
    (async () => {
      const modhash = await getModhash();
      const url = buildUrl(
        `https://www.reddit.com/api/${message.action}.json`,
        { id: message.saveId, uh: modhash }
      );
      const res = await safeFetchJson(url.toString(), { method: 'POST' });
      sendResponse(res.ok || !res.error ? { success: true } : { error: res.error });
    })();
    return true;
  }
});

// Side panel default behaviour
chrome.storage.local.get(['sidePanelDefault'], (result) => {
  if (result.sidePanelDefault) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
  }
});

// Configure declarativeNetRequest header rules for Reddit API compatibility
if (chrome.declarativeNetRequest) {
  chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [1],
    addRules: [
      {
        id: 1,
        priority: 1,
        action: {
          type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
          requestHeaders: [
            {
              header: 'User-Agent',
              operation: chrome.declarativeNetRequest.HeaderOperation.SET,
              value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 Orbit/1.0',
            },
          ],
        },
        condition: {
          urlFilter: '||reddit.com',
          resourceTypes: [chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST],
        },
      },
    ],
  }).catch(() => {});
}

