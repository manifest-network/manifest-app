import { web3AuthWalletInfo } from '@cosmos-kit/web3auth/esm/extension/registry';
import FakeTimers from '@sinonjs/fake-timers';
import { AuthSessionManager } from '@toruslabs/session-manager';
import { Auth, UX_MODE } from '@web3auth/auth';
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
  WalletInitializationError,
  WalletLoginError,
  Web3AuthNoModal,
  authConnector,
} from '@web3auth/no-modal';
import WsEmbed from '@web3auth/ws-embed';
import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test';

import { Web3AuthClient } from '@/lib/web3auth/client';
import {
  Attempt,
  SessionCoordinator,
  UnsettledSessionError,
  withTimeout,
} from '@/lib/web3auth/operation';
import {
  loginBrowserSession as consumeLogin,
  restoreBrowserSession as consumeRestore,
  logoutBrowserSession,
  logoutKey,
} from '@/lib/web3auth/sdk';
import { LoginCancelledError, loginRequest } from '@/lib/web3auth/types';
import { Web3AuthWallet } from '@/lib/web3auth/wallet';
import { clearAllMocks, mockModule } from '@/tests/mock';

const snapshot = async (session: import('@/lib/web3auth/sdk').AuthorizedSession) => ({
  provider: session.provider,
  userInfo: session.userInfo,
});
const loginBrowserSession = (
  mobile: boolean,
  options: import('@/lib/web3auth/types').Web3AuthClientOptions,
  request: import('@/lib/web3auth/types').LoginRequest,
  attempt: Attempt,
  prompt?: import('@/lib/web3auth/types').PopupPrompt
) => consumeLogin(mobile, options, request, attempt, snapshot, prompt);
const restoreBrowserSession = async (
  mobile: boolean,
  options: import('@/lib/web3auth/types').Web3AuthClientOptions,
  attempt: Attempt
) => {
  const result = await consumeRestore(mobile, options, attempt, snapshot);
  return result.kind !== 'present'
    ? { kind: 'absent' as const }
    : { kind: 'present' as const, session: result.value };
};

// Use the installed SDK's connector, provider, event forwarding and logout.
// Replace remote authentication and /v1/user with controlled session responses.
class SessionSDK extends Web3AuthNoModal {
  readonly auth: AuthConnectorType;
  readonly remoteLogout = jest.fn(async () => {
    Object.assign(this.auth.authInstance!, { sessionId: '', privKey: '' });
  });
  readonly connectedEvent = Promise.withResolvers<void>();
  readonly userResponse = Promise.withResolvers<[]>();
  connectionTask?: Promise<unknown>;

  constructor(
    connectOnly = false,
    chainNamespace: (typeof CHAIN_NAMESPACES)[keyof typeof CHAIN_NAMESPACES] = CHAIN_NAMESPACES.OTHER,
    redirect = false
  ) {
    const chain = {
      chainNamespace,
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
        uiConfig: { uxMode: redirect ? UX_MODE.REDIRECT : UX_MODE.POPUP },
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
      projectConfig: {
        embeddedWalletAuth: [
          { authConnection: 'google', authConnectionId: 'test-google', isDefault: true },
        ],
      } as unknown as ProjectConfig,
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
      cleanup: jest.fn(async () => {}),
    } as unknown as Auth;
    this.auth.privateKeyProvider = new CommonPrivateKeyProvider({
      config: { chain, chains: [chain] },
    });
    spyOn(this.auth, 'getLinkedAccounts').mockImplementation(() => this.userResponse.promise);
    this.on(CONNECTOR_EVENTS.CONNECTED, () => this.connectedEvent.resolve());
  }

  announceAuth() {
    this.connectors = [this.auth];
    this.emit(CONNECTOR_EVENTS.CONNECTORS_UPDATED, { connectors: this.connectors });
  }

  async initWithSwallowedConnectorError() {
    await this.setupCommonJRPCProvider();
    this.announceAuth();
    await this.setupConnector(this.auth);
    // no-modal.init emits READY even when setupConnector swallowed init failure.
    if (this.status === CONNECTOR_STATUS.NOT_READY) {
      this.status = CONNECTOR_STATUS.READY;
      this.emit(CONNECTOR_EVENTS.READY);
    }
  }

