// Offline checks of the deploy, resume, topup, and set-domain flows against a fake chain,
// provider, and lease URL. No network.
import { ManifestMCPError, ManifestMCPErrorCode } from '@manifest-network/manifest-sdk';
import { LeaseState } from '@manifest-network/manifest-sdk/deploy';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  IMAGE_REPOSITORY,
  PWR_DENOM,
  RELEASE_LABEL,
  type Settings,
  checkWallet,
  create,
  deployExisting,
  expectedRobotsFor,
  findLease,
  readAppEnv,
  resume,
  setDomain,
  superseded,
  topUp,
} from './lease';

const dir = mkdtempSync(join(tmpdir(), 'manifest-app-lease-'));
process.env.GITHUB_OUTPUT = join(dir, 'output');
process.env.GITHUB_STEP_SUMMARY = join(dir, 'summary');
(Bun as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => {}; // no real waits
const realFetch = globalThis.fetch;
const realLog = console.log;
console.log = () => {}; // prevent ::warning lines from becoming CI annotations
afterAll(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  rmSync(dir, { recursive: true, force: true });
});

const SERVICE = 'manifest-app-testnet';
const REPO = IMAGE_REPOSITORY;
const OLD = `${REPO}@sha256:${'a'.repeat(64)}`;
const NEW = `${REPO}@sha256:${'b'.repeat(64)}`;
const ADDR = 'manifest1tenant';
const LEASE_UUID = '019dc0d6-6e71-7000-92b9-9588beb7c209';
const LEASE_FQDN = 'manifest-app-testnet-abc123.barney0.testnet.manifest0.net';

const TESTNET_APP_ENV = {
  NEXT_PUBLIC_API_URL: 'https://nodes.liftedinit.tech/manifest/testnet/api',
  NEXT_PUBLIC_CHAIN: 'manifesttestnet',
  NEXT_PUBLIC_CHAIN_ID: 'manifest-ledger-testnet',
  NEXT_PUBLIC_CHAIN_TIER: 'testnet',
  NEXT_PUBLIC_RPC_URL: 'https://nodes.liftedinit.tech/manifest/testnet/rpc',
  NEXT_PUBLIC_WALLETCONNECT_KEY: 'wc-test-key',
  NEXT_PUBLIC_WEB3AUTH_CLIENT_ID: 'w3a-test-id',
} as const;

const SETTINGS = {
  deployment: 'testnet',
  network: 'testnet',
  service: SERVICE,
  repository: REPO,
  chainTier: 'testnet',
  customDomain: 'testnet-wallet.manifest.network',
  image: NEW,
  release: 'new-200-1',
  appEnv: TESTNET_APP_ENV,
  sku: 'docker-micro',
} as const satisfies Settings;

const service = (
  image: string,
  release: string,
  appEnv: Record<string, string> = { ...TESTNET_APP_ENV }
) => ({
  image,
  ports: { '3000/tcp': { ingress: true } },
  env: Object.fromEntries(
    Object.entries({ ...appEnv, MANIFEST_RELEASE_ID: release }).sort(([a], [b]) =>
      a.localeCompare(b)
    )
  ),
  health_check: {
    test: ['CMD', 'bun', 'healthcheck.mjs'],
    interval: '30s',
    timeout: '5s',
    retries: 3,
    start_period: '15s',
  },
  stop_grace_period: '20s',
  init: true,
  labels: { [RELEASE_LABEL]: release },
});
const stack = (
  image: string,
  release: string,
  appEnv: Record<string, string> = { ...TESTNET_APP_ENV }
) => ({
  services: { [SERVICE]: service(image, release, appEnv) },
});
const encode = (manifest: unknown) => Buffer.from(JSON.stringify(manifest)).toString('base64');

