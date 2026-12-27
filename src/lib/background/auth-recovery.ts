import type { AuthSnapshot, AuthTransition, ExtensionSettings, JP343UserState } from '../../types';
import { STORAGE_KEYS } from '../../types';
import { withStorageLock } from '../storage-lock';
import { LOGGED_OUT_USER_STATE, mergeAuthState, normalizeAjaxUrl, resolveAjaxUrl, stableUserId } from '../auth-helpers';
import { captureAuthSnapshot, matchesAuthSnapshot, buildCacheInvalidationPatch, readServerCacheEpoch } from '../server-cache';
import { freshChannelSyncState } from './channel-sync';

const RECOVERY_COOLDOWN_MS = 60_000;

export type AuthRecoveryStatus = 'healed' | 'expired' | 'transient';

export interface AuthRecoveryResult {
  status: AuthRecoveryStatus;
  userState: JP343UserState | null;
}

interface NonceRefreshData {
  userId?: number | null;
  nonce?: string | null;
  ajaxUrl?: string | null;
  extApiToken?: string | null;
  avatarUrlSmall?: string | null;
}

export interface AuthCommitResult {
  state: JP343UserState;
  identityChanged: boolean;
  rejected: boolean;
}

type AuthPatch = Record<string, unknown>;
type Transition = (id: number | null, patch: AuthPatch) => Promise<() => void>;
let prepareTransition: Transition | undefined;
let serialize = <T>(action: () => Promise<T>) => action();

export function bindTrackingTransition(prepare: Transition, run: typeof serialize): void {
  prepareTransition = prepare;
  serialize = run;
}

export async function commitAuthState(
  incoming: Partial<JP343UserState> | null | undefined,
  transition: AuthTransition,
  options: { displayName?: string; expected?: AuthSnapshot } = {}
): Promise<AuthCommitResult> {
  return serialize(() => withStorageLock(async () => {
    const stored = await browser.storage.local.get(STORAGE_KEYS.USER);
    const previous = (stored[STORAGE_KEYS.USER] as JP343UserState | undefined) ?? null;
    const merged = mergeAuthState(previous, incoming, transition);
    if (options.expected && !await matchesAuthSnapshot(options.expected)) {
      return { state: previous ?? LOGGED_OUT_USER_STATE, identityChanged: false, rejected: true };
    }
    if (merged.rejected) {
      return { state: merged.state, identityChanged: false, rejected: true };
    }

    if (previous && stableUserId(previous) && !stableUserId(merged.state) && transition !== 'explicit-logout') {
      return { state: previous, identityChanged: false, rejected: true };
    }
    const ownerChanged = stableUserId(previous) !== stableUserId(merged.state) || transition === 'explicit-logout';
    const patch: Record<string, unknown> = { [STORAGE_KEYS.USER]: merged.state };

    if (ownerChanged) {
      Object.assign(patch, buildCacheInvalidationPatch(await readServerCacheEpoch() + 1));
      const nextOwner = stableUserId(merged.state);
      patch[STORAGE_KEYS.CHANNEL_SYNC] = nextOwner === null ? null : freshChannelSyncState(nextOwner);
      patch[STORAGE_KEYS.AVATAR_DATA] = null;
      patch[STORAGE_KEYS.AVATAR_USER_ID] = null;
      patch[STORAGE_KEYS.DISPLAY_NAME] = null;
      const settingsRes = await browser.storage.local.get(STORAGE_KEYS.SETTINGS);
      const settings = settingsRes[STORAGE_KEYS.SETTINGS] as ExtensionSettings | undefined;
      // the first login seeds the account with the guest lists
      if (settings && stableUserId(previous) !== null) {
        patch[STORAGE_KEYS.SETTINGS] = { ...settings, blockedChannels: [], whitelistedChannels: [] };
      }
    }

    if (options.displayName) patch[STORAGE_KEYS.DISPLAY_NAME] = options.displayName;

    const apply = ownerChanged ? await prepareTransition?.(stableUserId(merged.state), patch) : undefined;
    await browser.storage.local.set(patch);
    apply?.();
    return { state: merged.state, identityChanged: ownerChanged, rejected: false };
  }));
}

async function recoverAuth(userState: JP343UserState): Promise<AuthRecoveryResult> {
  const expected = await captureAuthSnapshot();
  if (expected.ownerUserId !== stableUserId(userState) || expected.token !== (userState.extApiToken ?? null)) {
    return { status: 'transient', userState: null };
  }
  const ajaxUrl = resolveAjaxUrl(userState);
  let text: string;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let resp: Response;
    try {
      resp = await fetch(ajaxUrl, {
        method: 'POST',
        credentials: 'include',
        signal: controller.signal,
        body: new URLSearchParams({
          action: 'jp343_extension_nonce_refresh',
          ext_version: browser.runtime.getManifest().version,
        }),
      });
    } finally {
      clearTimeout(timeout);
    }
    text = await resp.text();
    if (text.trim() === '0') return { status: 'expired', userState: null };
    if (!resp.ok) return { status: 'transient', userState: null };
  } catch {
    return { status: 'transient', userState: null };
  }

  if (text === '0' || text.trim() === '') return { status: 'expired', userState: null };

  let parsed: { success?: boolean; data?: NonceRefreshData };
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: 'expired', userState: null };
  }

  if (parsed.success && parsed.data?.nonce) {
    const d = parsed.data;
    const incoming: Partial<JP343UserState> = {
      isLoggedIn: true,
      userId: d.userId ?? null,
      nonce: d.nonce,
      ajaxUrl: normalizeAjaxUrl(d.ajaxUrl) ?? ajaxUrl,
      extApiToken: d.extApiToken ?? null
    };
    if (d.avatarUrlSmall !== undefined) incoming.avatarUrlSmall = d.avatarUrlSmall || null;
    const commit = await commitAuthState(incoming, 'authoritative', { expected });
    if (commit.rejected) return { status: 'transient', userState: null };
    return { status: 'healed', userState: commit.state };
  }
  return { status: 'expired', userState: null };
}

let lastAttemptAt = 0;
let inFlight: Promise<AuthRecoveryResult> | null = null;

export async function attemptRecovery(userState?: JP343UserState | null): Promise<AuthRecoveryResult> {
  if (inFlight) return inFlight;
  if (Date.now() - lastAttemptAt < RECOVERY_COOLDOWN_MS) {
    return { status: 'transient', userState: null };
  }
  lastAttemptAt = Date.now();

  inFlight = (async (): Promise<AuthRecoveryResult> => {
    const stored = (await browser.storage.local.get(STORAGE_KEYS.USER))[STORAGE_KEYS.USER] as JP343UserState | undefined;
    const state = userState ?? stored ?? null;
    if (!state) return { status: 'transient', userState: null };
    const result = await recoverAuth(state);
    if (result.status === 'healed') {
      await clearReloginHint();
    } else if (result.status === 'expired') {
      await setReloginHint();
    }
    return result;
  })();

  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

async function setReloginHint(): Promise<void> {
  await browser.storage.local.set({ [STORAGE_KEYS.RELOGIN_REQUIRED]: Date.now() });
}

export async function clearReloginHint(): Promise<void> {
  await browser.storage.local.remove(STORAGE_KEYS.RELOGIN_REQUIRED);
}
