import { accountPreferences, guestFields, guestSettingsQueue } from './settings-queue';
import type { GsmState } from '../gsm/state';
import { gsmViewEntries, toGsmLocalStore } from '../gsm/local-mirror';
import { gsmImportViewEntries, toGsmImportStore } from '../gsm/import';
import { DEFAULT_SETTINGS, DEFAULT_STATS, STORAGE_KEYS as K } from '../../types';
import type { CustomSitesState, ExtensionSettings, ExtensionStats, JP343UserState, PendingEntry, ReaderState, SettingsQueue, TrackingOwner, TrackingSession } from '../../types';
import type { MpchcState } from '../mpchc';
import { emptyMpchcState } from '../mpchc';
import { stableUserId } from '../auth-helpers';
import { generateId, sessionEntry, sessionOwnsId, tracker } from '../time-tracker';
import { withStorageLock } from '../storage-lock';
import { mpchcEntry } from './mpchc-session';
import { applyStatsAddition } from './stats-managers';

type Slot = Record<string, unknown>;
type Archive = Record<string, Slot>;
export interface TrackingScope {
  version: 1;
  owner: TrackingOwner;
  revision: string;
}

export interface LegacyData {
  entries: PendingEntry[];
  cache: PendingEntry[];
  retained: Slot;
  imports: ExtensionStats[];
  importOwners?: TrackingOwner[];
  imported?: { id: string; owner: TrackingOwner; counted: boolean; snapshotIndex?: number; fromGuest?: boolean }[];
  kept?: string[];
}

const keys = [
  K.PENDING, K.STATS, K.SYNC_QUEUE, K.SETTINGS_QUEUE, K.DELETED_ENTRIES, K.PENDING_VOTES,
  K.GSM, K.GSM_LOCAL, K.GSM_OUTBOX, K.GSM_IMPORT,
  K.MOKURO, K.TTU, K.DIFFICULTY_LOCAL, K.DIFFICULTY_CONTRIB_QUEUE,
  K.DIFFICULTY_VOTE_STATE_V2, K.ACTIVITY_PREFS, K.STREAK_RISK_NOTIF_DATE
];

const accountMarks = [
  K.SERVER_CACHE_EPOCH, K.RELOGIN_REQUIRED, K.CACHED_SERVER_STATS, K.CACHED_SERVER_SESSIONS, K.AVATAR_USER_ID
];

let active: TrackingScope | undefined;
let ready: Promise<void> = Promise.resolve();
let serial = Promise.resolve();

export function withTrackingOperation<T>(action: () => Promise<T>): Promise<T> {
  const result = serial.then(() => ready).then(action);
  serial = result.then(() => {}, () => {});
  return result;
}

export function trackingReady(): Promise<void> {
  return ready;
}

export function trackingScope(): TrackingScope {
  if (!active) throw new Error('Tracking storage unavailable');
  return active;
}

function scopeFor(id: number | null): TrackingScope {
  return { version: 1, revision: crypto.randomUUID(), owner: id ? `account:${id}` : `anonymous:${crypto.randomUUID()}` };
}

function slot(data: Slot): Slot {
  return Object.fromEntries(keys.map(key => [key, data[key] ?? null]));
}

function entries(data: Slot): PendingEntry[] {
  const value = data[K.PENDING] ?? [];
  if (!Array.isArray(value)) throw new Error('Invalid session storage');
  return value;
}

export function addTrackingEntry(data: Slot, entry: PendingEntry, owner: TrackingOwner, settings?: ExtensionSettings): void {
  const list = entries(data);
  if (list.some(e => e.id === entry.id || e.mergedSessionIds?.includes(entry.id))) return;
  const stats = (data[K.STATS] ?? structuredClone(DEFAULT_STATS)) as ExtensionStats;
  data[K.STATS] = applyStatsAddition(stats, entry, settings?.dayStartHour ?? 0, !!settings?.attentionVisibleActive);
  list.push({ ...entry, trackingOwner: owner });
  data[K.PENDING] = list;
}

