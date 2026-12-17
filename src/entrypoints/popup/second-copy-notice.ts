import { STORAGE_KEYS } from '../../types';
import { clearSecondCopy, hasSecondCopy } from '../../lib/second-copy';

const EXTENSIONS_URL = 'chrome://extensions/';

function createButton(text: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.addEventListener('click', onClick);
  return button;
}

export function initSecondCopyNotice(root: HTMLElement): () => void {
  const dismiss = (): void => {
    root.hidden = true;
    clearSecondCopy().catch(() => {});
  };

  const titleRow = document.createElement('div');
  titleRow.className = 'notice-title-row';
  const title = document.createElement('strong');
  title.textContent = 'jp343 is installed twice in this browser';
  const close = createButton('×', dismiss);
  close.className = 'notice-close';
  close.setAttribute('aria-label', 'Dismiss');
  titleRow.append(title, close);

  const text = document.createElement('p');
  text.textContent = 'Your YouTube time is only saved once. Please remove one copy and keep the one from the store.';
  root.replaceChildren(titleRow, text);

  // firefox blocks extensions from opening about:addons
  if (!import.meta.env.FIREFOX) {
    const actions = document.createElement('div');
    actions.className = 'sync-issue-actions';
    actions.append(createButton('Open extensions page', () => {
      dismiss();
      browser.tabs.create({ url: EXTENSIONS_URL }).catch(() => {});
    }));
    root.append(actions);
  }

  async function refresh(): Promise<void> {
    root.hidden = !await hasSecondCopy().catch(() => false);
  }

  function onStorageChanged(changes: Record<string, Browser.storage.StorageChange>, areaName: string): void {
    if (areaName !== 'local') return;
    if (STORAGE_KEYS.SECOND_COPY in changes || STORAGE_KEYS.USER in changes) void refresh();
  }

  browser.storage.onChanged.addListener(onStorageChanged);
  void refresh();
  return () => browser.storage.onChanged.removeListener(onStorageChanged);
}
