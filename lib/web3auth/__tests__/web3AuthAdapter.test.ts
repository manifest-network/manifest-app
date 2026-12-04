import {
  ChainWalletBase,
  Logger,
  MainWalletBase,
  State,
  WalletManager,
  WalletRepo,
} from '@cosmos-kit/core';
import { ChainProvider, useChain } from '@cosmos-kit/react';
import { web3AuthWalletInfo } from '@cosmos-kit/web3auth/esm/extension/registry.js';
import { hashObject, sendAndListenOnce } from '@cosmos-kit/web3auth/esm/extension/utils.js';
import FakeTimers from '@sinonjs/fake-timers';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { encrypt, getPublic, sign } from '@toruslabs/eccrypto';
import * as eccrypto from '@toruslabs/eccrypto';
import {
  CONNECTOR_EVENTS,
  CONNECTOR_INITIAL_AUTHENTICATION_MODE,
  CONNECTOR_STATUS,
  type Connection,
  UX_MODE,
  WALLET_CONNECTORS,
  WEB3AUTH_NETWORK,
  WalletLoginError,
} from '@web3auth/modal';
import { type Mock, afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { EventEmitter } from 'events';
import { type ComponentProps, createElement, useEffect } from 'react';

import { TailwindModal } from '@/components/react/modal';
import { useWeb3AuthOperation } from '@/components/react/useWeb3AuthOperation';
import { Connecting } from '@/components/react/views/Connecting';
import type { Web3AuthClientOptions } from '@/lib/web3auth';
import { Web3AuthChainWallet, Web3AuthWallet } from '@/lib/web3auth';
import { Web3AuthClient } from '@/lib/web3auth/client';
import {
  Attempt,
  CANCELLATION_WAIT_MS,
  SessionCoordinator,
  withTimeout,
} from '@/lib/web3auth/operation';
import {
  LOGOUT_TIMEOUT_MS,
  WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY,
  loginBrowserSession as consumeLogin,
  restoreBrowserSession as consumeRestore,
  logoutBrowserSession,
  logoutKey,
} from '@/lib/web3auth/sdk';
import { loginRequest } from '@/lib/web3auth/types';
import { clearAllMocks, defaultChain, mockModule, mockRouter } from '@/tests';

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

// Compatibility fixture for the prior provider-level regression matrix. The
// production API has distinct restore/login entry points and typed results.
async function connectClientAndProvider(
  isMobile: boolean,
  options: Web3AuthClientOptions & { getLoginHint?: () => string | undefined },
  mode: { dontAttemptLogin?: boolean } = {}
) {
  const attempt = new Attempt();
  if (mode.dontAttemptLogin) {
    const result = await restoreBrowserSession(isMobile, options, attempt);
    return result.kind === 'absent'
      ? { client: undefined, provider: null }
      : { client: true, provider: result.session.provider };
  }
  const session = await loginBrowserSession(
    isMobile,
    options,
    loginRequest(options.loginProvider, options.getLoginHint?.()),
    attempt
  );
  return { client: true, provider: session.provider };
}

describe('Cosmos Kit Web3Auth v11 adapter', () => {
  const privateKey = '01'.repeat(32);
  const ethereumProvider = { request: jest.fn().mockResolvedValue(privateKey) };
  const currentWalletKey = 'cosmos-kit@2:core//current-wallet';
  const originalURL = window.location.href;
  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const workers: Worker[] = [];
  const connection = { ethereumProvider } as unknown as Connection;
  class SDKClient extends EventEmitter {
    coreOptions: Web3AuthClientOptions['client'] = {
      clientId: 'test',
      web3AuthNetwork: WEB3AUTH_NETWORK.SAPPHIRE_DEVNET,
    };
    getConnector = jest.fn(
      (): {
        status: string;
        authInstance?: { sessionId: string; logout?: () => Promise<void> };
      } | null => ({ status: CONNECTOR_STATUS.READY })
    );
    connected = false;
    status: string = CONNECTOR_STATUS.READY;
    connection: Connection | null = null;
    userInfo = { authConnection: 'google', userId: 'original-user', email: '', name: 'Test User' };
    init = jest.fn(async (_options?: { signal?: AbortSignal }) => {});
    cleanup = jest.fn(async () => {});
    openLogin = jest.fn(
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
    connectTo(connector: string, params: { authConnection: string; loginHint?: string }) {
      this.status = CONNECTOR_STATUS.CONNECTING;
      this.emit(CONNECTOR_EVENTS.CONNECTING);
      return this.openLogin(connector, params).catch(error => {
        this.status = CONNECTOR_STATUS.READY;
        throw error;
      });
    }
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
  const resetOnTest = <T extends (...args: any[]) => any>(mock: Mock<T>) => {
    const implementation = mock.getMockImplementation()!;
    return () => mock.mockReset().mockImplementation(implementation);
  };
  const resetSdkMocks = [
    resetOnTest(client.init),
    resetOnTest(client.cleanup),
    resetOnTest(client.openLogin),
    resetOnTest(client.logout),
    resetOnTest(client.getUserInfo),
  ];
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

  const makeWallet = (
    loginProvider = options.loginProvider,
    coordinator = new SessionCoordinator()
  ) => {
    const wallet = new Web3AuthWallet(
      {
        ...web3AuthWalletInfo,
        name: `web3auth_${loginProvider}`,
        options: { ...options, loginProvider, forceType: 'redirect' },
      },
      coordinator
    );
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
    const transport = jest.fn(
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
        } else if (message.type === 'request_accounts') {
          const payload = {
            id: message.payload.id,
            response: {
              type: 'success' as const,
              accounts: [
                {
                  address: 'test-address',
                  algo: 'secp256k1' as const,
                  pubkey: new Uint8Array(33),
                },
              ],
            },
          };
          await callback({
            type: 'accounts',
            payload,
            signature: await sign(Buffer.from('02'.repeat(32), 'hex'), hashObject(payload)),
          });
        } else {
          throw new Error(`Unexpected worker message: ${message.type}`);
        }
      }
    );
    mockModule('@cosmos-kit/web3auth/esm/extension/utils.js', () => ({
      sendAndListenOnce: transport,
    }));
    return transport;
  };
  const createClient = jest.fn((config: Web3AuthClientOptions['client']) => {
    client.coreOptions = config;
    return client;
  });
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
    window.location.href = 'https://wallet.test/';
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
    resetSdkMocks.forEach(reset => reset());
    ethereumProvider.request.mockReset().mockResolvedValue(privateKey);
    client.getConnector.mockReset().mockReturnValue({ status: CONNECTOR_STATUS.READY });
    localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
    localStorage.removeItem(currentWalletKey);
    localStorage.removeItem(logoutKey(options));
    mockModule('@web3auth/modal', () => ({ Web3Auth: createClient }));
  });

  afterEach(() => {
    cleanup();
    clearAllMocks();
    jest.restoreAllMocks();
    for (const worker of workers.splice(0)) worker.terminate();
    clock?.uninstall();
    clock = undefined;
    localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
    localStorage.removeItem(currentWalletKey);
    localStorage.removeItem(logoutKey(options));
    localStorage.removeItem('cosmos-kit@2:core//accounts');
    window.location.href = originalURL;
    if (originalWorker) {
      Object.defineProperty(globalThis, 'Worker', originalWorker);
    } else {
      Reflect.deleteProperty(globalThis, 'Worker');
    }
  });

  const makeChainWallet = async (
    provider = options.loginProvider,
    coordinator = new SessionCoordinator()
  ) => {
    const wallet = makeWallet(provider, coordinator);
    wallet.setChains([
      {
        name: defaultChain.chain_name,
        chain: defaultChain,
        assetList: { chain_name: defaultChain.chain_name, assets: [] },
      },
    ]);
    const chain = wallet.getChainWallet(defaultChain.chain_name)! as Web3AuthChainWallet;
    chain.activate();
    await wallet.initClient();
    return { wallet, chain, adapter: wallet.client as Web3AuthClient };
  };

  class ExtensionChain extends ChainWalletBase {
    async initClient() {}
  }
  class Extension extends MainWalletBase {
    constructor() {
      super(
        { ...web3AuthWalletInfo, name: 'test-extension', prettyName: 'Keplr', mode: 'extension' },
        ExtensionChain
      );
      this.initClient = this.initClient.bind(this);
    }
    async initClient() {
      this.initClientDone({
        connect: async () => {},
        getSimpleAccount: async chainId => ({
          namespace: 'cosmos',
          chainId,
          address: 'extension-address',
        }),
      });
    }
  }

  // Keep the real provider, useChain effects, repository and modal views. Only
  // remote authentication, worker transport and unrelated balance data are fake.
  const mountProvider = (wallets: MainWalletBase[], onSubtitle?: (subtitle: string) => void) => {
    mockRouter();
    const queryClient = new QueryClient();
    const reset = jest.fn();
    const visibility = jest.fn();
    const unmounted = jest.fn();
    const statuses: string[] = [];
    mockModule('@/hooks/useClientReset', () => ({
      useClientReset: () => ({ forceCompleteReset: reset }),
    }));
    mockModule('@/hooks/useQueries', () => ({ useBalance: () => ({ balance: [] }) }));
    mockModule('@/hooks', () => ({ useDeviceDetect: () => ({ isMobile: false }) }));
    const renderConnecting = Connecting;
    if (onSubtitle)
      mockModule('@/components/react/views', () => ({
        Connecting: (props: ComponentProps<typeof Connecting>) => {
          onSubtitle(props.subtitle);
          return createElement(renderConnecting, props);
        },
      }));
    function SignedOutMount() {
      useChain(defaultChain.chain_name);
      return null;
    }
    function Probe() {
      const chain = useChain(defaultChain.chain_name);
      statuses.push(chain.status);
      useEffect(() => () => unmounted(), []);
      return createElement(
        'div',
        null,
        createElement(
          'output',
          { 'data-testid': 'chain-status' },
          `${chain.status}:${chain.walletRepo.current?.walletName ?? ''}`
        ),
        createElement('button', { onClick: () => chain.openView() }, 'Open wallets'),
        createElement(
          'button',
          { onClick: () => chain.walletRepo.connect('test-extension') },
          'Choose extension'
        ),
        chain.isWalletDisconnected && createElement(SignedOutMount)
      );
    }
    render(
      // Cosmos Kit requires children in its props type even with createElement.
      // eslint-disable-next-line react/no-children-prop
      createElement(ChainProvider, {
        chains: [defaultChain],
        assetLists: [{ chain_name: defaultChain.chain_name, assets: [] }],
        wallets,
        walletModal: props =>
          createElement(TailwindModal, {
            ...props,
            setOpen: open => {
              visibility(open);
              props.setOpen(open);
            },
          }),
        logLevel: 'NONE',
        throwErrors: false,
        subscribeConnectEvents: false,
        children: createElement(Probe),
      }),
      {
        wrapper: ({ children }) =>
          createElement(QueryClientProvider, { client: queryClient }, children),
      }
    );
    return { reset, unmounted, statuses, visibility, queryClient };
  };

  test.each(['close', 'escape', 'outside', 'back'] as const)(
    'saved restoration distinguishes modal %s from cancellation',
    async action => {
      mockWorkerHandshake();
      const wallet = makeWallet();
      localStorage.setItem(currentWalletKey, wallet.walletName);
      localStorage.setItem(
        'cosmos-kit@2:core//accounts',
        JSON.stringify([{ namespace: 'cosmos', chainId: defaultChain.chain_id }])
      );
      const init = Promise.withResolvers<void>();
      client.init.mockImplementationOnce(async () => {
        await init.promise;
        client.completeConnection();
      });
      const { visibility } = mountProvider([wallet]);
      await waitFor(() => expect(client.init).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByText('Open wallets'));
      await screen.findByText(/Restoring your saved session…/);
      if (action === 'close') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      else if (action === 'escape')
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', code: 'Escape' });
      else if (action === 'outside') {
        const outside = screen.getByRole('dialog').querySelector('.fixed.inset-0')!;
        fireEvent.pointerDown(outside);
        fireEvent.pointerUp(outside);
        fireEvent.click(outside);
      } else fireEvent.click(screen.getByRole('button', { name: 'Back to wallet list' }));
      if (action !== 'back') {
        await waitFor(() => expect(visibility).toHaveBeenCalledWith(false));
        expect(localStorage.getItem(logoutKey(options))).toBeNull();
        expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
      } else expect(localStorage.getItem(logoutKey(options))).toBe('true');
      await act(async () => {
        init.resolve();
      });
      if (action === 'back') {
        await waitFor(() => expect(client.logout).toHaveBeenCalledTimes(1));
        expect((wallet.client as Web3AuthClient).ready).toBe(false);
      } else {
        await waitFor(() =>
          expect(screen.getByTestId('chain-status').textContent).toBe('Connected:web3auth_google')
        );
        expect(client.logout).not.toHaveBeenCalled();
      }
      expect(client.openLogin).not.toHaveBeenCalled();
      expect(client.init).toHaveBeenCalledTimes(1);
    }
  );

  test.each([
    ['login', 'Google'],
    ['login', 'Twitter'],
    ['restore', 'Google'],
    ['restore', 'Twitter'],
  ] as const)(
    'a cancelled %s waits for cleanup then continues %s in the modal',
    async (source, retry) => {
      mockWorkerHandshake();
      const coordinator = new SessionCoordinator();
      const wallets = (['google', 'twitter'] as const).map(
        provider =>
          new Web3AuthWallet(
            {
              ...web3AuthWalletInfo,
              name: `web3auth_${provider}`,
              prettyName: provider === 'google' ? 'Google' : 'Twitter',
              logo: '/google.svg',
              options: { ...options, loginProvider: provider, forceType: 'popup' },
            },
            coordinator
          )
      );
      const init = Promise.withResolvers<void>();
      const pendingInit = async () => {
        await init.promise;
        if (source === 'restore') client.completeConnection();
      };
      if (source === 'restore') {
        localStorage.setItem(currentWalletKey, wallets[0].walletName);
        client.init.mockImplementationOnce(pendingInit);
      }
      mountProvider(wallets);
      await waitFor(() =>
        expect(wallets.every(w => w.client instanceof Web3AuthClient)).toBe(true)
      );
      if (source === 'login') client.init.mockImplementationOnce(pendingInit);
      try {
        fireEvent.click(screen.getByText('Open wallets'));
        if (source === 'login')
          fireEvent.click(screen.getAllByRole('button', { name: /Google/ })[0]);
        await screen.findByText(
          source === 'login' ? 'Preparing sign-in…' : /Restoring your saved session/
        );
        await waitFor(() => expect(client.init).toHaveBeenCalledTimes(1));
        if (source === 'restore')
          expect(screen.getByText(/Back cancels and signs you out/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Back to wallet list' }));
        fireEvent.click(screen.getAllByRole('button', { name: new RegExp(retry) })[0]);
        await screen.findByText('Preparing sign-in…');
        expect(screen.queryByText(/previous sign-in is still closing/)).toBeNull();
        expect(client.openLogin).not.toHaveBeenCalled();
        expect(client.init).toHaveBeenCalledTimes(1);
        await act(async () => {
          init.resolve();
          await flush();
        });
        expect(client.logout).toHaveBeenCalledTimes(source === 'restore' ? 1 : 0);
        // Cleanup completion advances the original retry, without Reconnect.
        fireEvent.click(await screen.findByRole('button', { name: `Continue to ${retry}` }));
        await waitFor(() =>
          expect(screen.getByTestId('chain-status').textContent).toBe(
            `Connected:web3auth_${retry.toLowerCase()}`
          )
        );
        expect(client.init).toHaveBeenCalledTimes(2);
        expect(client.openLogin).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => {
          init.resolve();
          await flush();
        });
      }
    }
  );

  test.each(['absent', 'cleared', 'failed'] as const)(
    'cancelling an init that later fails reports only its cleanup outcome: %s',
    async outcome => {
      const { adapter } = await makeChainWallet();
      const init = Promise.withResolvers<void>();
      const auth = {
        sessionId: outcome === 'absent' ? '' : 'old-session',
        logout: jest.fn(async () => {
          if (outcome === 'failed') throw new Error('Sign-out offline');
          auth.sessionId = '';
        }),
      };
      client.getConnector.mockReturnValue({ status: CONNECTOR_STATUS.READY, authInstance: auth });
      client.init.mockImplementationOnce(() => init.promise);
      const log = spyOn(console, 'error').mockImplementation(() => {});
      const login = adapter.login(loginRequest('google')).catch(error => error);
      await flush();
      await adapter.disconnect();
      await login;
      init.reject(new Error('Init offline'));
      await flush();
      expect(adapter.logoutResult.kind).toBe(outcome === 'failed' ? 'remote-error' : 'cancelled');
      expect(client.init).toHaveBeenCalledTimes(1);
      expect(auth.logout).toHaveBeenCalledTimes(outcome === 'absent' ? 0 : 1);
      if (outcome === 'failed')
        expect(log).toHaveBeenCalledWith('Remote wallet logout failed:', 'Sign-out offline');
      else expect(log).not.toHaveBeenCalled();
    }
  );

  test.each(['absent', 'cleared', 'failed', 'unavailable'] as const)(
    'sign-out after failed initialization distinguishes %s Auth state',
    async outcome => {
      const auth = {
        sessionId: outcome === 'absent' ? '' : 'old-session',
        logout: jest.fn(async () => {
          if (outcome === 'failed') throw new Error('Sign-out offline');
          auth.sessionId = '';
        }),
      };
      client.getConnector.mockReturnValue(
        outcome === 'unavailable'
          ? null
          : {
              status: CONNECTOR_STATUS.NOT_READY,
              authInstance: auth,
            }
      );
      client.init.mockRejectedValueOnce(new Error('Init offline'));
      const logout = logoutBrowserSession(false, options, new Attempt());
      if (outcome === 'unavailable' || outcome === 'absent')
        await expect(logout).rejects.toThrow('Init offline');
      else if (outcome === 'failed') await expect(logout).rejects.toThrow('Sign-out offline');
      else await logout;
      expect(auth.logout).toHaveBeenCalledTimes(
        outcome === 'cleared' || outcome === 'failed' ? 1 : 0
      );
      expect(client.cleanup).toHaveBeenCalledTimes(1);
    }
  );

  test('only a typed cancellation is quiet, not an error with matching text', async () => {
    const { chain } = await makeChainWallet();
    chain.setError(new Error('Login cancelled.'));
    expect(chain.isWalletError).toBe(true);
    expect(chain.message).toBe('Unable to complete sign-in. Please try again.');
  });

  test.each(['passwordless', 'logout-marker', 'social-rejected', 'social-timeout'] as const)(
    'explicit %s sign-in replaces an unreadable saved profile',
    async scenario => {
      client.completeConnection();
      client.getUserInfo.mockRejectedValueOnce(new Error('Saved profile unreadable'));
      await expect(restoreBrowserSession(false, options, new Attempt())).rejects.toThrow(
        'Saved profile unreadable'
      );
      const readsAfterRestore = client.getUserInfo.mock.calls.length;
      const unreadable = Promise.withResolvers<typeof client.userInfo>();
      const timer = scenario === 'social-timeout' ? useClock() : undefined;
      client.getUserInfo.mockImplementation(async () => {
        if (!client.openLogin.mock.calls.length) {
          if (timer) return unreadable.promise;
          throw new Error('Saved profile still unreadable');
        }
        return client.userInfo;
      });
      const request =
        scenario === 'passwordless'
          ? loginRequest('email_passwordless', 'new@example.com')
          : loginRequest('google');
      if (scenario === 'logout-marker') localStorage.setItem(logoutKey(options), 'true');
      const login = loginBrowserSession(
        false,
        { ...options, loginProvider: request.provider },
        request,
        new Attempt()
      );
      await flush();
      if (timer) {
        timer.tick(60000);
        await flush();
      }
      const session = await login;
      expect(session.userInfo.authConnection).toBe(request.provider);
      expect(client.logout).toHaveBeenCalledTimes(1);
      expect(client.openLogin).toHaveBeenCalledTimes(1);
      expect(client.logout.mock.invocationCallOrder[0]).toBeLessThan(
        client.openLogin.mock.invocationCallOrder[0]
      );
      const attemptsReuse = scenario.startsWith('social');
      expect(client.getUserInfo).toHaveBeenCalledTimes(readsAfterRestore + (attemptsReuse ? 2 : 1));
      unreadable.resolve(client.userInfo);
    }
  );

  test('cancel-time logout retains ownership beyond its deadline without initializing another SDK', async () => {
    const timer = useClock();
    const coordinator = new SessionCoordinator();
    const { adapter } = await makeChainWallet('google', coordinator);
    const key = Promise.withResolvers<string>();
    ethereumProvider.request.mockImplementationOnce(() => key.promise);
    const login = adapter.login(loginRequest('google')).catch(error => error);
    await flush();
    expect(ethereumProvider.request).toHaveBeenCalled();
    const remote = Promise.withResolvers<void>();
    client.logout.mockImplementationOnce(async () => {
      await remote.promise;
      client.connected = false;
      client.status = CONNECTOR_STATUS.READY;
      client.connection = null;
    });
    await adapter.disconnect();
    await flush();
    timer.tick(LOGOUT_TIMEOUT_MS);
    expect((await login).message).toContain('Remote logout is still pending');
    const next = new Web3AuthClient(
      { device: 'desktop' },
      { ...options, loginProvider: 'twitter' },
      () => undefined,
      coordinator
    );
    await expect(next.login(loginRequest('twitter'))).rejects.toThrow(
      'Remote logout is still pending'
    );
    expect(client.init).toHaveBeenCalledTimes(1);
    remote.resolve();
    key.resolve(privateKey);
    await flush();
    mockWorkerHandshake();
    await next.login(loginRequest('twitter'));
    expect(next.ready).toBe(true);
    expect(client.init).toHaveBeenCalledTimes(2);
  });

  test.each(['failed', 'pending'] as const)(
    'logout initialization that is %s keeps contextual recovery and its sign-out intent',
    async outcome => {
      mockWorkerHandshake();
      const { adapter, chain } = await makeChainWallet();
      await chain.connectFromUser();
      const init = Promise.withResolvers<void>();
      if (outcome === 'failed')
        client.init.mockImplementationOnce(async () => {
          // A fresh SDK cannot retain the connected state of the prior instance.
          client.connected = false;
          client.connection = null;
          client.status = CONNECTOR_STATUS.NOT_READY;
          throw new Error('Initialization offline');
        });
      else client.init.mockImplementationOnce(() => init.promise);
      const timer = outcome === 'pending' ? useClock() : undefined;
      const { result } = renderHook(() => useWeb3AuthOperation());
      await act(async () => {
        result.current.logout(chain);
        await flush();
      });
      if (timer)
        await act(async () => {
          timer.tick(60000);
          await flush();
        });
      expect(adapter.ready).toBe(false);
      if (outcome === 'failed') {
        expect(adapter.logoutResult).toMatchObject({ kind: 'remote-error', recovery: 'retry' });
        expect(chain.message).toBe(
          'Disconnected on this device. Remote sign-out could not finish. Reconnect to finish signing out before signing in again.'
        );
        expect(chain.isWalletError).toBe(true);
        expect(client.logout).not.toHaveBeenCalled();
        expect(client.connected).toBe(false);
      } else {
        expect(adapter.logoutResult).toMatchObject({
          kind: 'remote-error',
          recovery: 'wait-or-reload',
        });
        expect(chain.message).toContain('Disconnected on this device.');
        expect(chain.message).toContain('Remote sign-out is still pending');
        expect(chain.message).toContain('reload this page');
        await expect(adapter.login(loginRequest('google'))).rejects.toThrow(
          'Remote logout is still pending. Please wait and retry, or reload this page before signing in.'
        );
        // The deadline ends the view, not the user's explicit sign-out intent.
        init.resolve();
        await act(async () => {
          await flush();
        });
        expect(client.logout).toHaveBeenCalledTimes(1);
        expect(client.connected).toBe(false);
        expect(client.init).toHaveBeenCalledTimes(2);
      }
    }
  );

  test.each(['within-wait', 'after-wait', 'init-failure'] as const)(
    'sign-out after a restore deadline clears its late session: %s',
    async outcome => {
      const timer = useClock();
      const adapter = new Web3AuthClient(
        { device: 'desktop' },
        options,
        () => undefined,
        new SessionCoordinator()
      );
      const init = Promise.withResolvers<void>();
      client.init.mockImplementationOnce(async () => {
        await init.promise;
        client.completeConnection();
      });
      const restore = adapter.restore().catch(error => error);
      await flush();
      timer.tick(60000);
      expect((await restore).message).toContain('Sign-in is still preparing');
      const logout = adapter.disconnect();
      await flush();
      expect(client.init).toHaveBeenCalledTimes(1);
      if (outcome === 'after-wait') {
        timer.tick(CANCELLATION_WAIT_MS);
        await logout;
        expect(adapter.logoutResult).toMatchObject({
          kind: 'remote-error',
          recovery: 'wait-or-reload',
        });
        await expect(adapter.login(loginRequest('google'))).rejects.toThrow(
          'Remote logout is still pending'
        );
      }
      if (outcome === 'init-failure') init.reject(new Error('Initialization offline'));
      else init.resolve();
      await logout;
      await flush();
      expect(client.logout).toHaveBeenCalledTimes(outcome === 'init-failure' ? 0 : 1);
      expect(client.connected).toBe(false);
      expect(client.init).toHaveBeenCalledTimes(1);
      expect(ethereumProvider.request).not.toHaveBeenCalled();
      if (outcome === 'within-wait') expect(adapter.logoutResult).toEqual({ kind: 'disconnected' });
      if (outcome === 'init-failure')
        expect(adapter.logoutResult).toMatchObject({ kind: 'remote-error', recovery: 'retry' });
    }
  );

  test.each(['connected', 'dismissed'] as const)(
    'transient modal renders remain accurate after login is %s',
    async outcome => {
      mockWorkerHandshake();
      const wallet = new Web3AuthWallet(
        {
          ...web3AuthWalletInfo,
          name: 'web3auth_google',
          prettyName: 'Google',
          logo: '/google.svg',
          options: { ...options, forceType: 'popup' },
        },
        new SessionCoordinator()
      );
      const subtitles: string[] = [];
      const { visibility } = mountProvider([wallet], subtitle => subtitles.push(subtitle));
      await waitFor(() => expect(wallet.client).toBeInstanceOf(Web3AuthClient));
      const init = Promise.withResolvers<void>();
      if (outcome === 'dismissed') client.init.mockImplementationOnce(() => init.promise);
      try {
        fireEvent.click(screen.getByText('Open wallets'));
        fireEvent.click(screen.getAllByRole('button', { name: /Google/ })[0]);
        if (outcome === 'connected') {
          fireEvent.click(await screen.findByRole('button', { name: 'Continue to Google' }));
          await waitFor(() =>
            expect(screen.getByTestId('chain-status').textContent).toBe('Connected:web3auth_google')
          );
        } else {
          await screen.findByText('Preparing sign-in…');
          fireEvent.click(screen.getByRole('button', { name: 'Close' }));
          await waitFor(() => expect(visibility).toHaveBeenCalledWith(false));
        }
        expect(subtitles.length).toBeGreaterThan(0);
        expect(
          subtitles.some(text =>
            /Restoring your saved session|undefined browser extension/.test(text)
          )
        ).toBe(false);
      } finally {
        await act(async () => {
          init.resolve();
          await flush();
        });
      }
    }
  );

  test('closing a popup quietly returns the real modal to the wallet list', async () => {
    const wallet = new Web3AuthWallet(
      {
        ...web3AuthWalletInfo,
        name: 'web3auth_google',
        prettyName: 'Google',
        logo: '/google.svg',
        options: { ...options, forceType: 'popup' },
      },
      new SessionCoordinator()
    );
    mountProvider([wallet]);
    await waitFor(() => expect(wallet.client).toBeInstanceOf(Web3AuthClient));
    client.openLogin.mockRejectedValueOnce(WalletLoginError.popupClosed());
    fireEvent.click(screen.getByText('Open wallets'));
    fireEvent.click(screen.getAllByRole('button', { name: /Google/ })[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue to Google' }));
    await screen.findAllByRole('button', { name: /Google/ });
    expect(screen.queryByText(/popup has been closed/)).toBeNull();
    expect(wallet.getChainWallet(defaultChain.chain_name)?.isWalletError).toBe(false);
    expect(client.openLogin).toHaveBeenCalledTimes(1);
  });

  test.each(['success', 'worker-error', 'encryption-error', 'cancel'] as const)(
    'signing preparation wipes key buffers on %s',
    async outcome => {
      const transport = mockWorkerHandshake();
      const transportKey = Buffer.from('03'.repeat(32), 'hex');
      spyOn(eccrypto, 'generatePrivate').mockReturnValue(transportKey);
      if (outcome === 'worker-error')
        Object.defineProperty(globalThis, 'Worker', {
          configurable: true,
          value: class {
            constructor() {
              throw new Error('Worker construction failed');
            }
          },
        });
      const encryptKey = eccrypto.encrypt;
      let walletKey: Buffer | undefined;
      spyOn(eccrypto, 'encrypt').mockImplementation(async (publicKey, data) => {
        if (data.length === 32 && data.toString('hex') === privateKey) {
          walletKey = data;
          if (outcome === 'encryption-error') throw new Error('Encryption failed');
        }
        return encryptKey(publicKey, data);
      });
      const entered = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<void>();
      const send = transport.getMockImplementation()!;
      transport.mockImplementation(async (...args) => {
        if (outcome === 'cancel' && args[1].type === 'init_2') {
          entered.resolve();
          await pending.promise;
        }
        return send(...args);
      });
      const { adapter } = await makeChainWallet();
      const login = adapter.login(loginRequest('google')).catch(error => error);
      try {
        if (outcome === 'cancel') {
          await withTimeout(entered.promise, 1000, 'Handshake did not reach init_2');
          await adapter.disconnect();
        }
        const result = await login;
        if (outcome === 'worker-error') expect(walletKey).toBeUndefined();
        else {
          expect(walletKey).toBeDefined();
          expect(walletKey!.every(byte => byte === 0)).toBe(true);
        }
        if (outcome === 'success') {
          expect(adapter.ready).toBe(true);
          expect(transportKey.some(byte => byte !== 0)).toBe(true);
          await adapter.disconnect();
        } else expect(result).toBeInstanceOf(Error);
        expect(transportKey.every(byte => byte === 0)).toBe(true);
      } finally {
        pending.resolve();
        await flush();
      }
    }
  );

  test('the logout deadline allows the SDK HTTP timeout to finish clearing local storage', async () => {
    mockWorkerHandshake();
    const timer = useClock();
    const { adapter } = await makeChainWallet();
    await adapter.login(loginRequest('google'));
    client.logout.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 60000));
      client.connected = false;
      client.connection = null;
      client.status = CONNECTOR_STATUS.READY;
    });
    const logout = adapter.disconnect();
    await flush();
    timer.tick(60000);
    await logout;
    expect(adapter.logoutResult.kind).toBe('disconnected');
    expect(timer.countTimers()).toBe(0);
  });

  test.each(['success', 'failure'] as const)(
    'real ChainProvider and modal retain the new login when an old logout ends in %s',
    async outcome => {
      mockWorkerHandshake();
      const coordinator = new SessionCoordinator();
      const wallets = ['google', 'twitter'].map(
        provider =>
          new Web3AuthWallet(
            {
              ...web3AuthWalletInfo,
              name: `web3auth_${provider}`,
              prettyName: provider === 'google' ? 'Google' : 'Twitter',
              logo: '/google.svg',
              options: {
                ...options,
                loginProvider: provider as 'google' | 'twitter',
                forceType: 'popup',
              },
            },
            coordinator
          )
      );
      const { reset, unmounted, statuses, queryClient } = mountProvider(wallets);
      await waitFor(() =>
        expect(wallets.every(wallet => wallet.client instanceof Web3AuthClient)).toBe(true)
      );
      fireEvent.click(screen.getByText('Open wallets'));
      fireEvent.click(screen.getAllByRole('button', { name: /Google/ })[0]);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue to Google' }));
      await waitFor(() =>
        expect(screen.getByTestId('chain-status').textContent).toBe('Connected:web3auth_google')
      );
      await screen.findByRole('button', { name: /Disconnect/ });
      for (const resource of ['balances', 'groups', 'transactions'])
        queryClient.setQueryData([resource, 'user-a'], ['cached private data']);
      const clear = spyOn(queryClient, 'clear');
      const oldQuery = Promise.withResolvers<string>();
      const oldFetch = queryClient
        .fetchQuery({ queryKey: ['pending', 'user-a'], queryFn: () => oldQuery.promise })
        .catch(() => {});
      const loggingOut = Promise.withResolvers<void>();
      client.logout.mockImplementationOnce(async () => {
        await loggingOut.promise;
        if (outcome === 'failure') throw new Error('Offline');
        client.connected = false;
        client.connection = null;
        client.status = CONNECTOR_STATUS.READY;
      });
      statuses.length = 0;
      fireEvent.click(screen.getByRole('button', { name: /Disconnect/ }));
      expect(localStorage.getItem(currentWalletKey)).toBeNull();
      expect(screen.getByText('Signing out')).toBeInTheDocument();
      await waitFor(() => expect(client.logout).toHaveBeenCalledTimes(1));
      expect(clear).toHaveBeenCalledTimes(1);
      expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
      expect(statuses).not.toContain('Connecting');
      // Returning to the list releases the logout view, not remote ownership.
      fireEvent.click(screen.getByRole('button', { name: 'Back to wallet list' }));
      fireEvent.click(screen.getAllByRole('button', { name: /Twitter/ })[0]);
      expect(screen.getByText('Preparing sign-in…')).toBeInTheDocument();
      expect(client.openLogin).toHaveBeenCalledTimes(1);
      await act(async () => {
        loggingOut.resolve();
      });
      const resume = await screen.findByRole('button', { name: 'Continue to Twitter' });
      await waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
      expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
      oldQuery.resolve('late private data');
      await oldFetch;
      expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
      expect(reset).not.toHaveBeenCalled();
      expect(unmounted).not.toHaveBeenCalled();
      fireEvent.click(resume);
      await waitFor(() =>
        expect(screen.getByTestId('chain-status').textContent).toBe('Connected:web3auth_twitter')
      );
      expect(localStorage.getItem(currentWalletKey)).toBe('web3auth_twitter');
      expect(client.openLogin).toHaveBeenCalledTimes(2);
      expect(reset).not.toHaveBeenCalled();
    }
  );

  test.each(['success', 'failure'] as const)(
    'social sign-out clears immediately and preserves a newer extension cache after remote %s',
    async outcome => {
      mockWorkerHandshake();
      const wallet = new Web3AuthWallet(
        {
          ...web3AuthWalletInfo,
          name: 'web3auth_google',
          prettyName: 'Google',
          logo: '/google.svg',
          options: { ...options, forceType: 'popup' },
        },
        new SessionCoordinator()
      );
      const { queryClient } = mountProvider([wallet, new Extension()]);
      await waitFor(() => expect(wallet.client).toBeInstanceOf(Web3AuthClient));
      fireEvent.click(screen.getByText('Open wallets'));
      fireEvent.click(screen.getAllByRole('button', { name: /Google/ })[0]);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue to Google' }));
      await screen.findByRole('button', { name: /Disconnect/ });
      queryClient.setQueryData(['balances', 'user-a'], 'private data');
      const oldQuery = Promise.withResolvers<string>();
      const oldFetch = queryClient
        .fetchQuery({ queryKey: ['pending', 'user-a'], queryFn: () => oldQuery.promise })
        .catch(() => {});
      const remote = Promise.withResolvers<void>();
      client.logout.mockImplementationOnce(async () => {
        await remote.promise;
        if (outcome === 'failure') throw new Error('Offline');
        client.connected = false;
        client.connection = null;
        client.status = CONNECTOR_STATUS.READY;
      });
      try {
        fireEvent.click(screen.getByRole('button', { name: /Disconnect/ }));
        expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
        await waitFor(() => expect(client.logout).toHaveBeenCalledTimes(1));
        fireEvent.click(screen.getByRole('button', { name: 'Back to wallet list' }));
        fireEvent.click(screen.getByText('Choose extension'));
        await waitFor(() =>
          expect(screen.getByTestId('chain-status').textContent).toBe('Connected:test-extension')
        );
        queryClient.setQueryData(['balances', 'user-b'], 'new data');
        await act(async () => {
          remote.resolve();
          await wallet.disconnect();
          await flush();
        });
        oldQuery.resolve('late private data');
        await oldFetch;
        expect(queryClient.getQueryData(['balances', 'user-a'])).toBeUndefined();
        expect(queryClient.getQueryData(['pending', 'user-a'])).toBeUndefined();
        expect(queryClient.getQueryData(['balances', 'user-b'])).toBe('new data');
        expect(localStorage.getItem(currentWalletKey)).toBe('test-extension');
        expect(screen.getByTestId('chain-status').textContent).toBe('Connected:test-extension');
      } finally {
        remote.resolve();
        oldQuery.resolve('late private data');
        await wallet.disconnect();
      }
    }
  );

  test('the real modal offers popup recovery and another Continue after a blocked Continue', async () => {
    mockWorkerHandshake();
    const wallet = new Web3AuthWallet(
      {
        ...web3AuthWalletInfo,
        name: 'web3auth_google',
        prettyName: 'Google',
        logo: '/google.svg',
        options: { ...options, forceType: 'popup' },
      },
      new SessionCoordinator()
    );
    mountProvider([wallet]);
    await waitFor(() => expect(wallet.client).toBeInstanceOf(Web3AuthClient));
    client.openLogin.mockRejectedValueOnce(
      new Error('popup window is blocked; SDK developer details')
    );
    fireEvent.click(screen.getByText('Open wallets'));
    fireEvent.click(screen.getAllByRole('button', { name: /Google/ })[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue to Google' }));
    await screen.findByText(
      'Your browser blocked the sign-in window. Allow popups for this site, then select Continue.'
    );
    expect(screen.queryByText(/SDK developer details/)).toBeNull();
    expect(client.openLogin).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Google' }));
    await waitFor(() =>
      expect(screen.getByTestId('chain-status').textContent).toBe('Connected:web3auth_google')
    );
    expect(client.openLogin).toHaveBeenCalledTimes(2);
    expect(client.init).toHaveBeenCalledTimes(1);
  });

  test('the real modal explains interactive and finishing cancellation and revokes a late key', async () => {
    const wallet = new Web3AuthWallet(
      {
        ...web3AuthWalletInfo,
        name: 'web3auth_google',
        prettyName: 'Google',
        logo: '/google.svg',
        options: { ...options, forceType: 'popup' },
      },
      new SessionCoordinator()
    );
    mountProvider([wallet]);
    await waitFor(() => expect(wallet.client).toBeInstanceOf(Web3AuthClient));
    const popup = Promise.withResolvers<void>();
    const key = Promise.withResolvers<string>();
    client.openLogin.mockImplementationOnce(async () => {
      await popup.promise;
      client.completeConnection();
      return connection;
    });
    ethereumProvider.request.mockImplementationOnce(() => key.promise);
    try {
      fireEvent.click(screen.getByText('Open wallets'));
      fireEvent.click(screen.getAllByRole('button', { name: /Google/ })[0]);
      fireEvent.click(await screen.findByRole('button', { name: 'Continue to Google' }));
      expect(await screen.findByText(/Complete sign-in in the login window/)).toBeInTheDocument();
      await act(async () => popup.resolve());
      expect(
        await screen.findByText('Preparing your wallet. Cancelling will sign you out…')
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Back to wallet list' }));
      await waitFor(() => expect(client.logout).toHaveBeenCalledTimes(1));
      key.resolve(privateKey);
      await act(flush);
      expect((wallet.client as Web3AuthClient).ready).toBe(false);
      expect(localStorage.getItem(currentWalletKey)).toBeNull();
    } finally {
      popup.resolve();
      key.resolve(privateKey);
    }
  });

  test.each(['escape', 'outside'] as const)(
    'an interactive popup survives an incidental %s dismissal and can still be cancelled with Back',
    async action => {
      const wallet = new Web3AuthWallet(
        {
          ...web3AuthWalletInfo,
          name: 'web3auth_google',
          prettyName: 'Google',
          logo: '/google.svg',
          options: { ...options, forceType: 'popup' },
        },
        new SessionCoordinator()
      );
      const { visibility } = mountProvider([wallet]);
      await waitFor(() => expect(wallet.client).toBeInstanceOf(Web3AuthClient));
      const popup = Promise.withResolvers<Connection>();
      client.openLogin.mockImplementationOnce(() => popup.promise);
      try {
        fireEvent.click(screen.getByText('Open wallets'));
        fireEvent.click(screen.getAllByRole('button', { name: /Google/ })[0]);
        fireEvent.click(await screen.findByRole('button', { name: 'Continue to Google' }));
        await screen.findByText(/Complete sign-in in the login window/);
        visibility.mockClear();
        if (action === 'escape')
          fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', code: 'Escape' });
        else {
          const outside = screen.getByRole('dialog').querySelector('.fixed.inset-0')!;
          fireEvent.pointerDown(outside);
          fireEvent.pointerUp(outside);
          fireEvent.click(outside);
        }
        await act(flush);
        expect(visibility).not.toHaveBeenCalledWith(false);
        expect(localStorage.getItem(logoutKey(options))).toBeNull();
        expect(screen.getByText(/Complete sign-in in the login window/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Back to wallet list' }));
        expect(localStorage.getItem(logoutKey(options))).toBe('true');
      } finally {
        client.completeConnection();
        popup.resolve(connection);
        await act(flush);
      }
      await waitFor(() => expect(client.logout).toHaveBeenCalledTimes(1));
      expect((wallet.client as Web3AuthClient).ready).toBe(false);
    }
  );

  test('the real error view shows safe wording and a display name while retaining SDK diagnostics', async () => {
    const wallet = new Web3AuthWallet(
      {
        ...web3AuthWalletInfo,
        name: 'web3auth_google',
        prettyName: 'Google',
        logo: '/google.svg',
        options: { ...options, forceType: 'popup' },
      },
      new SessionCoordinator()
    );
    mountProvider([wallet]);
    await waitFor(() => expect(wallet.client).toBeInstanceOf(Web3AuthClient));
    const failure = new Error('Wallet connector is not ready yet: SDK developer details');
    client.openLogin.mockRejectedValueOnce(failure);
    const report = spyOn(console, 'error').mockImplementation(() => {});
    fireEvent.click(screen.getByText('Open wallets'));
    fireEvent.click(screen.getAllByRole('button', { name: /Google/ })[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue to Google' }));
    expect(
      await screen.findByText('Unable to complete sign-in. Please try again.')
    ).toBeInTheDocument();
    expect(screen.getByText(/reconnect to your Google wallet/)).toBeInTheDocument();
    expect(screen.queryByText(/SDK developer details/)).not.toBeInTheDocument();
    expect(report).toHaveBeenCalledWith('Web3Auth sign-in failed:', failure);
  });

  test('real ChainProvider restores a saved account without an interactive login', async () => {
    mockWorkerHandshake();
    const wallet = makeWallet();
    localStorage.setItem(currentWalletKey, wallet.walletName);
    localStorage.setItem(
      'cosmos-kit@2:core//accounts',
      JSON.stringify([{ namespace: 'cosmos', chainId: defaultChain.chain_id }])
    );
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    mountProvider([wallet]);
    await waitFor(() => expect(client.init).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('chain-status').textContent).toBe('Connecting:web3auth_google');
    await act(async () => {
      client.completeConnection();
      init.resolve();
    });
    await waitFor(() =>
      expect(screen.getByTestId('chain-status').textContent).toBe('Connected:web3auth_google')
    );
    expect(wallet.getChainWallet(defaultChain.chain_name)?.address).toBe('test-address');
    expect(client.openLogin).not.toHaveBeenCalled();
  });

  test('real useChain shows saved restoration and a newer extension choice cannot be overwritten', async () => {
    const wallet = makeWallet();
    const extension = new Extension();
    localStorage.setItem(currentWalletKey, wallet.walletName);
    localStorage.setItem(
      'cosmos-kit@2:core//accounts',
      JSON.stringify([{ namespace: 'cosmos', chainId: defaultChain.chain_id }])
    );
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    const reconnect = spyOn(wallet, 'connect');
    mountProvider([wallet, extension]);
    await waitFor(() => expect(client.init).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('chain-status').textContent).toBe('Connecting:web3auth_google');
    fireEvent.click(screen.getByText('Open wallets'));
    expect(screen.getByText(/Restoring your saved session…/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Choose extension'));
    await waitFor(() =>
      expect(screen.getByTestId('chain-status').textContent).toBe('Connected:test-extension')
    );
    await act(async () => {
      client.completeConnection();
      init.resolve();
      await flush();
    });
    expect(reconnect).not.toHaveBeenCalled();
    expect(localStorage.getItem(currentWalletKey)).toBe('test-extension');
    expect(screen.getByTestId('chain-status').textContent).toBe('Connected:test-extension');
    expect(client.openLogin).not.toHaveBeenCalled();
    expect((wallet.client as Web3AuthClient).ready).toBe(false);
  });

  test.each(['unready', 'unstarted'] as const)(
    'a %s connector releases ownership without opening or hanging',
    async failure => {
      const coordinator = new SessionCoordinator();
      const adapter = new Web3AuthClient(
        { device: 'desktop' },
        options,
        () => undefined,
        coordinator
      );
      if (failure === 'unready')
        client.getConnector.mockReturnValueOnce({ status: CONNECTOR_STATUS.NOT_READY });
      else spyOn(client, 'connectTo').mockImplementationOnce(() => new Promise(() => {}));
      await expect(
        withTimeout(adapter.login(loginRequest('google')), 1000, 'Test operation did not settle')
      ).rejects.toThrow(failure === 'unready' ? 'Unable to initialize' : 'could not start');
      expect(client.openLogin).not.toHaveBeenCalled();
      mockWorkerHandshake();
      const next = new Web3AuthClient(
        { device: 'desktop' },
        { ...options, loginProvider: 'twitter' },
        () => undefined,
        coordinator
      );
      await next.login(loginRequest('twitter'));
      expect(next.ready).toBe(true);
    }
  );

  test('a preflight rejection is logged even when the SDK never acknowledges startup', async () => {
    const failure = new Error('Connector preflight rejected');
    const log = spyOn(console, 'error').mockImplementation(() => {});
    spyOn(client, 'connectTo').mockRejectedValueOnce(failure);
    await expect(
      loginBrowserSession(false, options, loginRequest('google'), new Attempt())
    ).rejects.toThrow('Sign-in could not start');
    expect(log).toHaveBeenCalledWith('Unable to start Web3Auth sign-in:', failure);
    expect(client.openLogin).not.toHaveBeenCalled();
  });

  test.each(['disconnect', 'replacement login'] as const)(
    'a stalled remote logout during %s has a bounded result and cannot erase a newer session',
    async source => {
      mockWorkerHandshake();
      const timer = useClock();
      const coordinator = new SessionCoordinator();
      const adapter = new Web3AuthClient(
        { device: 'desktop' },
        options,
        () => undefined,
        coordinator
      );
      await adapter.login(loginRequest('google'));
      const remote = Promise.withResolvers<void>();
      client.logout.mockImplementationOnce(async () => {
        await remote.promise;
        client.connected = false;
        client.connection = null;
        client.status = CONNECTOR_STATUS.READY;
      });
      const next = new Web3AuthClient(
        { device: 'desktop' },
        { ...options, loginProvider: 'twitter' },
        () => undefined,
        coordinator
      );
      const operation =
        source === 'disconnect'
          ? adapter.disconnect()
          : next.login(loginRequest('twitter')).catch(error => error);
      await flush();
      const queued = next.login(loginRequest('twitter')).catch(error => error);
      await flush();
      timer.tick(LOGOUT_TIMEOUT_MS);
      await operation;
      expect((await queued).message).toContain('Remote logout is still pending');
      await expect(next.login(loginRequest('twitter'))).rejects.toThrow(
        'Remote logout is still pending'
      );
      expect(client.openLogin).toHaveBeenCalledTimes(1);
      // Finishing the original mutation clears the quarantine without a reload.
      remote.resolve();
      await flush();
      await next.login(loginRequest('twitter'));
      expect(next.ready).toBe(true);
      expect(client.userInfo.authConnection).toBe('twitter');
      expect(client.openLogin).toHaveBeenCalledTimes(2);
    }
  );

  test('cancelling a replacement during initialization logs the previous Auth session out', async () => {
    mockWorkerHandshake();
    const { adapter } = await makeChainWallet('email_passwordless');
    await adapter.login(loginRequest('email_passwordless', 'old@example.com'));
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    const replacement = adapter
      .login(loginRequest('email_passwordless', 'new@example.com'))
      .catch(error => error);
    await flush();
    await adapter.disconnect();
    expect((await replacement).message).toContain('previous sign-in is still closing');
    init.resolve();
    await waitFor(() => expect(client.logout).toHaveBeenCalledTimes(1));
    expect(client.init).toHaveBeenCalledTimes(2);
    expect(client.connected).toBe(false);
    expect(client.openLogin).toHaveBeenCalledTimes(1);
    expect(adapter.ready).toBe(false);
    init.resolve();
    await flush();
  });

  test.each(['private_key', 'init_1', 'init_2'] as const)(
    'cancelling %s releases preparation without waiting for its timeout',
    async stage => {
      const transport = mockWorkerHandshake();
      const blocked = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      if (stage === 'private_key')
        ethereumProvider.request.mockImplementationOnce(async () => {
          entered.resolve();
          await blocked.promise;
          return privateKey;
        });
      else {
        const implementation = transport.getMockImplementation()!;
        transport.mockImplementation(async (...args) => {
          if (args[1].type === stage) {
            entered.resolve();
            await blocked.promise;
          }
          return implementation(...args);
        });
      }
      const { adapter } = await makeChainWallet();
      const login = adapter.login(loginRequest('google')).catch(error => error);
      try {
        await withTimeout(entered.promise, 1000, 'Preparation never started');
        await adapter.disconnect();
        expect((await withTimeout(login, 1000, 'Cancellation did not settle')).message).toBe(
          'Login cancelled.'
        );
        expect(adapter.ready).toBe(false);
        expect(client.connected).toBe(false);
      } finally {
        blocked.resolve();
      }
      // A late key/worker response has no publication authority.
      await flush();
      expect(adapter.ready).toBe(false);
    }
  );

  test.each(['absent', 'init-error', 'profile-error', 'oauth-error', 'worker-error'] as const)(
    'the browser scope releases SDK resources after %s',
    async outcome => {
      const adapter = new Web3AuthClient(
        { device: 'desktop' },
        options,
        () => undefined,
        new SessionCoordinator()
      );
      if (outcome === 'init-error') client.init.mockRejectedValueOnce(new Error('Offline'));
      if (outcome === 'profile-error') {
        client.getUserInfo.mockRejectedValueOnce(new Error('Offline'));
      }
      if (outcome === 'oauth-error') client.openLogin.mockRejectedValueOnce(new Error('Offline'));
      if (outcome === 'worker-error')
        ethereumProvider.request.mockRejectedValueOnce(new Error('Offline'));
      if (outcome === 'absent') expect(await adapter.restore()).toEqual({ kind: 'absent' });
      else await expect(adapter.login(loginRequest('google'))).rejects.toThrow('Offline');
      await flush();
      expect(client.cleanup).toHaveBeenCalledTimes(1);
      expect(adapter.ready).toBe(false);
    }
  );

  test('worker handoff releases SDK resources while the owned signer remains usable', async () => {
    mockWorkerHandshake();
    const { chain, adapter } = await makeChainWallet();
    await chain.connectFromUser();
    expect(client.cleanup).toHaveBeenCalledTimes(1);
    const signer = adapter.getOfflineSigner(defaultChain.chain_id);
    expect((await signer.getAccounts())[0].address).toBe('test-address');
    await adapter.restore();
    expect(client.init).toHaveBeenCalledTimes(1);
    await adapter.disconnect();
    expect(client.cleanup).toHaveBeenCalledTimes(2);
    await expect(signer.getAccounts()).rejects.toThrow('disconnected');
  });

  test('failed remote logout is reported after leaving the view and can be retried', async () => {
    mockWorkerHandshake();
    const { adapter } = await makeChainWallet();
    await adapter.login(loginRequest('google'));
    const report = spyOn(console, 'error').mockImplementation(() => {});
    client.logout.mockRejectedValueOnce(new Error('Offline'));
    await adapter.disconnect();
    expect(adapter.logoutResult.kind).toBe('remote-error');
    expect(report).toHaveBeenCalledWith('Remote wallet logout failed:', 'Offline');
    await adapter.disconnect();
    expect(client.logout).toHaveBeenCalledTimes(2);
    expect(adapter.logoutResult.kind).toBe('disconnected');
  });

  test('chain-first StrictMode restoration preserves the expired-session error', async () => {
    const { wallet, chain } = await makeChainWallet();
    localStorage.setItem(currentWalletKey, wallet.walletName);
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    const firstMount = chain.connect(true);
    const restore = wallet.restore();
    const secondMount = chain.connect(true);
    init.resolve();
    await Promise.all([firstMount, restore, secondMount]);
    expect(wallet.message).toContain('session has expired');
    expect(chain.message).toContain('session has expired');
    expect(client.init).toHaveBeenCalledTimes(1);
    expect(client.logout).not.toHaveBeenCalled();
    expect(localStorage.getItem(logoutKey(options))).toBeNull();
  });

  test('a stale redirect from another tab cannot suppress the valid saved method', async () => {
    mockWorkerHandshake();
    const coordinator = new SessionCoordinator();
    const stale = makeWallet('google', coordinator);
    const saved = makeWallet('twitter', coordinator);
    const manager = new WalletManager(
      [defaultChain],
      [stale, saved],
      new Logger('NONE'),
      false,
      false,
      [],
      []
    );
    const chain = saved.getChainWallet(defaultChain.chain_name)!;
    chain.activate();
    localStorage.setItem(currentWalletKey, saved.walletName);
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
    client.userInfo.authConnection = 'twitter';
    restoreSession();
    try {
      await manager.onMounted();
      expect((saved.client as Web3AuthClient).ready).toBe(true);
      expect(chain.isWalletConnected).toBe(true);
      expect(localStorage.getItem(currentWalletKey)).toBe(saved.walletName);
      expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
      expect(client.logout).not.toHaveBeenCalled();
      expect(client.openLogin).not.toHaveBeenCalled();
    } finally {
      manager.onUnmounted();
    }
  });

  test('a busy restore preserves selection and can be retried without expiring another session', async () => {
    mockWorkerHandshake();
    const coordinator = new SessionCoordinator();
    const google = await makeChainWallet('google', coordinator);
    const twitter = await makeChainWallet('twitter', coordinator);
    await google.chain.connectFromUser();
    localStorage.setItem(currentWalletKey, twitter.wallet.walletName);
    expect(await twitter.adapter.restore()).toEqual({ kind: 'busy' });
    await twitter.chain.connect();
    expect(twitter.chain.isWalletError).toBe(true);
    expect(localStorage.getItem(currentWalletKey)).toBe(twitter.wallet.walletName);
    await expect(twitter.adapter.connect(defaultChain.chain_id)).rejects.toThrow('Another sign-in');
    expect(await twitter.wallet.restore()).toBe(false);
    expect(twitter.wallet.message).not.toContain('expired');
    expect(localStorage.getItem(currentWalletKey)).toBe(twitter.wallet.walletName);
    expect(google.adapter.ready).toBe(true);
    await twitter.adapter.login(loginRequest('twitter'));
    expect(await twitter.wallet.restore()).toBe(true);
    expect(twitter.adapter.ready).toBe(true);
  });

  test('switching methods after confirmed absence does not initialize a remote logout', async () => {
    mockWorkerHandshake();
    const coordinator = new SessionCoordinator();
    const google = await makeChainWallet('google', coordinator);
    const twitter = await makeChainWallet('twitter', coordinator);
    new WalletRepo(google.chain.chainRecord, [google.chain, twitter.chain]);
    localStorage.setItem(currentWalletKey, google.wallet.walletName);
    expect(await google.wallet.restore()).toBe(false);
    expect(google.chain.isWalletError).toBe(true);
    await twitter.chain.connectFromUser();
    expect(client.init).toHaveBeenCalledTimes(2);
    expect(client.logout).not.toHaveBeenCalled();
    expect(localStorage.getItem(logoutKey(options))).toBeNull();
    expect(twitter.chain.isWalletConnected).toBe(true);
  });

  test('repeated disconnect after confirmed absence remains local', async () => {
    const { adapter } = await makeChainWallet();
    expect(await adapter.restore()).toEqual({ kind: 'absent' });
    await adapter.disconnect();
    await adapter.disconnect();
    expect(client.init).toHaveBeenCalledTimes(1);
    expect(client.logout).not.toHaveBeenCalled();
    expect(localStorage.getItem(logoutKey(options))).toBeNull();
  });

  test('a logout marker suppresses restore but does not prove the remote session is absent', async () => {
    const { adapter } = await makeChainWallet();
    localStorage.setItem(logoutKey(options), 'true');
    expect(await adapter.restore()).toEqual({ kind: 'absent' });
    expect(client.init).not.toHaveBeenCalled();
    restoreSession();
    await adapter.disconnect();
    expect(client.init).toHaveBeenCalledTimes(1);
    expect(client.logout).toHaveBeenCalledTimes(1);
    expect(adapter.logoutResult.kind).toBe('disconnected');
  });

  test('a competing stored selection revokes restoration even without a Core disconnect', async () => {
    mockWorkerHandshake();
    const { wallet, adapter } = await makeChainWallet();
    localStorage.setItem(currentWalletKey, wallet.walletName);
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    const restoration = wallet.restore();
    await flush();
    localStorage.setItem(currentWalletKey, 'keplr-extension');
    client.completeConnection();
    init.resolve();
    expect(await restoration).toBe(false);
    expect(adapter.ready).toBe(false);
    expect(localStorage.getItem(currentWalletKey)).toBe('keplr-extension');
    await wallet.disconnect();
  });

  test('ordinary restoration cannot supersede an existing selection without a redirect marker', async () => {
    mockWorkerHandshake();
    const wallet = makeWallet();
    localStorage.setItem(currentWalletKey, 'keplr-extension');
    restoreSession();
    await wallet.initClient();
    expect(await wallet.restore()).toBe(false);
    expect((wallet.client as Web3AuthClient).ready).toBe(false);
    expect(localStorage.getItem(currentWalletKey)).toBe('keplr-extension');
    await wallet.disconnect();
  });

  test.each(['saved', 'redirect'] as const)(
    'an absent %s restoration preserves another selection without starting logout',
    async origin => {
      const wallet = makeWallet();
      localStorage.setItem(currentWalletKey, 'leap-extension');
      if (origin === 'redirect') localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
      await wallet.initClient();
      expect(await wallet.restore()).toBe(false);
      expect(localStorage.getItem(currentWalletKey)).toBe('leap-extension');
      expect(localStorage.getItem(logoutKey(options))).toBeNull();
      expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
      expect(client.logout).not.toHaveBeenCalled();
      expect(client.init).toHaveBeenCalledTimes(1);
    }
  );

  test.each(['keplr-extension', 'keplr-walletconnect'])(
    'a redirect restoration yields to a new %s selection while initialization is pending',
    async selection => {
      mockWorkerHandshake();
      const wallet = makeWallet();
      localStorage.setItem(currentWalletKey, 'leap-extension');
      localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
      window.location.hash = 'sessionId=new-session';
      const init = Promise.withResolvers<void>();
      client.init.mockImplementationOnce(() => init.promise);
      const restoration = wallet.initClient();
      await flush();
      localStorage.setItem(currentWalletKey, selection);
      client.completeConnection();
      init.resolve();
      await restoration;
      expect((wallet.client as Web3AuthClient).ready).toBe(false);
      expect(localStorage.getItem(currentWalletKey)).toBe(selection);
      await wallet.disconnect();
    }
  );

  test('active chains missing from saved accounts do not remain restoring', async () => {
    mockWorkerHandshake();
    const wallet = makeWallet();
    const second = {
      ...defaultChain,
      chain_name: 'second',
      chain_id: 'second-1',
      bech32_prefix: 'second',
    };
    const manager = new WalletManager(
      [defaultChain, second],
      [wallet],
      new Logger('NONE'),
      false,
      false,
      [],
      []
    );
    wallet.getChainWallet(defaultChain.chain_name)!.activate();
    const extra = wallet.getChainWallet(second.chain_name)!;
    extra.activate();
    localStorage.setItem(currentWalletKey, wallet.walletName);
    localStorage.setItem(
      'cosmos-kit@2:core//accounts',
      JSON.stringify([{ namespace: 'cosmos', chainId: defaultChain.chain_id }])
    );
    restoreSession();
    try {
      await manager.onMounted();
      expect(extra.isWalletConnected).toBe(true);
      expect(extra.address).toBe('test-address');
      expect(wallet.getChainWallet(defaultChain.chain_name)!.isWalletConnected).toBe(true);
    } finally {
      manager.onUnmounted();
    }
  });

  test('simultaneous cross-chain worker requests have distinct IDs even with a fixed clock', async () => {
    const transport = mockWorkerHandshake();
    spyOn(Date, 'now').mockReturnValue(1);
    const second = {
      ...defaultChain,
      chain_name: 'second',
      chain_id: 'second-1',
      bech32_prefix: 'second',
    };
    const adapter = new Web3AuthClient(
      { device: 'desktop' },
      options,
      id => (id === second.chain_id ? second : defaultChain),
      new SessionCoordinator()
    );
    await adapter.login(loginRequest('google'));
    await adapter.connect([defaultChain.chain_id, second.chain_id]);
    const pending: Parameters<typeof sendAndListenOnce>[] = [];
    transport.mockImplementation(async (...args) => {
      pending.push(args);
      if (pending.length === 2) {
        const first = pending[0][1];
        const second = pending[1][1];
        if (first.type !== 'request_accounts' || second.type !== 'request_accounts')
          throw new Error('Unexpected request');
        expect(first.payload.id).not.toBe(second.payload.id);
        // Deliver both authenticated responses to both listeners, as a real
        // shared worker does. Each chain must accept only its own response.
        for (const [, message] of pending) {
          if (message.type !== 'request_accounts') throw new Error('Unexpected request');
          const payload = {
            id: message.payload.id,
            response: {
              type: 'success' as const,
              accounts: [
                {
                  address: message.payload.chainBech32Prefix + '-address',
                  algo: 'secp256k1' as const,
                  pubkey: new Uint8Array(33),
                },
              ],
            },
          };
          const response = {
            type: 'accounts' as const,
            payload,
            signature: await sign(Buffer.from('02'.repeat(32), 'hex'), hashObject(payload)),
          };
          for (const [, , callback] of pending) await callback(response);
        }
        completed.resolve();
      }
      await completed.promise;
    });
    const completed = Promise.withResolvers<void>();
    const accounts = await withTimeout(
      Promise.all([adapter.getAccount(defaultChain.chain_id), adapter.getAccount(second.chain_id)]),
      1000,
      'Worker requests did not settle'
    );
    expect(accounts.map(a => a.address)).toEqual([
      defaultChain.bech32_prefix + '-address',
      'second-address',
    ]);
    await adapter.disconnect();
  });

  test('a new method queues behind signing preparation after the popup has closed', async () => {
    mockWorkerHandshake();
    const coordinator = new SessionCoordinator();
    const first = new Web3AuthClient({ device: 'desktop' }, options, () => undefined, coordinator);
    const next = new Web3AuthClient(
      { device: 'desktop' },
      { ...options, loginProvider: 'twitter' },
      () => undefined,
      coordinator
    );
    const key = Promise.withResolvers<string>();
    ethereumProvider.request.mockImplementationOnce(() => key.promise);
    const login = first.login(loginRequest('google'));
    await waitFor(() => expect(ethereumProvider.request).toHaveBeenCalledTimes(1));
    const switching = next.login(loginRequest('twitter'));
    await flush();
    expect(client.openLogin).toHaveBeenCalledTimes(1);
    key.resolve(privateKey);
    await Promise.all([login, switching]);
    expect(next.ready).toBe(true);
    expect(first.ready).toBe(false);
    expect(client.openLogin).toHaveBeenCalledTimes(2);
  });

  test('a new method queues behind cleanup of a cancelled popup that has settled', async () => {
    mockWorkerHandshake();
    const coordinator = new SessionCoordinator();
    const first = new Web3AuthClient({ device: 'desktop' }, options, () => undefined, coordinator);
    const next = new Web3AuthClient(
      { device: 'desktop' },
      { ...options, loginProvider: 'twitter' },
      () => undefined,
      coordinator
    );
    const popup = Promise.withResolvers<Connection>();
    client.openLogin.mockImplementationOnce(() => popup.promise);
    const login = first.login(loginRequest('google')).catch(error => error);
    await flush();
    await first.disconnect();
    const cleanup = Promise.withResolvers<void>();
    client.logout.mockImplementationOnce(async () => {
      await cleanup.promise;
      client.connected = false;
      client.connection = null;
      client.status = CONNECTOR_STATUS.READY;
    });
    client.completeConnection();
    popup.resolve(connection);
    await flush();
    expect(client.logout).toHaveBeenCalledTimes(1);
    const switching = next.login(loginRequest('twitter'));
    await flush();
    expect(client.openLogin).toHaveBeenCalledTimes(1);
    cleanup.resolve();
    expect((await login).message).toBe('Login cancelled.');
    await switching;
    expect(next.ready).toBe(true);
  });

  test('adapter reloads a pending redirect on Back or cancellation and cleans up a late login', async () => {
    const reload = spyOn(window.location, 'reload').mockImplementation(() => {});
    const attempt = new Attempt();
    const navigation = Promise.withResolvers<Connection>();
    client.openLogin.mockImplementationOnce(() => navigation.promise);
    const login = loginBrowserSession(true, options, loginRequest('google'), attempt).catch(
      error => error
    );
    await flush();
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(reload).toHaveBeenCalledTimes(1);
    attempt.cancel();
    expect(reload).toHaveBeenCalledTimes(2);
    client.completeConnection();
    navigation.resolve(connection);
    expect((await login).message).toBe('Login cancelled.');
    expect(client.logout).toHaveBeenCalledTimes(1);
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(reload).toHaveBeenCalledTimes(2);
  });

  test('remote logout completion cannot erase a newer extension selection', async () => {
    mockWorkerHandshake();
    const { chain } = await makeChainWallet();
    await chain.connectFromUser();
    const remote = Promise.withResolvers<void>();
    client.logout.mockImplementationOnce(() => remote.promise);
    const logout = chain.disconnect();
    expect(localStorage.getItem(currentWalletKey)).toBeNull();
    localStorage.setItem(currentWalletKey, 'keplr-extension');
    await flush();
    remote.resolve();
    await logout;
    expect(localStorage.getItem(currentWalletKey)).toBe('keplr-extension');
  });

  test.each(['google', 'email_passwordless', 'sms_passwordless'] as const)(
    'clears detached Auth sessions before a new %s login',
    async provider => {
      const auth = {
        sessionId: 'old-session',
        logout: jest.fn(async () => {
          auth.sessionId = '';
        }),
      };
      client.getConnector.mockReturnValue({ status: CONNECTOR_STATUS.READY, authInstance: auth });
      const request = loginRequest(
        provider,
        provider === 'sms_passwordless' ? '+15550002222' : 'new@example.com'
      );
      localStorage.setItem(logoutKey(options), 'true');
      await loginBrowserSession(
        false,
        { ...options, loginProvider: provider },
        request,
        new Attempt()
      );
      expect(auth.logout).toHaveBeenCalledTimes(1);
      expect(client.logout).not.toHaveBeenCalled();
      expect(auth.logout.mock.invocationCallOrder[0]).toBeLessThan(
        client.openLogin.mock.invocationCallOrder[0]
      );
      expect(client.openLogin).toHaveBeenCalledWith(WALLET_CONNECTORS.AUTH, {
        authConnection: provider,
        loginHint: request.kind === 'passwordless' ? request.hint : undefined,
      });
      expect(localStorage.getItem(logoutKey(options))).toBeNull();
    }
  );

  test('a disconnected connector with an Auth session reports a restore error, not absence', async () => {
    const auth = { sessionId: 'old-session', logout: jest.fn() };
    client.getConnector.mockReturnValue({ status: CONNECTOR_STATUS.READY, authInstance: auth });
    const wallet = makeWallet();
    localStorage.setItem(currentWalletKey, wallet.walletName);
    await wallet.initClient();
    expect(await wallet.restore()).toBe(false);
    expect(wallet.message).toContain('Unable to restore');
    expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
    expect(auth.logout).not.toHaveBeenCalled();
    expect(client.openLogin).not.toHaveBeenCalled();
  });

  test.each(['rejects', 'retains-session'] as const)(
    'detached Auth cleanup that %s cannot start OAuth or report logout success',
    async failure => {
      const auth = {
        sessionId: 'old-session',
        logout: jest.fn(async () => {
          if (failure === 'rejects') throw new Error('Offline');
        }),
      };
      client.getConnector.mockReturnValue({ status: CONNECTOR_STATUS.READY, authInstance: auth });
      localStorage.setItem(logoutKey(options), 'true');
      await expect(
        loginBrowserSession(false, options, loginRequest('google'), new Attempt())
      ).rejects.toThrow();
      await expect(logoutBrowserSession(false, options, new Attempt())).rejects.toThrow();
      expect(client.openLogin).not.toHaveBeenCalled();
      expect(localStorage.getItem(logoutKey(options))).toBe('true');
    }
  );

  test('a passive mount before environment setup does not mark a wallet as missing', async () => {
    const wallet = makeWallet();
    wallet.setEnv(undefined);
    wallet.setChains([
      {
        name: defaultChain.chain_name,
        chain: defaultChain,
        assetList: { chain_name: defaultChain.chain_name, assets: [] },
      },
    ]);
    const chain = wallet.getChainWallet(defaultChain.chain_name)!;
    localStorage.setItem(currentWalletKey, wallet.walletName);
    const initClient = spyOn(wallet, 'initClient');
    const chainInit = spyOn(chain, 'initClient');
    await chain.connect(true);
    expect(initClient).not.toHaveBeenCalled();
    expect(chainInit).not.toHaveBeenCalled();
    expect(chain.isWalletConnecting).toBe(true);
    expect(chain.isWalletNotExist).toBe(false);
    expect(wallet.message).toBeUndefined();
    expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
    wallet.setEnv({ device: 'desktop' });
    await wallet.initClient();
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    const restoring = chain.connect(true);
    await flush();
    expect(chain.isWalletConnecting).toBe(true);
    init.resolve();
    await restoring;
  });

  test('switching owners clears the prior account and signer on every active chain', async () => {
    mockWorkerHandshake();
    const coordinator = new SessionCoordinator();
    const google = makeWallet('google', coordinator);
    const twitter = makeWallet('twitter', coordinator);
    const chains = [
      defaultChain,
      { ...defaultChain, chain_name: 'second-chain', chain_id: 'second-1' },
    ];
    for (const wallet of [google, twitter]) {
      wallet.setChains(
        chains.map(chain => ({
          name: chain.chain_name,
          chain,
          assetList: { chain_name: chain.chain_name, assets: [] },
        }))
      );
      for (const chain of wallet.getChainWalletList(false)) chain.activate();
      await wallet.initClient();
    }
    const first = google.getChainWallet(chains[0].chain_name)! as Web3AuthChainWallet;
    const second = google.getChainWallet(chains[1].chain_name)!;
    await first.connectFromUser();
    await second.connect();
    await second.initOfflineSigner();
    const signer = second.offlineSigner!;
    expect(second.address).toBe('test-address');
    second.setError(new Error('Previous connection failed'));
    expect(second.isWalletError).toBe(true);
    const next = twitter.getChainWallet(chains[0].chain_name)! as Web3AuthChainWallet;
    await next.connectFromUser();
    for (const chain of google.getChainWalletList(false)) {
      expect(chain.isWalletDisconnected).toBe(true);
      expect(chain.address).toBeUndefined();
      expect(chain.offlineSigner).toBeUndefined();
    }
    await expect(signer.getAccounts()).rejects.toThrow('disconnected');
    expect(next.isWalletConnected).toBe(true);
  });

  test('a delayed popup preparation waits for a fresh click and cancellation revokes it', async () => {
    const coordinator = new SessionCoordinator();
    const adapter = new Web3AuthClient(
      { device: 'desktop' },
      options,
      () => undefined,
      coordinator
    );
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    let resume!: () => void;
    const dismiss = jest.fn();
    const prompt = jest.fn((continuation: () => void) => {
      resume = continuation;
      return dismiss;
    });
    const login = adapter
      .login(loginRequest('google'), { prompt, onPhase: jest.fn() })
      .catch(error => error);
    await flush();
    expect(prompt).not.toHaveBeenCalled();
    init.resolve();
    await flush();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(client.openLogin).not.toHaveBeenCalled();
    await adapter.disconnect();
    expect((await login).message).toBe('Login cancelled.');
    resume();
    expect(client.openLogin).not.toHaveBeenCalled();
    expect(dismiss).toHaveBeenCalledTimes(1);
    mockWorkerHandshake();
    const next = new Web3AuthClient(
      { device: 'desktop' },
      { ...options, loginProvider: 'twitter' },
      () => undefined,
      coordinator
    );
    await next.login(loginRequest('twitter'));
    expect(next.ready).toBe(true);
  });

  test.each([null, 'leap-extension', 'cosmostation-extension', 'keplr-walletconnect'])(
    'a mobile login restores its new redirect callback over stale selection %s',
    async selection => {
      if (selection) localStorage.setItem(currentWalletKey, selection);
      localStorage.setItem(logoutKey(options), 'true');
      const navigation = Promise.withResolvers<Connection>();
      client.openLogin.mockImplementationOnce(() => navigation.promise);
      const leavingPage = loginBrowserSession(true, options, loginRequest('google'), new Attempt());
      await flush();
      expect(client.openLogin).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem(logoutKey(options))).toBeNull();
      expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBe('google');
      // Simulate a new document, where the redirect promise never settled.
      restoreSession();
      mockWorkerHandshake();
      const returned = makeWallet();
      const manager = new WalletManager(
        [defaultChain],
        [returned],
        new Logger('NONE'),
        false,
        false,
        [],
        []
      );
      const chain = returned.getChainWallet(defaultChain.chain_name)!;
      chain.activate();
      window.location.hash = new URLSearchParams({
        b64Params: Buffer.from(JSON.stringify({ sessionId: 'new-session' })).toString('base64'),
      }).toString();
      try {
        await manager.onMounted();
        expect((returned.client as Web3AuthClient).ready).toBe(true);
        expect(chain.isWalletConnected).toBe(true);
        expect(chain.address).toBe('test-address');
        expect(localStorage.getItem(currentWalletKey)).toBe(returned.walletName);
        expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
        expect(localStorage.getItem(logoutKey(options))).toBeNull();
        expect(client.logout).not.toHaveBeenCalled();
        expect(client.openLogin).toHaveBeenCalledTimes(1);
      } finally {
        manager.onUnmounted();
        // The two documents share this SDK fixture; settle the departed document
        // without letting its result mask a return-path assertion failure.
        client.completeConnection();
        navigation.resolve(connection);
        await leavingPage;
      }
    }
  );

  test('switching methods through Cosmos Kit waits for the old remote logout', async () => {
    mockWorkerHandshake();
    const coordinator = new SessionCoordinator();
    const google = await makeChainWallet('google', coordinator);
    const twitter = await makeChainWallet('twitter', coordinator);
    const repo = new WalletRepo(google.chain.chainRecord, [google.chain, twitter.chain]);
    await google.chain.connectFromUser();
    expect(google.chain.isWalletConnected).toBe(true);
    const loggingOut = Promise.withResolvers<void>();
    client.logout.mockImplementationOnce(async () => {
      await loggingOut.promise;
      client.connected = false;
      client.connection = null;
      client.status = CONNECTOR_STATUS.READY;
    });
    const switching = twitter.chain.connectFromUser();
    await flush();
    expect(client.logout).toHaveBeenCalledTimes(1);
    expect(client.openLogin).toHaveBeenCalledTimes(1);
    expect(twitter.chain.isWalletConnecting).toBe(true);
    loggingOut.resolve();
    await switching;
    expect(repo.current).toBe(twitter.chain);
    expect(twitter.chain.isWalletConnected).toBe(true);
    expect(client.openLogin).toHaveBeenCalledTimes(2);
    expect(client.userInfo.authConnection).toBe('twitter');
    expect(localStorage.getItem(currentWalletKey)).toBe(twitter.wallet.walletName);
  });

  test.each(['success', 'closed'] as const)(
    'repeated disconnects finish locally while a cancelled popup remains open: %s',
    async outcome => {
      const { adapter, chain } = await makeChainWallet();
      const afterDisconnect = jest.fn();
      chain.updateCallbacks({ afterDisconnect });
      const popup = Promise.withResolvers<Connection>();
      client.openLogin.mockImplementationOnce(async () => {
        const result = await popup.promise;
        client.completeConnection();
        return result;
      });
      const login = chain.connectFromUser();
      await flush();
      expect(client.openLogin).toHaveBeenCalledTimes(1);
      try {
        const first = adapter.disconnect();
        const second = adapter.disconnect();
        expect(second).toBe(first);
        await withTimeout(
          Promise.all([first, second, chain.disconnect(false)]),
          1000,
          'A repeated disconnect waited for the popup'
        );
        expect(afterDisconnect).toHaveBeenCalledTimes(1);
        expect(adapter.ready).toBe(false);
        expect(client.logout).not.toHaveBeenCalled();
        expect(client.cleanup).not.toHaveBeenCalled();
        expect(client.init).toHaveBeenCalledTimes(1);
      } finally {
        if (outcome === 'success') popup.resolve(connection);
        else popup.reject(WalletLoginError.popupClosed());
        await login;
        await flush();
      }
      expect(client.logout).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0);
      expect(client.connected).toBe(false);
      expect(client.cleanup).toHaveBeenCalledTimes(1);
      expect(ethereumProvider.request).not.toHaveBeenCalled();
      // Once cleanup settles, a later explicit logout must no longer return the
      // completed cancellation task: it verifies the persisted session afresh.
      await adapter.disconnect();
      expect(client.init).toHaveBeenCalledTimes(2);
    }
  );

  test('concurrent disconnects share one remote logout across chain callers', async () => {
    mockWorkerHandshake();
    const { adapter, chain } = await makeChainWallet();
    await chain.connectFromUser();
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    const first = chain.disconnect(false);
    await flush();
    const second = chain.disconnect(false);
    await flush();
    init.resolve();
    await Promise.all([first, second]);
    expect(client.logout).toHaveBeenCalledTimes(1);
    expect(adapter.logoutResult).toEqual({ kind: 'disconnected' });
    expect(adapter.ready).toBe(false);
  });

  test('cancelling a reconnect queued behind logout prevents the later popup', async () => {
    mockWorkerHandshake();
    const { chain, adapter } = await makeChainWallet();
    await chain.connectFromUser();
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    const logout = chain.disconnect(false);
    await flush();
    const reconnect = chain.connectFromUser();
    await flush();
    const cancel = chain.disconnect(false);
    init.resolve();
    await Promise.all([logout, reconnect, cancel]);
    expect(client.openLogin).toHaveBeenCalledTimes(1);
    expect(client.logout).toHaveBeenCalledTimes(1);
    expect(chain.isWalletDisconnected).toBe(true);
    expect(adapter.ready).toBe(false);
    expect(localStorage.getItem(currentWalletKey)).toBeNull();
  });

  test('cancelled chain login cannot be saved or restarted by a later mount', async () => {
    mockWorkerHandshake();
    const { wallet, chain, adapter } = await makeChainWallet();
    const popup = Promise.withResolvers<Connection>();
    client.openLogin.mockImplementationOnce(() => popup.promise);
    const clicked = chain.connectFromUser();
    await flush();
    await chain.disconnect(false);
    popup.reject(new Error('Popup closed'));
    await clicked;
    // Include the delayed main-wallet sync update as well as useChain's connect.
    await wallet.update();
    expect(chain.isWalletDisconnected).toBe(true);
    expect(localStorage.getItem(currentWalletKey)).toBeNull();
    await chain.connect(true);
    expect(client.openLogin).toHaveBeenCalledTimes(1);
    expect(adapter.ready).toBe(false);
    expect(localStorage.getItem(currentWalletKey)).toBeNull();
  });

  test.each(['success', 'failure'] as const)(
    'a cancelled account read ending in %s cannot overwrite a newer selection',
    async outcome => {
      mockWorkerHandshake();
      const { chain, adapter } = await makeChainWallet();
      const reading = Promise.withResolvers<void>();
      const account =
        Promise.withResolvers<Awaited<ReturnType<Web3AuthClient['getSimpleAccount']>>>();
      spyOn(adapter, 'getSimpleAccount').mockImplementationOnce(() => {
        reading.resolve();
        return account.promise;
      });
      const connecting = chain.connectFromUser();
      await reading.promise;
      await chain.disconnect(false);
      localStorage.setItem(currentWalletKey, 'keplr-extension');
      if (outcome === 'failure') account.reject(new Error('Wallet is disconnected.'));
      else
        account.resolve({
          namespace: 'cosmos',
          chainId: defaultChain.chain_id,
          address: 'old-address',
          username: 'Old user',
        });
      await connecting;
      expect(chain.isWalletDisconnected).toBe(true);
      expect(chain.address).toBeUndefined();
      expect(localStorage.getItem(currentWalletKey)).toBe('keplr-extension');
    }
  );

  test.each(['absent', 'offline'] as const)(
    'automatic chain mounts cannot escalate a concurrent %s restore to OAuth',
    async result => {
      const { wallet, chain } = await makeChainWallet();
      const init = Promise.withResolvers<void>();
      client.init.mockImplementationOnce(() => init.promise);
      localStorage.setItem(currentWalletKey, wallet.walletName);
      const restore = wallet.restore();
      const mount = chain.connect(true);
      const strictModeRemount = chain.connect(true);
      await flush();
      if (result === 'absent') init.resolve();
      else init.reject(new Error('Offline'));
      await Promise.all([restore, mount, strictModeRemount]);
      expect(client.openLogin).not.toHaveBeenCalled();
      expect(chain.isWalletConnected).toBe(false);
      expect(localStorage.getItem(currentWalletKey)).toBe(
        result === 'absent' ? null : wallet.walletName
      );
      // A subsequent user event is the only path allowed to retry interactively.
      mockWorkerHandshake();
      await chain.connectFromUser();
      expect(chain.isWalletConnected).toBe(true);
      expect(client.openLogin).toHaveBeenCalledTimes(1);
    }
  );

  test.each(['remote-error', 'hint-change'] as const)(
    'Cosmos Kit replaces its cached signer after %s',
    async reason => {
      mockWorkerHandshake();
      const { chain, adapter } = await makeChainWallet('email_passwordless');
      await chain.connectFromUser('old@example.com');
      await chain.initOfflineSigner();
      const revoked = chain.offlineSigner!;
      expect((await revoked.getAccounts())[0].address).toBe('test-address');
      if (reason === 'remote-error') {
        client.logout.mockRejectedValueOnce(new Error('Offline'));
        await chain.disconnect(false);
        expect(adapter.logoutResult.kind).toBe('remote-error');
        expect(chain.offlineSigner).toBeUndefined();
      }
      await chain.connectFromUser('new@example.com');
      expect(chain.isWalletConnected).toBe(true);
      expect(chain.offlineSigner).toBeUndefined();
      await chain.initOfflineSigner();
      expect(chain.offlineSigner).not.toBe(revoked);
      expect((await chain.offlineSigner!.getAccounts())[0].address).toBe('test-address');
      await expect(revoked.getAccounts()).rejects.toThrow('disconnected');
    }
  );

  test('lets a popup finish after three minutes without abandoning it', async () => {
    const timer = useClock();
    const popup = Promise.withResolvers<void>();
    client.openLogin.mockImplementationOnce(async () => {
      await popup.promise;
      client.completeConnection();
      return connection;
    });
    mockWorkerHandshake();
    const adapter = new Web3AuthClient(
      { device: 'desktop' },
      options,
      () => undefined,
      new SessionCoordinator()
    );
    const login = adapter.login(loginRequest('google'));
    await flush();
    timer.tick(180000);
    expect(adapter.ready).toBe(false);
    expect(client.logout).not.toHaveBeenCalled();
    popup.resolve();
    await login;
    expect(adapter.ready).toBe(true);
    expect(client.logout).not.toHaveBeenCalled();
  });

  test('cancelled popup cannot publish keys or overlap another login method', async () => {
    const coordinator = new SessionCoordinator();
    const popup = Promise.withResolvers<void>();
    client.openLogin.mockImplementationOnce(async () => {
      await popup.promise;
      client.completeConnection();
      return connection;
    });
    const adapter = new Web3AuthClient(
      { device: 'desktop' },
      options,
      () => undefined,
      coordinator
    );
    const login = adapter.login(loginRequest('google')).catch(error => error);
    await flush();
    await adapter.disconnect();
    expect(adapter.ready).toBe(false);
    expect(adapter.logoutResult.kind).toBe('cancelled');
    expect(client.logout).not.toHaveBeenCalled();
    const other = new Web3AuthClient(
      { device: 'desktop' },
      { ...options, loginProvider: 'twitter' },
      () => undefined,
      coordinator
    );
    await expect(other.login(loginRequest('twitter'))).rejects.toThrow('Another sign-in');
    popup.resolve();
    expect((await login).message).toBe('Login cancelled.');
    expect(client.logout).toHaveBeenCalledTimes(1);
    expect(ethereumProvider.request).not.toHaveBeenCalled();
    expect(adapter.ready).toBe(false);
    expect(localStorage.getItem(logoutKey(options))).toBe('true');
  });

  test.each(['initialization', 'logout'] as const)(
    'disconnect destroys local signing state when remote %s fails',
    async failure => {
      mockWorkerHandshake();
      const adapter = new Web3AuthClient(
        { device: 'desktop' },
        options,
        () => defaultChain,
        new SessionCoordinator()
      );
      await adapter.login(loginRequest('google'));
      await adapter.connect(defaultChain.chain_id);
      const retainedSigner = adapter.getOfflineSigner(defaultChain.chain_id);
      expect(retainedSigner).toBeDefined();
      if (failure === 'initialization')
        client.init.mockImplementationOnce(async () => {
          client.connected = false;
          client.connection = null;
          client.status = CONNECTOR_STATUS.NOT_READY;
          throw new Error('Offline');
        });
      else client.logout.mockRejectedValueOnce(new Error('Remote logout failed'));
      await adapter.disconnect();
      expect(adapter.ready).toBe(false);
      expect(() => adapter.getOfflineSigner(defaultChain.chain_id)).toThrow('disconnected');
      expect(adapter.logoutResult.kind).toBe('remote-error');
      await expect(retainedSigner.getAccounts()).rejects.toThrow('disconnected');
      expect(localStorage.getItem(logoutKey(options))).toBe('true');
      const reload = new Web3AuthClient(
        { device: 'desktop' },
        options,
        () => undefined,
        new SessionCoordinator()
      );
      expect(await reload.restore()).toEqual({ kind: 'absent' });
    }
  );

  test('disconnect revokes an in-flight signature even if its prompt is approved later', async () => {
    mockWorkerHandshake();
    const approval = Promise.withResolvers<boolean>();
    const prompted = Promise.withResolvers<void>();
    const adapter = new Web3AuthClient(
      { device: 'desktop' },
      {
        ...options,
        promptSign: async () => {
          prompted.resolve();
          return approval.promise;
        },
      },
      () => defaultChain,
      new SessionCoordinator()
    );
    await adapter.login(loginRequest('google'));
    await adapter.connect(defaultChain.chain_id);
    const signature = adapter
      .getOfflineSigner(defaultChain.chain_id)
      .signAmino('test-address', {
        chain_id: defaultChain.chain_id,
        account_number: '0',
        sequence: '0',
        fee: { amount: [], gas: '0' },
        msgs: [],
        memo: '',
      })
      .catch(error => error);
    await prompted.promise;
    await adapter.disconnect();
    expect((await signature).message).toContain('disconnected');
    approval.resolve(true);
    await flush();
    // Only the two initialization handshakes reached the worker; no signing request.
    expect(sendAndListenOnce).toHaveBeenCalledTimes(2);
  });

  test('the shared coordinator invalidates the previous method signing capability', async () => {
    mockWorkerHandshake();
    const coordinator = new SessionCoordinator();
    const google = new Web3AuthClient(
      { device: 'desktop' },
      options,
      () => defaultChain,
      coordinator
    );
    await google.login(loginRequest('google'));
    await google.connect(defaultChain.chain_id);
    const twitter = new Web3AuthClient(
      { device: 'desktop' },
      { ...options, loginProvider: 'twitter' },
      () => defaultChain,
      coordinator
    );
    await twitter.login(loginRequest('twitter'));
    await twitter.connect(defaultChain.chain_id);
    expect(google.ready).toBe(false);
    expect(() => google.getOfflineSigner(defaultChain.chain_id)).toThrow('disconnected');
    expect(twitter.ready).toBe(true);
    client.logout.mockClear();
    await google.disconnect();
    expect(client.logout).not.toHaveBeenCalled();
    expect(twitter.ready).toBe(true);
  });

  test.each(['sms_passwordless', 'email_passwordless'] as const)(
    'accepts an authenticated %s result with an opaque user ID',
    async provider => {
      mockWorkerHandshake();
      client.openLogin.mockImplementationOnce(async () => {
        client.userInfo = {
          ...client.userInfo,
          authConnection: provider,
          userId: 'opaque-provider-subject',
          email: '',
        };
        client.completeConnection();
        return connection;
      });
      const adapter = new Web3AuthClient(
        { device: 'desktop' },
        { ...options, loginProvider: provider },
        () => undefined,
        new SessionCoordinator()
      );
      const request = loginRequest(
        provider,
        provider === 'sms_passwordless' ? '+44-07911123456' : 'user@example.com'
      );
      await adapter.login(request);
      await adapter.login(request);
      expect(adapter.ready).toBe(true);
      expect(client.openLogin).toHaveBeenCalledTimes(1);
      expect(client.logout).not.toHaveBeenCalled();
    }
  );

  test('an explicit click retries a concurrent transient restore failure', async () => {
    const init = Promise.withResolvers<void>();
    client.init.mockImplementationOnce(() => init.promise);
    mockWorkerHandshake();
    const adapter = new Web3AuthClient(
      { device: 'desktop' },
      options,
      () => undefined,
      new SessionCoordinator()
    );
    const silent = adapter.restore().catch(error => error);
    const click = adapter.login(loginRequest('google'));
    init.reject(new Error('Network unavailable'));
    await Promise.all([silent, click]);
    expect(adapter.ready).toBe(true);
    expect(client.init).toHaveBeenCalledTimes(2);
    expect(client.openLogin).toHaveBeenCalledTimes(1);
  });

  test('invalid configuration leaves restore safe without a client', async () => {
    const wallet = new Web3AuthWallet(
      {
        ...web3AuthWalletInfo,
        name: 'web3auth_google',
        options: {
          ...options,
          client: {
            ...options.client,
            web3AuthNetwork: 'invalid' as typeof options.client.web3AuthNetwork,
          },
        },
      },
      new SessionCoordinator()
    );
    wallet.setChains([]);
    wallet.setEnv({ device: 'desktop' });
    await wallet.initClient();
    expect(wallet.client).toBeUndefined();
    expect(await wallet.restore()).toBe(false);
    expect(client.init).not.toHaveBeenCalled();
  });

  test('Back from an abandoned redirect clears an empty attempt quietly', async () => {
    const wallet = makeWallet();
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
    await wallet.initClient();
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
    expect(wallet.state).not.toBe(State.Error);
    expect(client.openLogin).not.toHaveBeenCalled();
  });

  test('preserves string SDK rejection messages', async () => {
    client.openLogin.mockRejectedValueOnce('OTP was cancelled');
    await expect(connectClientAndProvider(false, options)).rejects.toThrow('OTP was cancelled');
  });

  test('extracts the Cosmos signing provider from a fresh v11 connection', async () => {
    const result = await connectClientAndProvider(false, options);

    expect(result.client).toBe(true);
    expect<unknown>(result.provider).toBe(ethereumProvider);
    await expect(result.provider?.request({ method: 'private_key' })).resolves.toBe(privateKey);
    expect(client.openLogin).toHaveBeenCalledWith(WALLET_CONNECTORS.AUTH, {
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
      expect(client.openLogin).not.toHaveBeenCalled();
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
        () => undefined,
        new SessionCoordinator()
      );

      await adapter.restore();

      expect(adapter.ready).toBe(true);
      expect(client.openLogin).not.toHaveBeenCalled();
      expect(ethereumProvider.request).toHaveBeenCalledWith({ method: 'private_key' });
    }
  );

  test.each(['email_passwordless', 'sms_passwordless'] as const)(
    'still requires a login hint to start a fresh %s login',
    async loginProvider => {
      await expect(connectClientAndProvider(true, { ...options, loginProvider })).rejects.toThrow(
        'Enter your email or phone number'
      );

      expect(client.openLogin).not.toHaveBeenCalled();
      expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
    }
  );

  test('logs out an authorized session without the restoration timeout', async () => {
    restoreSession();
    const timer = useClock();
    const adapter = new Web3AuthClient(
      { device: 'mobile' },
      options,
      () => undefined,
      new SessionCoordinator()
    );

    await adapter.disconnect();

    expect(client.logout).toHaveBeenCalledWith({ cleanup: false });
    expect(client.openLogin).not.toHaveBeenCalled();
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
    expect(client.openLogin).not.toHaveBeenCalled();
    expect(localStorage.getItem(currentWalletKey)).toBeNull();
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
    expect(wallet.client).toBeInstanceOf(Web3AuthClient);

    // After silent restoration fails, an explicit login can still proceed.
    mockWorkerHandshake();
    await (wallet.client as Web3AuthClient).login(loginRequest('google'));
    expect(client.openLogin).toHaveBeenCalledTimes(1);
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
    window.location.href = 'https://wallet.test/account?keep=yes';
    window.history.replaceState({ retained: true }, '', window.location.href);
    window.location.hash = new URLSearchParams({
      b64Params: Buffer.from(JSON.stringify(callback)).toString('base64'),
    }).toString();

    await wallet.initClient();

    expect((wallet.client as Web3AuthClient).ready).toBe(true);
    expect(connect).toHaveBeenCalledWith(true);
    expect(client.openLogin).not.toHaveBeenCalled();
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
    expect(client.openLogin).not.toHaveBeenCalled();
  });

  test('preserves a saved wallet and exposes SDK initialization failures without starting OAuth', async () => {
    const wallet = makeWallet();
    localStorage.setItem(currentWalletKey, wallet.walletName);
    client.init.mockRejectedValueOnce(new Error('Session unavailable'));

    await wallet.initClient();
    await wallet.restore();

    expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
    expect(wallet.message).toBe('Unable to complete sign-in. Please try again.');
    expect(wallet.state).toBe(State.Error);
    expect(client.openLogin).not.toHaveBeenCalled();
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
    expect(wallet.getChainWallet(defaultChain.chain_name)?.message).toBe(
      'Unable to complete sign-in. Please try again.'
    );
    expect(client.openLogin).not.toHaveBeenCalled();
    expect(client.init).toHaveBeenCalledTimes(1);

    // Retry the same available client after the network recovers.
    restoreSession();
    mockWorkerHandshake();
    await (wallet.client as Web3AuthClient).login(loginRequest('google'));
    expect((wallet.client as Web3AuthClient).ready).toBe(true);
    expect(client.openLogin).not.toHaveBeenCalled();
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
    expect(client.openLogin).not.toHaveBeenCalled();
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
    expect(wallet.message).toContain('Sign-in is still preparing');
    expect(wallet.state).toBe(State.Error);
    expect(localStorage.getItem(currentWalletKey)).toBe(wallet.walletName);
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBe('google');
    expect(client.cleanup).not.toHaveBeenCalled();
    expect(client.openLogin).not.toHaveBeenCalled();
    expect(client.eventNames().length).toBeGreaterThan(0);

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
    expect(client.openLogin).not.toHaveBeenCalled();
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
    expect(client.openLogin).not.toHaveBeenCalled();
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
    const adapter = new Web3AuthClient(
      { device: 'mobile' },
      options,
      () => undefined,
      new SessionCoordinator()
    );
    const silent = adapter.restore().catch(error => error);
    const click = adapter.login(loginRequest('google'));
    init.resolve();
    await Promise.all([silent, click]);

    expect(adapter.ready).toBe(true);
    expect(client.openLogin).toHaveBeenCalledTimes(1);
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
    expect(wallet.message).toBe('Unable to complete sign-in. Please try again.');
    expect(wallet.state).toBe(State.Error);
    expect(client.openLogin).not.toHaveBeenCalled();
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
      expect(client.openLogin).toHaveBeenCalledWith(WALLET_CONNECTORS.AUTH, {
        authConnection: loginProvider,
        loginHint: hint,
      });
      expect(client.logout.mock.invocationCallOrder[0]).toBeLessThan(
        client.openLogin.mock.invocationCallOrder[0]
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
    await expect(result).rejects.toThrow('different login method');
    expect(client.logout).not.toHaveBeenCalled();
    expect(client.openLogin).not.toHaveBeenCalled();
    expect(ethereumProvider.request).not.toHaveBeenCalled();
  });

  test('changing an email hint replaces an already prepared account', async () => {
    mockWorkerHandshake();
    const adapter = new Web3AuthClient(
      { device: 'desktop' },
      { ...options, loginProvider: 'email_passwordless' },
      () => undefined,
      new SessionCoordinator()
    );
    await adapter.login(loginRequest('email_passwordless', 'old@example.com'));
    await adapter.login(loginRequest('email_passwordless', 'new@example.com'));

    expect(client.logout).toHaveBeenCalledTimes(1);
    expect(client.openLogin).toHaveBeenCalledTimes(2);
    expect(client.openLogin).toHaveBeenLastCalledWith(WALLET_CONNECTORS.AUTH, {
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
    expect(client.openLogin).not.toHaveBeenCalled();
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
    expect(client.openLogin).not.toHaveBeenCalled();
  });

  test.each([
    { sessionId: 'test-session', error: 'access_denied' },
    { nonce: 'test-nonce', loginParams: '{}', error: 'access_denied' },
  ])('does not connect a rejected callback: %j', async callback => {
    const wallet = makeWallet();
    const connect = spyOn(wallet, 'connect').mockResolvedValue(undefined);
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
    window.location.href = 'https://wallet.test/account?keep=yes';
    window.history.replaceState({ retained: true }, '', window.location.href);
    window.location.hash = new URLSearchParams({
      b64Params: Buffer.from(JSON.stringify(callback)).toString('base64'),
    }).toString();

    await wallet.initClient();

    expect(connect).not.toHaveBeenCalled();
    expect(client.init).not.toHaveBeenCalled();
    expect(client.openLogin).not.toHaveBeenCalled();
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('?keep=yes');
    expect(window.history.state.retained).toBe(true);
    mockWorkerHandshake();
    await (wallet.client as Web3AuthClient).login(loginRequest('google'));
    expect((wallet.client as Web3AuthClient).ready).toBe(true);
  });

  test('a rejected redirect retains its cancellation message through Cosmos Kit restoration', async () => {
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
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
    window.location.hash = 'error=access_denied';
    try {
      await manager.onMounted();
      expect(wallet.message).toBe('Login was not completed. Please try again.');
      expect(localStorage.getItem(currentWalletKey)).toBeNull();
      expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
      expect(client.init).not.toHaveBeenCalled();
    } finally {
      manager.onUnmounted();
    }
  });

  test('does not restart OAuth when the SDK cannot restore a redirect callback', async () => {
    const wallet = makeWallet();
    const connect = spyOn(wallet, 'connect').mockResolvedValue(undefined);
    localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, 'google');
    window.location.hash = 'nonce=test-nonce&loginParams=%7B%7D';

    await wallet.initClient();

    expect(client.init).toHaveBeenCalledTimes(1);
    expect(client.openLogin).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY)).toBeNull();
  });

  test('does not start a new login while disconnecting an expired session', async () => {
    const result = await connectClientAndProvider(true, options, { dontAttemptLogin: true });

    expect(result.provider).toBeNull();
    expect(client.openLogin).not.toHaveBeenCalled();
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

      expect(client.openLogin).toHaveBeenCalledWith(WALLET_CONNECTORS.AUTH, {
        authConnection: loginProvider,
        loginHint: 'existing-login-hint',
      });
    }
  );

  test('rejects an SDK result with no authorized signing provider', async () => {
    client.openLogin.mockResolvedValueOnce(null);
    await expect(connectClientAndProvider(false, options)).rejects.toThrow(
      'did not provide a signing wallet'
    );
  });

  test('propagates login failures', async () => {
    const error = new Error('Login cancelled');
    client.openLogin.mockRejectedValueOnce(error);

    await expect(connectClientAndProvider(false, options)).rejects.toBe(error);
  });

  test('clears the pending redirect after a login failure', async () => {
    client.openLogin.mockRejectedValueOnce(new Error('Login cancelled'));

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