function projectReaders(data: Slot, previous: Slot, id: number | null): void {
  for (const key of [K.MOKURO, K.TTU]) {
    const current = data[key] as ReaderState | undefined;
    const before = previous[key] as ReaderState | undefined;
    if (current || before) data[key] = {
      lastSyncAt: null, totalMinutes: 0, totalChars: 0,
      ...current, ownerId: id, enabled: before?.enabled ?? current?.enabled ?? false,
      baselines: {}, completedVolumes: current?.completedVolumes ?? {},
      pendingCompletionPushes: current?.pendingCompletionPushes ?? []
    };
  }
}

function neverSignedIn(raw: Slot, user: JP343UserState | undefined): boolean {
  const gsm = raw[K.GSM] as GsmState | undefined;
  const outbox = raw[K.GSM_OUTBOX] as { owner?: number } | undefined;
  const trash = raw[K.DELETED_ENTRIES] as { userId?: number | null }[] | undefined;
  return !user?.isLoggedIn && !user?.extApiToken && !user?.userId
    && !accountMarks.some(key => raw[key])
    && !gsm?.serverOwner && !gsm?.catchUpOwner && !outbox?.owner
    && ![K.MOKURO, K.TTU].some(key => (raw[key] as ReaderState | undefined)?.ownerId)
    && !(Array.isArray(trash) && trash.some(snapshot => snapshot.userId))
    && !entries(raw).some(e => e.trackingOwner || e.synced || e.syncedAt || e.serverEntryId
      || e.syncAttempts || e.lastSyncError || e.syncState?.everSent || e.mergeResync);
}

async function keepGuestData(raw: Slot, next: TrackingScope): Promise<void> {
  const session = raw[K.SESSION] as TrackingSession | undefined;
  const player = raw[K.MPCHC] as MpchcState | undefined;
  await browser.storage.local.set({
    ...slot(raw),
    [K.PENDING]: entries(raw).map(e => ({ ...e, trackingOwner: next.owner })),
    [K.SESSION]: session ? { ...session, trackingOwner: next.owner } : null,
    [K.MPCHC]: {
      ...emptyMpchcState(), ...player,
      outbox: player?.outbox ? { ...player.outbox, trackingOwner: next.owner } : null
    },
    [K.TRACKING_SCOPE]: next, [K.TRACKING_ARCHIVE]: {},
    [K.TRACKING_LEGACY]: { entries: [], cache: [], retained: {}, imports: [] } satisfies LegacyData
  });
}

