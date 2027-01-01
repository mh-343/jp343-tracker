import { isJapaneseGsmSession } from './classify';
import { seasonStartBetween } from '../season-boundary';

export const GSM_RULE = 'gsm-v1';

const SESSION_GAP_S = 1800;
const MAX_PAIR_GAP_S = 300;
const MIN_SAMPLE_LENGTH = 5;
const MAX_SESSION_S = 86400;
// shorter sessions are never sent
export const MIN_SESSION_SECONDS = 60;

export interface GsmLine {
  id: string;
  // epoch seconds with fraction
  timestamp: number;
  game: string;
  length: number;
  script: boolean;
  kana: boolean;
  // counted before the text is dropped
  chars?: number;
  textHash?: number;
}

export interface GsmSession {
  sessionId: string;
  firstLineId: string;
  game: string;
  start: number;
  end: number;
  seconds: number;
  lines: number;
  linesScript: number;
  linesKana: number;
  // undefined when a line has no count
  chars?: number;
  // the part before the season start
  continues?: string;
}

interface GsmPart {
  lines: GsmLine[];
  seconds: number;
  start?: number;
  end?: number;
  // season start right before this part
  cut?: number;
  // first line after the cut, when a short part before it was taken over
  lead?: GsmLine;
}

export interface GsmWireTimes {
  startUtc: number;
  endUtc: number;
  durationSeconds: number;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return 0;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

function lineCap(length: number, pace: number): number {
  if (length <= 0) return 0;
  const cap = pace > 0 ? Math.max(2, (length / pace) * 2.5) : Math.max(2, length * 3);
  return Math.min(cap, MAX_PAIR_GAP_S);
}

function compareLines(a: GsmLine, b: GsmLine): number {
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function groupLines(lines: GsmLine[]): GsmLine[][] {
  const groups: GsmLine[][] = [];
  let current: GsmLine[] = [];
  for (const line of [...lines].sort(compareLines)) {
    const last = current[current.length - 1];
    if (last && (line.timestamp - last.timestamp > SESSION_GAP_S || line.game !== last.game)) {
      groups.push(current);
      current = [];
    }
    current.push(line);
  }
  if (current.length) groups.push(current);
  return groups;
}

// each side of a season start has its own pace, so later reading never changes the finished side
function splitGroup(group: GsmLine[]): GsmPart[] {
  const cutAfter = (i: number): number | null => seasonStartBetween(group[i].timestamp * 1000, group[i + 1].timestamp * 1000);
  const paceFrom = (from: number): number => {
    const samples: number[] = [];
    for (let i = from; i < group.length - 1 && cutAfter(i) === null; i++) {
      const gap = group[i + 1].timestamp - group[i].timestamp;
      if (group[i].length >= MIN_SAMPLE_LENGTH && gap >= 1 && gap <= MAX_PAIR_GAP_S) samples.push(group[i].length / gap);
    }
    return median(samples);
  };
  let pace = paceFrom(0);
  const parts: GsmPart[] = [];
  let begin = 0;
  let seconds = 0;
  let after: Pick<GsmPart, 'start' | 'cut'> = {};
  for (let i = 0; i < group.length - 1; i++) {
    const add = Math.min(group[i + 1].timestamp - group[i].timestamp, lineCap(group[i].length, pace));
    const cutMs = cutAfter(i);
    if (cutMs !== null) {
      const cut = cutMs / 1000;
      const rest = Math.max(0, add - (cut - group[i].timestamp));
      const before = Math.min(add - rest, MAX_SESSION_S - seconds);
      parts.push({ lines: group.slice(begin, i + 1), seconds: seconds + before, ...after, end: rest > 0 ? cut : Math.min(cut, group[i].timestamp + before) });
      begin = i + 1;
      seconds = rest;
      pace = paceFrom(begin);
      after = { cut, ...(rest > 0 ? { start: cut } : {}) };
    } else if (seconds + add > MAX_SESSION_S) {
      parts.push({ lines: group.slice(begin, i + 1), seconds, ...after });
      begin = i + 1;
      seconds = 0;
      after = {};
    } else {
      seconds += add;
    }
  }
  parts.push({ lines: group.slice(begin), seconds, ...after });
  return joinShortParts(parts);
}

// A part too short to send stays with the other side of the season start.
// Moving into the new season takes the id from there: the server keeps the start of a known id.
function joinShortParts(parts: GsmPart[]): GsmPart[] {
  const joined: GsmPart[] = [];
  for (const part of parts) {
    const before = joined[joined.length - 1];
    const seconds = before ? before.seconds + part.seconds : 0;
    const short = (p: GsmPart): boolean => Math.round(p.seconds) < MIN_SESSION_SECONDS;
    if (!before || part.cut === undefined || seconds > MAX_SESSION_S || !(short(before) || short(part))) {
      joined.push(part);
      continue;
    }
    const lines = [...before.lines, ...part.lines];
    const end = part.end ?? lines[lines.length - 1].timestamp;
    joined[joined.length - 1] = short(before)
      ? { lines, seconds, start: part.cut, end: Math.max(end, part.cut + seconds), cut: part.cut, lead: part.lines[0] }
      : { ...before, lines, seconds, end };
  }
  return joined;
}

// each text once per session; not Japanese gives 0
export function gsmSessionChars(lines: GsmLine[], linesScript: number, linesKana: number): number | undefined {
  if (!isJapaneseGsmSession(linesScript, linesKana)) return 0;
  const seen = new Set<number>();
  let total = 0;
  for (const line of lines) {
    if (line.chars === undefined || line.textHash === undefined) return undefined;
    if (seen.has(line.textHash)) continue;
    seen.add(line.textHash);
    total += line.chars;
  }
  return total;
}

async function gsmSessionId(first: GsmLine): Promise<string> {
  return 'gsm-' + (await sha256Hex(first.id)).slice(0, 32);
}

export async function gsmV1Sessions(lines: GsmLine[]): Promise<GsmSession[]> {
  const sessions: GsmSession[] = [];
  for (const group of groupLines(lines)) {
    let previous: string | undefined;
    for (const part of splitGroup(group)) {
      const first = part.lead ?? part.lines[0];
      if (part.lead) previous = await gsmSessionId(part.lines[0]);
      const last = part.lines[part.lines.length - 1];
      const linesScript = part.lines.filter(line => line.script).length;
      const linesKana = part.lines.filter(line => line.kana).length;
      const chars = gsmSessionChars(part.lines, linesScript, linesKana);
      const sessionId = await gsmSessionId(first);
      sessions.push({
        sessionId,
        firstLineId: first.id,
        game: first.game,
        start: part.start ?? first.timestamp,
        end: part.end ?? last.timestamp,
        seconds: part.seconds,
        lines: part.lines.length,
        linesScript,
        linesKana,
        ...(chars === undefined ? {} : { chars }),
        ...(part.cut !== undefined && previous ? { continues: previous } : {}),
      });
      previous = sessionId;
    }
  }
  return sessions;
}

// floor start, ceil end: duration never exceeds the span
export function gsmWireTimes(session: GsmSession): GsmWireTimes {
  return {
    startUtc: Math.floor(session.start),
    endUtc: Math.ceil(session.end),
    durationSeconds: Math.round(session.seconds),
  };
}
