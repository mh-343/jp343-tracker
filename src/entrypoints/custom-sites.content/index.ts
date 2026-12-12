import type { VideoState, Platform } from '../../types';
import { showUpdateNotification } from '../../lib/update-notification';
import { claimContentScript } from '../../lib/content-guard';
import { sampleAttention } from '../../lib/attention';
import { startAbsenceWatch } from '../../lib/absence-notice';
import { startInputWatch } from '../../lib/input-watch';
import { playbackDeltaMs } from '../../lib/playback-delta';
import {
  resolveCustomSiteMeta,
  resolveMetaSource,
  isDecorativeVideo,
  isAudibleVideo,
  videoCandidates,
  MUTED_START_MS
} from './custom-sites-meta';
import type { CustomSiteMeta } from './custom-sites-meta';

export default defineContentScript({
  matches: ['https://*/*'],
  registration: 'runtime',
  runAt: 'document_idle',
  main() {
    // same-origin parents cover this frame
    if (window.self !== window.top) {
      let parentSameOrigin = false;
      try {
        parentSameOrigin = Boolean(window.parent.document);
      } catch { /* cross-origin parent */ }
      // input at the player still counts
      if (parentSameOrigin) {
        startInputWatch();
        return;
      }
    }
    if (!claimContentScript('custom-sites')) return;
    let stopAbsenceWatch = (): void => {};
    const PLATFORM: Platform = 'generic';

    const isTopFrame = window.self === window.top;
    function currentMeta(): CustomSiteMeta {
      return resolveCustomSiteMeta(
        resolveMetaSource(location, isTopFrame, document.referrer)
      );
    }

    const observers: MutationObserver[] = [];
    const intervalIds: ReturnType<typeof setInterval>[] = [];
    function cleanup(): void {
      stopAbsenceWatch();
      observers.forEach(o => o.disconnect());
      intervalIds.forEach(clearInterval);
      observers.length = 0;
      intervalIds.length = 0;
    }

    const DEBUG_MODE = import.meta.env.DEV;
    const log = DEBUG_MODE ? console.log.bind(console) : (..._args: unknown[]) => {};

    let boundVideo: HTMLVideoElement | null = null;
    let currentTitle = '';
    let currentVideoId = '';
    let currentUrl = location.origin + '/';
    let currentSessionId: string | null = null;
    stopAbsenceWatch = startAbsenceWatch(() => currentSessionId);
    let pendingPlay = false;
    let playToken = 0;
    let boundSrc = '';
    let lastVideoTime = 0;
    let lastTickAt = 0;
    let accumulatedDeltaMs = 0;
    let pauseDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    // rejected plays back off for 60s
    let nextPlayAttemptAt = 0;
    let mutedProbeMs = 0;
    // elements that already had a session here
    const confirmedVideos = new WeakSet<HTMLVideoElement>();

    window.addEventListener('pagehide', () => {
      endSession();
      cleanup();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushDelta();
    });

    async function sendMessage(type: string, data?: Record<string, unknown>): Promise<unknown> {
      try {
        return await browser.runtime.sendMessage({ type, platform: PLATFORM, ...data });
      } catch (error) {
        if (error instanceof Error && error.message.includes('Extension context invalidated')) {
          showUpdateNotification();
          return;
        }
        log('[JP343] custom-sites: message error', error);
        return undefined;
      }
    }

    function flushDelta(): void {
      if (accumulatedDeltaMs <= 0 || !currentSessionId) return;
      const ms = accumulatedDeltaMs;
      accumulatedDeltaMs = 0;
      sendMessage('TIME_DELTA', { deltaMs: Math.round(ms), sessionId: currentSessionId, attention: sampleAttention() });
    }

    function collectVideos(): HTMLVideoElement[] {
      const out: HTMLVideoElement[] = [];
      const scan = (root: Document | ShadowRoot): void => {
        try { root.querySelectorAll('video').forEach(v => out.push(v)); } catch { /* ignore */ }
        try {
          root.querySelectorAll('iframe').forEach(frame => {
            try {
              if (frame.contentDocument) scan(frame.contentDocument);
            } catch { /* cross-origin */ }
          });
        } catch { /* ignore */ }
        try { root.querySelectorAll('*').forEach(el => { if (el.shadowRoot) scan(el.shadowRoot); }); } catch { /* ignore */ }
      };
      scan(document);
      return out;
    }

    function pickVideo(vids: HTMLVideoElement[]): HTMLVideoElement | null {
      if (vids.length === 0) return null;
      return vids.reduce((best, v) => {
        const a = (v.videoWidth || 0) * (v.videoHeight || 0);
        const b = (best.videoWidth || 0) * (best.videoHeight || 0);
        return a > b ? v : best;
      }, vids[0]);
    }

    function buildState(video: HTMLVideoElement): VideoState {
      return {
        isPlaying: !video.paused && !video.ended,
        currentTime: video.currentTime,
        duration: video.duration || 0,
        title: currentTitle,
        url: currentUrl,
        platform: PLATFORM,
        isAd: false,
        thumbnailUrl: null,
        videoId: currentVideoId,
        channelId: null,
        channelName: null,
        channelUrl: null
      };
    }

    function canStartNow(video: HTMLVideoElement): boolean {
      return !isDecorativeVideo(video) && (isAudibleVideo(video) || confirmedVideos.has(video));
    }

    // carryMs: muted probe time, counted once confirmed
    function startTracking(video: HTMLVideoElement, carryMs = 0): void {
      flushDelta();
      accumulatedDeltaMs = carryMs;
      mutedProbeMs = 0;
      lastVideoTime = video.currentTime;
      lastTickAt = performance.now();
      pendingPlay = true;
      const token = ++playToken;
      sendMessage('VIDEO_PLAY', { state: buildState(video) }).then(response => {
        if (token !== playToken) return;
        pendingPlay = false;
        if (response && typeof response === 'object' && 'sessionId' in response) {
          currentSessionId = (response as { sessionId: string }).sessionId;
          confirmedVideos.add(video);
          if (carryMs > 0) flushDelta();
        } else if (response && typeof response === 'object' && 'skipped' in response) {
          nextPlayAttemptAt = Date.now() + 60_000;
          accumulatedDeltaMs = 0;
        }
      });
      log('[JP343] custom-sites: play', currentTitle);
    }

    function endSession(): void {
      if (!currentSessionId && !pendingPlay) return;
      flushDelta();
      const data: Record<string, unknown> = {};
      if (currentSessionId) data.sessionId = currentSessionId;
      if (currentVideoId) data.videoId = currentVideoId;
      sendMessage('VIDEO_ENDED', data);
      currentSessionId = null;
      pendingPlay = false;
      playToken++;
    }

    function bindVideo(video: HTMLVideoElement): void {
      if (video.hasAttribute('data-jp343-tracked')) return;
      video.setAttribute('data-jp343-tracked', 'true');

      video.addEventListener('play', () => {
        if (video !== boundVideo) return;
        if (pauseDebounceTimer) { clearTimeout(pauseDebounceTimer); pauseDebounceTimer = null; }
        // a running session resumes even muted
        const resuming = Boolean(currentSessionId || pendingPlay) && !isDecorativeVideo(video);
        if (!resuming && !canStartNow(video)) return;
        nextPlayAttemptAt = 0;
        if (video.readyState >= 3) startTracking(video);
      });
      video.addEventListener('playing', () => {
        if (video !== boundVideo) return;
        if (pauseDebounceTimer) { clearTimeout(pauseDebounceTimer); pauseDebounceTimer = null; }
        lastVideoTime = video.currentTime;
        lastTickAt = performance.now();
      });
      video.addEventListener('pause', () => {
        if (video !== boundVideo) return;
        mutedProbeMs = 0;
        flushDelta();
        if (pauseDebounceTimer) clearTimeout(pauseDebounceTimer);
        pauseDebounceTimer = setTimeout(() => {
          pauseDebounceTimer = null;
          if (!currentSessionId && !pendingPlay) return;
          if (video.paused && !video.ended) {
            log('[JP343] custom-sites: pause');
            const data: Record<string, unknown> = {};
            if (currentSessionId) data.sessionId = currentSessionId;
            sendMessage('VIDEO_PAUSE', data);
          }
        }, 300);
      });
      video.addEventListener('ended', () => {
        if (video !== boundVideo) return;
        log('[JP343] custom-sites: ended');
        mutedProbeMs = 0;
        endSession();
      });
      video.addEventListener('waiting', () => { if (video === boundVideo) flushDelta(); });
      video.addEventListener('timeupdate', () => {
        if (video !== boundVideo) return;
        if (video.paused || video.ended) return;
        const ct = video.currentTime;
        const now = performance.now();
        const delta = ct - lastVideoTime;
        const ms = playbackDeltaMs(delta, now - lastTickAt, video.playbackRate);
        lastVideoTime = ct;
        lastTickAt = now;
        if (!currentSessionId && !pendingPlay) {
          if (ms <= 0 || isDecorativeVideo(video) || Date.now() < nextPlayAttemptAt) return;
          if (canStartNow(video)) { startTracking(video, mutedProbeMs); return; }
          // probe only while the tab is seen
          if (document.visibilityState !== 'visible') return;
          mutedProbeMs += ms;
          if (mutedProbeMs >= MUTED_START_MS) startTracking(video, mutedProbeMs);
          return;
        }
        if (delta < 0 && video.loop) { endSession(); return; }
        if (ms > 0) {
          accumulatedDeltaMs += ms;
          if (accumulatedDeltaMs >= 10_000) flushDelta();
        }
      });
    }

    function syncVideo(): void {
      const vids = collectVideos();

      // early return only shields a live session; strong signals still end it
      if (boundVideo && vids.includes(boundVideo) && (currentSessionId || pendingPlay)) {
        const meta = currentMeta();
        const srcChanged = boundSrc !== '' && boundVideo.currentSrc !== '' && boundVideo.currentSrc !== boundSrc;
        if (meta.videoId !== currentVideoId || boundVideo.loop || srcChanged) {
          endSession();
          currentTitle = meta.title;
          currentVideoId = meta.videoId;
          currentUrl = meta.url;
          boundSrc = boundVideo.currentSrc;
          if (!boundVideo.paused && !boundVideo.ended && canStartNow(boundVideo) && boundVideo.readyState >= 3) startTracking(boundVideo);
        }
        return;
      }

      const previous = boundVideo;
      endSession();
      boundVideo = null;

      const video = pickVideo(videoCandidates(vids));
      if (video !== previous) mutedProbeMs = 0;
      if (!video) return;
      const meta = currentMeta();
      boundVideo = video;
      boundSrc = video.currentSrc;
      currentTitle = meta.title;
      currentVideoId = meta.videoId;
      currentUrl = meta.url;
      bindVideo(video);
      if (!video.paused && !video.ended && canStartNow(video) && video.readyState >= 3 && Date.now() >= nextPlayAttemptAt) {
        startTracking(video, mutedProbeMs);
      }
    }

    if (document.body) {
      const observer = new MutationObserver(() => {
        if (!browser.runtime?.id) { cleanup(); return; }
        syncVideo();
      });
      observer.observe(document.body, { childList: true, subtree: true });
      observers.push(observer);
    }

    intervalIds.push(setInterval(() => {
      if (!browser.runtime?.id) { cleanup(); return; }
      syncVideo();
    }, 1000));
    syncVideo();

    browser.runtime.onMessage.addListener((message) => {
      if (message?.type === 'GET_CONTENT_TIME') {
        if (!currentSessionId) return undefined;
        return Promise.resolve({ unflushedMs: Math.round(accumulatedDeltaMs), sessionId: currentSessionId });
      }
      const ownsSession = Boolean(currentSessionId || pendingPlay);
      if (message?.type === 'PAUSE_VIDEO' && boundVideo && ownsSession) boundVideo.pause();
      if (message?.type === 'RESUME_VIDEO' && boundVideo && ownsSession) boundVideo.play();
      if (message?.type === 'TAB_ACTIVATED') { nextPlayAttemptAt = 0; syncVideo(); }
      return undefined;
    });
  }
});
