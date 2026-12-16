// Creates, updates, verifies, claims custom domains for, and tops up Manifest Wallet leases on
// Manifest Network. Ported from Alberto's lease script (which follows exurgy-austin-demo and
// manifest-monitor); see docs/deployment/fred.md.
//
//   bun run lease.ts deploy      create the lease if absent, else update it; verify; roll back on failure
//   bun run lease.ts plan        report what deploy would do; reads only, broadcasts nothing
//   bun run lease.ts resume      re-upload the manifest of a lease whose creation was interrupted
//   bun run lease.ts topup       move the wallet's spare PWR into lease credit
//   bun run lease.ts set-domain  verify DNS CNAME, claim the deployment custom domain on-chain, verify HTTPS
//
// Environment (the workflows set these; see docs/deployment/fred.md):
//   MANIFEST_MNEMONIC            deployment wallet (secret). Required. Must match DEPLOYMENTS.<dep>.wallet.
//   MANIFEST_DEPLOYMENT          testnet or mainnet: selects service name, custom domain, and chain tier.
//   MANIFEST_NETWORK             testnet or mainnet: the chain the lease lives on.
//   MANIFEST_IMAGE               <image repository>@sha256:<64 hex>. Required for deploy and resume.
//   MANIFEST_RELEASE_ID          <commit>-<run id>-<attempt>, passed in container env and label. Required for deploy and resume.
//   MANIFEST_LEASE_UUID          optional: pin the lease to update (never creates one). Required for resume.
//                                The workflows take it from TESTNET_LEASE_UUID or MAINNET_LEASE_UUID.
//   MANIFEST_SKU                 SKU name for a new lease; default docker-micro on testnet, docker-nano on mainnet.
//   MANIFEST_FRED_COMPATIBILITY  provider protocol, pr240 (default: every provider runs Fred v0.14) or v0.13.
//   SKIP_DNS_CHECK               optional "true" for set-domain only: skip the DNS CNAME preflight.
//   NEXT_PUBLIC_*                runtime app configuration passed into the container manifest on deploy/resume.
import {
  type BrandedLease,
  type BuildManifestOptions,
  type ConnectionDetails,
  type FredClient,
  type FredCompatibility,
  type FredLeaseRelease,
  ManifestMCPError,
  ManifestMCPErrorCode,
  MnemonicWalletProvider,
  createConfig,
  isNotFoundError,
  parseFqdn,
  parseLeaseUuid,
  sanitizeForLogging,
} from '@manifest-network/manifest-sdk';
import {
  LeaseState,
  buildManifest,
  buildStackManifest,
  getLeaseReleases,
  leaseStateToJSON,
  resolveProviderUrl,
  uploadLeaseData,
  validateManifest,
} from '@manifest-network/manifest-sdk/deploy';
import { createFredClientNode } from '@manifest-network/manifest-sdk/node';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { resolveCname as nodeResolveCname } from 'node:dns/promises';
import { appendFile } from 'node:fs/promises';

import { creditSnapshot } from './credit';
import { type RobotsExpectation, type SmokeOptions, smoke } from './smoke';

export const PWR_DENOM =
  'factory/manifest1afk9zr2hn2jsac63h4hm60vl9z3e5u69gndzf7c99cqge3vzwjzsfmy9qj/upwr';

// Credit is funded by sending PWR to the deployment wallet: every deploy, and the topup command,
// move what the wallet can spare into its credit account.
export const NETWORKS = {
  testnet: {
    chainId: 'manifest-ledger-testnet',
    rpcUrl: 'https://nodes.liftedinit.tech/manifest/testnet/rpc',
    restUrl: 'https://nodes.liftedinit.tech/manifest/testnet/api',
    gasPrice: '1.1umfx',
    sku: 'docker-micro',
    // Fees are paid in MFX here, so all of the wallet's PWR can become credit.
    feeReserve: 0n,
  },
  mainnet: {
    chainId: 'manifest-ledger-mainnet',
    rpcUrl: 'https://nodes.manifest.network/manifest/rpc',
    restUrl: 'https://nodes.manifest.network/manifest/api',
    gasPrice: `0.5${PWR_DENOM}`,
    sku: 'docker-nano',
    // Fees are paid in PWR here, about 0.1 PWR per transaction: 1 PWR stays in the wallet for them.
    feeReserve: 1_000_000n,
  },
} as const;
export type Network = keyof typeof NETWORKS;

export const IMAGE_REPOSITORY = 'ghcr.io/manifest-network/manifest-app/manifest-app';

/**
 * One lease per deployment. The service name identifies the lease on chain; the image repository
 * and NEXT_PUBLIC_CHAIN_TIER guard it. pinVariable is the repository variable that pins the lease.
 *
 * wallet is the address MANIFEST_MNEMONIC must be the key of. It is pinned here, under CODEOWNERS
 * review, because the lease pin and environment secret can be changed outside git review. Leave
 * empty until the deployment wallet is created; checkWallet refuses to sign until it is populated.
 */
export const DEPLOYMENTS = {
  testnet: {
    service: 'manifest-app-testnet',
    repository: IMAGE_REPOSITORY,
    chainTier: 'testnet',
    customDomain: 'testnet-wallet.manifest.network',
    pinVariable: 'TESTNET_LEASE_UUID',
    // TODO: Set to the testnet deployment wallet address (manifest1...) before enabling TESTNET_DEPLOY_ENABLED.
    wallet: '',
  },
  mainnet: {
    service: 'manifest-app',
    repository: IMAGE_REPOSITORY,
    chainTier: 'mainnet',
    customDomain: 'wallet.manifest.network',
    pinVariable: 'MAINNET_LEASE_UUID',
    // TODO: Set to the mainnet deployment wallet address (manifest1...) before enabling MAINNET_DEPLOY_ENABLED.
    wallet: '',
  },
} as const;
export type Deployment = keyof typeof DEPLOYMENTS;

/** Required runtime NEXT_PUBLIC_* keys (mirrors config/env.ts). */
export const REQUIRED_APP_ENV_KEYS = [
  'NEXT_PUBLIC_CHAIN',
  'NEXT_PUBLIC_CHAIN_ID',
  'NEXT_PUBLIC_CHAIN_TIER',
  'NEXT_PUBLIC_RPC_URL',
  'NEXT_PUBLIC_API_URL',
  'NEXT_PUBLIC_WALLETCONNECT_KEY',
  'NEXT_PUBLIC_WEB3AUTH_CLIENT_ID',
] as const;

