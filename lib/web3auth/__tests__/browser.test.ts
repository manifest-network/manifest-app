import { afterEach, expect, jest, spyOn, test } from 'bun:test';

import { duringRedirect, openWithUserActivation } from '../browser';
import { Attempt } from '../operation';

afterEach(() => jest.restoreAllMocks());

test('Continue opens synchronously, once, and owns the popup until the SDK settles', async () => {
  const attempt = new Attempt();
  const completion = Promise.withResolvers<void>();
  const open = jest.fn(() => completion.promise);
  const dismiss = jest.fn();
  let resume!: () => void;
  const login = openWithUserActivation(open, attempt, continuation => {
    resume = continuation;
    return dismiss;
  });
  expect(open).not.toHaveBeenCalled();
  resume();
  expect(open).toHaveBeenCalledTimes(1);
  attempt.cancel();
  resume();
  expect(open).toHaveBeenCalledTimes(1);
  expect(dismiss).toHaveBeenCalledTimes(1);
  completion.resolve();
  await login;
});

test('returning to a pending redirect from the back cache discards the abandoned document', async () => {
  const reload = spyOn(window.location, 'reload').mockImplementation(() => {});
  const navigation = Promise.withResolvers<void>();
  const login = duringRedirect(() => navigation.promise, new Attempt());
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
  expect(reload).not.toHaveBeenCalled();
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  expect(reload).toHaveBeenCalledTimes(1);
  navigation.resolve();
  await login;
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  expect(reload).toHaveBeenCalledTimes(1);
});

test('cancelling a pending redirect reloads; cancelling a settled redirect does not', async () => {
  const reload = spyOn(window.location, 'reload').mockImplementation(() => {});
  const attempt = new Attempt();
  const navigation = Promise.withResolvers<void>();
  const login = duringRedirect(() => navigation.promise, attempt);
  attempt.cancel();
  expect(reload).toHaveBeenCalledTimes(1);
  navigation.resolve();
  await login;
  const finished = new Attempt();
  await duringRedirect(() => Promise.resolve(), finished);
  finished.cancel();
  expect(reload).toHaveBeenCalledTimes(1);
});
