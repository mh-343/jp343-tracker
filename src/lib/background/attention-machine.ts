import { activityAllowsPassive } from '../../types';
import type { TrackingSession } from '../../types';
import { accumulateAttention, flushAttentionHold, normalizeAttentionSample } from '../attention';
import { tracker } from '../time-tracker';
import { isAbsent, noteAbsentDelta } from './absence';

// no input for hours: hidden, past the lookup hold
function bookAbsentDelta(session: TrackingSession, deltaMs: number, now: number): void {
  const flushed = flushAttentionHold({ counters: session.attnCounters, hold: session.attnHold, last: session.attnLast });
  const counters = { focusMs: 0, visibleMs: 0, hiddenMs: 0, ...flushed.counters };
  counters.hiddenMs += deltaMs;
  session.attnCounters = counters;
  session.attnHold = undefined;
  session.attnLast = 'hidden';
  // a chosen mode decides the share, so no notice
  if (!session.attentionOverride) noteAbsentDelta(session.id, deltaMs, now);
  session.attention = session.attentionOverride ?? 'passive';
}

// counts a delta the tracker already accepted
export function applyAttentionSample(rawSample: unknown, deltaMs: number): void {
  const sample = normalizeAttentionSample(rawSample);
  if (!sample) return;
  const session = tracker.getCurrentSession();
  if (!session) return;
  if (!activityAllowsPassive(session.activityType)) {
    // reading and speaking are structurally active
    session.attention = 'active';
    return;
  }
  const now = Date.now();
  if (sample !== 'hidden' && isAbsent(now)) {
    bookAbsentDelta(session, deltaMs, now);
    return;
  }
  const next = accumulateAttention(
    { counters: session.attnCounters, hold: session.attnHold, last: session.attnLast },
    sample,
    deltaMs,
    now
  );
  session.attnCounters = next.counters;
  session.attnHold = next.hold;
  session.attnLast = next.last;
  session.attention = session.attentionOverride ?? (sample === 'focus' ? 'active' : 'passive');
}
