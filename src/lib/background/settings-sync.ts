import type {
  ExtensionSettings,
  SettingsQueue,
  SettingsPullResponse,
  SettingsPushResponse,
  SpotifyContentType,
  ColorTheme,
} from '../../types';
import { EMPTY_DAILY_GOALS, STORAGE_KEYS, SYNCED_SETTINGS } from '../../types';
import { dailyGoalsToWire, dailyGoalsFromWire } from '../activity-goals';
import { isAuthFailure } from '../auth-helpers';
import { captureServerRequestContext, matchesAuthSnapshot, type ServerRequestContext } from '../server-cache';
import { withStorageLock } from '../storage-lock';
import { FIRST_CONTACT_FIELDS, guestFields, readSettingsQueue } from './settings-queue';
import { VALID_COLOR_THEMES } from '../theme';

interface SettingsSyncDeps {
  log: (...args: unknown[]) => void;
  loadSettings: () => Promise<ExtensionSettings>;
  saveSettings: (settings: ExtensionSettings, queue: SettingsQueue) => Promise<void>;
  pullChannelsFromServer: () => Promise<void>;
  onAuthFailure: () => Promise<void>;
  onAuthSuccess: () => Promise<void>;
}

let deps: SettingsSyncDeps = {
  log: () => {},
  loadSettings: () => Promise.reject(new Error('not initialized')),
  saveSettings: () => Promise.reject(new Error('not initialized')),
  pullChannelsFromServer: () => Promise.resolve(),
  onAuthFailure: () => Promise.resolve(),
  onAuthSuccess: () => Promise.resolve(),
};

export function normalizeTargetStartTimes(raw: unknown): (string | null)[] {
  const def: (string | null)[] = [null, null, null, null, null, null, null];
  if (!Array.isArray(raw) || raw.length !== 7) return def;
  return raw.map((v: unknown) => (typeof v === 'string' && /^\d{2}:\d{2}$/.test(v)) ? v : null);
}

interface SyncRun {
  context: ServerRequestContext;
  ready: boolean;
  since?: string;
  tail: Promise<unknown>;
  pull?: Promise<boolean>;
}

let active: SyncRun | undefined;
let settingsLastPullTime = 0;

async function currentRun(): Promise<SyncRun | undefined> {
  const context = await captureServerRequestContext();
  if (context?.credentialKind !== 'token') return;
  if (!active || active.context.ownerUserId !== context.ownerUserId || active.context.epoch !== context.epoch
      || active.context.credential !== context.credential) {
    active = { context, ready: false, tail: Promise.resolve() };
  }
  return active;
}

async function current(run: SyncRun): Promise<boolean> {
  const { ownerUserId, credential, epoch } = run.context;
  return run === active && await matchesAuthSnapshot({ ownerUserId, token: credential, epoch });
}

function enqueue<T>(run: SyncRun, action: () => Promise<T>): Promise<T> {
  const result = run.tail.then(action);
  run.tail = result.catch(() => {});
  return result;
}

export function initSettingsSyncCallbacks(callbacks: SettingsSyncDeps): void {
  deps = callbacks;
}

export async function getSettingsLastPullTime(): Promise<number> {
  if (settingsLastPullTime) return settingsLastPullTime;
  try {
    const result = await browser.storage.session.get(STORAGE_KEYS.SETTINGS_PULL_ATTEMPT);
    const stored: unknown = result[STORAGE_KEYS.SETTINGS_PULL_ATTEMPT];
    return typeof stored === 'number' ? stored : 0;
  } catch {
    return 0;
  }
}

// Stamp survives service worker restarts
function stampPullAttempt(): void {
  settingsLastPullTime = Date.now();
  try {
    browser.storage.session.set({ [STORAGE_KEYS.SETTINGS_PULL_ATTEMPT]: settingsLastPullTime }).catch(() => {});
  } catch { /* session storage unavailable */ }
}

