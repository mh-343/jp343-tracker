import type { TrackingScope } from './background/tracking-store';
import { STORAGE_KEYS } from '../types';

let revision = '';

export function pageRevision(): string {
  return revision;
}

export async function startTrackingPage(start: () => void): Promise<void> {
  const key = STORAGE_KEYS.TRACKING_SCOPE;
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[key]?.oldValue) return;
    if ((changes[key].oldValue as TrackingScope).revision === (changes[key].newValue as TrackingScope | undefined)?.revision) return;
    document.documentElement.hidden = true;
    location.reload();
  });
  const reply = await browser.runtime.sendMessage({ type: 'GET_TRACKING_SCOPE' });
  if (!reply?.success || !reply.revision) {
    document.body.textContent = 'Local sessions are unavailable. Reopen this page to try again.';
    return;
  }
  revision = reply.revision;
  start();
}

export async function verifyPageRevision(): Promise<void> {
  const stored = await browser.storage.local.get(STORAGE_KEYS.TRACKING_SCOPE);
  if (!revision || (stored[STORAGE_KEYS.TRACKING_SCOPE] as TrackingScope | undefined)?.revision !== revision) throw new Error('Account changed');
}
