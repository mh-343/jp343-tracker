import { markChanges, readSettingsQueue } from '../lib/background/settings-queue';
import type { SettingsQueue } from '../types';
import { setSkippedMusic } from '../lib/background/skipped-music';
import { bindTrackingTransition } from '../lib/background/auth-recovery';
import { initializeTracking, planTrackingChange, trackingScope, pruneTrackingCache, withTrackingOperation } from '../lib/background/tracking-store';
import { tracker, sessionEntry, splitAtSeasonStart } from '../lib/time-tracker';
import { createEntrySync } from '../lib/background/entry-sync';
import { syncDiagnosticsAllowed as isDiagnosticsAllowed, acknowledgeSyncCounts } from '../lib/background/sync-queue';
import { maybeFireStreakRiskNotification } from '../lib/background/streak-notification';
import { withStorageLock } from '../lib/storage-lock';
import { withStatsUpdate } from '../lib/background/stats-snapshot';
import { stableUserId } from '../lib/auth-helpers';
import {
  initSettingsSyncCallbacks,
  syncSettingsToServer,
  pullAndMergeSettingsFromServer,
  getSettingsLastPullTime,
} from '../lib/background/settings-sync';
import { loadPendingEntries } from '../lib/pending-entries';
import { migrateHourlyMinutes } from '../lib/background/hourly-stats';
import { initStatsCallbacks, loadStats, subtractFromStats, seedDailyMinutesByActivity } from '../lib/background/stats-managers';
import {
  initBadgeService,
  scheduleStatusBadgeUpdate,
} from '../lib/badge-service';
import { createBackgroundMessageHandler } from '../lib/background/message-handler';
import { handleShortcutCommand } from '../lib/background/shortcut-commands';
import { initMpchcPoller } from '../lib/background/mpchc-poller';
import { initGsmImport } from '../lib/background/gsm-import';
import { initGsmPoller } from '../lib/background/gsm-poller';
import { syncAnki } from '../lib/background/anki-sync';
import { initContextMenu } from '../lib/background/context-menu';
import { fetchAndCacheServerSessions } from '../lib/server-sessions';
import { fetchAndCacheServerStats, initServerStatsCache } from '../lib/server-stats-cache';
import { captureServerRequestContext, isCredentialStillCurrent, isContextStillCurrent, setServerCacheStartupBarrier } from '../lib/server-cache';
import { initServerDelete, reconcileConfirmedDeletes } from '../lib/background/server-delete';
import { initServerSessionReconcile } from '../lib/background/server-session-reconcile';
import { flushCustomSiteRenames } from '../lib/background/custom-site-names';
import { attemptRecovery, clearReloginHint } from '../lib/background/auth-recovery';
import { clearVoteStateCache, retryQueuedVotes } from '../lib/background/difficulty-messages';
import {
  loadDiagnostics,
  saveDiagnostics,
  recordPlatformMilestone,
  recordError,
  recordBackgroundStartup,
  buildExportReport,
  sendDiagnosticsReport
} from '../lib/diagnostics';
import type { DiagnosticsContext } from '../lib/background/diagnostics-context';
import {
  initChannelSyncCallbacks,
  applyChannelOp as applyChannelOpSync,
  pullFromServer as pullChannelsFromServer,
  flushOpsToServer as flushChannelOps,
  handleChannelFlushAlarm,
  migrateToChannelSync,
} from '../lib/background/channel-sync';
import { syncReaderRegistration, getReaderState, drainCompletionPushes, adoptReaderOwner, readerTakeovers, confirmReaderTakeovers } from '../lib/background/reader-sync';
import { READER_SOURCE_LIST } from '../lib/reader-sources';
import { storePendingEntry } from '../lib/background/pending-store';
import { syncCustomSitesRegistration } from '../lib/background/custom-sites';
import { reinjectTrackedTabs } from '../lib/background/reinject';
import { initPermissionListeners, finalizeRevokedCustomSession } from '../lib/background/permission-listeners';
import type {
  ExtensionMessage,
  PendingEntry,
  TrackingSession,
  JP343UserState,
  ExtensionSettings,
  Platform,
  ExtensionDiagnostics,
  PlatformHealth,
  SavePendingResult
} from '../types';
import { DEFAULT_SETTINGS, STORAGE_KEYS } from '../types';
import { initErrorReporter, reportError, flushErrors } from '../lib/error-reporter';
import { flushDifficultyContrib } from '../lib/background/difficulty-contrib';
import { initAbsence } from '../lib/background/absence';

