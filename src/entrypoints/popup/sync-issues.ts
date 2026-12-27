import { DEFAULT_STATS, type ExtensionStats, type PendingEntry } from '../../types';
import type { SyncStatus } from '../../lib/background/sync-messages';
import { formatDuration, formatSessionDate } from '../../lib/format-utils';

interface ReviewReply {
  success: boolean;
  account: string;
  preferences: boolean;
  entries: { id: string; date: string; duration: number; title: string; available: boolean }[];
  backup?: { entries: PendingEntry[]; stats?: ExtensionStats | null; [extra: string]: unknown };
}

interface SyncReply { success?: boolean; data?: SyncStatus; error?: string }

function issueText(entry: PendingEntry, status: SyncStatus): string {
  if (entry.syncState?.status === 'blocked') {
    switch (entry.syncState.errorCode) {
      case 'E102': return 'Cannot sync: invalid project.';
      case 'E103': return 'Cannot sync: invalid session details (minimum 1 minute).';
      case 'E104': return 'Cannot sync: this session exceeds 24 hours.';
      default: return 'Cannot sync this entry.';
    }
  }
  if (!status.signedIn || status.relogin || entry.syncState?.failureKind === 'auth') return 'Sign in to sync.';
  const next = Math.max(status.nextDispatchAt, entry.syncState?.nextAttemptAt ?? 0);
  const waiting = next > Date.now()
    ? `Waiting to retry in about ${minutesUntil(next)} min.`
    : 'Waiting to retry automatically.';
  const detail = entry.syncState?.errorDetail;
  return typeof detail === 'string' && detail ? `${waiting} Last error: ${detail}` : waiting;
}

function minutesUntil(time: number): number {
  return Math.max(1, Math.ceil((time - Date.now()) / 60_000));
}

