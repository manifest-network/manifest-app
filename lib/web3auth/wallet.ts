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
  type LoginInteraction,
  type LoginRequest,
  SignInError,
  type Web3AuthClientOptions,
  asError,
  loginRequest,
  signInErrorMessage,
} from './types';

type WalletInfo = Wallet & { options: Web3AuthClientOptions };
const currentWalletKey = 'cosmos-kit@2:core//current-wallet';
type RestorationOrigin =
  | { readonly kind: 'saved' }
  | { readonly kind: 'redirect'; readonly previousSelection: string | null };

export class Web3AuthChainWallet extends ChainWalletBase {
  readonly #connections = new Set<Attempt>();
  readonly #updates = new Set<Attempt>();
  async finishRestoring(): Promise<void> {
    if (!this.#connections.size && !this.#updates.size) await this.update();
  }
  cancelConnections(): void {
    for (const attempt of this.#connections) attempt.cancel();
    this.invalidate();
  }
  invalidate(): void {
    for (const attempt of this.#updates) attempt.cancel();
    this.offlineSigner = undefined;
    this.reset();
  }
  override disconnect = async (_sync?: boolean, options?: DisconnectOptions): Promise<void> => {
    // Core's _disconnect resets state and removes current-wallet AFTER remote
    // logout. Those writes could erase a newer selection. Our local revocation
    // is synchronous and remote completion has no authority over wallet state.
    let remote: Promise<void>;
    if (this.mainWallet instanceof Web3AuthWallet)
      remote = this.mainWallet.disconnect(false, options);
    else {
      this.#clearSavedSelection();
      this.cancelConnections();
      remote = this.client?.disconnect?.(options) ?? Promise.resolve();
    }
    this.callbacks?.beforeDisconnect?.();
    await remote;
    await this.callbacks?.afterDisconnect?.();
  };

  // Core's connect is also called by useChain mount effects and sync events.
  // Only this separate UI entry point can carry permission to start OAuth.
  async connectFromUser(hint?: string, interaction?: LoginInteraction): Promise<void> {
    if (!(this.mainWallet instanceof Web3AuthWallet))
      throw new Error('Login wallet is unavailable.');
    const request = loginRequest(this.mainWallet.walletInfo.options.loginProvider, hint);
    return this.#connect({ kind: 'login', request, interaction }, true);
  }
  override connect = (sync?: boolean): Promise<void> => this.#connect({ kind: 'restore' }, sync);

  async #connect(
    intent:
      | { kind: 'restore' }
      | { kind: 'login'; request: LoginRequest; interaction?: LoginInteraction },
    sync = false
  ): Promise<void> {
    if (intent.kind === 'restore' && !this.client && !this.env) {
      // useChain can mount before WalletManager supplies the environment. Keep
      // the saved selection visible as restoring without starting a second init.
      if (localStorage.getItem(currentWalletKey) === this.walletName) this.setState(State.Pending);
      return;
    }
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
      const preparation =
        intent.kind === 'login'
          ? this.client.login(intent.request, intent.interaction)
          : this.client.restore();
      this.setState(State.Pending);
      const result = await preparation;
      attempt.check();
      if (result?.kind === 'busy') throw new SignInError('busy');
      if (result?.kind === 'absent') {
        if (this.mainWallet?.state === State.Error) {
          this.setState(State.Error);
          this.setMessage(this.mainWallet.message);
        } else this.reset();
        this.#clearSavedSelection();
        return;
      }
      attempt.check();
      await this.update();
      attempt.check();
      if (sync && this.isWalletConnected) this.emitter?.emit('sync_connect', this.chainName);
    } catch (error) {
      if (!attempt.signal.aborted) this.setError(asError(error));
    } finally {
      this.#connections.delete(attempt);
      if (this.isWalletDisconnected) this.#clearSavedSelection();
      if (!attempt.signal.aborted) await this.callbacks?.afterConnect?.();
    }
  }

  #clearSavedSelection(): void {
    if (localStorage.getItem(currentWalletKey) === this.walletName)
      localStorage.removeItem(currentWalletKey);
  }
  override setError(error?: Error | string): void {
    if (error instanceof LoginCancelledError) {
      this.reset();
      this.#clearSavedSelection();
      return;
    }
    super.setError(new Error(signInErrorMessage(error)));
  }
  override async update(options = { connect: true }): Promise<void> {
    const attempt = new Attempt();
    this.#updates.add(attempt);
    this.setState(State.Pending);
    this.setMessage(undefined);
    try {
      const client = this.client;
      if (!(client instanceof Web3AuthClient)) throw new Error('Login client is unavailable.');
      if (options.connect) await client.connect(this.chainId);
      attempt.check();
      const account = await client.getSimpleAccount(this.chainId);
      attempt.check();
      // No await between the ownership check and publication. Core's update
      // writes current-wallet even on failure, so it cannot be used here.
      this.setData(account);
      this.setState(State.Done);
      localStorage.setItem(currentWalletKey, this.walletName);
    } catch (error) {
      if (!attempt.signal.aborted) this.setError(asError(error));
    } finally {
      this.#updates.delete(attempt);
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
  #restoreAttempt?: Attempt;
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
    const message = signInErrorMessage(error);
    for (const wallet of [this, ...this.getChainWalletList(false)]) {
      wallet.setState(State.Error);
      wallet.setMessage(message);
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
  override disconnect = async (_sync?: boolean, options?: DisconnectOptions): Promise<void> => {
    this.#clearSavedSelection();
    this.#restoreAttempt?.cancel();
    for (const wallet of this.getChainWalletList(false)) {
      if (wallet instanceof Web3AuthChainWallet) wallet.cancelConnections();
    }
    this.reset();
    // Reserve logout and revoke signing before yielding to any callback.
    const remote = this.client?.disconnect?.(options) ?? Promise.resolve();
    this.callbacks?.beforeDisconnect?.();
    await remote;
    await this.callbacks?.afterDisconnect?.();
  };

  restore(): Promise<boolean> {
    const client = this.client;
    if (!(client instanceof Web3AuthClient)) return Promise.resolve(false);
    if (!this.#restoration) {
      const attempt = new Attempt();
      this.#restoreAttempt = attempt;
      // A redirect is an explicit login that predates this document. Its marker
      // may supersede the selection left by that document, but grants no right
      // to overwrite a different selection made while restoration is pending.
      const origin: RestorationOrigin =
        localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY) ===
        this.walletInfo.options.loginProvider
          ? { kind: 'redirect', previousSelection: localStorage.getItem(currentWalletKey) }
          : { kind: 'saved' };
      const preparation = client.restore();
      for (const wallet of [this, ...this.getChainWalletList()]) {
        wallet.setState(State.Pending);
        wallet.setMessage(undefined);
      }
      this.#restoration = preparation
        .then(async result => {
          attempt.check();
          if (result.kind === 'busy') {
            this.#restoration = undefined;
            this.#showError(new SignInError('busy'));
            return false;
          }
          if (result.kind === 'absent') {
            this.#clearSavedSelection();
            for (const wallet of [this, ...this.getChainWalletList(false)]) wallet.reset();
            if (!this.#quietAbsence) this.#showError(new SignInError('expired'));
            return false;
          }
          const selection = localStorage.getItem(currentWalletKey);
          if (
            selection &&
            selection !== this.walletName &&
            (origin.kind !== 'redirect' || selection !== origin.previousSelection)
          ) {
            void this.disconnect();
            return false;
          }
          if (
            localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY) ===
            this.walletInfo.options.loginProvider
          )
            localStorage.removeItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY);
          // Core only reconnects saved account records. An active chain may be
          // new or have a changed chain ID; publish its account through the same
          // cancellable update boundary instead of leaving it disconnected.
          await Promise.all(
            this.getChainWalletList().map(wallet =>
              wallet instanceof Web3AuthChainWallet ? wallet.finishRestoring() : undefined
            )
          );
          attempt.check();
          return true;
        })
        .catch(error => {
          if (!attempt.signal.aborted && !(error instanceof LoginCancelledError))
            this.#showError(asError(error));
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
            if (wallet instanceof Web3AuthChainWallet) wallet.invalidate();
          }
          this.reset();
        }
      )
    );
    if (localStorage.getItem(WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY) !== options.loginProvider) return;
    const callback = getHashQueryParams();
    if (callback.error) {
      getHashQueryParams(true);
      this.#clearSavedSelection();
      this.#showError(new SignInError('redirect-rejected'));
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
  }
}