export default defineBackground(() => {
  const migrated = initializeTracking();
  bindTrackingTransition(planTrackingChange, withTrackingOperation);
  const DEBUG_MODE = import.meta.env.DEV;
  const log = DEBUG_MODE ? console.log.bind(console) : (..._args: unknown[]) => {};

  log('[JP343] Background Service Worker started');

  initErrorReporter();
  self.addEventListener('unhandledrejection', (event) => {
    const reason = (event as PromiseRejectionEvent).reason;
    const message = reason?.message || String(reason);
    const stack = reason?.stack || '';
    reportError(message, 'background.ts', stack, 'background');
  });

  browser.runtime.setUninstallURL('https://jp343.com/uninstall/');

  browser.runtime.onInstalled.addListener((details) => {
    if (details.reason === 'install') {
      void browser.tabs.create({ url: browser.runtime.getURL('/welcome.html') }).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (message === 'No current window') return;
        reportError(message, 'background.ts:welcome', error instanceof Error ? error.stack || '' : '', 'background');
      });
    }
  });

  let inMemoryDiagnostics: ExtensionDiagnostics | null = null;
  let diagnosticsFlushTimeout: ReturnType<typeof setTimeout> | null = null;
  const DIAGNOSTICS_FLUSH_DELAY_MS = 500;

  async function getOrLoadDiagnostics(): Promise<ExtensionDiagnostics> {
    if (!inMemoryDiagnostics) {
      inMemoryDiagnostics = await loadDiagnostics();
    }
    return inMemoryDiagnostics;
  }

  function scheduleDiagnosticsFlush(): void {
    if (diagnosticsFlushTimeout) {
      clearTimeout(diagnosticsFlushTimeout);
    }
    diagnosticsFlushTimeout = setTimeout(async () => {
      if (inMemoryDiagnostics) {
        await saveDiagnostics(inMemoryDiagnostics);
      }
      diagnosticsFlushTimeout = null;
    }, DIAGNOSTICS_FLUSH_DELAY_MS);
  }

  function recordDiagnosticEvent(code: string, platform?: Platform): void {
    isDiagnosticsAllowed().then(allowed => {
      if (!allowed) return;
      return getOrLoadDiagnostics();
    }).then(diagnostics => {
      if (!diagnostics) return;
      if (platform) {
        const milestoneMap: Record<string, keyof PlatformHealth> = {
          'content_script_loaded': 'contentScriptLoaded',
          'player_found': 'playerFound',
          'player_missing': 'playerMissing',
          'metadata_found': 'metadataFound',
          'metadata_missing': 'metadataMissing',
          'video_play_sent': 'videoPlaySent',
          'heartbeat_resume': 'heartbeatResume',
          'ad_state_recovered': 'adStateRecovered',
          'session_discarded': 'sessionDiscarded',
          'unflushed_collected': 'unflushedCollected',
          'unflushed_failed': 'unflushedFailed',
          'pause_debounced': 'pauseDebounced',
          'session_id_retry': 'sessionIdRetry'
        };
        const milestone = milestoneMap[code];
        if (milestone) {
          recordPlatformMilestone(diagnostics, platform, milestone);
        } else {
          recordError(diagnostics, code, platform);
        }
      } else {
        recordError(diagnostics, code);
      }
      scheduleDiagnosticsFlush();
    }).catch(() => {});
  }

  const diagnosticsContext: DiagnosticsContext = {
    recordDiagnosticEvent,
    getDiagnostics: getOrLoadDiagnostics,
    buildExportReport
  };

  const DIAGNOSTICS_SEND_INTERVAL_MS = 24 * 60 * 60 * 1000;

  async function maybeSendDiagnostics(): Promise<void> {
    try {
      const allowed = await isDiagnosticsAllowed();
      if (!allowed) { await acknowledgeSyncCounts({}); return; }

      const diagnostics = await getOrLoadDiagnostics();
      const lastSent = diagnostics.lastReportSent
        ? new Date(diagnostics.lastReportSent).getTime()
        : 0;

      if (Date.now() - lastSent < DIAGNOSTICS_SEND_INTERVAL_MS) return;

      const ok = await sendDiagnosticsReport(diagnostics);
      if (ok) {
        inMemoryDiagnostics = await loadDiagnostics();
        log('[JP343] Diagnostics report sent');
      }
    } catch { /* best-effort */ }
  }

  let cachedSettings: ExtensionSettings | null = null;

  async function fetchAndStoreAvatar(url: string, userId: number): Promise<void> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const response = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);
      if (!response.ok) return;
      const blob = await response.blob();
      const arrayBuffer = await blob.arrayBuffer();
      const bytes = new Uint8Array(arrayBuffer);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const dataUrl = `data:${blob.type};base64,${btoa(binary)}`;
      await browser.storage.local.set({
        [STORAGE_KEYS.AVATAR_DATA]: dataUrl,
        [STORAGE_KEYS.AVATAR_USER_ID]: userId
      });
      log('[JP343] Avatar stored as base64');
    } catch {
      log('[JP343] Avatar fetch failed');
    }
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[STORAGE_KEYS.SETTINGS]) {
      cachedSettings = changes[STORAGE_KEYS.SETTINGS].newValue
        ? { ...changes[STORAGE_KEYS.SETTINGS].newValue }
        : null;
    }
    if (area === 'local' && changes[STORAGE_KEYS.TRACKING_SCOPE]) {
      lastSkippedChannel = null;
      setSkippedMusic(null);
      scheduleStatusBadgeUpdate();
    }
    if (area === 'local' && changes[STORAGE_KEYS.USER]) {
      const oldUser = changes[STORAGE_KEYS.USER].oldValue as JP343UserState | undefined;
      const newUser = changes[STORAGE_KEYS.USER].newValue as JP343UserState | undefined;
      const identityChanged = stableUserId(oldUser) !== stableUserId(newUser);
      if (oldUser && (identityChanged || oldUser.extApiToken !== newUser?.extApiToken)) {
        void clearVoteStateCache();
      }
      const oldUrl = oldUser?.avatarUrlSmall || null;
      const newUrl = newUser?.avatarUrlSmall || null;
      const newUserId = stableUserId(newUser);
      if (oldUrl !== newUrl && newUrl && newUserId) {
        fetchAndStoreAvatar(newUrl, newUserId);
      }
      if (newUserId !== null) {
        void adoptReaderOwner(newUserId);
      }
    }
  });

  async function loadSettings(): Promise<ExtensionSettings> {
    if (cachedSettings) return { ...cachedSettings };
    try {
      const result = await browser.storage.local.get(STORAGE_KEYS.SETTINGS);
      const raw = { ...DEFAULT_SETTINGS, ...result[STORAGE_KEYS.SETTINGS] };
      if ((raw as Record<string, unknown>).hideNonJapanese === undefined) {
        const oldMode = (raw as Record<string, unknown>).japaneseContentMode;
        const oldBool = (raw as Record<string, unknown>).requireJapaneseContent;
        raw.hideNonJapanese = oldMode === 'hide' || oldBool === true;
        raw.trackJapaneseOnly = oldMode === 'track-only';
        delete (raw as Record<string, unknown>).requireJapaneseContent;
        delete (raw as Record<string, unknown>).japaneseContentMode;
        await browser.storage.local.set({ [STORAGE_KEYS.SETTINGS]: raw });
        log('[JP343] Migrated to hideNonJapanese/trackJapaneseOnly');
      }
      raw.dayStartHour = Math.max(0, Math.min(6, raw.dayStartHour || 0));

      // music opt-in applies to new installs only
      const storedSettings = result[STORAGE_KEYS.SETTINGS] as Partial<ExtensionSettings> | undefined;
      if (storedSettings && storedSettings.spotifyContentTypes === undefined) {
        raw.spotifyContentTypes = ['podcast', 'music', 'audiobook'];
        await browser.storage.local.set({ [STORAGE_KEYS.SETTINGS]: raw });
        log('[JP343] Kept music tracking for existing install');
      }

      if (!raw.platformDefaultsMigrated) {
        for (const p of ['twitch', 'nihongojikan', 'asbplayer'] as Platform[]) {
          if (!raw.enabledPlatforms.includes(p)) raw.enabledPlatforms.push(p);
        }
        raw.platformDefaultsMigrated = true;
        await browser.storage.local.set({ [STORAGE_KEYS.SETTINGS]: raw });
        log('[JP343] Enabled default platforms for existing install');
      }

      if (!raw.attentionVisibleActiveMigrated) {
        raw.attentionVisibleActive = true;
        raw.attentionVisibleActiveMigrated = true;
        await browser.storage.local.set({ [STORAGE_KEYS.SETTINGS]: raw });
        log('[JP343] Visible-without-focus counts active');
      }

      let migrated = false;

      // Normalize @handle → UC-ID within each list
      for (const list of [raw.blockedChannels, raw.whitelistedChannels] as Array<Array<{ channelId: string; channelName: string; channelUrl?: string | null }>>) {
        const ucByName = new Map<string, string>();
        const ucByUrl = new Map<string, string>();
        for (const c of list) {
          if (c.channelId.startsWith('UC')) {
            ucByName.set(c.channelName, c.channelId);
            if (c.channelUrl) {
              const handleMatch = c.channelUrl.match(/\/@([^/?#]+)/);
              if (handleMatch) ucByUrl.set(`@${handleMatch[1]}`, c.channelId);
            }
          }
        }
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].channelId.startsWith('@')) {
            const ucId = ucByUrl.get(list[i].channelId) || ucByName.get(list[i].channelName);
            if (ucId) {
              list.splice(i, 1);
              migrated = true;
            }
          }
        }
      }

      // Cross-list dedup: same channel in both blocked + whitelisted
      if (raw.blockedChannels.length > 0 && raw.whitelistedChannels.length > 0) {
        type ChannelEntry = { channelId: string; channelName: string; channelUrl?: string | null; blockedAt?: string; whitelistedAt?: string };
        const blockedMap = new Map<string, ChannelEntry>();
        const whitelistedMap = new Map<string, ChannelEntry>();
        for (const c of raw.blockedChannels as ChannelEntry[]) blockedMap.set(c.channelId, c);
        for (const c of raw.whitelistedChannels as ChannelEntry[]) whitelistedMap.set(c.channelId, c);

        // Match @handle to UC-ID via channelUrl
        const handleToUc = new Map<string, string>();
        for (const c of [...raw.blockedChannels, ...raw.whitelistedChannels] as ChannelEntry[]) {
          if (c.channelId.startsWith('UC') && c.channelUrl) {
            const m = c.channelUrl.match(/\/@([^/?#]+)/);
            if (m) handleToUc.set(`@${m[1]}`, c.channelId);
          }
        }

        for (const [handleId, ucId] of handleToUc) {
          const inBlocked = blockedMap.has(handleId) || blockedMap.has(ucId);
          const inWhitelisted = whitelistedMap.has(handleId) || whitelistedMap.has(ucId);
          if (inBlocked && inWhitelisted) {
            const bEntry = blockedMap.get(handleId) || blockedMap.get(ucId);
            const wEntry = whitelistedMap.get(handleId) || whitelistedMap.get(ucId);
            const bTime = bEntry?.blockedAt || '';
            const wTime = wEntry?.whitelistedAt || '';
            // Most recent action wins
            if (wTime > bTime) {
              blockedMap.delete(handleId);
              blockedMap.delete(ucId);
            } else {
              whitelistedMap.delete(handleId);
              whitelistedMap.delete(ucId);
            }
            migrated = true;
          }
        }

        if (migrated) {
          raw.blockedChannels = [...blockedMap.values()];
          raw.whitelistedChannels = [...whitelistedMap.values()];
        }
      }

      if (migrated) {
        await browser.storage.local.set({ [STORAGE_KEYS.SETTINGS]: raw });
        log('[JP343] Deduplicated channel entries (within-list + cross-list)');
      }
      cachedSettings = raw;
      return { ...cachedSettings };
    } catch (error) {
      log('[JP343] Failed to load settings:', error);
      return { ...DEFAULT_SETTINGS };
    }
  }

  async function saveSettingsLocked(settings: ExtensionSettings, queue: SettingsQueue): Promise<void> {
    await browser.storage.local.set({ [STORAGE_KEYS.SETTINGS]: settings, [STORAGE_KEYS.SETTINGS_QUEUE]: queue });
    cachedSettings = { ...settings };
  }

  async function latestSettings(): Promise<ExtensionSettings> {
    const defaults = await loadSettings();
    const stored = await browser.storage.local.get(STORAGE_KEYS.SETTINGS);
    return { ...DEFAULT_SETTINGS, ...defaults, ...stored[STORAGE_KEYS.SETTINGS] as ExtensionSettings };
  }

  async function saveSettings(patch: Partial<ExtensionSettings>, revision?: string): Promise<ExtensionSettings> {
    return withStorageLock(async () => {
      const scope = trackingScope();
      if (revision !== undefined && scope.revision !== revision) throw new Error('Account changed');
      const current = await latestSettings();
      const queue = await readSettingsQueue();
      const guest = scope.owner.startsWith('anonymous:');
      const changed = markChanges(queue, current, patch, guest);
      const settings = { ...current, ...patch };
      await saveSettingsLocked(settings, queue);
      if (changed && !guest) void syncSettingsToServer().catch(() => {});
      return settings;
    });
  }

  async function onAuthFailure(): Promise<void> {
    log('[JP343] Auth failure, attempting recovery');
    await attemptRecovery();
  }

  async function onAuthSuccess(): Promise<void> {
    await clearReloginHint();
  }

  initSettingsSyncCallbacks({ log, loadSettings: latestSettings, saveSettings: saveSettingsLocked, pullChannelsFromServer, onAuthFailure, onAuthSuccess });
  initStatsCallbacks({ log, loadSettings });
  initServerSessionReconcile({ log, loadSettings });
  initServerStatsCache({ onAuthFailure, onAuthSuccess });
  initServerDelete({ log, loadSettings });
  setServerCacheStartupBarrier(migrated.then(reconcileConfirmedDeletes));

  (async () => {
    if (await isDiagnosticsAllowed()) {
      const diagnostics = await getOrLoadDiagnostics();
      const manifest = browser.runtime.getManifest();
      recordBackgroundStartup(diagnostics, manifest.version);
      await saveDiagnostics(diagnostics);
      log('[JP343] Diagnostics initialized, SW restarts:', diagnostics.serviceWorkerRestarts);
      maybeSendDiagnostics();
    }
  })().catch(() => {});

  async function savePendingEntry(entry: PendingEntry, bypassMusicSkip = false): Promise<SavePendingResult> {
    const result = await withStatsUpdate(() => storePendingEntry(entry, bypassMusicSkip, { loadSettings, log }));
    void triggerSync();
    return result;
  }

  const syncEntriesDirect = createEntrySync({
    recover: attemptRecovery,
    onAuthenticated: () => { void drainCompletionPushes(); },
    completedProjects: async () => {
      const completed = new Set<string>();
      for (const source of READER_SOURCE_LIST) {
        const state = await getReaderState(source);
        for (const [id, done] of Object.entries(state.completedVolumes ?? {})) {
          if (done) completed.add(`ext_${source.platform}_${id}`);
        }
      }
      return completed;
    },
    takeovers: readerTakeovers,
    onTakeoverAccepted: projectIds => { void confirmReaderTakeovers(projectIds); },
    onSuccess: channelIds => {
      void clearReloginHint();
      void retryQueuedVotes(channelIds);
      void fetchAndCacheServerStats(true);
    },
    onSettled: () => {
      scheduleStatusBadgeUpdate();
      fetchAndCacheServerSessions().catch(() => {});
      flushCustomSiteRenames({ saveSessionState }).catch(() => {});
    }
  });

  async function triggerSync(): Promise<void> {
    try { await syncEntriesDirect(); }
    catch (error) { log('[JP343] Sync error:', error); }
  }

  function createAlarmSafe(name: string, options: { periodInMinutes: number }): void {
    try {
      browser.alarms.create(name, options);
    } catch (error) {
      log('[JP343] Alarm create failed:', name, error);
    }
  }

  createAlarmSafe('jp343-auto-sync-retry', { periodInMinutes: 5 });
  createAlarmSafe('jp343-cleanup-synced', { periodInMinutes: 360 });
  createAlarmSafe('jp343-diagnostics-send', { periodInMinutes: 360 });
  createAlarmSafe('jp343-error-flush', { periodInMinutes: 1 });
  createAlarmSafe('jp343-streak-risk-check', { periodInMinutes: 60 });
  createAlarmSafe('jp343-difficulty-contrib-flush', { periodInMinutes: 720 });

  void syncAnki();

  browser.alarms.onAlarm.addListener(async (alarm) => {
    await recoveryReady;
    if (alarm.name === 'jp343-auto-sync-retry') {
      void syncAnki();
      await triggerSync();
      fetchAndCacheServerStats().catch(() => {});
      await pullAndMergeSettingsFromServer().catch(() => {});
      flushChannelOps().catch(() => {});
      void retryQueuedVotes();
    }
    if (alarm.name === 'jp343-channel-flush') {
      handleChannelFlushAlarm().catch(() => {});
    }
    if (alarm.name === 'jp343-diagnostics-send') {
      maybeSendDiagnostics();
    }
    if (alarm.name === 'jp343-error-flush') {
      flushErrors().catch(() => {});
    }
    if (alarm.name === 'jp343-streak-risk-check') {
      maybeFireStreakRiskNotification(loadSettings, loadStats, () => fetchAndCacheServerStats(true)).catch(() => {});
    }
    if (alarm.name === 'jp343-difficulty-contrib-flush') {
      flushDifficultyContrib().catch(() => {});
    }
    if (alarm.name === 'jp343-cleanup-synced') {
      await withStorageLock(async () => {
        const pending = await loadPendingEntries();
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        await pruneTrackingCache(cutoff);
        const cleaned = pending.filter(e =>
          !e.synced || !e.syncedAt || new Date(e.syncedAt).getTime() > cutoff
        );
        if (cleaned.length < pending.length) {
          await browser.storage.local.set({ [STORAGE_KEYS.PENDING]: cleaned });
          log('[JP343] Cleanup: ' + (pending.length - cleaned.length) + ' old synced entries removed');
        }
      }).catch(() => {});
    }
    if (alarm.name === 'jp343-check') return withTrackingOperation(async () => {
      const session = tracker.getCurrentSession();
      if (session) {
        // a playing tab is cut with its next delta
        if (session.isPaused || Date.now() - session.lastUpdate > 30_000) tracker.splitAtSeasonStart(Date.now());
        await saveSessionState(session);
        log('[JP343] Periodic save - Session saved:', session.title, Math.round(session.accumulatedMs / 1000), 's');

        if (session.isPaused && (Date.now() - session.lastUpdate) > MAX_RESTORE_AGE_MS) {
          log('[JP343] Stale session detected (>4h paused) - finalizing');
          const entry = tracker.finalizeSession();
          if (entry) {
            await savePendingEntry(entry);
          }
          await saveSessionState(null);
          scheduleStatusBadgeUpdate();
        }
      }

      const pending = await loadPendingEntries();
      log('[JP343] Periodic check - Pending entries:', pending.length);
    });
  });

  let seasonPart: PendingEntry | null = null;
  tracker.onSeasonSplit = entry => {
    seasonPart = entry;
    void saveSessionState(tracker.getCurrentSession());
  };

  // false: the stored session still holds the old part, keep it
  async function saveSeasonPart(): Promise<boolean> {
    const part = seasonPart;
    if (!part) return true;
    if (await savePendingEntry(part) === 'error' && part.trackingOwner === trackingScope().owner) return false;
    if (seasonPart === part) seasonPart = null;
    return true;
  }

  async function saveSessionState(session: TrackingSession | null): Promise<void> {
    if (!await saveSeasonPart()) return;
    try {
      await withStorageLock(async () => {
        if (tracker.getCurrentSession() !== session) return;
        if (session) session.trackingOwner ??= trackingScope().owner;
        await browser.storage.local.set({ [STORAGE_KEYS.SESSION]: session });
      });
    } catch (error) {
      log('[JP343] Failed to save session state:', error);
    }
    updateTrackingMenu();
  }

  async function ensureFreshSettings(): Promise<void> {
    const pullAge = Date.now() - await getSettingsLastPullTime();
    if (pullAge > 60000) {
      await pullAndMergeSettingsFromServer().catch(() => {});
    }
  }

  initBadgeService(loadSettings);
  scheduleStatusBadgeUpdate();

  const recoveryReady = withTrackingOperation(async () => {
    await recoverSession();
    await initAbsence();
  });

  browser.runtime.onInstalled.addListener((details) => {
    if (details.reason !== 'update') return;
    // Resume tracking in open tabs.
    return recoveryReady.then(() => reinjectTrackedTabs(log));
  });

  initPermissionListeners({ log, savePendingEntry, saveSessionState });
  initMpchcPoller({ savePendingEntry, createAlarmSafe, onStatusChange: scheduleStatusBadgeUpdate });
  const gsmDeps = { createAlarmSafe, recover: attemptRecovery, loadSettings, onServerChanged: () => { void fetchAndCacheServerStats(true); } };
  initGsmPoller(gsmDeps);
  initGsmImport(gsmDeps);

  let lastSkippedChannel: { channelId: string; channelName: string; channelUrl: string | null } | null = null;

  initChannelSyncCallbacks({
    logger: log,
    onSettingsWritten: (settings) => { cachedSettings = { ...settings }; },
  });

  const handleMessage = createBackgroundMessageHandler({
    log,
    loadSettings,
    saveSettings,
    ensureFreshSettings,
    applyChannelOp: applyChannelOpSync,
    savePendingEntry,
    saveSessionState,
    loadStats,
    subtractFromStats,
    syncEntriesDirect,
    pullAndMergeSettingsFromServer,
    fetchAndCacheServerStats,
    recoveryReady,
    setLastSkippedChannel: (info) => { lastSkippedChannel = info; },
    getLastSkippedChannel: () => lastSkippedChannel,
    fetchAndStoreAvatar,
    pullChannelsFromServer,
    finalizeRevokedCustomOrigins: (origins: string[]) =>
      finalizeRevokedCustomSession(origins, { savePendingEntry, saveSessionState }),
  }, diagnosticsContext);

  browser.runtime.onMessage.addListener((message: ExtensionMessage, sender, sendResponse) => {
    handleMessage(message, sender).then(
      sendResponse,
      () => sendResponse({ success: false, error: 'Internal error' })
    );
    return true;
  });

  if (browser.commands?.onCommand) {
    browser.commands.onCommand.addListener((command: string) => {
      handleShortcutCommand(command, handleMessage);
    });
  }

  const updateTrackingMenu = initContextMenu({
    recoveryReady,
    saveSessionState,
    savePendingEntry
  });

  const MAX_RESTORE_AGE_MS = 4 * 60 * 60 * 1000;

  const VALID_PLATFORMS = ['youtube', 'netflix', 'crunchyroll', 'primevideo', 'disneyplus', 'cijapanese', 'nihongojikan', 'spotify', 'twitch', 'asbplayer', 'generic'];
  const MIN_VALID_TIMESTAMP = 1704067200000;

  function isValidSavedSession(session: unknown): session is TrackingSession {
    if (!session || typeof session !== 'object') return false;
    const s = session as Record<string, unknown>;
    return (
      typeof s.title === 'string' &&
      typeof s.url === 'string' &&
      typeof s.startTime === 'number' && s.startTime > MIN_VALID_TIMESTAMP &&
      typeof s.accumulatedMs === 'number' && s.accumulatedMs >= 0 &&
      typeof s.lastUpdate === 'number' && s.lastUpdate > MIN_VALID_TIMESTAMP &&
      typeof s.isActive === 'boolean' &&
      typeof s.isPaused === 'boolean' &&
      typeof s.platform === 'string' && VALID_PLATFORMS.includes(s.platform as string)
    );
  }

  async function recoverSession(): Promise<void> {
    try {
    const result = await browser.storage.local.get(STORAGE_KEYS.SESSION);
    const savedSession = result[STORAGE_KEYS.SESSION];

    if (!savedSession) {
      return;
    }

    if (!isValidSavedSession(savedSession)) {
      await saveSessionState(null);
      return;
    }

    if (savedSession.trackingOwner !== trackingScope().owner) return;
    const now = Date.now();
    const gap = now - savedSession.lastUpdate;
    const timerRuns = savedSession.platform === 'generic' && !savedSession.customSiteHost && savedSession.isActive && !savedSession.isPaused;
    const seasonPart = splitAtSeasonStart(savedSession, now, timerRuns && gap > 0 && gap < MAX_RESTORE_AGE_MS ? gap : 0);
    if (seasonPart && await savePendingEntry(seasonPart) === 'error') throw new Error('Session recovery failed');
    const sessionAge = Date.now() - savedSession.lastUpdate;

    if (sessionAge < MAX_RESTORE_AGE_MS) {
      if (savedSession.platform === 'generic') {
        if (savedSession.customSiteHost) {
          savedSession.isActive = false;
          savedSession.isPaused = true;
          tracker.restoreSession(savedSession);
          scheduleStatusBadgeUpdate();
          return;
        }
        if (savedSession.isActive && !savedSession.isPaused && sessionAge > 0) {
          savedSession.accumulatedMs += sessionAge;
          log('[JP343] Recovery: Manual session gap compensation:', Math.round(sessionAge / 1000), 's');
        }
        tracker.restoreSession(savedSession);
        if (seasonPart) await saveSessionState(tracker.getCurrentSession());
        log('[JP343] Recovery: Generic session restored (age:', Math.round(sessionAge / 1000), 's)');
        scheduleStatusBadgeUpdate();
        return;
      }

      if (savedSession.tabId) {
        try {
          await browser.tabs.get(savedSession.tabId);
        } catch {
          log('[JP343] Recovery: Tab gone - finalizing session');
          if (savedSession.accumulatedMs >= 60000) {
            const result = await savePendingEntry(sessionEntry(savedSession));
            if (result === 'error') throw new Error('Session recovery failed');
          }
          await saveSessionState(null);
          scheduleStatusBadgeUpdate();
          return;
        }
      }

      tracker.restoreSession(savedSession);
      const restored = tracker.getCurrentSession();
      if (restored) {
        restored.isActive = false;
        restored.isPaused = true;
      }
      await saveSessionState(restored);
      log('[JP343] Recovery: Video session restored as paused (age:', Math.round(sessionAge / 1000), 's)');
      scheduleStatusBadgeUpdate();
      return;
    }

    if (savedSession.accumulatedMs < 60000) {
      await saveSessionState(null);
      return;
    }

    const entry = sessionEntry(savedSession);
    if (await savePendingEntry(entry) === 'error') throw new Error('Session recovery failed');
    await saveSessionState(null);
    log('[JP343] Recovery: Previous session recovered:', entry.project, entry.duration_min, 'min');
    } catch (error) {
      log('[JP343] Error during session recovery:', error);
      throw error;
    }
  }

  void migrated.then(() => withStorageLock(migrateHourlyMinutes)).catch(() => {});
  fetchAndCacheServerStats(true);
  fetchAndCacheServerSessions(true);

  // Channel sync: migration + init on SW start
  migrateToChannelSync().catch(() => {});

  // Readers: reconcile runtime registration
  for (const source of READER_SOURCE_LIST) {
    migrated.then(() => syncReaderRegistration(source)).catch(() => {});
  }

  syncCustomSitesRegistration().catch(() => {});

  void migrated.then(() => seedDailyMinutesByActivity());
  (async function migrateLocalHubBgFlag(): Promise<void> {
    const flagRes = await browser.storage.local.get(STORAGE_KEYS.MIGRATED_HUB_BG);
    if (flagRes[STORAGE_KEYS.MIGRATED_HUB_BG]) return;

    const settingsRes = await browser.storage.local.get(STORAGE_KEYS.SETTINGS);
    const settings = settingsRes[STORAGE_KEYS.SETTINGS] as (ExtensionSettings & { backgroundEnabledHub?: boolean }) | undefined;
    if (!settings || !('backgroundEnabledHub' in settings)) {
      await browser.storage.local.set({ [STORAGE_KEYS.MIGRATED_HUB_BG]: true });
      return;
    }

    const context = await captureServerRequestContext();
    if (context?.credentialKind !== 'token') return;
    let serverHasMigration = false;
    try {
      serverHasMigration = await pullAndMergeSettingsFromServer();
    } catch { return; }
    if (!serverHasMigration) return;

    if (!await isContextStillCurrent(context) || !await isCredentialStillCurrent(context)) return;

    if (settings.backgroundEnabledHub === true) {
      try {
        const response = await fetch(context.ajaxUrl, {
          credentials: 'omit',
          method: 'POST',
          body: new URLSearchParams({
            action: 'jp343_extension_push_settings',
            ext_api_token: context.credential,
            hub_background_enabled: '1',
          }),
        });
        if (!response.ok || (await response.json()).success !== true) return;
      } catch { return; }
    }

    await withStorageLock(async () => {
      if (!await isContextStillCurrent(context) || !await isCredentialStillCurrent(context)) return;
      const cleaned = await latestSettings();
      delete (cleaned as ExtensionSettings & { backgroundEnabledHub?: boolean }).backgroundEnabledHub;
      await browser.storage.local.set({ [STORAGE_KEYS.SETTINGS]: cleaned, [STORAGE_KEYS.MIGRATED_HUB_BG]: true });
    });
    log('[JP343] Hub BG flag migrated to server');
  })().catch(() => {});

  createAlarmSafe('jp343-check', { periodInMinutes: 5 });

  browser.tabs.onRemoved.addListener(async (tabId) => {
    return withTrackingOperation(async () => {
      await recoveryReady;
      const session = tracker.getCurrentSession();
      if (session && session.tabId === tabId) {
        log('[JP343] Tab closed - saving session');
        const entry = tracker.finalizeSession();
        if (entry) {
          await savePendingEntry(entry);
        }
        await saveSessionState(null);
        scheduleStatusBadgeUpdate();
      }
    });
  });

  browser.tabs.onUpdated.addListener(async (tabId, changeInfo, _tab) => {
    return withTrackingOperation(async () => {
      if (!changeInfo.url) return;
      await recoveryReady;

      const session = tracker.getCurrentSession();
      if (!session || session.tabId !== tabId) return;

      if (session.platform === 'generic') {
        try {
          const sessionDomain = new URL(session.url).hostname;
          const newDomain = new URL(changeInfo.url).hostname;
          if (sessionDomain !== newDomain) {
            log('[JP343] Domain changed - saving custom site session');
            const entry = tracker.finalizeSession();
            if (entry) {
              await savePendingEntry(entry);
            }
            await saveSessionState(null);
            scheduleStatusBadgeUpdate();
          } else {
            tracker.updateSessionUrl(changeInfo.url);
            const updatedSession = tracker.getCurrentSession();
            await saveSessionState(updatedSession);
            log('[JP343] Navigation within domain - session continues');
          }
        } catch {
          const entry = tracker.finalizeSession();
          if (entry) {
            await savePendingEntry(entry);
          }
          await saveSessionState(null);
          scheduleStatusBadgeUpdate();
        }
      } else {
        const platformDomains: Record<string, RegExp> = {
          youtube: /youtube\.com/,
          netflix: /netflix\.com/,
          crunchyroll: /crunchyroll\.com/,
          primevideo: /primevideo\.com|amazon\.\w+/,
          disneyplus: /disneyplus\.com/,
          spotify: /open\.spotify\.com/,
          asbplayer: /app\.asbplayer\.dev/,
        };
        const samePlatform = platformDomains[session.platform]?.test(changeInfo.url);
        if (!samePlatform) {
          log('[JP343] Navigated away from platform - saving session');
          const entry = tracker.finalizeSession();
          if (entry) {
            await savePendingEntry(entry);
          }
          await saveSessionState(null);
          scheduleStatusBadgeUpdate();
        }
      }
    });
  });

  browser.tabs.onActivated.addListener(async (activeInfo) => {
    await recoveryReady;
    const session = tracker.getCurrentSession();
    if (!session) return;
    if (session.tabId === activeInfo.tabId) return;

    try {
      await browser.tabs.sendMessage(activeInfo.tabId, { type: 'TAB_ACTIVATED' });
    } catch {
      setTimeout(async () => {
        try {
          await browser.tabs.sendMessage(activeInfo.tabId, { type: 'TAB_ACTIVATED' });
        } catch { /* no content script */ }
      }, 2000);
    }
  });

});
