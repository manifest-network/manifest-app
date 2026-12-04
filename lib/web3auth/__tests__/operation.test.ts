import FakeTimers from '@sinonjs/fake-timers';
import { expect, jest, test } from 'bun:test';

import {
  Attempt,
  CANCELLATION_WAIT_MS,
  SessionCoordinator,
  UnsettledSessionError,
} from '../operation';
import { LoginCancelledError } from '../types';

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

test('releasing a failed restore cannot release its still-draining SDK initialization', async () => {
  const coordinator = new SessionCoordinator();
  const old = { dispose: jest.fn() };
  const next = { dispose: jest.fn() };
  const pending = Promise.withResolvers<void>();
  const failure = new UnsettledSessionError('initialization', pending.promise);
  await coordinator
    .prepare(old, 'restore', new Attempt(), async () => {
      throw failure;
    })
    .catch(() => {});
  coordinator.releaseFailedRestore(old);
  const start = jest.fn(async () => {});
  try {
    await expect(coordinator.prepare(next, 'login', new Attempt(), start)).rejects.toBe(failure);
    expect(start).not.toHaveBeenCalled();
  } finally {
    pending.resolve();
    await flush();
  }
  await coordinator.prepare(next, 'login', new Attempt(), start);
  expect(start).toHaveBeenCalledTimes(1);
});

test.each(['fulfilled', 'rejected'] as const)(
  'a short cancellation drain that is %s advances the waiting login',
  async outcome => {
    const coordinator = new SessionCoordinator();
    const old = { dispose: jest.fn() };
    const next = { dispose: jest.fn() };
    const cleanup = Promise.withResolvers<void>();
    await coordinator
      .prepare(old, 'login', new Attempt(), async () => {
        throw new UnsettledSessionError('cancellation', cleanup.promise);
      })
      .catch(() => {});
    const start = jest.fn(async () => 'connected');
    const retry = coordinator.prepare(next, 'login', new Attempt(), start);
    await flush();
    expect(start).not.toHaveBeenCalled();
    if (outcome === 'fulfilled') cleanup.resolve();
    else cleanup.reject(new Error('Remote cleanup failed'));
    expect(await retry).toBe('connected');
    expect(start).toHaveBeenCalledTimes(1);
    expect(old.dispose).toHaveBeenCalledTimes(1);
  }
);

test.each(['deadline', 'cancel'] as const)(
  'waiting for cancellation has a bounded, cancellable observation: %s',
  async outcome => {
    const clock = FakeTimers.install({ toFake: ['setTimeout', 'clearTimeout'] });
    const coordinator = new SessionCoordinator();
    const owner = { dispose: jest.fn() };
    const cleanup = Promise.withResolvers<void>();
    const previous = new Attempt();
    try {
      await coordinator
        .prepare(owner, 'login', previous, async () => {
          throw new UnsettledSessionError('cancellation', cleanup.promise);
        })
        .catch(() => {});
      const attempt = new Attempt();
      const start = jest.fn(async () => {});
      const retry = coordinator.prepare(owner, 'login', attempt, start).catch(error => error);
      await flush();
      clock.tick(CANCELLATION_WAIT_MS - 1);
      expect(start).not.toHaveBeenCalled();
      if (outcome === 'cancel') attempt.cancel();
      else clock.tick(1);
      const error = await retry;
      if (outcome === 'cancel') expect(error).toBeInstanceOf(LoginCancelledError);
      else {
        expect(error).toBeInstanceOf(UnsettledSessionError);
        expect(error.message).toBe(
          'The previous sign-in is still closing. Please wait and retry, or reload this page.'
        );
      }
      expect(previous.signal.aborted).toBe(false);
      cleanup.resolve();
      await flush();
      expect(start).not.toHaveBeenCalled();
      expect(clock.countTimers()).toBe(0);
    } finally {
      cleanup.resolve();
      clock.uninstall();
    }
  }
);
