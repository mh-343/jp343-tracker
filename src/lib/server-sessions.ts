import type { CachedServerSession } from '../types';
import { STORAGE_KEYS } from '../types';
import { canonicalServerEntryId } from './background/server-delete';
import { withStorageLock } from './storage-lock';
import { postJsonWithRetry, coalesceRefresh, type RefreshState } from './server-fetch';
import { applyLocalRenamesToSessions } from './background/custom-site-names';
import { reconcileDeletedServerEntries } from './background/server-session-reconcile';
import { normalizeIsPassive, serverPassiveShare } from './attention';
import {
  applyAuthParams,
  awaitServerCacheStartup,
  buildOwnedCache,
  captureServerRequestContext,
  isContextStillCurrent,
  isCredentialStillCurrent,
  requestCredentialsMode
} from './server-cache';

const REFRESH_THROTTLE_MS = 30000;
const RECENT_SESSIONS_REQUEST_LIMIT = 50;
const LEGACY_SERVER_SESSION_CAP = 20;
const refreshState: RefreshState = { inFlight: null, lastAttempt: 0 };

export function fetchAndCacheServerSessions(force = false): Promise<void> {
  return coalesceRefresh(refreshState, REFRESH_THROTTLE_MS, force, runSessionsFetch);
}

async function readSessions(retries?: number) {
  await awaitServerCacheStartup();
  const context = await captureServerRequestContext();
  if (!context) return;

  const params = new URLSearchParams();
  applyAuthParams(params, context, {
    token: 'jp343_extension_get_recent_sessions',
    nonce: 'jp343_get_recent_sessions'
  });
  params.set('limit', String(RECENT_SESSIONS_REQUEST_LIMIT));

  const requestedAt = Date.now();
  const result = await postJsonWithRetry(context.ajaxUrl, params, 'get_recent_sessions', {
    credentials: requestCredentialsMode(context),
    retries
  });
  const rawSessions = result?.data?.sessions;
  if (result?.success !== true || !Array.isArray(rawSessions)) return;
  const owner = result.data?.owner_user_id;
  if (owner !== undefined && owner !== context.ownerUserId) return;
  if (context.credentialKind === 'nonce' && owner === undefined) return;
  const confirmedEmpty = owner === context.ownerUserId && result.data?.empty_confirmed === true
    && result.data.total_seconds === 0 && rawSessions.length === 0;
  const appliedLimit = appliedServerLimit(result.data?.limit);

  const mapped: CachedServerSession[] = (rawSessions as Record<string, unknown>[]).map(s => ({
    id: s.id as number | string,
    project_id: (s.project_id || '') as string,
    title: (s.project_name || s.title || 'Session') as string,
    platform: (s.platform || '') as string,
    // unrounded: the popup sums sessions and formats once
    duration_min: ((s.duration_seconds as number) || ((s.duration_minutes || s.minutes || 0) as number) * 60) / 60,
    date: ((s.logged_at || s.date || '') as string).replace(' ', 'T'),
    url: (s.resource_url || s.url || undefined) as string | undefined,
    thumbnail: (s.image || undefined) as string | undefined,
    activityType: (s.activity_type || undefined) as string | undefined,
    isPassive: normalizeIsPassive(s.is_passive),
    passiveShare: serverPassiveShare(s),
  }));

  return { mapped, context, requestedAt, appliedLimit, confirmedEmpty };
}

export async function readServerEntryIds(): Promise<Set<string> | undefined> {
  const snapshot = await readSessions(0);
  if (!snapshot) return undefined;
  const { mapped, context, requestedAt, appliedLimit, confirmedEmpty } = snapshot;
  await reconcileDeletedServerEntries(requestedAt, appliedLimit, context, mapped, confirmedEmpty);
  if (!await isContextStillCurrent(context) || !await isCredentialStillCurrent(context)) return undefined;
  return new Set(mapped.map(s => canonicalServerEntryId(s.id)).filter((id): id is string => id !== null));
}

async function runSessionsFetch(): Promise<void> {
  const snapshot = await readSessions();
  if (!snapshot) return;
  const { mapped, context, requestedAt, appliedLimit, confirmedEmpty } = snapshot;
  const wrote = await withStorageLock(async () => {
    const sessions = await applyLocalRenamesToSessions(mapped);
    if (!await isContextStillCurrent(context)) return false;
    const envelope = buildOwnedCache(context.ownerUserId, sessions, Date.now());
    await browser.storage.local.set({ [STORAGE_KEYS.CACHED_SERVER_SESSIONS]: envelope });
    return true;
  });
  if (wrote) await reconcileDeletedServerEntries(requestedAt, appliedLimit, context, mapped, confirmedEmpty);
}

// servers without a limit field still cap at 20
function appliedServerLimit(raw: unknown): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (Number.isInteger(value) && value > 0) return Math.min(value, RECENT_SESSIONS_REQUEST_LIMIT);
  return LEGACY_SERVER_SESSION_CAP;
}
