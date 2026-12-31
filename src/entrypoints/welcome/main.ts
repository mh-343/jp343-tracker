import type { ExtensionSettings } from '../../types';

const trackJpCheckbox = document.getElementById('trackJpCheckbox') as HTMLInputElement;
const btnCreateAccount = document.getElementById('btnCreateAccount') as HTMLElement;
const btnMaybeLater = document.getElementById('btnMaybeLater') as HTMLElement;

async function init(): Promise<void> {
  let revision: string | undefined;
  try {
    const response = await browser.runtime.sendMessage({ type: 'GET_SETTINGS' });
    if (response.success && response.data?.settings) {
      revision = response.data.trackingRevision;
      const settings = response.data.settings as ExtensionSettings;
      trackJpCheckbox.checked = settings.trackJapaneseOnly ?? true;
    }
  } catch { /* first load, defaults are fine */ }

  trackJpCheckbox.addEventListener('change', async () => {
    try {
      await browser.runtime.sendMessage({
        type: 'UPDATE_SETTINGS', settings: { trackJapaneseOnly: trackJpCheckbox.checked }, trackingRevision: revision
      });
    } catch { /* SW not ready */ }
  });

  btnCreateAccount.addEventListener('click', () => {
    browser.tabs.create({ url: browser.runtime.getURL('/dashboard.html') });
  });

  btnMaybeLater.addEventListener('click', () => {
    window.close();
  });
}

init();
