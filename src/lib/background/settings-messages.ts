import type { ExtensionMessage, ExtensionSettings } from '../../types';
import { STORAGE_KEYS } from '../../types';
import { clearReloginHint, commitAuthState, type AuthCommitResult } from './auth-recovery';
import {
  scheduleStatusBadgeUpdate,
  updateStatusBadge,
} from '../badge-service';
import { detectJapaneseEvidence } from '../language-detection';
import { sameChannel } from '../channel-identity';
import { isChannelInList } from '../youtube-utils';
import { hasUsableAuth, PRODUCTION_ORIGIN, stableUserId } from '../auth-helpers';
import { fetchAndCacheServerSessions } from '../server-sessions';
import { flushCustomSiteRenames } from './custom-site-names';
import { reconcileConfirmedDeletes } from './server-delete';
import { tracker } from '../time-tracker';
import type { BackgroundMessageContext } from './message-context';
import { acknowledgeSyncCounts } from './sync-queue';
import { isPlatformDisabled } from '../platform-toggles';
import { collectUnflushedTime } from './tracking-messages';

async function applyAuthCommit(commit: AuthCommitResult, context: BackgroundMessageContext): Promise<void> {
  const state = commit.state;
  if (state.isLoggedIn && state.extApiToken) await clearReloginHint();
  context.log('[JP343] User state updated:', state.isLoggedIn);
  if (stableUserId(state) !== null) await reconcileConfirmedDeletes().catch(() => {});
  if (!hasUsableAuth(state)) return;
  context.fetchAndCacheServerStats(true);
  fetchAndCacheServerSessions(true).catch(() => {});
  if (!state.extApiToken) return;
  await context.pullAndMergeSettingsFromServer().catch(() => {});
  flushCustomSiteRenames({ saveSessionState: context.saveSessionState }).catch(() => {});
  // the page that signed in reloads and cannot ask for this
  if (commit.identityChanged) context.syncEntriesDirect().catch(() => {});
}

async function finalizeActiveSession(context: BackgroundMessageContext, reason: string): Promise<void> {
  const running = tracker.getCurrentSession();
  if (running) await collectUnflushedTime(running);
  const entry = tracker.finalizeSession();
  if (entry) {
    await context.savePendingEntry(entry);
    context.log('[JP343] Active session finalized on ' + reason);
  }
  await context.saveSessionState(null);
  await updateStatusBadge();
}

