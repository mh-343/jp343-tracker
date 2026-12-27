import { createSyncIssues } from '../popup/sync-issues';
import { startTrackingPage } from '../../lib/tracking-page';
import type { PendingEntry, ExtensionStats, JP343UserState, TrackingSession } from '../../types';
import { DEFAULT_STATS, STORAGE_KEYS } from '../../types';
import { getLocalDateString } from '../../lib/format-utils';
import { isDashboardSignedIn, normalizeUserId } from '../../lib/auth-helpers';
import { gsmImportViewEntries, toGsmImportStore } from '../../lib/gsm/import';
import { gsmViewEntries, toGsmLocalStore } from '../../lib/gsm/local-mirror';
import { fetchServerStats, fetchServerSessions, fetchReadingStats } from './api';
import { setupThemeToggle } from './theme';
import { setupAuthUI, tryRefreshNonce, isLoggingOut, renderSyncCta, renderTierBadge, renderAuthUI } from './auth';
import { setLocalDailyMinutes, setLocalHourlyMinutes, setLocalFirstSessions, setLocalAttentionMinutes, setGoalMinutes, setDayStartHour, setAttentionDisplay, renderGoalBar, setupGoalEditor, renderStats, renderHeatmap, renderWeekBars, renderMonthBars, renderHourlyBars, applyServerStats, applyCachedServerStats, refreshDashboardScope, isScopeStillCurrent, resetAccountScopedState } from './stats';
import { setTargetStartTimes, setDayStartHourForTargetStart, computeLocalFirstSessions, renderTargetStartFromLocal, renderTargetStartChart } from './target-start';
import { showSessionsLoading, renderSessions, renderServerSessions, setAttentionVisibleActive, getCachedServerSessions, cacheServerSessions, clearRawCache } from './sessions';
import { renderRecentlyDeleted } from './recently-deleted';
import { renderFooter } from './footer';
import { loadNews } from './news';
import { setupSettings } from './settings';
import { renderAnkiCard } from './anki-card';
import { renderReadingCard, setServerReadingStats } from './reading-card';
import { renderStretchGoals } from './stretch-goals';
import { refreshActivityGoals, setupActivityGoals } from './activity-goals';
import { applyDashboardBackground } from '../../lib/background-image';
import { applyColorTheme } from '../../lib/theme';
import { reportError, flushErrors } from '../../lib/error-reporter';
import { READER_SOURCE_LIST, readerSourceForOrigins } from '../../lib/reader-sources';

interface DashboardData {
  entries: PendingEntry[];
  stats: ExtensionStats;
  userState: JP343UserState | null;
  activeSession: TrackingSession | null;
  goalMinutes: number;
  dayStartHour: number;
  targetStartTimes: (string | null)[];
  stretchGoalsEnabled: boolean;
  showAttentionUi: boolean;
  attentionVisibleActive: boolean;
}

async function loadData(): Promise<DashboardData> {
  const result = await browser.storage.local.get([
    STORAGE_KEYS.PENDING,
    STORAGE_KEYS.STATS,
    STORAGE_KEYS.USER,
    STORAGE_KEYS.SESSION,
    STORAGE_KEYS.SETTINGS,
    STORAGE_KEYS.GSM_LOCAL,
    STORAGE_KEYS.GSM_IMPORT
  ]);
  const pending: PendingEntry[] = result[STORAGE_KEYS.PENDING] || [];
  const userState: JP343UserState | null = result[STORAGE_KEYS.USER] || null;

  return {
    entries: isDashboardSignedIn(userState)
      ? pending
      : [
          ...pending,
          ...gsmViewEntries(toGsmLocalStore(result[STORAGE_KEYS.GSM_LOCAL])),
          ...gsmImportViewEntries(toGsmImportStore(result[STORAGE_KEYS.GSM_IMPORT])),
        ],
    stats: result[STORAGE_KEYS.STATS] || DEFAULT_STATS,
    userState,
    activeSession: result[STORAGE_KEYS.SESSION] || null,
    goalMinutes: result[STORAGE_KEYS.SETTINGS]?.dailyGoalMinutes ?? 60,
    dayStartHour: Math.max(0, Math.min(6, result[STORAGE_KEYS.SETTINGS]?.dayStartHour ?? 0)),
    targetStartTimes: result[STORAGE_KEYS.SETTINGS]?.targetStartTimes ?? [null, null, null, null, null, null, null],
    stretchGoalsEnabled: result[STORAGE_KEYS.SETTINGS]?.stretchGoalsEnabled ?? true,
    showAttentionUi: (result[STORAGE_KEYS.SETTINGS] as { showAttentionUi?: boolean } | undefined)?.showAttentionUi ?? true,
    attentionVisibleActive: (result[STORAGE_KEYS.SETTINGS] as { attentionVisibleActive?: boolean } | undefined)?.attentionVisibleActive === true
  };
}

