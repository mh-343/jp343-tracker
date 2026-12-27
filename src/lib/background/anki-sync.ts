import type { AnkiCollectionState, AnkiDay, ExtensionSettings } from '../../types';
import { STORAGE_KEYS, DEFAULT_SETTINGS, ANKI_SCHEMA_VERSION } from '../../types';
import { getLocalDateString } from '../format-utils';
import { currentAccount, openAnkiRun, saveAnkiRun, type AnkiRun } from './anki-store';
import { inProfile, AnkiProfileChanged, ensureConnected, getActiveProfile, getDeckNames, pullReviews, pullAllReviews, maturitySnapshot } from './anki-connect';
import type { Revlog } from './anki-connect';

const WINDOW_DAYS = 14;
const DAY_MS = 86_400_000;
const MAX_DAY_SECONDS = 86400;
const ANKI_FULL_PULL_VERSION = 1;
const FULL_PULL_RETRY_MS = DAY_MS;
const DEBUG = import.meta.env.DEV;
const log = DEBUG ? console.log.bind(console) : (..._args: unknown[]) => {};

function emptyDay(): AnkiDay {
  return { seconds: 0, reviews: 0, newCards: 0, reviewPass: 0, reviewTotal: 0, maturePass: 0, matureTotal: 0, learn: 0, review: 0, relearn: 0, cram: 0 };
}

function freshCollection(): AnkiCollectionState {
  return { lastSyncId: 0, backfillDone: false, days: {}, seenCardIds: [], dirtyDays: [], lastPushedAt: null, lastPushError: null };
}

function filterDecks(all: string[], selected: string[]): string[] {
  if (!selected || selected.length === 0) return all;
  return all.filter(d => selected.some(s => d === s || d.startsWith(s + '::')));
}

async function loadDayStartHour(): Promise<number> {
  const result = await browser.storage.local.get(STORAGE_KEYS.SETTINGS);
  const settings = { ...DEFAULT_SETTINGS, ...(result[STORAGE_KEYS.SETTINGS] as Partial<ExtensionSettings> | undefined) };
  return settings.dayStartHour || 0;
}

let androidCache: boolean | null = null;
async function isAndroid(): Promise<boolean> {
  if (androidCache !== null) return androidCache;
  try {
    const info = await browser.runtime.getPlatformInfo();
    androidCache = info.os === 'android';
  } catch {
    androidCache = false;
  }
  return androidCache;
}

function aggregate(reviews: Revlog[], seen: Set<number>, dayStartHour: number): Record<string, AnkiDay> {
  const perDay: Record<string, AnkiDay> = {};
  for (const r of reviews) {
    const type = r[8];
    if (type !== 0 && type !== 1 && type !== 2 && type !== 3) continue;   // fail-closed
    const ms = Number(r[7]);
    const day = getLocalDateString(new Date(r[0]), dayStartHour);
    const d = perDay[day] ?? (perDay[day] = emptyDay());
    d.seconds += Number.isFinite(ms) ? ms / 1000 : 0;
    d.reviews += 1;
    const ease = Number(r[3]);
    const lastIvl = Number(r[5]);
    if (type === 0) {
      d.learn += 1;
    } else if (type === 1) {
      d.review += 1;
      d.reviewTotal += 1;
      if (ease > 1) d.reviewPass += 1;
      if (lastIvl >= 21) {
        d.matureTotal += 1;
        if (ease > 1) d.maturePass += 1;
      }
    } else if (type === 2) {
      d.relearn += 1;
    } else if (type === 3) {
      d.cram += 1;                                  // no retention
    }
    if (!seen.has(r[1])) {                          // first-ever sighting
      seen.add(r[1]);
      d.newCards += 1;
    }
  }
  for (const day of Object.keys(perDay)) {
    perDay[day].seconds = Math.min(Math.round(perDay[day].seconds), MAX_DAY_SECONDS);
  }
  return perDay;
}

function dayStartMs(dateKey: string, dayStartHour: number): number {
  const [year, month, day] = dateKey.split('-').map(Number);
  return new Date(year, month - 1, day, dayStartHour).getTime();
}

function logicalDayStart(time: number, dayStartHour: number): number {
  return dayStartMs(getLocalDateString(new Date(time), dayStartHour), dayStartHour);
}

// cardReviews returns ids above startID
function windowStartId(now: number, lastPullAt: number | undefined, dayStartHour: number): number {
  const recent = logicalDayStart(now - WINDOW_DAYS * DAY_MS, dayStartHour);
  const since = lastPullAt ? logicalDayStart(lastPullAt, dayStartHour) : recent;
  return Math.min(recent, since) - 1;
}

// Anki is the source; snapshot fields stay
function mergeDay(prev: AnkiDay | undefined, fresh: AnkiDay): AnkiDay {
  const next: AnkiDay = { ...fresh, newCards: (prev?.newCards ?? 0) + fresh.newCards };
  if (typeof prev?.colMature === 'number') next.colMature = prev.colMature;
  if (typeof prev?.colYoung === 'number') next.colYoung = prev.colYoung;
  if (typeof prev?.colNew === 'number') next.colNew = prev.colNew;
  return next;
}

