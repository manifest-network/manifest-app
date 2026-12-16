import { afterEach, describe, expect, test } from 'bun:test';
import { NextRequest } from 'next/server';

import { NOINDEX_HEADER_VALUE, middleware, shouldNoIndex } from '@/middleware';

const originalChainTier = process.env.NEXT_PUBLIC_CHAIN_TIER;

afterEach(() => {
  if (originalChainTier === undefined) {
    delete process.env.NEXT_PUBLIC_CHAIN_TIER;
  } else {
    process.env.NEXT_PUBLIC_CHAIN_TIER = originalChainTier;
  }
});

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

describe('middleware', () => {
  test('sets X-Robots-Tag on testnet requests', () => {
    process.env.NEXT_PUBLIC_CHAIN_TIER = 'testnet';
    const request = new NextRequest('https://testnet-wallet.manifest.network/', {
      headers: { host: 'testnet-wallet.manifest.network' },
    });
    const response = middleware(request);
    expect(response.headers.get('X-Robots-Tag')).toBe(NOINDEX_HEADER_VALUE);
  });

  test('sets X-Robots-Tag on mainnet requests via manifest0.net x-forwarded-host', () => {
    process.env.NEXT_PUBLIC_CHAIN_TIER = 'mainnet';
    const request = new NextRequest('https://wallet.manifest.network/', {
      headers: {
        host: 'wallet.manifest.network',
        'x-forwarded-host': 'manifest-app-abc.barney0.manifest0.net',
      },
    });
    const response = middleware(request);
    expect(response.headers.get('X-Robots-Tag')).toBe(NOINDEX_HEADER_VALUE);
  });

  test('omits X-Robots-Tag on canonical mainnet requests', () => {
    process.env.NEXT_PUBLIC_CHAIN_TIER = 'mainnet';
    const request = new NextRequest('https://wallet.manifest.network/', {
      headers: { host: 'wallet.manifest.network' },
    });
    const response = middleware(request);
    expect(response.headers.get('X-Robots-Tag')).toBeNull();
  });
});
