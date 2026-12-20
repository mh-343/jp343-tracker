import type { PlaySkipReason } from '../types';

export type PlayGate = 'idle' | 'tracking' | 'waiting' | 'excluded';

export interface PlayOutcome {
  gate: PlayGate;
  sessionId: string | null;
}

// null: the message failed, keep the current state
export function readPlayResponse(response: unknown): PlayOutcome | null {
  if (!response || typeof response !== 'object') return null;
  const { sessionId, reason, skipped } = response as { sessionId?: unknown; reason?: PlaySkipReason; skipped?: unknown };
  if (typeof sessionId === 'string' && sessionId) return { gate: 'tracking', sessionId };
  if (reason === 'not_japanese') return { gate: 'waiting', sessionId: null };
  if (reason || skipped) return { gate: 'excluded', sessionId: null };
  return null;
}

// time is only held while the language check is open
export function holdsPlaybackTime(gate: PlayGate, gateVideoId: string | null, videoId: string | null): boolean {
  return gate === 'waiting' && videoId !== null && gateVideoId === videoId;
}

export function sessionStartTime(playStartedAt: unknown, now: number): number {
  if (typeof playStartedAt !== 'number' || !Number.isFinite(playStartedAt) || playStartedAt <= 0) return now;
  return Math.min(playStartedAt, now);
}