type Release = {
  version: number;
  status: string;
  manifest: string;
  image: string;
  created_at: string;
};
type World = {
  releases: Release[];
  running: string;
  runningRelease: string | undefined;
  runningEnv: Record<string, string>;
  healthy: (image: string, hostname: string) => boolean;
  smokedHosts: string[];
  updates: string[];
  deploys: number;
  domainClaims: { leaseUuid: string; customDomain: string; serviceName?: string }[];
  leases: Partial<Record<LeaseState, unknown[]>>;
  credit: bigint;
  wallet: bigint;
  funded: bigint[];
  serviceName: string;
  customDomain: string;
  failFirstUpdate?: ManifestMCPErrorCode;
  stuckFirstUpdate?: boolean;
};

function makeLease(uuid: string, serviceName = SERVICE, customDomain = '') {
  return {
    uuid,
    tenant: ADDR,
    providerUuid: 'provider-1',
    state: LeaseState.LEASE_STATE_ACTIVE,
    metaHash: new Uint8Array(),
    items: [
      {
        skuUuid: 'sku-1',
        quantity: 1n,
        lockedPrice: { denom: PWR_DENOM, amount: '500' },
        serviceName,
        customDomain,
      },
    ],
  };
}

function world(overrides: Partial<World> = {}): World {
  return {
    releases: [
      {
        version: 1,
        status: 'active',
        manifest: encode(stack(OLD, 'old-100-1')),
        image: 'stack',
        created_at: '',
      },
    ],
    running: OLD,
    runningRelease: 'old-100-1',
    runningEnv: { ...TESTNET_APP_ENV },
    healthy: () => true,
    smokedHosts: [],
    updates: [],
    deploys: 0,
    domainClaims: [],
    leases: { [LeaseState.LEASE_STATE_ACTIVE]: [makeLease(LEASE_UUID)] },
    credit: 100_000_000n,
    wallet: 0n,
    funded: [],
    serviceName: SERVICE,
    customDomain: '',
    ...overrides,
  };
}

function chainRest(w: World, input: string | URL | Request): Response | undefined {
  const url = new URL(String(input));
  if (!url.pathname.startsWith('/manifest/')) return undefined;
  const at = { headers: { 'grpc-metadata-x-cosmos-block-height': '500' } };
  if (url.pathname.endsWith('/blocks/latest')) {
    return Response.json({ block: { header: { height: '500', time: new Date().toISOString() } } });
  }
  if (url.pathname.includes('/billing/v1/credit/')) {
    return Response.json({ balances: [{ denom: PWR_DENOM, amount: String(w.credit) }] }, at);
  }
  if (url.pathname.includes('/billing/v1/leases/tenant/')) {
    const active = (w.leases[LeaseState.LEASE_STATE_ACTIVE] ?? []) as ReturnType<
      typeof makeLease
    >[];
    const leases = active.map(l => ({
      uuid: l.uuid,
      last_settled_at: null,
      items: l.items.map(item => ({
        quantity: String(item.quantity),
        locked_price: item.lockedPrice,
        service_name: item.serviceName,
      })),
    }));
    return Response.json({ leases, pagination: { next_key: null } }, at);
  }
  return new Response('not found', { status: 404 });
}

function activate(w: World, manifest: string): void {
  for (const r of w.releases) if (r.status === 'active') r.status = 'superseded';
  w.releases.unshift({
    version: w.releases.length + 1,
    status: 'active',
    manifest: Buffer.from(manifest).toString('base64'),
    image: 'stack',
    created_at: '',
  });
  const parsed = JSON.parse(manifest);
  const running = parsed.services ? Object.values(parsed.services)[0] : parsed;
  w.running = running.image;
  w.runningRelease = running.labels?.[RELEASE_LABEL];
  w.runningEnv = running.env ?? {};
}

