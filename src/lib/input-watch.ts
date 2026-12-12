const SEND_GAP_MS = 60_000;
// an Esc fullscreen exit may skip keydown
const INPUT_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'fullscreenchange'] as const;

// trusted user input only; autoplay media events do not count
export function startInputWatch(): () => void {
  let lastSentAt = 0;
  let stopped = false;

  function stop(): void {
    if (stopped) return;
    stopped = true;
    for (const type of INPUT_EVENTS) document.removeEventListener(type, onInput, true);
    window.removeEventListener('focus', onFocus);
  }

  function send(): void {
    try {
      if (!browser.runtime?.id) { stop(); return; }
    } catch {
      stop();
      return;
    }
    const now = Date.now();
    if (now - lastSentAt < SEND_GAP_MS) return;
    lastSentAt = now;
    browser.runtime.sendMessage({ type: 'USER_INPUT' }).catch((error: unknown) => {
      if (error instanceof Error && error.message.includes('Extension context invalidated')) stop();
    });
  }

  function onInput(event: Event): void {
    if (event.isTrusted) send();
  }

  function onFocus(event: FocusEvent): void {
    if (event.isTrusted && event.target === window) send();
  }

  for (const type of INPUT_EVENTS) document.addEventListener(type, onInput, { capture: true, passive: true });
  window.addEventListener('focus', onFocus);
  return stop;
}
