// Compile-only regression checks: these invalid programs must remain rejected.
import type { IProvider, Web3Auth } from '@web3auth/modal';

import type { Web3AuthOperationView } from '@/components/react/useWeb3AuthOperation';
import type { Web3AuthClient } from '@/lib/web3auth/client';
import { Attempt, UnsettledSessionError } from '@/lib/web3auth/operation';
import type { SdkResources } from '@/lib/web3auth/resources';
import { AuthorizedSession, type UserInfo, loginBrowserSession } from '@/lib/web3auth/sdk';
import { SigningSession } from '@/lib/web3auth/signing';
import {
  type LoginRequest,
  type LogoutResult,
  type RestoreResult,
  SignInError,
  type Web3AuthClientOptions,
  loginRequest,
} from '@/lib/web3auth/types';
import type { Web3AuthChainWallet } from '@/lib/web3auth/wallet';

declare const sdk: Web3Auth;
declare const provider: IProvider;
declare const userInfo: UserInfo;
declare const restored: RestoreResult;
declare const client: Web3AuthClient;

// @ts-expect-error Raw SDK prose cannot be marked as application-owned wording.
new SignInError('Wallet connector is not ready yet');
if (restored.kind !== 'restored') {
  // @ts-expect-error Failure to restore may mean busy; it does not establish absence.
  const absence: Extract<RestoreResult, { kind: 'absent' }> = restored;
  void absence;
}

// @ts-expect-error ADR-36 is not supported by the worker's chain-bound signer.
client.signArbitrary('chain', 'address', 'message');

// @ts-expect-error Readiness is derived from owned signing resources, never set independently.
client.ready = true;

// @ts-expect-error Interactive login requires an explicit typed request.
client.login();
// @ts-expect-error Core's automatic connect cannot carry interactive permission.
client.connect('chain', loginRequest('google'));

// @ts-expect-error A passwordless request must carry a validated, nonempty hint.
const missingHint: LoginRequest = { kind: 'passwordless', provider: 'sms_passwordless' };
const uncheckedHint: LoginRequest = {
  kind: 'passwordless',
  provider: 'email_passwordless',
  // @ts-expect-error Arbitrary strings cannot bypass loginRequest's validation.
  hint: '',
};
// @ts-expect-error A raw SDK may be READY or CONNECTING; it is not signing authority.
SigningSession.prepare(sdk, new Attempt(), async () => true);
// @ts-expect-error Authorization capabilities cannot be directly constructed.
new AuthorizedSession(provider, userInfo);
// @ts-expect-error Authorization must retain a resource owner for SDK cleanup.
AuthorizedSession.from(sdk);
// @ts-expect-error An unsettled mutation must carry the work that still owns the session.
new UnsettledSessionError('logout');
// @ts-expect-error Pending work has a typed reason, never a cancellation/error message.
new UnsettledSessionError('Login cancelled.', Promise.resolve());
// @ts-expect-error Matching public fields cannot forge the authorization capability.
const forged: AuthorizedSession = { provider, userInfo };
// @ts-expect-error Absence is an outcome, not a session containing a provider.
restored.provider;

const request: LoginRequest = loginRequest('email_passwordless', 'user@example.com');
void [missingHint, uncheckedHint, request, forged];

declare const wallet: Web3AuthChainWallet;
const logoutWithContinue: Web3AuthOperationView = {
  kind: 'logout',
  wallet,
  // @ts-expect-error Logout cannot offer a login continuation.
  stage: { kind: 'continue', resume() {} },
};
const missingContinuation: Web3AuthOperationView = {
  kind: 'login',
  wallet,
  // @ts-expect-error A Continue view must carry the click capability.
  stage: { kind: 'continue' },
};
void [logoutWithContinue, missingContinuation];

declare const options: Web3AuthClientOptions;
// @ts-expect-error Browser authorization requires a scoped consumer.
loginBrowserSession(false, options, loginRequest('google'), new Attempt());
declare const authorized: AuthorizedSession;
// @ts-expect-error Signing consumers cannot dispose resources owned by the scope.
authorized.dispose();
// @ts-expect-error Signing consumers cannot independently mutate the browser session.
authorized.logout();

// @ts-expect-error Signing consumers receive no raw SDK/session-mutation authority.
authorized.sdk;

declare const resources: SdkResources;
// @ts-expect-error Mutation ownership must be acquired before work starts.
resources.clearSession(Promise.resolve());

// @ts-expect-error A logout failure must select contextual recovery, not expose raw SDK prose.
const unclassifiedLogout: LogoutResult = {
  kind: 'remote-error',
  error: new Error('Login timed out'),
};
void unclassifiedLogout;
