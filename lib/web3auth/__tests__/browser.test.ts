import { afterEach, expect, jest, spyOn, test } from 'bun:test';

import { duringRedirect, openWithUserActivation } from '../browser';
import { Attempt, withTimeout } from '../operation';
import { LoginCancelledError } from '../types';

afterEach(() => jest.restoreAllMocks());

test('every blocked Continue requires a fresh click and carries recovery wording', async () => {
  const continuations: (() => void)[] = [];
  const reasons: string[] = [];
  const open = jest
    .fn()
    .mockRejectedValueOnce(new Error('popup window is blocked; developer configuration details'))
    .mockRejectedValueOnce(new Error('popup window is blocked again'))
    .mockResolvedValue('connected');
  const login = openWithUserActivation(open, new Attempt(), (resume, reason) => {
    continuations.push(resume);
    reasons.push(reason);
    return () => {};
  });
  for (let i = 0; i < 3; i++) {
    expect(open).toHaveBeenCalledTimes(i);
    continuations[i]();
    expect(open).toHaveBeenCalledTimes(i + 1);
    continuations[i]();
    expect(open).toHaveBeenCalledTimes(i + 1);
    for (let j = 0; j < 10; j++) await Promise.resolve();
  }
  expect(await login).toBe('connected');
  expect(reasons).toEqual(['ready', 'popup-blocked', 'popup-blocked']);
});

test('cancelling a blocked Continue revokes the replacement click', async () => {
  const attempt = new Attempt();
  const open = jest.fn().mockRejectedValue(new Error('popup window is blocked'));
  let resume!: () => void;
  const login = openWithUserActivation(open, attempt, continuation => {
    resume = continuation;
    return () => {};
  }).catch(error => error);
  resume();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  attempt.cancel();
  resume();
  expect(await login).toBeInstanceOf(LoginCancelledError);
  expect(open).toHaveBeenCalledTimes(1);
});

test('a blocked popup without a prompt gives user recovery instead of SDK developer text', async () => {
  const activation = Object.getOwnPropertyDescriptor(navigator, 'userActivation');
  Object.defineProperty(navigator, 'userActivation', {
    configurable: true,
    value: { isActive: true },
  });
  try {
    await expect(
      openWithUserActivation(
        () => Promise.reject(new Error('popup window is blocked; developer configuration details')),
        new Attempt()
      )
    ).rejects.toThrow('Allow popups for this site and try signing in again.');
  } finally {
    if (activation) Object.defineProperty(navigator, 'userActivation', activation);
    else Reflect.deleteProperty(navigator, 'userActivation');
  }
});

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

test('active browser gestures open immediately without a Continue prompt', async () => {
  const activation = Object.getOwnPropertyDescriptor(navigator, 'userActivation');
  Object.defineProperty(navigator, 'userActivation', {
    configurable: true,
    value: { isActive: true },
  });
  try {
    const open = jest.fn().mockResolvedValue('connected');
    const prompt = jest.fn();
    const login = openWithUserActivation(open, new Attempt(), prompt);
    expect(open).toHaveBeenCalledTimes(1);
    expect(prompt).not.toHaveBeenCalled();
    expect(await login).toBe('connected');
  } finally {
    if (activation) Object.defineProperty(navigator, 'userActivation', activation);
    else Reflect.deleteProperty(navigator, 'userActivation');
  }
});

test('an expired browser gesture without a UI prompt fails before opening OAuth', async () => {
  const activation = Object.getOwnPropertyDescriptor(navigator, 'userActivation');
  Object.defineProperty(navigator, 'userActivation', {
    configurable: true,
    value: { isActive: false },
  });
  try {
    const open = jest.fn();
    await expect(openWithUserActivation(open, new Attempt())).rejects.toThrow(
      'Please try signing in again to open the login window.'
    );
    expect(open).not.toHaveBeenCalled();
  } finally {
    if (activation) Object.defineProperty(navigator, 'userActivation', activation);
    else Reflect.deleteProperty(navigator, 'userActivation');
  }
});

test.each(['Popup blocked', 'Network unavailable'])(
  'a browser reporting active grants a fresh click only after an explicit popup-blocked error: %s',
  async message => {
    const attempt = new Attempt();
    const activation = Object.getOwnPropertyDescriptor(navigator, 'userActivation');
    Object.defineProperty(navigator, 'userActivation', {
      configurable: true,
      value: { isActive: true },
    });
    try {
      const open = jest
        .fn()
        .mockRejectedValueOnce(new Error(message))
        .mockResolvedValue('connected');
      let resume!: () => void;
      const prompt = jest.fn((continuation: () => void) => {
        resume = continuation;
        return () => {};
      });
      const login = openWithUserActivation(open, attempt, prompt);
      void login.catch(() => {});
      if (message === 'Popup blocked') {
        await Promise.resolve();
        expect(prompt).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenCalledTimes(1);
        resume();
        expect(open).toHaveBeenCalledTimes(2);
        expect(await login).toBe('connected');
      } else {
        await expect(
          withTimeout(login, 250, 'Unexpected login retry did not settle')
        ).rejects.toThrow(message);
        expect(prompt).not.toHaveBeenCalled();
        expect(open).toHaveBeenCalledTimes(1);
      }
    } finally {
      attempt.cancel();
      if (activation) Object.defineProperty(navigator, 'userActivation', activation);
      else Reflect.deleteProperty(navigator, 'userActivation');
    }
  }
);
