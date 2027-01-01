import type { PendingEntry } from '../../types';
import { MAX_ENTRY_MIN } from '../../types';
import { getLocalDateString } from '../format-utils';
import { readerForPlatform } from '../reader-sources';
import { resetEntrySync } from '../sync-policy';
import { focusMajorityIsPassive, hasAttentionCounters } from '../attention';
import { sameSeason } from '../season-boundary';

// measured and old entries never mix
function sameAttentionKind(a: PendingEntry, b: PendingEntry): boolean {
  if (a.attentionChoice !== b.attentionChoice) return false;
  const measuredA = hasAttentionCounters(a);
  if (measuredA !== hasAttentionCounters(b)) return false;
  return measuredA || a.isPassive === b.isPassive;
}

export function findMergeTarget(
  pending: PendingEntry[],
  entry: PendingEntry,
  dayStartHour: number
): PendingEntry | undefined {
  const entryDay = getLocalDateString(new Date(entry.date), dayStartHour);
  const isReaderEntry = !!readerForPlatform(entry.platform);
  return pending.find(e =>
    entry.trackingOwner !== 'legacy' && e.trackingOwner === entry.trackingOwner &&
    e.project_id === entry.project_id &&
    (isReaderEntry || e.project === entry.project) &&
    e.duration_min + entry.duration_min <= MAX_ENTRY_MIN &&
    sameAttentionKind(e, entry) &&
    getLocalDateString(new Date(e.date), dayStartHour) === entryDay &&
    sameSeason(Date.parse(e.date), Date.parse(entry.date))
  );
}

// furthest page and char position win, done stays done
function mergeReadingState(target: PendingEntry, entry: PendingEntry): void {
  if (entry.readingCurrentPage != null && (target.readingCurrentPage == null || entry.readingCurrentPage > target.readingCurrentPage)) {
    target.readingCurrentPage = entry.readingCurrentPage;
  }
  if (entry.readingCompleted) target.readingCompleted = true;
  if (entry.readingUnit === 'char' && entry.readingOffset != null
      && (target.readingUnit !== 'char' || target.readingOffset == null || entry.readingOffset >= target.readingOffset)) {
    target.readingUnit = 'char';
    target.readingOffset = entry.readingOffset;
    target.readingTotal = entry.readingTotal;
  }
  if (entry.seriesUuid) target.seriesUuid = entry.seriesUuid;
  if (entry.seriesTitle) target.seriesTitle = entry.seriesTitle;
  if (entry.volumeTitle) target.volumeTitle = entry.volumeTitle;
}

export function wasSentBefore(entry: PendingEntry): boolean {
  return entry.synced || !!entry.syncedAt || !!entry.syncState?.everSent || entry.syncAttempts > 0 || entry.serverEntryId != null || !!entry.mergeResync;
}

export function neverConfirmed(entry: PendingEntry): boolean {
  return !entry.synced && !entry.syncedAt && entry.serverEntryId == null;
}

export function applyMergeUpdate(mergeTarget: PendingEntry, entry: PendingEntry): void {
  const wasSent = wasSentBefore(mergeTarget);
  const source = readerForPlatform(entry.platform);
  if (source && entry.project && !source.fallbackNameRe.test(entry.project)) {
    mergeTarget.project = entry.project;
  }
  mergeTarget.mergedSessionIds = [...(mergeTarget.mergedSessionIds ?? []), ...(entry.mergedSessionIds ?? []), entry.id];
  mergeTarget.duration_min += entry.duration_min;
  if (hasAttentionCounters(entry)) {
    mergeTarget.attnFocusSec = (mergeTarget.attnFocusSec ?? 0) + (entry.attnFocusSec ?? 0);
    mergeTarget.attnVisibleSec = (mergeTarget.attnVisibleSec ?? 0) + (entry.attnVisibleSec ?? 0);
    mergeTarget.attnHiddenSec = (mergeTarget.attnHiddenSec ?? 0) + (entry.attnHiddenSec ?? 0);
    if (!mergeTarget.attentionChoice) mergeTarget.isPassive = focusMajorityIsPassive(mergeTarget);
  }
  if (entry.chars) mergeTarget.chars = (mergeTarget.chars ?? 0) + entry.chars;
  mergeReadingState(mergeTarget, entry);
  if (!mergeTarget.thumbnail && entry.thumbnail) {
    mergeTarget.thumbnail = entry.thumbnail;
  }
  if (entry.langSignal === 'ja') {
    mergeTarget.langSignal = 'ja';
    if (!mergeTarget.langSignalSrc || entry.langSignalSrc === 'script') {
      mergeTarget.langSignalSrc = entry.langSignalSrc;
    }
  }
  if (!mergeTarget.asrState && entry.asrState) mergeTarget.asrState = entry.asrState;
  if (!mergeTarget.ytCategory && entry.ytCategory) mergeTarget.ytCategory = entry.ytCategory;
  if (mergeTarget.isLive == null && entry.isLive != null) mergeTarget.isLive = entry.isLive;
  if (!mergeTarget.videoDurationSec && entry.videoDurationSec) {
    mergeTarget.videoDurationSec = entry.videoDurationSec;
  }
  if (!mergeTarget.estimateState && entry.estimateState) {
    mergeTarget.estimateState = entry.estimateState;
    if (entry.speechRatio != null) mergeTarget.speechRatio = entry.speechRatio;
  }
  if (!mergeTarget.trackingMode && entry.trackingMode) mergeTarget.trackingMode = entry.trackingMode;
  if (!mergeTarget.sensorVersion && entry.sensorVersion) mergeTarget.sensorVersion = entry.sensorVersion;
  if (wasSent) {
    mergeTarget.synced = false;
    mergeTarget.syncedAt = null;
    mergeTarget.mergeResync = true;
  }
  resetEntrySync(mergeTarget);
  if (wasSent && mergeTarget.syncState) mergeTarget.syncState.everSent = true;
}
