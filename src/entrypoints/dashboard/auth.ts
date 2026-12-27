import { captureAuthSnapshot } from '../../lib/server-cache';
import type { AuthSnapshot, AuthTransition, JP343UserState, PendingEntry } from '../../types';
import { STORAGE_KEYS } from '../../types';
import { isValidImageUrl } from '../../lib/format-utils';
import { stableUserId, DEFAULT_AJAX_URL, resolveAjaxUrl } from '../../lib/auth-helpers';
import { ajaxPost } from './api';
import { invalidateSessionCache } from './sessions';

async function commitAuthToBackground(
  transition: AuthTransition,
  userState: JP343UserState | null,
  displayName?: string,
  expected?: AuthSnapshot
): Promise<JP343UserState | null> {
  try {
    const response = await browser.runtime.sendMessage({
      type: 'COMMIT_EXTENSION_AUTH_STATE',
      transition, expected,
      userState,
      displayName
    }) as { success?: boolean; data?: { userState?: JP343UserState } } | undefined;
    if (!response?.success) return null;
    return response.data?.userState ?? null;
  } catch {
    return null;
  }
}

interface AuthResponseData {
  nonce: string;
  ajaxUrl: string;
  userId: number;
  displayName: string;
  extApiToken: string | null;
  avatarUrlSmall: string | null;
  message?: string;
}

function buildUserState(data: AuthResponseData, fallback?: Partial<JP343UserState>): JP343UserState {
  if (!data.userId || data.userId !== fallback?.userId) fallback = undefined;
  return {
    isLoggedIn: true,
    userId: data.userId,
    nonce: data.nonce,
    ajaxUrl: resolveAjaxUrl(data),
    extApiToken: data.extApiToken || null,
    avatarUrlSmall: data.avatarUrlSmall !== undefined ? (data.avatarUrlSmall || null) : (fallback?.avatarUrlSmall ?? null),
  };
}

export async function tryRefreshNonce(userState: JP343UserState): Promise<JP343UserState | null> {
  try {
    const expected = await captureAuthSnapshot();
    if (expected.ownerUserId !== stableUserId(userState)) return null;
    const result = await ajaxPost('jp343_extension_nonce_refresh') as { success: boolean; data?: AuthResponseData };
    if (result.success && result.data?.nonce) {
      return await commitAuthToBackground('authoritative', buildUserState(result.data, userState), undefined, expected);
    }
  } catch {}
  return null;
}

export async function doLogin(email: string, password: string): Promise<{ success: boolean; error?: string; userState?: JP343UserState }> {
  try {
    const response = await fetch(DEFAULT_AJAX_URL, {
      method: 'POST',
      credentials: 'include',
      body: new URLSearchParams({
        action: 'jp343_extension_auth',
        email,
        password
      })
    });

    const text = await response.text();

    let result: { success: boolean; data?: AuthResponseData | string };
    try {
      result = JSON.parse(text);
    } catch {
      return { success: false, error: 'Login failed. Please try again.' };
    }

    if (result.success && typeof result.data === 'object' && result.data?.nonce) {
      const data = result.data;
      const committed = await commitAuthToBackground(
        'authoritative',
        buildUserState(data),
        data.displayName || email
      );
      if (!committed) return { success: false, error: 'Login failed. Please try again.' };
      invalidateSessionCache();

      browser.runtime.sendMessage({ type: 'SYNC_ENTRIES_DIRECT' }).catch(() => {});

      return { success: true, userState: committed };
    }

    const errorData = result.data;
    const msg = (typeof errorData === 'object' ? errorData?.message : null)
      || (typeof errorData === 'string' ? errorData : null)
      || 'Login failed';
    return { success: false, error: msg };
  } catch {
    return { success: false, error: 'Network error \u2014 check your connection' };
  }
}

export async function doRegister(email: string, password: string): Promise<{ success: boolean; error?: string }> {
  try {
    const response = await fetch(DEFAULT_AJAX_URL, {
      method: 'POST',
      credentials: 'include',
      body: new URLSearchParams({
        action: 'jp343_extension_register',
        email,
        password
      })
    });

    const text = await response.text();

    let result: { success: boolean; data?: AuthResponseData | string };
    try { result = JSON.parse(text); } catch {
      return { success: false, error: 'Login failed. Please try again.' };
    }

    if (result.success && typeof result.data === 'object' && result.data?.nonce) {
      const data = result.data;
      // the account change reloads this page
      void browser.tabs.create({ url: 'https://jp343.com/my-account/' });
      const committed = await commitAuthToBackground(
        'authoritative',
        buildUserState(data),
        data.displayName || email
      );
      if (!committed) return { success: false, error: 'Registration failed' };
      invalidateSessionCache();

      browser.runtime.sendMessage({ type: 'SYNC_ENTRIES_DIRECT' }).catch(() => {});

      return { success: true };
    }

    const errorData = result.data;
    return { success: false, error: (typeof errorData === 'object' ? errorData?.message : null) || 'Registration failed' };
  } catch {
    return { success: false, error: 'Network error \u2014 check your connection' };
  }
}

