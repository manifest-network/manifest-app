import { ChainWalletBase, MainWalletBase, State, type Wallet } from '@cosmos-kit/core';
import { getHashQueryParams } from '@web3auth/auth';
import { WEB3AUTH_NETWORK } from '@web3auth/modal';

import { Web3AuthClient } from './client';
import { SessionCoordinator } from './operation';
import { WEB3AUTH_REDIRECT_AUTO_CONNECT_KEY } from './sdk';
import { LoginCancelledError, type Web3AuthClientOptions, asError } from './types';

type WalletInfo = Wallet & { options: Web3AuthClientOptions };
const currentWalletKey = 'cosmos-kit@2:core//current-wallet';

class Web3AuthChainWallet extends ChainWalletBase {
  override setError(error?: Error | string): void {
    // Core wraps connection failures in ConnectError, preserving the message.
    if (error instanceof Error && error.message === new LoginCancelledError().message) {
      this.reset();
      return;
    }
    super.setError(error);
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
        this.#coordinator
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
  setLoginHint(hint: string): void {
    if (this.client instanceof Web3AuthClient) this.client.setLoginHint(hint);
  }
}