let historyDayStart = 0;
const localHistory = createSyncIssues(document.getElementById('localHistory')!, () => historyDayStart, true);
let isRefreshing = false;
let refreshPending = false;
let initialLoadDone = false;
let readingStatsFetched = false;

async function refresh(): Promise<void> {
  if (isRefreshing) {
    refreshPending = true;
    return;
  }
  isRefreshing = true;

  try {
    const data = await loadData();
    const { scope, changed: scopeChanged } = await refreshDashboardScope();
    if (scopeChanged) {
      clearRawCache();
      resetAccountScopedState();
      setServerReadingStats(null);
      readingStatsFetched = false;
    }
    setLocalDailyMinutes({ ...data.stats.dailyMinutes });
    setLocalHourlyMinutes({ ...(data.stats.hourlyMinutes || {}) });
    setLocalAttentionMinutes({ ...(data.stats.dailyActiveMinutes || {}) }, { ...(data.stats.dailyPassiveMinutes || {}) });
    setGoalMinutes(data.goalMinutes);
    setDayStartHour(data.dayStartHour);
    historyDayStart = data.dayStartHour;
    if (!initialLoadDone) void localHistory.refresh();
    setAttentionDisplay(data.showAttentionUi);
    setAttentionVisibleActive(data.attentionVisibleActive);
    const todayMinutes = data.stats.dailyMinutes[getLocalDateString(new Date(), data.dayStartHour)] || 0;
    renderGoalBar(todayMinutes, data.goalMinutes, data.stretchGoalsEnabled);
    renderStretchGoals(todayMinutes, data.goalMinutes, data.stretchGoalsEnabled);
    void refreshActivityGoals();
    const isLoggedIn = isDashboardSignedIn(data.userState);

    renderHeatmap(data.stats.dailyMinutes);
    renderWeekBars(data.stats.dailyMinutes);
    renderMonthBars(data.stats.dailyMinutes);
    renderHourlyBars(data.stats.hourlyMinutes ?? {});
    setTargetStartTimes(data.targetStartTimes);
    setDayStartHourForTargetStart(data.dayStartHour);
    const localFirst = computeLocalFirstSessions(data.entries, data.dayStartHour);
    setLocalFirstSessions(localFirst);
    renderSyncCta(data.entries, data.userState);
    renderTierBadge(data.userState);
    renderAuthUI(data.userState);
    renderFooter(data.userState);
    void renderAnkiCard();
    void renderReadingCard();
    void renderRecentlyDeleted();

    if (isLoggedIn) {
      await applyCachedServerStats();

      const activeState = data.userState!.extApiToken
        ? data.userState!
        : (await tryRefreshNonce(data.userState!)) || data.userState!;

      if (activeState.nonce || activeState.extApiToken) {
        const cached = getCachedServerSessions();
        if (cached) {
          const freshPending: PendingEntry[] =
            (await browser.storage.local.get(STORAGE_KEYS.PENDING))[STORAGE_KEYS.PENDING] || [];
          const unsynced = freshPending.filter(e => !e.synced);
          renderServerSessions(cached, unsynced);
          const serverStats = await fetchServerStats(activeState);
          if (serverStats && await isScopeStillCurrent(scope)) applyServerStats(serverStats);
        } else {
          if (!initialLoadDone) showSessionsLoading();
          const [serverStats, serverSessions] = await Promise.all([
            fetchServerStats(activeState),
            fetchServerSessions(activeState)
          ]);
          if (!await isScopeStillCurrent(scope)) return;
          if (serverStats) applyServerStats(serverStats);
          if (serverSessions) {
            cacheServerSessions(serverSessions);
            const freshPending: PendingEntry[] =
              (await browser.storage.local.get(STORAGE_KEYS.PENDING))[STORAGE_KEYS.PENDING] || [];
            const unsynced = freshPending.filter(e => !e.synced);
            renderServerSessions(serverSessions, unsynced);
          } else {
            renderSessions(data.entries);
          }
        }
      } else {
        renderSessions(data.entries);
      }
      if ((activeState.nonce || activeState.extApiToken) && !readingStatsFetched) {
        const readingStats = await fetchReadingStats(activeState);
        if (readingStats && await isScopeStillCurrent(scope)) {
          readingStatsFetched = true;
          setServerReadingStats(readingStats);
          void renderReadingCard();
        }
      }
      renderTierBadge(activeState);
      renderAuthUI(activeState);
      renderFooter(activeState);
    } else {
      renderStats(data.stats);
      renderSessions(data.entries);
      renderTargetStartFromLocal(data.entries);
    }
  } finally {
    initialLoadDone = true;
    isRefreshing = false;
    if (refreshPending) {
      refreshPending = false;
      refresh();
    }
  }
}