function requestRefresh(): void {
  document.dispatchEvent(new CustomEvent('jp343:refresh'));
}

const LOGOUT_TIMEOUT_MS = 8000;

export let isLoggingOut = false;

export async function doLogout(): Promise<void> {
  if (isLoggingOut) return;
  isLoggingOut = true;
  const button = document.getElementById('btnLogout') as HTMLButtonElement | null;
  const label = button?.textContent || 'Logout';
  if (button) {
    button.disabled = true;
    button.textContent = 'Logging out…';
  }
  try {
    try {
      await ajaxPost('jp343_extension_logout', {}, 'include', LOGOUT_TIMEOUT_MS);
    } catch { /* server unreachable is fine, clear local state anyway */ }
    await commitAuthToBackground('explicit-logout', null);
    invalidateSessionCache();
    const msgBtn = document.getElementById('headerMessageBtn');
    if (msgBtn) msgBtn.style.display = 'none';
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = label;
    }
    isLoggingOut = false;
  }
  requestRefresh();
}

export function setupAuthUI(): void {
  const loginForm = document.getElementById('loginForm');
  const registerForm = document.getElementById('registerForm');
  const logoutBtn = document.getElementById('btnLogout');
  const toggleLoginBtn = document.getElementById('btnToggleLogin');
  const toggleSignUpBtn = document.getElementById('btnSignUp');
  const loginDrawer = document.getElementById('loginDrawer');
  const registerDrawer = document.getElementById('registerDrawer');

  toggleLoginBtn?.addEventListener('click', () => {
    registerDrawer?.classList.remove('open');
    loginDrawer?.classList.toggle('open');
    if (loginDrawer?.classList.contains('open')) {
      (document.getElementById('loginEmail') as HTMLInputElement)?.focus();
    }
  });

  toggleSignUpBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    loginDrawer?.classList.remove('open');
    registerDrawer?.classList.toggle('open');
    if (registerDrawer?.classList.contains('open')) {
      (document.getElementById('regEmail') as HTMLInputElement)?.focus();
    }
  });

  loginForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const emailInput = document.getElementById('loginEmail') as HTMLInputElement;
    const passInput = document.getElementById('loginPassword') as HTMLInputElement;
    const btn = document.getElementById('btnLogin') as HTMLButtonElement;
    const errorEl = document.getElementById('loginError');

    btn.disabled = true;
    btn.textContent = 'Logging in...';
    if (errorEl) errorEl.textContent = '';

    try {
      const { success, error } = await doLogin(emailInput.value, passInput.value);
      if (success) {
        btn.disabled = false;
        btn.textContent = 'Login';
        emailInput.value = '';
        passInput.value = '';
        requestRefresh();
      } else {
        if (errorEl) errorEl.textContent = error || 'Login failed';
        btn.disabled = false;
        btn.textContent = 'Login';
      }
    } catch {
      if (errorEl) errorEl.textContent = 'Connection error';
      btn.disabled = false;
      btn.textContent = 'Login';
    }
  });

  registerForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const emailInput = document.getElementById('regEmail') as HTMLInputElement;
    const passInput = document.getElementById('regPassword') as HTMLInputElement;
    const gdprInput = document.getElementById('regGdpr') as HTMLInputElement;
    const btn = document.getElementById('btnRegister') as HTMLButtonElement;
    const errorEl = document.getElementById('registerError');

    if (!emailInput.value || !passInput.value) {
      if (errorEl) errorEl.textContent = 'Please enter email and password';
      return;
    }
    if (passInput.value.length < 8) {
      if (errorEl) errorEl.textContent = 'Password must be at least 8 characters';
      return;
    }
    if (!gdprInput.checked) {
      if (errorEl) errorEl.textContent = 'Please accept the Privacy Policy';
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Creating account...';
    if (errorEl) errorEl.textContent = '';

    const { success, error } = await doRegister(emailInput.value, passInput.value);

    if (success) {
      btn.disabled = false;
      btn.textContent = 'Create Account';
      emailInput.value = '';
      passInput.value = '';
      gdprInput.checked = false;
      requestRefresh();
    } else {
      if (errorEl) errorEl.textContent = error || 'Registration failed';
      btn.disabled = false;
      btn.textContent = 'Create Account';
    }
  });

  logoutBtn?.addEventListener('click', doLogout);
}

