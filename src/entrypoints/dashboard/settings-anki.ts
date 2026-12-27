import type { AnkiInfo, AnkiState, ExtensionMessage } from '../../types';
import { getLocalDateString } from '../../lib/format-utils';
import { getFreshSettings } from './settings-helpers';

function ankiTodayReviews(state: AnkiState, dayStartHour: number): number {
  const col = state.activeCollection ? state.collections[state.activeCollection] : undefined;
  if (!col) return 0;
  const today = getLocalDateString(new Date(), dayStartHour);
  return col.days[today]?.reviews ?? 0;
}

function formatAnkiStatus(state: AnkiState, dayStartHour: number): string {
  switch (state.status) {
    case 'connected':
      return `Connected · ${ankiTodayReviews(state, dayStartHour)} reviews today`;
    case 'unreachable':
      return 'Not connected. Open the Anki desktop app to sync.';
    case 'permission_needed':
      return 'In Anki, click Yes on the permission popup, then press Test.';
    case 'api_key_required':
      return 'Remove the apiKey in your AnkiConnect config to allow syncing.';
    case 'error':
      return 'Could not read from Anki. Make sure it is open, then press Test.';
    default:
      return 'Not connected yet.';
  }
}

const ANKI_ORIGIN = 'http://127.0.0.1:8765/*';

// user-gesture only
function requestAnkiPermission(): Promise<boolean> {
  try {
    return browser.permissions.request({ origins: [ANKI_ORIGIN] });
  } catch {
    return Promise.resolve(false);
  }
}

async function hasAnkiPermission(): Promise<boolean> {
  try {
    return await browser.permissions.contains({ origins: [ANKI_ORIGIN] });
  } catch {
    return false;
  }
}