async function migrate(): Promise<void> {
  const stored = await browser.storage.local.get([K.TRACKING_SCOPE, K.USER]);
  const scope = stored[K.TRACKING_SCOPE] as TrackingScope | undefined;
  const id = stableUserId(stored[K.USER] as JP343UserState);
  if (scope !== undefined) {
    if (scope.version !== 1 || !scope.revision || (id ? scope.owner !== `account:${id}` : !scope.owner.startsWith('anonymous:'))) {
      throw new Error('Invalid tracking scope');
    }
    active = scope;
    return;
  }
  const raw = await browser.storage.local.get([...keys, K.CUSTOM_SITES, K.SESSION, K.MPCHC, K.TRACKING_LEGACY, K.TRACKING_ARCHIVE, ...accountMarks]);
  if (raw[K.TRACKING_LEGACY] || raw[K.TRACKING_ARCHIVE]) throw new Error('Incomplete tracking storage');
  const next = scopeFor(id);
  if (!id && neverSignedIn(raw, stored[K.USER] as JP343UserState | undefined)) {
    await keepGuestData(raw, next);
    active = next;
    return;
  }
  const retained = slot(raw);
  const custom = raw[K.CUSTOM_SITES] as CustomSitesState | undefined;
  if (custom) retained[K.CUSTOM_SITES] = custom.names;
  const legacy: LegacyData = { entries: [], cache: [], retained, imports: [] };
  const archive: Archive = {};
  const partition = (owner: string) => archive[owner] ??= slot({});
  for (const e of entries(raw)) {
    if (e.trackingOwner && /^account:[1-9]\d*$/.test(e.trackingOwner)) {
      const owned = partition(e.trackingOwner);
      owned[K.PENDING] ??= [];
      (owned[K.PENDING] as PendingEntry[]).push(e);
    } else {
      const complete = e.synced === true && e.syncedAt && Number.isFinite(Date.parse(e.syncedAt))
        && e.serverEntryId != null && !e.mergeResync && !e.syncState && !e.lastSyncError && !e.syncAttempts;
      (complete ? legacy.cache : legacy.entries).push({ ...e, trackingOwner: 'legacy' });
    }
  }
  delete retained[K.PENDING];
  for (const key of [K.MOKURO, K.TTU]) {
    const reader = raw[key] as ReaderState | undefined;
    if (reader?.ownerId && Number.isSafeInteger(reader.ownerId) && reader.ownerId > 0) {
      partition(`account:${reader.ownerId}`)[key] = reader;
      delete retained[key];
    }
  }
  if (Array.isArray(raw[K.DELETED_ENTRIES])) {
    const snapshots = raw[K.DELETED_ENTRIES] as import('../../types').DeletedEntrySnapshot[];
    retained[K.DELETED_ENTRIES] = snapshots.filter(snapshot => {
      if (!snapshot.userId || !Number.isSafeInteger(snapshot.userId) || snapshot.userId < 1) return true;
      const owned = partition(`account:${snapshot.userId}`);
      owned[K.DELETED_ENTRIES] ??= [];
      (owned[K.DELETED_ENTRIES] as typeof snapshots).push(snapshot);
      return false;
    });
  }
  const gsm = raw[K.GSM] as GsmState | undefined;
  const outbox = raw[K.GSM_OUTBOX] as { owner: number } | undefined;
  if (gsm?.serverOwner && !gsm.catchUpOwner && Number.isSafeInteger(gsm.serverOwner)) {
    partition(`account:${gsm.serverOwner}`)[K.GSM] = gsm;
    delete retained[K.GSM];
  }
  if (outbox?.owner && Number.isSafeInteger(outbox.owner)) {
    partition(`account:${outbox.owner}`)[K.GSM_OUTBOX] = outbox;
    delete retained[K.GSM_OUTBOX];
  }
  const saved = raw[K.SESSION] as TrackingSession | undefined;
  if (saved?.accumulatedMs && Number.isFinite(new Date(saved.startTime).getTime()) && typeof saved.title === 'string') {
    legacy.entries.push({ ...sessionEntry(saved), trackingOwner: 'legacy' });
  } else if (saved) retained[K.SESSION] = saved;
  const player = raw[K.MPCHC] as MpchcState | undefined;
  const piece = player?.session && await mpchcEntry(player.session, true);
  for (const entry of [piece, player?.outbox]) {
    if (entry) legacy.entries.push({ ...entry, trackingOwner: 'legacy' });
  }
  const current = archive[next.owner] ?? slot({});
  delete archive[next.owner];
  // totals stay visible until the next login
  if (!id) current[K.STATS] = raw[K.STATS] ?? null;
  projectReaders(current, raw, id);
  await browser.storage.local.set({
    ...(custom ? { [K.CUSTOM_SITES]: { ...custom, names: {} } } : {}),
    ...current, [K.PENDING]: entries(current), [K.SESSION]: null,
    [K.MPCHC]: { ...emptyMpchcState(), enabled: !!player?.enabled },
    [K.TRACKING_SCOPE]: next, [K.TRACKING_ARCHIVE]: archive, [K.TRACKING_LEGACY]: legacy
  });
  active = next;
}

export function initializeTracking(): Promise<void> {
  ready = withStorageLock(migrate);
  return ready;
}

export async function sendTrackingCommand(tabId: number, type: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      browser.tabs.sendMessage(tabId, { type }),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 350); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function measuredAtSwitch(session: TrackingSession): Promise<TrackingSession> {
  const snapshot = structuredClone(session);
  if (!session.isActive || session.isPaused || tracker.isAdPlaying()) return snapshot;
  if (session.platform === 'generic' && !session.customSiteHost) {
    const elapsed = Date.now() - session.lastUpdate;
    if (elapsed > 0 && elapsed < 5000) snapshot.accumulatedMs += elapsed;
  } else if (session.tabId) {
    try {
      const reading = await sendTrackingCommand(session.tabId, 'GET_CONTENT_TIME');
      if (reading && sessionOwnsId(session, reading.sessionId) && Number.isFinite(reading.unflushedMs)) {
        const windowMs = Date.now() - (session.splitAt ?? session.lastUpdate);
        snapshot.accumulatedMs += Math.max(0, Math.min(windowMs, reading.unflushedMs));
      }
    } catch { /* tab closed */ }
  }
  return snapshot;
}

