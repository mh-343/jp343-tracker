export interface AbsenceState {
  since: number;
  passiveMs: number;
  endedAt: number | null;
  sessionId: string | null;
}

export function parseAbsenceState(raw: unknown): AbsenceState | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.since !== 'number' || typeof value.passiveMs !== 'number') return null;
  return {
    since: value.since,
    passiveMs: value.passiveMs,
    endedAt: typeof value.endedAt === 'number' ? value.endedAt : null,
    sessionId: typeof value.sessionId === 'string' ? value.sessionId : null
  };
}
