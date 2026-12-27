import type { ExtensionMessage } from '../../types';
import { ankiInfo, importAnki, linkAnki, openAnkiRun, saveAnkiRun } from './anki-store';
import { collectAnki, withAnkiTask } from './anki-sync';

async function applyAnkiMessage(message: ExtensionMessage): Promise<void> {
  if (message.type === 'ANKI_SYNC_NOW') {
    const run = await openAnkiRun();
    if (run) await collectAnki(run);
    return;
  }
  if (!('scope' in message) || !message.scope) throw new Error('Refresh Anki settings.');
  const run = await openAnkiRun(message.scope);
  if (!run) throw new Error('Account or settings changed. Refresh Anki settings.');
  if (message.type === 'ANKI_IMPORT') return importAnki(run, message.ankiState);
  if (message.type === 'ANKI_LINK' && message.scope.profile) {
    await linkAnki(run, message.scope.profile);
    const linked = await openAnkiRun({ ...message.scope, revision: message.scope.revision + 1 });
    if (linked) await collectAnki(linked);
    return;
  }
  if (!run.scope.profile) throw new Error('Link an Anki profile first.');
  if (message.type === 'SET_ANKI_ENABLED') {
    run.state.enabled = message.enabled;
    run.state.status = 'idle';
    await saveAnkiRun(run, true);
    if (message.enabled) await collectAnki(run);
    return;
  }
  if ((message.type === 'SET_ANKI_DECKS' || message.type === 'ANKI_RESET') && message.confirmed === true) {
    if (!run.state.enabled) throw new Error('Enable Anki first.');
    const decks = message.type === 'ANKI_RESET' ? run.state.selectedDecks : message.decks;
    if (!Array.isArray(decks) || decks.some(d => typeof d !== 'string')) throw new Error('Invalid decks.');
    if (message.type === 'SET_ANKI_DECKS' && JSON.stringify(decks) === JSON.stringify(run.state.selectedDecks)) return;
    await collectAnki(run, decks, message.type === 'SET_ANKI_DECKS' && message.rename === true);
    return;
  }
  throw new Error('Confirm the Anki action first.');
}

export async function handleAnkiMessage(message: ExtensionMessage): Promise<unknown> {
  try {
    if (message.type === 'GET_ANKI_STATE' || message.type === 'GET_ANKI_DECKS') {
      return { success: true, data: await ankiInfo(message.type === 'GET_ANKI_DECKS') };
    }
    await withAnkiTask(() => applyAnkiMessage(message));
    return { success: true };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'Check Anki and try again.' };
  }
}
