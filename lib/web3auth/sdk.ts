import {
  CONNECTOR_EVENTS,
  CONNECTOR_INITIAL_AUTHENTICATION_MODE,
  CONNECTOR_STATUS,
  type IProvider,
  UX_MODE,
  WALLET_CONNECTORS,
  Web3Auth,
} from '@web3auth/modal';

import { duringRedirect, openWithUserActivation } from './browser';
import { Attempt, UnsettledSessionError, withTimeout } from './operation';
import { SdkResources } from './resources';
import {
  LoginCancelledError,
  type LoginRequest,
  type PopupPrompt,
  SignInError,
  type Web3AuthClientOptions,
  asError,
} from './types';

export const WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY = '__cosmos-kit_web3auth_redirect_auto_connect';
export type UserInfo = Awaited<ReturnType<Web3Auth['getUserInfo']>>;
export const logoutKey = (options: Web3AuthClientOptions) =>
  `manifest:web3auth:logged-out:${options.client.web3AuthNetwork}:${options.client.clientId}`;

const usable = (sdk: Web3Auth) =>
  sdk.status === CONNECTOR_STATUS.AUTHORIZED ||
  (sdk.coreOptions.initialAuthenticationMode ===
    CONNECTOR_INITIAL_AUTHENTICATION_MODE.CONNECT_ONLY &&
    sdk.status === CONNECTOR_STATUS.CONNECTED);

// SDK READY is not evidence that its Auth connector initialized successfully.
// Only this checked capability can start an interactive connection.
class ReadyAuth {
  private constructor(private readonly sdk: Web3Auth) {}
  static from(sdk: Web3Auth): ReadyAuth {
    if (sdk.getConnector(WALLET_CONNECTORS.AUTH)?.status !== CONNECTOR_STATUS.READY)
      throw new Error('Unable to initialize sign-in. Please try again.');
    return new ReadyAuth(sdk);
  }
  open(request: LoginRequest, attempt: Attempt) {
    // Recheck immediately before the click continuation uses the capability.
    ReadyAuth.from(this.sdk);
    attempt.check();
    let started = false;
    const acknowledge = () => {
      started = true;
    };
    this.sdk.once(CONNECTOR_EVENTS.CONNECTING, acknowledge);
    let connection: ReturnType<Web3Auth['connectTo']>;
    try {
      connection = this.sdk.connectTo(WALLET_CONNECTORS.AUTH, {
        authConnection: request.provider,
        loginHint: request.kind === 'passwordless' ? request.hint : undefined,
      });
    } finally {
      this.sdk.off(CONNECTOR_EVENTS.CONNECTING, acknowledge);
    }
    // The pinned connector emits CONNECTING synchronously, before invoking
    // OAuth. Do not wait forever on connectTo when it discards a preflight error.
    if (!started) {
      void connection.catch(error => console.error('Unable to start Web3Auth sign-in:', error));
      return Promise.reject(new Error('Sign-in could not start. Please try again.'));
    }
    return attempt
      .interact(() => connection)
      .catch(error => {
        if (error && typeof error === 'object' && 'code' in error && error.code === 5114)
          throw new LoginCancelledError();
        throw error;
      });
  }
}

function authSessionState(sdk: Web3Auth) {
  const connector = sdk.getConnector(WALLET_CONNECTORS.AUTH);
  const auth = connector && 'authInstance' in connector ? connector.authInstance : undefined;
  if (auth && typeof auth === 'object' && 'sessionId' in auth) return auth;
}

function storedAuthSession(sdk: Web3Auth) {
  const auth = authSessionState(sdk);
  if (!auth?.sessionId) return;
  return {
    get sessionId() {
      return auth.sessionId;
    },
    logout: async () => {
      if (!('logout' in auth) || typeof auth.logout !== 'function')
        throw new Error('Unable to clear the saved login session. Please reload and try again.');
      await auth.logout();
    },
  };
}

export { LOGOUT_TIMEOUT_MS } from './resources';

async function clearSession(resources: SdkResources): Promise<void> {
  const { sdk } = resources;
  // Connector disconnection and Auth logout are distinct SDK states. In
  // particular, SDK.logout cannot clear an Auth session after failed rehydration.
  const auth = storedAuthSession(sdk);
  await resources.clearSession(async () => {
    // Keep connector references until resource cleanup. cleanup:true discards
    // the iframe reference without removing the iframe from the document.
    if (sdk.connected) await sdk.logout({ cleanup: false });
    else if (auth) await auth.logout();
    if (auth?.sessionId || storedAuthSession(sdk))
      throw new Error('The previous login could not be cleared. Please try signing out again.');
  });
}