export function assertsDailyGoals(settings: ExtensionSettings): boolean {
  const doc = settings.dailyGoals ?? EMPTY_DAILY_GOALS;
  return settings.dailyGoalsTouched === true
    || Object.keys(doc.byActivity).length > 0
    || doc.activeMinutes !== null;
}

type PullData = NonNullable<SettingsPullResponse['data']>;

function mergeSettings(settings: ExtensionSettings, data: PullData, queue: SettingsQueue): void {
  for (const key of guestFields) {
    if (!queue[key]?.firstContact) continue;
    const field = FIRST_CONTACT_FIELDS[key];
    if (!Array.isArray(data.unset_settings) || !data.unset_settings.includes(field)) delete queue[key];
  }

  if (!queue.spotifyContentTypes && Array.isArray(data.spotify_content_types)) {
    settings.spotifyContentTypes = data.spotify_content_types as SpotifyContentType[];
  }
  if (!queue.colorTheme && VALID_COLOR_THEMES.includes(data.color_theme as ColorTheme)) {
    settings.colorTheme = data.color_theme as ColorTheme;
  }
  if (!queue.hideNonJapanese && typeof data.hide_non_japanese === 'boolean') settings.hideNonJapanese = data.hide_non_japanese;
  if (!queue.trackJapaneseOnly && typeof data.track_japanese_only === 'boolean') settings.trackJapaneseOnly = data.track_japanese_only;
  if (!queue.showAttentionUi && typeof data.attention_ui_enabled === 'boolean') settings.showAttentionUi = data.attention_ui_enabled;
  if (typeof data.attention_visible_active === 'boolean') settings.attentionVisibleActive = data.attention_visible_active;
  if (!queue.dailyGoalMinutes && typeof data.daily_goal === 'number' && data.daily_goal > 0) settings.dailyGoalMinutes = data.daily_goal;
  if (!queue.dayStartHour && typeof data.day_boundary_hour === 'number') settings.dayStartHour = Math.max(0, Math.min(6, data.day_boundary_hour));
  if (!queue.targetStartTimes && Array.isArray(data.target_start_times) && data.target_start_times.length === 7) {
    settings.targetStartTimes = normalizeTargetStartTimes(data.target_start_times);
  }
  if (!queue.dailyGoals) {
    if (data.daily_goals != null) {
      const goals = dailyGoalsFromWire(data.daily_goals);
      if (goals && JSON.stringify(settings.dailyGoals ?? EMPTY_DAILY_GOALS) !== JSON.stringify(goals)) {
        settings.dailyGoals = goals;
        settings.dailyGoalsTouched = true;
      }
    } else if (data.daily_goals === null && assertsDailyGoals(settings)) {
      queue.dailyGoals = { revision: crypto.randomUUID() };
    }
  }
}

function pushParams(settings: ExtensionSettings, queue: SettingsQueue): Record<string, string> {
  const params: Record<string, string> = {};
  if (queue.spotifyContentTypes) params.spotify_content_types = JSON.stringify(settings.spotifyContentTypes);
  if (queue.dayStartHour) params.day_boundary_hour = String(settings.dayStartHour);
  if (queue.colorTheme) params.color_theme = settings.colorTheme;
  if (queue.hideNonJapanese) params.hide_non_japanese = String(settings.hideNonJapanese);
  if (queue.trackJapaneseOnly) params.track_japanese_only = String(settings.trackJapaneseOnly);
  if (queue.showAttentionUi) params.attention_ui_enabled = String(settings.showAttentionUi ?? true);
  if (queue.dailyGoalMinutes) params.daily_goal_minutes = String(settings.dailyGoalMinutes);
  if (queue.targetStartTimes) params.target_start_times = JSON.stringify(settings.targetStartTimes);
  if (queue.dailyGoals) params.daily_goals = JSON.stringify(dailyGoalsToWire(settings.dailyGoals ?? EMPTY_DAILY_GOALS));
  const seeds = guestFields.filter(key => queue[key]?.firstContact).map(key => FIRST_CONTACT_FIELDS[key]);
  if (seeds.length) params.only_if_unset = seeds.join(',');
  return params;
}