export function renderSyncCta(entries: PendingEntry[], userState: JP343UserState | null): void {
  const section = document.getElementById('syncSection');
  const container = document.getElementById('syncCta');
  if (!container || !section) return;
  container.textContent = '';

  if (userState?.isLoggedIn) {
    section.style.display = 'none';
    return;
  }

  section.style.display = '';

  const totalMinutes = entries.reduce((sum, e) => sum + e.duration_min, 0);

  if (entries.length === 0) {
    section.style.display = 'none';
    return;
  }

  if (totalMinutes < 60) {
    const p = document.createElement('p');
    p.textContent = 'Your sessions are only on this browser. Clearing browser data will erase them.';
    container.appendChild(p);
  } else {
    const hours = Math.floor(totalMinutes / 60);
    const hoursText = hours === 1 ? '1 hour' : `${hours} hours`;

    const p = document.createElement('p');
    p.textContent = `${hoursText} tracked locally only. Back up or create a free account so you don't lose them.`;
    container.appendChild(p);
  }
}

export function renderTierBadge(userState: JP343UserState | null): void {
  const badge = document.getElementById('tierBadge');
  if (!badge) return;

  badge.classList.remove('synced');
  if (userState?.isLoggedIn) {
    badge.textContent = 'Synced';
    badge.classList.add('synced');
  } else {
    badge.textContent = 'Local Only';
  }
}

export async function renderAuthUI(userState: JP343UserState | null): Promise<void> {
  const userBar = document.getElementById('userBar');
  const authToggle = document.getElementById('authToggle');
  const loginDrawer = document.getElementById('loginDrawer');
  const registerDrawer = document.getElementById('registerDrawer');
  const userName = document.getElementById('userName');
  const siteLinks = document.getElementById('siteLinks');
  const reloginNotice = document.getElementById('reloginNotice');

  const avatarEl = document.getElementById('userAvatar') as HTMLImageElement | null;

  if (userState?.isLoggedIn) {
    if (userBar) userBar.style.display = 'flex';
    if (authToggle) authToggle.style.display = 'none';
    if (siteLinks) siteLinks.style.display = 'flex';
    if (loginDrawer) { loginDrawer.style.display = 'none'; loginDrawer.classList.remove('open'); }
    if (registerDrawer) { registerDrawer.style.display = 'none'; registerDrawer.classList.remove('open'); }
    const stored = await browser.storage.local.get(STORAGE_KEYS.DISPLAY_NAME);
    if (userName) userName.textContent = stored[STORAGE_KEYS.DISPLAY_NAME] || 'Connected';

    const reloginResult = await browser.storage.local.get(STORAGE_KEYS.RELOGIN_REQUIRED);
    if (reloginNotice) reloginNotice.style.display = reloginResult[STORAGE_KEYS.RELOGIN_REQUIRED] ? 'flex' : 'none';

    if (avatarEl) {
      const [avatarResult, userIdResult] = await Promise.all([
        browser.storage.local.get(STORAGE_KEYS.AVATAR_DATA),
        browser.storage.local.get(STORAGE_KEYS.AVATAR_USER_ID)
      ]);
      const avatarData = avatarResult[STORAGE_KEYS.AVATAR_DATA] as string | undefined;
      const cachedUserId = userIdResult[STORAGE_KEYS.AVATAR_USER_ID] as number | undefined;
      const cacheValid = avatarData
        && isValidImageUrl(avatarData)
        && (cachedUserId == null || cachedUserId === userState.userId);

      if (cacheValid) {
        avatarEl.src = avatarData!;
        avatarEl.style.display = '';
        avatarEl.onerror = () => {
          avatarEl.src = '/avatar-default.png';
          avatarEl.onerror = null;
        };
      } else {
        avatarEl.src = '/avatar-default.png';
        avatarEl.style.display = '';
        if (userState.avatarUrlSmall) {
          browser.runtime.sendMessage({ type: 'REFETCH_AVATAR' }).catch(() => {});
        }
      }
    }
  } else {
    if (userBar) userBar.style.display = 'none';
    if (authToggle) authToggle.style.display = '';
    if (siteLinks) siteLinks.style.display = 'none';
    if (loginDrawer) loginDrawer.style.display = '';
    if (registerDrawer) registerDrawer.style.display = '';
    if (avatarEl) avatarEl.style.display = 'none';
    if (reloginNotice) reloginNotice.style.display = 'none';
  }
}
