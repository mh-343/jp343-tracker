import type { AnkiInfo, AnkiScope, AnkiState } from '../../types';
import { DEFAULT_ANKI_STATE, STORAGE_KEYS } from '../../types';
import { captureServerRequestContext, matchesAuthSnapshot, type ServerRequestContext } from '../server-cache';
import { withStorageLock } from '../storage-lock';
import { ensureConnected, getActiveProfile, getDeckNames } from './anki-connect';

interface Binding {
  owner: number;
  profile: string;
  state: AnkiState;
}

interface AnkiStore {
  version: 1;
  revision: number;
  bindings: Binding[];
  legacy?: AnkiState;
}

export interface AnkiRun {
  auth: ServerRequestContext;
  scope: AnkiScope;
  state: AnkiState;
}

function profileKey(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

async function readStore(): Promise<AnkiStore> {
  const raw = (await browser.storage.local.get(STORAGE_KEYS.ANKI))[STORAGE_KEYS.ANKI] as AnkiStore | AnkiState | undefined;
  if (raw && 'version' in raw) {
    if (raw.version !== 1 || !Array.isArray(raw.bindings)) throw new Error('Unsupported Anki data');
    return raw;
  }
  return { version: 1, revision: 0, bindings: [], legacy: raw };
}

function binding(store: AnkiStore, owner: number): Binding | undefined {
  return store.bindings.find(b => b.owner === owner);
}

function unavailable(store: AnkiStore, owner: number, profile: string): boolean {
  return store.bindings.some(b => b.owner !== owner && profileKey(b.profile) === profileKey(profile));
}

export async function currentAccount(auth: ServerRequestContext): Promise<boolean> {
  return matchesAuthSnapshot({ ownerUserId: auth.ownerUserId, epoch: auth.epoch, token: auth.credential });
}

export async function openAnkiRun(expected?: AnkiScope): Promise<AnkiRun | null> {
  const auth = await captureServerRequestContext();
  if (auth?.credentialKind !== 'token') return null;
  const store = await readStore();
  const link = binding(store, auth.ownerUserId);
  const scope = {
    ownerUserId: auth.ownerUserId, epoch: auth.epoch,
    revision: store.revision, profile: link?.profile ?? null
  };
  if (expected && (expected.ownerUserId !== scope.ownerUserId || expected.epoch !== scope.epoch ||
    expected.revision !== scope.revision || (link && expected.profile !== link.profile))) return null;
  if (!await currentAccount(auth)) return null;
  return { auth, scope, state: link?.state ?? structuredClone(DEFAULT_ANKI_STATE) };
}

function hasAnkiData(store: AnkiStore): boolean {
  return store.bindings.length > 0 || !!store.legacy?.enabled || Object.keys(store.legacy?.collections ?? {}).length > 0;
}

export async function ankiInfo(probe = false): Promise<AnkiInfo> {
  const run = await openAnkiRun();
  if (!run) return { scope: null, known: hasAnkiData(await readStore()) };
  const { scope, state, auth } = run;
  const store = await readStore();
  const info: AnkiInfo = {
    scope, state: scope.profile ? state : undefined,
    paused: !scope.profile && !!store.legacy?.enabled,
    resetNeeded: state.pendingServerReset
  };
  if (probe) {
    const status = await ensureConnected();
    const profile = status === 'connected' ? await getActiveProfile() : null;
    if (profile && profileKey(profile)) {
      if (unavailable(store, auth.ownerUserId, profile) || (scope.profile && scope.profile !== profile)) {
        info.conflict = true;
      } else {
        scope.profile = profile;
        if (!info.state) info.selectedCount = initialDecks(store.legacy, profile).length;
        if (state.enabled) info.decks = (await getDeckNames()).sort();
        if (profile !== await getActiveProfile()) throw new Error('Anki profile changed. Try again.');
      }
    } else {
      if (!info.state) info.scope = { ...scope, profile: null };
      if (info.state) info.state.status = status === 'connected' ? 'error' : status;
    }
  }
  if (!await currentAccount(auth)) return { scope: null };
  return info;
}

export async function saveAnkiRun(run: AnkiRun, changed = false): Promise<void> {
  await withStorageLock(async () => {
    const store = await readStore();
    const { scope, state, auth } = run;
    const link = binding(store, auth.ownerUserId);
    if (!link || link.profile !== scope.profile || store.revision !== scope.revision || !await currentAccount(auth)) {
      throw new Error('Anki settings changed. Refresh and try again.');
    }
    link.state = state;
    if (changed) store.revision++;
    await browser.storage.local.set({ [STORAGE_KEYS.ANKI]: store });
    scope.revision = store.revision;
  });
}

function initialDecks(legacy: AnkiState | undefined, profile: string): string[] {
  if (!legacy || (Object.keys(legacy.collections).length && !Object.hasOwn(legacy.collections, profile))) return [];
  return legacy.selectedDecks ?? [];
}

export async function linkAnki(run: AnkiRun, profile: string): Promise<void> {
  if (!profileKey(profile) || profile !== await getActiveProfile()) throw new Error('Open the selected Anki profile.');
  await withStorageLock(async () => {
    const store = await readStore();
    const { ownerUserId } = run.auth;
    if (store.revision !== run.scope.revision || binding(store, ownerUserId) ||
      unavailable(store, ownerUserId, profile) || !await currentAccount(run.auth)) throw new Error('Cannot link this profile.');
    const legacy = store.legacy;
    const matches = legacy && Object.hasOwn(legacy.collections, profile);
    const collection = matches ? legacy.collections[profile] : undefined;
    const state: AnkiState = {
      ...DEFAULT_ANKI_STATE, enabled: true, activeCollection: profile,
      selectedDecks: initialDecks(legacy, profile),
      collections: collection ? { [profile]: collection } : {},
      pendingServerReset: !!legacy?.pendingServerReset && (matches || !Object.keys(legacy.collections).length)
    };
    if (legacy && (matches || !Object.keys(legacy.collections).length)) {
      delete legacy.collections[profile];
      if (!Object.keys(legacy.collections).length) delete store.legacy;
    }
    store.bindings.push({ owner: ownerUserId, profile, state });
    store.revision++;
    await browser.storage.local.set({ [STORAGE_KEYS.ANKI]: store });
  });
}

export async function importAnki(run: AnkiRun, state: AnkiState): Promise<void> {
  await withStorageLock(async () => {
    const store = await readStore();
    if (store.revision !== run.scope.revision || !await currentAccount(run.auth) ||
        store.legacy || store.bindings.length) throw new Error('Existing Anki data was kept.');
    store.legacy = { ...state, enabled: false, pendingServerReset: false };
    store.revision++;
    await browser.storage.local.set({ [STORAGE_KEYS.ANKI]: store });
  });
}