  async initExpiredSession() {
    await this.setupCommonJRPCProvider();
    this.connectors = [this.auth];
    this.emit(CONNECTOR_EVENTS.CONNECTORS_UPDATED, { connectors: this.connectors });
    this.subscribeToConnectorEvents(this.auth);
    // Exercise the installed AuthConnector.init, including the cached-connector
    // path that discovers no Auth session and emits REHYDRATION_ERROR.
    await this.auth.init({ chainId: '0x1', autoConnect: true, getAuthTokenInfo: false });
  }

  async initDetachedSession() {
    await this.setupCommonJRPCProvider();
    this.connectors = [this.auth];
    this.emit(CONNECTOR_EVENTS.CONNECTORS_UPDATED, { connectors: this.connectors });
    this.subscribeToConnectorEvents(this.auth);
    this.status = CONNECTOR_STATUS.READY;
    this.auth.status = CONNECTOR_STATUS.READY;
  }

  override async init() {
    await this.setupCommonJRPCProvider();
    this.connectors = [this.auth];
    this.emit(CONNECTOR_EVENTS.CONNECTORS_UPDATED, { connectors: this.connectors });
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
  localStorage.removeItem('cosmos-kit@2:core//current-wallet');
  localStorage.removeItem(
    logoutKey({
      loginProvider: 'google',
      client: { clientId: 'test-client', web3AuthNetwork: WEB3AUTH_NETWORK.SAPPHIRE_DEVNET },
      promptSign: async () => true,
    })
  );
});

