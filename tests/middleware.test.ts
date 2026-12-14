import { describe, expect, test } from 'bun:test';

import { shouldNoIndex } from '@/middleware';

describe('shouldNoIndex', () => {
  test('marks non-mainnet tiers as noindex regardless of host', () => {
    expect(shouldNoIndex('testnet', 'testnet-wallet.manifest.network')).toBe(true);
    expect(shouldNoIndex('qa', 'qa-wallet.manifest.network')).toBe(true);
    expect(shouldNoIndex('', 'wallet.manifest.network')).toBe(true);
    expect(shouldNoIndex(undefined, 'wallet.manifest.network')).toBe(true);
  });

  test('marks mainnet served on raw Fred manifest0.net lease hosts as noindex', () => {
    expect(shouldNoIndex('mainnet', 'manifest-app-abc123.barney0.manifest0.net')).toBe(true);
    expect(shouldNoIndex('mainnet', 'MANIFEST-APP-ABC.BARNEY0.MANIFEST0.NET:443')).toBe(true);
    expect(shouldNoIndex('mainnet', 'manifest0.net')).toBe(true);
    expect(
      shouldNoIndex('mainnet', 'manifest-app-abc.barney0.manifest0.net, wallet.manifest.network')
    ).toBe(true);
  });

  test('allows indexing for mainnet on canonical custom domain', () => {
    expect(shouldNoIndex('mainnet', 'wallet.manifest.network')).toBe(false);
    expect(shouldNoIndex('mainnet', 'wallet.manifest.network:443')).toBe(false);
    expect(shouldNoIndex('mainnet', 'notmanifest0.net')).toBe(false);
    expect(shouldNoIndex('mainnet', null)).toBe(false);
  });
});