/** Optional runtime NEXT_PUBLIC_* keys forwarded when non-empty (mirrors config/env.ts). */
export const OPTIONAL_APP_ENV_KEYS = [
  'NEXT_PUBLIC_WEB3AUTH_NETWORK',
  'NEXT_PUBLIC_EXPLORER_URL',
  'NEXT_PUBLIC_INDEXER_URL',
  'NEXT_PUBLIC_OSMOSIS_CHAIN',
  'NEXT_PUBLIC_OSMOSIS_CHAIN_ID',
  'NEXT_PUBLIC_OSMOSIS_RPC_URL',
  'NEXT_PUBLIC_OSMOSIS_API_URL',
  'NEXT_PUBLIC_OSMOSIS_EXPLORER_URL',
  'NEXT_PUBLIC_MINIMUM_VOTING_PERIOD',
  'NEXT_PUBLIC_UPGRADE_MIN_BLOCK_OFFSET',
  'NEXT_PUBLIC_MFX_TO_PWR_CONVERSION_CONTRACT_ADDRESS',
] as const;

/** Throws unless the deployment wallet is pinned and matches MANIFEST_MNEMONIC. */
export function checkWallet(
  deployment: Deployment,
  address: string,
  expectedWallet: string = DEPLOYMENTS[deployment].wallet
): void {
  const wallet = expectedWallet.trim();
  if (!wallet) {
    throw new Error(
      `The ${deployment} deployment wallet address is not pinned yet in deploy/lease/lease.ts ` +
        `(DEPLOYMENTS.${deployment}.wallet). Set it to the wallet address (this mnemonic is ${address}) ` +
        `before enabling deploys (docs/deployment/fred.md, One-time setup).`
    );
  }
  if (address !== wallet) {
    throw new Error(
      `MANIFEST_MNEMONIC is the key of ${address}, but the ${deployment} deployment's wallet is ${wallet}. ` +
        `Nothing was changed. If the secret was replaced by mistake, store the right mnemonic again; ` +
        `to move the deployment to another wallet, change the address in deploy/lease/lease.ts (docs/deployment/fred.md, The wallet address).`
    );
  }
}

const PORT = '3000/tcp';
export const RELEASE_LABEL = 'network.manifest.app.release';
const RUNWAY_WARNING_DAYS = 14;
/** Smallest amount worth a credit-funding transaction when sweeping the wallet. */
const MIN_SWEEP = 1_000_000n;

// ---- small helpers -------------------------------------------------------------------------

/** One line, no control characters: provider and chain errors are untrusted text. */
function oneLine(value: unknown): string {
  return String(value).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ');
}

function log(message: string): void {
  console.log(`[lease] ${oneLine(message)}`);
}

function warn(message: string): void {
  console.log(`::warning title=Manifest Wallet lease::${oneLine(message).replaceAll('%', '%25')}`);
}

function setting(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function required(name: string): string {
  const value = setting(name);
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function output(name: string, value: string): Promise<void> {
  const file = process.env.GITHUB_OUTPUT;
  if (file) await appendFile(file, `${name}=${oneLine(value)}\n`);
}

async function summary(...lines: string[]): Promise<void> {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) await appendFile(file, `${lines.map(oneLine).join('\n')}\n`);
}

function errorText(error: unknown, depth = 0): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause =
    error instanceof Error && error.cause !== undefined && depth < 3
      ? ` (cause: ${errorText(error.cause, depth + 1)})`
      : '';
  return oneLine(sanitizeForLogging(message)) + cause;
}

function pwr(upwr: bigint): string {
  return `${(Number(upwr) / 1e6).toFixed(4)} PWR`;
}

// ---- settings and client -------------------------------------------------------------------

export type Settings = Readonly<{
  deployment: Deployment;
  network: Network;
  /** On-chain service name of the lease this deployment owns. */
  service: string;
  /** Image repository the lease must run; a lease running anything else is never touched. */
  repository: string;
  /** Expected NEXT_PUBLIC_CHAIN_TIER for this deployment (testnet or mainnet). */
  chainTier: string;
  /** Public custom domain for this deployment (e.g. wallet.manifest.network). */
  customDomain: string;
  image?: string;
  release?: string;
  appEnv?: Readonly<Record<string, string>>;
  pinnedLease?: string;
  sku: string;
  compatibility?: FredCompatibility;
  skipDnsCheck?: boolean;
}>;
type Command = 'deploy' | 'plan' | 'resume' | 'topup' | 'set-domain';

function choice<T extends string>(name: string, options: readonly T[]): T {
  const value = required(name);
  if (!(options as readonly string[]).includes(value)) {
    throw new Error(`${name} must be one of: ${options.join(', ')}`);
  }
  return value as T;
}

/** Collects runtime NEXT_PUBLIC_* env vars from the given source and validates required keys. */
export function readAppEnv(
  chainTier: string,
  expectedChainId: string,
  source: Readonly<Record<string, string | undefined>> = process.env
): Record<string, string> {
  const missing: string[] = [];
  const collected: [string, string][] = [];
  for (const key of REQUIRED_APP_ENV_KEYS) {
    const value = source[key]?.trim();
    if (!value) missing.push(key);
    else collected.push([key, value]);
  }
  if (missing.length > 0) {
    throw new Error(`Missing required runtime environment variables: ${missing.join(', ')}`);
  }
  const actualTier = source.NEXT_PUBLIC_CHAIN_TIER?.trim();
  if (actualTier !== chainTier) {
    throw new Error(
      `NEXT_PUBLIC_CHAIN_TIER is "${actualTier}", expected "${chainTier}" for this deployment`
    );
  }
  const actualChainId = source.NEXT_PUBLIC_CHAIN_ID?.trim();
  if (actualChainId !== expectedChainId) {
    throw new Error(
      `NEXT_PUBLIC_CHAIN_ID is "${actualChainId}", expected "${expectedChainId}" for this network`
    );
  }
  for (const key of OPTIONAL_APP_ENV_KEYS) {
    const value = source[key]?.trim();
    if (value) collected.push([key, value]);
  }
  collected.sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(collected);
}

function readSettings(command: Command): Settings {
  const deployment = choice('MANIFEST_DEPLOYMENT', Object.keys(DEPLOYMENTS) as Deployment[]);
  const network = choice('MANIFEST_NETWORK', Object.keys(NETWORKS) as Network[]);
  if (deployment !== network) {
    throw new Error(`MANIFEST_DEPLOYMENT (${deployment}) must match MANIFEST_NETWORK (${network})`);
  }
  const { service, repository, chainTier, customDomain } = DEPLOYMENTS[deployment];
  const needsImage = command === 'deploy' || command === 'resume';
  const image = needsImage ? required('MANIFEST_IMAGE') : setting('MANIFEST_IMAGE');
  if (
    image !== undefined &&
    !new RegExp(`^${repository.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@sha256:[0-9a-f]{64}$`).test(
      image
    )
  ) {
    throw new Error(
      `MANIFEST_IMAGE must be ${repository}@sha256:<64 hex digits>; a tag is not enough, providers pin image content per manifest`
    );
  }
  const release = needsImage ? required('MANIFEST_RELEASE_ID') : setting('MANIFEST_RELEASE_ID');
  if (release !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(release)) {
    throw new Error(
      'MANIFEST_RELEASE_ID must be 1-63 characters: letters, digits, dot, underscore or hyphen'
    );
  }
  const appEnv = needsImage ? readAppEnv(chainTier, NETWORKS[network].chainId) : undefined;
  // Every Manifest provider runs Fred v0.14, which SDK 0.25 still calls the opt-in pr240 mode.
  const compatibility = setting('MANIFEST_FRED_COMPATIBILITY') ?? 'pr240';
  if (compatibility !== 'v0.13' && compatibility !== 'pr240') {
    throw new Error('MANIFEST_FRED_COMPATIBILITY must be v0.13 or pr240');
  }
  return {
    deployment,
    network,
    service,
    repository,
    chainTier,
    customDomain,
    image,
    release,
    appEnv,
    pinnedLease: setting('MANIFEST_LEASE_UUID'),
    sku: setting('MANIFEST_SKU') ?? NETWORKS[network].sku,
    compatibility,
    skipDnsCheck: setting('SKIP_DNS_CHECK') === 'true',
  };
}

