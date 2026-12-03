import {
  ChainWalletBase,
  type DisconnectOptions,
  MainWalletBase,
  type SignType,
  State,
  type Wallet,
} from '@cosmos-kit/core';
import { getHashQueryParams } from '@web3auth/auth';
import { WEB3AUTH_NETWORK } from '@web3auth/modal';

import { Web3AuthClient } from './client';
import { Attempt, SessionCoordinator } from './operation';
import { WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY } from './sdk';
import {
  LoginCancelledError,
  type LoginRequest,
  type PopupPrompt,
  type Web3AuthClientOptions,
  asError,
  loginRequest,
} from './types';

type WalletInfo = Wallet & { options: Web3AuthClientOptions };
const currentWalletKey = 'cosmos-kit@2:core//current-wallet';

export class Web3AuthChainWallet extends ChainWalletBase {
  readonly #connections = new Set<Attempt>();
  override disconnect = (sync?: boolean, options?: DisconnectOptions): Promise<void> => {
    // Revoke the entire chain connection, including callbacks and account reads
    // after SDK preparation. Late Core updates must not resurrect the selection.
    for (const attempt of this.#connections) attempt.cancel();
    return this._disconnect(sync, options);
  };

  // Core's connect is also called by useChain mount effects and sync events.
  // Only this separate UI entry point can carry permission to start OAuth.
  async connectFromUser(hint?: string, prompt?: PopupPrompt): Promise<void> {
    if (!(this.mainWallet instanceof Web3AuthWallet))
      throw new Error('Login wallet is unavailable.');
    const request = loginRequest(this.mainWallet.walletInfo.options.loginProvider, hint);
    return this.#connect({ kind: 'login', request, prompt }, true);
  }
  override connect = (sync?: boolean): Promise<void> => this.#connect({ kind: 'restore' }, sync);

  async #connect(
    intent: { kind: 'restore' } | { kind: 'login'; request: LoginRequest; prompt?: PopupPrompt },
    sync = false
  ): Promise<void> {
    if (intent.kind === 'restore' && !this.client && !this.env) return;
    const attempt = new Attempt();
    this.#connections.add(attempt);
    try {
      if (intent.kind === 'login') await this.callbacks?.beforeConnect?.();
      attempt.check();
      this.setState(State.Pending);
      this.setMessage(undefined);
      if (!this.client) await this.initClient();
      attempt.check();
      if (!(this.client instanceof Web3AuthClient)) throw new Error('Login client is unavailable.');
      this.setState(State.Pending);
      if (intent.kind === 'login') await this.client.login(intent.request, intent.prompt);
      else if ((await this.client.restore()).kind === 'absent') {
        this.reset();
        this.#clearSavedSelection();
        return;
      }
      attempt.check();
      await this.update();
      attempt.check();
      if (sync && this.isWalletConnected) this.emitter?.emit('sync_connect', this.chainName);
    } catch (error) {
      this.setError(asError(attempt.signal.aborted ? attempt.signal.reason : error));
    } finally {
      this.#connections.delete(attempt);
      if (this.isWalletDisconnected) this.#clearSavedSelection();
      await this.callbacks?.afterConnect?.();
    }
  }

  #clearSavedSelection(): void {
    if (localStorage.getItem(currentWalletKey) === this.walletName)
      localStorage.removeItem(currentWalletKey);
  }
  override setError(error?: Error | string): void {
    // Core wraps connection failures in ConnectError, preserving the message.
    if (error instanceof Error && error.message === new LoginCancelledError().message) {
      this.reset();
      this.#clearSavedSelection();
      return;
    }
    super.setError(error);
  }
  override async update(options = { connect: true }): Promise<void> {
    try {
      await super.update(options);
    } finally {
      // Core saves current-wallet even after a cancelled update. Remove it only
      // if it still points to us, so an old attempt cannot erase a newer choice.
      if (this.isWalletDisconnected) this.#clearSavedSelection();
    }
  }
  override async initOfflineSigner(preferredSignType?: SignType): Promise<void> {
    if (!(this.client instanceof Web3AuthClient)) throw new Error('Login client is unavailable.');
    if (preferredSignType) this.preferredSignType = preferredSignType;
    // Acquisition is synchronous: disposal cannot interleave with publication
    // and put a revoked handle back into Cosmos Kit's cache.
    this.offlineSigner = this.client.getOfflineSigner(this.chainId);
  }
}