describe('installed Web3Auth v11 session lifecycle', () => {
  test('a deadline preserves the real consumed redirect callback until late iframe success is saved', async () => {
    const settings = (
      window as unknown as { happyDOM: { settings: { disableIframePageLoading: boolean } } }
    ).happyDOM.settings;
    const iframeLoading = settings.disableIframePageLoading;
    settings.disableIframePageLoading = true;
    // happy-dom reports disabled navigation; remote documents are simulated below.
    spyOn(console, 'error').mockImplementation(() => {});
    const url = window.location.href;
    window.location.href =
      'https://wallet.test/?b64Params=' +
      Buffer.from(
        JSON.stringify({
          nonce: 'callback-nonce',
          loginParams: JSON.stringify({ authConnection: 'google' }),
        })
      ).toString('base64url');
    const clock = FakeTimers.install({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const flush = async () => {
      for (let i = 0; i < 100; i++) await Promise.resolve();
    };
    const authClasses = new Set([Auth, require('@web3auth/auth').Auth as typeof Auth]);
    // Only replace the remote token-refresh response. Auth.init, AuthProvider,
    // URL consumption, iframe messages and token storage are the installed SDK.
    for (const AuthClass of authClasses)
      spyOn(AuthClass.prototype, 'refreshSession').mockImplementation(async function (this: Auth) {
        Object.assign(this.state, {
          sessionId: await this.authSessionManager.getSessionId(),
          privKey: '01'.repeat(32),
          userInfo: { authConnection: 'google', userId: 'late-user' },
        });
      });
    const sdk = new SessionSDK(true, CHAIN_NAMESPACES.OTHER, true);
    sdk.userResponse.resolve([]);
    spyOn(sdk, 'init').mockImplementation(() => sdk.initWithSwallowedConnectorError());
    const cleanup = spyOn(sdk, 'cleanup');
    const create = jest.fn(() => sdk);
    mockModule('@web3auth/modal', () => ({ Web3Auth: create }));
    const options = {
      loginProvider: 'google' as const,
      client: sdk.coreOptions,
      promptSign: async () => true,
    };
    const coordinator = new SessionCoordinator();
    const owner = { dispose() {} };
    const restore = coordinator
      .prepare(owner, 'restore', new Attempt(), attempt =>
        consumeRestore(false, options, attempt, async () => {
          throw new Error('Late authorization must not be published');
        })
      )
      .catch(error => error as Error);
    try {
      await flush();
      const iframe = document.querySelector<HTMLIFrameElement>('iframe[id^="auth-iframe-"]')!;
      expect(iframe).not.toBeNull();
      // The iframe's remote document is simulated, not fetched by happy-dom.
      Object.defineProperty(iframe, 'contentWindow', {
        configurable: true,
        value: { postMessage: jest.fn() },
      });
      expect(window.location.search).toBe('');
      const iframeURL = new URL(iframe.src);
      const nonce = new URLSearchParams(iframeURL.hash.slice(1)).get('nonce');
      const message = (type: string, data?: unknown) =>
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: iframeURL.origin,
            data: { type, nonce, data },
          })
        );
      message('setup_complete');
      await flush();
      clock.tick(60000);
      const error = await restore;
      expect(error).toBeInstanceOf(UnsettledSessionError);
      expect(cleanup).not.toHaveBeenCalled();
      expect(iframe.isConnected).toBe(true);
      const competing = jest.fn(async () => {});
      await expect(
        coordinator.prepare({ dispose() {} }, 'login', new Attempt(), competing)
      ).rejects.toThrow('Sign-in is still preparing');
      expect(competing).not.toHaveBeenCalled();
      message('login_success', {
        sessionId: 'a1'.repeat(32),
        accessToken: 'access',
        refreshToken: 'refresh',
        idToken: 'id',
      });
      await flush();
      if (!(error instanceof UnsettledSessionError)) throw error;
      clock.uninstall();
      await withTimeout(error.settled, 1000, 'Late callback did not settle');
      await flush();
      expect(sdk.auth.authInstance?.sessionId).toBe('0x' + 'a1'.repeat(32));
      expect(await sdk.auth.authInstance!.authSessionManager.getSessionId()).toBe(
        '0x' + 'a1'.repeat(32)
      );
      expect(iframe.isConnected).toBe(false);
      expect(cleanup).toHaveBeenCalled();
      await coordinator.prepare(owner, 'restore', new Attempt(), competing);
      expect(competing).toHaveBeenCalledTimes(1);
    } finally {
      clock.uninstall();
      settings.disableIframePageLoading = iframeLoading;
      window.location.href = url;
      await sdk.cleanup();
      // Isolate the real storage adapter from subsequent SDK tests.
      await sdk.auth.authInstance?.authSessionManager.clearSessionData();
    }
  });

  test('real wallet iframe cleanup removes an iframe already waiting for readiness', async () => {
    const settings = (
      window as unknown as { happyDOM: { settings: { disableIframePageLoading: boolean } } }
    ).happyDOM.settings;
    const iframeLoading = settings.disableIframePageLoading;
    settings.disableIframePageLoading = true;
    spyOn(console, 'error').mockImplementation(() => {});
    const icon = document.createElement('link');
    icon.rel = 'icon';
    icon.href = 'https://wallet.test/deferred-icon.png';
    document.head.appendChild(icon);
    let pendingImage: HTMLImageElement | undefined;
    const create = document.createElement.bind(document);
    spyOn(document, 'createElement').mockImplementation(
      (...args: Parameters<typeof document.createElement>) => {
        const element = create(...args);
        if (args[0] === 'img') pendingImage = element as HTMLImageElement;
        return element;
      }
    );
    const sdk = new SessionSDK(true, CHAIN_NAMESPACES.EIP155);
    const authClasses = new Set([Auth, require('@web3auth/auth').Auth as typeof Auth]);
    for (const AuthClass of authClasses)
      spyOn(AuthClass.prototype, 'init').mockResolvedValue(undefined);
    // Preserve real WsEmbed, including its metadata wait and message listener.
    mockModule('@web3auth/ws-embed', () => ({ default: WsEmbed }));
    spyOn(sdk, 'init').mockImplementation(() => sdk.initWithSwallowedConnectorError());
    const cleanup = spyOn(sdk, 'cleanup');
    const held = Promise.withResolvers<void>();
    // Hold SDK readiness while the actual connector creates its iframe resources.
    spyOn(sdk, 'init').mockImplementation(async () => {
      await sdk.initWithSwallowedConnectorError();
      await held.promise;
    });
    mockModule('@web3auth/modal', () => ({ Web3Auth: jest.fn(() => sdk) }));
    const options = {
      loginProvider: 'google' as const,
      client: sdk.coreOptions,
      promptSign: async () => true,
    };
    const restore = restoreBrowserSession(false, options, new Attempt());
    const flush = async () => {
      for (let i = 0; i < 100; i++) await Promise.resolve();
    };
    try {
      await flush();
      expect(pendingImage).toBeDefined();
      pendingImage!.dispatchEvent(new Event('load'));
      await flush();
      expect(document.querySelector('iframe[id^="walletIframe-"]')).not.toBeNull();
      held.resolve();
      expect(await restore).toEqual({ kind: 'absent' });
      await flush();
      expect(cleanup).toHaveBeenCalled();
      await flush();
      expect(document.querySelector('iframe[id^="walletIframe-"]')).toBeNull();
      expect(sdk.auth.wsEmbed?.isInitialized).toBe(false);
    } finally {
      held.resolve();
      pendingImage?.dispatchEvent(new Event('load'));
      icon.remove();
      await sdk.cleanup();
      settings.disableIframePageLoading = iframeLoading;
    }
  });

  test('a real Auth object that failed before reading storage cannot prove remote sign-out', async () => {
    const originalURL = window.location.href;
    window.location.href = 'https://wallet.test/?error=access_denied';
    const storage = new AuthSessionManager({ storageKeyPrefix: 'auth_store' });
    const saved: `0x${string}` = `0x${'ab'.repeat(32)}`;
    await storage.setTokens({
      sessionId: saved,
      accessToken: 'access',
      refreshToken: 'refresh',
      idToken: 'id',
    });
    const sdk = new SessionSDK(true);
    spyOn(sdk, 'init').mockImplementation(() => sdk.initWithSwallowedConnectorError());
    const authClasses = new Set([Auth, require('@web3auth/auth').Auth as typeof Auth]);
    const logouts = [...authClasses].map(AuthClass => spyOn(AuthClass.prototype, 'logout'));
    mockModule('@web3auth/modal', () => ({ Web3Auth: jest.fn(() => sdk) }));
    try {
      await expect(
        logoutBrowserSession(
          false,
          { loginProvider: 'google', client: sdk.coreOptions, promptSign: async () => true },
          new Attempt()
        )
      ).rejects.toThrow('Unable to initialize sign-in');
      expect(sdk.auth.authInstance?.constructor.name).toBe('Auth');
      expect(sdk.auth.authInstance?.sessionId).toBe('');
      expect(await sdk.auth.authInstance!.authSessionManager.getSessionId()).toBe(saved);
      for (const logout of logouts) expect(logout).not.toHaveBeenCalled();
    } finally {
      window.location.href = originalURL;
      await storage.clearSessionData();
      await sdk.cleanup();
    }
  });

  test('the real connector popup-close error becomes an app cancellation', async () => {
    const sdk = new SessionSDK(true);
    spyOn(sdk, 'init').mockImplementation(() => sdk.initDetachedSession());
    mockModule('@web3auth/modal', () => ({ Web3Auth: jest.fn(() => sdk) }));
    spyOn(
      sdk.auth as unknown as { connectWithSocialLogin: () => Promise<void> },
      'connectWithSocialLogin'
    ).mockRejectedValue(WalletLoginError.popupClosed());
    const connect = sdk.auth.connect.bind(sdk.auth);
    spyOn(sdk.auth, 'connect').mockImplementation(params => {
      const task = connect(params);
      void task.catch(() => {}); // SDK discards this duplicate rejection.
      return task;
    });
    spyOn(console, 'error').mockImplementation(() => {});
    const result = loginBrowserSession(
      false,
      { loginProvider: 'google', client: sdk.coreOptions, promptSign: async () => true },
      loginRequest('google'),
      new Attempt()
    );
    await expect(result).rejects.toBeInstanceOf(LoginCancelledError);
    expect(sdk.connected).toBe(false);
  });

  test('another connector cannot declare an announced but not yet started Auth connector ready', async () => {
    const sdk = new SessionSDK(true);
    const authClasses = new Set([Auth, require('@web3auth/auth').Auth as typeof Auth]);
    for (const AuthClass of authClasses)
      spyOn(AuthClass.prototype, 'init').mockResolvedValue(undefined);
    spyOn(sdk, 'init').mockImplementation(async () => {
      sdk.announceAuth();
      sdk.status = CONNECTOR_STATUS.READY;
      sdk.emit(CONNECTOR_EVENTS.READY);
    });
    mockModule('@web3auth/modal', () => ({ Web3Auth: jest.fn(() => sdk) }));
    let settled = false;
    const restore = restoreBrowserSession(
      false,
      { loginProvider: 'google', client: sdk.coreOptions, promptSign: async () => true },
      new Attempt()
    ).finally(() => {
      settled = true;
    });
    void restore.catch(() => {});
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(settled).toBe(false);
    await sdk.initWithSwallowedConnectorError();
    expect(await withTimeout(restore, 1000, 'Restore did not settle')).toEqual({ kind: 'absent' });
  });

  test('SDK READY after a swallowed real Auth init error cannot start an EIP155 login', async () => {
    spyOn(console, 'error').mockImplementation(() => {});
    const originalURL = window.location.href;
    window.location.href = 'https://wallet.test/?error=access_denied';
    // Keep real Auth initialization and connector routing; stub only the wallet
    // services iframe, which is irrelevant to the failed redirect callback.
    mockModule('@web3auth/ws-embed', () => ({
      default: class {
        async init() {}
      },
    }));
    const sdk = new SessionSDK(true, CHAIN_NAMESPACES.EIP155);
    spyOn(sdk, 'init').mockImplementation(() => sdk.initWithSwallowedConnectorError());
    const connect = spyOn(sdk, 'connectTo');
    mockModule('@web3auth/modal', () => ({ Web3Auth: jest.fn(() => sdk) }));
    try {
      await expect(
        loginBrowserSession(
          false,
          {
            loginProvider: 'google',
            client: sdk.coreOptions,
            promptSign: async () => true,
          },
          loginRequest('google'),
          new Attempt()
        )
      ).rejects.toThrow('Unable to initialize sign-in');
      expect(sdk.status).toBe(CONNECTOR_STATUS.READY);
      expect(sdk.auth.status).toBe(CONNECTOR_STATUS.NOT_READY);
      expect(sdk.auth.authInstance?.constructor.name).toBe('Auth');
      expect(connect).not.toHaveBeenCalled();
    } finally {
      window.location.href = originalURL;
    }
  });

  test.each(['healthy', 'failed', 'cancelled', 'external-error'] as const)(
    'an early SDK READY with %s Auth init preserves ownership and releases its iframe',
    async outcome => {
      const initialization = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const authClasses = new Set([Auth, require('@web3auth/auth').Auth as typeof Auth]);
      for (const AuthClass of authClasses)
        spyOn(AuthClass.prototype, 'init').mockImplementation(() => initialization.promise);
      const iframe = document.createElement('iframe');
      const clear = jest.fn(() => iframe.remove());
      mockModule('@web3auth/ws-embed', () => ({
        default: class {
          async init() {
            document.body.appendChild(iframe);
            entered.resolve();
          }
          clearInit = clear;
        },
      }));
      spyOn(console, 'error').mockImplementation(() => {});
      const sdk = new SessionSDK(true, CHAIN_NAMESPACES.EIP155);
      let setup: Promise<void> | undefined;
      spyOn(sdk, 'init').mockImplementation(async () => {
        // Keep real connector setup while reproducing another connector's early
        // READY event. Auth's own initialization is still awaiting the iframe.
        setup = sdk.initWithSwallowedConnectorError();
        await entered.promise;
        sdk.status = CONNECTOR_STATUS.READY;
        sdk.emit(CONNECTOR_EVENTS.READY);
      });
      mockModule('@web3auth/modal', () => ({ Web3Auth: jest.fn(() => sdk) }));
      const attempt = new Attempt();
      let settled = false;
      const result = restoreBrowserSession(
        false,
        { loginProvider: 'google', client: sdk.coreOptions, promptSign: async () => true },
        attempt
      ).then(
        value => {
          settled = true;
          return value;
        },
        error => {
          settled = true;
          return error as Error;
        }
      );
      try {
        await withTimeout(entered.promise, 1000, 'Auth init never started');
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(settled).toBe(false);
        expect(iframe.isConnected).toBe(true);
        if (outcome === 'cancelled') {
          attempt.cancel();
          expect(((await result) as Error).message).toContain('previous sign-in is still closing');
          initialization.resolve();
        } else if (outcome === 'failed') initialization.reject(new Error('Auth unavailable'));
        else if (outcome === 'external-error') {
          sdk.emit(
            CONNECTOR_EVENTS.ERRORED,
            new WalletInitializationError(5003, 'Another connector failed'),
            'no-modal'
          );
          for (let i = 0; i < 20; i++) await Promise.resolve();
          expect(settled).toBe(false);
          expect(iframe.isConnected).toBe(true);
          initialization.resolve();
        } else initialization.resolve();
        const restored = await withTimeout(result, 1000, 'Restore did not settle');
        if (outcome === 'healthy') expect(restored).toEqual({ kind: 'absent' });
        else expect(restored).toBeInstanceOf(Error);
        await setup;
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(clear).toHaveBeenCalled();
        expect(iframe.isConnected).toBe(false);
      } finally {
        initialization.resolve();
        await setup;
        iframe.remove();
      }
    }
  );

  test('repeatedly blocked popups retry the real connector on the same SDK after each Continue', async () => {
    const activation = Object.getOwnPropertyDescriptor(navigator, 'userActivation');
    Object.defineProperty(navigator, 'userActivation', {
      configurable: true,
      value: { isActive: true },
    });
    const sdk = new SessionSDK(true);
    sdk.userResponse.resolve([]);
    spyOn(sdk, 'init').mockImplementation(() => sdk.initDetachedSession());
    const create = jest.fn(() => sdk);
    mockModule('@web3auth/modal', () => ({ Web3Auth: create }));
    const oauth = spyOn(
      sdk.auth as unknown as { connectWithSocialLogin: () => Promise<void> },
      'connectWithSocialLogin'
    )
      .mockRejectedValueOnce(new Error('popup window is blocked'))
      .mockRejectedValueOnce(new Error('popup window is blocked again'))
      .mockImplementation(async () => {
        Object.assign(sdk.auth.authInstance!, {
          sessionId: 'fresh-session',
          privKey: '02'.repeat(32),
        });
      });
    // v11 connectTo ignores connector.connect's returned rejection even though
    // its ERRORED event correctly rejects the public call. Observe that duplicate
    // promise so Bun does not treat upstream's unhandled rejection as test failure;
    // return the original promise and retain all real connector/event behavior.
    const connect = sdk.auth.connect.bind(sdk.auth);
    spyOn(sdk.auth, 'connect').mockImplementation(params => {
      const task = connect(params);
      void task.catch(() => {});
      return task;
    });
    spyOn(console, 'error').mockImplementation(() => {});
    const prompts = [Promise.withResolvers<() => void>(), Promise.withResolvers<() => void>()];
    const reasons: string[] = [];
    try {
      const login = loginBrowserSession(
        false,
        {
          loginProvider: 'google',
          client: sdk.coreOptions,
          promptSign: async () => true,
        },
        loginRequest('google'),
        new Attempt(),
        (resume, reason) => {
          prompts[reasons.length].resolve(resume);
          reasons.push(reason);
          return () => {};
        }
      );
      for (const [i, prompted] of prompts.entries()) {
        const resume = await withTimeout(prompted.promise, 1000, 'Missing popup retry');
        expect(sdk.auth.status).toBe(CONNECTOR_STATUS.READY);
        expect(oauth).toHaveBeenCalledTimes(i + 1);
        resume();
      }
      const session = await login;
      expect<unknown>(session.provider).toBe(sdk.connection?.ethereumProvider);
      expect(create).toHaveBeenCalledTimes(1);
      expect(oauth).toHaveBeenCalledTimes(3);
      expect(reasons).toEqual(['popup-blocked', 'popup-blocked']);
    } finally {
      if (activation) Object.defineProperty(navigator, 'userActivation', activation);
      else Reflect.deleteProperty(navigator, 'userActivation');
    }
  });

  test('a real disconnected connector retains Auth authority until Auth.logout clears it', async () => {
    const sdk = new SessionSDK(true);
    spyOn(sdk, 'init').mockImplementation(() => sdk.initDetachedSession());
    mockModule('@web3auth/modal', () => ({ Web3Auth: jest.fn(() => sdk) }));
    const options = {
      loginProvider: 'google' as const,
      client: sdk.coreOptions,
      promptSign: async () => true,
    };
    await expect(restoreBrowserSession(false, options, new Attempt())).rejects.toThrow(
      'Unable to restore'
    );
    await expect(sdk.logout({ cleanup: true })).rejects.toThrow();
    expect(sdk.auth.authInstance?.sessionId).toBe('test-session');
    await logoutBrowserSession(false, options, new Attempt());
    expect(sdk.remoteLogout).toHaveBeenCalledTimes(1);
    expect(sdk.auth.authInstance?.sessionId).toBe('');
    expect(await restoreBrowserSession(false, options, new Attempt())).toEqual({ kind: 'absent' });
  });

  test('a real connector reaches OAuth after the adapter clears a detached Auth session', async () => {
    const sdk = new SessionSDK(true);
    sdk.userResponse.resolve([]);
    spyOn(sdk, 'init').mockImplementation(() => sdk.initDetachedSession());
    mockModule('@web3auth/modal', () => ({ Web3Auth: jest.fn(() => sdk) }));
    // Intercept only the remote OAuth boundary; use real connectTo/connector
    // routing to prove it does not reuse the old private key/session.
    const oauth = spyOn(
      sdk.auth as unknown as { connectWithSocialLogin: () => Promise<void> },
      'connectWithSocialLogin'
    ).mockImplementation(async () => {
      Object.assign(sdk.auth.authInstance!, {
        sessionId: 'fresh-session',
        privKey: '02'.repeat(32),
      });
    });
    const session = await loginBrowserSession(
      false,
      { loginProvider: 'google', client: sdk.coreOptions, promptSign: async () => true },
      loginRequest('google'),
      new Attempt()
    );
    expect(session.userInfo.authConnection).toBe('google');
    expect(sdk.auth.authInstance?.sessionId).toBe('fresh-session');
    expect(sdk.remoteLogout).toHaveBeenCalledTimes(1);
    expect(oauth).toHaveBeenCalledTimes(1);
  });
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

  test('classifies the real cached-auth rehydration failure as an absent session on the first load', async () => {
    // Keep the actual Auth object and connector path; stub the remote iframe
    // initialization so this fixture has no session and makes no network calls.
    // Bun may load both conditional exports when the wider suite also uses
    // require() through mockModule. Stub both copies of the same SDK boundary.
    const authClasses = new Set([Auth, require('@web3auth/auth').Auth as typeof Auth]);
    const initialization = [...authClasses].map(AuthClass =>
      spyOn(AuthClass.prototype, 'init').mockResolvedValue(undefined)
    );
    const sdk = new SessionSDK(true);
    spyOn(sdk, 'init').mockImplementation(() => sdk.initExpiredSession());
    const rehydrationError = jest.fn();
    sdk.on(CONNECTOR_EVENTS.REHYDRATION_ERROR, rehydrationError);
    mockModule('@web3auth/modal', () => ({ Web3Auth: jest.fn(() => sdk) }));
    const wallet = new Web3AuthWallet(
      {
        ...web3AuthWalletInfo,
        name: 'web3auth_google',
        options: { loginProvider: 'google', client: sdk.coreOptions, promptSign: async () => true },
      },
      new SessionCoordinator()
    );
    wallet.setChains([]);
    wallet.setEnv({ device: 'desktop' });
    localStorage.setItem('cosmos-kit@2:core//current-wallet', wallet.walletName);
    await wallet.initClient();
    expect(await wallet.restore()).toBe(false);
    expect(initialization.some(init => init.mock.calls.length === 1)).toBe(true);
    expect(rehydrationError).toHaveBeenCalledTimes(1);
    expect(sdk.status).toBe(CONNECTOR_STATUS.READY);
    expect(localStorage.getItem('cosmos-kit@2:core//current-wallet')).toBeNull();
    expect(wallet.message).toContain('expired');
  });

  test.each([false, true])(
    'adapter logout respects the real SDK mode (connectOnly=%s)',
    async connectOnly => {
      const sdk = new SessionSDK(connectOnly);
      mockModule('@web3auth/modal', () => ({ Web3Auth: jest.fn(() => sdk) }));
      const adapter = new Web3AuthClient(
        { device: 'mobile' },
        { loginProvider: 'google', client: sdk.coreOptions, promptSign: async () => true },
        () => undefined,
        new SessionCoordinator()
      );
      const logout = adapter.disconnect();
      await sdk.connectedEvent.promise;

      if (!connectOnly) {
        expect(sdk.auth.status).toBe(CONNECTOR_STATUS.AUTHORIZING);
        expect(sdk.remoteLogout).not.toHaveBeenCalled();
        sdk.userResponse.resolve([]);
      }
      await logout;
      expect(adapter.logoutResult.kind).toBe('disconnected');
      expect(sdk.remoteLogout).toHaveBeenCalledTimes(1);
      expect(sdk.auth.status).toBe(CONNECTOR_STATUS.READY);
      expect(sdk.auth.authInstance?.sessionId).toBe('');
      expect(sdk.auth.authInstance?.cleanup).toHaveBeenCalled();
    }
  );
});