function serveApp(w: World, customDomainIndexable = false) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const rest = chainRest(w, input);
    if (rest) return rest;
    const url = new URL(String(input));
    if (url.pathname === '/healthz') w.smokedHosts.push(url.hostname);
    if (!w.healthy(w.running, url.hostname)) return new Response('unhealthy', { status: 503 });
    if (url.pathname === '/healthz') return new Response('ok\n');
    if (url.pathname === '/') {
      const headers: Record<string, string> = {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy':
          "default-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'self';",
        'x-frame-options': 'SAMEORIGIN',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
        'cross-origin-opener-policy': 'same-origin-allow-popups',
      };
      const isCanonicalMainnet =
        customDomainIndexable && url.hostname === 'wallet.manifest.network';
      if (!isCanonicalMainnet) {
        headers['x-robots-tag'] = 'noindex, nofollow, nosnippet, noarchive';
      }
      return new Response(
        '<html><head><script src="/env-config.js"></script><script src="/_next/static/chunks/main.js"></script></head><body><div id="__next"></div><script id="__NEXT_DATA__">{}</script></body></html>',
        { headers }
      );
    }
    if (url.pathname.startsWith('/_next/static/chunks/')) {
      return new Response('console.log(1);', {
        headers: { 'content-type': 'application/javascript' },
      });
    }
    if (url.pathname === '/env-config.js') {
      return new Response(`window.__ENV__ = ${JSON.stringify(w.runningEnv)};`, {
        headers: {
          'content-type': 'application/javascript',
          'cache-control': 'private, no-cache',
        },
      });
    }
    if (url.pathname === '/release.json') {
      return Response.json(
        {
          release: w.runningRelease ?? null,
          chainTier: w.runningEnv.NEXT_PUBLIC_CHAIN_TIER ?? null,
          commit: 'abc1234',
        },
        { headers: { 'cache-control': 'private, no-cache' } }
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

function client(w: World): never {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const instances = () => [
    {
      instance_index: 0,
      container_id: 'c1',
      image: w.running,
      status: 'running',
      fqdn: LEASE_FQDN,
    },
  ];
  const fake = {
    fetch: async (input: string | URL | Request) => {
      if (String(input).endsWith('/releases')) {
        return json({
          lease_uuid: LEASE_UUID,
          tenant: ADDR,
          provider_uuid: 'provider-1',
          releases: w.releases,
        });
      }
      if (String(input).endsWith('/data')) {
        return new Response(null, { status: 200 });
      }
      throw new Error(`unexpected provider request ${String(input)}`);
    },
    query: {
      cosmos: {
        bank: {
          v1beta1: {
            balance: async () => ({ balance: { denom: PWR_DENOM, amount: String(w.wallet) } }),
          },
        },
      },
      liftedinit: {
        sku: {
          v1: {
            provider: async () => ({ provider: { apiUrl: 'https://provider.example/api/fred' } }),
          },
        },
        billing: {
          v1: {
            creditAccount: async () => ({
              balances: [{ denom: PWR_DENOM, amount: String(w.credit) }],
              availableBalances: [{ denom: PWR_DENOM, amount: String(w.credit) }],
            }),
          },
        },
      },
    },
    providerAuth: {
      providerToken: async () => 'token',
      leaseDataToken: async () => 'data-token',
    },
    fundCredits: async ({ amount }: { amount: string }) => {
      const moved = BigInt(amount.replace(PWR_DENOM, ''));
      if (moved > w.wallet) throw new Error('insufficient funds');
      w.wallet -= moved;
      w.credit += moved;
      w.funded.push(moved);
      return { height: '500' };
    },
    getLease: async (uuid: string) => {
      const all = [
        ...(w.leases[LeaseState.LEASE_STATE_ACTIVE] ?? []),
        ...(w.leases[LeaseState.LEASE_STATE_PENDING] ?? []),
      ] as ReturnType<typeof makeLease>[];
      return all.find(l => l.uuid === uuid) ?? makeLease(uuid, w.serviceName, w.customDomain);
    },
    getLeasesByTenant: async ({
      stateFilter,
      offset = 0n,
      limit = 50n,
    }: {
      stateFilter: LeaseState;
      offset?: bigint;
      limit?: bigint;
    }) => ({
      leases: (w.leases[stateFilter] ?? []).slice(Number(offset), Number(offset + limit)),
      total: BigInt((w.leases[stateFilter] ?? []).length),
    }),
    getLeaseConnectionInfo: async () => ({
      lease_uuid: LEASE_UUID,
      tenant: ADDR,
      connection: {
        services: { [w.serviceName]: { fqdn: LEASE_FQDN, instances: instances() } },
      },
    }),
    resolveSku: async () => ({
      uuid: 'sku-1',
      providerUuid: 'provider-1',
      billingUnit: 'hour',
      price: { denom: PWR_DENOM, amount: '1800000' },
    }),
    getBillingParams: async () => ({ minLeaseDuration: 3600 }),
    deployApp: async (
      spec: { services: Record<string, unknown> },
      opts?: { onLeaseCreated?: (uuid: string) => Promise<void> }
    ) => {
      w.deploys += 1;
      await opts?.onLeaseCreated?.(LEASE_UUID);
      activate(w, JSON.stringify({ services: spec.services }));
      return { lease_uuid: LEASE_UUID, provider_url: 'https://provider.example/api/fred' };
    },
    updateApp: async ({ manifest }: { manifest: string }) => {
      w.updates.push(manifest);
      if (w.failFirstUpdate && w.updates.length === 1) {
        if (w.stuckFirstUpdate) {
          w.releases.unshift({
            version: w.releases.length + 1,
            status: 'deploying',
            manifest: Buffer.from(manifest).toString('base64'),
            image: 'stack',
            created_at: '',
          });
        }
        throw new ManifestMCPError(w.failFirstUpdate, 'provider rejected update');
      }
      activate(w, manifest);
    },
    waitForAppReady: async () => {},
    setItemCustomDomain: async (input: {
      leaseUuid: string;
      customDomain: string;
      serviceName?: string;
    }) => {
      w.domainClaims.push(input);
      w.customDomain = input.customDomain;
      return {
        lease_uuid: input.leaseUuid,
        service_name: input.serviceName ?? '',
        custom_domain: input.customDomain,
        transactionHash: 'TXHASH123',
        code: 0,
        confirmed: true,
      };
    },
  };
  return fake as never;
}

beforeEach(() => {
  writeFileSync(process.env.GITHUB_OUTPUT!, '');
  writeFileSync(process.env.GITHUB_STEP_SUMMARY!, '');
});

describe('wallet & env validation', () => {
  test('checkWallet enforces pinned address independently of DEPLOYMENTS config', () => {
    expect(() => checkWallet('testnet', ADDR, '')).toThrow('not pinned yet');
    expect(() => checkWallet('testnet', ADDR, '   ')).toThrow('not pinned yet');
    expect(() => checkWallet('testnet', ADDR, ADDR)).not.toThrow();
    expect(() => checkWallet('testnet', 'manifest1other', ADDR)).toThrow('Nothing was changed');
  });

  test('readAppEnv collects required + optional NEXT_PUBLIC_* and checks tier and chain ID', () => {
    const env = readAppEnv('testnet', 'manifest-ledger-testnet', {
      ...TESTNET_APP_ENV,
      NEXT_PUBLIC_EXPLORER_URL: 'https://testnet.manifest.explorers.guru/',
      NEXT_PUBLIC_LEAP_DEEPLINK: 'https://ignored.example',
      UNRELATED: 'ignored',
    });
    expect(env.NEXT_PUBLIC_CHAIN_TIER).toBe('testnet');
    expect(env.NEXT_PUBLIC_CHAIN_ID).toBe('manifest-ledger-testnet');
    expect(env.NEXT_PUBLIC_EXPLORER_URL).toBe('https://testnet.manifest.explorers.guru/');
    expect(env).not.toHaveProperty('NEXT_PUBLIC_LEAP_DEEPLINK');
    expect(env).not.toHaveProperty('UNRELATED');

    expect(() => readAppEnv('mainnet', 'manifest-ledger-mainnet', TESTNET_APP_ENV)).toThrow(
      'expected "mainnet"'
    );
    expect(() =>
      readAppEnv('mainnet', 'manifest-ledger-mainnet', {
        ...TESTNET_APP_ENV,
        NEXT_PUBLIC_CHAIN_TIER: 'mainnet',
      })
    ).toThrow(
      'NEXT_PUBLIC_CHAIN_ID is "manifest-ledger-testnet", expected "manifest-ledger-mainnet"'
    );
    expect(() =>
      readAppEnv('testnet', 'manifest-ledger-testnet', { NEXT_PUBLIC_CHAIN_TIER: 'testnet' })
    ).toThrow('Missing required runtime environment variables');
  });

  test('expectedRobotsFor only allows indexing for mainnet on its custom domain', () => {
    expect(expectedRobotsFor('testnet', 'lease')).toBe('noindex');
    expect(expectedRobotsFor('testnet', 'custom-domain')).toBe('noindex');
    expect(expectedRobotsFor('mainnet', 'lease')).toBe('noindex');
    expect(expectedRobotsFor('mainnet', 'custom-domain')).toBe('index');
  });

  test('superseded orders releases by run id and attempt', () => {
    expect(superseded('abc-200-1', 'def-199-1')).toBe(true);
    expect(superseded('abc-200-2', 'abc-200-1')).toBe(true);
    expect(superseded('abc-200-1', 'def-201-1')).toBe(false);
    expect(superseded('abc-200-1', 'abc-200-1')).toBe(false);
  });
});

describe('deploy, rollback, create, resume, topup', () => {
  test('updates an existing lease and smoke-tests it', async () => {
    const w = world();
    serveApp(w);
    await deployExisting(client(w), ADDR, makeLease(LEASE_UUID) as never, SETTINGS);
    expect(w.updates).toHaveLength(1);
    expect(w.running).toBe(NEW);
    expect(readFileSync(process.env.GITHUB_OUTPUT!, 'utf8')).toContain('outcome=updated');
  });

  test('skips update when a newer workflow run is already deployed', async () => {
    const w = world({
      releases: [
        {
          version: 2,
          status: 'active',
          manifest: encode(stack(OLD, 'newer-300-1')),
          image: 'stack',
          created_at: '',
        },
      ],
      runningRelease: 'newer-300-1',
    });
    serveApp(w);
    await deployExisting(client(w), ADDR, makeLease(LEASE_UUID) as never, SETTINGS);
    expect(w.updates).toHaveLength(0);
    expect(readFileSync(process.env.GITHUB_OUTPUT!, 'utf8')).toContain('outcome=superseded');
  });

  test('refuses cross-environment update when existing manifest has another chainTier', async () => {
    const mainnetEnv = { ...TESTNET_APP_ENV, NEXT_PUBLIC_CHAIN_TIER: 'mainnet' };
    const w = world({
      releases: [
        {
          version: 1,
          status: 'active',
          manifest: encode(stack(OLD, 'old-100-1', mainnetEnv)),
          image: 'stack',
          created_at: '',
        },
      ],
    });
    serveApp(w);
    await expect(
      deployExisting(client(w), ADDR, makeLease(LEASE_UUID) as never, SETTINGS)
    ).rejects.toThrow('NEXT_PUBLIC_CHAIN_TIER="mainnet", expected "testnet"');
    expect(w.updates).toHaveLength(0);
  });

  test('refuses cross-environment update even when a newer failed release has the requested tier', async () => {
    const mainnetEnv = {
      ...TESTNET_APP_ENV,
      NEXT_PUBLIC_CHAIN_TIER: 'mainnet',
      NEXT_PUBLIC_CHAIN_ID: 'manifest-ledger-mainnet',
    };
    const w = world({
      releases: [
        {
          version: 2,
          status: 'failed',
          manifest: encode(stack(NEW, 'failed-150-1', TESTNET_APP_ENV)),
          image: 'stack',
          created_at: '',
        },
        {
          version: 1,
          status: 'active',
          manifest: encode(stack(OLD, 'old-100-1', mainnetEnv)),
          image: 'stack',
          created_at: '',
        },
      ],
    });
    serveApp(w);
    await expect(
      deployExisting(client(w), ADDR, makeLease(LEASE_UUID) as never, SETTINGS)
    ).rejects.toThrow('NEXT_PUBLIC_CHAIN_TIER="mainnet", expected "testnet"');
    expect(w.updates).toHaveLength(0);

    await expect(
      setDomain(client(w), ADDR, SETTINGS, {
        resolveCname: async () => [LEASE_FQDN],
        smokeAttempts: 1,
        smokeDelayMs: 0,
      })
    ).rejects.toThrow('NEXT_PUBLIC_CHAIN_TIER="mainnet", expected "testnet"');
    expect(w.domainClaims).toHaveLength(0);
  });

  test('refuses updates and domain claims when active manifest is missing or blank on tier or chain ID', async () => {
    const cases: { name: string; env: Record<string, string>; expectedError: string }[] = [
      {
        name: 'missing tier',
        env: { ...TESTNET_APP_ENV, NEXT_PUBLIC_CHAIN_TIER: '' },
        expectedError: 'NEXT_PUBLIC_CHAIN_TIER=(missing), expected "testnet"',
      },
      {
        name: 'missing chain ID',
        env: { ...TESTNET_APP_ENV, NEXT_PUBLIC_CHAIN_ID: '   ' },
        expectedError: 'NEXT_PUBLIC_CHAIN_ID=(missing), expected "manifest-ledger-testnet"',
      },
      {
        name: 'both omitted',
        env: { NEXT_PUBLIC_CHAIN: 'manifesttestnet' },
        expectedError: 'NEXT_PUBLIC_CHAIN_TIER=(missing), expected "testnet"',
      },
    ];

    for (const c of cases) {
      const w = world({
        releases: [
          {
            version: 1,
            status: 'active',
            manifest: encode(stack(OLD, 'old-100-1', c.env)),
            image: 'stack',
            created_at: '',
          },
        ],
      });
      serveApp(w);
      await expect(
        deployExisting(client(w), ADDR, makeLease(LEASE_UUID) as never, SETTINGS)
      ).rejects.toThrow(c.expectedError);
      expect(w.updates).toHaveLength(0);

      await expect(
        setDomain(client(w), ADDR, SETTINGS, {
          resolveCname: async () => [LEASE_FQDN],
          smokeAttempts: 1,
          smokeDelayMs: 0,
        })
      ).rejects.toThrow(c.expectedError);
      expect(w.domainClaims).toHaveLength(0);
    }
  });

  test('refuses active foreign-repo lease even when a newer failed release uses our repo', async () => {
    const w = world({
      releases: [
        {
          version: 2,
          status: 'failed',
          manifest: encode(stack(NEW, 'failed-150-1')),
          image: 'stack',
          created_at: '',
        },
        {
          version: 1,
          status: 'active',
          manifest: encode(stack('ghcr.io/other/app@sha256:' + 'c'.repeat(64), 'old-100-1')),
          image: 'stack',
          created_at: '',
        },
      ],
    });
    serveApp(w);
    await expect(
      deployExisting(client(w), ADDR, makeLease(LEASE_UUID) as never, SETTINGS)
    ).rejects.toThrow('refusing to replace it');
    expect(w.updates).toHaveLength(0);
  });

  test('requires lease pin to adopt a lease with no active manifest', async () => {
    const w = world({ releases: [] });
    serveApp(w);
    await expect(
      deployExisting(client(w), ADDR, makeLease(LEASE_UUID) as never, SETTINGS)
    ).rejects.toThrow('has no active manifest');
    expect(w.updates).toHaveLength(0);

    await deployExisting(client(w), ADDR, makeLease(LEASE_UUID) as never, {
      ...SETTINGS,
      pinnedLease: LEASE_UUID,
    });
    expect(w.updates).toHaveLength(1);
    expect(w.running).toBe(NEW);
  });

  test('rolls back to the previous manifest when the new image fails smoke checks', async () => {
    const w = world({ healthy: img => img === OLD });
    serveApp(w);
    await expect(
      deployExisting(client(w), ADDR, makeLease(LEASE_UUID) as never, SETTINGS)
    ).rejects.toThrow('previous release restored and serving');
    expect(w.updates).toHaveLength(2);
    expect(w.running).toBe(OLD);
  });

  test('rolls back and re-verifies the custom domain when public-domain smoke fails for the new image', async () => {
    const domain = 'testnet-wallet.manifest.network';
    const leaseWithDomain = makeLease(LEASE_UUID, SERVICE, domain);
    const w = world({
      customDomain: domain,
      leases: { [LeaseState.LEASE_STATE_ACTIVE]: [leaseWithDomain] },
      // Lease URL passes for both images, but custom domain fails (503) for NEW and recovers on OLD.
      healthy: (img, host) => host !== domain || img === OLD,
    });
    serveApp(w);
    await expect(
      deployExisting(client(w), ADDR, leaseWithDomain as never, SETTINGS)
    ).rejects.toThrow('previous release restored and serving');
    expect(w.updates).toHaveLength(2);
    expect(w.running).toBe(OLD);
    // Custom domain was verified again after restoring OLD (last host smoked).
    expect(w.smokedHosts.at(-1)).toBe(domain);
  });

  test('does not send a redundant rollback when Fred rejected the update and only the public domain is down', async () => {
    const domain = 'testnet-wallet.manifest.network';
    const leaseWithDomain = makeLease(LEASE_UUID, SERVICE, domain);
    const w = world({
      customDomain: domain,
      leases: { [LeaseState.LEASE_STATE_ACTIVE]: [leaseWithDomain] },
      failFirstUpdate: ManifestMCPErrorCode.MAINTENANCE_REQUEST_FAILED,
      // Previous release stays active and healthy on the lease URL; only the public domain returns 503.
      healthy: (_img, host) => host !== domain,
    });
    serveApp(w);
    await expect(
      deployExisting(client(w), ADDR, leaseWithDomain as never, SETTINGS)
    ).rejects.toThrow(
      `previous release (${OLD}) is still healthy on the lease, so no rollback was sent, but https://${domain} failed verification`
    );
    // Only the original rejected update was attempted; no second updateApp() was sent.
    expect(w.updates).toHaveLength(1);
    expect(w.running).toBe(OLD);
  });

  test('reports CRITICAL if the custom domain still fails after rolling back', async () => {
    const domain = 'testnet-wallet.manifest.network';
    const leaseWithDomain = makeLease(LEASE_UUID, SERVICE, domain);
    const w = world({
      customDomain: domain,
      leases: { [LeaseState.LEASE_STATE_ACTIVE]: [leaseWithDomain] },
      healthy: (_img, host) => host !== domain,
    });
    serveApp(w);
    await expect(
      deployExisting(client(w), ADDR, leaseWithDomain as never, SETTINGS)
    ).rejects.toThrow(
      'CRITICAL: update failed and the previous release could not be verified after rollback'
    );
    expect(w.updates).toHaveLength(2);
    expect(w.running).toBe(OLD);
  });

  test('creates a new lease when none exists and prints cutover instructions', async () => {
    const w = world({ releases: [], leases: { [LeaseState.LEASE_STATE_ACTIVE]: [] } });
    serveApp(w);
    await create(client(w), ADDR, SETTINGS);
    expect(w.deploys).toBe(1);
    expect(w.running).toBe(NEW);
    const summaryText = readFileSync(process.env.GITHUB_STEP_SUMMARY!, 'utf8');
    expect(summaryText).toContain('TESTNET_LEASE_UUID');
    expect(summaryText).toContain('testnet-wallet.manifest.network');
  });

  test('resumes an interrupted pending lease creation when metaHash matches', async () => {
    const manifest = stack(NEW, SETTINGS.release);
    const hash = createHash('sha256')
      .update(Buffer.from(JSON.stringify(manifest)))
      .digest();
    const pendingLease = {
      ...makeLease(LEASE_UUID),
      state: LeaseState.LEASE_STATE_PENDING,
      metaHash: hash,
    };
    const w = world({
      releases: [
        {
          version: 1,
          status: 'active',
          manifest: encode(manifest),
          image: 'stack',
          created_at: '',
        },
      ],
      running: NEW,
      runningRelease: SETTINGS.release,
      leases: { [LeaseState.LEASE_STATE_PENDING]: [pendingLease] },
    });
    serveApp(w);
    await resume(client(w), ADDR, { ...SETTINGS, pinnedLease: LEASE_UUID });
    expect(readFileSync(process.env.GITHUB_OUTPUT!, 'utf8')).toContain('outcome=resumed');
  });

  test('topUp moves spare PWR on testnet and keeps 1 PWR reserve on mainnet', async () => {
    const w = world({ wallet: 5_000_000n });
    serveApp(w);
    await topUp(client(w), ADDR, SETTINGS);
    expect(w.funded).toEqual([5_000_000n]);

    const wMain = world({ wallet: 5_000_000n });
    serveApp(wMain);
    await topUp(client(wMain), ADDR, {
      ...SETTINGS,
      deployment: 'mainnet',
      network: 'mainnet',
    });
    expect(wMain.funded).toEqual([4_000_000n]);
  });

  test('findLease refuses pending or duplicate leases', async () => {
    const wPending = world({
      leases: {
        [LeaseState.LEASE_STATE_ACTIVE]: [],
        [LeaseState.LEASE_STATE_PENDING]: [makeLease(LEASE_UUID)],
      },
    });
    await expect(findLease(client(wPending), ADDR, SERVICE)).rejects.toThrow('pending lease');
  });
});

describe('set-domain', () => {
  test('fails DNS preflight when CNAME does not point to the lease hostname', async () => {
    const w = world();
    serveApp(w);
    await expect(
      setDomain(client(w), ADDR, SETTINGS, {
        resolveCname: async () => ['other.example.com'],
        smokeAttempts: 1,
        smokeDelayMs: 0,
      })
    ).rejects.toThrow('DNS preflight failed');
    expect(w.domainClaims).toHaveLength(0);
  });

  test('claims the custom domain after DNS preflight passes and verifies HTTPS', async () => {
    const w = world();
    serveApp(w);
    await setDomain(client(w), ADDR, SETTINGS, {
      resolveCname: async () => [`${LEASE_FQDN}.`],
      smokeAttempts: 1,
      smokeDelayMs: 0,
    });
    expect(w.domainClaims).toEqual([
      {
        leaseUuid: LEASE_UUID,
        customDomain: 'testnet-wallet.manifest.network',
        serviceName: SERVICE,
      },
    ]);
    expect(readFileSync(process.env.GITHUB_OUTPUT!, 'utf8')).toContain('outcome=domain-verified');
  });

  test('refuses to claim a custom domain when the lease has no active manifest', async () => {
    const w = world({ releases: [] });
    serveApp(w);
    await expect(
      setDomain(
        client(w),
        ADDR,
        { ...SETTINGS, pinnedLease: LEASE_UUID },
        { resolveCname: async () => [LEASE_FQDN], smokeAttempts: 1, smokeDelayMs: 0 }
      )
    ).rejects.toThrow('has no active manifest; deploy the lease before claiming');
    expect(w.domainClaims).toHaveLength(0);
  });

  test('is idempotent when the lease already claims the custom domain', async () => {
    const existing = makeLease(LEASE_UUID, SERVICE, 'testnet-wallet.manifest.network');
    const w = world({
      customDomain: 'testnet-wallet.manifest.network',
      leases: { [LeaseState.LEASE_STATE_ACTIVE]: [existing] },
    });
    serveApp(w);
    await setDomain(client(w), ADDR, SETTINGS, {
      resolveCname: async () => [LEASE_FQDN],
      smokeAttempts: 1,
      smokeDelayMs: 0,
    });
    expect(w.domainClaims).toHaveLength(0);
    expect(readFileSync(process.env.GITHUB_OUTPUT!, 'utf8')).toContain('outcome=domain-verified');
  });
});