export async function planTrackingChange(id: number | null, patch: Slot): Promise<() => void> {
  if (!active || (id ? active.owner === `account:${id}` : active.owner.startsWith('anonymous:'))) return () => {};
  const old = active;
  const next = scopeFor(id);
  const data = await browser.storage.local.get([...keys, K.CUSTOM_SITES, K.TRACKING_ARCHIVE, K.MPCHC, K.SETTINGS, K.TRACKING_LEGACY, ...accountMarks]);
  const archive = data[K.TRACKING_ARCHIVE] as Archive;
  const outgoing = slot(data);
  const incoming = archive[next.owner] ?? slot({});
  incoming[K.SETTINGS_QUEUE] ??= null;
  const guest = old.owner.startsWith('anonymous:');
  const legacy = data[K.TRACKING_LEGACY] as LegacyData;
  const currentSettings = data[K.SETTINGS] as ExtensionSettings | undefined;
  const settings = { ...DEFAULT_SETTINGS, ...currentSettings };
  const custom = data[K.CUSTOM_SITES] as CustomSitesState | undefined;
  if (custom) {
    outgoing[K.CUSTOM_SITES] = custom.names;
    const names = incoming[K.CUSTOM_SITES] as CustomSitesState['names'] | undefined;
    patch[K.CUSTOM_SITES] = { ...custom, names: guest ? { ...custom.names, ...names } : names ?? {} };
    delete incoming[K.CUSTOM_SITES];
  }
  if (currentSettings) {
    outgoing[K.SETTINGS] = accountPreferences(settings);
    const previousPreferences = incoming[K.SETTINGS] as Partial<ExtensionSettings> | undefined;
    if (guest) {
      const firstLogin = !Object.keys(archive).length && !accountMarks.some(key => data[key])
        && !Object.keys(legacy.retained).length;
      const selected = guestSettingsQueue(settings, outgoing[K.SETTINGS_QUEUE], firstLogin);
      const queued = incoming[K.SETTINGS_QUEUE] as SettingsQueue | null;
      for (const key of guestFields) {
        if (selected[key] && !queued?.[key]) delete previousPreferences?.[key];
      }
      incoming[K.SETTINGS_QUEUE] = { ...selected, ...queued };
      delete outgoing[K.SETTINGS_QUEUE];
    }
    patch[K.SETTINGS] = {
      ...settings, ...patch[K.SETTINGS] as ExtensionSettings,
      ...accountPreferences(guest ? settings : DEFAULT_SETTINGS), ...previousPreferences
    };
    delete incoming[K.SETTINGS];
  }
  const player = data[K.MPCHC] as MpchcState;
  if (player?.outbox) addTrackingEntry(outgoing, player.outbox, old.owner, settings);
  if (player?.session) {
    const pending = await mpchcEntry(player.session, true);
    if (pending) addTrackingEntry(outgoing, pending, old.owner, settings);
  }
  const session = tracker.getCurrentSession();
  let resumed: TrackingSession | null = null;
  if (session) {
    if (guest) resumed = { ...session, trackingOwner: next.owner };
    else {
      const measured = await measuredAtSwitch(session);
      if (measured.accumulatedMs > 0) addTrackingEntry(outgoing, sessionEntry(measured), old.owner, settings);
      if (session.isActive && !session.isPaused && session.tabId && session.platform !== 'generic' && !session.titleManuallyEdited) {
        const now = Date.now();
        resumed = {
          ...session, id: generateId(), previousIds: [...new Set([session.id, ...(session.previousIds ?? [])])],
          startTime: now, lastUpdate: now, splitAt: now, accumulatedMs: 0, trackingOwner: next.owner,
          attnCounters: undefined, attnHold: undefined, attnLast: undefined,
          attentionOverride: undefined, attention: undefined
        };
      }
    }
  }
  if (guest) {
    const target = incoming[K.STATS] as ExtensionStats | null;
    const restored = legacy.imported?.some(item => item.owner === old.owner && item.counted);
    const transferStats = !!outgoing[K.STATS] && (!legacy.retained[K.STATS] || restored)
      && !target?.totalMinutes && !Object.keys(target?.dailyMinutes ?? {}).length && !entries(incoming).length;
    for (const item of legacy.imported ?? []) {
      if (item.owner !== old.owner) continue;
      item.owner = next.owner;
      item.counted = item.counted && !!transferStats;
      item.fromGuest = true;
    }
    legacy.importOwners = legacy.importOwners?.map(owner => owner === old.owner ? next.owner : owner) ?? [];
    patch[K.TRACKING_LEGACY] = legacy;
    incoming[K.ACTIVITY_PREFS] = {
      ...outgoing[K.ACTIVITY_PREFS] as object, ...incoming[K.ACTIVITY_PREFS] as object
    };
    delete outgoing[K.ACTIVITY_PREFS];
    for (const e of entries(outgoing)) {
      if (e.trackingOwner !== old.owner) throw new Error('Unassigned session');
      addTrackingEntry(incoming, e, next.owner, settings);
    }
    for (const key of [K.MOKURO, K.TTU]) {
      const reader = outgoing[key] as ReaderState | undefined;
      if (!reader) continue;
      const target = incoming[key] as ReaderState | undefined;
      incoming[key] = {
        ...target, enabled: reader.enabled, ownerId: id,
        totalMinutes: (target?.totalMinutes ?? 0) + (reader.totalMinutes ?? 0),
        totalChars: (target?.totalChars ?? 0) + (reader.totalChars ?? 0),
        completedVolumes: { ...target?.completedVolumes, ...reader.completedVolumes },
        pendingCompletionPushes: [...new Set([...(target?.pendingCompletionPushes ?? []), ...(reader.pendingCompletionPushes ?? [])])]
      };
      delete outgoing[key];
    }
    const trash = (value: unknown) => Array.isArray(value) ? value : [];
    incoming[K.DELETED_ENTRIES] = [...trash(outgoing[K.DELETED_ENTRIES]), ...trash(incoming[K.DELETED_ENTRIES])];
    if (outgoing[K.GSM] && !incoming[K.GSM]) {
      const local = gsmViewEntries(toGsmLocalStore(outgoing[K.GSM_LOCAL]));
      const imports = gsmImportViewEntries(toGsmImportStore(outgoing[K.GSM_IMPORT]));
      for (const e of [...local, ...imports]) {
        const stats = (incoming[K.STATS] ?? structuredClone(DEFAULT_STATS)) as ExtensionStats;
        incoming[K.STATS] = applyStatsAddition(stats, e, settings.dayStartHour, false);
      }
      for (const key of [K.GSM, K.GSM_LOCAL, K.GSM_IMPORT]) {
        incoming[key] = outgoing[key];
        delete outgoing[key];
      }
    }
    if (transferStats) incoming[K.STATS] = outgoing[K.STATS];
    for (const key of [K.PENDING, K.STATS, K.DELETED_ENTRIES, K.SETTINGS, K.CUSTOM_SITES, K.SYNC_QUEUE]) delete outgoing[key];
  }
  if (!guest || Object.values(outgoing).some(value => value != null)) archive[old.owner] = outgoing;
  delete archive[next.owner];
  projectReaders(incoming, data, id);
  Object.assign(patch, incoming, {
    [K.PENDING]: entries(incoming), [K.SESSION]: resumed,
    [K.MPCHC]: { ...emptyMpchcState(), enabled: !!player?.enabled },
    [K.TRACKING_ARCHIVE]: archive, [K.TRACKING_SCOPE]: next
  });
  return () => {
    active = next;
    if (resumed) tracker.restoreSession(resumed);
    else tracker.clearSession();
  };
}

export async function pruneTrackingCache(cutoff: number): Promise<void> {
  const data = await browser.storage.local.get([K.TRACKING_ARCHIVE, K.TRACKING_LEGACY]);
  const legacy = data[K.TRACKING_LEGACY] as LegacyData;
  const archive = data[K.TRACKING_ARCHIVE] as Archive;
  const keep = (e: PendingEntry) => !e.synced || !e.syncedAt || Date.parse(e.syncedAt) > cutoff;
  legacy.cache = legacy.cache.filter(keep);
  for (const value of Object.values(archive)) value[K.PENDING] = entries(value).filter(keep);
  await browser.storage.local.set({ [K.TRACKING_ARCHIVE]: archive, [K.TRACKING_LEGACY]: legacy });
}