export class Web3AuthWallet extends MainWalletBase {
  #restoration?: Promise<boolean>;
  #quietAbsence = false;
  readonly #coordinator: SessionCoordinator;
  readonly #info: WalletInfo;
  constructor(info: WalletInfo, coordinator: SessionCoordinator) {
    super(info, Web3AuthChainWallet);
    this.#info = info;
    this.#coordinator = coordinator;
    // Cosmos Kit copies initClient onto chain wallets.
    this.initClient = this.initClient.bind(this);
  }
  override get walletInfo(): WalletInfo {
    return this.#info;
  }

  #showError(error: Error): void {
    for (const wallet of [this, ...this.getChainWalletList(false)]) {
      wallet.setState(State.Error);
      wallet.setMessage(error.message);
    }
  }
  #clearSavedSelection(): void {
    if (localStorage.getItem(currentWalletKey) === this.walletName)
      localStorage.removeItem(currentWalletKey);
    if (
      localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY) ===
      this.walletInfo.options.loginProvider
    ) {
      localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
    }
  }
  restore(): Promise<boolean> {
    const client = this.client;
    // Failed configuration is already reported by initClient. The optional core
    // restore hook must not throw or assume that a client was constructed.
    if (!(client instanceof Web3AuthClient)) return Promise.resolve(false);
    if (!this.#restoration) {
      this.#restoration = client
        .restore()
        .then(result => {
          if (result.kind === 'absent') {
            this.#clearSavedSelection();
            if (!this.#quietAbsence)
              this.#showError(new Error('Your login session has expired. Please log in again.'));
            return false;
          }
          if (
            localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY) ===
            this.walletInfo.options.loginProvider
          ) {
            localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
          }
          return true;
        })
        .catch(error => {
          if (!(error instanceof LoginCancelledError)) this.#showError(asError(error));
          return false;
        });
    }
    return this.#restoration;
  }

  async initClient(): Promise<void> {
    const { options } = this.walletInfo;
    const environment = this.env;
    if (!environment) {
      this.initClientError(new Error('Undefined wallet environment'));
      return;
    }
    try {
      if (!options || typeof options.client?.clientId !== 'string')
        throw new Error('Invalid Web3Auth client ID');
      if (!Object.values(WEB3AUTH_NETWORK).includes(options.client.web3AuthNetwork))
        throw new Error('Invalid Web3Auth network');
      if (typeof options.promptSign !== 'function') throw new Error('Invalid signing prompt');
    } catch (error) {
      this.initClientError(asError(error));
      return;
    }
    this.initingClient();
    this.#restoration = undefined;
    this.#quietAbsence = false;
    this.initClientDone(
      new Web3AuthClient(
        environment,
        options,
        chainId => this.getChainWalletList(false).find(wallet => wallet.chainId === chainId)?.chain,
        this.#coordinator,
        () => {
          for (const wallet of this.getChainWalletList(false)) {
            wallet.offlineSigner = undefined;
            if (wallet.isWalletConnected) wallet.reset();
          }
          if (this.isWalletConnected) this.reset();
        }
      )
    );
    if (localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY) !== options.loginProvider) return;
    const callback = getHashQueryParams();
    if (callback.error) {
      localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
      this.#showError(new Error('Login was not completed. Please try again.'));
      return;
    }
    // An empty URL can be Back from OAuth, or retry after SDK consumed a callback.
    // Only a confirmed absence is quiet; network failures remain visible/retryable.
    this.#quietAbsence = !callback.sessionId && !callback.nonce && !callback.loginParams;
    if (await this.restore()) await this.connect(true);
  }
  override async update(): Promise<void> {
    // A sync_connect event may finish after its originating login was cancelled.
    if (this.client instanceof Web3AuthClient && this.client.ready) await super.update();
    else this.#clearSavedSelection();
  }
}
