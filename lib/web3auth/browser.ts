import { Attempt } from './operation';
import { type PopupPrompt, type PopupPromptReason, asError } from './types';

export async function openWithUserActivation<T>(
  open: () => Promise<T>,
  attempt: Attempt,
  prompt?: PopupPrompt
): Promise<T> {
  attempt.check();
  let needsClick = !navigator.userActivation?.isActive && !!prompt;
  let reason: PopupPromptReason = 'ready';
  for (;;) {
    try {
      if (needsClick && prompt) return await promptForClick(open, attempt, prompt, reason);
      // Non-browser callers may not expose the activation API. Browser UI callers
      // always supply a prompt, including browsers without that API.
      if (navigator.userActivation && !navigator.userActivation.isActive)
        throw new Error('Please try signing in again to open the login window.');
      return await open();
    } catch (error) {
      if (!/popup.*block|block.*popup/i.test(asError(error).message)) throw error;
      attempt.check();
      if (!prompt) throw new Error('Allow popups for this site and try signing in again.');
      // Every blocked popup gets another one-shot click, including a blocked
      // Continue. Never retry OAuth automatically or expose SDK developer text.
      needsClick = true;
      reason = 'popup-blocked';
    }
  }
}

function promptForClick<T>(
  open: () => Promise<T>,
  attempt: Attempt,
  prompt: PopupPrompt,
  reason: PopupPromptReason
): Promise<T> {
  attempt.check();
  return new Promise<T>((resolve, reject) => {
    let waiting = true;
    let dismiss: (() => void) | undefined;
    const finishWaiting = () => {
      waiting = false;
      attempt.signal.removeEventListener('abort', cancel);
      dismiss?.();
    };
    const cancel = () => {
      finishWaiting();
      reject(attempt.signal.reason);
    };
    attempt.signal.addEventListener('abort', cancel, { once: true });
    try {
      dismiss = prompt(() => {
        if (!waiting) return;
        finishWaiting();
        try {
          attempt.check();
          // Invoke synchronously in the click handler, before any await. Once
          // opened, only the SDK can settle the popup (including cancellation).
          resolve(open());
        } catch (error) {
          reject(error);
        }
      }, reason);
      if (!waiting) dismiss();
    } catch (error) {
      finishWaiting();
      reject(error);
    }
  });
}

export async function duringRedirect<T>(open: () => Promise<T>, attempt: Attempt): Promise<T> {
  attempt.check();
  const reload = () => window.location.reload();
  const returned = (event: PageTransitionEvent) => {
    if (event.persisted) reload();
  };
  // A redirect can leave connectTo pending forever. Destroy the old document
  // on Back/cancel so no abandoned SDK can later mutate a new login's session.
  window.addEventListener('pageshow', returned);
  attempt.signal.addEventListener('abort', reload, { once: true });
  try {
    return await open();
  } finally {
    window.removeEventListener('pageshow', returned);
    attempt.signal.removeEventListener('abort', reload);
  }
}
