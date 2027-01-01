import type { TrackingSession, VideoState, PendingEntry, Platform, ActivityType, AttentionPreference, LangSignalSource } from '../types';
import { PLATFORM_ACTIVITY_TYPE, SENSOR_VERSION, activityAllowsPassive } from '../types';
import { countersToEntryFields, flushAttentionHold, focusMajorityIsPassive } from './attention';
import { sessionStartTime } from './late-start';
import { seasonStartBetween } from './season-boundary';

const DEBUG_MODE = import.meta.env.DEV;
const log = DEBUG_MODE ? console.log.bind(console) : (..._args: unknown[]) => {};

export function generateId(): string {
  return `ext_${crypto.randomUUID()}`;
}

export function generateProjectId(platform: Platform, title: string, videoId: string | null): string {
  const normalized = title
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 30);

  if (videoId) {
    return `ext_${platform}_${videoId}`;
  }
  return `ext_${platform}_${normalized}`;
}

export function isReading(entry: { activityType?: ActivityType; platform: Platform }): boolean {
  return entry.activityType === 'reading' || PLATFORM_ACTIVITY_TYPE[entry.platform] === 'reading';
}

function stripToOrigin(url: string): string {
  try { return new URL(url).origin + '/'; } catch { return url; }
}

export function sensorEntryFields(session: TrackingSession): Partial<PendingEntry> {
  const fields: Partial<PendingEntry> = {};
  if (session.asrState) fields.asrState = session.asrState;
  if (session.ytCategory) fields.ytCategory = session.ytCategory;
  if (session.isLive != null) fields.isLive = session.isLive;
  if (session.videoDurationSec) fields.videoDurationSec = session.videoDurationSec;
  if (session.estimateState) {
    fields.estimateState = session.estimateState;
    if (session.speechRatio != null) fields.speechRatio = session.speechRatio;
  }
  if (session.trackingMode) fields.trackingMode = session.trackingMode;
  if (Object.keys(fields).length > 0) fields.sensorVersion = SENSOR_VERSION;
  return fields;
}

export function attentionEntryFields(session: TrackingSession): Partial<PendingEntry> {
  const flushed = flushAttentionHold({ counters: session.attnCounters, hold: session.attnHold, last: session.attnLast });
  const counted = activityAllowsPassive(session.activityType) ? countersToEntryFields(flushed.counters) : {};
  const choice = session.attentionOverride;
  if (counted.attnFocusSec !== undefined) {
    return {
      ...counted,
      ...(choice ? { attentionChoice: choice } : {}),
      isPassive: choice ? choice === 'passive' : focusMajorityIsPassive(counted)
    };
  }
  const mode = choice ?? session.attention;
  if (!mode) return {};
  return { isPassive: mode === 'passive' };
}

// sessions from older versions keep old ids
export function sessionOwnsId(session: TrackingSession, id: unknown): boolean {
  if (id === session.id) return true;
  return typeof id === 'string' && Array.isArray(session.previousIds) && session.previousIds.includes(id);
}

export function sessionEntry(session: TrackingSession): PendingEntry {
  const durationMinutes = session.accumulatedMs / 60000;

  const entry: PendingEntry = {
    id: session.id,
    trackingOwner: session.trackingOwner,
    date: new Date(session.startTime).toISOString(),
    duration_min: durationMinutes,
    project: session.title,
    project_id: generateProjectId(
      session.platform,
      session.title,
      session.videoId
    ),
    platform: session.platform,
    source: 'extension',
    url: session.customSiteHost ? stripToOrigin(session.url) : session.url,
    thumbnail: session.thumbnailUrl,
    synced: false,
    syncedAt: null,
    syncAttempts: 0,
    lastSyncError: null,
    channelId: session.channelId,
    channelName: session.channelName,
    channelUrl: session.channelUrl,
    activityType: session.activityType,
    langSignal: session.langSignal,
    langSignalSrc: session.langSignalSrc,
    serverEntryId: null,
    ...sensorEntryFields(session),
    ...attentionEntryFields(session)
  };

  return entry;
}

