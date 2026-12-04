import type { Chain } from '@chain-registry/types';
import { Web3AuthSigner } from '@cosmos-kit/web3auth/esm/extension/signer';
import type { PromptSign } from '@cosmos-kit/web3auth/esm/extension/types';
import { decrypt, sendAndListenOnce } from '@cosmos-kit/web3auth/esm/extension/utils';
import * as eccrypto from '@toruslabs/eccrypto';

import { Attempt, withTimeout } from './operation';
import type { AuthorizedSession, UserInfo } from './sdk';

const terminate = typeof Worker !== 'undefined' ? Worker.prototype.terminate : undefined;

// One object owns all signing resources. Disposing it invalidates every signer
// handed out for every chain, without retaining the SDK or its private key.
export class SigningSession {
  readonly #signers = new Map<
    string,
    Pick<Web3AuthSigner, 'getAccounts' | 'signDirect' | 'signAmino'>
  >();
  readonly #lifetime = new AbortController();
  #disposed = false;
  readonly #worker: Worker;
  readonly #clientPrivateKey: Buffer;
  readonly #workerPublicKey: Buffer;
  readonly #promptSign: PromptSign;
  private constructor(
    worker: Worker,
    clientPrivateKey: Buffer,
    workerPublicKey: Buffer,
    readonly userInfo: Pick<UserInfo, 'name' | 'email' | 'authConnection'>,
    promptSign: PromptSign
  ) {
    this.#worker = worker;
    this.#clientPrivateKey = clientPrivateKey;
    this.#workerPublicKey = workerPublicKey;
    this.#promptSign = promptSign;
  }

  static async prepare(
    session: AuthorizedSession,
    attempt: Attempt,
    promptSign: PromptSign
  ): Promise<SigningSession> {
    attempt.check();
    const privateKey = await withTimeout(
      attempt.read(session.provider.request({ method: 'private_key' })),
      60000,
      'Unable to prepare your signing wallet. Please try again.'
    );
    attempt.check();
    if (typeof privateKey !== 'string') throw new Error('The login did not provide a signing key.');
    const clientPrivateKey = eccrypto.generatePrivate();
    let worker: Worker | undefined;
    const cancel = () => {
      if (worker) terminate?.call(worker);
    };
    try {
      worker = new Worker(
        new URL(
          '../../node_modules/@cosmos-kit/web3auth/esm/extension/web3auth.worker.js',
          import.meta.url
        )
      );
      attempt.signal.addEventListener('abort', cancel, { once: true });
      let workerPublicKey: Buffer | undefined;
      await withTimeout(
        attempt.read(
          sendAndListenOnce(
            worker,
            {
              type: 'init_1',
              payload: { publicKey: eccrypto.getPublic(clientPrivateKey).toString('hex') },
            },
            async data => {
              if (data.type === 'init_error') throw new Error(data.payload.error);
              if (data.type !== 'ready_1') return false;
              workerPublicKey = await decrypt(clientPrivateKey, data.payload.encryptedPublicKey);
              return true;
            }
          )
        ),
        10000,
        'Signing worker timed out. Please try again.'
      );
      attempt.check();
      if (!workerPublicKey) throw new Error('Failed to authenticate with worker');
      const keyBytes = Buffer.from(privateKey, 'hex');
      let encryptedPrivateKey: Awaited<ReturnType<typeof eccrypto.encrypt>>;
      try {
        encryptedPrivateKey = await eccrypto.encrypt(workerPublicKey, keyBytes);
      } finally {
        keyBytes.fill(0);
      }
      attempt.check();
      await withTimeout(
        attempt.read(
          sendAndListenOnce(
            worker,
            {
              type: 'init_2',
              payload: { encryptedPrivateKey },
            },
            data => {
              if (data.type === 'init_error') throw new Error(data.payload.error);
              return data.type === 'ready_2';
            }
          )
        ),
        10000,
        'Signing worker timed out. Please try again.'
      );
      attempt.check();
      return new SigningSession(
        worker,
        clientPrivateKey,
        workerPublicKey,
        {
          name: session.userInfo.name,
          email: session.userInfo.email,
          authConnection: session.userInfo.authConnection,
        },
        promptSign
      );
    } catch (error) {
      clientPrivateKey.fill(0);
      cancel();
      throw error;
    } finally {
      attempt.signal.removeEventListener('abort', cancel);
    }
  }

  enable(chain: Chain): void {
    if (this.#disposed) throw new Error('Wallet is disconnected.');
    if (this.#signers.has(chain.chain_id)) return;
    const signer = new Web3AuthSigner(
      chain,
      this.#worker,
      this.#clientPrivateKey,
      this.#workerPublicKey,
      async (address, data) => {
        this.#lifetime.signal.throwIfAborted();
        const approved = await this.#promptSign(address, data);
        this.#lifetime.signal.throwIfAborted();
        return approved;
      }
    );
    this.#signers.set(chain.chain_id, {
      getAccounts: () => this.#use(() => signer.getAccounts()),
      signDirect: (address, doc) => this.#use(() => signer.signDirect(address, doc)),
      signAmino: (address, doc) => this.#use(() => signer.signAmino(address, doc)),
    });
  }
  // Revocation also applies to handles callers obtained before disconnect, and
  // rejects in-flight requests instead of waiting on a terminated worker.
  async #use<T>(operation: () => Promise<T>): Promise<T> {
    this.#lifetime.signal.throwIfAborted();
    let cancel: () => void = () => {};
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          this.#lifetime.signal.throwIfAborted();
          return operation();
        }),
        new Promise<never>((_, reject) => {
          cancel = () => reject(this.#lifetime.signal.reason);
          this.#lifetime.signal.addEventListener('abort', cancel, { once: true });
        }),
      ]);
    } finally {
      this.#lifetime.signal.removeEventListener('abort', cancel);
    }
  }
  signer(chainId: string) {
    const signer = this.#signers.get(chainId);
    if (this.#disposed || !signer) throw new Error('Signer not enabled');
    return signer;
  }
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#lifetime.abort(new Error('Wallet is disconnected.'));
    this.#signers.clear();
    terminate?.call(this.#worker);
    this.#clientPrivateKey.fill(0);
  }
}
