import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { WalletStatus } from 'cosmos-kit';

import { WalletSection } from '@/components/wallet';
import { clearAllMocks, mockModule } from '@/tests';

describe('WalletSection connection status', () => {
  afterEach(() => {
    cleanup();
    clearAllMocks();
    jest.restoreAllMocks();
  });

  test.each(['web3auth_google', 'web3auth_email_passwordless', 'keplr-extension'])(
    'keeps the appropriate connection deadline for %s',
    name => {
      let status: WalletStatus = WalletStatus.Disconnected;
      mockModule('@cosmos-kit/react', () => ({
        useChain: () => ({ status, wallet: { name }, connect: jest.fn(), openView: jest.fn() }),
      }));
      const timer = spyOn(globalThis, 'setTimeout');
      const { rerender } = render(<WalletSection chainName="manifest" />);
      expect(screen.getByText('Connect Wallet')).toBeInTheDocument();
      status = WalletStatus.Connecting;
      rerender(<WalletSection chainName="manifest" />);
      expect(screen.getByText('Connecting...')).toBeInTheDocument();
      const deadline = timer.mock.calls.find(call => call[1] === 30000);
      if (name.startsWith('web3auth_')) {
        expect(deadline).toBeUndefined();
      } else {
        expect(deadline).toBeDefined();
        act(() => (deadline![0] as () => void)());
        expect(screen.getByText('Change Wallet')).toBeInTheDocument();
      }
    }
  );
});
