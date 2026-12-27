import { STORAGE_KEYS as K } from '../../types';
import type { CustomSitesState, ExtensionSettings, PendingEntry } from '../../types';
import { withStorageLock } from '../storage-lock';
import { resetEntrySync } from '../sync-policy';
import { addTrackingEntry, trackingScope, type LegacyData } from './tracking-store';

export function occupiedIds(data: Record<string, unknown>, legacy: LegacyData): Set<string> {
  const archive = data[K.TRACKING_ARCHIVE] as Record<string, Record<string, unknown>>;
  const ids = new Set<string>();
  for (const slot of [data, ...Object.values(archive)]) {
    for (const entry of (slot[K.PENDING] ?? []) as PendingEntry[]) {
      for (const id of sessionIds(entry)) ids.add(id);
    }
  }
  for (const entry of legacy.cache) ids.add(entry.id);
  return ids;
}

function assignable(e: PendingEntry): boolean {
  // failed uploads may go again, the server dedupes
  return e.synced === false && !e.syncedAt && !e.serverEntryId && !e.mergeResync
    && (e.duration_min >= 1 || !!e.chars);
}

function sessionIds(e: PendingEntry): string[] {
  return [e.id, ...(e.mergedSessionIds ?? [])];
}

export function reviewState(legacy: LegacyData) {
  const scope = trackingScope();
  const imported = new Map(legacy.imported?.map(item => [item.id, item]));
  const entries = legacy.entries.filter(e => (imported.get(e.id)?.owner ?? scope.owner) === scope.owner);
  const kept = new Set(legacy.kept);
  const gsm = legacy.retained[K.GSM] as { enabled?: boolean; serverOwner?: number; catchUpOwner?: number } | undefined;
  const preferences = [K.CUSTOM_SITES, K.ACTIVITY_PREFS].some(key => Object.keys(legacy.retained[key] ?? {}).length) ||
    !!(gsm?.enabled && !gsm.serverOwner && !gsm.catchUpOwner);
  return { entries, imported, preferences, count: entries.filter(e => !kept.has(e.id)).length };
}

export async function reviewTracking(revision: string, ids?: string[], backup = false, action?: 'keep' | 'preferences') {
  return withStorageLock(async () => {
    const scope = trackingScope();
    if (revision !== scope.revision) return { success: false };
    const data = await browser.storage.local.get([K.TRACKING_LEGACY, K.TRACKING_ARCHIVE, K.PENDING, K.STATS, K.SETTINGS, K.DISPLAY_NAME, K.CUSTOM_SITES, K.ACTIVITY_PREFS, K.GSM]);
    const legacy = data[K.TRACKING_LEGACY] as LegacyData;
    const { entries, imported, preferences } = reviewState(legacy);
    if (action === 'keep') {
      legacy.kept = [...new Set([...(legacy.kept ?? []), ...entries.map(e => e.id)])];
      await browser.storage.local.set({ [K.TRACKING_LEGACY]: legacy });
      return { success: true };
    }
    if (action === 'preferences' && preferences) {
      const retained = legacy.retained;
      const custom = data[K.CUSTOM_SITES] as CustomSitesState | undefined;
      const patch: Record<string, unknown> = {
        [K.ACTIVITY_PREFS]: { ...retained[K.ACTIVITY_PREFS] as object, ...data[K.ACTIVITY_PREFS] as object }
      };
      if (custom) {
        const previous = (retained[K.CUSTOM_SITES] ?? {}) as CustomSitesState['names'];
        const names = Object.fromEntries(Object.entries(previous).map(([id, name]) => [id, { ...name, localOnly: true }]));
        patch[K.CUSTOM_SITES] = { ...custom, names: { ...names, ...custom.names } };
      }
      const gsm = retained[K.GSM] as { enabled: boolean; serverOwner?: number; catchUpOwner?: number } | undefined;
      if (gsm?.enabled && !gsm.serverOwner && !gsm.catchUpOwner) {
        if (!data[K.GSM]) patch[K.GSM] = gsm;
        else retained[K.GSM] = { ...gsm, enabled: false };
      }
      delete retained[K.ACTIVITY_PREFS];
      if (custom) delete retained[K.CUSTOM_SITES];
      if (patch[K.GSM]) delete retained[K.GSM];
      await browser.storage.local.set({ ...patch, [K.TRACKING_LEGACY]: legacy });
      return { success: true };
    }
    if (action) return { success: false };
    if (backup) {
      const imports = legacy.imports.filter((_, i) => legacy.importOwners?.[i] === scope.owner);
      const sources = new Set(entries.map(e => imported.get(e.id)?.snapshotIndex));
      const [index] = sources;
      let stats = legacy.retained[K.STATS];
      if (sources.size === 1 && index !== undefined && legacy.importOwners?.[index] === scope.owner) {
        stats = legacy.imports[index];
      } else if (entries.length && entries.every(e => imported.has(e.id))) {
        stats = imports.length === 1 ? imports[0] : undefined;
      }
      return { success: true, backup: { entries, stats, imports, names: legacy.retained[K.CUSTOM_SITES] } };
    }
    const used = occupiedIds(data, legacy);
    const seen = new Set<string>();
    for (const id of legacy.entries.flatMap(sessionIds)) {
      if (seen.has(id)) used.add(id);
      seen.add(id);
    }
    const available = (e: PendingEntry) => scope.owner.startsWith('account:') && assignable(e)
      && !sessionIds(e).some(id => used.has(id));
    if (!ids) return {
      success: true, preferences, account: data[K.DISPLAY_NAME] || scope.owner,
      entries: entries.map(e => ({
        id: e.id, date: e.date, duration: e.duration_min, title: e.project, available: available(e)
      }))
    };
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string')) return { success: false };
    const selected = new Set(ids);
    const rows = entries.filter(e => selected.has(e.id));
    if (rows.length !== ids.length || !rows.every(available)) return { success: false };
    for (const e of rows) {
      resetEntrySync(e);
      if (imported.get(e.id)?.counted) {
        (data[K.PENDING] as PendingEntry[]).push({ ...e, trackingOwner: scope.owner });
      } else {
        addTrackingEntry(data, e, scope.owner, data[K.SETTINGS] as ExtensionSettings);
      }
    }
    legacy.imported = (legacy.imported ?? []).filter(item => !selected.has(item.id));
    legacy.entries = legacy.entries.filter(e => !selected.has(e.id));
    await browser.storage.local.set({ [K.PENDING]: data[K.PENDING], [K.STATS]: data[K.STATS], [K.TRACKING_LEGACY]: legacy });
    return { success: true };
  });
}
