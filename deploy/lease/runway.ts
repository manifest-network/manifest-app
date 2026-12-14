// Checks, without any secret, that a deployment's lease is active and that its credit will last.
// Fails when it is not, so a scheduled run turns into a notification before the lease closes.
//
//   bun run runway.ts
//
// Environment:
//   MANIFEST_DEPLOYMENT  testnet or mainnet: the lease's service name and pinned wallet.
//   MANIFEST_NETWORK     testnet or mainnet.
//   MANIFEST_LEASE_UUID  optional: the lease the deployment is pinned to; that exact lease must be active.
//   MIN_RUNWAY_DAYS      fail below this many days of credit; default 30 on mainnet, 7 on testnet.
import { appendFile } from 'node:fs/promises';

import { type ChainLease, creditSnapshot } from './credit';
import { DEPLOYMENTS, type Deployment, NETWORKS, type Network, PWR_DENOM } from './lease';

export type Runway = Readonly<{
  lease: string;
  /** The credit account's balance, which only goes down when a provider withdraws. */
  balance: bigint;
  /** Charges that have accrued since each lease was last settled and are not withdrawn yet. */
  owed: bigint;
  perSecond: bigint;
  /** Days until the balance, less what is already owed, is used up. */
  days: number;
}>;
export type RunwayOptions = Readonly<{
  pinnedLease?: string;
  fetcher?: typeof fetch;
  retryDelayMs?: number;
}>;

/**
 * Reads the chain's REST API only, at one block (credit.ts). Throws when the lease the deploy
 * would use is not active: the pinned one, or else the wallet's only lease with the deployment's
 * service name.
 */
export async function runway(
  deployment: Deployment,
  network: Network,
  address: string,
  options: RunwayOptions = {}
): Promise<Runway> {
  const { service } = DEPLOYMENTS[deployment];
  const { leases, balance, owed, perSecond, days } = await creditSnapshot(
    NETWORKS[network].restUrl,
    PWR_DENOM,
    address,
    options
  );
  const matching = leases.filter(l => l.items?.some(item => item.service_name === service));
  let lease: ChainLease | undefined;
  if (options.pinnedLease) {
    // Any active lease of the wallet: a deploy also accepts a pinned lease made by hand, whose
    // item has no service name.
    lease = leases.find(l => l.uuid === options.pinnedLease);
    if (!lease) {
      throw new Error(
        `the pinned ${service} lease is not active on ${NETWORKS[network].chainId}: the ${deployment} deployment is down. Active ${service} leases: ${matching.map(l => l.uuid).join(', ') || 'none'}`
      );
    }
  } else {
    if (matching.length > 1) {
      throw new Error(
        `${address} has ${matching.length} active ${service} leases (${matching.map(l => l.uuid).join(', ')}); a deploy would refuse to choose. Pin one or close the others`
      );
    }
    lease = matching[0];
    if (!lease) {
      throw new Error(
        `${address} has no active ${service} lease on ${NETWORKS[network].chainId}: the ${deployment} deployment is down or was never created`
      );
    }
  }
  return { lease: lease.uuid, balance, owed, perSecond, days };
}

if (import.meta.main) {
  const text = (error: unknown) =>
    (error instanceof Error ? error.message : String(error)).replace(
      /[\p{Cc}\p{Zl}\p{Zp}]+/gu,
      ' '
    );
  try {
    const deployment = process.env.MANIFEST_DEPLOYMENT?.trim() as Deployment;
    const network = process.env.MANIFEST_NETWORK?.trim() as Network;
    const pinnedLease = process.env.MANIFEST_LEASE_UUID?.trim() || undefined;
    if (!(deployment in DEPLOYMENTS)) {
      throw new Error('MANIFEST_DEPLOYMENT must be testnet or mainnet');
    }
    if (!(network in NETWORKS)) {
      throw new Error('MANIFEST_NETWORK must be testnet or mainnet');
    }
    const defaultMinimum = deployment === 'mainnet' ? '30' : '7';
    const minimum = Number(process.env.MIN_RUNWAY_DAYS?.trim() || defaultMinimum);
    // The wallet the deploy insists on (lease.ts), so the check watches the same account.
    const address = DEPLOYMENTS[deployment].wallet;
    if (!address) {
      throw new Error(
        `DEPLOYMENTS.${deployment}.wallet is not set in deploy/lease/lease.ts yet (docs/deployment/fred.md, One-time setup).`
      );
    }
    if (!Number.isFinite(minimum) || minimum < 0) {
      throw new Error('MIN_RUNWAY_DAYS must be a number of days');
    }

    const result = await runway(deployment, network, address, { pinnedLease });
    const pwr = (upwr: bigint) => `${(Number(upwr) / 1e6).toFixed(4)} PWR`;
    const line = `${pwr(result.balance)} of credit, ${pwr(result.owed)} of it already owed; about ${result.days.toFixed(1)} days left at ${pwr(result.perSecond * 86_400n)}/day (lease ${result.lease})`;
    console.log(`[runway] ${deployment}: ${line}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        `### Manifest Wallet ${deployment} credit\n\n${line}\n`
      );
    }
    if (result.days < minimum) {
      throw new Error(
        `Lease credit runs out in about ${result.days.toFixed(1)} days, less than ${minimum}. When it does the lease closes and the site goes down. Send PWR to ${address} and run the topup command (docs/deployment/fred.md).`
      );
    }
  } catch (error) {
    console.log(
      `::error title=Manifest Wallet lease credit::${text(error).replaceAll('%', '%25')}`
    );
    process.exit(1);
  }
}
