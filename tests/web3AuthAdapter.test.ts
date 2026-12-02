import { Logger, WalletManager } from '@cosmos-kit/core';
import type { Web3AuthClientOptions } from '@cosmos-kit/web3auth';
import { Web3AuthClient } from '@cosmos-kit/web3auth/esm/extension/client.js';
import { Web3AuthWallet } from '@cosmos-kit/web3auth/esm/extension/main-wallet.js';
import { web3AuthWalletInfo } from '@cosmos-kit/web3auth/esm/extension/registry.js';
import {
  WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY,
  connectClientAndProvider,
  sendAndListenOnce,
} from '@cosmos-kit/web3auth/esm/extension/utils.js';
import { encrypt, getPublic } from '@toruslabs/eccrypto';
import {
  CONNECTOR_STATUS,
  type Connection,
  UX_MODE,
  WALLET_CONNECTORS,
  WEB3AUTH_NETWORK,
} from '@web3auth/modal';
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';

import { clearAllMocks, defaultChain, mockModule } from '@/tests';

describe('Cosmos Kit Web3Auth v11 adapter', () => {
  const privateKey = '01'.repeat(32);
  const ethereumProvider = { request: jest.fn().mockResolvedValue(privateKey) };
  const currentWalletKey = 'cosmos-kit@2:core//current-wallet';
  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const connection = { ethereumProvider } as unknown as Connection;
  const client = {
    connected: false,
    status: CONNECTOR_STATUS.READY as string,
    connection: null as Connection | null,
    init: jest.fn().mockResolvedValue(undefined),
    connectTo: jest.fn(async () => {
      client.connected = true;
      client.status = CONNECTOR_STATUS.AUTHORIZED;
      client.connection = connection;
      return connection as Connection | null;
    }),
    getUserInfo: jest.fn().mockResolvedValue({ name: 'Test User' }),
    logout: jest.fn().mockResolvedValue(undefined),
    // v11 no longer exposes a readable provider on the client.
    get provider(): never {
      throw new Error('The v10 provider getter must not be used');
    },
  };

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
      value: class {},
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
    jest.clearAllMocks();
    localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
    localStorage.removeItem(currentWalletKey);
    mockModule('@web3auth/modal', () => ({ Web3Auth: createClient }));
  });

  afterEach(() => {
    clearAllMocks();
    jest.restoreAllMocks();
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
      const timer = spyOn(globalThis, 'setTimeout');
      timer.mockImplementation(
        Object.assign(() => {
          throw new Error('Unexpected authentication wait');
        }, setTimeout)
      );

      const result = await connectClientAndProvider(isMobile, options, { dontAttemptLogin });

      expect<unknown>(result.provider).toBe(ethereumProvider);
      expect(client.connectTo).not.toHaveBeenCalled();
      expect(timer).not.toHaveBeenCalled();
    }
  );

  test.each(['email_passwordless', 'sms_passwordless'] as const)(
    'restores %s on a fresh page without an in-memory hint',
    async loginProvider => {
      restoreSession();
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
    const timer = spyOn(globalThis, 'setTimeout');
    timer.mockImplementation(
      Object.assign(() => {
        throw new Error('Unexpected authentication wait');
      }, setTimeout)
    );
    const adapter = new Web3AuthClient({ device: 'mobile' }, options, () => undefined);

    await adapter.disconnect();

    expect(client.logout).toHaveBeenCalledWith({ cleanup: true });
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(timer).not.toHaveBeenCalled();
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

    expect((wallet.client as Web3AuthClient).ready).toBe(true);
    expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
    expect(client.connectTo).not.toHaveBeenCalled();
  });

  test('clears a saved wallet when SDK initialization fails without starting OAuth', async () => {
    const wallet = makeWallet();
    localStorage.setItem(currentWalletKey, wallet.walletName);
    client.init.mockRejectedValueOnce(new Error('Session unavailable'));

    await wallet.initClient();

    expect(localStorage.getItem(currentWalletKey)).toBeNull();
    expect(client.connectTo).not.toHaveBeenCalled();
    expect(wallet.client).toBeInstanceOf(Web3AuthClient);
  });

  test('lets the pending login method consume the callback instead of the previous wallet', async () => {
    const wallet = makeWallet();
    localStorage.setItem(currentWalletKey, wallet.walletName);
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'email_passwordless');
    window.location.hash = 'nonce=test-nonce&loginParams=%7B%7D';

    await wallet.initClient();

    expect(localStorage.getItem(currentWalletKey)).toBeNull();
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBe('email_passwordless');
    expect(client.init).not.toHaveBeenCalled();
    expect(client.connectTo).not.toHaveBeenCalled();
  });

  test.each([
    {},
    { nonce: 'incomplete' },
    { sessionId: 'test-session', error: 'access_denied' },
    { nonce: 'test-nonce', loginParams: '{}', error: 'access_denied' },
  ])('does not connect an incomplete or rejected callback: %j', async callback => {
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

  test('handles a login that returns no connection', async () => {
    client.connectTo.mockResolvedValueOnce(null);

    const result = await connectClientAndProvider(false, options);

    expect(result.provider).toBeNull();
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