async function pullCollection(
  profile: string, known: AnkiCollectionState | undefined, decks: string[], now: number, dayStartHour: number
): Promise<{ reviews: Revlog[]; full: boolean }> {
  const windowId = windowStartId(now, known?.lastPullAt, dayStartHour);
  if (!known?.backfillDone) return { reviews: await pullAllReviews(profile, decks), full: true };
  const repairDue = (known.fullPullVersion ?? 0) < ANKI_FULL_PULL_VERSION
    && (!known.fullPullTriedAt || now - known.fullPullTriedAt >= FULL_PULL_RETRY_MS);
  if (!repairDue) return { reviews: await inProfile(profile, () => pullReviews(decks, windowId)), full: false };
  known.fullPullTriedAt = now;
  try {
    return { reviews: await pullAllReviews(profile, decks), full: true };
  } catch (error) {
    if (error instanceof AnkiProfileChanged) throw error;
    log('[JP343][anki] full pull failed, window only', error);
    return { reviews: await inProfile(profile, () => pullReviews(decks, windowId)), full: false };
  }
}

// camelCase -> server snake_case
function toWireDay(date: string, d: AnkiDay): Record<string, string | number> {
  const wire: Record<string, string | number> = {
    date,
    seconds: d.seconds, reviews: d.reviews, new_cards: d.newCards,
    review_pass: d.reviewPass, review_total: d.reviewTotal,
    mature_pass: d.maturePass, mature_total: d.matureTotal,
    learn: d.learn, relearn: d.relearn, cram: d.cram
  };
  // atomic all-3-or-none; absence = no snapshot (server stores NULL, not 0)
  if (typeof d.colMature === 'number' && typeof d.colYoung === 'number' && typeof d.colNew === 'number') {
    wire.col_mature = d.colMature;
    wire.col_young = d.colYoung;
    wire.col_new = d.colNew;
  }
  return wire;
}

const PUSH_CHUNK = 400;

type PushOutcome =
  | { kind: 'ok' }
  | { kind: 'partial'; failedDates: string[] }
  | { kind: 'fail'; error: string };

interface AnkiSyncResponse {
  success?: boolean;
  data?: { skipped?: number; failed?: number; failed_dates?: unknown; message?: unknown };
}

async function pushChunk(ajaxUrl: string, token: string, days: Record<string, string | number>[]): Promise<PushOutcome> {
  const params = new URLSearchParams({
    action: 'jp343_extension_sync_anki_time',
    ext_api_token: token,
    ext_version: browser.runtime.getManifest().version,
    schema_version: String(ANKI_SCHEMA_VERSION),
    days: JSON.stringify(days)
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  let text: string;
  try {
    const response = await fetch(ajaxUrl, { method: 'POST', credentials: 'omit', signal: controller.signal, body: params });
    if (!response.ok) return { kind: 'fail', error: `HTTP ${response.status}` };
    text = await response.text();
  } catch {
    return { kind: 'fail', error: 'Network error' };
  } finally {
    clearTimeout(timeout);
  }
  if (text === '0') return { kind: 'fail', error: 'server_not_ready' };   // unknown action
  let result: AnkiSyncResponse;
  try { result = JSON.parse(text) as AnkiSyncResponse; } catch { return { kind: 'fail', error: 'Bad response' }; }

  const data = result.data ?? {};
  const message = typeof data.message === 'string' ? data.message : '';
  if (message.toLowerCase().includes('schema')) return { kind: 'fail', error: 'server_not_ready' };

  if (data.skipped !== undefined && data.skipped !== 0) return { kind: 'fail', error: 'Some days were skipped' };
  const failed = typeof data.failed === 'number' ? data.failed : 0;
  if (result.success && failed === 0) return { kind: 'ok' };

  const failedDates = Array.isArray(data.failed_dates)
    ? data.failed_dates.filter((d): d is string => typeof d === 'string')
    : null;
  if (failedDates && failed > 0 && new Set(failedDates).size === failed && failedDates.every(date => days.some(d => d.date === date))) return { kind: 'partial', failedDates };
  return { kind: 'fail', error: message || 'Sync failed' };   // no list: keep all dirty
}

async function pushDays(run: AnkiRun, col: AnkiCollectionState): Promise<void> {
  const { auth } = run;
  const dates = [...col.dirtyDays];
  for (let i = 0; i < dates.length; i += PUSH_CHUNK) {
    const chunk = dates.slice(i, i + PUSH_CHUNK);
    const days = chunk.map(date => toWireDay(date, col.days[date]));
    if (!await currentAccount(auth)) return;
    const outcome = await pushChunk(auth.ajaxUrl, auth.credential, days);
    if (outcome.kind === 'fail') {
      col.lastPushError = outcome.error;
    } else {
      const accepted = new Set(chunk.filter(date => outcome.kind === 'ok' || !outcome.failedDates.includes(date)));
      col.dirtyDays = col.dirtyDays.filter(day => !accepted.has(day));
      if (accepted.size) col.lastPushedAt = Date.now();
      col.lastPushError = outcome.kind === 'ok' ? null : 'Some days failed to sync';
    }
    await saveAnkiRun(run);
    if (outcome.kind !== 'ok') return;
  }
}

async function resetServer(run: AnkiRun): Promise<void> {
  const { auth } = run;
  run.state.pendingServerReset = true;
  await saveAnkiRun(run, true);
  if (!await currentAccount(auth)) throw new Error('Account changed.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(auth.ajaxUrl, {
      method: 'POST', credentials: 'omit', signal: controller.signal,
      body: new URLSearchParams({
        action: 'jp343_extension_reset_anki',
        ext_api_token: auth.credential,
        ext_version: browser.runtime.getManifest().version
      })
    });
    if (response.ok && (await response.json() as { success?: boolean }).success === true) return;
  } finally {
    clearTimeout(timer);
  }
  throw new Error('Reset could not be confirmed.');
}

