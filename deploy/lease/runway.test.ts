// Offline checks of the credit check against a fake chain REST API. No network.
import { describe, expect, test } from 'bun:test';

import { creditSnapshot } from './credit';
import { PWR_DENOM } from './lease';
import { runway } from './runway';

const ADDR = 'manifest1tenant';
const NOW = new Date('2026-12-11T12:00:00Z');
const DAY = 86_400;
const item = (service: string, perSecond: string, quantity = '1') => ({
  quantity,
  service_name: service,
  locked_price: { denom: PWR_DENOM, amount: perSecond },
});
/** A lease last settled the given number of days before NOW. */
const lease = (uuid: string, items: ReturnType<typeof item>[], settledDaysAgo = 0) => ({
  uuid,
  items,
  last_settled_at: new Date(NOW.getTime() - settledDaysAgo * DAY * 1000).toISOString(),
});

type ChainOptions = {
  leases: ReturnType<typeof lease>[];
  credit?: string;
  creditStatus?: number;
  pageSize?: number;
  /** The height the node says it answered the credit read at, when it is not the one asked for. */
  creditAnsweredAt?: string;
  /** Fail this many credit reads before answering. */
  creditFailures?: number;
};

/** A chain whose latest block is 1000, at NOW. */
function chain(options: ChainOptions) {
  const urls: string[] = [];
  const heights: (string | null)[] = [];
  let failures = 0;
  const at = (height: string | null) => ({
    headers: { 'grpc-metadata-x-cosmos-block-height': height ?? '1000' },
  });
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const height = new Headers(init?.headers).get('x-cosmos-block-height');
    if (url.pathname.endsWith('/blocks/latest')) {
      return Response.json({ block: { header: { height: '1000', time: NOW.toISOString() } } });
    }
    urls.push(url.href);
    heights.push(height);
    if (url.pathname.endsWith(`/credit/${ADDR}`)) {
      if ((options.creditFailures ?? 0) > failures) {
        failures += 1;
        return Response.json(
          { code: 2, message: 'invalid height: cannot query with height in the future' },
          { status: 400 }
        );
      }
      if (options.creditStatus) {
        return Response.json({ code: 5 }, { status: options.creditStatus });
      }
      return Response.json(
        {
          balances: [
            { denom: 'umfx', amount: '5' },
            { denom: PWR_DENOM, amount: options.credit ?? '0' },
          ],
        },
        at(options.creditAnsweredAt ?? height)
      );
    }
    const size = options.pageSize ?? 100;
    const start = Number(url.searchParams.get('pagination.key') ?? '0');
    const next = start + size < options.leases.length ? String(start + size) : null;
    return Response.json(
      { leases: options.leases.slice(start, start + size), pagination: { next_key: next } },
      at(height)
    );
  }) as typeof fetch;
  return { urls, heights, fetcher, retryDelayMs: 0 };
}

