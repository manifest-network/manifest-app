import {
  CONNECTOR_EVENTS,
  CONNECTOR_STATUS,
  type IConnector,
  WALLET_CONNECTORS,
  Web3Auth,
} from '@web3auth/modal';

// The SDK returns from init before connector initialization finishes. Observe
// that public boundary so late connector work still belongs to this scope.
export class SdkResources {
  #disposed = false;
  #mutation?: Promise<unknown>;
  readonly #connectors = new Map<IConnector<unknown>, 'waiting' | 'initializing' | 'settled'>();
  onChange = () => {};

  constructor(readonly sdk: Web3Auth) {
    sdk.on(CONNECTOR_EVENTS.CONNECTORS_UPDATED, this.#observe);
  }

  get authInitializing(): boolean {
    return [...this.#connectors].some(
      ([connector, phase]) =>
        connector.name === WALLET_CONNECTORS.AUTH &&
        (phase === 'initializing' ||
          (phase === 'waiting' && connector.status === CONNECTOR_STATUS.NOT_READY))
    );
  }

  readonly #observe = ({ connectors }: { connectors: IConnector<unknown>[] }) => {
    for (const connector of connectors) {
      if (this.#connectors.has(connector)) continue;
      this.#connectors.set(connector, 'waiting');
      const initialize = connector.init.bind(connector);
      connector.init = async options => {
        this.#connectors.set(connector, 'initializing');
        try {
          return await initialize(options);
        } finally {
          this.#connectors.set(connector, 'settled');
          this.onChange();
          if (this.#disposed) this.#cleanup();
        }
      };
    }
  };

  mutation<T>(task: Promise<T>): Promise<T> {
    this.#mutation = task;
    return task;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.onChange = () => {};
    // Logout may still need its Auth/iframe objects after a deadline. Cleanup
    // releases resources, never logs out or modifies the stored Auth session.
    if (this.#mutation)
      void this.#mutation.then(
        () => this.#cleanup(),
        () => this.#cleanup()
      );
    else this.#cleanup();
  }

  initialized(): void {
    this.sdk.off(CONNECTOR_EVENTS.CONNECTORS_UPDATED, this.#observe);
    if (this.#disposed) this.#cleanup();
  }

  #cleanup(): void {
    // SDK cleanup skips NOT_READY connectors, including partially failed init.
    // Include those explicitly; they may already have created hidden iframes.
    const unfinished = [...this.#connectors.keys()].filter(
      c => c.status === CONNECTOR_STATUS.NOT_READY
    );
    void Promise.all([this.sdk.cleanup(), ...unfinished.map(c => c.cleanup?.())]).catch(() => {
      console.error('Unable to release Web3Auth browser resources.');
    });
    this.sdk.off(CONNECTOR_EVENTS.CONNECTORS_UPDATED, this.#observe);
  }
}