document.addEventListener('jp343:refresh', () => refresh());

function setupTabNav(): void {
  const tabs = [
    { btn: document.getElementById('tabBtnStats'), panel: document.getElementById('tabStats') },
    { btn: document.getElementById('tabBtnChannels'), panel: document.getElementById('tabChannels') },
    { btn: document.getElementById('tabBtnSettings'), panel: document.getElementById('tabSettings') }
  ];
  if (tabs.some(t => !t.btn || !t.panel)) return;

  for (const tab of tabs) {
    tab.btn!.addEventListener('click', () => {
      for (const t of tabs) {
        t.btn!.setAttribute('aria-selected', String(t === tab));
        t.panel!.style.display = t === tab ? '' : 'none';
      }
    });
  }

  const urlTab = new URLSearchParams(location.search).get('tab');
  if (urlTab === 'settings') tabs[2].btn!.click();
  if (urlTab === 'blocked' || urlTab === 'channels') tabs[1].btn!.click();
}

function setupCardCollapse(): void {
  browser.storage.local.get(STORAGE_KEYS.COLLAPSED_CARDS).then(result => {
    const collapsed: string[] = result[STORAGE_KEYS.COLLAPSED_CARDS] || [];
    const cards = document.querySelectorAll<HTMLElement>('[data-collapse-id]');
    for (const card of cards) {
      const id = card.dataset.collapseId!;
      if (collapsed.includes(id)) card.classList.add('collapsed');
      const title = card.querySelector('.card-title');
      if (!title) continue;
      title.addEventListener('click', () => {
        card.classList.toggle('collapsed');
        const current = [...document.querySelectorAll<HTMLElement>('[data-collapse-id].collapsed')]
          .map(el => el.dataset.collapseId!);
        browser.storage.local.set({ [STORAGE_KEYS.COLLAPSED_CARDS]: current });
      });
    }
  });
}

window.addEventListener('error', (event) => {
  reportError(event.message || 'Unknown error', event.filename || 'dashboard.ts', event.error?.stack || '', 'dashboard');
});
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  reportError(reason?.message || String(reason), 'dashboard.ts', reason?.stack || '', 'dashboard');
});
window.addEventListener('pagehide', () => { flushErrors(); });