// Construction checks the SDK boundary once. Signing code only accepts this
// capability; READY/CONNECTING SDKs cannot be passed to the worker initializer.
export class AuthorizedSession {
  readonly #authorized = true;
  private constructor(
    readonly provider: IProvider,
    readonly userInfo: UserInfo
  ) {}
  static async from(resources: SdkResources): Promise<AuthorizedSession> {
    const { sdk } = resources;
    if (!usable(sdk) || !sdk.connection?.ethereumProvider) {
      throw new Error('The login did not provide a signing wallet. Please try again.');
    }
    const userInfo = await withTimeout(
      sdk.getUserInfo(),
      60000,
      'Unable to read your login session. Please try again.'
    );
    return new AuthorizedSession(sdk.connection.ethereumProvider, userInfo);
  }
}

// This scope owns initialization, authentication and key handoff together. Its
// consumer receives authorization, never responsibility for logout or disposal.
type InitializationResult = { kind: 'ready' } | { kind: 'failed'; error: Error };

function requireInitialization(
  result: InitializationResult,
  intent: 'restore' | 'login' | 'logout',
  sdk: Web3Auth
): void {
  if (result.kind === 'ready') return;
  // A failed init can expose a session we can clear. An empty Auth object does
  // not prove absence: Auth may have failed before reading its stored session ID.
  if (intent === 'logout' && (sdk.connected || storedAuthSession(sdk))) return;
  throw result.error;
}

async function withBrowserSession<T>(
  isMobile: boolean,
  options: Web3AuthClientOptions,
  attempt: Attempt,
  intent: 'restore' | 'login' | 'logout',
  consume: (resources: SdkResources) => Promise<T>
): Promise<T> {
  attempt.check();
  const uxMode =
    options.forceType === 'redirect' || (isMobile && !options.forceType)
      ? UX_MODE.REDIRECT
      : UX_MODE.POPUP;
  const resources = new SdkResources(
    new Web3Auth({
      ...options.client,
      uiConfig: { ...options.client.uiConfig, uxMode },
    })
  );
  // Completion and success are different facts. Sign-out may clear a known Auth
  // session even after failed initialization; login/restore require success.
  const initialization = initialize(resources).then(
    () => ({ kind: 'ready' as const }),
    error => ({ kind: 'failed' as const, error: asError(error) })
  );
  let initialized: Awaited<typeof initialization>;
  try {
    // A deadline stops observation, not the SDK. The callback URL may already
    // have been consumed; tearing down Auth here would destroy its result.
    initialized = await withTimeout(
      attempt.read(initialization),
      60000,
      'Session preparation timed out.'
    );
  } catch {
    const drain = initialization.then(async result => {
      try {
        if (intent === 'logout' || attempt.cancellation === 'logout')
          requireInitialization(result, 'logout', resources.sdk);
        if (attempt.signal.aborted || intent === 'logout') await clearSession(resources);
      } finally {
        resources.dispose();
      }
    });
    // Include an unabortable logout that itself exceeded its observation deadline.
    const settled = drain.catch(async failure => {
      if (failure instanceof UnsettledSessionError) return await failure.settled;
      throw failure;
    });
    throw new UnsettledSessionError(
      intent === 'logout' ? 'logout' : attempt.signal.aborted ? 'cancellation' : 'initialization',
      settled
    );
  }
  try {
    attempt.check();
    requireInitialization(initialized, intent, resources.sdk);
    return await consume(resources);
  } catch (error) {
    if (attempt.signal.aborted) throw new LoginCancelledError();
    throw error;
  } finally {
    // Cancellation has one cleanup owner, including before OAuth or during
    // worker preparation. No second SDK is needed to rediscover the session.
    try {
      if (attempt.signal.aborted) await clearSession(resources);
    } finally {
      resources.dispose();
    }
  }
}

