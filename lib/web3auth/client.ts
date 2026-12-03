import type { Chain } from '@chain-registry/types';
import type { DappEnv, WalletClient } from '@cosmos-kit/core';
import { makeADR36AminoSignDoc } from '@keplr-wallet/cosmos';

import { SessionCoordinator, withTimeout } from './operation';
import {
  WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY,
  loginBrowserSession,
  logoutBrowserSession,
  logoutKey,
  restoreBrowserSession,
} from './sdk';
import { SigningSession } from './signing';
import {
  LoginCancelledError,
  type LoginRequest,
  type LogoutResult,
  type RestoreResult,
  type Web3AuthClientOptions,
  asError,
  loginRequest,
  sameLogin,
} from './types';

type Intent = { kind: 'restore' } | { kind: 'login'; request: LoginRequest };
type ClientState =
  | { kind: 'idle' }
  | { kind: 'preparing'; intent: Intent; task: Promise<RestoreResult> }
  | { kind: 'ready'; intent: Intent; signing: SigningSession };

export class Web3AuthClient implements WalletClient {
  #state: ClientState = { kind: 'idle' };
  #hint?: string;
  #logout: LogoutResult = { kind: 'disconnected' };

  readonly #options: Readonly<Web3AuthClientOptions>;
  readonly #coordinator: SessionCoordinator;

  constructor(
    readonly env: DappEnv,
    options: Web3AuthClientOptions,
    readonly getChain: (chainId: string) => Chain | undefined,
    coordinator: SessionCoordinator
  ) {
    this.#options = Object.freeze(options);
    this.#coordinator = coordinator;
  }

  get ready(): boolean {
    return this.#state.kind === 'ready';
  }
  get logoutResult(): LogoutResult {
    return this.#logout;
  }
  setLoginHint(hint: string): void {
    this.#hint = hint;
  }
  getLoginHint(): string | undefined {
    return this.#hint;
  }
  restore(): Promise<RestoreResult> {
    return this.#prepare({ kind: 'restore' });
  }
  async login(): Promise<void> {
    // A restored passwordless wallet can connect chains without asking for a hint.
    if (this.#state.kind === 'ready' && !this.#hint) return;
    if (
      !this.#hint &&
      (this.#options.loginProvider === 'email_passwordless' ||
        this.#options.loginProvider === 'sms_passwordless')
    ) {
      if ((await this.restore()).kind === 'restored') return;
    }
    await this.#prepare({
      kind: 'login',
      request: loginRequest(this.#options.loginProvider, this.#hint),
    });
  }

  async #prepare(intent: Intent): Promise<RestoreResult> {
    const previous = this.#state;
    if (previous.kind === 'preparing') {
      try {
        await previous.task;
      } catch (error) {
        // An explicit click may retry a failed silent operation once. It must
        // never retry a cancelled or failed interactive operation automatically.
        if (
          intent.kind === 'restore' ||
          previous.intent.kind !== 'restore' ||
          error instanceof LoginCancelledError
        )
          throw error;
      }
      return this.#prepare(intent);
    }
    if (
      previous.kind === 'ready' &&
      (intent.kind === 'restore' ||
        (previous.intent.kind === 'login' && sameLogin(previous.intent.request, intent.request)) ||
        (intent.request.kind === 'social' &&
          previous.signing.userInfo.authConnection === intent.request.provider))
    ) {
      return { kind: 'restored' };
    }
    this.dispose();
    const task = this.#coordinator
      .run(this, async attempt => {
        const result =
          intent.kind === 'restore'
            ? await restoreBrowserSession(this.env.device === 'mobile', this.#options, attempt)
            : {
                kind: 'present' as const,
                session: await loginBrowserSession(
                  this.env.device === 'mobile',
                  this.#options,
                  intent.request,
                  attempt
                ),
              };
        attempt.check();
        if (result.kind === 'absent') return { kind: 'absent' as const };
        let signing: SigningSession | undefined;
        try {
          signing = await SigningSession.prepare(result.session, attempt, this.#options.promptSign);
          // No await between this check and publication: cancellation cannot
          // interleave with the sole transition that grants signing capability.
          attempt.check();
          this.#state = { kind: 'ready', intent, signing };
          return { kind: 'restored' as const };
        } catch (error) {
          signing?.dispose();
          if (attempt.signal.aborted) {
            try {
              await result.session.logout();
            } catch (logoutError) {
              this.#logout = { kind: 'remote-error', error: asError(logoutError) };
            }
            throw new LoginCancelledError();
          }
          throw error;
        }
      })
      .finally(() => {
        if (this.#state.kind === 'preparing' && this.#state.task === task)
          this.#state = { kind: 'idle' };
      });
    this.#state = { kind: 'preparing', intent, task };
    return task;
  }

  // Called synchronously on disconnect and when a different login method takes
  // ownership. Idle/preparing states have no published signing capability.
  dispose(): void {
    if (this.#state.kind === 'ready') this.#state.signing.dispose();
    this.#state = { kind: 'idle' };
  }

  async disconnect(): Promise<void> {
    const ownedElsewhere = this.#coordinator.belongsToAnother(this);
    const cancelled = this.#coordinator.cancel(this);
    this.dispose();
    this.#hint = undefined;
    if (ownedElsewhere) return;
    localStorage.setItem(logoutKey(this.#options), 'true');
    localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
    this.#logout = cancelled ? { kind: 'cancelled' } : { kind: 'disconnected' };
    if (cancelled) return;
    const task = this.#coordinator.run(this, attempt =>
      logoutBrowserSession(this.env.device === 'mobile', this.#options, attempt)
    );
    try {
      // The coordinator retains ownership if remote logout outlives the UI wait.
      await withTimeout(task, 60000, 'Remote logout timed out.');
    } catch (error) {
      this.#logout = { kind: 'remote-error', error: asError(error) };
    }
  }

  #signing(): SigningSession {
    if (this.#state.kind !== 'ready') throw new Error('Wallet is disconnected.');
    return this.#state.signing;
  }
  async connect(chainIds: string | string[]): Promise<void> {
    await this.login();
    const signing = this.#signing();
    for (const chainId of [chainIds].flat()) {
      const chain = this.getChain(chainId);
      if (!chain) throw new Error(`Chain ID ${chainId} not found`);
      signing.enable(chain);
    }
  }
  async getAccount(chainId: string) {
    const signing = this.#signing();
    const account = (await signing.signer(chainId).getAccounts())[0];
    return {
      ...account,
      username: signing.userInfo.name || signing.userInfo.email || account.address,
    };
  }
  async getSimpleAccount(chainId: string) {
    const { address, username } = await this.getAccount(chainId);
    return { namespace: 'cosmos', chainId, address, username };
  }
  getOfflineSigner(chainId: string) {
    return this.#signing().signer(chainId);
  }
  getOfflineSignerAmino(chainId: string) {
    return this.getOfflineSigner(chainId);
  }
  getOfflineSignerDirect(chainId: string) {
    return this.getOfflineSigner(chainId);
  }
  async signArbitrary(chainId: string, signer: string, data: string | Uint8Array) {
    const { signature } = await this.getOfflineSigner(chainId).signAmino(
      signer,
      makeADR36AminoSignDoc(signer, data)
    );
    return signature;
  }
}
