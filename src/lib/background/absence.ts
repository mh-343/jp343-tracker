import { STORAGE_KEYS } from '../../types';
import { parseAbsenceState } from '../absence-state';
import type { AbsenceState } from '../absence-state';

export const ABSENCE_AFTER_MS = 3 * 60 * 60_000;
const WRITE_GAP_MS = 60_000;

let lastUserInputAt = Date.now();
let lastClockWriteAt = 0;
let state: AbsenceState | null = null;
let lastStateWriteAt = 0;
let ready: Promise<void> | null = null;

async function readStoredClock(): Promise<number | null> {
  try {
    const stored = await browser.storage.session.get(STORAGE_KEYS.LAST_USER_INPUT);
    const value = stored[STORAGE_KEYS.LAST_USER_INPUT];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function writeClock(now: number): void {
  lastClockWriteAt = now;
  try {
    browser.storage.session.set({ [STORAGE_KEYS.LAST_USER_INPUT]: lastUserInputAt }).catch(() => {});
  } catch { /* no session storage */ }
}

function writeState(now: number): void {
  lastStateWriteAt = now;
  browser.storage.local.set({ [STORAGE_KEYS.ABSENCE_STATE]: state }).catch(() => {});
}

async function loadAbsence(): Promise<void> {
  const storedClock = await readStoredClock();
  let rawState: unknown;
  try {
    rawState = (await browser.storage.local.get(STORAGE_KEYS.ABSENCE_STATE))[STORAGE_KEYS.ABSENCE_STATE];
  } catch {
    rawState = undefined;
  }
  if (storedClock !== null) {
    lastUserInputAt = storedClock;
    state = parseAbsenceState(rawState);
    return;
  }
  // browser start or update: the user is here
  writeClock(Date.now());
  state = null;
  if (rawState !== undefined && rawState !== null) {
    browser.storage.local.remove(STORAGE_KEYS.ABSENCE_STATE).catch(() => {});
  }
}

export function initAbsence(): Promise<void> {
  if (!ready) ready = loadAbsence();
  return ready;
}

export async function recordUserInput(now: number): Promise<void> {
  await initAbsence();
  lastUserInputAt = Math.max(lastUserInputAt, now);
  if (now - lastClockWriteAt >= WRITE_GAP_MS) writeClock(now);
  if (state && state.endedAt === null) {
    state = { ...state, endedAt: now };
    writeState(now);
  }
}

export function isAbsent(now: number): boolean {
  return now - lastUserInputAt > ABSENCE_AFTER_MS;
}

export function noteAbsentDelta(sessionId: string, deltaMs: number, now: number): void {
  const base: AbsenceState = state && state.endedAt === null
    ? state
    : { since: lastUserInputAt + ABSENCE_AFTER_MS, passiveMs: 0, endedAt: null, sessionId };
  const opening = base !== state;
  const switched = base.sessionId !== sessionId;
  state = { ...base, passiveMs: base.passiveMs + deltaMs, sessionId };
  if (opening || switched || now - lastStateWriteAt >= WRITE_GAP_MS) writeState(now);
}