export function buildAnkiPanel(container: HTMLElement): void {
  const section = document.createElement('div');
  section.className = 'settings-section';

  const titleRow = document.createElement('div');
  titleRow.className = 'anki-title-row';
  const title = document.createElement('div');
  title.className = 'settings-section-title';
  title.textContent = 'Anki';
  const info = document.createElement('button');
  info.type = 'button';
  info.className = 'anki-info-btn';
  info.textContent = 'ⓘ';
  info.setAttribute('aria-label', 'How Anki tracking works');
  titleRow.appendChild(title);
  titleRow.appendChild(info);
  section.appendChild(titleRow);

  const help = document.createElement('div');
  help.className = 'anki-help';
  help.textContent = 'jp343 reads your study time and reviews straight from the Anki desktop app through the free AnkiConnect add-on. In Anki open Tools → Add-ons → Get Add-ons, paste the code 2055492159, then restart Anki and switch this on. The first time, Anki asks you to allow access, then click Yes. Desktop only; phone apps (AnkiDroid, AnkiMobile) cannot be read.';
  info.addEventListener('click', () => help.classList.toggle('open'));
  section.appendChild(help);

  const status = document.createElement('div');
  status.className = 'settings-row-desc';
  status.textContent = 'Checking…';

  const deckContainer = document.createElement('div');
  deckContainer.className = 'anki-deck-picker';

  section.append(status, deckContainer);
  container.appendChild(section);
  let generation = 0;

  function button(label: string, action: () => Promise<void>, destructive = false): HTMLButtonElement {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = destructive ? 'anki-reset-btn' : 'export-btn';
    element.textContent = label;
    element.addEventListener('click', async () => {
      element.disabled = true;
      try {
        await action();
      } catch (error) {
        const description = error instanceof Error ? error.message : 'Check Anki and try again.';
        await refresh();
        status.textContent = description + ' ' + status.textContent;
      } finally {
        element.disabled = false;
      }
    });
    deckContainer.appendChild(element);
    return element;
  }

  async function send(message: ExtensionMessage): Promise<void> {
    deckContainer.replaceChildren();
    status.textContent = 'Updating Anki...';
    const result = await browser.runtime.sendMessage(message);
    if (!result?.success) throw new Error(result?.error || 'Check Anki and try again.');
    await refresh(true);
  }

  async function connect(): Promise<void> {
    if (!await requestAnkiPermission()) throw new Error('Allow access to your Anki app to continue.');
    await refresh(true);
  }

  function renderControls(data: AnkiInfo, hour: number): void {
    const { state, scope, decks } = data;
    if (!scope) {
      status.textContent = 'Sign in to jp343 to connect Anki. Saved history stays on this device.';
      return;
    }
    const account = 'jp343 account #' + scope.ownerUserId;
    if (state) {
      button(state.enabled ? 'Turn off' : 'Turn on', async () => {
        if (!state.enabled && !await requestAnkiPermission()) throw new Error('Allow access to Anki first.');
        await send({ type: 'SET_ANKI_ENABLED', enabled: !state.enabled, scope });
      });
    }
    if (data.conflict) {
      status.textContent = 'Sync paused. Open the Anki profile for this account, then test the connection.';
      button('Test connection', connect);
      return;
    }
    if (!state) {
      if (!scope.profile) {
        status.textContent = data.paused
          ? 'Anki sync is paused. Open Anki and confirm your profile to resume. Your history is saved.'
          : 'Open Anki to connect your review history to ' + account + '.';
        button('Connect Anki', connect);
        return;
      }
      const profile = scope.profile;
      const selection = data.selectedCount ? data.selectedCount + ' previously selected deck(s) and their subdecks' : 'all decks';
      status.textContent = 'Connect "' + profile + '" to ' + account + '? This includes past reviews from ' + selection + ' and saved local data for this profile. Use a separate Anki profile for each account.';
      button('Confirm and connect', () => send({ type: 'ANKI_LINK', scope }));
      return;
    }
    status.textContent = state.enabled ? formatAnkiStatus(state, hour) : 'Anki sync is off.';
    if (!state.enabled) return;
    if (!decks || !scope.profile) {
      button('Test connection', connect);
      return;
    }
    const profile = scope.profile;
    const target = account + ' using "' + profile + '"';
    const warning = 'This deletes all Anki days for ' + account + ' on jp343 and rebuilds them from this profile. Historical card maturity statistics may be permanently lost.';
    const missing = state.selectedDecks.filter(deck => !decks.includes(deck));
    if (data.resetNeeded) {
      status.textContent = 'Sync paused. A previous reset was not confirmed. Review your decks and confirm a reset to rebuild.';
    } else if (missing.length) {
      status.textContent = 'Sync paused. Missing decks: ' + missing.join(', ') + '. If renamed, select their new names below.';
    } else {
      button('Sync now', () => send({ type: 'ANKI_SYNC_NOW' }));
    }
    const label = document.createElement('p');
    label.className = 'settings-row-desc';
    label.textContent = 'Decks for ' + target + '. Select none to include all decks.';
    const list = document.createElement('div');
    list.className = 'anki-deck-list';
    deckContainer.append(label, list);
    const selected = new Set(state.selectedDecks);
    const boxes = decks.map(deck => {
      const row = document.createElement('label');
      row.className = 'anki-deck-row';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = !selected.size || selected.has(deck);
      row.append(box, document.createTextNode(deck));
      list.appendChild(row);
      return box;
    });
    const selection = () => {
      const checked = boxes.flatMap((box, i) => box.checked ? [decks[i]] : []);
      return checked.length === decks.length ? [] : checked;
    };
    const rename = missing.length && !data.resetNeeded ? button('Confirm renamed decks', async () => {
      const chosen = decks.filter((_, i) => boxes[i].checked);
      if (!window.confirm('Keep history and continue tracking the same decks under their new names?')) return;
      await send({ type: 'SET_ANKI_DECKS', decks: chosen, scope, confirmed: true, rename: true });
    }) : null;
    const save = button('Apply deck changes', async () => {
      if (!window.confirm('Change decks for ' + target + '?\n\n' + warning)) return;
      await send({ type: 'SET_ANKI_DECKS', decks: selection(), scope, confirmed: true });
    });
    const reset = button('Reset Anki data', async () => {
      if (!window.confirm('Reset ' + target + '?\n\n' + warning)) return;
      await send({ type: 'ANKI_RESET', scope, confirmed: true });
    }, true);
    const update = () => {
      const values = selection();
      save.disabled = values.length === selected.size && values.every(deck => selected.has(deck));
      reset.disabled = !save.disabled;
      if (rename) rename.disabled = boxes.filter(box => box.checked).length !== selected.size ||
        decks.some((deck, i) => selected.has(deck) && !boxes[i].checked);
    };
    list.addEventListener('change', update);
    update();
    const note = document.createElement('p');
    note.className = 'settings-row-desc';
    note.textContent = rename ? 'Confirm renamed decks preserves history. Apply deck changes and Reset rebuild history. ' + warning : warning;
    deckContainer.appendChild(note);
  }

  async function refresh(probe = false): Promise<void> {
    const id = ++generation;
    deckContainer.replaceChildren();
    status.textContent = 'Checking Anki...';
    try {
      const settings = await getFreshSettings();
      let data = await readAnkiInfo();
      if ((probe || data.state?.enabled || data.paused) && await hasAnkiPermission()) data = await readAnkiInfo(true);
      if (id === generation) renderControls(data, settings.dayStartHour || 0);
    } catch {
      if (id !== generation) return;
      status.textContent = 'Could not load Anki. Open the app and try again.';
      button('Try again', connect);
    }
  }

  section.addEventListener('anki-account-changed', () => { void refresh(); });
  section.dataset.ankiPanel = 'true';
  void refresh();
}

export async function readAnkiInfo(probe = false): Promise<AnkiInfo> {
  const result = await browser.runtime.sendMessage({ type: probe ? 'GET_ANKI_DECKS' : 'GET_ANKI_STATE' });
  if (!result?.success) throw new Error('Could not read Anki settings.');
  return result.data as AnkiInfo;
}
