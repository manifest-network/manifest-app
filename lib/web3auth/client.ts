import type { Chain } from '@chain-registry/types';
import type { DappEnv, WalletClient } from '@cosmos-kit/core';
import { makeADR36AminoSignDoc } from '@keplr-wallet/cosmos';

import { Attempt, SessionCoordinator, UnsettledSessionError } from './operation';
import {
  type AuthorizedSession,
  WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY,
  loginBrowserSession,
  logoutBrowserSession,
  logoutKey,
  restoreBrowserSession,
} from './sdk';
import { SigningSession } from './signing';
import {
  LoginCancelledError,
  type LoginInteraction,
  type LoginRequest,
  type LogoutResult,
  type RestoreResult,
  type Web3AuthClientOptions,
  asError,
  sameLogin,
} from './types';

type Intent =
  { kind: 'restore' } | { kind: 'login'; request: LoginRequest; interaction?: LoginInteraction };
type ClientState =
  | { kind: 'idle' }
  | { kind: 'preparing'; intent: Intent; attempt: Attempt; task: Promise<RestoreResult> }
  | { kind: 'ready'; intent: Intent; signing: SigningSession };

export class Web3AuthClient implements WalletClient {
  #state: ClientState = { kind: 'idle' };
  #disconnectTask?: Promise<void>;
  #logout: LogoutResult = { kind: 'disconnected' };

  readonly #options: Readonly<Web3AuthClientOptions>;
  readonly #coordinator: SessionCoordinator;
  readonly #invalidateSigners: () => void;

  constructor(
    readonly env: DappEnv,
    options: Web3AuthClientOptions,
    readonly getChain: (chainId: string) => Chain | undefined,
    coordinator: SessionCoordinator,
    invalidateSigners: () => void = () => {}
  ) {
    this.#options = Object.freeze(options);
    this.#coordinator = coordinator;
    this.#invalidateSigners = invalidateSigners;
  }

  get ready(): boolean {
    return this.#state.kind === 'ready';
  }
  get logoutResult(): LogoutResult {
    return this.#logout;
  }
  restore(): Promise<RestoreResult> {
    return this.#prepare({ kind: 'restore' });
  }
  async login(request: LoginRequest, interaction?: LoginInteraction): Promise<void> {
    if (request.provider !== this.#options.loginProvider)
      throw new Error('The login request belongs to a different wallet.');
    await this.#prepare({ kind: 'login', request, interaction });
  }

  async #prepare(intent: Intent): Promise<RestoreResult> {
    const previous = this.#state;
    if (previous.kind === 'preparing') {
      if (intent.kind === 'restore') return previous.task;
      try {
        await previous.task;
      } catch (error) {
        // An explicit click may retry a failed silent operation once. It must
        // never retry a cancelled or failed interactive operation automatically.
        if (previous.intent.kind !== 'restore' || error instanceof LoginCancelledError) throw error;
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
    if (intent.kind === 'restore' && this.#coordinator.belongsToAnother(this))
      return { kind: 'absent' };
    this.dispose();
    const attempt = new Attempt(intent.kind === 'login' ? intent.interaction?.onPhase : undefined);
    const task = this.#coordinator
      .prepare<RestoreResult>(this, intent.kind, attempt, async attempt => {
        this.#disconnectTask = undefined;
        const consume = async (session: AuthorizedSession) => {
          const signing = await SigningSession.prepare(session, attempt, this.#options.promptSign);
          try {
            attempt.check();
            this.#state = { kind: 'ready', intent, signing };
          } catch (error) {
            signing.dispose();
            throw error;
          }
        };
        if (intent.kind === 'restore') {
          const result = await restoreBrowserSession(
            this.env.device === 'mobile',
            this.#options,
            attempt,
            consume
          );
          return { kind: result.kind === 'absent' ? 'absent' : 'restored' };
        }
        await loginBrowserSession(
          this.env.device === 'mobile',
          this.#options,
          intent.request,
          attempt,
          consume,
          intent.interaction?.prompt
        );
        return { kind: 'restored' as const };
      })
      .finally(() => {
        if (this.#state.kind === 'preparing' && this.#state.task === task)
          this.#state = { kind: 'idle' };
      });
    this.#state = { kind: 'preparing', intent, attempt, task };
    return task;
  }

  // Called synchronously on disconnect and when a different login method takes
  // ownership. Idle/preparing states have no published signing capability.
  dispose(): void {
    if (this.#state.kind === 'ready') this.#state.signing.dispose();
    this.#state = { kind: 'idle' };
    this.#invalidateSigners();
  }

  disconnect(): Promise<void> {
    // Cosmos Kit can disconnect several chains of the same wallet concurrently.
    // All callers share one logout; none can abort another caller's logout.
    const ownedElsewhere = this.#coordinator.belongsToAnother(this);
    const pending = this.#state.kind === 'preparing' ? this.#state : undefined;
    pending?.attempt.cancel();
    this.dispose();
    if (this.#disconnectTask) return this.#disconnectTask;
    if (ownedElsewhere) return Promise.resolve();
    localStorage.setItem(logoutKey(this.#options), 'true');
    localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
    this.#logout = pending ? { kind: 'cancelled' } : { kind: 'disconnected' };
    // A cancelled preparation already owns its browser scope and cleanup.
    // Observe that work; only an explicit disconnect of an idle/ready client
    // needs a fresh SDK to clear the persisted session.
    const task = pending
      ? pending.task.then(
          () => {},
          async error => {
            if (error instanceof UnsettledSessionError) await error.settled;
            else if (!(error instanceof LoginCancelledError)) throw error;
          }
        )
      : this.#coordinator.logout(this, attempt =>
          logoutBrowserSession(this.env.device === 'mobile', this.#options, attempt)
        );
    const disconnect = task.catch(error => {
      this.#logout = {
        kind: 'remote-error',
        error: asError(error),
        recovery: error instanceof UnsettledSessionError ? 'wait-or-reload' : 'retry',
      };
      if (this.#disconnectTask === disconnect) this.#disconnectTask = undefined;
      console.error('Remote wallet logout failed:', asError(error).message);
    });
    this.#disconnectTask = disconnect;
    // Local revocation is immediate; background cleanup retains session ownership.
    return pending ? Promise.resolve() : this.#disconnectTask;
  }

  #signing(): SigningSession {
    if (this.#state.kind !== 'ready') throw new Error('Wallet is disconnected.');
    return this.#state.signing;
  }
  async connect(chainIds: string | string[]): Promise<void> {
    if ((await this.restore()).kind === 'absent') throw new LoginCancelledError();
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
