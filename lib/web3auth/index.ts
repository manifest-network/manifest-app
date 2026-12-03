import { web3AuthWalletInfo } from '@cosmos-kit/web3auth/esm/extension/registry';
import type { Web3AuthLoginMethod } from '@cosmos-kit/web3auth/esm/extension/types';

import { SessionCoordinator } from './operation';
import type { Web3AuthClientOptions } from './types';
import { Web3AuthWallet } from './wallet';

export { Web3AuthClient } from './client';
export { Web3AuthChainWallet, Web3AuthWallet } from './wallet';
export type { SignData, Web3AuthClientOptions } from './types';

export function makeWeb3AuthWallets(
  options: Omit<Web3AuthClientOptions, 'loginProvider'> & { loginMethods: Web3AuthLoginMethod[] }
): Web3AuthWallet[] {
  const coordinator = new SessionCoordinator();
  return options.loginMethods.map(
    ({ provider, name, logo }) =>
      new Web3AuthWallet(
        {
          ...web3AuthWalletInfo,
          name: `web3auth_${provider}`,
          prettyName: name,
          logo,
          options: { ...options, loginProvider: provider },
        },
        coordinator
      )
  );
}