// Ends the part before a season start and keeps the session running.
// runningMs: time since lastUpdate that is not in accumulatedMs yet
export function splitAtSeasonStart(session: TrackingSession, now: number, runningMs = 0): PendingEntry | null {
  const start = seasonStartBetween(session.startTime, now);
  if (start === null) return null;
  const before = Math.min(runningMs, Math.max(0, start - session.lastUpdate));
  session.accumulatedMs += before;
  session.lastUpdate += before;
  // too short to be saved alone: it moves over as a whole
  if (session.accumulatedMs < 60000) {
    session.startTime = start;
    return null;
  }
  const entry = sessionEntry(session);
  session.previousIds = [...new Set([session.id, ...(session.previousIds ?? [])])];
  session.id = generateId();
  session.startTime = session.isActive ? start : now;
  session.accumulatedMs = 0;
  session.attnCounters = undefined;
  session.attnHold = undefined;
  session.attnLast = undefined;
  return entry;
}

export class TimeTracker {
  private session: TrackingSession | null = null;
  private isInAd: boolean = false;
  onSeasonSplit: ((entry: PendingEntry) => void) | null = null;

  constructor() {
    setInterval(() => this.tick(), 1000);
  }

  startSession(videoState: VideoState, tabId?: number, activityTypeOverride?: ActivityType, attentionPreference: AttentionPreference = 'auto', playStartedAt?: number): TrackingSession {
    const now = Date.now();

    if (this.session && this.session.url === videoState.url) {
      this.splitOnResume(now);
      this.session.isActive = true;
      this.session.isPaused = false;
      this.session.lastUpdate = now;
      if (tabId) this.session.tabId = tabId;

      const hadNoChId = this.session.channelId === null;
      const chIdChanged = videoState.channelId && !hadNoChId && this.session.channelId !== videoState.channelId;
      const gotChId = videoState.channelId && hadNoChId;
      const chNameCorrection = !videoState.channelId && hadNoChId
        && videoState.channelName && this.session.channelName
        && videoState.channelName !== this.session.channelName;
      if (videoState.channelName && (this.session.channelName === null || chIdChanged || gotChId || chNameCorrection)) {
        this.session.channelId = videoState.channelId || null;
        this.session.channelName = videoState.channelName;
        this.session.channelUrl = videoState.channelUrl || null;
        const reason = chIdChanged ? '(corrected)' : gotChId ? '(ID late-delivered)' : chNameCorrection ? '(name corrected)' : '(initial)';
        log('[JP343] Channel updated on session resume:', videoState.channelName, reason);
      }

      if (this.session.thumbnailUrl === null && videoState.thumbnailUrl) {
        this.session.thumbnailUrl = videoState.thumbnailUrl;
        log('[JP343] Thumbnail updated on session resume');
      }

      if (this.session.audioLanguage == null && videoState.audioLanguage) {
        this.session.audioLanguage = videoState.audioLanguage;
      }
      this.updateSessionSensorData(videoState);

      log('[JP343] Session resumed:', this.session.title);
      return this.session;
    }

    if (this.session) {
      this.finalizeSession();
    }

    this.session = {
      id: generateId(),
      platform: videoState.platform,
      title: videoState.title,
      url: videoState.url,
      videoId: videoState.videoId,
      tabId: tabId || null,
      startTime: sessionStartTime(playStartedAt, now),
      accumulatedMs: 0,
      lastUpdate: now,
      isActive: true,
      isPaused: false,
      thumbnailUrl: videoState.thumbnailUrl,
      channelId: videoState.channelId || null,
      channelName: videoState.channelName || null,
      channelUrl: videoState.channelUrl || null,
      audioLanguage: videoState.audioLanguage ?? null,
      originalTitle: videoState.originalTitle ?? null,
      activityType: activityTypeOverride ?? PLATFORM_ACTIVITY_TYPE[videoState.platform]
    };
    // a preset is a choice, measuring goes on
    if (attentionPreference === 'passive' && activityAllowsPassive(this.session.activityType)) {
      this.session.attention = 'passive';
      this.session.attentionOverride = 'passive';
    } else if (attentionPreference === 'active' && activityAllowsPassive(this.session.activityType)) {
      this.session.attention = 'active';
      this.session.attentionOverride = 'active';
    }
    this.updateSessionSensorData(videoState);

    log('[JP343] New session started:', this.session.title);
    return this.session;
  }

