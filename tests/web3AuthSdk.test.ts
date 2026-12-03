import { Web3AuthClient } from '@cosmos-kit/web3auth/esm/extension/client.js';
import type { Auth } from '@web3auth/auth';
import {
  type AuthConnectorType,
  CHAIN_NAMESPACES,
  CONNECTOR_EVENTS,
  CONNECTOR_INITIAL_AUTHENTICATION_MODE,
  CONNECTOR_STATUS,
  CommonPrivateKeyProvider,
  type ProjectConfig,
  WEB3AUTH_NETWORK,
  WEB3AUTH_STATE_STORAGE_KEY,
  Web3AuthNoModal,
  authConnector,
} from '@web3auth/no-modal';
import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test';

import { clearAllMocks, mockModule } from '@/tests/mock';

// Use the installed SDK's connector, provider, event forwarding and logout.
// Replace remote authentication and /v1/user with controlled session responses.
class SessionSDK extends Web3AuthNoModal {
  readonly auth: AuthConnectorType;
  readonly remoteLogout = jest.fn(async () => {});
  readonly connectedEvent = Promise.withResolvers<void>();
  readonly userResponse = Promise.withResolvers<[]>();
  connectionTask?: Promise<unknown>;

  constructor(connectOnly = false) {
    const chain = {
      chainNamespace: CHAIN_NAMESPACES.OTHER,
      chainId: '0x1',
      rpcTarget: 'https://rpc.invalid',
      displayName: 'Test chain',
      ticker: 'TEST',
      tickerName: 'Test',
      decimals: 18,
      blockExplorerUrl: 'https://explorer.invalid',
      logo: 'https://explorer.invalid/logo.svg',
    };
    super(
      {
        clientId: 'test-client',
        web3AuthNetwork: WEB3AUTH_NETWORK.SAPPHIRE_DEVNET,
        disableAnalytics: true,
        initialAuthenticationMode: connectOnly
          ? CONNECTOR_INITIAL_AUTHENTICATION_MODE.CONNECT_ONLY
          : CONNECTOR_INITIAL_AUTHENTICATION_MODE.CONNECT_AND_SIGN,
        chains: [chain],
      },
      { currentChainId: chain.chainId }
    );
    this.auth = authConnector()({
      coreOptions: this.coreOptions,
      analytics: this.analytics,
      projectConfig: { embeddedWalletAuth: [] } as unknown as ProjectConfig,
    }) as AuthConnectorType;
    this.auth.authInstance = {
      privKey: '01'.repeat(32),
      sessionId: 'test-session',
      getUserInfo: async () => ({
        authConnection: 'google',
        userId: 'test-user',
        idToken: 'test-token',
      }),
      authSessionManager: {
        getAccessToken: async () => 'test-access',
        getRefreshToken: async () => 'test-refresh',
      },
      logout: this.remoteLogout,
    } as unknown as Auth;
    this.auth.privateKeyProvider = new CommonPrivateKeyProvider({
      config: { chain, chains: [chain] },
    });
    spyOn(this.auth, 'getLinkedAccounts').mockImplementation(() => this.userResponse.promise);
    this.on(CONNECTOR_EVENTS.CONNECTED, () => this.connectedEvent.resolve());
  }

  override async init() {
    await this.setupCommonJRPCProvider();
    this.connectors = [this.auth];
    this.subscribeToConnectorEvents(this.auth);
    this.auth.status = CONNECTOR_STATUS.READY;
    // Match SDK init's asynchronous connector setup: init resolves before restore.
    this.connectionTask = this.auth.connect({
      chainId: '0x1',
      getAuthTokenInfo:
        this.coreOptions.initialAuthenticationMode !==
        CONNECTOR_INITIAL_AUTHENTICATION_MODE.CONNECT_ONLY,
    });
  }
}

afterEach(() => {
  clearAllMocks();
  jest.restoreAllMocks();
  localStorage.removeItem(WEB3AUTH_STATE_STORAGE_KEY);
});

describe('installed Web3Auth v11 session lifecycle', () => {
  test('reproduces CONNECTED on the SDK while its auth connector is still AUTHORIZING', async () => {
    const sdk = new SessionSDK();
    await sdk.init();
    await sdk.connectedEvent.promise;

    expect(sdk.status).toBe(CONNECTOR_STATUS.CONNECTED);
    expect(sdk.auth.status).toBe(CONNECTOR_STATUS.AUTHORIZING);
    await expect(sdk.logout({ cleanup: true })).rejects.toThrow('Not connected with wallet');
    expect(sdk.remoteLogout).not.toHaveBeenCalled();

    sdk.userResponse.resolve([]);
    await sdk.connectionTask;
    await sdk.logout({ cleanup: true });
    expect(sdk.remoteLogout).toHaveBeenCalledTimes(1);
  });

  test.each([false, true])(
    'adapter logout respects the real SDK mode (connectOnly=%s)',
    async connectOnly => {
      const sdk = new SessionSDK(connectOnly);
      mockModule('@web3auth/modal', () => ({ Web3Auth: jest.fn(() => sdk) }));
      const adapter = new Web3AuthClient(
        { device: 'mobile' },
        { loginProvider: 'google', client: sdk.coreOptions, promptSign: async () => true },
        () => undefined
      );
      const logout = adapter.disconnect();
      await sdk.connectedEvent.promise;

      if (!connectOnly) {
        expect(sdk.auth.status).toBe(CONNECTOR_STATUS.AUTHORIZING);
        expect(sdk.remoteLogout).not.toHaveBeenCalled();
        sdk.userResponse.resolve([]);
      }
      await logout;
      expect(sdk.remoteLogout).toHaveBeenCalledTimes(1);
      expect(sdk.auth.status).toBe(CONNECTOR_STATUS.NOT_READY);
      expect(sdk.auth.authInstance).toBeNull();
    }
  );
});