export function createSyncIssues(root: HTMLElement, dayStartHour: () => number, historyOnly = false): { refresh: () => Promise<void> } {
  let status: SyncStatus | null = null;
  let review: ReviewReply | null = null;
  let later = false;
  let expanded = false;
  let busy = false;
  let message = '';
  let signature = '';
  let fetching = false;

  function button(label: string, action: () => void, disabled = false): HTMLButtonElement {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    el.disabled = disabled || busy;
    el.addEventListener('click', action);
    return el;
  }

  async function perform(request: { type: string; entryIds?: string[]; entryId?: string }): Promise<void> {
    if (busy) return;
    busy = true;
    message = 'Working…';
    render();
    let retried = false;
    try {
      const response = await browser.runtime.sendMessage({ ...request, trackingRevision: status?.revision }) as SyncReply;
      if (!response?.success) throw new Error(response?.error || 'Please try again.');
      retried = request.type === 'RETRY_PENDING_SYNC';
      message = retried ? 'Retry requested.' : 'Moved to Recently deleted in the dashboard.';
    } catch (error) {
      message = error instanceof Error ? error.message : 'Please try again.';
    } finally {
      busy = false;
      signature = '';
      await refresh();
      if (retried && status && status.serverWaitUntil > Date.now()) {
        message = `Retry requested. jp343.com asked for a pause, next try in about ${minutesUntil(status.serverWaitUntil)} min.`;
      }
      render();
    }
  }

  async function reviewSessions(ids?: string[], backup = false, action?: 'keep' | 'preferences'): Promise<void> {
    if (!status || busy) return;
    busy = true;
    message = 'Working...';
    render();
    try {
      const result = await browser.runtime.sendMessage({
        type: 'REVIEW_TRACKING', revision: status.revision, ids, backup, action
      }) as ReviewReply;
      if (!result.success) throw new Error();
      const current = await browser.runtime.sendMessage({ type: 'GET_TRACKING_SCOPE' });
      if (current?.revision !== status.revision) throw new Error();
      message = '';
      if (result.backup) {
        const { entries, stats, ...rest } = result.backup;
        const file = {
          exportVersion: 1, exportedAt: new Date().toISOString(),
          extensionVersion: browser.runtime.getManifest().version,
          data: { entries, stats: stats ?? DEFAULT_STATS }, ...rest
        };
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: 'application/json' }));
        link.download = 'jp343-unassigned.json';
        link.click();
        URL.revokeObjectURL(link.href);
      } else if (action) {
        review = null;
        message = action === 'keep' ? 'Saved locally. No upload requested.' : 'Local preferences restored.';
      } else {
        review = ids ? null : result;
        if (ids) message = 'Sessions assigned.';
      }
    } catch {
      message = 'Review failed. Reopen the popup and try again.';
    } finally {
      busy = false;
      if (ids || action) await refresh();
      render();
    }
  }

  function renderReview(): void {
    if (!status || (!(historyOnly ? status.localCount : status.reviewCount) && !status.preferences) || later) return;
    const heading = document.createElement('strong');
    heading.textContent = status.reviewCount === 1 ? '1 session needs your review' : status.reviewCount + ' sessions need your review';
    if (!status.reviewCount || !status.signedIn) heading.textContent = status.localCount
      ? status.localCount + (status.localCount === 1 ? ' session saved locally' : ' sessions saved locally') : 'Previous local settings available';
    root.append(heading);
    const actions = document.createElement('div');
    actions.className = 'sync-issue-actions';
    if (!review) actions.append(button(status.localCount ? 'Review sessions' : 'Review settings', () => { void reviewSessions(); }));
    if (!historyOnly || review) actions.append(button(historyOnly ? 'Close' : 'Later', () => {
      later = !historyOnly;
      review = null;
      render();
    }));
    root.append(actions);
    if (!review) return;
    const account = review.account;
    const info = document.createElement('p');
    info.textContent = status.signedIn ? 'Only select your own sessions. They will sync to ' + account + '.'
      : 'These sessions stay on this device. You can review them here without signing in.';
    root.append(info);
    const selected = new Set<string>();
    const assign = button('Assign selected', () => {
      if (confirm('Sync ' + selected.size + ' selected session(s) to ' + account + '?')) void reviewSessions([...selected]);
    }, true);
    const list = document.createElement('div');
    list.className = 'sync-issue-list';
    const boxes: HTMLInputElement[] = [];
    const update = (): void => {
      assign.disabled = !selected.size;
      all.textContent = selected.size === boxes.length ? 'Clear selection' : 'Select all';
    };
    const all = button('Select all', () => {
      const checked = selected.size !== boxes.length;
      for (const box of boxes) {
        box.checked = checked;
        if (checked) selected.add(box.value);
        else selected.delete(box.value);
      }
      update();
    });
    for (const item of review.entries) {
      const row = document.createElement('div');
      row.className = 'sync-issue-row';
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = item.id;
      box.disabled = busy || !item.available;
      if (item.available) boxes.push(box);
      box.addEventListener('change', () => {
        if (box.checked) selected.add(item.id);
        else selected.delete(item.id);
        update();
      });
      label.append(box, formatSessionDate(item.date, dayStartHour()) + ' / ' + formatDuration(item.duration));
      const title = document.createElement('p');
      row.append(label, button('Show title', () => { title.textContent = item.title; }), title);
      if (status.signedIn && !item.available) row.append('Kept locally. This session may already have synced or needs separate review.');
      list.append(row);
    }
    if (status.signedIn && boxes.length) {
      const choose = document.createElement('div');
      choose.className = 'sync-issue-actions';
      if (boxes.length > 1) choose.append(all);
      choose.append(assign);
      root.append(choose);
    }
    root.append(list);
    if (review.preferences) root.append(button('Restore local settings', () => {
      if (confirm('Restore your previous series names, site activities and available GSM connection settings for this profile? GSM may resume syncing when signed in.')) void reviewSessions(undefined, false, 'preferences');
    }));
    if (status.reviewCount) root.append(button('Keep local', () => { void reviewSessions(undefined, false, 'keep'); }));
    root.append(button('Save local copy', () => {
      if (confirm('Download all unassigned sessions, including titles and URLs, and unassigned statistics?')) void reviewSessions(undefined, true);
    }));
  }

  function render(): void {
    if (!status) return;
    root.hidden = status.entries.length === 0 && !message && (later || (!(historyOnly ? status.localCount : status.reviewCount) && !status.preferences));
    root.replaceChildren();
    if (root.hidden) return;
    const title = document.createElement('strong');
    title.textContent = status.entries.length ? `${status.entries.length} session${status.entries.length === 1 ? ' needs' : 's need'} sync attention` : 'Sync issues cleared';
    const note = document.createElement('p');
    note.textContent = status.entries.length ? 'Your time is saved on this device.' : 'No sessions need attention.';
    renderReview();
    if (status.entries.length) root.append(title, note);
    const actions = document.createElement('div');
    actions.className = 'sync-issue-actions';
    if (status.entries.length) {
      const review = button(expanded ? 'Hide details' : 'Review', () => { expanded = !expanded; render(); });
      review.setAttribute('aria-expanded', String(expanded));
      review.setAttribute('aria-controls', 'syncIssueList');
      actions.append(review);
      if (!status.signedIn || status.relogin) {
        actions.append(button('Sign in', () => { void browser.runtime.sendMessage({ type: 'OPEN_DASHBOARD' }); }));
      } else if (status.entries.some(e => e.syncState?.status !== 'blocked')) {
        actions.append(button('Retry all', () => { void perform({ type: 'RETRY_PENDING_SYNC', entryIds: status!.entries.filter(e => e.syncState?.status !== 'blocked').map(e => e.id) }); }));
      }
    }
    if (message) {
      const info = document.createElement('p');
      info.className = 'sync-issue-feedback';
      info.setAttribute('role', 'status');
      info.textContent = message;
      root.append(info);
      if (!status.entries.length) actions.append(button('Dismiss', () => { message = ''; render(); }));
    }
    root.append(actions);
    if (!expanded) return;
    const list = document.createElement('div');
    list.id = 'syncIssueList';
    list.className = 'sync-issue-list';
    for (const entry of status.entries) {
      const row = document.createElement('div');
      row.className = 'sync-issue-row';
      row.dataset.entryId = entry.id;
      const name = document.createElement('strong');
      name.textContent = entry.project || 'Untitled session';
      const meta = document.createElement('p');
      meta.textContent = `${entry.platform} · ${formatSessionDate(entry.date, dayStartHour())} · ${formatDuration(entry.duration_min)}`;
      const reason = document.createElement('p');
      reason.textContent = issueText(entry, status);
      row.append(name, meta, reason);
      if (entry.syncState?.status === 'blocked') {
        if (entry.serverEntryId != null) {
          row.append(button('Review in dashboard', () => { void browser.runtime.sendMessage({ type: 'OPEN_DASHBOARD' }); }));
        } else {
          row.append(button('Remove local entry', () => { void perform({ type: 'REMOVE_BLOCKED_SYNC_ENTRY', entryId: entry.id }); }));
        }
      } else if (status.signedIn && !status.relogin) {
        row.append(button('Retry now', () => { void perform({ type: 'RETRY_PENDING_SYNC', entryIds: [entry.id] }); }));
      }
      list.append(row);
    }
    root.append(list);
  }

  async function refresh(): Promise<void> {
    if (fetching || busy) return;
    fetching = true;
    try {
      const reply = await browser.runtime.sendMessage({ type: 'GET_SYNC_STATUS' }) as SyncReply;
      if (!reply?.success || !reply.data) throw new Error(reply?.error || 'Could not load sync status.');
      if (historyOnly) reply.data.entries = [];
      const next = JSON.stringify(reply.data);
      if (next !== signature) {
        if (status?.localCount !== reply.data.localCount) review = null;
        if (status?.revision !== reply.data.revision) {
          review = null;
          later = false;
          message = '';
        }
        signature = next;
        status = reply.data;
        render();
      }
    } catch {
      if (status?.entries.length) { message = 'Could not refresh sync status. Please reopen the popup.'; render(); }
    } finally { fetching = false; }
  }

  return { refresh };
}