describe('the credit check', () => {
  test('reads the mainnet REST API and reports the days of credit left', async () => {
    // docker-nano: 3600 upwr per hour, stored as 1 upwr per second.
    const { urls, heights, ...options } = chain({
      leases: [lease('L1', [item('manifest-app', '1')])],
      credit: String(DAY * 45),
    });
    expect(await runway('mainnet', 'mainnet', ADDR, options)).toEqual({
      lease: 'L1',
      balance: 3_888_000n,
      owed: 0n,
      perSecond: 1n,
      days: 45,
    });
    expect(heights).toEqual(['1000', '1000']);
    expect(urls[0]).toBe(
      `https://nodes.manifest.network/manifest/api/liftedinit/billing/v1/leases/tenant/${ADDR}?state_filter=LEASE_STATE_ACTIVE&pagination.limit=100`
    );
    expect(urls[1]).toBe(
      `https://nodes.manifest.network/manifest/api/liftedinit/billing/v1/credit/${ADDR}`
    );
  });

  test('takes off what has accrued since the provider last withdrew', async () => {
    const options = chain({
      leases: [lease('L1', [item('manifest-app', '1')], 5)],
      credit: String(DAY * 31),
    });
    const result = await runway('mainnet', 'mainnet', ADDR, options);
    expect(result.owed).toBe(BigInt(DAY * 5));
    expect(result.days).toBe(26);
  });

  test('reports no days left when more is owed than the balance holds', async () => {
    const options = chain({
      leases: [lease('L1', [item('manifest-app', '1')], 10)],
      credit: String(DAY * 3),
    });
    expect((await runway('mainnet', 'mainnet', ADDR, options)).days).toBe(0);
  });

  test('counts every active lease of the wallet against the same credit, across pages', async () => {
    const options = chain({
      leases: [
        lease('other', [item('something-else', '2', '3')], 1),
        lease('L2', [item('manifest-app-testnet', '500')], 2),
      ],
      credit: String(506 * DAY * 10 + 6 * DAY + 1000 * DAY),
      pageSize: 1,
    });
    const result = await runway('testnet', 'testnet', ADDR, options);
    expect(result.lease).toBe('L2');
    expect(result.perSecond).toBe(506n);
    expect(result.owed).toBe(BigInt(6 * DAY + 1000 * DAY));
    expect(result.days).toBe(10);
  });

  test('fails when the deployment has no active lease, even with credit left', async () => {
    const options = chain({
      leases: [lease('L2', [item('manifest-app-testnet', '500')])],
      credit: '1000000000',
    });
    await expect(runway('mainnet', 'mainnet', ADDR, options)).rejects.toThrow(
      'no active manifest-app lease'
    );
  });

  test('with a pinned lease, fails when that lease is gone even if another one matches', async () => {
    const options = chain({
      leases: [lease('survivor', [item('manifest-app', '1')])],
      credit: String(DAY * 400),
    });
    await expect(
      runway('mainnet', 'mainnet', ADDR, { ...options, pinnedLease: 'pinned' })
    ).rejects.toThrow(
      'the pinned manifest-app lease is not active on manifest-ledger-mainnet: the mainnet deployment is down. Active manifest-app leases: survivor'
    );
    expect(
      (await runway('mainnet', 'mainnet', ADDR, { ...options, pinnedLease: 'survivor' })).lease
    ).toBe('survivor');
  });

  test('refuses a balance read at another block than the leases', async () => {
    const options = chain({
      leases: [lease('L1', [item('manifest-app', '1')], 7)],
      credit: String(DAY * 35),
      creditAnsweredAt: '1003',
    });
    await expect(runway('mainnet', 'mainnet', ADDR, options)).rejects.toThrow(
      'answered at block 1003 instead of 1000'
    );
  });

  test('takes a fresh snapshot when a node cannot answer at the block yet', async () => {
    const { heights, ...options } = chain({
      leases: [lease('L1', [item('manifest-app', '1')])],
      credit: String(DAY * 45),
      creditFailures: 2,
    });
    expect((await runway('mainnet', 'mainnet', ADDR, options)).days).toBe(45);
    expect(heights).toHaveLength(6);
  });
});

describe('the credit snapshot', () => {
  const REST = 'https://nodes.example/api';

  test('waits for the block of a transaction whose effect must show', async () => {
    const { fetcher, retryDelayMs } = chain({
      leases: [lease('L1', [item('manifest-app', '1')])],
      credit: String(DAY * 45),
    });
    expect(
      (await creditSnapshot(REST, PWR_DENOM, ADDR, { fetcher, retryDelayMs, minHeight: '1000' }))
        .height
    ).toBe('1000');
    await expect(
      creditSnapshot(REST, PWR_DENOM, ADDR, { fetcher, retryDelayMs, minHeight: '1001' })
    ).rejects.toThrow('before block 1001');
  });

  test('counts a credit account that was never funded as empty', async () => {
    const { fetcher, retryDelayMs } = chain({ leases: [] });
    const unfunded = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes('/credit/')
        ? Response.json(
            { code: 5, message: 'credit account not found', details: [] },
            { status: 404 }
          )
        : fetcher(input, init)) as typeof fetch;
    const snapshot = await creditSnapshot(REST, PWR_DENOM, ADDR, {
      fetcher: unfunded,
      retryDelayMs,
    });
    expect(snapshot.balance).toBe(0n);
    expect(snapshot.days).toBe(Number.POSITIVE_INFINITY);
  });
});