async function connect(
  settings: Settings
): Promise<{ client: FredClient; close: () => Promise<void> }> {
  const { chainId, rpcUrl, restUrl, gasPrice } = NETWORKS[settings.network];
  const config = createConfig({
    chainId,
    rpcUrl,
    restUrl,
    gasPrice,
    addressPrefix: 'manifest',
    gasMultiplier: 1.5,
  });
  const wallet = new MnemonicWalletProvider(config, required('MANIFEST_MNEMONIC'));
  try {
    const client = await createFredClientNode({
      config,
      walletProvider: wallet,
      fredCompatibility: settings.compatibility,
    });
    return {
      client,
      close: async () => {
        client.dispose();
        await wallet.disconnect();
      },
    };
  } catch (error) {
    await wallet.disconnect();
    throw error;
  }
}

// ---- finding the lease ---------------------------------------------------------------------

function stateName(state: LeaseState): string {
  return leaseStateToJSON(state).replace('LEASE_STATE_', '').toLowerCase();
}

/** Fetch all pages: the wallet may hold other leases. */
async function tenantLeases(
  client: FredClient,
  address: string,
  stateFilter: LeaseState
): Promise<BrandedLease[]> {
  const leases: BrandedLease[] = [];
  for (let offset = 0n; ;) {
    const page = await client.getLeasesByTenant({
      tenant: address,
      stateFilter,
      limit: 50n,
      offset,
    });
    leases.push(...page.leases);
    if (page.leases.length === 0) return leases;
    offset += BigInt(page.leases.length);
    if (offset >= page.total) return leases;
  }
}

/** Select only this deployment's on-chain service name; the image and tier are checked again before updating. */
export async function findLease(
  client: FredClient,
  address: string,
  service: string,
  pinned?: string
): Promise<BrandedLease | undefined> {
  if (pinned) {
    const lease = await client.getLease(parseLeaseUuid(pinned));
    if (!lease) throw new Error(`the pinned lease ${pinned} is not a lease on this network`);
    if (lease.tenant !== address) {
      throw new Error(
        `lease ${pinned} belongs to ${lease.tenant}, not to the deployment wallet ${address}`
      );
    }
    if (lease.state !== LeaseState.LEASE_STATE_ACTIVE) {
      throw new Error(
        `the pinned lease ${pinned} is ${stateName(lease.state)}; clear the lease pin to let the workflow create a new lease (docs/deployment/fred.md, Operations)`
      );
    }
    return lease;
  }
  const query = async (state: LeaseState) =>
    (await tenantLeases(client, address, state)).filter(lease =>
      lease.items.some(item => item.serviceName === service)
    );
  const [active, pending] = await Promise.all([
    query(LeaseState.LEASE_STATE_ACTIVE),
    query(LeaseState.LEASE_STATE_PENDING),
  ]);
  if (pending.length > 0) {
    throw new Error(
      `${service} has a pending lease (${pending.map(l => l.uuid).join(', ')}). Wait for activation or expiry; refusing to create another`
    );
  }
  if (active.length > 1) {
    throw new Error(
      `${service} has ${active.length} active leases (${active.map(l => l.uuid).join(', ')}); pin the one to update (docs/deployment/fred.md, Settings)`
    );
  }
  return active[0];
}

// ---- manifests and Fred releases -----------------------------------------------------------

type Shape = { kind: 'stack'; service: string } | { kind: 'flat' };

function decodeManifest(release: FredLeaseRelease): Record<string, unknown> | undefined {
  if (!release.manifest) return undefined;
  const parsed: unknown = JSON.parse(Buffer.from(release.manifest, 'base64').toString('utf8'));
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}

function services(
  manifest: Record<string, unknown>
): Record<string, Record<string, unknown>> | undefined {
  const value = manifest.services;
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, Record<string, unknown>>)
    : undefined;
}

function primaryService(manifest: Record<string, unknown>): Record<string, unknown> | undefined {
  const stack = services(manifest);
  return stack ? Object.values(stack)[0] : manifest;
}

/**
 * Keep the shape the lease was created with: Fred matches stack services to the lease's items, and
 * an item without a service name takes a flat manifest (a lease made by hand with deploy_app).
 */
export function shapeOf(lease: BrandedLease): Shape {
  if (lease.items.length !== 1) {
    throw new Error(
      `lease ${lease.uuid} has ${lease.items.length} items; this script manages a single service`
    );
  }
  const name = lease.items[0].serviceName;
  return name ? { kind: 'stack', service: name } : { kind: 'flat' };
}

export function customDomainOf(lease: BrandedLease, shape: Shape): string | undefined {
  const item =
    shape.kind === 'stack'
      ? lease.items.find(i => i.serviceName === shape.service)
      : lease.items[0];
  const domain = item?.customDomain?.trim();
  return domain ? domain : undefined;
}

function imagesOf(manifest: Record<string, unknown>): string[] {
  const stack = services(manifest);
  const entries = stack ? Object.values(stack) : [manifest];
  return entries.map(service => String(service.image ?? ''));
}

function labelOf(manifest: Record<string, unknown>): string | undefined {
  const service = primaryService(manifest);
  const labels = service?.labels as Record<string, unknown> | undefined;
  const value = labels?.[RELEASE_LABEL];
  return typeof value === 'string' ? value : undefined;
}

