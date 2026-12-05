import type { ActivityType, AttentionPreference, ExtensionMessage, LangSignalSource, Platform, TrackingSession, VideoState } from '../../types';
import { activityAllowsPassive } from '../../types';
import { loadPendingEntries } from '../pending-entries';
import { shouldSkipYoutubeMusic } from '../youtube-music';
import { setSkippedMusic, getSkippedMusic } from './skipped-music';
import { sessionOwnsId, tracker } from '../time-tracker';
import { applyAttentionSample } from './attention-machine';
import { scheduleStatusBadgeUpdate } from '../badge-service';
import { detectJapaneseEvidence, isJapaneseContent } from '../language-detection';
import { fetchOembedTitle, isChannelInList } from '../youtube-utils';
import { sameChannel } from '../channel-identity';
import { getReaderState } from './reader-sync';
import type { ReaderSource } from '../reader-sources';
import { READER_SOURCE_LIST, readerOriginHost } from '../reader-sources';
import { getCustomSitesState, allowedCustomSiteHost } from './custom-sites';
import { getPlayerLive } from './mpchc-live';
import { applyCustomSiteRename, getCustomSiteName, normalizeCustomTitle } from './custom-site-names';
import type { BackgroundMessageContext } from './message-context';
import { isPlatformDisabled, platformForUrl } from '../platform-toggles';

const jpCheckCache = new Map<string, LangSignalSource | null>();

export function isJapaneseGatedPlatform(platform: Platform): boolean {
  return platform === 'youtube' || platform === 'twitch';
}

function isReaderHost(url: string, source: ReaderSource): boolean {
  try {
    const hostname = new URL(url).hostname;
    return source.origins.some(o => readerOriginHost(o) === hostname);
  } catch {
    return false;
  }
}

async function checkJapaneseVideo(state: VideoState): Promise<LangSignalSource | null> {
  const direct = detectJapaneseEvidence(state);
  if (direct) return direct;
  if (!state.videoId || state.platform !== 'youtube') return null;
  if (jpCheckCache.has(state.videoId)) return jpCheckCache.get(state.videoId)!;
  try {
    const title = await fetchOembedTitle(state.videoId);
    const result = isJapaneseContent(title ?? '') ? 'script' : null;
    jpCheckCache.set(state.videoId, result);
    return result;
  } catch {
    jpCheckCache.set(state.videoId, null);
    return null;
  }
}

// generic sessions belong to one frame
function isForeignGenericFrame(
  session: TrackingSession | null,
  messageSender: Browser.runtime.MessageSender
): boolean {
  if (!session || session.platform !== 'generic') return false;
  if (session.customSiteFrameId === undefined || messageSender.frameId === undefined) return false;
  return session.customSiteFrameId !== messageSender.frameId;
}

// subframes must match a granted site themselves
function customSiteCandidateUrls(
  stateUrl: string,
  messageSender: Browser.runtime.MessageSender
): Array<string | undefined> {
  const inSubframe = typeof messageSender.frameId === 'number' && messageSender.frameId > 0;
  if (!inSubframe) return [stateUrl, messageSender.url];
  const senderIsHttp = !!messageSender.url && /^https?:\/\//.test(messageSender.url);
  return senderIsHttp ? [messageSender.url] : [stateUrl];
}

export function endTargetsSession(
  message: ExtensionMessage,
  sessionId: string,
  sessionVideoId: string | null,
  previousIds?: string[]
): boolean {
  const messageSessionId = 'sessionId' in message ? message.sessionId : undefined;
  if (messageSessionId !== undefined) {
    return messageSessionId === sessionId || (previousIds?.includes(messageSessionId) ?? false);
  }
  const messageVideoId = 'videoId' in message ? message.videoId : undefined;
  if (messageVideoId === undefined || sessionVideoId === null) return true;
  return messageVideoId === sessionVideoId;
}

export function endStateBelongsToSession(
  message: ExtensionMessage,
  sessionId: string,
  sessionVideoId: string | null,
  previousIds?: string[]
): boolean {
  if (!endTargetsSession(message, sessionId, sessionVideoId, previousIds)) return false;
  const messageVideoId = 'videoId' in message ? message.videoId : undefined;
  if (messageVideoId !== undefined && messageVideoId !== sessionVideoId) return false;
  const stateVideoId = 'state' in message ? message.state?.videoId : undefined;
  if (stateVideoId != null && sessionVideoId !== null && stateVideoId !== sessionVideoId) return false;
  return true;
}

