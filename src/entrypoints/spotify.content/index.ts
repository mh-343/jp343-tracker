import type { VideoState, SpotifyContentType } from '../../types';
import { createDebugLogger, setupDebugCommands, DEBUG_MODE } from '../../lib/debug-logger';
import { showUpdateNotification } from '../../lib/update-notification';
import { claimContentScript } from '../../lib/content-guard';
import { sampleAttention } from '../../lib/attention';
import { startAbsenceWatch } from '../../lib/absence-notice';

export default defineContentScript({
  matches: ['*://open.spotify.com/*'],
  runAt: 'document_idle',

  main() {
    if (!claimContentScript('spotify')) return;
    let stopAbsenceWatch = (): void => {};
    const observers: MutationObserver[] = [];
    const intervalIds: ReturnType<typeof setInterval>[] = [];
    function cleanup(): void {
      stopAbsenceWatch();
      observers.forEach(o => o.disconnect());
      intervalIds.forEach(clearInterval);
      observers.length = 0;
      intervalIds.length = 0;
    }
    window.addEventListener('pagehide', () => {
      if (wasPlaying) {
        flushSpotifyDelta();
        sendMessage('VIDEO_ENDED');
      }
      cleanup();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        flushSpotifyDelta();
      }
    });

    const logger = createDebugLogger('spotify');
    const { log, debugLog } = logger;
    log('[JP343] Spotify Content Script loaded');

    if (DEBUG_MODE) { setupDebugCommands(logger, 'spotify', { logStatus: true }); }

    const isIncognito = browser.extension?.inIncognitoContext ?? false;
    function sendDiagnostic(code: string): void {
      if (isIncognito) return;
      try {
        browser.runtime.sendMessage({ type: 'DIAGNOSTIC_EVENT', code, platform: 'spotify' }).catch(() => {});
      } catch { /* best-effort */ }
    }
    function flushSpotifyDelta(): void {
      if (spotifyAccumulatedMs <= 0 || !currentSessionId) return;
      const ms = spotifyAccumulatedMs;
      spotifyAccumulatedMs = 0;
      sendMessage('TIME_DELTA', { deltaMs: Math.round(ms), sessionId: currentSessionId, attention: sampleAttention() });
    }

    function handleVideoPlayResponse(response: unknown): void {
      if (response && typeof response === 'object') {
        if ('sessionId' in response && typeof (response as { sessionId: unknown }).sessionId === 'string') {
          currentSessionId = (response as { sessionId: string }).sessionId;
          trackingSkipped = false;
          videoPlayRetries = 0;
          flushSpotifyDelta();
          return;
        }
        if ('skipped' in response || 'blocked' in response) {
          trackingSkipped = true;
          currentSessionId = null;
          spotifyAccumulatedMs = 0;
          return;
        }
      }
    }

    function sendVideoPlay(state: VideoState): void {
      flushSpotifyDelta();
      spotifyAccumulatedMs = 0;
      currentSessionId = null;
      trackingSkipped = false;
      videoPlayRetries = 0;
      sendMessage('VIDEO_PLAY', { state }).then(handleVideoPlayResponse);
      sendDiagnostic('video_play_sent');
      sendDiagnostic('metadata_found');
    }

    sendDiagnostic('content_script_loaded');
    setTimeout(() => {
      const hasPlayer = !!document.querySelector('[data-testid="control-button-playpause"]');
      sendDiagnostic(hasPlayer ? 'player_found' : 'player_missing');
    }, 15000);

    let wasPlaying = false;
    let lastTrackTitle = '';
    let lastTrackHref = '';
    let isCurrentlyInAd = false;
    let adStartedAt = 0;
    let adMarkerIgnored = false;
    let adEndResendsLeft = 0;
    let spotifyAccumulatedMs = 0;
    let lastTickMs = 0;
    let lastPosSec = 0;
    let lastPosChangeMs = 0;
    let currentSessionId: string | null = null;
    stopAbsenceWatch = startAbsenceWatch(() => currentSessionId);
    let trackingSkipped = false;
    let videoPlayRetries = 0;
    let metadataMissingReported = false;
    let metadataMissRetries = 0;
    const METADATA_MISS_THRESHOLD = 3;
    const AD_STUCK_TIMEOUT_MS = 120_000;
    const SESSION_ID_RETRY_THRESHOLD_MS = 8_000;
    const MAX_VIDEO_PLAY_RETRIES = 3;
    const SESSION_ID_BUFFER_CAP_MS = 30_000;
    const POSITION_STALL_MS = 3_000;
    const MAX_TICK_GAP_MS = 5_000;

    function isPlaying(): boolean {
      const btn = document.querySelector('[data-testid="control-button-playpause"]');
      if (!btn) return false;
      const label = btn.getAttribute('aria-label') || '';
      return label.toLowerCase().includes('pause');
    }

    function getContextLink(): HTMLAnchorElement | null {
      const bar = document.querySelector('[data-testid="now-playing-widget"]');
      if (!bar) return null;
      return bar.querySelector('[data-testid="context-item-link"]') as HTMLAnchorElement | null;
    }

    function getArtistLink(): HTMLAnchorElement | null {
      const bar = document.querySelector('[data-testid="now-playing-widget"]');
      if (!bar) return null;
      return bar.querySelector('[data-testid="context-item-info-subtitles"] a[href*="/artist/"]') as HTMLAnchorElement
        || bar.querySelector('[data-testid="context-item-info-subtitles"] a[href*="/show/"]') as HTMLAnchorElement
        || bar.querySelector('[data-testid="context-item-info-artist"] a') as HTMLAnchorElement
        || null;
    }

    function getCoverArt(): string | null {
      const bar = document.querySelector('[data-testid="now-playing-widget"]');
      if (!bar) return null;
      const img = bar.querySelector('[data-testid="cover-art-image"]') as HTMLImageElement | null;
      return img?.src || null;
    }

    function detectContentType(href: string): SpotifyContentType {
      if (href.includes('/episode/')) return 'podcast';
      if (href.includes('/chapter/') || href.includes('/audiobook/')) return 'audiobook';
      return 'music';
    }

    function getTrackTitle(): string {
      const bar = document.querySelector('[data-testid="now-playing-widget"]');
      if (!bar) return '';
      const titleEl = bar.querySelector('[data-testid="context-item-info-title"]');
      return titleEl?.textContent?.trim() || '';
    }

    function getArtistOrShowName(): string {
      const bar = document.querySelector('[data-testid="now-playing-widget"]');
      if (bar) {
        const artistEl = bar.querySelector('[data-testid="context-item-info-subtitles"]');
        const text = artistEl?.textContent?.trim();
        if (text) return text;
      }
      const docTitle = document.title;
      const match = docTitle.match(/^.+?\s[-\u2013]\s(.+?)(?:\s[-\u2013|]\s*Spotify.*)?$/i);
      if (match?.[1]) return match[1].trim();
      return '';
    }

    function parseTimeString(timeStr: string): number {
      const parts = timeStr.split(':').map(Number);
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
      if (parts.length === 2) return parts[0] * 60 + parts[1];
      return 0;
    }

    function getPlaybackTimes(): { currentTime: number; duration: number } {
      const posEl = document.querySelector('[data-testid="playback-position"]');
      const durEl = document.querySelector('[data-testid="playback-duration"]');
      return {
        currentTime: posEl ? parseTimeString(posEl.textContent || '0:00') : 0,
        duration: durEl ? parseTimeString(durEl.textContent || '0:00') : 0
      };
    }

    function isAdPlaying(): boolean {
      return !!document.querySelector('[data-testid="context-item-info-ad-subtitle"]');
    }

    function getChannelId(contentType: SpotifyContentType): string | null {
      const link = getArtistLink();
      if (!link) return null;
      const href = (link as HTMLAnchorElement).getAttribute?.('href') || '';
      if (contentType === 'podcast') {
        const match = href.match(/\/show\/([a-zA-Z0-9]+)/);
        return match ? `spotify:show:${match[1]}` : null;
      }
      const match = href.match(/\/artist\/([a-zA-Z0-9]+)/);
      return match ? `spotify:artist:${match[1]}` : null;
    }

    function getChannelUrl(): string | null {
      const link = getArtistLink();
      if (!link) return null;
      const href = (link as HTMLAnchorElement).getAttribute?.('href') || '';
      if (!href) return null;
      if (href.startsWith('/')) return `https://open.spotify.com${href}`;
      return href;
    }

    function getCurrentState(): VideoState | null {
      const contextLink = getContextLink();
      const trackHref = contextLink?.getAttribute('href') || '';
      if (!trackHref) return null;

      const title = getTrackTitle();
      if (!title) return null;

      const artistName = getArtistOrShowName();
      const contentType = detectContentType(trackHref);
      const { currentTime, duration } = getPlaybackTimes();
      const fullUrl = trackHref.startsWith('/') ? `https://open.spotify.com${trackHref}` : trackHref;
      const idMatch = trackHref.match(/\/(track|episode|chapter)\/([a-zA-Z0-9]+)/);

      const displayTitle = artistName ? `${title} - ${artistName}` : title;

      return {
        isPlaying: isPlaying(),
        currentTime,
        duration,
        title: displayTitle,
        url: fullUrl,
        platform: 'spotify',
        isAd: isCurrentlyInAd,
        thumbnailUrl: getCoverArt(),
        videoId: idMatch ? idMatch[2] : null,
        channelId: getChannelId(contentType),
        channelName: getArtistLink()?.textContent?.trim() || artistName || null,
        channelUrl: getChannelUrl(),
        contentType
      };
    }

    async function sendMessage(type: string, data?: Record<string, unknown>): Promise<unknown> {
      try {
        return await browser.runtime.sendMessage({
          type,
          platform: 'spotify',
          ...data
        });
      } catch (error) {
        if (error instanceof Error && error.message.includes('Extension context invalidated')) {
          showUpdateNotification();
          return;
        }
        log('[JP343] Message error:', error);
        return undefined;
      }
    }

    function resetTickBaseline(): void {
      lastTickMs = 0;
      lastPosSec = getPlaybackTimes().currentTime;
      lastPosChangeMs = performance.now();
    }

    function handlePlayStateChange(): void {
      const playing = isPlaying();
      const adPlaying = isAdPlaying();

      if (isCurrentlyInAd && adPlaying && adStartedAt > 0 && Date.now() - adStartedAt > AD_STUCK_TIMEOUT_MS) {
        isCurrentlyInAd = false;
        adStartedAt = 0;
        adMarkerIgnored = true;
        resetTickBaseline();
        sendMessage('AD_END');
        adEndResendsLeft = 2;
        sendDiagnostic('ad_state_recovered');
        log('[JP343] Spotify: Ad-stuck watchdog cleared persistent ad flag');
      }
      if (!adPlaying) adMarkerIgnored = false;
      const adActive = adPlaying && !adMarkerIgnored;

      if (adEndResendsLeft > 0 && !isCurrentlyInAd && !adActive) {
        adEndResendsLeft--;
        sendMessage('AD_END');
      }

      if (wasPlaying && !isCurrentlyInAd && !trackingSkipped) {
        const posSec = getPlaybackTimes().currentTime;
        const now = performance.now();
        if (posSec !== lastPosSec) {
          lastPosSec = posSec;
          lastPosChangeMs = now;
        }
        const stalled = now - lastPosChangeMs > POSITION_STALL_MS;
        if (lastTickMs > 0 && !stalled) {
          const delta = now - lastTickMs;
          if (delta > 0 && delta <= MAX_TICK_GAP_MS) {
            spotifyAccumulatedMs += delta;
            if (spotifyAccumulatedMs >= 10_000) {
              flushSpotifyDelta();
            }
          }
        }
        lastTickMs = now;

        if (currentSessionId === null && spotifyAccumulatedMs >= SESSION_ID_RETRY_THRESHOLD_MS) {
          if (videoPlayRetries < MAX_VIDEO_PLAY_RETRIES) {
            const retryState = getCurrentState();
            if (retryState) {
              videoPlayRetries++;
              sendDiagnostic('session_id_retry');
              sendMessage('VIDEO_PLAY', { state: retryState }).then(handleVideoPlayResponse);
            }
          } else if (spotifyAccumulatedMs >= SESSION_ID_BUFFER_CAP_MS) {
            trackingSkipped = true;
            spotifyAccumulatedMs = 0;
            sendDiagnostic('session_discarded');
          }
        }
      }

      if (adActive && !isCurrentlyInAd) {
        flushSpotifyDelta();
        isCurrentlyInAd = true;
        adStartedAt = Date.now();
        log('[JP343] Spotify: Ad started');
        sendMessage('AD_START');
        return;
      }
      if (!adActive && isCurrentlyInAd) {
        isCurrentlyInAd = false;
        adStartedAt = 0;
        resetTickBaseline();
        log('[JP343] Spotify: Ad ended');
        sendMessage('AD_END');
        adEndResendsLeft = 2;
      }

      if (isCurrentlyInAd) return;

      const contextLink = getContextLink();
      const trackHref = contextLink?.getAttribute('href') || '';
      const trackTitle = getTrackTitle();

      if (playing && trackHref && trackHref !== lastTrackHref && lastTrackHref) {
        log('[JP343] Spotify: Track changed:', lastTrackTitle, '->', trackTitle);
        flushSpotifyDelta();
        sendMessage('VIDEO_ENDED');
        lastTrackHref = trackHref;
        lastTrackTitle = trackTitle;
        const state = getCurrentState();
        if (state) {
          sendVideoPlay(state);
          wasPlaying = true;
          resetTickBaseline();
        } else {
          wasPlaying = false;
          metadataMissRetries = 0;
          metadataMissingReported = false;
        }
        return;
      }

      if (playing && !wasPlaying) {
        const state = getCurrentState();
        if (state) {
          lastTrackHref = trackHref;
          lastTrackTitle = trackTitle;
          log('[JP343] Spotify: Play started:', state.title);
          debugLog('PLAY', 'Playback started', { title: state.title, contentType: state.contentType });
          sendVideoPlay(state);
          wasPlaying = true;
          resetTickBaseline();
          metadataMissingReported = false;
          metadataMissRetries = 0;
        } else {
          metadataMissRetries++;
          if (metadataMissRetries >= METADATA_MISS_THRESHOLD && !metadataMissingReported) {
            sendDiagnostic('metadata_missing');
            metadataMissingReported = true;
          }
        }
      } else if (!playing && wasPlaying) {
        log('[JP343] Spotify: Paused');
        flushSpotifyDelta();
        sendMessage('VIDEO_PAUSE');
        wasPlaying = false;
        metadataMissingReported = false;
        metadataMissRetries = 0;
      }
    }

    intervalIds.push(setInterval(handlePlayStateChange, 1000));

    intervalIds.push(setInterval(() => {
      if (!wasPlaying || isCurrentlyInAd) return;
      const state = getCurrentState();
      if (state && state.isPlaying) {
        sendMessage('VIDEO_STATE_UPDATE', { state });
      }
    }, 30000));

    const widget = document.querySelector('[data-testid="now-playing-widget"]');
    if (widget) {
      const widgetObserver = new MutationObserver(() => {
        if (wasPlaying) {
          handlePlayStateChange();
        }
      });
      widgetObserver.observe(widget, { childList: true, subtree: true, characterData: true });
      observers.push(widgetObserver);
      log('[JP343] Spotify: Now-playing widget observer attached');
    } else {
      const bodyObserver = new MutationObserver(() => {
        const w = document.querySelector('[data-testid="now-playing-widget"]');
        if (w) {
          bodyObserver.disconnect();
          const widgetObserver = new MutationObserver(() => {
            if (wasPlaying) {
              handlePlayStateChange();
            }
          });
          widgetObserver.observe(w, { childList: true, subtree: true, characterData: true });
          observers.push(widgetObserver);
          log('[JP343] Spotify: Now-playing widget found and observer attached');
        }
      });
      bodyObserver.observe(document.body, { childList: true, subtree: true });
      observers.push(bodyObserver);
    }

    browser.runtime.onMessage.addListener((message) => {
      if (message?.type === 'GET_CONTENT_TIME') {
        if (!currentSessionId) return undefined;
        return Promise.resolve({ unflushedMs: Math.round(spotifyAccumulatedMs), sessionId: currentSessionId });
      }
      const btn = document.querySelector('[data-testid="control-button-playpause"]') as HTMLElement | null;
      if (!btn) return;
      if (message?.type === 'PAUSE_VIDEO' && isPlaying()) {
        btn.click();
      }
      if (message?.type === 'RESUME_VIDEO' && !isPlaying()) {
        btn.click();
      }
      return undefined;
    });
  }
});