function envValueOf(manifest: Record<string, unknown>, key: string): string | undefined {
  const service = primaryService(manifest);
  const env = service?.env as Record<string, unknown> | undefined;
  const value = env?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function isOurs(image: string, repository: string): boolean {
  return (
    image.startsWith(`${repository}@`) || image.startsWith(`${repository}:`) || image === repository
  );
}

/** Next.js standalone listens on 3000/tcp and answers /healthz; init: true enables tini PID 1. */
export function serviceConfig(
  image: string,
  release: string,
  appEnv: Readonly<Record<string, string>>
): BuildManifestOptions {
  const envEntries = Object.entries({ ...appEnv, MANIFEST_RELEASE_ID: release }).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return {
    image,
    ports: { [PORT]: { ingress: true } },
    env: Object.fromEntries(envEntries),
    labels: { [RELEASE_LABEL]: release },
    health_check: {
      test: ['CMD', 'bun', 'healthcheck.mjs'],
      interval: '30s',
      timeout: '5s',
      retries: 3,
      start_period: '15s',
    },
    init: true,
    stop_grace_period: '20s',
  };
}

export function desiredManifest(
  shape: Shape,
  image: string,
  release: string,
  appEnv: Readonly<Record<string, string>>
): Record<string, unknown> {
  const service = serviceConfig(image, release, appEnv);
  const manifest =
    shape.kind === 'stack'
      ? buildStackManifest({ services: { [shape.service]: service } })
      : buildManifest(service);
  const validation = validateManifest(manifest);
  if (!validation.valid) {
    throw new Error(`generated manifest is invalid: ${validation.errors.join('; ')}`);
  }
  return manifest;
}

function canonical(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, x]) => [k, sort(x)])
          )
        : v;
  return JSON.stringify(sort(value));
}

/**
 * Release IDs end in <run id>-<attempt>. True when the lease already runs a newer workflow run, so a
 * re-run of an old run never moves the lease backwards.
 */
export function superseded(deployed: string | undefined, candidate: string): boolean {
  const order = (id: string | undefined) => {
    const match = id ? /-(\d{1,15})-(\d{1,15})$/.exec(id) : null;
    return match ? { run: Number(match[1]), attempt: Number(match[2]) } : undefined;
  };
  const a = order(deployed);
  const b = order(candidate);
  if (!a || !b) return false;
  return a.run === b.run ? a.attempt > b.attempt : a.run > b.run;
}

type LeaseHandle = Readonly<{
  client: FredClient;
  address: string;
  lease: BrandedLease;
  providerUrl: string;
  deployment: Deployment;
  network: Network;
  chainTier: string;
  customDomain: string;
}>;

/** Expected X-Robots-Tag policy: noindex everywhere except mainnet on its canonical custom domain. */
export function expectedRobotsFor(
  deployment: Deployment,
  target: 'lease' | 'custom-domain'
): RobotsExpectation {
  return deployment === 'mainnet' && target === 'custom-domain' ? 'index' : 'noindex';
}

function checks(
  handle: Pick<LeaseHandle, 'deployment' | 'network' | 'chainTier'>,
  target: 'lease' | 'custom-domain',
  release: string | undefined,
  extra: SmokeOptions = {}
): SmokeOptions {
  return {
    log,
    expectedChainTier: handle.chainTier,
    expectedChainId: NETWORKS[handle.network].chainId,
    expectedRelease: release,
    expectedRobots: expectedRobotsFor(handle.deployment, target),
    ...extra,
  };
}

async function releases(handle: LeaseHandle): Promise<FredLeaseRelease[]> {
  // A fresh ADR-036 token per request: the provider tracks used tokens.
  const token = await handle.client.providerAuth.providerToken({
    address: handle.address,
    leaseUuid: handle.lease.uuid,
  });
  const history = await getLeaseReleases(
    handle.providerUrl,
    handle.lease.uuid,
    token,
    handle.client.fetch
  );
  return [...history.releases].sort((a, b) => b.version - a.version);
}

async function connection(handle: LeaseHandle): Promise<ConnectionDetails> {
  const info = await handle.client.getLeaseConnectionInfo({
    address: handle.address,
    leaseUuid: handle.lease.uuid,
    providerUuid: handle.lease.providerUuid,
  });
  return info.connection;
}

export function urlOf(conn: ConnectionDetails | undefined, shape: Shape): string | undefined {
  if (!conn) return undefined;
  const service = shape.kind === 'stack' ? conn.services?.[shape.service] : undefined;
  const fqdn =
    service?.fqdn ||
    conn.fqdn ||
    conn.instances?.find(i => i.fqdn)?.fqdn ||
    Object.values(conn.services ?? {}).find(s => s.fqdn)?.fqdn;
  return fqdn ? `https://${fqdn}` : undefined;
}

function runningImages(conn: ConnectionDetails, shape: Shape): string[] {
  const instances =
    (shape.kind === 'stack' ? conn.services?.[shape.service]?.instances : undefined) ??
    conn.instances ??
    [];
  return instances.map(i => i.image).filter((image): image is string => Boolean(image));
}

/** Fred reports the manifest as active and its container runs the image; returns the lease URL. */
async function verifyActive(
  handle: LeaseHandle,
  manifest: Record<string, unknown>,
  shape: Shape,
  image: string,
  attempts = 12
): Promise<{ url: string; version: number }> {
  let last: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const active = (await releases(handle)).find(r => r.status.toLowerCase() === 'active');
      if (!active) throw new Error('Fred reports no active release');
      const deployed = decodeManifest(active);
      if (!deployed || canonical(deployed) !== canonical(manifest)) {
        throw new Error(`active Fred release ${active.version} is not the requested manifest`);
      }
      const conn = await connection(handle);
      const running = runningImages(conn, shape);
      if (running.length === 0 || running.some(r => r !== image)) {
        throw new Error(`the lease still runs ${running.join(', ')}`);
      }
      const url = urlOf(conn, shape);
      if (!url) throw new Error('Fred returned no hostname for the lease');
      return { url, version: active.version };
    } catch (error) {
      last = error;
      if (attempt < attempts) await Bun.sleep(5_000);
    }
  }
  throw new Error('Fred did not report the requested manifest as running', { cause: last });
}

function updateOptions(handle: LeaseHandle) {
  return {
    providerUrl: handle.providerUrl,
    pollOptions: { intervalMs: 5_000, timeoutMs: 10 * 60_000 },
  };
}

function indeterminate(error: unknown): boolean {
  return (
    error instanceof ManifestMCPError && error.code === ManifestMCPErrorCode.UPDATE_INDETERMINATE
  );
}

// ---- credit --------------------------------------------------------------------------------

type Credit = Readonly<{ balance: bigint; available: bigint }>;

async function credit(client: FredClient, address: string): Promise<Credit> {
  try {
    const account = await client.query.liftedinit.billing.v1.creditAccount({ tenant: address });
    const amount = (coins: readonly { denom: string; amount: string }[]) =>
      BigInt(coins.find(c => c.denom === PWR_DENOM)?.amount ?? '0');
    return {
      balance: amount(account.balances),
      available: amount(account.availableBalances),
    };
  } catch (error) {
    if (isNotFoundError(error)) return { balance: 0n, available: 0n }; // never funded
    throw error;
  }
}

/**
 * Best effort: a failed read must not fail a deploy that already succeeded. The balance and the
 * charges come from one block of the chain (credit.ts), as in the daily check.
 */
