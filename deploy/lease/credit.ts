// What a wallet's lease credit is worth, read from the chain's REST API at one block. No secret,
// no dependency: the daily check (runway.ts) and the deploy's own summaries (lease.ts) share it.

type Coin = { denom: string; amount: string };
/** An active lease as the REST API returns it. */
export type ChainLease = {
  uuid: string;
  last_settled_at?: string | null;
  items?: { quantity?: string; locked_price?: Coin; service_name?: string }[];
};

export type CreditSnapshot = Readonly<{
  /** The block every value was read at. */
  height: string;
  /** The wallet's active leases. All of them draw on the same credit. */
  leases: ChainLease[];
  /** The credit account's balance, which only goes down when a provider withdraws. */
  balance: bigint;
  /** Charges that have accrued since each lease was last settled and are not withdrawn yet. */
  owed: bigint;
  perSecond: bigint;
  /** Days until the balance, less what is already owed, is used up. Infinite with no active lease. */
  days: number;
}>;

export type SnapshotOptions = Readonly<{
  fetcher?: typeof fetch;
  retryDelayMs?: number;
  /** Wait for the API to reach this block: the height of a transaction whose effect must show. */
  minHeight?: string;
}>;

/** One block of the chain: every read is made at this height, and its time is "now". */
type Block = Readonly<{ height: string; time: number }>;

async function getJson(
  fetcher: typeof fetch,
  url: string,
  block?: Block
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (block) headers['x-cosmos-block-height'] = block.height;
  const response = await fetcher(url, { signal: AbortSignal.timeout(20_000), headers });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  // The node reports the height it answered at. Another height would mix two states of the chain.
  const answered = response.headers.get('grpc-metadata-x-cosmos-block-height');
  if (block && response.status === 200 && answered !== null && answered !== block.height) {
    throw new Error(`the chain answered at block ${answered} instead of ${block.height}`);
  }
  return { status: response.status, body };
}

async function latestBlock(fetcher: typeof fetch, rest: string): Promise<Block> {
  const { status, body } = await getJson(
    fetcher,
    `${rest}/cosmos/base/tendermint/v1beta1/blocks/latest`
  );
  const header = (body.block as { header?: { height?: string; time?: string } } | undefined)
    ?.header;
  const time = Date.parse(header?.time ?? '');
  if (
    status !== 200 ||
    !header?.height ||
    !/^[0-9]+$/.test(header.height) ||
    !Number.isFinite(time)
  ) {
    throw new Error(`the chain did not report its latest block (HTTP ${status})`);
  }
  return { height: header.height, time };
}

async function activeLeases(
  fetcher: typeof fetch,
  rest: string,
  address: string,
  block: Block
): Promise<ChainLease[]> {
  const leases: ChainLease[] = [];
  for (let key: string | undefined; ;) {
    const page = new URL(`${rest}/liftedinit/billing/v1/leases/tenant/${address}`);
    page.searchParams.set('state_filter', 'LEASE_STATE_ACTIVE');
    page.searchParams.set('pagination.limit', '100');
    if (key) page.searchParams.set('pagination.key', key);
    const { status, body } = await getJson(fetcher, page.href, block);
    if (status !== 200)
      throw new Error(`the chain answered HTTP ${status} for the wallet's leases`);
    leases.push(...((body.leases as ChainLease[] | undefined) ?? []));
    key = (body.pagination as { next_key?: string | null } | undefined)?.next_key ?? undefined;
    if (!key) return leases;
  }
}

async function creditBalance(
  fetcher: typeof fetch,
  rest: string,
  denom: string,
  address: string,
  block: Block
): Promise<bigint> {
  const { status, body } = await getJson(
    fetcher,
    `${rest}/liftedinit/billing/v1/credit/${address}`,
    block
  );
  if (status === 404 && body.message === 'credit account not found') return 0n; // never funded
  if (status !== 200) {
    throw new Error(`the chain answered HTTP ${status} for the wallet's credit account`);
  }
  return BigInt((body.balances as Coin[] | undefined)?.find(c => c.denom === denom)?.amount ?? '0');
}

/**
 * The active leases and the credit balance of one wallet, read at the same block, with that
 * block's time as "now". Read at different times, a provider withdrawal in between would be
 * counted twice: once in the lower balance, and again as charges accrued since the settlement
 * time read before it.
 */
export async function creditSnapshot(
  rest: string,
  denom: string,
  address: string,
  options: SnapshotOptions = {}
): Promise<CreditSnapshot> {
  const fetcher = options.fetcher ?? fetch;
  // The endpoint is several nodes: one that is a block behind refuses the height another just
  // reported, or has not seen a transaction yet. A fresh snapshot a moment later settles it.
  let state: { block: Block; leases: ChainLease[]; balance: bigint } | undefined;
  for (let attempt = 1; state === undefined; attempt += 1) {
    try {
      const block = await latestBlock(fetcher, rest);
      if (options.minHeight !== undefined && BigInt(block.height) < BigInt(options.minHeight)) {
        throw new Error(
          `the chain's API is at block ${block.height}, before block ${options.minHeight}`
        );
      }
      const leases = await activeLeases(fetcher, rest, address, block);
      state = {
        block,
        leases,
        balance: await creditBalance(fetcher, rest, denom, address, block),
      };
    } catch (error) {
      if (attempt >= 3) throw error;
      await Bun.sleep(options.retryDelayMs ?? 3_000);
    }
  }
  const { block, leases, balance } = state;

  // A provider only withdraws now and then (weekly on mainnet), so what has accrued since the
  // last settlement is still in the balance but already spent. The locked price is per unit per
  // second.
  let perSecond = 0n;
  let owed = 0n;
  for (const lease of leases) {
    const settled = lease.last_settled_at ? Date.parse(lease.last_settled_at) : Number.NaN;
    const unsettledSeconds =
      Number.isFinite(settled) && block.time > settled
        ? BigInt(Math.floor((block.time - settled) / 1000))
        : 0n;
    for (const item of lease.items ?? []) {
      if (item.locked_price?.denom !== denom) continue;
      const rate = BigInt(item.locked_price.amount) * BigInt(item.quantity ?? '1');
      perSecond += rate;
      owed += rate * unsettledSeconds;
    }
  }
  const left = balance > owed ? balance - owed : 0n;
  const days = perSecond === 0n ? Number.POSITIVE_INFINITY : Number(left / perSecond) / 86_400;
  return { height: block.height, leases, balance, owed, perSecond, days };
}