function request(run: SyncRun): Promise<SettingsPullResponse | undefined>;
function request(run: SyncRun, push: Record<string, string>): Promise<SettingsPushResponse | undefined>;
async function request(run: SyncRun, push?: Record<string, string>): Promise<SettingsPullResponse | SettingsPushResponse | undefined> {
  if (!await current(run)) return;
  const params = new URLSearchParams({
    action: push ? 'jp343_extension_push_settings' : 'jp343_extension_pull_settings',
    ext_api_token: run.context.credential,
  });
  if (push) {
    params.set('extension_version', browser.runtime.getManifest().version);
    for (const [field, value] of Object.entries(push)) params.set(field, value);
  } else if (run.since) params.set('since', run.since);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), push ? 10000 : 15000);
  try {
    const response = await fetch(run.context.ajaxUrl, {
      method: 'POST', credentials: 'omit', signal: controller.signal, body: params,
    });
    if (!response.ok) return;
    const result: SettingsPullResponse | SettingsPushResponse = await response.json();
    if (!await current(run)) return;
    if (result?.success !== true) {
      if (result && isAuthFailure(result)) await deps.onAuthFailure();
      return;
    }
    await deps.onAuthSuccess();
    return result;
  } catch (error) {
    deps.log('[JP343] Settings request failed:', error);
    return;
  } finally {
    clearTimeout(timeout);
  }
}

async function flush(run: SyncRun): Promise<void> {
  if (!run.ready) return;
  const batch = await withStorageLock(async () => {
    if (!await current(run)) return;
    const queue = await readSettingsQueue();
    if (!Object.keys(queue).length) return;
    return { queue, params: pushParams(await deps.loadSettings(), queue) };
  });
  if (!batch) return;
  const response = await request(run, batch.params);
  if (!response) return;
  await withStorageLock(async () => {
    if (!await current(run)) return;
    const queue = await readSettingsQueue();
    for (const key of SYNCED_SETTINGS) {
      if (batch.queue[key] && queue[key]?.revision === batch.queue[key]?.revision) delete queue[key];
    }
    await browser.storage.local.set({ [STORAGE_KEYS.SETTINGS_QUEUE]: queue });
  });
  if (response.data?.refresh && batch.params.only_if_unset) await pull(run, false);
}

export async function syncSettingsToServer(): Promise<void> {
  const run = await currentRun();
  if (!run) return;
  if (run.ready || run.pull) await enqueue(run, () => flush(run));
  else await schedulePull(run);
}

export async function pullAndMergeSettingsFromServer(): Promise<boolean> {
  const run = await currentRun();
  if (!run) return false;
  return schedulePull(run);
}

function schedulePull(run: SyncRun): Promise<boolean> {
  run.pull ??= enqueue(run, () => pull(run)).finally(() => { run.pull = undefined; });
  return run.pull;
}

async function pull(run: SyncRun, sendChanges = true): Promise<boolean> {
  stampPullAttempt();
  const data = (await request(run))?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const applied = await withStorageLock(async () => {
    if (!await current(run)) return false;
    const settings = await deps.loadSettings();
    const queue = await readSettingsQueue();
    const before = JSON.stringify([settings, queue]);
    mergeSettings(settings, data, queue);
    if (before !== JSON.stringify([settings, queue])) await deps.saveSettings(settings, queue);
    if (data.updated_at) run.since = data.updated_at;
    run.ready = true;
    stampPullAttempt();
    return true;
  });
  if (!applied) return false;
  void deps.pullChannelsFromServer().catch(() => {});
  if (sendChanges) await flush(run);
  return data.color_theme !== undefined;
}
