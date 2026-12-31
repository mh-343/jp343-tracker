import type { CachedServerSession, ExtensionSettings, ExtensionStats, PendingEntry } from '../../types';
import { STORAGE_KEYS } from '../../types';
import { withStorageLock } from '../storage-lock';
import { readSyncPending } from './sync-queue';
import { isContextStillCurrent, isCredentialStillCurrent, type ServerRequestContext } from '../server-cache';
import { canonicalServerEntryId } from './server-delete';
import { applyStatsSubtraction, loadStats } from './stats-managers';
import { withStatsUpdate } from './stats-snapshot';
import { updateBadge } from '../badge-service';

// logged_at from the server has no timezone; parse naive
// timestamps as UTC so they line up with the entry's ISO date.
function parseServerTime(value: string): number {
  const hasZone = /[zZ]$|[+-]\d\d:?\d\d$/.test(value);
  return Date.parse(value.includes('T') && !hasZone ? value + 'Z' : value);
}

interface ServerSessionReconcileDeps {
  log: (...args: unknown[]) => void;
  loadSettings: () => Promise<ExtensionSettings>;
}

let deps: ServerSessionReconcileDeps = {
  log: () => {},
  loadSettings: () => Promise.reject(new Error('not initialized')),
};

export function initServerSessionReconcile(next: ServerSessionReconcileDeps): void {
  deps = next;
}

export function selectServerDeletedEntries(
  pending: PendingEntry[],
  sessions: CachedServerSession[],
  requestedAt: number,
  requestLimit: number,
  confirmedEmpty = false
): PendingEntry[] {
  if (!sessions.length && !confirmedEmpty) return [];

  const presentIds = new Set<string>();
  const times: number[] = [];
  for (const session of sessions) {
    const id = canonicalServerEntryId(session.id);
    if (id === null || presentIds.has(id)) return [];
    presentIds.add(id);
    const time = parseServerTime(session.date);
    if (!Number.isFinite(time)) return [];
    times.push(time);
  }

  const windowMin = sessions.length >= requestLimit ? Math.min(...times) : Number.NEGATIVE_INFINITY;

  return pending.filter(entry => {
    if (!entry.synced) return false;
    const id = canonicalServerEntryId(entry.serverEntryId);
    if (id === null || presentIds.has(id)) return false;

    // server keeps seconds, the client keeps ms
    const loggedAt = parseServerTime(entry.date);
    if (!Number.isFinite(loggedAt) || loggedAt < windowMin + 1000) return false;

    if (!entry.syncedAt) return false;
    const syncedAt = parseServerTime(entry.syncedAt);
    if (!Number.isFinite(syncedAt) || syncedAt >= requestedAt) return false;
    return true;
  });
}

export async function reconcileDeletedServerEntries(
  requestedAt: number,
  requestLimit: number,
  context: ServerRequestContext,
  sessions: CachedServerSession[],
  confirmedEmpty: boolean
): Promise<void> {
  await withStorageLock(async () => {
    try {
      if (!await isContextStillCurrent(context) || !await isCredentialStillCurrent(context)) return;
      const owner = context.ownerUserId;
      const pending = await readSyncPending();
      const deleted = selectServerDeletedEntries(
        pending.filter(e => e.trackingOwner === `account:${owner}`),
        sessions,
        requestedAt,
        requestLimit,
        confirmedEmpty
      );
      if (deleted.length === 0) return;

      const settings = await deps.loadSettings();
      const dayStartHour = settings.dayStartHour || 0;
      const removed = new Set(deleted);

      await withStatsUpdate(async () => {
        let stats: ExtensionStats = await loadStats();
        for (const entry of deleted) {
          stats = applyStatsSubtraction(stats, entry, dayStartHour, settings.attentionVisibleActive === true);
        }
        const remaining = pending.filter(entry => !removed.has(entry));
        await browser.storage.local.set({
          [STORAGE_KEYS.STATS]: stats,
          [STORAGE_KEYS.PENDING]: remaining,
        });
      });
      updateBadge();
      deps.log('[JP343] Reconciled ' + deleted.length + ' server-deleted entr' + (deleted.length === 1 ? 'y' : 'ies'));
    } catch (error) {
      deps.log('[JP343] Server-delete reconcile failed:', error);
    }
  });
}