async function reportRunway(network: Network, address: string, after?: string): Promise<string> {
  let snapshot: Awaited<ReturnType<typeof creditSnapshot>>;
  try {
    snapshot = await creditSnapshot(NETWORKS[network].restUrl, PWR_DENOM, address, {
      minHeight: after,
    });
  } catch (error) {
    return `unavailable (${errorText(error)})`;
  }
  const { balance, owed, perSecond, days } = snapshot;
  if (perSecond === 0n) return `${pwr(balance)} (no active lease)`;
  const left = balance > owed ? balance - owed : 0n;
  const text = `${pwr(left)} left of ${pwr(balance)}, about ${days.toFixed(1)} days at ${pwr(perSecond * 3_600n)}/hour`;
  if (days < RUNWAY_WARNING_DAYS) {
    warn(
      `Lease credit runs out in about ${days.toFixed(1)} days. When it does, the lease closes and a new one gets a new hostname; fund the credit account (docs/deployment/fred.md).`
    );
  }
  return text;
}

// ---- commands ------------------------------------------------------------------------------

function assertManifestMatchesDeployment(
  leaseUuid: string,
  manifest: Record<string, unknown>,
  settings: Settings
): void {
  const foreign = imagesOf(manifest).filter(image => !isOurs(image, settings.repository));
  if (foreign.length > 0) {
    throw new Error(
      `lease ${leaseUuid} runs ${foreign.join(', ')}, not ${settings.repository}; refusing to replace it`
    );
  }
  const existingTier = envValueOf(manifest, 'NEXT_PUBLIC_CHAIN_TIER');
  if (existingTier !== settings.chainTier) {
    throw new Error(
      `lease ${leaseUuid} has NEXT_PUBLIC_CHAIN_TIER=${existingTier ? `"${existingTier}"` : '(missing)'}, expected "${settings.chainTier}"; refusing cross-environment update`
    );
  }
  const expectedChainId = NETWORKS[settings.network].chainId;
  const existingChainId = envValueOf(manifest, 'NEXT_PUBLIC_CHAIN_ID');
  if (existingChainId !== expectedChainId) {
    throw new Error(
      `lease ${leaseUuid} has NEXT_PUBLIC_CHAIN_ID=${existingChainId ? `"${existingChainId}"` : '(missing)'}, expected "${expectedChainId}"; refusing cross-environment update`
    );
  }
}

async function inspect(
  client: FredClient,
  address: string,
  lease: BrandedLease,
  settings: Settings,
  pinned: boolean
) {
  const handle: LeaseHandle = {
    client,
    address,
    lease,
    providerUrl: await resolveProviderUrl(client, lease.providerUuid),
    deployment: settings.deployment,
    network: settings.network,
    chainTier: settings.chainTier,
    customDomain: settings.customDomain,
  };
  const history = await releases(handle);
  const latest = history[0] ? decodeManifest(history[0]) : undefined;
  const activeRelease = history.find(r => r.status.toLowerCase() === 'active');
  const active = activeRelease ? decodeManifest(activeRelease) : undefined;
  if (active) {
    assertManifestMatchesDeployment(lease.uuid, active, settings);
  } else {
    if (latest) {
      assertManifestMatchesDeployment(lease.uuid, latest, settings);
    }
    if (!pinned) {
      throw new Error(
        `lease ${lease.uuid} has no active manifest, so it cannot be identified as ${settings.service}; set the repository variable ${DEPLOYMENTS[settings.deployment].pinVariable} to adopt it`
      );
    }
  }
  return { handle, shape: shapeOf(lease), active, activeRelease };
}

type FullDeploySettings = Settings & {
  image: string;
  release: string;
  appEnv: Readonly<Record<string, string>>;
};

export async function deployExisting(
  client: FredClient,
  address: string,
  lease: BrandedLease,
  settings: FullDeploySettings
): Promise<void> {
  const { handle, shape, active, activeRelease } = await inspect(
    client,
    address,
    lease,
    settings,
    Boolean(settings.pinnedLease)
  );
  const manifest = desiredManifest(shape, settings.image, settings.release, settings.appEnv);
  const activeDomain = customDomainOf(lease, shape);
  const activePublicDomain =
    activeDomain && normalizeFqdn(activeDomain) === normalizeFqdn(settings.customDomain)
      ? normalizeFqdn(settings.customDomain)
      : undefined;
  await output('lease_uuid', lease.uuid);
  log(
    `updating lease ${lease.uuid} via ${handle.providerUrl} (active release ${activeRelease?.version ?? 'none'})`
  );

  const deployedRelease = active ? labelOf(active) : undefined;
  if (superseded(deployedRelease, settings.release)) {
    const url = urlOf(await connection(handle).catch(() => undefined), shape);
    if (url) await output('url', url);
    await output('outcome', 'superseded');
    warn(
      `The lease already runs ${deployedRelease}, from a newer workflow run; left it unchanged.`
    );
    await summary(
      `### Manifest Wallet ${settings.deployment} lease unchanged`,
      '',
      `Lease \`${lease.uuid}\` already runs \`${deployedRelease}\`, from a newer run than \`${settings.release}\`.`
    );
    return;
  }

  let outcome = 'updated';
  if (active && canonical(active) === canonical(manifest)) {
    outcome = 'unchanged';
    log('the lease already runs this manifest; verifying only');
  } else {
    try {
      await client.updateApp(
        { address, leaseUuid: lease.uuid, manifest: JSON.stringify(manifest) },
        updateOptions(handle)
      );
    } catch (error) {
      if (indeterminate(error) || !active) throw error;
      throw await rollBack(handle, shape, active, error, activePublicDomain);
    }
  }

  let result: { url: string; version: number };
  let publicUrl: string;
  try {
    result = await verifyActive(handle, manifest, shape, settings.image);
    await smoke(result.url, checks(handle, 'lease', settings.release));
    publicUrl = result.url;
    if (activePublicDomain) {
      publicUrl = `https://${activePublicDomain}`;
      await smoke(
        publicUrl,
        checks(handle, 'custom-domain', settings.release, {
          attempts: 12,
          delayMs: 5_000,
        })
      );
    }
  } catch (error) {
    if (outcome === 'unchanged' || !active) throw error;
    throw await rollBack(handle, shape, active, error, activePublicDomain);
  }

  await output('lease_url', result.url);
  await output('url', publicUrl);
  await output('outcome', outcome);
  await summary(
    `### Manifest Wallet ${settings.deployment} lease ${outcome}`,
    '',
    '| | |',
    '|---|---|',
    `| URL | ${publicUrl} |`,
    ...(activeDomain ? [`| Lease URL | ${result.url} |`] : []),
    `| Lease | \`${lease.uuid}\` |`,
    `| Image | \`${settings.image}\` |`,
    `| Release | \`${settings.release}\` (Fred version ${result.version}) |`,
    `| Credit | ${await reportRunway(settings.network, address)} |`
  );
  log(`${outcome}: ${publicUrl} runs ${settings.image}`);
}

