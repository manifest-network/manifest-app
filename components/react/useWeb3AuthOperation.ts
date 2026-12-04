import { useCallback, useEffect, useRef, useState } from 'react';

import { Web3AuthChainWallet, Web3AuthClient } from '@/lib/web3auth';
import {
  type LoginPhase,
  type PopupPromptReason,
  asError,
  logoutFailureMessage,
} from '@/lib/web3auth/types';

type LoginStage =
  { kind: LoginPhase } | { kind: 'continue'; resume: () => void; reason: PopupPromptReason };
type Operation = { kind: 'login' | 'logout'; wallet: Web3AuthChainWallet };
export type Web3AuthOperationView =
  | { kind: 'idle' }
  | { kind: 'login'; wallet: Web3AuthChainWallet; stage: LoginStage }
  | { kind: 'logout' | 'settled'; wallet: Web3AuthChainWallet };

// Only the currently owned operation may publish UI state. Releasing a logout
// hides its progress but cannot cancel remote cleanup or affect a newer view.
export function useWeb3AuthOperation() {
  const owner = useRef<Operation | undefined>(undefined);
  const [view, setView] = useState<Web3AuthOperationView>({ kind: 'idle' });
  const release = useCallback(() => {
    const previous = owner.current;
    owner.current = undefined;
    if (previous?.kind === 'login')
      void previous.wallet
        .disconnect()
        .catch(error => console.error('Wallet disconnect failed:', error));
  }, []);
  const cancel = useCallback(() => {
    release();
    setView(previous => (previous.kind === 'idle' ? previous : { kind: 'idle' }));
  }, [release]);
  useEffect(() => release, [release]);

  const login = useCallback(
    (wallet: Web3AuthChainWallet, hint?: string) => {
      release();
      const operation: Operation = { kind: 'login', wallet };
      owner.current = operation;
      const stage = (stage: LoginStage) => {
        if (owner.current === operation) setView({ kind: 'login', wallet, stage });
      };
      stage({ kind: 'preparing' });
      void wallet
        .connectFromUser(hint, {
          onPhase: kind => stage({ kind }),
          prompt: (resume, reason) => {
            stage({ kind: 'continue', resume, reason });
            return () => stage({ kind: 'preparing' });
          },
        })
        .catch(error => {
          if (owner.current === operation) wallet.setError(asError(error));
        })
        .finally(() => {
          if (owner.current !== operation) return;
          owner.current = undefined;
          setView({ kind: 'settled', wallet });
        });
    },
    [release]
  );

  const logout = useCallback(
    (wallet: Web3AuthChainWallet) => {
      release();
      const operation: Operation = { kind: 'logout', wallet };
      owner.current = operation;
      setView({ kind: 'logout', wallet });
      return wallet
        .disconnect()
        .then(() => {
          if (
            owner.current === operation &&
            wallet.client instanceof Web3AuthClient &&
            wallet.client.logoutResult.kind === 'remote-error'
          )
            wallet.setError(new Error(logoutFailureMessage(wallet.client.logoutResult)));
        })
        .catch(error => {
          console.error('Wallet disconnect failed:', error);
          if (owner.current === operation) wallet.setError(asError(error));
        })
        .finally(() => {
          if (owner.current !== operation) return;
          owner.current = undefined;
          setView({ kind: 'settled', wallet });
        });
    },
    [release]
  );

  return { view, login, logout, cancel };
}