void startTrackingPage(() => {
  setupThemeToggle();
  setupAuthUI();
  setupTabNav();
  setupCardCollapse();

  browser.storage.local.get(STORAGE_KEYS.SETTINGS).then(result => {
    const settings = result[STORAGE_KEYS.SETTINGS];
    applyDashboardBackground(settings?.backgroundEnabled ?? false, settings?.backgroundOpacity ?? 75);
    setupGoalEditor(settings?.dailyGoalMinutes ?? 60);
    applyColorTheme(settings?.colorTheme ?? 'magenta');
  });
  setupSettings();
  setupActivityGoals();
  refresh();
  loadNews();
  browser.runtime.sendMessage({ type: 'ANKI_SYNC_NOW' }).catch(() => {});
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEYS.TRACKING_LEGACY]) void localHistory.refresh();
  if (area === 'local' && changes[STORAGE_KEYS.USER]) {
    document.querySelectorAll('[data-anki-panel]').forEach(panel => panel.dispatchEvent(new Event('anki-account-changed')));
    void renderAnkiCard();
  }
  if (isLoggingOut) return;
  if (area === 'local' && (
    changes[STORAGE_KEYS.PENDING] ||
    changes[STORAGE_KEYS.STATS] ||
    changes[STORAGE_KEYS.USER] ||
    changes[STORAGE_KEYS.SETTINGS] ||
    changes[STORAGE_KEYS.RELOGIN_REQUIRED] ||
    changes[STORAGE_KEYS.GSM_LOCAL] ||
    changes[STORAGE_KEYS.GSM_IMPORT]
  )) {
    if (changes[STORAGE_KEYS.PENDING]) clearRawCache();
    refresh();
  }
  if (area === 'local' && changes[STORAGE_KEYS.CACHED_SERVER_STATS]) {
    void refreshActivityGoals();
  }
  if (area === 'local' && changes[STORAGE_KEYS.ANKI]) {
    void renderAnkiCard();
  }
  if (area === 'local' && READER_SOURCE_LIST.some(s => changes[s.stateKey])) {
    void renderReadingCard();
  }
  if (area === 'local' && changes[STORAGE_KEYS.SETTINGS]) {
    const oldSettings = changes[STORAGE_KEYS.SETTINGS].oldValue;
    const newSettings = changes[STORAGE_KEYS.SETTINGS].newValue;
    if (oldSettings?.colorTheme !== newSettings?.colorTheme) {
      applyColorTheme(newSettings?.colorTheme ?? 'magenta');
    }
    if (oldSettings?.backgroundEnabled !== newSettings?.backgroundEnabled ||
        oldSettings?.backgroundOpacity !== newSettings?.backgroundOpacity) {
      applyDashboardBackground(
        newSettings?.backgroundEnabled ?? false,
        newSettings?.backgroundOpacity ?? 75
      );
    }
  }
  if (area === 'local' && changes[STORAGE_KEYS.AVATAR_DATA]) {
    const avatarEl = document.getElementById('userAvatar') as HTMLImageElement | null;
    if (avatarEl) {
      const newData = changes[STORAGE_KEYS.AVATAR_DATA].newValue;
      if (newData) {
        browser.storage.local.get([STORAGE_KEYS.USER, STORAGE_KEYS.AVATAR_USER_ID]).then(result => {
          const currentUserId = normalizeUserId(result[STORAGE_KEYS.USER]?.userId);
          const cachedUserId = normalizeUserId(result[STORAGE_KEYS.AVATAR_USER_ID]);
          if (cachedUserId === null || cachedUserId === currentUserId) {
            avatarEl.src = newData;
            avatarEl.style.display = '';
          }
        });
      } else {
        avatarEl.src = '/avatar-default.png';
        avatarEl.style.display = '';
      }
    }
  }
});

const onReaderPermissionChange = (perms: { origins?: string[] }): void => {
  if (!readerSourceForOrigins(perms.origins)) return;
  void renderReadingCard();
};
if (browser.permissions?.onAdded) {
  browser.permissions.onAdded.addListener(onReaderPermissionChange);
}
if (browser.permissions?.onRemoved) {
  browser.permissions.onRemoved.addListener(onReaderPermissionChange);
}

// opening the dashboard counts as user input
browser.runtime.sendMessage({ type: 'USER_INPUT' }).catch(() => {});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    refresh();
    browser.runtime.sendMessage({ type: 'ANKI_SYNC_NOW' }).catch(() => {});
  }
});