  pauseSession(): void {
    if (this.session && this.session.isActive) {
      if (this.session.platform === 'generic') this.tick();
      this.session.isActive = false;
      this.session.isPaused = true;
      log('[JP343] Session paused');
    }
  }

  resumeSession(): void {
    if (this.session && this.session.isPaused) {
      this.splitOnResume(Date.now());
      this.session.isActive = true;
      this.session.isPaused = false;
      this.session.lastUpdate = Date.now();
      log('[JP343] Session resumed');
    }
  }

  resumeAutoAttention(): boolean {
    if (!this.session || this.session.attentionOverride === undefined) return false;
    this.session.attentionOverride = undefined;
    return true;
  }

  clearSession(): void {
    this.session = null;
    this.isInAd = false;
  }

  restoreSession(saved: TrackingSession): void {
    const now = Date.now();
    this.session = { ...saved, lastUpdate: now };
    log('[JP343] Session restored:', saved.title, Math.round(saved.accumulatedMs / 1000), 's');
  }

  // fill-only merge, never overwrites present values
  updateSessionSensorData(videoState: VideoState): void {
    const session = this.session;
    if (!session || session.platform !== 'youtube') return;
    if (session.originalTitle == null && videoState.originalTitle) session.originalTitle = videoState.originalTitle;
    if (session.asrState == null && videoState.asrState) session.asrState = videoState.asrState;
    if (session.ytCategory == null && videoState.ytCategory) session.ytCategory = videoState.ytCategory;
    if (session.isLive == null && videoState.isLive != null) session.isLive = videoState.isLive;
    if (
      session.videoDurationSec == null &&
      Number.isFinite(videoState.duration) &&
      videoState.duration > 0
    ) {
      session.videoDurationSec = Math.round(videoState.duration);
    }
    if (session.estimateState == null && videoState.estimateState) {
      session.estimateState = videoState.estimateState;
      if (videoState.speechRatio != null) session.speechRatio = videoState.speechRatio;
    }
  }

  // never downgrades
  updateSessionLangSignal(src: LangSignalSource): void {
    if (!this.session) return;
    this.session.langSignal = 'ja';
    if (!this.session.langSignalSrc || src === 'script') {
      this.session.langSignalSrc = src;
    }
  }

  clearSessionLangSignal(): void {
    if (!this.session) return;
    delete this.session.langSignal;
    delete this.session.langSignalSrc;
  }

  onAdStart(): void {
    if (!this.isInAd) {
      this.isInAd = true;
      log('[JP343] Ad detected - tracking paused');
    }
  }

  onAdEnd(): void {
    if (this.isInAd) {
      this.isInAd = false;
      if (this.session) {
        this.session.lastUpdate = Date.now();
      }
      log('[JP343] Ad ended - tracking resumed');
    }
  }

  splitAtSeasonStart(now: number, runningMs = 0): void {
    if (!this.session) return;
    const entry = splitAtSeasonStart(this.session, now, runningMs);
    if (entry) this.onSeasonSplit?.(entry);
  }

  // a part cut while paused begins when playing goes on, the same moment in every copy of the extension
  private splitOnResume(now: number): void {
    this.splitAtSeasonStart(now);
    const session = this.session;
    if (session?.isPaused && session.accumulatedMs === 0 && session.previousIds?.length) session.startTime = now;
  }

  private tick(): void {
    if (!this.session || !this.session.isActive || this.isInAd) return;
    if (this.session.platform !== 'generic') return;
    if (this.session.customSiteHost) return;

    const now = Date.now();
    const delta = now - this.session.lastUpdate;

    const counts = delta > 0 && delta < 5000;

    this.splitAtSeasonStart(now, counts ? delta : 0);
    if (counts) {
      this.session.accumulatedMs += now - this.session.lastUpdate;
    }

    this.session.lastUpdate = now;
  }

