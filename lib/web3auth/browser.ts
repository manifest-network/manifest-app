import { Attempt } from './operation';
import { type PopupPrompt, asError } from './types';

export function openWithUserActivation<T>(
  open: () => Promise<T>,
  attempt: Attempt,
  prompt?: PopupPrompt
): Promise<T> {
  attempt.check();
  if (navigator.userActivation?.isActive) {
    return open().catch(error => {
      // Activation is necessary, but not a promise that every browser permits
      // this popup. Retry only an explicit popup-blocked failure, on a new click.
      if (!prompt || !/popup.*block|block.*popup/i.test(asError(error).message)) throw error;
      return promptForClick(open, attempt, prompt);
    });
  }
  if (!prompt) {
    // Non-browser callers may not expose the activation API. Browser UI callers
    // always supply a prompt, including browsers without that API.
    if (!navigator.userActivation) return open();
    return Promise.reject(new Error('Select Continue to open the login window.'));
  }
  return promptForClick(open, attempt, prompt);
}

function promptForClick<T>(
  open: () => Promise<T>,
  attempt: Attempt,
  prompt: PopupPrompt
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
      });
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
