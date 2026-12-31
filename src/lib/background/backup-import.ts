import type { ExtensionSettings, ExtensionStats, PendingEntry } from '../../types';
import { DEFAULT_SETTINGS, STORAGE_KEYS, PLATFORM_ACTIVITY_TYPE } from '../../types';
import { withStorageLock } from '../storage-lock';
import { trackingScope, type LegacyData } from './tracking-store';
import { occupiedIds } from './tracking-review';

function assertFiniteImportedStats(stats: ExtensionStats): void {
  if (!stats.dailyMinutes || (stats.currentStreak != null && (!Number.isSafeInteger(stats.currentStreak) || stats.currentStreak < 0))
    || (stats.lastActiveDate && (typeof stats.lastActiveDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(stats.lastActiveDate)))) {
    throw new Error('Invalid backup stats');
  }
  const maps = [stats.dailyMinutes, stats.hourlyMinutes, stats.readingDailyMinutes, stats.dailyActiveMinutes, stats.dailyPassiveMinutes];
  for (const map of maps) {
    if (map == null) continue;
    if (typeof map !== 'object' || Array.isArray(map) ||
        Object.keys(map).some(k => !/^[0-9T: -]+$/.test(k))) throw new Error('Invalid backup stats');
    for (const value of Object.values(map)) {
      if (!Number.isFinite(value) || value < 0) throw new Error('Invalid backup stats');
    }
  }
  for (const [date, day] of Object.entries(stats.dailyMinutesByActivity ?? {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !day || typeof day !== 'object' || Array.isArray(day) ||
        Object.keys(day).some(k => !/^[a-z][a-z_-]*$/i.test(k) || k in Object.prototype)) throw new Error('Invalid backup stats');
    for (const value of Object.values(day ?? {})) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new Error('Invalid backup stats');
    }
  }
  if (stats.totalMinutes !== undefined && (!Number.isFinite(stats.totalMinutes) || stats.totalMinutes < 0)) {
    throw new Error('Invalid backup stats');
  }
}

export async function importPendingBackup(entries: PendingEntry[], stats: ExtensionStats, settings?: ExtensionSettings, report?: { statsRestored: boolean }): Promise<number> {
  if (!Array.isArray(entries) || !stats || typeof stats.dailyMinutes !== 'object' || entries.some(e =>
    !e || typeof e.id !== 'string' || !e.id || typeof e.date !== 'string' || typeof e.project_id !== 'string'
    || !Number.isFinite(Date.parse(e.date)) || typeof e.project !== 'string' || typeof e.url !== 'string'
    || !Number.isFinite(e.duration_min) || e.duration_min < 0 || e.duration_min > 1440
    || typeof e.platform !== 'string' || !Object.hasOwn(PLATFORM_ACTIVITY_TYPE, e.platform)
    || (e.mergedSessionIds != null && (!Array.isArray(e.mergedSessionIds) || e.mergedSessionIds.some(id => typeof id !== 'string')))
  )) throw new Error('Invalid backup sessions');
  assertFiniteImportedStats(stats);
  return withStorageLock(async () => {
    const data = await browser.storage.local.get([STORAGE_KEYS.TRACKING_LEGACY, STORAGE_KEYS.TRACKING_ARCHIVE, STORAGE_KEYS.PENDING, STORAGE_KEYS.SETTINGS, STORAGE_KEYS.SETTINGS_QUEUE, STORAGE_KEYS.STATS]);
    const legacy = data[STORAGE_KEYS.TRACKING_LEGACY] as LegacyData;
    const owner = trackingScope().owner;
    const existing = data[STORAGE_KEYS.STATS] as ExtensionStats | undefined;
    const restore = !existing?.totalMinutes && !Object.keys(existing?.dailyMinutes ?? {}).length &&
      !(data[STORAGE_KEYS.PENDING] as PendingEntry[] | undefined)?.length &&
      (!!stats.totalMinutes || !!Object.keys(stats.dailyMinutes).length);
    const snapshot: ExtensionStats = {
      totalMinutes: stats.totalMinutes ?? Object.values(stats.dailyMinutes).reduce((a, b) => a + b, 0),
      currentStreak: stats.currentStreak ?? 0, lastActiveDate: stats.lastActiveDate || '',
      dailyMinutes: stats.dailyMinutes, hourlyMinutes: stats.hourlyMinutes ?? {},
      readingDailyMinutes: stats.readingDailyMinutes ?? {}, dailyMinutesByActivity: stats.dailyMinutesByActivity ?? {},
      dailyActiveMinutes: stats.dailyActiveMinutes ?? {}, dailyPassiveMinutes: stats.dailyPassiveMinutes ?? {}
    };
    const serialized = JSON.stringify(snapshot);
    let snapshotIndex = legacy.imports.findIndex((previous, i) =>
      legacy.importOwners?.[i] === owner && JSON.stringify(previous) === serialized);
    if (snapshotIndex === -1) {
      snapshotIndex = legacy.imports.length;
      (legacy.importOwners ??= [])[snapshotIndex] = owner;
      legacy.imports.push(snapshot);
    }
    const ids = occupiedIds(data, legacy);
    for (const e of legacy.entries) ids.add(e.id);
    let count = 0;
    for (const entry of entries) {
      if (ids.has(entry.id)) continue;
      ids.add(entry.id);
      const safe: PendingEntry = {
        id: entry.id, project: entry.project, project_id: entry.project_id, platform: entry.platform,
        date: entry.date, duration_min: entry.duration_min, source: 'extension', trackingOwner: 'legacy',
        url: entry.url, thumbnail: null, channelName: null, channelUrl: null, channelId: null,
        synced: entry.synced === true, syncedAt: entry.syncedAt ?? null, syncAttempts: Number(entry.syncAttempts) || 0,
        lastSyncError: entry.lastSyncError ?? null, serverEntryId: entry.serverEntryId ?? null,
        mergeResync: !!entry.mergeResync,
        ...(entry.mergedSessionIds?.length ? { mergedSessionIds: entry.mergedSessionIds } : {}),
        activityType: PLATFORM_ACTIVITY_TYPE[entry.platform]
      };
      legacy.entries.push(safe);
      (legacy.imported ??= []).push({ owner, id: safe.id, counted: restore, snapshotIndex });
      count++;
    }
    const patch: Record<string, unknown> = { [STORAGE_KEYS.TRACKING_LEGACY]: legacy };
    if (restore) patch[STORAGE_KEYS.STATS] = snapshot;
    if (report) report.statsRestored = restore;
    if (settings) {
      const current = { ...DEFAULT_SETTINGS, ...data[STORAGE_KEYS.SETTINGS] as ExtensionSettings };
      const restored: Record<string, unknown> = { ...current };
      const preserve = new Set([
        ...Object.keys(data[STORAGE_KEYS.SETTINGS_QUEUE] ?? {}),
        'blockedChannels', 'whitelistedChannels', 'diagnosticsEnabled', 'difficultyContribEnabled',
        'difficultyVotingEnabled', 'difficultyLocalOnly', 'showDifficultyLevels'
      ]);
      for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof ExtensionSettings)[]) {
        const value = settings[key];
        if (preserve.has(key) || value == null || typeof value !== typeof DEFAULT_SETTINGS[key]) continue;
        if (Array.isArray(value) !== Array.isArray(DEFAULT_SETTINGS[key])) continue;
        restored[key] = value;
      }
      restored.dayStartHour = Math.max(0, Math.min(6, Number(restored.dayStartHour) || 0));
      patch[STORAGE_KEYS.SETTINGS] = restored;
    }
    await browser.storage.local.set(patch);
    return count;
  });
}
