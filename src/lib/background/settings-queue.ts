import type { ExtensionSettings, SettingsQueue, SyncedSetting } from '../../types';
import { DEFAULT_SETTINGS, STORAGE_KEYS, SYNCED_SETTINGS } from '../../types';

export const FIRST_CONTACT_FIELDS = {
  dailyGoalMinutes: 'daily_goal',
  dayStartHour: 'day_boundary_hour',
  colorTheme: 'color_theme',
} as const;

export const guestFields = Object.keys(FIRST_CONTACT_FIELDS) as (keyof typeof FIRST_CONTACT_FIELDS)[];

export function accountPreferences(settings: ExtensionSettings): Partial<ExtensionSettings> {
  const values: Partial<ExtensionSettings> = {
    dailyGoalsTouched: settings.dailyGoalsTouched,
    stretchGoalsEnabled: settings.stretchGoalsEnabled,
  };
  for (const key of SYNCED_SETTINGS) Object.assign(values, { [key]: settings[key] });
  return values;
}

export function guestSettingsQueue(settings: ExtensionSettings, stored: unknown, firstLogin: boolean): SettingsQueue {
  const queue: SettingsQueue = {};
  const selected = stored as SettingsQueue | null;
  for (const key of guestFields) {
    if (selected?.[key] || (firstLogin && settings[key] !== DEFAULT_SETTINGS[key])) {
      queue[key] = { revision: crypto.randomUUID(), firstContact: true };
    }
  }
  return queue;
}

export async function readSettingsQueue(): Promise<SettingsQueue> {
  const stored = await browser.storage.local.get(STORAGE_KEYS.SETTINGS_QUEUE);
  return (stored[STORAGE_KEYS.SETTINGS_QUEUE] as SettingsQueue | null) ?? {};
}

export function markChanges(queue: SettingsQueue, before: ExtensionSettings, patch: Partial<ExtensionSettings>, guest: boolean): boolean {
  let changed = false;
  const keys: readonly SyncedSetting[] = guest ? guestFields : SYNCED_SETTINGS;
  for (const key of keys) {
    if (patch[key] === undefined) continue;
    if (JSON.stringify(before[key]) === JSON.stringify(patch[key])
        && !(key === 'dailyGoals' && patch.dailyGoalsTouched && !before.dailyGoalsTouched)) continue;
    queue[key] = { revision: crypto.randomUUID(), firstContact: guest };
    changed = true;
  }
  return changed;
}