async function initialize(resources: SdkResources): Promise<void> {
  const { sdk } = resources;
  await new Promise<void>((resolve, reject) => {
    let started = false;
    let settled = false;
    let rehydrationError: Error | undefined;
    let failure: Error | undefined;
    const events = [
      CONNECTOR_EVENTS.READY,
      CONNECTOR_EVENTS.CONNECTED,
      CONNECTOR_EVENTS.AUTHORIZED,
    ];
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      events.forEach(event => sdk.off(event, check));
      sdk.off(CONNECTOR_EVENTS.ERRORED, fail);
      sdk.off(CONNECTOR_EVENTS.REHYDRATION_ERROR, rehydrationFailed);
      resources.onChange = () => {};
      if (error) reject(error);
      else resolve();
    };
    const check = () => {
      if (!started || resources.authInitializing) return;
      if (failure) {
        finish(failure);
        return;
      }
      if (rehydrationError) {
        // The real connector emits this for an expired cached auth session.
        // A failed connection with a still-present session is an error, not absence.
        const hasSession = storedAuthSession(sdk);
        if (sdk.status === CONNECTOR_STATUS.READY && !sdk.connected && !hasSession) {
          try {
            ReadyAuth.from(sdk);
            finish();
          } catch (error) {
            finish(asError(error));
          }
        } else finish(rehydrationError);
      } else if (usable(sdk)) finish();
      else if (sdk.status === CONNECTOR_STATUS.READY && !sdk.connected) {
        if (resources.authInitializing) return;
        try {
          ReadyAuth.from(sdk);
          finish();
        } catch (error) {
          finish(asError(error));
        }
      } else if (sdk.status === CONNECTOR_STATUS.ERRORED)
        finish(new Error('Unable to initialize your login. Please try again.'));
    };
    const fail = (error: unknown) => {
      failure = asError(error);
      // Another connector can fail while Auth still owns a consumed callback.
      // An error event, like a deadline, is not proof that initialization stopped.
      check();
    };
    const rehydrationFailed = (error: unknown) => {
      rehydrationError = asError(error);
      check();
    };
    events.forEach(event => sdk.on(event, check));
    sdk.on(CONNECTOR_EVENTS.ERRORED, fail);
    sdk.on(CONNECTOR_EVENTS.REHYDRATION_ERROR, rehydrationFailed);
    resources.onChange = check;
    Promise.resolve()
      .then(() => sdk.init())
      .then(
        () => {
          started = true;
          check();
        },
        error => {
          started = true;
          fail(error);
        }
      )
      .finally(() => resources.initialized());
  });
}

export async function restoreBrowserSession<T>(
  isMobile: boolean,
  options: Web3AuthClientOptions,
  attempt: Attempt,
  consume: (session: AuthorizedSession) => Promise<T>
): Promise<{ kind: 'absent' } | { kind: 'suppressed' } | { kind: 'present'; value: T }> {
  if (localStorage.getItem(logoutKey(options))) {
    // Local suppression is not proof of remote absence: a prior sign-out may
    // have failed. An explicit disconnect must still verify/clear that session.
    return { kind: 'suppressed' };
  }
  return withBrowserSession(isMobile, options, attempt, 'restore', async resources => {
    const { sdk } = resources;
    if (!sdk.connected) {
      if (storedAuthSession(sdk)) throw new SignInError('restore');
      return { kind: 'absent' };
    }
    const session = await AuthorizedSession.from(resources);
    if (session.userInfo.authConnection !== options.loginProvider) {
      if (localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY) === options.loginProvider)
        localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
      throw new SignInError('method-mismatch');
    }
    return { kind: 'present', value: await consume(session) };
  });
}

export async function loginBrowserSession<T>(
  isMobile: boolean,
  options: Web3AuthClientOptions,
  request: LoginRequest,
  attempt: Attempt,
  consume: (session: AuthorizedSession) => Promise<T>,
  prompt?: PopupPrompt
): Promise<T> {
  return withBrowserSession(isMobile, options, attempt, 'login', async resources => {
    const { sdk } = resources;
    const redirect = options.forceType === 'redirect' || (isMobile && !options.forceType);
    try {
      // A typed passwordless request always authenticates the supplied hint. We do
      // not infer identity from undocumented phone/email formatting in getUserInfo.
      if (sdk.connected && request.kind === 'social' && !localStorage.getItem(logoutKey(options))) {
        // Profile reuse is optional. An unreadable old profile must not prevent
        // an explicit login from clearing that session and authenticating again.
        const session = await attempt
          .read(AuthorizedSession.from(resources))
          .catch(() => undefined);
        attempt.check();
        if (session?.userInfo.authConnection === request.provider) {
          return await consume(session);
        }
      }
      await clearSession(resources);
      attempt.check();
      if (redirect) {
        // Redirect connectTo never returns on this page. Allow the new callback to
        // restore only after any old connected session has been logged out above.
        localStorage.removeItem(logoutKey(options));
        // Persist only the configured method, never data from a passwordless request.
        localStorage.setItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY, options.loginProvider);
      }
      // The SDK owns popup completion/cancellation. A second timer would abandon
      // an OTP/MFA flow while it can still persist a successful session.
      const ready = ReadyAuth.from(sdk);
      const open = () => ready.open(request, attempt);
      if (redirect) await duringRedirect(open, attempt);
      else await openWithUserActivation(open, attempt, prompt);
      const session = await AuthorizedSession.from(resources);
      attempt.check();
      if (session.userInfo.authConnection !== request.provider) {
        await clearSession(resources);
        throw new Error('The login returned a different login method. Please try again.');
      }
      localStorage.removeItem(logoutKey(options));
      if (redirect) localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
      return await consume(session);
    } catch (error) {
      if (redirect) localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
      throw asError(error);
    }
  });
}

export async function logoutBrowserSession(
  isMobile: boolean,
  options: Web3AuthClientOptions,
  attempt: Attempt
): Promise<void> {
  await withBrowserSession(isMobile, options, attempt, 'logout', clearSession);
}
