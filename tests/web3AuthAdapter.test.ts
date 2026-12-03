import { Logger, State, WalletManager } from '@cosmos-kit/core';
import type { Web3AuthClientOptions } from '@cosmos-kit/web3auth';
import { Web3AuthClient } from '@cosmos-kit/web3auth/esm/extension/client.js';
import { Web3AuthWallet } from '@cosmos-kit/web3auth/esm/extension/main-wallet.js';
import { web3AuthWalletInfo } from '@cosmos-kit/web3auth/esm/extension/registry.js';
import {
  WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY,
  connectClientAndProvider,
  sendAndListenOnce,
} from '@cosmos-kit/web3auth/esm/extension/utils.js';
import FakeTimers from '@sinonjs/fake-timers';
import { encrypt, getPublic } from '@toruslabs/eccrypto';
import {
  CONNECTOR_EVENTS,
  CONNECTOR_INITIAL_AUTHENTICATION_MODE,
  CONNECTOR_STATUS,
  type Connection,
  UX_MODE,
  WALLET_CONNECTORS,
  WEB3AUTH_NETWORK,
} from '@web3auth/modal';
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { EventEmitter } from 'events';

import { clearAllMocks, defaultChain, mockModule } from '@/tests';

describe('Cosmos Kit Web3Auth v11 adapter', () => {
  const privateKey = '01'.repeat(32);
  const ethereumProvider = { request: jest.fn().mockResolvedValue(privateKey) };
  const currentWalletKey = 'cosmos-kit@2:core//current-wallet';
  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const workers: Worker[] = [];
  const connection = { ethereumProvider } as unknown as Connection;
  class SDKClient extends EventEmitter {
    connected = false;
    status: string = CONNECTOR_STATUS.READY;
    connection: Connection | null = null;
    userInfo = { authConnection: 'google', userId: 'original-user', email: '', name: 'Test User' };
    init = jest.fn(async (_options?: { signal?: AbortSignal }) => {});
    connectTo = jest.fn(
      async (_connector: string, params: { authConnection: string; loginHint?: string }) => {
        this.userInfo = {
          ...this.userInfo,
          authConnection: params.authConnection,
          userId: params.loginHint || 'new-user',
          email: params.authConnection === 'email_passwordless' ? params.loginHint || '' : '',
        };
        this.completeConnection();
        return connection as Connection | null;
      }
    );
    getUserInfo = jest.fn(async () => this.userInfo);
    logout = jest.fn(async (_options?: { cleanup?: boolean }) => {
      this.connected = false;
      this.connection = null;
      this.status = CONNECTOR_STATUS.READY;
      this.emit(CONNECTOR_EVENTS.DISCONNECTED);
    });
    completeConnection(status: string = CONNECTOR_STATUS.AUTHORIZED) {
      this.connected = true;
      this.status = status;
      this.connection = connection;
      this.emit(status);
    }
    get provider(): never {
      throw new Error('The v10 provider getter must not be used');
    }
  }
  const client = new SDKClient();
  let clock: ReturnType<typeof FakeTimers.install> | undefined;
  const flush = async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };
  const useClock = () =>
    (clock = FakeTimers.install({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));

  const restoreSession = (status: string = CONNECTOR_STATUS.AUTHORIZED) => {
    client.init.mockImplementationOnce(async () => {
      client.connected = true;
      client.status = status;
      client.connection = connection;
    });
  };

  const makeWallet = (loginProvider = options.loginProvider) => {
    const wallet = new Web3AuthWallet({
      ...web3AuthWalletInfo,
      name: `web3auth_${loginProvider}`,
      options: { ...options, loginProvider, forceType: 'redirect' },
    });
    wallet.setChains([]);
    wallet.setEnv({ device: 'mobile' });
    return wallet;
  };

  // Keep the real client setup and crypto; stub only the worker transport.
  const mockWorkerHandshake = () => {
    Object.defineProperty(globalThis, 'Worker', {
      configurable: true,
      value: class {
        constructor() {
          // A native worker keeps the adapter's captured terminate() valid.
          // Its transport is stubbed below, so no SDK worker code runs here.
          const worker = new originalWorker!.value(
            new URL('data:text/javascript,void%200;')
          ) as Worker;
          workers.push(worker);
          return worker;
        }
      },
    });
    const workerPublicKey = getPublic(Buffer.from('02'.repeat(32), 'hex'));
    mockModule('@cosmos-kit/web3auth/esm/extension/utils.js', () => ({
      sendAndListenOnce: jest.fn(
        async (...[, message, callback]: Parameters<typeof sendAndListenOnce>) => {
          if (message.type === 'init_1') {
            await callback({
              type: 'ready_1',
              payload: {
                encryptedPublicKey: await encrypt(
                  Buffer.from(message.payload.publicKey, 'hex'),
                  workerPublicKey
                ),
              },
            });
          } else if (message.type === 'init_2') {
            await callback({ type: 'ready_2' });
          } else {
            throw new Error(`Unexpected worker message: ${message.type}`);
          }
        }
      ),
    }));
  };
  const createClient = jest.fn(() => client);
  const options: Web3AuthClientOptions = {
    loginProvider: 'google',
    client: {
      clientId: 'existing-client-id',
      web3AuthNetwork: WEB3AUTH_NETWORK.SAPPHIRE_DEVNET,
      sessionTime: 60 * 60 * 24 * 7,
      mfaLevel: 'optional',
      disableAnalytics: true,
      uiConfig: { appName: 'Manifest Wallet' },
    },
    promptSign: async () => true,
  };

  beforeEach(() => {
    client.connected = false;
    client.status = CONNECTOR_STATUS.READY;
    client.connection = null;
    client.userInfo = {
      authConnection: 'google',
      userId: 'original-user',
      email: '',
      name: 'Test User',
    };
    jest.clearAllMocks();
    localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
    localStorage.removeItem(currentWalletKey);
    mockModule('@web3auth/modal', () => ({ Web3Auth: createClient }));
  });

  afterEach(() => {
    clearAllMocks();
    jest.restoreAllMocks();
    for (const worker of workers.splice(0)) worker.terminate();
    clock?.uninstall();
    clock = undefined;
    localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
    localStorage.removeItem(currentWalletKey);
    localStorage.removeItem('cosmos-kit@2:core//accounts');
    window.location.hash = '';
    if (originalWorker) {
      Object.defineProperty(globalThis, 'Worker', originalWorker);
    } else {
      Reflect.deleteProperty(globalThis, 'Worker');
    }
  });

  test('extracts the Cosmos signing provider from a fresh v11 connection', async () => {
    const result = await connectClientAndProvider(false, options);

    expect<unknown>(result.client).toBe(client);
    expect<unknown>(result.provider).toBe(ethereumProvider);
    await expect(result.provider?.request({ method: 'private_key' })).resolves.toBe(privateKey);
    expect(client.connectTo).toHaveBeenCalledWith(WALLET_CONNECTORS.AUTH, {
      authConnection: 'google',
      loginHint: undefined,
    });
    expect(createClient).toHaveBeenCalledWith({
      ...options.client,
      uiConfig: { appName: 'Manifest Wallet', uxMode: UX_MODE.POPUP },
    });
  });

  test.each([
    { status: CONNECTOR_STATUS.CONNECTED, isMobile: false, dontAttemptLogin: false },
    { status: CONNECTOR_STATUS.AUTHORIZED, isMobile: false, dontAttemptLogin: false },
    { status: CONNECTOR_STATUS.AUTHORIZED, isMobile: true, dontAttemptLogin: false },
    { status: CONNECTOR_STATUS.AUTHORIZED, isMobile: true, dontAttemptLogin: true },
  ])(
    'restores without another login or timeout: %j',
    async ({ status, isMobile, dontAttemptLogin }) => {
      restoreSession(status);
      const timer = useClock();
      const result = await connectClientAndProvider(
        isMobile,
        {
          ...options,
          client: {
            ...options.client,
            initialAuthenticationMode:
              status === CONNECTOR_STATUS.CONNECTED
                ? CONNECTOR_INITIAL_AUTHENTICATION_MODE.CONNECT_ONLY
                : CONNECTOR_INITIAL_AUTHENTICATION_MODE.CONNECT_AND_SIGN,
          },
        },
        { dontAttemptLogin }
      );

      expect<unknown>(result.provider).toBe(ethereumProvider);
      expect(client.connectTo).not.toHaveBeenCalled();
      expect(timer.now).toBe(0);
      expect(timer.countTimers()).toBe(0);
    }
  );

  test.each(['email_passwordless', 'sms_passwordless'] as const)(
    'restores %s on a fresh page without an in-memory hint',
    async loginProvider => {
      restoreSession();
      client.userInfo.authConnection = loginProvider;
      mockWorkerHandshake();
      const adapter = new Web3AuthClient(
        { device: 'mobile' },
        { ...options, loginProvider },
        () => undefined
      );

      await adapter.ensureSetup();

      expect(adapter.ready).toBe(true);
      expect(adapter.getLoginHint()).toBeUndefined();
      expect(client.connectTo).not.toHaveBeenCalled();
      expect(ethereumProvider.request).toHaveBeenCalledWith({ method: 'private_key' });
    }
  );

  test.each(['email_passwordless', 'sms_passwordless'] as const)(
    'still requires a login hint to start a fresh %s login',
    async loginProvider => {
      await expect(connectClientAndProvider(true, { ...options, loginProvider })).rejects.toThrow(
        'Login hint is required'
      );

      expect(client.connectTo).not.toHaveBeenCalled();
      expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
    }
  );

  test('logs out an authorized session without the restoration timeout', async () => {
    restoreSession();
    const timer = useClock();
    const adapter = new Web3AuthClient({ device: 'mobile' }, options, () => undefined);

    await adapter.disconnect();

    expect(client.logout).toHaveBeenCalledWith({ cleanup: true });
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(timer.now).toBe(0);
    expect(timer.countTimers()).toBe(0);
  });

  test('does not launch OAuth when Cosmos Kit mounts with an expired stored wallet', async () => {
    const wallet = makeWallet();
    const manager = new WalletManager(
      [defaultChain],
      [wallet],
      new Logger('NONE'),
      false,
      false,
      [],
      []
    );
    localStorage.setItem(currentWalletKey, wallet.walletName);
    localStorage.setItem(
      'cosmos-kit@2:core//accounts',
      JSON.stringify([{ namespace: 'cosmos', chainId: defaultChain.chain_id }])
    );

    await manager.onMounted();

    expect(client.init).toHaveBeenCalledTimes(1);
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(localStorage.getItem(currentWalletKey)).toBeNull();
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
    expect(wallet.client).toBeInstanceOf(Web3AuthClient);

    // After silent restoration fails, an explicit login can still proceed.
    mockWorkerHandshake();
    await (wallet.client as Web3AuthClient).ensureSetup();
    expect(client.connectTo).toHaveBeenCalledTimes(1);
    manager.onUnmounted();
  });

  test.each([
    { sessionId: 'test-session' },
    { nonce: 'test-nonce', loginParams: JSON.stringify({ authConnection: 'google' }) },
  ])('restores a pending redirect callback before connecting: %j', async callback => {
    const wallet = makeWallet();
    restoreSession();
    mockWorkerHandshake();
    const connect = spyOn(wallet, 'connect').mockResolvedValue(undefined);
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
    window.location.hash = new URLSearchParams({
      b64Params: Buffer.from(JSON.stringify(callback)).toString('base64'),
    }).toString();

    await wallet.initClient();

    expect((wallet.client as Web3AuthClient).ready).toBe(true);
    expect(connect).toHaveBeenCalledWith(true);
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
  });

  test('preserves a saved wallet when its authorized session restores successfully', async () => {
    const wallet = makeWallet();
    restoreSession();
    mockWorkerHandshake();
    localStorage.setItem(currentWalletKey, wallet.walletName);

    await wallet.initClient();
    await wallet.restore();

    expect((wallet.client as Web3AuthClient).ready).toBe(true);
    expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
    expect(client.connectTo).not.toHaveBeenCalled();
  });

  test('preserves a saved wallet and exposes SDK initialization failures without starting OAuth', async () => {
    const wallet = makeWallet();
    localStorage.setItem(currentWalletKey, wallet.walletName);
    client.init.mockRejectedValueOnce(new Error('Session unavailable'));

    await wallet.initClient();
    await wallet.restore();

    expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
    expect(wallet.message).toBe('Session unavailable');
    expect(wallet.state).toBe(State.Error);
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(wallet.client).toBeInstanceOf(Web3AuthClient);
  });

  test('Cosmos Kit keeps a failed restore retryable without launching OAuth', async () => {
    const wallet = makeWallet();
    const manager = new WalletManager(
      [defaultChain],
      [wallet],
      new Logger('NONE'),
      false,
      false,
      [],
      []
    );
    localStorage.setItem(currentWalletKey, wallet.walletName);
    localStorage.setItem(
      'cosmos-kit@2:core//accounts',
      JSON.stringify([{ namespace: 'cosmos', chainId: defaultChain.chain_id }])
    );
    client.init.mockRejectedValueOnce(new Error('Network unavailable'));

    await manager.onMounted();

    expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
    expect(wallet.getChainWallet(defaultChain.chain_name)?.message).toBe('Network unavailable');
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(client.init).toHaveBeenCalledTimes(1);

    // Retry the same available client after the network recovers.
    restoreSession();
    mockWorkerHandshake();
    await (wallet.client as Web3AuthClient).ensureSetup();
    expect((wallet.client as Web3AuthClient).ready).toBe(true);
    expect(client.connectTo).not.toHaveBeenCalled();
    manager.onUnmounted();
  });

  test('waits for a redirect taking longer than ten seconds', async () => {
    const timer = useClock();
    client.status = CONNECTOR_STATUS.NOT_READY;
    client.init.mockImplementationOnce(async () => {
      setTimeout(() => client.completeConnection(), 15000);
    });
    const result = connectClientAndProvider(true, options, { dontAttemptLogin: true });
    let finished = false;
    void result.then(() => {
      finished = true;
    });
    await flush();
    timer.tick(10000);
    await flush();
    expect(finished).toBe(false);
    timer.tick(5000);
    expect<unknown>((await result).provider).toBe(ethereumProvider);
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(timer.countTimers()).toBe(0);
    expect(client.eventNames()).toHaveLength(0);
  });

  test('a stuck callback keeps its retry marker and saved wallet and reports a timeout', async () => {
    const timer = useClock();
    const wallet = makeWallet();
    client.status = CONNECTOR_STATUS.NOT_READY;
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    localStorage.setItem(currentWalletKey, wallet.walletName);
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
    window.location.hash = 'nonce=test-nonce&loginParams=%7B%7D';
    const restore = wallet.initClient();
    await flush();

    // The modal can access the client even while SDK initialization is pending.
    expect(wallet.client).toBeInstanceOf(Web3AuthClient);
    timer.tick(60000);
    await restore;
    expect(wallet.message).toContain('Login timed out');
    expect(wallet.state).toBe(State.Error);
    expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBe('google');
    expect(client.init.mock.calls[0][0]?.signal?.aborted).toBe(true);
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(client.eventNames()).toHaveLength(0);

    // A late completion cannot publish a signing worker after the failed attempt.
    client.completeConnection();
    init.resolve();
    await flush();
    expect((wallet.client as Web3AuthClient).ready).toBe(false);
    expect(ethereumProvider.request).not.toHaveBeenCalled();
  });

  test('retries a consumed redirect callback using the pending marker on reload', async () => {
    const wallet = makeWallet();
    restoreSession();
    mockWorkerHandshake();
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
    const connect = spyOn(wallet, 'connect').mockResolvedValue(undefined);
    // The SDK consumed the URL on the previous page attempt, but saved its session.
    window.location.hash = '';

    await wallet.initClient();

    expect((wallet.client as Web3AuthClient).ready).toBe(true);
    expect(connect).toHaveBeenCalledWith(true);
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
    expect(client.connectTo).not.toHaveBeenCalled();
  });

  test('shares setup when a chain is clicked during silent restoration', async () => {
    const wallet = makeWallet();
    wallet.setChains([{ name: defaultChain.chain_name, chain: defaultChain }]);
    const chainWallet = wallet.getChainWallet(defaultChain.chain_name)!;
    chainWallet.activate();
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    mockWorkerHandshake();
    await wallet.initClient();
    const adapter = wallet.client as Web3AuthClient;
    const account = {
      namespace: 'cosmos',
      chainId: defaultChain.chain_id,
      address: 'test-address',
      username: 'Test User',
    };
    spyOn(adapter, 'getSimpleAccount').mockResolvedValue(account);

    const restore = wallet.restore();
    const click = chainWallet.connect(false);
    await flush();
    expect(chainWallet.client).toBe(adapter);
    expect(createClient).toHaveBeenCalledTimes(1);
    client.completeConnection();
    init.resolve();
    await Promise.all([restore, click]);

    expect(adapter.ready).toBe(true);
    expect(chainWallet.state).toBe(State.Done);
    expect(chainWallet.data?.address).toBe('test-address');
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(sendAndListenOnce).toHaveBeenCalledTimes(2);
    expect(client.connectTo).not.toHaveBeenCalled();
  });

  test('a chain wallet can initialize its main wallet before mount completes', async () => {
    const wallet = makeWallet();
    wallet.setChains([{ name: defaultChain.chain_name, chain: defaultChain }]);
    const chainWallet = wallet.getChainWallet(defaultChain.chain_name)!;

    await chainWallet.initClient();

    expect(wallet.client).toBeInstanceOf(Web3AuthClient);
    expect(chainWallet.client).toBe(wallet.client);
    expect(client.init).not.toHaveBeenCalled();
  });

  test('an explicit click can start login after a concurrent silent check finds no session', async () => {
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    mockWorkerHandshake();
    const adapter = new Web3AuthClient({ device: 'mobile' }, options, () => undefined);
    const silent = adapter.ensureSetup({ dontAttemptLogin: true }).catch(error => error);
    const click = adapter.ensureSetup();
    init.resolve();
    await Promise.all([silent, click]);

    expect(adapter.ready).toBe(true);
    expect(client.connectTo).toHaveBeenCalledTimes(1);
  });

  test('a worker failure preserves the saved wallet and is visible to the user', async () => {
    const wallet = makeWallet();
    restoreSession();
    mockWorkerHandshake();
    mockModule.force('@cosmos-kit/web3auth/esm/extension/utils.js', () => ({
      sendAndListenOnce: jest.fn().mockRejectedValue(new Error('Worker unavailable')),
    }));
    localStorage.setItem(currentWalletKey, wallet.walletName);
    await wallet.initClient();
    await wallet.restore();

    expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
    expect(wallet.message).toBe('Worker unavailable');
    expect(wallet.state).toBe(State.Error);
    expect(client.connectTo).not.toHaveBeenCalled();
  });

  test.each([
    {
      loginProvider: 'twitter' as const,
      storedProvider: 'google',
      storedUser: 'original-user',
      hint: undefined,
    },
    {
      loginProvider: 'email_passwordless' as const,
      storedProvider: 'email_passwordless',
      storedUser: 'old@example.com',
      hint: 'new@example.com',
    },
    {
      loginProvider: 'sms_passwordless' as const,
      storedProvider: 'sms_passwordless',
      storedUser: '+15550001111',
      hint: '+15550002222',
    },
  ])(
    'logs out a mismatched session before connecting the requested account: %j',
    async ({ loginProvider, storedProvider, storedUser, hint }) => {
      restoreSession();
      client.userInfo = {
        ...client.userInfo,
        authConnection: storedProvider,
        userId: storedUser,
        email: storedProvider === 'email_passwordless' ? storedUser : '',
      };
      await connectClientAndProvider(false, {
        ...options,
        loginProvider,
        getLoginHint: () => hint,
      });

      expect(client.logout).toHaveBeenCalledWith({ cleanup: false });
      expect(client.connectTo).toHaveBeenCalledWith(WALLET_CONNECTORS.AUTH, {
        authConnection: loginProvider,
        loginHint: hint,
      });
      expect(client.logout.mock.invocationCallOrder[0]).toBeLessThan(
        client.connectTo.mock.invocationCallOrder[0]
      );
      expect(ethereumProvider.request).not.toHaveBeenCalled();
    }
  );

  test('silent restoration rejects a mismatched method without logging out or starting OAuth', async () => {
    restoreSession();
    const result = connectClientAndProvider(
      true,
      { ...options, loginProvider: 'twitter' },
      { dontAttemptLogin: true }
    );
    await expect(result).rejects.toThrow('different login method or account');
    expect(client.logout).not.toHaveBeenCalled();
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(ethereumProvider.request).not.toHaveBeenCalled();
  });

  test('changing an email hint replaces an already prepared account', async () => {
    mockWorkerHandshake();
    const adapter = new Web3AuthClient(
      { device: 'desktop' },
      { ...options, loginProvider: 'email_passwordless' },
      () => undefined
    );
    adapter.setLoginHint('old@example.com');
    await adapter.ensureSetup();
    adapter.setLoginHint('new@example.com');
    await adapter.ensureSetup();

    expect(client.logout).toHaveBeenCalledTimes(1);
    expect(client.connectTo).toHaveBeenCalledTimes(2);
    expect(client.connectTo).toHaveBeenLastCalledWith(WALLET_CONNECTORS.AUTH, {
      authConnection: 'email_passwordless',
      loginHint: 'new@example.com',
    });
    expect(adapter.ready).toBe(true);
    expect(sendAndListenOnce).toHaveBeenCalledTimes(4);
  });

  test('does not start a mismatched login if logout fails', async () => {
    restoreSession();
    client.logout.mockRejectedValueOnce(new Error('Logout unavailable'));
    await expect(
      connectClientAndProvider(false, { ...options, loginProvider: 'twitter' })
    ).rejects.toThrow('Logout unavailable');
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(ethereumProvider.request).not.toHaveBeenCalled();
  });

  test('lets the pending login method consume the callback instead of the previous wallet', async () => {
    const wallet = makeWallet();
    localStorage.setItem(currentWalletKey, wallet.walletName);
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'email_passwordless');
    window.location.hash = 'nonce=test-nonce&loginParams=%7B%7D';

    await wallet.initClient();

    expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBe('email_passwordless');
    expect(client.init).not.toHaveBeenCalled();
    expect(client.connectTo).not.toHaveBeenCalled();
  });

  test.each([
    { sessionId: 'test-session', error: 'access_denied' },
    { nonce: 'test-nonce', loginParams: '{}', error: 'access_denied' },
  ])('does not connect a rejected callback: %j', async callback => {
    const wallet = makeWallet();
    const connect = spyOn(wallet, 'connect').mockResolvedValue(undefined);
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
    window.location.hash = new URLSearchParams({
      b64Params: Buffer.from(JSON.stringify(callback)).toString('base64'),
    }).toString();

    await wallet.initClient();

    expect(connect).not.toHaveBeenCalled();
    expect(client.init).not.toHaveBeenCalled();
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
  });

  test('does not restart OAuth when the SDK cannot restore a redirect callback', async () => {
    const wallet = makeWallet();
    const connect = spyOn(wallet, 'connect').mockResolvedValue(undefined);
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
    window.location.hash = 'nonce=test-nonce&loginParams=%7B%7D';

    await wallet.initClient();

    expect(client.init).toHaveBeenCalledTimes(1);
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
  });

  test('does not start a new login while disconnecting an expired session', async () => {
    const result = await connectClientAndProvider(true, options, { dontAttemptLogin: true });

    expect(result.provider).toBeNull();
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
  });

  test.each(['email_passwordless', 'sms_passwordless'] as const)(
    'forwards the login hint for %s',
    async loginProvider => {
      await connectClientAndProvider(false, {
        ...options,
        loginProvider,
        getLoginHint: () => 'existing-login-hint',
      });

      expect(client.connectTo).toHaveBeenCalledWith(WALLET_CONNECTORS.AUTH, {
        authConnection: loginProvider,
        loginHint: 'existing-login-hint',
      });
    }
  );

  test('reports a login that never completes instead of returning a missing provider', async () => {
    const timer = useClock();
    client.connectTo.mockResolvedValueOnce(null);
    const result = connectClientAndProvider(false, options).catch(error => error);
    await flush();
    timer.tick(120000);
    expect((await result).message).toContain('Login timed out');
    expect(timer.countTimers()).toBe(0);
  });

  test('propagates login failures', async () => {
    const error = new Error('Login cancelled');
    client.connectTo.mockRejectedValueOnce(error);

    await expect(connectClientAndProvider(false, options)).rejects.toBe(error);
  });

  test('clears the pending redirect after a login failure', async () => {
    client.connectTo.mockRejectedValueOnce(new Error('Login cancelled'));

    await expect(connectClientAndProvider(true, options)).rejects.toThrow('Login cancelled');

    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
  });

  test.each([
    { isMobile: true, forceType: undefined, uxMode: UX_MODE.REDIRECT },
    { isMobile: false, forceType: 'redirect' as const, uxMode: UX_MODE.REDIRECT },
    { isMobile: true, forceType: 'popup' as const, uxMode: UX_MODE.POPUP },
  ])('honors the login mode: %j', async ({ isMobile, forceType, uxMode }) => {
    client.init.mockImplementationOnce(async () => {
      expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
    });

    await connectClientAndProvider(isMobile, { ...options, forceType });

    expect(createClient).toHaveBeenCalledWith({
      ...options.client,
      uiConfig: { appName: 'Manifest Wallet', uxMode },
    });
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
  });
});