export async function handleSettingsMessage(
  message: ExtensionMessage,
  messageSender: Browser.runtime.MessageSender,
  context: BackgroundMessageContext
): Promise<unknown> {
  await context.recoveryReady;
  switch (message.type) {
    case 'JP343_SITE_LOADED': {
      const senderUrl = messageSender?.url || messageSender?.tab?.url || '';
      let senderOrigin = '';
      try { senderOrigin = new URL(senderUrl).origin; } catch { /* no sender url */ }
      // subdomains share user ids, not the server
      if (senderOrigin !== PRODUCTION_ORIGIN && !senderUrl.startsWith(browser.runtime.getURL(''))) {
        return { success: false, error: 'Unauthorized origin' };
      }
      if ('userState' in message) {
        const displayName = 'displayName' in message ? message.displayName : undefined;
        const commit = await commitAuthState(message.userState, 'website-signal', { displayName });
        await applyAuthCommit(commit, context);
      }
      return { success: true };
    }

    case 'COMMIT_EXTENSION_AUTH_STATE': {
      const commit = await commitAuthState(message.userState, message.transition, {
        displayName: message.displayName, expected: message.expected
      });
      if (commit.rejected) return { success: false, error: 'Rejected auth state' };
      await applyAuthCommit(commit, context);
      return { success: true, data: { userState: commit.state } };
    }

    case 'GET_SETTINGS': {
      await context.ensureFreshSettings();
      const settings = await context.loadSettings();
      return { success: true, data: { settings } };
    }

    case 'UPDATE_SETTINGS': {
      if ('settings' in message && message.settings) {
        const prev = await context.loadSettings();
        const newSettings = message.settings as ExtensionSettings;
        delete (newSettings as Record<string, unknown>).blockedChannels;
        delete (newSettings as Record<string, unknown>).whitelistedChannels;
        newSettings.attentionPreference = prev.attentionPreference;
        newSettings.attentionVisibleActive = prev.attentionVisibleActive;
        newSettings.attentionVisibleActiveMigrated = prev.attentionVisibleActiveMigrated;
        await context.saveSettings(newSettings);
        const running = tracker.getCurrentSession();
        if (running && isPlatformDisabled(newSettings, running.platform)) {
          await finalizeActiveSession(context, 'platform disable');
        }
        if (newSettings.diagnosticsEnabled === false) await acknowledgeSyncCounts({});
        context.syncSettingsToServer(newSettings).catch(() => {});

        return { success: true };
      }
      return { success: false, error: 'No settings provided' };
    }

    case 'SET_ENABLED': {
      if ('enabled' in message) {
        const settings = await context.loadSettings();
        settings.enabled = message.enabled;
        await context.saveSettings(settings);

        if (!message.enabled) {
          await finalizeActiveSession(context, 'disable');
        } else {
          scheduleStatusBadgeUpdate();
        }

        context.log('[JP343] Tracking', message.enabled ? 'enabled' : 'disabled');
        return { success: true };
      }
      return { success: false, error: 'No enabled value provided' };
    }

    case 'BLOCK_CHANNEL': {
      if ('channel' in message && message.channel) {
        await context.applyChannelOp({
          action: 'block',
          channelId: message.channel.channelId,
          channelName: message.channel.channelName,
          channelUrl: message.channel.channelUrl,
        });
        context.log('[JP343] Channel blocked:', message.channel.channelName);

        const currentSession = tracker.getCurrentSession();
        if (currentSession && sameChannel(currentSession, message.channel)) {
          context.log('[JP343] Active session stopped for blocked channel:', message.channel.channelName);
          tracker.stopSession();
          await context.saveSessionState(null);
          scheduleStatusBadgeUpdate();
        }

        return { success: true };
      }
      return { success: false, error: 'No channel provided' };
    }

    case 'UNBLOCK_CHANNEL': {
      if ('channelId' in message && message.channelId) {
        await context.applyChannelOp({
          action: 'unblock',
          channelId: message.channelId,
          channelName: '',
          channelUrl: null,
        });
        context.log('[JP343] Channel unblocked:', message.channelId);
        return { success: true };
      }
      return { success: false, error: 'No channelId provided' };
    }

    case 'WHITELIST_CHANNEL': {
      if ('channel' in message && message.channel) {
        await context.applyChannelOp({
          action: 'whitelist',
          channelId: message.channel.channelId,
          channelName: message.channel.channelName,
          channelUrl: message.channel.channelUrl,
        });
        context.log('[JP343] Channel whitelisted:', message.channel.channelName);
        return { success: true };
      }
      return { success: false, error: 'No channel provided' };
    }

    case 'UNWHITELIST_CHANNEL': {
      if ('channelId' in message && message.channelId) {
        const before = await context.loadSettings();
        await context.applyChannelOp({
          action: 'unwhitelist',
          channelId: message.channelId,
          channelName: '',
          channelUrl: null,
        });
        context.log('[JP343] Channel unwhitelisted:', message.channelId);

        const settings = await context.loadSettings();
        if (settings.trackJapaneseOnly) {
          const currentSession = tracker.getCurrentSession();
          // only a session the removed rows allowed
          const wasAllowed = !!currentSession
            && isChannelInList(before.whitelistedChannels, currentSession.channelId ?? '', currentSession.channelUrl);
          const stillAllowed = !!currentSession
            && isChannelInList(settings.whitelistedChannels, currentSession.channelId ?? '', currentSession.channelUrl);
          if (currentSession && wasAllowed && !stillAllowed) {
            const evidence = detectJapaneseEvidence({
              title: currentSession.title,
              originalTitle: currentSession.originalTitle,
              channelName: currentSession.channelName,
              audioLanguage: currentSession.audioLanguage
            });
            if (evidence) {
              tracker.updateSessionLangSignal(evidence);
              await context.saveSessionState(tracker.getCurrentSession());
            }
            if (!evidence) {
              const entry = tracker.finalizeSession();
              if (entry) {
                await context.savePendingEntry(entry);
                context.log('[JP343] Session saved on un-whitelist:', entry.project, entry.duration_min, 'min');
              }
              context.setLastSkippedChannel({
                channelId: currentSession.channelId || message.channelId,
                channelName: currentSession.channelName || message.channelId,
                channelUrl: currentSession.channelUrl || null
              });
              await context.saveSessionState(null);
              scheduleStatusBadgeUpdate();
            }
          }
        }

        return { success: true };
      }
      return { success: false, error: 'No channelId provided' };
    }

    case 'REFETCH_AVATAR': {
      const user = (await browser.storage.local.get(STORAGE_KEYS.USER))[STORAGE_KEYS.USER];
      const avatarOwner = stableUserId(user);
      if (user?.avatarUrlSmall && avatarOwner !== null) {
        context.fetchAndStoreAvatar(user.avatarUrlSmall, avatarOwner);
      }
      return { success: true };
    }

    case 'PULL_CHANNELS': {
      context.pullChannelsFromServer().catch(() => {});
      return { success: true };
    }

    default:
      return { success: false, error: 'Unknown message type' };
  }
}