/** False while Fred is still applying the newest release (status "deploying"), for up to 5 minutes. */
async function settled(handle: LeaseHandle): Promise<boolean> {
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    try {
      if ((await releases(handle))[0]?.status.toLowerCase() !== 'deploying') return true;
    } catch {
      // provider briefly unreachable: keep waiting
    }
    if (attempt < 30) await Bun.sleep(10_000);
  }
  return false;
}

/** Put the previous manifest back after a failed update, then report both outcomes. */
async function rollBack(
  handle: LeaseHandle,
  shape: Shape,
  previous: Record<string, unknown>,
  cause: unknown,
  activePublicDomain?: string
): Promise<Error> {
  log(`update failed: ${errorText(cause)}`);
  const previousImage = imagesOf(previous)[0] ?? '';
  const previousRelease = labelOf(previous);
  // An accepted update whose wait timed out may still be running; a second command would collide.
  if (!(await settled(handle))) {
    await summary(
      `### CRITICAL: Manifest Wallet ${handle.deployment} lease update failed while the provider was still applying it`,
      '',
      'No rollback was sent. Check the lease by hand (docs/deployment/fred.md, Operations).'
    );
    return new Error(
      'CRITICAL: update failed and the provider is still applying it, so no rollback was sent',
      { cause }
    );
  }
  // Fred refuses a bad update before touching the container, and restores the previous one when the
  // new container fails to start. Re-submitting would only restart a healthy app. Keep the public
  // domain check outside this catch so a routing outage never triggers a redundant rollback.
  let kept: { url: string; version: number } | undefined;
  try {
    const candidate = await verifyActive(handle, previous, shape, previousImage, 1);
    await smoke(candidate.url, checks(handle, 'lease', previousRelease, { attempts: 3 }));
    kept = candidate;
  } catch {
    log('the previous release is not serving; restoring its manifest');
  }
  if (kept) {
    if (activePublicDomain) {
      try {
        await smoke(
          `https://${activePublicDomain}`,
          checks(handle, 'custom-domain', previousRelease, { attempts: 3, delayMs: 5_000 })
        );
      } catch (domainError) {
        await summary(
          `### CRITICAL: Manifest Wallet ${handle.deployment} lease update failed; previous release is running on the lease but ${activePublicDomain} failed verification`,
          '',
          `The lease still runs \`${previousImage}\` (Fred version ${kept.version}) at ${kept.url}, so no redundant rollback was sent. Check DNS/TLS routing for \`${activePublicDomain}\` (docs/deployment/fred.md, Operations).`
        );
        return new AggregateError(
          [cause, domainError],
          `CRITICAL: update failed; previous release (${previousImage}) is still healthy on the lease, so no rollback was sent, but https://${activePublicDomain} failed verification`,
          { cause: domainError }
        );
      }
    }
    await summary(
      `### Manifest Wallet ${handle.deployment} lease update failed`,
      '',
      `The lease still runs \`${previousImage}\` (Fred version ${kept.version}); nothing was rolled back.`
    );
    return new Error(
      `update failed; the lease still runs the previous release (${previousImage})`,
      {
        cause,
      }
    );
  }
  try {
    await handle.client.updateApp(
      { address: handle.address, leaseUuid: handle.lease.uuid, manifest: JSON.stringify(previous) },
      updateOptions(handle)
    );
    const restored = await verifyActive(handle, previous, shape, previousImage);
    await smoke(restored.url, checks(handle, 'lease', previousRelease, { attempts: 12 }));
    if (activePublicDomain) {
      await smoke(
        `https://${activePublicDomain}`,
        checks(handle, 'custom-domain', previousRelease, { attempts: 12, delayMs: 5_000 })
      );
    }
    await summary(
      `### Manifest Wallet ${handle.deployment} lease update failed and was rolled back`,
      '',
      `The lease runs \`${previousImage}\` again (Fred version ${restored.version}).`
    );
    return new Error(`update failed; previous release restored and serving (${previousImage})`, {
      cause,
    });
  } catch (rollbackError) {
    await summary(
      `### CRITICAL: Manifest Wallet ${handle.deployment} lease update failed and the rollback did not verify`,
      '',
      'Check the lease by hand (docs/deployment/fred.md, Operations).'
    );
    return new AggregateError(
      [cause, rollbackError],
      'CRITICAL: update failed and the previous release could not be verified after rollback',
      { cause: rollbackError }
    );
  }
}

/** PWR in the wallet itself, as opposed to its credit account. */
async function walletPwr(client: FredClient, address: string): Promise<bigint> {
  const { balance } = await client.query.cosmos.bank.v1beta1.balance({
    address,
    denom: PWR_DENOM,
  });
  return BigInt(balance?.amount ?? '0');
}

/**
 * Move PWR from the wallet into its credit account. Returns the block the transfer is in, when
 * the chain client reports one.
 */
async function fundCredit(client: FredClient, amount: bigint): Promise<string | undefined> {
  const result = await client.fundCredits({ amount: `${amount}${PWR_DENOM}` });
  log(`moved ${pwr(amount)} from the wallet into lease credit`);
  const height = (result as { height?: unknown } | undefined)?.height;
  return typeof height === 'string' && /^[1-9][0-9]*$/.test(height) ? height : undefined;
}

/** Before a lease is created: cover a shortfall of its credit reservation from the wallet, or refuse. */
async function ensureReservation(
  client: FredClient,
  address: string,
  settings: Settings,
  reservation: bigint
): Promise<void> {
  const { available } = await credit(client, address);
  if (available >= reservation) return;
  const shortfall = reservation - available;
  const spendable = (await walletPwr(client, address)) - NETWORKS[settings.network].feeReserve;
  if (spendable < shortfall) {
    throw new Error(
      `a new ${settings.sku} lease reserves ${pwr(reservation)} of credit but ${address} has ${pwr(available)} available ` +
        `and ${pwr(spendable > 0n ? spendable : 0n)} to spare in the wallet; fund the wallet or its credit account first (docs/deployment/fred.md)`
    );
  }
  await fundCredit(client, shortfall);
}

