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
import { type LoginRequest, type PopupPrompt, type Web3AuthClientOptions, asError } from './types';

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
      void connection.catch(() => {});
      return Promise.reject(new Error('Sign-in could not start. Please try again.'));
    }
    return attempt.interact(() => connection);
  }
}

function storedAuthSession(sdk: Web3Auth) {
  const connector = sdk.getConnector(WALLET_CONNECTORS.AUTH);
  const auth = connector && 'authInstance' in connector ? connector.authInstance : undefined;
  if (!auth || typeof auth !== 'object' || !('sessionId' in auth) || !auth.sessionId) return;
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

async function clearSession(resources: SdkResources): Promise<void> {
  const { sdk } = resources;
  // Connector disconnection and Auth logout are distinct SDK states. In
  // particular, SDK.logout cannot clear an Auth session after failed rehydration.
  const auth = storedAuthSession(sdk);
  const task = resources.mutation(
    (async () => {
      // Keep connector references until resource cleanup. cleanup:true discards
      // the iframe reference without removing the iframe from the document.
      if (sdk.connected) await sdk.logout({ cleanup: false });
      else if (auth) await auth.logout();
      if (auth?.sessionId || storedAuthSession(sdk))
        throw new Error('The previous login could not be cleared. Please try signing out again.');
    })()
  );
  const message =
    'Remote logout is still pending. Please wait and retry, or reload this page before signing in.';
  await withTimeout(task, 60000, message, () => new UnsettledSessionError(message, task));
}

// Construction checks the SDK boundary once. Signing code only accepts this
// capability; READY/CONNECTING SDKs cannot be passed to the worker initializer.
export class AuthorizedSession {
  readonly #authorized = true;
  private constructor(
    readonly sdk: Web3Auth,
    readonly provider: IProvider,
    readonly userInfo: UserInfo,
    private readonly resources: SdkResources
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
    return new AuthorizedSession(sdk, sdk.connection.ethereumProvider, userInfo, resources);
  }
  async logout(): Promise<void> {
    await clearSession(this.resources);
  }
  dispose(): void {
    this.resources.dispose();
  }
}

async function initialize(
  isMobile: boolean,
  options: Web3AuthClientOptions,
  attempt: Attempt
): Promise<SdkResources> {
  attempt.check();
  const uxMode =
    options.forceType === 'redirect' || (isMobile && !options.forceType)
      ? UX_MODE.REDIRECT
      : UX_MODE.POPUP;
  const sdk = new Web3Auth({ ...options.client, uiConfig: { ...options.client.uiConfig, uxMode } });
  const resources = new SdkResources(sdk);
  const controller = new AbortController();
  await new Promise<void>((resolve, reject) => {
    let started = false;
    let settled = false;
    let rehydrationError: Error | undefined;
    const events = [
      CONNECTOR_EVENTS.READY,
      CONNECTOR_EVENTS.CONNECTED,
      CONNECTOR_EVENTS.AUTHORIZED,
    ];
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      events.forEach(event => sdk.off(event, check));
      sdk.off(CONNECTOR_EVENTS.ERRORED, fail);
      sdk.off(CONNECTOR_EVENTS.REHYDRATION_ERROR, rehydrationFailed);
      attempt.signal.removeEventListener('abort', cancel);
      if (error) {
        controller.abort();
        resources.dispose();
        reject(error);
      } else resolve();
    };
    const check = () => {
      if (!started) return;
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
    const fail = (error: unknown) => finish(asError(error));
    const rehydrationFailed = (error: unknown) => {
      rehydrationError = asError(error);
      check();
    };
    const cancel = () => finish(asError(attempt.signal.reason));
    const timer = setTimeout(
      () => finish(new Error('Login timed out. Please check your connection and try again.')),
      60000
    );
    events.forEach(event => sdk.on(event, check));
    sdk.on(CONNECTOR_EVENTS.ERRORED, fail);
    sdk.on(CONNECTOR_EVENTS.REHYDRATION_ERROR, rehydrationFailed);
    attempt.signal.addEventListener('abort', cancel, { once: true });
    resources.onChange = check;
    Promise.resolve()
      .then(() => sdk.init({ signal: controller.signal }))
      .then(() => {
        started = true;
        check();
      }, fail)
      .finally(() => resources.initialized());
  });
  try {
    attempt.check();
    return resources;
  } catch (error) {
    resources.dispose();
    throw error;
  }
}

export async function restoreBrowserSession(
  isMobile: boolean,
  options: Web3AuthClientOptions,
  attempt: Attempt
): Promise<{ kind: 'absent' } | { kind: 'present'; session: AuthorizedSession }> {
  if (localStorage.getItem(logoutKey(options))) {
    // No SDK initialization is needed, so represent absence without a login client.
    return { kind: 'absent' };
  }
  const resources = await initialize(isMobile, options, attempt);
  const { sdk } = resources;
  try {
    if (!sdk.connected) {
      if (storedAuthSession(sdk))
        throw new Error('Unable to restore the saved login session. Please sign in again.');
      resources.dispose();
      return { kind: 'absent' };
    }
    const session = await AuthorizedSession.from(resources);
    if (session.userInfo.authConnection !== options.loginProvider) {
      throw new Error(
        'The saved session belongs to a different login method. Please connect again.'
      );
    }
    return { kind: 'present', session };
  } catch (error) {
    resources.dispose();
    throw error;
  }
}

export async function loginBrowserSession(
  isMobile: boolean,
  options: Web3AuthClientOptions,
  request: LoginRequest,
  attempt: Attempt,
  prompt?: PopupPrompt
): Promise<AuthorizedSession> {
  const resources = await initialize(isMobile, options, attempt);
  const { sdk } = resources;
  const redirect = options.forceType === 'redirect' || (isMobile && !options.forceType);
  try {
    // A typed passwordless request always authenticates the supplied hint. We do
    // not infer identity from undocumented phone/email formatting in getUserInfo.
    if (sdk.connected) {
      const session = await AuthorizedSession.from(resources);
      if (
        request.kind === 'social' &&
        session.userInfo.authConnection === request.provider &&
        !localStorage.getItem(logoutKey(options))
      ) {
        return session;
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
    if (attempt.signal.aborted) {
      await session.logout();
      attempt.check();
    }
    if (session.userInfo.authConnection !== request.provider) {
      await session.logout();
      throw new Error('The login returned a different login method. Please try again.');
    }
    localStorage.removeItem(logoutKey(options));
    if (redirect) localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
    return session;
  } catch (error) {
    resources.dispose();
    if (redirect) localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
    throw asError(error);
  }
}

export async function logoutBrowserSession(
  isMobile: boolean,
  options: Web3AuthClientOptions,
  attempt: Attempt
): Promise<void> {
  const resources = await initialize(isMobile, options, attempt);
  try {
    await clearSession(resources);
  } finally {
    resources.dispose();
  }
}
