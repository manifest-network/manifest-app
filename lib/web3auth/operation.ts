import { LoginCancelledError, type LoginPhase } from './types';

export class Attempt {
  readonly #controller = new AbortController();
  #phase: LoginPhase = 'preparing';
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
  | { kind: 'idle'; owner?: SessionOwner }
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
    return this.#run(owner, 'logout', new Attempt(), operation);
  }

  async #run<T>(
    owner: SessionOwner,
    kind: 'restore' | 'login' | 'logout',
    attempt: Attempt,
    operation: (attempt: Attempt) => Promise<T>
  ): Promise<T> {
    while (this.#state.kind !== 'idle') {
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
    try {
      const result = await operation(attempt);
      attempt.check();
      return result;
    } catch (error) {
      attempt.check();
      throw error;
    } finally {
      this.#state = { kind: 'idle', owner };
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