export async function create(
  client: FredClient,
  address: string,
  settings: FullDeploySettings
): Promise<void> {
  const sku = await client.resolveSku({ size: settings.sku });
  const params = await client.getBillingParams();
  const unitSeconds =
    sku.billingUnit === 'day' ? 86_400n : sku.billingUnit === 'hour' ? 3_600n : undefined;
  if (sku.price?.denom === PWR_DENOM && unitSeconds !== undefined) {
    const reservation =
      (BigInt(sku.price.amount) * BigInt(params.minLeaseDuration) + unitSeconds - 1n) / unitSeconds;
    await ensureReservation(client, address, settings, reservation);
  }
  log(`no lease yet: creating a ${settings.sku} lease on provider ${sku.providerUuid}`);
  const shape: Shape = { kind: 'stack', service: settings.service };
  const manifest = desiredManifest(shape, settings.image, settings.release, settings.appEnv);
  const result = await client.deployApp(
    {
      services: {
        [settings.service]: serviceConfig(settings.image, settings.release, settings.appEnv),
      },
      size: settings.sku,
    },
    {
      timeout: 15 * 60_000,
      pollOptions: { intervalMs: 5_000, timeoutMs: 10 * 60_000 },
      onLeaseCreated: async leaseUuid => {
        log(`lease created: ${leaseUuid}`);
        await output('lease_uuid', leaseUuid);
        await summary(`Created lease \`${leaseUuid}\`.`);
      },
    }
  );
  const lease = await client.getLease(result.lease_uuid);
  if (!lease)
    throw new Error(`lease ${result.lease_uuid} is missing on chain right after creation`);
  const handle: LeaseHandle = {
    client,
    address,
    lease,
    providerUrl: result.provider_url,
    deployment: settings.deployment,
    network: settings.network,
    chainTier: settings.chainTier,
    customDomain: settings.customDomain,
  };
  const { url, version } = await verifyActive(handle, manifest, shape, settings.image);
  await smoke(url, checks(handle, 'lease', settings.release));

  const generatedHost = new URL(url).hostname;
  await output('lease_url', url);
  await output('url', url);
  await output('outcome', 'created');
  await summary(
    `### Manifest Wallet ${settings.deployment} lease created`,
    '',
    '| | |',
    '|---|---|',
    `| Lease URL | ${url} |`,
    `| Lease | \`${result.lease_uuid}\` (${settings.sku}) |`,
    `| Image | \`${settings.image}\` |`,
    `| Release | \`${settings.release}\` (Fred version ${version}) |`,
    `| Credit | ${await reportRunway(settings.network, address)} |`,
    '',
    `Next steps:`,
    `1. Pin this lease: set repository variable \`${DEPLOYMENTS[settings.deployment].pinVariable}\` to \`${result.lease_uuid}\`.`,
    `2. When ready to cut over \`${settings.customDomain}\`, point a grey-cloud (DNS-only) CNAME at \`${generatedHost}\`, then run \`set-domain\`.`
  );
  log(`created: ${url} runs ${settings.image}`);
}

/** Recover an interrupted initial upload without creating or changing any on-chain lease. */
export async function resume(
  client: FredClient,
  address: string,
  settings: FullDeploySettings
): Promise<void> {
  if (!settings.pinnedLease) throw new Error('resume requires MANIFEST_LEASE_UUID');
  const lease = await client.getLease(parseLeaseUuid(settings.pinnedLease));
  if (!lease || lease.tenant !== address) {
    throw new Error('resume lease is missing or belongs to another wallet');
  }
  if (
    lease.state !== LeaseState.LEASE_STATE_PENDING &&
    lease.state !== LeaseState.LEASE_STATE_ACTIVE
  ) {
    throw new Error(`cannot resume a ${stateName(lease.state)} lease`);
  }
  const shape = shapeOf(lease);
  if (shape.kind !== 'stack' || shape.service !== settings.service) {
    throw new Error(`resume only supports the ${settings.service} service`);
  }
  const manifest = desiredManifest(shape, settings.image, settings.release, settings.appEnv);
  const bytes = Buffer.from(JSON.stringify(manifest));
  const hash = createHash('sha256').update(bytes).digest();
  if (!hash.equals(Buffer.from(lease.metaHash))) {
    throw new Error(
      'resume manifest does not match the on-chain hash; use the original image, release ID, and environment variables from the failed run'
    );
  }
  const providerUrl = await resolveProviderUrl(client, lease.providerUuid);
  if (lease.state === LeaseState.LEASE_STATE_PENDING) {
    const token = await client.providerAuth.leaseDataToken({
      address,
      leaseUuid: lease.uuid,
      metaHashHex: hash.toString('hex'),
    });
    try {
      await uploadLeaseData(providerUrl, lease.uuid, bytes, token, client.fetch);
    } catch (error) {
      // A duplicate upload is already queued; wait for it instead of creating a replacement.
      if (!(error instanceof Error && 'status' in error && error.status === 409)) throw error;
    }
  }
  await client.waitForAppReady(
    { address, leaseUuid: lease.uuid },
    { timeoutMs: 10 * 60_000, intervalMs: 5_000 }
  );
  const handle: LeaseHandle = {
    client,
    address,
    lease,
    providerUrl,
    deployment: settings.deployment,
    network: settings.network,
    chainTier: settings.chainTier,
    customDomain: settings.customDomain,
  };
  const result = await verifyActive(handle, manifest, shape, settings.image);
  await smoke(result.url, checks(handle, 'lease', settings.release));
  await output('lease_uuid', lease.uuid);
  await output('lease_url', result.url);
  await output('url', result.url);
  await output('outcome', 'resumed');
  await summary(
    `### Manifest Wallet ${settings.deployment} lease recovered`,
    '',
    `URL: ${result.url}`,
    `Lease: \`${lease.uuid}\``,
    `Image: \`${settings.image}\``
  );
  log(`resumed: ${result.url} runs ${settings.image}`);
}

export type SetDomainOptions = Readonly<{
  resolveCname?: (hostname: string) => Promise<string[]>;
  smokeAttempts?: number;
  smokeDelayMs?: number;
}>;

function normalizeFqdn(name: string): string {
  return name.trim().replace(/\.+$/, '').toLowerCase();
}

/**
 * Verifies DNS points at the lease's generated hostname, claims the deployment's custom domain on
 * chain (MsgSetItemCustomDomain), and waits for Fred's Traefik + Let's Encrypt HTTPS to serve it.
 */
