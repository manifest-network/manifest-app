import { LoginCancelledError } from './types';

export class Attempt {
  readonly #controller = new AbortController();
  get signal(): AbortSignal {
    return this.#controller.signal;
  }
  cancel(): void {
    this.#controller.abort(new LoginCancelledError());
  }
  check(): void {
    this.signal.throwIfAborted();
  }
}

export interface SessionOwner {
  dispose(): void;
}
type Ownership =
  { kind: 'idle'; owner?: SessionOwner } | { kind: 'busy'; owner: SessionOwner; attempt: Attempt };

// All methods share one browser session. Keep its ownership through the entire
// operation, including a cancelled popup's eventual SDK completion and logout.
export class SessionCoordinator {
  #state: Ownership = { kind: 'idle' };

  run<T>(owner: SessionOwner, operation: (attempt: Attempt) => Promise<T>): Promise<T> {
    if (this.#state.kind === 'busy') {
      return Promise.reject(
        new Error('Another sign-in is still finishing. Close its window and try again.')
      );
    }
    if (this.#state.owner !== owner) this.#state.owner?.dispose();
    const attempt = new Attempt();
    this.#state = { kind: 'busy', owner, attempt };
    return Promise.resolve()
      .then(() => operation(attempt))
      .then(
        result => {
          attempt.check();
          return result;
        },
        error => {
          attempt.check();
          throw error;
        }
      )
      .finally(() => {
        this.#state = { kind: 'idle', owner };
      });
  }

  cancel(owner: SessionOwner): boolean {
    if (this.#state.kind !== 'busy' || this.#state.owner !== owner) return false;
    this.#state.attempt.cancel();
    return true;
  }

  belongsToAnother(owner: SessionOwner): boolean {
    return this.#state.owner !== undefined && this.#state.owner !== owner;
  }
}

export async function withTimeout<T>(
  promise: Promise<T>,
  milliseconds: number,
  message: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
