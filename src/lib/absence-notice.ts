import { STORAGE_KEYS } from '../types';
import { parseAbsenceState } from './absence-state';
import type { AbsenceState } from './absence-state';
import { formatDuration, formatSessionStart } from './format-utils';
import { startInputWatch } from './input-watch';

const NOTICE_ID = 'jp343-absence-notice';
const STYLE_ID = 'jp343-absence-notice-styles';
const WELCOME_WINDOW_MS = 60_000;
const WELCOME_SHOW_MS = 10_000;

function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    #${NOTICE_ID} {
      position: fixed;
      top: 16px;
      right: 16px;
      z-index: 2147483647;
      display: flex;
      align-items: flex-start;
      gap: 10px;
      max-width: 340px;
      padding: 12px 14px;
      background: rgba(12, 12, 20, 0.95);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-left: 4px solid #e91e8b;
      border-radius: 12px;
      color: #e6e6ea;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 13px;
      line-height: 1.4;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.55);
    }
    #${NOTICE_ID} .jp343-a-text { flex: 1; min-width: 0; }
    #${NOTICE_ID} .jp343-a-title { font-weight: 700; color: #ff8ac6; margin-bottom: 2px; }
    #${NOTICE_ID} .jp343-a-body { color: #c9c9d2; font-size: 12.5px; }
    #${NOTICE_ID} .jp343-a-close {
      background: none;
      border: none;
      color: #9aa0aa;
      cursor: pointer;
      font-size: 15px;
      line-height: 1;
      min-width: 28px;
      min-height: 28px;
    }
    #${NOTICE_ID} .jp343-a-close:hover { color: #d8dade; }
  `;
  (document.head || document.documentElement).appendChild(style);
}

function contextAlive(): boolean {
  try {
    return !!browser.runtime?.id;
  } catch {
    return false;
  }
}

function noticeParent(): Element {
  return document.fullscreenElement || document.body;
}

// rendered by the frame whose tracker owns the session
export function startAbsenceNotice(getSessionId: () => string | null): () => void {
  let element: HTMLElement | null = null;
  let title: HTMLElement | null = null;
  let body: HTMLElement | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let dismissedSince: number | null = null;
  let shownSince: number | null = null;
  let shownSessionId: string | null = null;
  let current: AbsenceState | null = null;
  let stopped = false;

  function stop(): void {
    if (stopped) return;
    stopped = true;
    if (hideTimer) clearTimeout(hideTimer);
    try { browser.storage.onChanged.removeListener(onStorageChanged); } catch { /* context gone */ }
    document.removeEventListener('fullscreenchange', onFullscreenChange);
  }

  // dead context: detach only, never touch the DOM
  function alive(): boolean {
    if (stopped) return false;
    if (contextAlive()) return true;
    stop();
    return false;
  }

  function removeElement(): void {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    element?.remove();
    element = null;
    title = null;
    body = null;
  }

  function ensureElement(): void {
    if (element) return;
    injectStyles();
    element = document.createElement('div');
    element.id = NOTICE_ID;
    element.setAttribute('role', 'status');
    const text = document.createElement('div');
    text.className = 'jp343-a-text';
    title = document.createElement('div');
    title.className = 'jp343-a-title';
    body = document.createElement('div');
    body.className = 'jp343-a-body';
    text.append(title, body);
    const close = document.createElement('button');
    close.className = 'jp343-a-close';
    close.textContent = '✕';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', () => {
      if (!alive()) return;
      if (current && current.endedAt === null) dismissedSince = current.since;
      removeElement();
    });
    element.append(text, close);
    noticeParent().appendChild(element);
  }

  function show(heading: string, message: string): void {
    ensureElement();
    if (title) title.textContent = heading;
    if (body) body.textContent = message;
  }

  function render(): void {
    if (!alive()) return;
    const state = current;
    if (!state) { removeElement(); return; }
    const sessionId = getSessionId();
    const mine = state.sessionId !== null && state.sessionId === sessionId;
    // the session here ended while the notice was up
    const ownedEarlier = shownSince === state.since && shownSessionId === state.sessionId
      && (sessionId === null || state.endedAt !== null);
    if (!mine && !ownedEarlier) {
      removeElement();
      return;
    }
    if (state.endedAt === null) {
      if (dismissedSince === state.since) { removeElement(); return; }
      shownSince = state.since;
      shownSessionId = state.sessionId;
      const since = formatSessionStart(new Date(state.since).toISOString());
      show('Still watching?', `Since ${since} this counts as passive time.`);
      return;
    }
    if (Date.now() - state.endedAt > WELCOME_WINDOW_MS || state.passiveMs <= 0) {
      removeElement();
      return;
    }
    show('Welcome back', `${formatDuration(state.passiveMs / 60_000)} counted as passive.`);
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (!alive()) return;
      removeElement();
    }, WELCOME_SHOW_MS);
  }

  function onStorageChanged(changes: Record<string, Browser.storage.StorageChange>, area: string): void {
    if (area !== 'local' || !changes[STORAGE_KEYS.ABSENCE_STATE]) return;
    current = parseAbsenceState(changes[STORAGE_KEYS.ABSENCE_STATE].newValue);
    render();
  }

  function onFullscreenChange(): void {
    if (!alive() || !element) return;
    noticeParent().appendChild(element);
  }

  // leftover from an orphaned instance after an update
  document.getElementById(NOTICE_ID)?.remove();
  browser.storage.onChanged.addListener(onStorageChanged);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  browser.storage.local.get(STORAGE_KEYS.ABSENCE_STATE)
    .then((stored) => {
      current = parseAbsenceState(stored[STORAGE_KEYS.ABSENCE_STATE]);
      render();
    })
    .catch(() => {});
  return stop;
}

export function startAbsenceWatch(getSessionId: () => string | null): () => void {
  const stopInput = startInputWatch();
  const stopNotice = startAbsenceNotice(getSessionId);
  return () => {
    stopInput();
    stopNotice();
  };
}
