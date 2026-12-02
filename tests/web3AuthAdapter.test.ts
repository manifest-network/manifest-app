import type { Web3AuthClientOptions } from '@cosmos-kit/web3auth';
import {
  WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY,
  connectClientAndProvider,
} from '@cosmos-kit/web3auth/esm/extension/utils.js';
import {
  CONNECTOR_STATUS,
  type Connection,
  UX_MODE,
  WALLET_CONNECTORS,
  WEB3AUTH_NETWORK,
} from '@web3auth/modal';
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';

import { clearAllMocks, mockModule } from '@/tests';

describe('Cosmos Kit Web3Auth v11 adapter', () => {
  const ethereumProvider = { request: jest.fn().mockResolvedValue('test-private-key') };
  const connection = { ethereumProvider } as unknown as Connection;
  const client = {
    connected: false,
    status: CONNECTOR_STATUS.READY as string,
    connection: null as Connection | null,
    init: jest.fn().mockResolvedValue(undefined),
    connectTo: jest.fn(async () => {
      client.connected = true;
      client.status = CONNECTOR_STATUS.CONNECTED;
      client.connection = connection;
      return connection as Connection | null;
    }),
    // v11 no longer exposes a readable provider on the client.
    get provider(): never {
      throw new Error('The v10 provider getter must not be used');
    },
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
    mockModule('@web3auth/modal', () => ({ Web3Auth: createClient }));
  });

  afterEach(() => {
    clearAllMocks();
    localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
  });

  test('extracts the Cosmos signing provider from a fresh v11 connection', async () => {
    const result = await connectClientAndProvider(false, options);

    expect<unknown>(result.client).toBe(client);
    expect<unknown>(result.provider).toBe(ethereumProvider);
    await expect(result.provider?.request({ method: 'private_key' })).resolves.toBe(
      'test-private-key'
    );
    expect(client.connectTo).toHaveBeenCalledWith(WALLET_CONNECTORS.AUTH, {
      authConnection: 'google',
      loginHint: undefined,
    });
    expect(createClient).toHaveBeenCalledWith({
      ...options.client,
      uiConfig: { appName: 'Manifest Wallet', uxMode: UX_MODE.POPUP },
    });
  });

  test.each([false, true])(
    'uses a restored connection without prompting for login (dontAttemptLogin=%s)',
    async dontAttemptLogin => {
      client.init.mockImplementationOnce(async () => {
        client.connected = true;
        client.status = CONNECTOR_STATUS.CONNECTED;
        client.connection = connection;
      });

      const result = await connectClientAndProvider(false, options, { dontAttemptLogin });

      expect<unknown>(result.provider).toBe(ethereumProvider);
      expect(client.connectTo).not.toHaveBeenCalled();
    }
  );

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

  test.each([
    { isMobile: true, forceType: undefined, uxMode: UX_MODE.REDIRECT },
    { isMobile: false, forceType: 'redirect' as const, uxMode: UX_MODE.REDIRECT },
    { isMobile: true, forceType: 'popup' as const, uxMode: UX_MODE.POPUP },
  ])('honors the login mode: %j', async ({ isMobile, forceType, uxMode }) => {
    client.init.mockImplementationOnce(async () => {
      expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBe(
        uxMode === UX_MODE.REDIRECT ? 'google' : null
      );
    });

    await connectClientAndProvider(isMobile, { ...options, forceType });

    expect(createClient).toHaveBeenCalledWith({
      ...options.client,
      uiConfig: { appName: 'Manifest Wallet', uxMode },
    });
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
  });
});
