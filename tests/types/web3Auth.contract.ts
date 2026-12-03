// Compile-only regression checks: these invalid programs must remain rejected.
import type { IProvider, Web3Auth } from '@web3auth/modal';

import type { Web3AuthOperationView } from '@/components/react/useWeb3AuthOperation';
import type { Web3AuthClient } from '@/lib/web3auth/client';
import { Attempt, UnsettledSessionError } from '@/lib/web3auth/operation';
import { AuthorizedSession, type UserInfo } from '@/lib/web3auth/sdk';
import { SigningSession } from '@/lib/web3auth/signing';
import { type LoginRequest, type RestoreResult, loginRequest } from '@/lib/web3auth/types';
import type { Web3AuthChainWallet } from '@/lib/web3auth/wallet';

declare const sdk: Web3Auth;
declare const provider: IProvider;
declare const userInfo: UserInfo;
declare const restored: RestoreResult;
declare const client: Web3AuthClient;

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
new AuthorizedSession(sdk, provider, userInfo);
// @ts-expect-error Authorization must retain a resource owner for SDK cleanup.
AuthorizedSession.from(sdk);
// @ts-expect-error An unsettled mutation must carry the work that still owns the session.
new UnsettledSessionError('Remote cleanup is pending');
// @ts-expect-error Matching public fields cannot forge the authorization capability.
const forged: AuthorizedSession = { sdk, provider, userInfo, async logout() {} };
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
