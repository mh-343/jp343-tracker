import { sameChannel } from './channel-identity';

export const VIDEO_CARD_SELECTORS = [
  'ytd-rich-item-renderer',
  'ytd-video-renderer',
  'ytd-compact-video-renderer',
  'ytd-grid-video-renderer',
  'ytd-reel-item-renderer',
  'yt-lockup-view-model',
  'ytd-playlist-video-renderer',
  'ytd-movie-renderer',
  'ytm-rich-item-renderer',
  'ytm-compact-video-renderer',
  'ytm-video-with-context-renderer',
  'ytm-reel-item-renderer'
].join(',');

export const CARD_TITLE_SELECTORS: readonly string[] = [
  '#video-title',
  '#video-title-link',
  'a#video-title',
  '#movie-title',
  'a.yt-lockup-metadata-view-model-wiz__title',
  'yt-formatted-string#video-title',
  'span.yt-core-attributed-string',
  'span.ytAttributedStringHost',
  'h3 a'
];

export const WATCH_TITLE_SELECTORS: readonly string[] = [
  'h1.ytd-watch-metadata yt-formatted-string',
  'h1.ytd-video-primary-info-renderer yt-formatted-string',
  '#title h1 yt-formatted-string',
  'ytd-watch-metadata h1 yt-formatted-string',
  '#above-the-fold #title yt-formatted-string',
  'h1.style-scope.ytd-watch-metadata',
  'ytm-slim-video-metadata-section-renderer h2'
];

// youtube.com/live/<id> stays in the address bar
const LIVE_PATH_RE = /^\/live\/([A-Za-z0-9_-]{11})(?:\/|$)/;

export function extractVideoIdFromUrl(url?: string): string | null {
  try {
    const href = url ?? window.location.href;
    const parsed = new URL(href, 'https://www.youtube.com');
    const shortsMatch = parsed.pathname.match(/\/shorts\/([a-zA-Z0-9_-]+)/);
    if (shortsMatch) return shortsMatch[1];
    const liveMatch = parsed.pathname.match(LIVE_PATH_RE);
    if (liveMatch) return liveMatch[1];
    return parsed.searchParams.get('v');
  } catch {
    return null;
  }
}

export function isWatchPath(pathname: string): boolean {
  return pathname.includes('/watch') || LIVE_PATH_RE.test(pathname);
}

export function isWatchUrl(href: string): boolean {
  try {
    return isWatchPath(new URL(href).pathname);
  } catch {
    return false;
  }
}

// server parses the video id from watch?v=
export function canonicalWatchUrl(href: string): string {
  try {
    const parsed = new URL(href);
    const liveMatch = parsed.pathname.match(LIVE_PATH_RE);
    return liveMatch ? `${parsed.origin}/watch?v=${liveMatch[1]}` : href;
  } catch {
    return href;
  }
}

export function extractVideoIdFromElement(element: Element): string | null {
  const link = element.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
  if (!link) return null;

  const href = link.getAttribute('href');
  if (!href) return null;

  try {
    if (href.includes('/shorts/')) {
      const match = href.match(/\/shorts\/([a-zA-Z0-9_-]+)/);
      return match ? match[1] : null;
    }
    const url = new URL(href, 'https://youtube.com');
    return url.searchParams.get('v');
  } catch {
    return null;
  }
}

export function isPlaylistLockup(element: Element): boolean {
  if (element.querySelector('a[href*="/playlist?list="]')) return true;
  return !!element.querySelector(
    'yt-collection-thumbnail-view-model,.yt-collection-thumbnail-view-model,yt-collections-stack,.collections-stack-view-model'
  );
}

export function getCardTitleText(element: Element): string | null {
  for (const selector of CARD_TITLE_SELECTORS) {
    const titleEl = element.querySelector(selector);
    const text = titleEl?.textContent?.trim();
    if (text) return text;
  }
  return null;
}

export function getChannelIdFromElement(element: Element): string | null {
  const links = element.querySelectorAll(
    'ytd-channel-name a, #channel-name a, a[href*="/@"], a[href*="/channel/"]'
  );
  let handle: string | null = null;
  for (const link of links) {
    const href = (link as HTMLAnchorElement).href;
    if (!href) continue;
    const channelMatch = href.match(/\/channel\/(UC[a-zA-Z0-9_-]+)/);
    if (channelMatch) return channelMatch[1];
    if (!handle) {
      const handleMatch = href.match(/\/@([^/?#]+)/);
      if (handleMatch) {
        try { handle = `@${decodeURIComponent(handleMatch[1])}`; }
        catch { handle = `@${handleMatch[1]}`; }
      }
    }
  }
  return handle;
}

export function getChannelNameFromElement(element: Element): string | null {
  const link = element.querySelector(
    'ytd-channel-name a, #channel-name a, a[href*="/@"], a[href*="/channel/"]'
  ) as HTMLAnchorElement | null;
  return link?.textContent?.trim() || null;
}

export function getChannelUrlFromElement(element: Element): string | null {
  const link = element.querySelector(
    'ytd-channel-name a, #channel-name a, a[href*="/@"], a[href*="/channel/"]'
  ) as HTMLAnchorElement | null;
  return link?.href || null;
}

// Check if a channel is in a list, handling @handle vs UC-ID format differences
export function isChannelInList(
  list: Array<{ channelId: string; channelUrl?: string | null }>,
  channelId: string,
  channelUrl?: string | null
): boolean {
  const live = { channelId, channelUrl };
  return list.some(c => sameChannel(c, live));
}

function parseChannelUrl(pathname: string): { channelId: string; channelUrl: string } | null {
  const handleMatch = pathname.match(/^\/@([^/?#]+)/);
  if (handleMatch) {
    let handle = handleMatch[1];
    try { handle = decodeURIComponent(handle); } catch { /* keep raw */ }
    return { channelId: `@${handle}`, channelUrl: `https://www.youtube.com/@${handle}` };
  }
  const idMatch = pathname.match(/^\/channel\/(UC[a-zA-Z0-9_-]+)/);
  if (idMatch) {
    return { channelId: idMatch[1], channelUrl: `https://www.youtube.com/channel/${idMatch[1]}` };
  }
  return null;
}

export function getChannelPageIdentity(): { channelId: string; channelUrl: string } | null {
  const direct = parseChannelUrl(location.pathname);
  if (direct) return direct;
  if (/^\/(c|user)\//.test(location.pathname)) {
    const canonical = document.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
    if (canonical?.href) {
      try { return parseChannelUrl(new URL(canonical.href).pathname); } catch { return null; }
    }
  }
  return null;
}

interface OembedResponse {
  title?: string;
  author_name?: string;
}

export interface OembedInfo {
  title: string | null;
  author: string | null;
}

export async function fetchOembedInfo(videoId: string): Promise<OembedInfo | null> {
  try {
    const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}`;
    const response = await fetch(url);
    if (!response.ok) return null;
    const data: OembedResponse = await response.json();
    return { title: data.title?.trim() || null, author: data.author_name?.trim() || null };
  } catch {
    return null;
  }
}

export async function fetchOembedTitle(videoId: string): Promise<string | null> {
  return (await fetchOembedInfo(videoId))?.title ?? null;
}

// lang follows the YouTube interface language
export function isJapaneseInterface(doc: Document = document): boolean {
  return /^ja(-|$)/i.test(doc.documentElement.lang || '');
}