  finalizeSession(): PendingEntry | null {
    if (!this.session) {
      return null;
    }

    if (this.session.platform === 'generic') this.tick();

    if (this.session.accumulatedMs < 60000) {
      log('[JP343] Session too short (<1min), discarded');
      this.session = null;
      return null;
    }

    const entry = sessionEntry(this.session);

    this.session = null;
    return entry;
  }

  stopSession(): PendingEntry | null {
    return this.finalizeSession();
  }

  getCurrentSession(): TrackingSession | null {
    return this.session;
  }

  getCurrentDurationMs(): number {
    if (!this.session) return 0;
    let totalMs = this.session.accumulatedMs;
    if (this.session.isActive && !this.isInAd) {
      let liveMs = Date.now() - this.session.lastUpdate;
      // deltas refresh lastUpdate every <=10s
      if (this.session.customSiteHost) liveMs = Math.min(liveMs, 11_000);
      totalMs += liveMs;
    }
    return totalMs;
  }

  getCurrentDuration(): string {
    return this.formatMs(this.getCurrentDurationMs());
  }

  formatDurationFromMs(ms: number): string {
    return this.formatMs(ms);
  }

  private formatMs(totalMs: number): string {
    const totalSeconds = Math.floor(totalMs / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (hours > 0) {
      return `${hours}h ${minutes}m ${seconds}s`;
    } else if (minutes > 0) {
      return `${minutes}m ${seconds}s`;
    } else {
      return `${seconds}s`;
    }
  }

  isAdPlaying(): boolean {
    return this.isInAd;
  }

  updateSessionTitle(newTitle: string): boolean {
    if (!this.session) {
      return false;
    }
    this.session.title = newTitle;
    this.session.titleManuallyEdited = true;
    log('[JP343] Session title manually changed:', newTitle);
    return true;
  }

  updateSessionTitleFromAutoFetch(newTitle: string): boolean {
    if (!this.session) {
      return false;
    }
    if (this.session.titleManuallyEdited) {
      log('[JP343] Title update ignored (manually edited)');
      return false;
    }
    this.session.title = newTitle;
    return true;
  }

  updateSessionChannelInfo(channelId: string | null, channelName: string | null, channelUrl: string | null): boolean {
    if (!this.session) return false;

    const hadNoChannelId = this.session.channelId === null;
    const channelIdChanged = channelId && !hadNoChannelId && this.session.channelId !== channelId;
    const gotNewChannelId = channelId && hadNoChannelId;
    const nameOnlyCorrection = !channelId && hadNoChannelId
      && channelName && this.session.channelName
      && channelName !== this.session.channelName;

    if (channelName && (
      this.session.channelName === null
      || channelIdChanged
      || gotNewChannelId
      || nameOnlyCorrection
    )) {
      const reason = channelIdChanged ? '(ID corrected)'
        : gotNewChannelId ? '(ID late-delivered)'
        : nameOnlyCorrection ? '(name corrected)'
        : '(initial)';
      this.session.channelId = channelId;
      this.session.channelName = channelName;
      this.session.channelUrl = channelUrl;
      log('[JP343] Channel info updated:', channelName, reason);
      return true;
    }
    return false;
  }

  addDelta(deltaMs: number, expectedSessionId?: string): boolean {
    if (!this.session || !this.session.isActive || this.isInAd) return false;
    if (expectedSessionId !== undefined && this.session.id !== expectedSessionId) return false;
    if (!(deltaMs > 0)) return false;
    this.session.accumulatedMs += deltaMs;
    this.session.lastUpdate = Date.now();
    return true;
  }

  getSessionId(): string | null {
    return this.session?.id ?? null;
  }

  updateSessionUrl(newUrl: string): void {
    if (this.session && !this.session.customSiteHost) {
      this.session.url = newUrl;
    }
  }

  updateSessionThumbnail(thumbnailUrl: string): boolean {
    if (!this.session) return false;

    if (this.session.thumbnailUrl === null && thumbnailUrl) {
      this.session.thumbnailUrl = thumbnailUrl;
      log('[JP343] Thumbnail set retroactively');
      return true;
    }
    return false;
  }

}

export const tracker = new TimeTracker();