export async function setDomain(
  client: FredClient,
  address: string,
  settings: Settings,
  options: SetDomainOptions = {}
): Promise<void> {
  const lease = await findLease(client, address, settings.service, settings.pinnedLease);
  if (!lease) {
    throw new Error(`no active ${settings.service} lease found; deploy the lease first`);
  }
  const { handle, shape, active } = await inspect(
    client,
    address,
    lease,
    settings,
    Boolean(settings.pinnedLease)
  );
  if (!active) {
    throw new Error(
      `lease ${lease.uuid} has no active manifest; deploy the lease before claiming ${settings.customDomain}`
    );
  }
  const leaseUrl = urlOf(await connection(handle), shape);
  if (!leaseUrl) throw new Error(`Fred returned no generated hostname for lease ${lease.uuid}`);
  const expectedTarget = normalizeFqdn(new URL(leaseUrl).hostname);
  const domain = normalizeFqdn(settings.customDomain);

  if (!settings.skipDnsCheck) {
    const resolveCname = options.resolveCname ?? nodeResolveCname;
    let cnames: string[];
    try {
      cnames = (await resolveCname(domain)).map(normalizeFqdn);
    } catch (error) {
      throw new Error(
        `DNS preflight failed: could not resolve CNAME for ${domain} (${errorText(error)}). ` +
          `Create a grey-cloud (DNS-only) CNAME record ${domain} -> ${expectedTarget} first, wait for propagation, and re-run set-domain.`,
        { cause: error }
      );
    }
    if (!cnames.includes(expectedTarget)) {
      throw new Error(
        `DNS preflight failed: ${domain} CNAMEs to [${cnames.join(', ')}], expected ${expectedTarget}. ` +
          `Update the grey-cloud (DNS-only) CNAME record to ${expectedTarget} first, wait for propagation, and re-run set-domain.`
      );
    }
    log(`DNS preflight passed: ${domain} -> ${expectedTarget}`);
  }

  const currentDomain = customDomainOf(lease, shape);
  if (currentDomain && normalizeFqdn(currentDomain) === domain) {
    log(`lease ${lease.uuid} already claims custom domain ${domain}; verifying HTTPS`);
  } else {
    const result = await client.setItemCustomDomain({
      leaseUuid: parseLeaseUuid(lease.uuid),
      customDomain: parseFqdn(domain),
      ...(shape.kind === 'stack' ? { serviceName: shape.service } : {}),
    });
    log(`claimed custom domain ${domain} on lease ${lease.uuid} (tx ${result.transactionHash})`);
  }

  const publicUrl = `https://${domain}`;
  const expectedRelease = labelOf(active);
  await smoke(
    publicUrl,
    checks(handle, 'custom-domain', expectedRelease, {
      attempts: options.smokeAttempts ?? 36,
      delayMs: options.smokeDelayMs ?? 10_000,
    })
  );

  await output('lease_uuid', lease.uuid);
  await output('lease_url', leaseUrl);
  await output('url', publicUrl);
  await output('outcome', 'domain-verified');
  await summary(
    `### Manifest Wallet ${settings.deployment} custom domain active`,
    '',
    '| | |',
    '|---|---|',
    `| Public URL | ${publicUrl} |`,
    `| Lease URL | ${leaseUrl} |`,
    `| Lease | \`${lease.uuid}\` |`,
    `| Credit | ${await reportRunway(settings.network, address)} |`
  );
  log(`verified custom domain: ${publicUrl} -> ${expectedTarget}`);
}

async function plan(client: FredClient, address: string, settings: Settings): Promise<void> {
  log(
    `${settings.deployment} deployment wallet ${address} on ${NETWORKS[settings.network].chainId}`
  );
  const { balance: creditBalance, available } = await credit(client, address);
  log(
    `wallet ${pwr(await walletPwr(client, address))}; credit ${pwr(creditBalance)} (${pwr(available)} available for new leases)`
  );
  const lease = await findLease(client, address, settings.service, settings.pinnedLease);
  if (!lease) {
    const sku = await client.resolveSku({ size: settings.sku });
    log(
      `no lease: deploy would create a ${settings.sku} lease on provider ${sku.providerUuid} at ${sku.price?.amount ?? '?'} upwr per ${sku.billingUnit ?? '?'}`
    );
  } else {
    const { handle, shape, active, activeRelease } = await inspect(
      client,
      address,
      lease,
      settings,
      Boolean(settings.pinnedLease)
    );
    const url = urlOf(await connection(handle).catch(() => undefined), shape);
    const domain = customDomainOf(lease, shape);
    log(
      `lease ${lease.uuid} at ${url ?? '(no hostname)'} (custom domain: ${domain ?? 'none'}) ` +
        `runs ${active ? imagesOf(active).join(', ') : 'nothing'} ` +
        `(Fred version ${activeRelease?.version ?? 'none'}, release ${active ? (labelOf(active) ?? 'unlabelled') : 'none'})`
    );
    log(`credit: ${await reportRunway(settings.network, address)}`);
  }
}

/**
 * Moves the PWR the wallet can spare into its credit account and reports the runway, so a deposit
 * is one transfer to the wallet. On mainnet the fee reserve stays behind.
 */
export async function topUp(
  client: FredClient,
  address: string,
  settings: Settings
): Promise<void> {
  const { feeReserve } = NETWORKS[settings.network];
  const spare = (await walletPwr(client, address)) - feeReserve;
  const moved = spare >= MIN_SWEEP;
  let fundedAt: string | undefined;
  if (moved) fundedAt = await fundCredit(client, spare);
  else {
    log(
      `the wallet holds less than ${pwr(MIN_SWEEP)} beyond its fee reserve; nothing moved into credit`
    );
  }

  const runway = await reportRunway(settings.network, address, fundedAt);
  log(`credit: ${runway}`);
  await summary(
    `### Manifest Wallet ${settings.deployment} credit top-up`,
    '',
    moved
      ? `- Moved ${pwr(spare)} from the wallet into credit.`
      : `- Nothing to move: the wallet holds less than ${pwr(MIN_SWEEP)} beyond its fee reserve.`,
    `- Credit: ${runway}`
  );
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (
    command !== 'deploy' &&
    command !== 'plan' &&
    command !== 'resume' &&
    command !== 'topup' &&
    command !== 'set-domain'
  ) {
    throw new Error('usage: bun run lease.ts <deploy|plan|resume|topup|set-domain>');
  }
  const settings = readSettings(command);
  const { client, close } = await connect(settings);
  try {
    const address = await client.signer.getAddress();
    checkWallet(settings.deployment, address);
    if (command === 'plan') return await plan(client, address, settings);
    if (command === 'topup') return await topUp(client, address, settings);
    if (command === 'set-domain') return await setDomain(client, address, settings);
    const full = settings as FullDeploySettings;
    if (command === 'resume') return await resume(client, address, full);
    await output('image', full.image);
    // Every deploy also tops up, so a deposit made since the last one becomes credit before a
    // lease is created or runs dry. A failed top-up must not block the deploy itself.
    await topUp(client, address, settings).catch(error =>
      warn(`Credit top-up failed; deploying anyway: ${errorText(error)}`)
    );
    const lease = await findLease(client, address, settings.service, settings.pinnedLease);
    if (lease) await deployExisting(client, address, lease, full);
    else await create(client, address, full);
  } finally {
    await close();
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    const details = error instanceof AggregateError ? error.errors.map(errorText).join(' | ') : '';
    console.log(
      `::error title=Manifest Wallet lease::${(errorText(error) + (details ? ` [${details}]` : '')).replaceAll('%', '%25')}`
    );
    if (error instanceof ManifestMCPError && typeof error.details?.lease_uuid === 'string') {
      await output('lease_uuid', error.details.lease_uuid);
      await summary(
        `Lease involved: \`${oneLine(error.details.lease_uuid)}\`. Check it before re-running (docs/deployment/fred.md, Operations).`
      );
    }
    process.exit(1);
  }
}
