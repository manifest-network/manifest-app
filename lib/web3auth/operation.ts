import { LoginCancelledError, type LoginPhase } from './types';

export class Attempt {
  readonly #controller = new AbortController();
  #phase: LoginPhase = 'preparing';
  #cancellation: 'none' | 'cancel' | 'logout' = 'none';
  constructor(private readonly onPhase?: (phase: LoginPhase) => void) {}
  get phase(): LoginPhase {
    return this.#phase;
  }
  // Only the scope containing an acknowledged SDK connection owns interaction.
  // Key preparation and late logout run after this scope, and may be queued behind.
  async interact<T>(operation: () => Promise<T>): Promise<T> {
    this.check();
    this.#phase = 'interactive';
    this.onPhase?.(this.#phase);
    try {
      return await operation();
    } finally {
      this.#phase = 'finishing';
      this.onPhase?.(this.#phase);
    }
  }
  get signal(): AbortSignal {
    return this.#controller.signal;
  }
  get cancellation(): 'none' | 'cancel' | 'logout' {
    return this.#cancellation;
  }
  cancel(intent: 'cancel' | 'logout' = 'cancel'): void {
    // Explicit sign-out strengthens an earlier cancellation; it cannot be undone.
    if (this.#cancellation !== 'logout') this.#cancellation = intent;
    this.#controller.abort(new LoginCancelledError());
  }
  check(): void {
    this.signal.throwIfAborted();
  }
  // Only use for reads/local preparation. Session mutations must retain their
  // ownership until they settle, even if the user has cancelled the view.
  async read<T>(promise: Promise<T>): Promise<T> {
    this.check();
    let cancel = () => {};
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          cancel = () => reject(this.signal.reason);
          this.signal.addEventListener('abort', cancel, { once: true });
        }),
      ]);
    } finally {
      this.signal.removeEventListener('abort', cancel);
    }
  }
}

// A deadline is not proof that an unabortable SDK mutation stopped. This error
// carries the outstanding work so the coordinator cannot grant a new owner.
export class UnsettledSessionError extends Error {
  constructor(
    readonly reason: 'initialization' | 'cancellation' | 'logout',
    readonly settled: Promise<unknown>
  ) {
    super(
      {
        initialization: 'Sign-in is still preparing. Please wait and retry, or reload this page.',
        cancellation:
          'The previous sign-in is still closing. Please wait and retry, or reload this page.',
        logout:
          'Remote logout is still pending. Please wait and retry, or reload this page before signing in.',
      }[reason]
    );
    // Ownership may be inspected by direct callers as well as a coordinator.
    // Observe rejection now; callers still receive the original settled promise.
    void settled.catch(() => {});
  }
}

export interface SessionOwner {
  dispose(): void;
}
export const CANCELLATION_WAIT_MS = 10000;
type Ownership =
  | { kind: 'idle'; owner?: SessionOwner }
  | { kind: 'draining'; owner: SessionOwner; attempt: Attempt; error: UnsettledSessionError }
  | {
      kind: 'restore' | 'login' | 'logout';
      owner: SessionOwner;
      attempt: Attempt;
      done: Promise<void>;
    };

// Login/restore attempts are cancellable; logout is a separate, non-cancellable
// operation. Wait for finite restoration/logout work, but never queue a new
// popup behind an interactive login that may still be open.
export class SessionCoordinator {
  #state: Ownership = { kind: 'idle' };

  prepare<T>(
    owner: SessionOwner,
    kind: 'restore' | 'login',
    attempt: Attempt,
    operation: (attempt: Attempt) => Promise<T>
  ): Promise<T> {
    return this.#run(owner, kind, attempt, operation);
  }

  logout(owner: SessionOwner, operation: (attempt: Attempt) => Promise<void>): Promise<void> {
    const state = this.#state;
    if (state.kind === 'draining' && state.owner === owner) {
      // A deadline ends the caller's observation, not its scope. Keep cancellation
      // reachable so a later sign-out clears any session that initialization saves.
      state.attempt.cancel('logout');
      const pending = new UnsettledSessionError('logout', state.error.settled);
      state.error = pending;
      return withTimeout(
        pending.settled.then(() => {}),
        CANCELLATION_WAIT_MS,
        pending.message,
        () => pending
      );
    }
    return this.#run(owner, 'logout', new Attempt(), operation);
  }

  async #run<T>(
    owner: SessionOwner,
    kind: 'restore' | 'login' | 'logout',
    attempt: Attempt,
    operation: (attempt: Attempt) => Promise<T>
  ): Promise<T> {
    while (this.#state.kind !== 'idle') {
      if (this.#state.kind === 'draining') {
        const { error } = this.#state;
        if (error.reason !== 'cancellation') throw error;
        // A quick Back/retry waits for its predecessor instead of leaving a stale
        // Error view. A fresh Continue restores browser activation after the wait.
        await withTimeout(
          attempt.read(
            error.settled.then(
              () => {},
              () => {}
            )
          ),
          CANCELLATION_WAIT_MS,
          error.message,
          () => error
        );
        continue;
      }
      if (
        this.#state.attempt.phase === 'interactive' &&
        !(kind === 'logout' && this.#state.owner === owner)
      ) {
        throw new Error('Another sign-in is still finishing. Close its window and try again.');
      }
      await this.#state.done;
      attempt.check();
    }
    attempt.check();
    if (this.#state.owner !== owner) this.#state.owner?.dispose();
    let release!: () => void;
    const done = new Promise<void>(resolve => {
      release = resolve;
    });
    this.#state = { kind, owner, attempt, done };
    let unsettled: UnsettledSessionError | undefined;
    try {
      const result = await operation(attempt);
      attempt.check();
      return result;
    } catch (error) {
      if (error instanceof UnsettledSessionError) unsettled = error;
      throw error;
    } finally {
      if (unsettled) {
        const draining = { kind: 'draining' as const, owner, attempt, error: unsettled };
        this.#state = draining;
        const finish = () => {
          if (this.#state === draining) this.#state = { kind: 'idle', owner };
        };
        void unsettled.settled.then(finish, finish);
      } else this.#state = { kind: 'idle', owner };
      release();
    }
  }

  belongsToAnother(owner: SessionOwner): boolean {
    return this.#state.owner !== undefined && this.#state.owner !== owner;
  }
}

export async function withTimeout<T>(
  promise: Promise<T>,
  milliseconds: number,
  message: string,
  error: () => Error = () => new Error(message)
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(error()), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
