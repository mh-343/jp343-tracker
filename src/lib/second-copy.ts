import { STORAGE_KEYS } from '../types';
import { asRecord } from './sync-policy';
import { stableUserId } from './auth-helpers';
import { loadUserState } from './server-cache';

export async function markSecondCopy(ownerUserId: number): Promise<void> {
  await browser.storage.local.set({ [STORAGE_KEYS.SECOND_COPY]: { ownerUserId, seenAt: Date.now() } });
}

export async function clearSecondCopy(): Promise<void> {
  await browser.storage.local.remove(STORAGE_KEYS.SECOND_COPY);
}

export async function hasSecondCopy(): Promise<boolean> {
  const stored = await browser.storage.local.get(STORAGE_KEYS.SECOND_COPY);
  const ownerUserId = asRecord(stored[STORAGE_KEYS.SECOND_COPY])?.ownerUserId;
  if (typeof ownerUserId !== 'number') return false;
  const user = await loadUserState();
  return !!user?.isLoggedIn && stableUserId(user) === ownerUserId;
}