export async function collectUnflushedTime(
  session: TrackingSession,
  recordDiagnostic?: (code: string, platform?: string) => void
): Promise<void> {
  if (!session.tabId || session.platform === 'generic') return;
  try {
    const response = await browser.tabs.sendMessage(session.tabId, { type: 'GET_CONTENT_TIME' });
    if (response && typeof response.unflushedMs === 'number' && sessionOwnsId(session, response.sessionId) && response.unflushedMs > 0) {
      tracker.addDelta(response.unflushedMs, session.id);
      recordDiagnostic?.('unflushed_collected', session.platform);
    }
  } catch {
    recordDiagnostic?.('unflushed_failed', session.platform);
  }
}

function maybeRecoverAdState(
  state: VideoState,
  platform: Platform,
  recordDiagnostic?: (code: string, platform?: string) => void,
  emitDiagnostic = false
): void {
  if (state.isAd !== false || !tracker.isAdPlaying()) return;
  tracker.onAdEnd();
  scheduleStatusBadgeUpdate();
  if (emitDiagnostic) recordDiagnostic?.('ad_state_recovered', platform);
}

async function renameActiveCustomSiteSession(
  session: TrackingSession,
  rawTitle: string,
  context: BackgroundMessageContext
): Promise<unknown> {
  const normalized = normalizeCustomTitle(rawTitle);
  if (!normalized || !session.videoId) {
    return { success: false, error: 'Name cannot be empty' };
  }
  const result = await applyCustomSiteRename(session.videoId, normalized, {
    saveSessionState: context.saveSessionState
  }, {
    originalLabelHint: session.title,
    hostHint: session.customSiteHost
  });
  return {
    success: result.ok,
    data: { title: result.title, localOnly: result.localOnly, pendingServerSync: result.pendingServerSync },
    error: result.error
  };
}

async function applyAttentionChoice(
  session: TrackingSession,
  attention: AttentionPreference,
  context: BackgroundMessageContext
): Promise<unknown> {
  if (attention !== 'auto' && !activityAllowsPassive(session.activityType)) {
    return { success: false, error: 'Reading and speaking sessions count as active' };
  }
  if (attention === 'auto') {
    tracker.resumeAutoAttention();
  } else {
    session.attentionOverride = attention;
    session.attention = attention;
  }
  await context.saveSessionState(session);
  const settings = await context.loadSettings();
  settings.attentionPreference = attention;
  await context.saveSettings(settings);
  return { success: true };
}

