// Offline unit tests for smoke.ts against a mocked fetch. No network.
import { afterAll, describe, expect, test } from 'bun:test';

import { checkOnce, parseEnvConfig } from './smoke';

const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

type MockSite = {
  health?: string;
  html?: string;
  headers?: Record<string, string>;
  chunkBody?: string;
  envConfig?: string;
  envCacheControl?: string;
  releaseJson?: string;
  releaseCacheControl?: string;
};

function mockSite(overrides: MockSite = {}) {
  const defaultHeaders: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy':
      "default-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'self';",
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'cross-origin-opener-policy': 'same-origin-allow-popups',
    'x-robots-tag': 'noindex, nofollow, nosnippet, noarchive',
    ...overrides.headers,
  };

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/healthz') {
      return new Response(overrides.health ?? 'ok\n', {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    if (url.pathname === '/') {
      const headers = new Headers();
      for (const [k, v] of Object.entries(defaultHeaders)) {
        if (v !== '') headers.set(k, v);
      }
      return new Response(
        overrides.html ??
          '<html><head><script src="/env-config.js"></script><script src="/_next/static/chunks/main-abc123.js"></script></head><body><div id="__next"></div><script id="__NEXT_DATA__">{}</script></body></html>',
        { headers }
      );
    }
    if (url.pathname.startsWith('/_next/static/chunks/')) {
      return new Response(overrides.chunkBody ?? 'console.log("ok");', {
        headers: { 'content-type': 'application/javascript; charset=utf-8' },
      });
    }
    if (url.pathname === '/env-config.js') {
      return new Response(
        overrides.envConfig ??
          'window.__ENV__ = {"NEXT_PUBLIC_CHAIN_TIER":"testnet","NEXT_PUBLIC_CHAIN_ID":"manifest-ledger-testnet"};',
        {
          headers: {
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': overrides.envCacheControl ?? 'private, no-cache',
          },
        }
      );
    }
    if (url.pathname === '/release.json') {
      return new Response(
        overrides.releaseJson ??
          JSON.stringify({ release: 'abc-100-1', chainTier: 'testnet', commit: 'abc1234' }),
        {
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': overrides.releaseCacheControl ?? 'private, no-cache',
          },
        }
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('parseEnvConfig', () => {
  test('parses valid window.__ENV__ assignment', () => {
    expect(parseEnvConfig('window.__ENV__ = {"NEXT_PUBLIC_CHAIN_TIER":"mainnet"};')).toEqual({
      NEXT_PUBLIC_CHAIN_TIER: 'mainnet',
    });
  });

  test('rejects unexpected content', () => {
    expect(() => parseEnvConfig('console.log(1)')).toThrow('window.__ENV__');
  });
});

describe('smoke checkOnce', () => {
  test('passes for a healthy testnet/lease response', async () => {
    mockSite();
    await checkOnce('https://manifest-app-testnet-abc.barney0.testnet.manifest0.net', {
      expectedRelease: 'abc-100-1',
      expectedChainTier: 'testnet',
      expectedChainId: 'manifest-ledger-testnet',
      expectedRobots: 'noindex',
    });
  });

  test('enforces indexable mainnet expectation (no X-Robots-Tag noindex)', async () => {
    mockSite({
      headers: { 'x-robots-tag': '' },
      envConfig:
        'window.__ENV__ = {"NEXT_PUBLIC_CHAIN_TIER":"mainnet","NEXT_PUBLIC_CHAIN_ID":"manifest-ledger-mainnet"};',
      releaseJson: JSON.stringify({
        release: 'abc-100-1',
        chainTier: 'mainnet',
        commit: 'abc1234',
      }),
    });
    await checkOnce('https://wallet.manifest.network', {
      expectedRelease: 'abc-100-1',
      expectedChainTier: 'mainnet',
      expectedChainId: 'manifest-ledger-mainnet',
      expectedRobots: 'index',
    });
    await expect(
      checkOnce('https://wallet.manifest.network', { expectedRobots: 'noindex' })
    ).rejects.toThrow('missing X-Robots-Tag: noindex');
  });

  test('fails if mainnet unexpectedly sends noindex', async () => {
    mockSite();
    await expect(
      checkOnce('https://wallet.manifest.network', { expectedRobots: 'index' })
    ).rejects.toThrow('unexpectedly sent X-Robots-Tag');
  });

  test('fails when X-Powered-By is leaked', async () => {
    mockSite({ headers: { 'x-powered-by': 'Next.js' } });
    await expect(checkOnce('https://lease.example')).rejects.toThrow('X-Powered-By');
  });

  test('fails on chainTier or release mismatch', async () => {
    mockSite();
    await expect(
      checkOnce('https://lease.example', { expectedChainTier: 'mainnet' })
    ).rejects.toThrow('NEXT_PUBLIC_CHAIN_TIER=testnet, expected mainnet');
    await expect(
      checkOnce('https://lease.example', { expectedRelease: 'other-999-1' })
    ).rejects.toThrow('serves release abc-100-1, expected other-999-1');
  });
});
