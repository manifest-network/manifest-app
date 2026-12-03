import type { PromptSign, SignData } from '@cosmos-kit/web3auth/esm/extension/types';
import type { AUTH_CONNECTION_TYPE, Web3AuthOptions } from '@web3auth/modal';

export type { SignData };
export type PasswordlessProvider = 'email_passwordless' | 'sms_passwordless';
export type SocialProvider = Exclude<AUTH_CONNECTION_TYPE, PasswordlessProvider>;

// Only the validated constructor can create a passwordless login request.
declare const loginHintBrand: unique symbol;
type LoginHint = string & { readonly [loginHintBrand]: true };
export type LoginRequest =
  | { readonly kind: 'social'; readonly provider: SocialProvider }
  | {
      readonly kind: 'passwordless';
      readonly provider: PasswordlessProvider;
      readonly hint: LoginHint;
    };

export function loginRequest(provider: AUTH_CONNECTION_TYPE, hint?: string): LoginRequest {
  if (provider === 'email_passwordless' || provider === 'sms_passwordless') {
    if (!hint?.trim()) throw new Error('Enter your email or phone number to log in.');
    return { kind: 'passwordless', provider, hint: hint.trim() as LoginHint };
  }
  return { kind: 'social', provider };
}

export function sameLogin(a: LoginRequest, b: LoginRequest): boolean {
  return (
    a.provider === b.provider &&
    (a.kind === 'social' || (b.kind === 'passwordless' && a.hint === b.hint))
  );
}

export type Web3AuthClientOptions = {
  loginProvider: AUTH_CONNECTION_TYPE;
  client: Web3AuthOptions;
  forceType?: 'popup' | 'redirect';
  promptSign: PromptSign;
};

export type RestoreResult = { readonly kind: 'restored' } | { readonly kind: 'absent' };
export type LogoutResult =
  | { readonly kind: 'disconnected' }
  | { readonly kind: 'cancelled' }
  | {
      readonly kind: 'remote-error';
      readonly error: Error;
      readonly recovery: 'retry' | 'wait-or-reload';
    };

export function logoutFailureMessage(
  result: Extract<LogoutResult, { kind: 'remote-error' }>
): string {
  return result.recovery === 'wait-or-reload'
    ? 'Disconnected on this device. Remote sign-out is still pending. Please wait and retry, or reload this page before signing in.'
    : 'Disconnected on this device. Remote sign-out could not finish. Reconnect to finish signing out before signing in again.';
}

// The UI presents this one-shot continuation and returns a way to dismiss it.
// It never receives the SDK or authority to publish an authenticated session.
export type PopupPromptReason = 'ready' | 'popup-blocked';
export type PopupPrompt = (continueLogin: () => void, reason: PopupPromptReason) => () => void;
export type LoginPhase = 'preparing' | 'interactive' | 'finishing';
export type LoginInteraction = {
  readonly prompt: PopupPrompt;
  readonly onPhase: (phase: LoginPhase) => void;
};

export class LoginCancelledError extends Error {
  constructor() {
    super('Login cancelled.');
  }
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
