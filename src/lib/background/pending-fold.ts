import type { ExtensionSettings, PendingEntry } from '../../types';
import { DEFAULT_SETTINGS, STORAGE_KEYS } from '../../types';
import { applyMergeUpdate, findMergeTarget, wasSentBefore } from './pending-merge';
import { canonicalServerEntryId } from './server-delete';
import { attentionRetagBefore, type AttentionRetagMove } from './stats-managers';
import { trackingScope } from './tracking-store';

// how long new time waits for a server answer
const HOLD_MS = 10 * 60_000;

export async function readMergeRules(): Promise<{ enabled: boolean; dayStartHour: number }> {
  const stored = (await browser.storage.local.get(STORAGE_KEYS.SETTINGS))[STORAGE_KEYS.SETTINGS] as Partial<ExtensionSettings> | undefined;
  const settings = { ...DEFAULT_SETTINGS, ...stored };
  return { enabled: settings.mergeSameDaySessions, dayStartHour: settings.dayStartHour || 0 };
}

export function findServerTarget(
  pending: PendingEntry[], piece: PendingEntry, dayStartHour: number, serverIds?: Set<string>
): PendingEntry | undefined {
  if (wasSentBefore(piece)) return undefined;
  return findMergeTarget(pending.filter(e => {
    const id = canonicalServerEntryId(e.serverEntryId);
    return id !== null && (!serverIds || serverIds.has(id));
  }), piece, dayStartHour);
}

export async function needsServerCheck(pending: PendingEntry[]): Promise<boolean> {
  const { enabled, dayStartHour } = await readMergeRules();
  const owner = trackingScope().owner;
  return enabled && pending.some(e => e.trackingOwner === owner && !!findServerTarget(pending, e, dayStartHour));
}

export function waitsForServerCheck(pending: PendingEntry[], piece: PendingEntry, dayStartHour: number, now: number): boolean {
  return Math.abs(now - Date.parse(piece.date)) < HOLD_MS && !!findServerTarget(pending, piece, dayStartHour);
}

// Caller must hold the storage lock
export function foldIntoServerEntries(pending: PendingEntry[], serverIds: Set<string>, dayStartHour: number): AttentionRetagMove[] {
  const owner = trackingScope().owner;
  const moves: AttentionRetagMove[] = [];
  for (const piece of pending.filter(e => e.trackingOwner === owner)) {
    const target = findServerTarget(pending, piece, dayStartHour, serverIds);
    if (!target) continue;
    const before = attentionRetagBefore(target);
    applyMergeUpdate(target, piece);
    pending.splice(pending.indexOf(piece), 1);
    moves.push({ entry: { ...target }, before }, { entry: { ...piece, duration_min: 0 }, before: attentionRetagBefore(piece) });
  }
  return moves;
}
