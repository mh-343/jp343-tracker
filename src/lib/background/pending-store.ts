import { trackingScope } from './tracking-store';
import type { ExtensionSettings, PendingEntry, SavePendingResult } from '../../types';
import { STORAGE_KEYS } from '../../types';
import { withStorageLock } from '../storage-lock';
import { readSyncPending } from './sync-queue';
import { shouldSkipYoutubeMusic } from '../youtube-music';
import { updateBadge } from '../badge-service';
import { attentionRetagBefore, statsWithEntry, type AttentionRetagMove } from './stats-managers';
import { findMergeTarget, applyMergeUpdate, neverConfirmed } from './pending-merge';

interface PendingStoreDeps {
  loadSettings: () => Promise<ExtensionSettings>;
  log: (...args: unknown[]) => void;
}

export async function storePendingEntry(
  entry: PendingEntry,
  bypassMusicSkip: boolean,
  deps: PendingStoreDeps
): Promise<SavePendingResult> {
  // a merge rebooks the target's share, not just the new piece
  let mergeMove: AttentionRetagMove | undefined;
  const result = await withStorageLock<SavePendingResult>(async () => {
    try {
      if (entry.trackingOwner !== trackingScope().owner) return 'error';
      const pending = await readSyncPending();
      if (pending.some(e => e.id === entry.id || e.mergedSessionIds?.includes(entry.id))) return 'duplicate';

      const settings = await deps.loadSettings();
      if (!bypassMusicSkip && shouldSkipYoutubeMusic(entry, settings)) return 'skipped';
      if (settings.mergeSameDaySessions) {
        const dsh = settings.dayStartHour || 0;
        // the upload folds into server entries
        const mergeTarget = findMergeTarget(pending.filter(neverConfirmed), entry, dsh);
        if (mergeTarget) {
          const before = attentionRetagBefore(mergeTarget);
          applyMergeUpdate(mergeTarget, entry);
          mergeMove = { entry: { ...mergeTarget }, before };
          await browser.storage.local.set({ [STORAGE_KEYS.PENDING]: pending, [STORAGE_KEYS.STATS]: await statsWithEntry(entry, mergeMove) });
          deps.log('[JP343] Session merged. Total:', mergeTarget.duration_min.toFixed(1), 'min');
          return 'merged';
        }
      }

      pending.push(entry);
      await browser.storage.local.set({ [STORAGE_KEYS.PENDING]: pending, [STORAGE_KEYS.STATS]: await statsWithEntry(entry) });
      deps.log('[JP343] Entry saved. Pending:', pending.length);
      updateBadge();
      return 'saved';
    } catch (error) {
      deps.log('[JP343] Failed to save entry:', error);
      return 'error';
    }
  });
  return result;
}