export async function handleTrackingMessage(
  message: ExtensionMessage,
  messageSender: Browser.runtime.MessageSender,
  context: BackgroundMessageContext,
  recordDiagnostic?: (code: string, platform?: string) => void
): Promise<unknown> {
  await context.recoveryReady;
  const senderTabId = messageSender.tab?.id;
  const activeSession = tracker.getCurrentSession();
  const isWrongTab = activeSession && senderTabId && activeSession.tabId !== senderTabId;

  switch (message.type) {
    case 'VIDEO_PLAY': {
      const settings = await context.loadSettings();
      if (!settings.enabled) {
        context.log('[JP343] Tracking disabled - ignoring VIDEO_PLAY');
        return { success: true, skipped: true };
      }

      if ('state' in message && message.state && typeof message.state === 'object') {
        if (isPlatformDisabled(settings, message.state.platform)) return { success: true, skipped: true };
        let customSiteGrantHost: string | null = null;
        if (message.state.platform === 'generic' && message.state.videoId?.startsWith('cs_')) {
          customSiteGrantHost = await allowedCustomSiteHost(
            customSiteCandidateUrls(message.state.url, messageSender)
          );
          if (!customSiteGrantHost) {
            context.log('[JP343] Custom site removed - ignoring VIDEO_PLAY');
            return { success: true, skipped: true };
          }
        }
        const channelId = message.state.channelId;
        if (channelId && isChannelInList(settings.blockedChannels, channelId, message.state.channelUrl)) {
          if (settings.trackJapaneseOnly && isJapaneseGatedPlatform(message.state.platform)) {
            context.setLastSkippedChannel({
              channelId,
              channelName: message.state.channelName || channelId,
              channelUrl: message.state.channelUrl
            });
          }
          context.log('[JP343] Channel blocked - ignoring VIDEO_PLAY:', channelId);
          return { success: true, skipped: true, blocked: true };
        }

        if (message.state.platform === 'spotify' && message.state.contentType) {
          if (!settings.spotifyContentTypes?.includes(message.state.contentType)) {
            context.log('[JP343] Spotify content type blocked:', message.state.contentType);
            return { success: true, skipped: true, blocked: true };
          }
        }

        if (shouldSkipYoutubeMusic(message.state, settings)) {
          setSkippedMusic({ videoId: message.state.videoId, title: message.state.title || '' });
          context.setLastSkippedChannel(null);
          context.log('[JP343] YouTube music skipped (opt-out)');
          return { success: true, skipped: true, blocked: true };
        }

        // recorded even when the filter is off
        let langEvidence = detectJapaneseEvidence(message.state);

        if (
          settings.trackJapaneseOnly &&
          isJapaneseGatedPlatform(message.state.platform)
        ) {
          const isWhitelisted = channelId &&
            isChannelInList(settings.whitelistedChannels, channelId, message.state.channelUrl);
          if (!isWhitelisted && message.state.title) {
            const gateEvidence = await checkJapaneseVideo(message.state);
            if (gateEvidence) langEvidence = gateEvidence;
            if (!gateEvidence) {
              if (channelId) {
                context.setLastSkippedChannel({
                  channelId,
                  channelName: message.state.channelName || channelId,
                  channelUrl: message.state.channelUrl
                });
              }
              context.log('[JP343] Non-JP content skipped (track-only mode)');
              return { success: true, skipped: true };
            }
          }
        }

        const currentSession = tracker.getCurrentSession();
        if (currentSession && currentSession.url !== message.state.url) {
          await collectUnflushedTime(currentSession, recordDiagnostic);
          const previousEntry = tracker.finalizeSession();
          if (previousEntry) {
            await context.savePendingEntry(previousEntry);
            context.log('[JP343] Previous session saved on video switch:', previousEntry.project, previousEntry.duration_min, 'min');
          } else {
            recordDiagnostic?.('session_discarded', currentSession.platform);
          }
        }

        if (!message.state.thumbnailUrl) {
          const pending = await loadPendingEntries();
          for (let i = pending.length - 1; i >= 0; i--) {
            if (pending[i].thumbnail && pending[i].url === message.state.url) {
              message.state.thumbnailUrl = pending[i].thumbnail;
              context.log('[JP343] Thumbnail carried over from previous entry');
              break;
            }
          }
        }

        context.setLastSkippedChannel(null);
        setSkippedMusic(null);
        let customSiteName: string | null = null;
        if (message.state.platform === 'generic' && message.state.videoId?.startsWith('cs_')) {
          customSiteName = await getCustomSiteName(message.state.videoId);
          if (customSiteName) message.state.title = customSiteName;
        }
        const tabId = ('tabId' in message ? message.tabId : undefined) || messageSender.tab?.id;
        const session = tracker.startSession(message.state, tabId, undefined, settings.attentionPreference ?? 'auto');
        if (!session.trackingMode) {
          session.trackingMode = settings.trackJapaneseOnly ? 'jp_only' : 'all';
        }
        if (langEvidence) tracker.updateSessionLangSignal(langEvidence);
        if (message.state.platform === 'generic') {
          try { session.customSiteHost = new URL(message.state.url).hostname; } catch { session.customSiteHost = message.state.url; }
          if (customSiteGrantHost) session.customSiteGrantHost = customSiteGrantHost;
          if (typeof messageSender.frameId === 'number') session.customSiteFrameId = messageSender.frameId;
        }
        if (customSiteName) {
          tracker.updateSessionTitle(customSiteName);
        }
        maybeRecoverAdState(message.state, message.state.platform, recordDiagnostic, false);
        await context.saveSessionState(session);
        scheduleStatusBadgeUpdate();
      }
      return { success: true, sessionId: tracker.getSessionId() };
    }

    case 'VIDEO_PAUSE': {
      if (isWrongTab) return { success: true };
      const pauseSessionId = 'sessionId' in message ? message.sessionId : undefined;
      const pauseTarget = tracker.getCurrentSession();
      if (pauseSessionId !== undefined && (!pauseTarget || !sessionOwnsId(pauseTarget, pauseSessionId))) {
        return { success: true };
      }
      if (isForeignGenericFrame(tracker.getCurrentSession(), messageSender)) return { success: true };
      tracker.pauseSession();
      const session = tracker.getCurrentSession();
      await context.saveSessionState(session);
      scheduleStatusBadgeUpdate();
      return { success: true };
    }

    case 'VIDEO_ENDED': {
      if (isWrongTab) return { success: true };
      const preSession = tracker.getCurrentSession();
      if (!preSession) return { success: true, saved: false };
      if (isForeignGenericFrame(preSession, messageSender)) return { success: true, saved: false };
      const expectedId = preSession.id;
      const expectedVideoId = preSession.videoId;
      const expectedPlatform = preSession.platform;
      const expectedPreviousIds = preSession.previousIds;
      if (!endTargetsSession(message, expectedId, expectedVideoId, expectedPreviousIds)) return { success: true, saved: false };

      await collectUnflushedTime(preSession, recordDiagnostic);
      const stillActive = tracker.getCurrentSession();
      if (!stillActive || stillActive.id !== expectedId) return { success: true, saved: false };

      if (endStateBelongsToSession(message, expectedId, expectedVideoId, expectedPreviousIds)) {
        const endState = 'state' in message ? message.state : undefined;
        if (endState?.channelName) {
          tracker.updateSessionChannelInfo(
            endState.channelId || null,
            endState.channelName,
            endState.channelUrl || null
          );
        }
        if (endState) tracker.updateSessionSensorData(endState);
      }

      const entry = tracker.finalizeSession();
      if (entry) {
        await context.savePendingEntry(entry);
      } else {
        recordDiagnostic?.('session_discarded', expectedPlatform);
      }
      await context.saveSessionState(tracker.getCurrentSession());
      scheduleStatusBadgeUpdate();
      return { success: true, saved: !!entry };
    }

    case 'AD_START': {
      if (isWrongTab) return { success: true };
      tracker.onAdStart();
      scheduleStatusBadgeUpdate();
      return { success: true };
    }

    case 'AD_END': {
      if (isWrongTab) return { success: true };
      tracker.onAdEnd();
      scheduleStatusBadgeUpdate();
      return { success: true };
    }

    case 'VIDEO_STATE_UPDATE': {
      if (isWrongTab) return { success: true };
      if ('state' in message && message.state && typeof message.state === 'object') {
        const stateVideoId = message.state.videoId;
        if (activeSession?.videoId && stateVideoId && activeSession.videoId !== stateVideoId) {
          context.log('[JP343] State update for another video - ignoring');
          return { success: true };
        }
        if (message.state.isPlaying) {
          const session = tracker.getCurrentSession();
          if (session && session.isPaused) {
            tracker.resumeSession();
            scheduleStatusBadgeUpdate();
            recordDiagnostic?.('heartbeat_resume', message.platform);
          }
          maybeRecoverAdState(message.state, message.platform, recordDiagnostic, true);
        }
        if (message.state.title) {
          tracker.updateSessionTitleFromAutoFetch(message.state.title);
        }

        if (message.state.channelName) {
          tracker.updateSessionChannelInfo(
            message.state.channelId || null,
            message.state.channelName,
            message.state.channelUrl || null
          );
        }

        if (message.state.thumbnailUrl) {
          tracker.updateSessionThumbnail(message.state.thumbnailUrl);
        }

        tracker.updateSessionSensorData(message.state);

        const settings = await context.loadSettings();
        if (shouldSkipYoutubeMusic(message.state, settings)) {
          const musicSession = tracker.getCurrentSession();
          if (musicSession) {
            await collectUnflushedTime(musicSession, recordDiagnostic);
            tracker.stopSession();
            await context.saveSessionState(null);
          }
          setSkippedMusic({ videoId: message.state.videoId, title: message.state.title || '' });
          context.setLastSkippedChannel(null);
          scheduleStatusBadgeUpdate();
          context.log('[JP343] YouTube music detected - session discarded');
          return { success: true, skipped: true };
        }

        // late metadata can turn a session Japanese
        const lateEvidence = detectJapaneseEvidence(message.state);
        if (lateEvidence) tracker.updateSessionLangSignal(lateEvidence);
        // player data outranks a translated title
        else if (message.state.originalTitle) tracker.clearSessionLangSignal();

        if (message.state.channelId || message.state.title) {
          if (message.state.channelId && isChannelInList(settings.blockedChannels, message.state.channelId, message.state.channelUrl)) {
            if (settings.trackJapaneseOnly && isJapaneseGatedPlatform(message.state.platform)) {
              context.setLastSkippedChannel({
                channelId: message.state.channelId,
                channelName: message.state.channelName || message.state.channelId,
                channelUrl: message.state.channelUrl || null
              });
            }
            context.log('[JP343] Channel blocked on STATE_UPDATE - stopping session:', message.state.channelId);
            const blockedSession = tracker.getCurrentSession();
            if (blockedSession) await collectUnflushedTime(blockedSession, recordDiagnostic);
            tracker.stopSession();
            await context.saveSessionState(null);
            scheduleStatusBadgeUpdate();
            return { success: true, blocked: true };
          }
          if (
            settings.trackJapaneseOnly &&
            isJapaneseGatedPlatform(message.state.platform) &&
            message.state.title
          ) {
            const chId = message.state.channelId;
            const isWhitelisted = chId &&
              isChannelInList(settings.whitelistedChannels, chId, message.state.channelUrl);
            if (!isWhitelisted) {
              const confirmEvidence = await checkJapaneseVideo(message.state);
              if (confirmEvidence) tracker.updateSessionLangSignal(confirmEvidence);
              if (!confirmEvidence) {
                if (chId) {
                  context.setLastSkippedChannel({
                    channelId: chId,
                    channelName: message.state.channelName || chId,
                    channelUrl: message.state.channelUrl || null
                  });
                }
                context.log('[JP343] Non-JP title confirmed on STATE_UPDATE - stopping session');
                const nonJpSession = tracker.getCurrentSession();
                if (nonJpSession) await collectUnflushedTime(nonJpSession, recordDiagnostic);
                tracker.stopSession();
                await context.saveSessionState(null);
                scheduleStatusBadgeUpdate();
                return { success: true, skipped: true };
              }
            }
          }
        }

        if (
          !tracker.getCurrentSession() &&
          (message.state.originalTitle || message.state.audioLanguage) &&
          isJapaneseGatedPlatform(message.state.platform) &&
          !isPlatformDisabled(settings, message.state.platform) &&
          message.state.isPlaying
        ) {
          if (settings.trackJapaneseOnly) {
            const lastSkipped = context.getLastSkippedChannel();
            const chId = message.state.channelId;
            if (lastSkipped && chId && sameChannel(lastSkipped, { channelId: chId, channelUrl: message.state.channelUrl })) {
              const isWhitelisted = isChannelInList(settings.whitelistedChannels, chId, message.state.channelUrl);
              if (!isWhitelisted) {
                const reEvalEvidence = await checkJapaneseVideo(message.state);
                if (reEvalEvidence) {
                  context.log('[JP343] Re-evaluation: original title is JP, starting session');
                  context.setLastSkippedChannel(null);
                  const tabId = ('tabId' in message ? message.tabId : undefined) || messageSender.tab?.id;
                  const reEvalSession = tracker.startSession(message.state as VideoState, tabId, undefined, settings.attentionPreference ?? 'auto');
                  if (!reEvalSession.trackingMode) {
                    reEvalSession.trackingMode = settings.trackJapaneseOnly ? 'jp_only' : 'all';
                  }
                  // no session existed before startSession above
                  tracker.updateSessionLangSignal(reEvalEvidence);
                  scheduleStatusBadgeUpdate();
                }
              }
            }
          }
        }
      }
      const session = tracker.getCurrentSession();
      await context.saveSessionState(session);
      return { success: true };
    }

    case 'TIME_DELTA': {
      if (isWrongTab) return { success: true };
      if ('deltaMs' in message && typeof message.deltaMs === 'number' && message.deltaMs > 0) {
        const session = tracker.getCurrentSession();
        if (!session) return { success: true };
        if ('sessionId' in message && !sessionOwnsId(session, message.sessionId)) return { success: true };
        if (isForeignGenericFrame(session, messageSender)) return { success: true };
        if (session.isPaused) {
          tracker.resumeSession();
          recordDiagnostic?.('heartbeat_resume', message.platform);
        }
        if (tracker.addDelta(message.deltaMs) && 'attention' in message) {
          applyAttentionSample(message.attention, message.deltaMs);
        }
        await context.saveSessionState(tracker.getCurrentSession());
        scheduleStatusBadgeUpdate();
      }
      return { success: true };
    }

    case 'GET_CURRENT_SESSION': {
      const session = tracker.getCurrentSession();
      const isAd = tracker.isAdPlaying();

      let durationMs = tracker.getCurrentDurationMs();

      if (session && session.tabId && session.platform !== 'generic') {
        try {
          const response = await browser.tabs.sendMessage(session.tabId, { type: 'GET_CONTENT_TIME' });
          if (response && typeof response.unflushedMs === 'number' && sessionOwnsId(session, response.sessionId)) {
            durationMs = session.accumulatedMs + response.unflushedMs;
            if (response.unflushedMs > 0 && session.isPaused) {
              tracker.resumeSession();
              recordDiagnostic?.('heartbeat_resume', session.platform);
            }
          }
        } catch { /* tab gone or content script not ready */ }
      }

      const duration = tracker.formatDurationFromMs(durationMs);

      let skippedChannel: { channelId: string; channelName: string; channelUrl: string | null; platform: 'youtube' } | null = null;
      if (!session) {
        const settings = await context.loadSettings();
        if (settings.trackJapaneseOnly) {
          const skipped = context.getLastSkippedChannel();
          if (skipped) {
            skippedChannel = {
              channelId: skipped.channelId,
              channelName: skipped.channelName,
              channelUrl: skipped.channelUrl,
              platform: 'youtube'
            };
          }
        }
      }

      let skippedMusic: { videoId: string | null; title: string } | null = null;
      if (!session) {
        const sm = getSkippedMusic();
        if (sm) skippedMusic = { videoId: sm.videoId, title: sm.title };
      }

      return {
        success: true,
        data: { session, duration, durationMs, isAd, skippedChannel, skippedMusic, player: await getPlayerLive() }
      };
    }

    case 'STOP_SESSION': {
      const sessionBeforeStop = tracker.getCurrentSession();
      if (sessionBeforeStop?.tabId) {
        try {
          await browser.tabs.sendMessage(sessionBeforeStop.tabId, { type: 'PAUSE_VIDEO' });
        } catch { /* ignore */ }
      }
      if (sessionBeforeStop) await collectUnflushedTime(sessionBeforeStop, recordDiagnostic);
      const entry = tracker.stopSession();
      if (entry) {
        await context.savePendingEntry(entry);
      } else if (sessionBeforeStop) {
        recordDiagnostic?.('session_discarded', sessionBeforeStop.platform);
      }
      await context.saveSessionState(null);
      scheduleStatusBadgeUpdate();
      return { success: true, saved: !!entry };
    }

    case 'PAUSE_SESSION': {
      const sessionToPause = tracker.getCurrentSession();
      if (sessionToPause?.tabId) {
        try {
          await browser.tabs.sendMessage(sessionToPause.tabId, { type: 'PAUSE_VIDEO' });
        } catch { /* ignore */ }
      }
      tracker.pauseSession();
      const pausedSession = tracker.getCurrentSession();
      await context.saveSessionState(pausedSession);
      scheduleStatusBadgeUpdate();
      return { success: true };
    }

    case 'RESUME_SESSION': {
      tracker.resumeSession();
      const resumedSession = tracker.getCurrentSession();
      if (resumedSession?.tabId) {
        try {
          await browser.tabs.sendMessage(resumedSession.tabId, { type: 'RESUME_VIDEO' });
        } catch { /* ignore */ }
      }
      await context.saveSessionState(resumedSession);
      scheduleStatusBadgeUpdate();
      return { success: true };
    }

    case 'GET_CURRENT_CHANNEL': {
      const session = tracker.getCurrentSession();
      if (session && session.channelId) {
        return {
          success: true,
          data: {
            channelId: session.channelId,
            channelName: session.channelName,
            channelUrl: session.channelUrl,
            platform: session.platform
          }
        };
      }
      const skipped = context.getLastSkippedChannel();
      if (skipped) {
        return {
          success: true,
          data: {
            channelId: skipped.channelId,
            channelName: skipped.channelName,
            channelUrl: skipped.channelUrl,
            platform: 'youtube' as const
          }
        };
      }
      return { success: true, data: null };
    }

    case 'UPDATE_SESSION_TITLE': {
      if ('title' in message && message.title) {
        const active = tracker.getCurrentSession();
        if (active?.platform === 'generic' && active.videoId?.startsWith('cs_')) {
          return renameActiveCustomSiteSession(active, message.title as string, context);
        }
        const updated = tracker.updateSessionTitle(message.title as string);
        if (updated) {
          const session = tracker.getCurrentSession();
          await context.saveSessionState(session);
          context.log('[JP343] Session title updated:', message.title);
          return { success: true };
        }
        return { success: false, error: 'No active session' };
      }
      return { success: false, error: 'No title provided' };
    }

    case 'SET_SESSION_ATTENTION': {
      const attention = 'attention' in message ? message.attention : undefined;
      if (attention !== 'auto' && attention !== 'active' && attention !== 'passive') {
        return { success: false, error: 'Invalid attention value' };
      }
      const session = tracker.getCurrentSession();
      if (session) return applyAttentionChoice(session, attention, context);
      // no session: preset for the next one
      const settings = await context.loadSettings();
      settings.attentionPreference = attention;
      await context.saveSettings(settings);
      return { success: true };
    }

    case 'GET_ACTIVE_TAB_INFO': {
      const tabs = await browser.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      if (!tab || !tab.url || !tab.id) {
        return { success: false, error: 'No active tab' };
      }

      if (tab.url.startsWith('chrome-extension://') ||
          tab.url.startsWith('moz-extension://') ||
          tab.url.startsWith('about:') ||
          tab.url.startsWith('chrome://') ||
          tab.url.startsWith('edge://')) {
        return { success: false, error: 'Cannot track browser pages' };
      }

      const tabPlatform = platformForUrl(tab.url);
      let isStreamingSite = tabPlatform !== null;
      const tabPlatformOff = tabPlatform !== null && isPlatformDisabled(await context.loadSettings(), tabPlatform);
      if (!isStreamingSite) {
        try {
          const host = new URL(tab.url).hostname.replace(/^www\./, '');
          const custom = await getCustomSitesState();
          if (custom.sites.some(s => s.host === host)) isStreamingSite = true;
        } catch { /* ignore */ }
      }

      let domain = '';
      try {
        domain = new URL(tab.url).hostname.replace(/^www\./, '');
      } catch { /* ignore */ }

      return {
        success: true,
        data: {
          tabId: tab.id,
          url: tab.url,
          title: tab.title || 'Untitled',
          domain: domain,
          isStreamingSite: isStreamingSite,
          disabledPlatform: tabPlatformOff ? tabPlatform : null
        }
      };
    }

    case 'MANUAL_TRACK_START': {
      const settings = await context.loadSettings();
      if (!settings.enabled) {
        return { success: false, error: 'Tracking disabled' };
      }

      if (!('title' in message) || !('url' in message) || !('tabId' in message)) {
        return { success: false, error: 'Missing required fields' };
      }

      for (const readerSource of READER_SOURCE_LIST) {
        if (!isReaderHost(message.url as string, readerSource)) continue;
        const readerState = await getReaderState(readerSource);
        if (readerState.enabled) {
          return {
            success: false,
            error: `${readerOriginHost(readerSource.origins[0])} is tracked automatically by ${readerSource.label} import.`
          };
        }
      }

      const currentSession = tracker.getCurrentSession();
      if (currentSession) {
        const previousEntry = tracker.finalizeSession();
        if (previousEntry) {
          await context.savePendingEntry(previousEntry);
          context.log('[JP343] Previous session saved:', previousEntry.project);
        }
      }

      const manualState: VideoState = {
        isPlaying: true,
        currentTime: 0,
        duration: 0,
        title: message.title as string,
        url: message.url as string,
        platform: 'generic',
        isAd: false,
        thumbnailUrl: null,
        videoId: null,
        channelId: null,
        channelName: null,
        channelUrl: null
      };

      const session = tracker.startSession(manualState, message.tabId as number, message.activityType as ActivityType, settings.attentionPreference ?? 'auto');
      if (!session.trackingMode) {
        session.trackingMode = settings.trackJapaneseOnly ? 'jp_only' : 'all';
      }
      const manualEvidence = detectJapaneseEvidence(manualState);
      if (manualEvidence) tracker.updateSessionLangSignal(manualEvidence);
      await context.saveSessionState(session);
      scheduleStatusBadgeUpdate();

      context.log('[JP343] Manual tracking started:', message.title);
      return { success: true, data: { session } };
    }

    default:
      return { success: false, error: 'Unknown message type' };
  }
}