function updateCollection(
  col: AnkiCollectionState, reviews: Revlog[], full: boolean, pulledAt: number,
  hour: number, maturity: Awaited<ReturnType<typeof maturitySnapshot>>
): void {
  const recent = getLocalDateString(new Date(pulledAt - WINDOW_DAYS * DAY_MS), hour);
  const seen = new Set(col.seenCardIds);
  const perDay = aggregate(reviews, seen, hour);
  col.seenCardIds = Array.from(seen);
  const dirty = new Set(col.dirtyDays);
  for (const [day, agg] of Object.entries(perDay)) {
    const prev = col.days[day];
    const next = mergeDay(prev, agg);
    col.days[day] = next;
    if (day >= recent || !prev || JSON.stringify(toWireDay(day, prev)) !== JSON.stringify(toWireDay(day, next))) {
      dirty.add(day);
    }
  }
  if (maturity) {
    const today = getLocalDateString(new Date(), hour);
    const day = col.days[today] ?? (col.days[today] = emptyDay());
    day.colMature = maturity.mature;
    day.colYoung = maturity.young;
    day.colNew = maturity.new;
    dirty.add(today);
  }
  col.dirtyDays = [...dirty];
  col.backfillDone = true;
  col.lastPullAt = pulledAt;
  if (full) {
    col.fullPullVersion = ANKI_FULL_PULL_VERSION;
    delete col.fullPullTriedAt;
  }
}

export async function collectAnki(run: AnkiRun, replacement?: string[], rename = false): Promise<void> {
  const { state, scope } = run;
  const profile = scope.profile;
  if (!profile || !state.enabled || (state.pendingServerReset && !replacement) || await isAndroid()) return;
  const status = await ensureConnected();
  if (status !== 'connected' || profile !== await getActiveProfile()) {
    state.status = status === 'connected' ? 'idle' : status;
    await saveAnkiRun(run);
    if (replacement) throw new Error('Open the linked Anki profile before resetting.');
    return;
  }
  const selection = replacement ?? state.selectedDecks;
  const names = await inProfile(profile, getDeckNames);
  const decks = filterDecks(names, selection);
  if (!decks.length || selection.some(deck => !names.includes(deck))) {
    if (!replacement) {
      state.status = 'error';
      state.missingDecks = true;
      await saveAnkiRun(run);
    }
    throw new Error('Check your Anki deck selection.');
  }
  if (rename) {
    const kept = state.selectedDecks.filter(deck => names.includes(deck));
    if (state.pendingServerReset || kept.length === state.selectedDecks.length ||
        new Set(selection).size !== state.selectedDecks.length || selection.length !== state.selectedDecks.length ||
        kept.some(deck => !selection.includes(deck))) throw new Error('Select one replacement per missing deck.');
  }
  const hour = await loadDayStartHour();
  const col = (!replacement || rename) && Object.hasOwn(state.collections, profile) ? state.collections[profile] : freshCollection();
  const pulledAt = Date.now();
  const { reviews, full } = await pullCollection(profile, col, decks, pulledAt, hour);
  const maturity = await inProfile(profile, () => maturitySnapshot(selection));
  updateCollection(col, reviews, full, pulledAt, hour, maturity);
  delete state.missingDecks;
  if (rename) {
    state.selectedDecks = selection;
  } else if (replacement) {
    await resetServer(run);
    state.pendingServerReset = false;
    state.selectedDecks = selection;
  }
  state.collections = { [profile]: col };
  state.status = 'connected';
  state.lastSyncAt = pulledAt;
  state.schemaVersion = ANKI_SCHEMA_VERSION;
  await saveAnkiRun(run, rename);
  await pushDays(run, col);
}

let busy = false;

export async function withAnkiTask(task: () => Promise<void>): Promise<void> {
  if (busy) throw new Error('Anki sync is in progress. Try again shortly.');
  busy = true;
  try {
    await task();
  } finally {
    busy = false;
  }
}

export async function syncAnki(): Promise<void> {
  if (busy) return;
  await withAnkiTask(async () => {
    try {
      const run = await openAnkiRun();
      if (run) await collectAnki(run);
    } catch (error) {
      log('[JP343][anki] sync error', error);
    }
  });
}
