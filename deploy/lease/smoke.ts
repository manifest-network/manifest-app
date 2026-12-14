// Checks that a URL serves Manifest Wallet: /healthz, the Next.js app shell and a static JS chunk,
// security headers, X-Robots-Tag policy, /env-config.js, and /release.json. Used on the candidate
// container in CI, on the lease URL after a deploy, and on the public custom domain.
//
//   bun deploy/lease/smoke.ts http://127.0.0.1:18080 [attempts] [delay-ms]
//   EXPECTED_CHAIN_TIER=testnet EXPECTED_CHAIN_ID=manifest-ledger-testnet \
//   EXPECTED_RELEASE=<release id> EXPECTED_ROBOTS=noindex|index narrow the checks.
//
// No dependencies, so the image job can run it without installing anything.

export type RobotsExpectation = 'index' | 'noindex';

export type SmokeOptions = Readonly<{
  /** Release ID that /release.json must report. */
  expectedRelease?: string;
  /** Chain tier that /release.json and /env-config.js must report (testnet or mainnet). */
  expectedChainTier?: string;
  /** Chain ID that /env-config.js must report. */
  expectedChainId?: string;
  /** Whether GET / must include or omit X-Robots-Tag: noindex. */
  expectedRobots?: RobotsExpectation;
  /** Optional Host header override (useful for testing host-based middleware locally). */
  hostHeader?: string;
  attempts?: number;
  delayMs?: number;
  log?: (message: string) => void;
}>;

const REQUEST_TIMEOUT_MS = 10_000;
const REQUIRED_CSP_DIRECTIVES = ["frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'"];

async function get(
  base: URL,
  path: string,
  hostHeader?: string
): Promise<{ type: string; body: string; headers: Headers }> {
  const headers: Record<string, string> = { 'Cache-Control': 'no-cache' };
  if (hostHeader) headers['Host'] = hostHeader;
  const response = await fetch(new URL(path, base), {
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers,
  });
  const body = await response.text();
  if (response.status !== 200) throw new Error(`GET ${path} returned HTTP ${response.status}`);
  return { type: response.headers.get('content-type') ?? '', body, headers: response.headers };
}

/** Parses `window.__ENV__ = {...};` produced by docker-entrypoint.mjs. */
export function parseEnvConfig(script: string): Record<string, unknown> {
  const match = /^window\.__ENV__\s*=\s*(\{[\s\S]*\});?\s*$/.exec(script.trim());
  if (!match) {
    throw new Error('GET /env-config.js did not return window.__ENV__ assignment');
  }
  const parsed: unknown = JSON.parse(match[1]);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('GET /env-config.js did not contain a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** One pass over the checks; throws on the first that fails. */
export async function checkOnce(baseUrl: string, options: SmokeOptions = {}): Promise<void> {
  const base = new URL(baseUrl);
  if (base.username || base.password) throw new Error('smoke URL must not carry credentials');

  const health = await get(base, '/healthz', options.hostHeader);
  if (health.body.trim() !== 'ok') throw new Error('GET /healthz did not answer "ok"');

  const shell = await get(base, '/', options.hostHeader);
  if (
    !shell.type.startsWith('text/html') ||
    !shell.body.includes('__NEXT_DATA__') ||
    !shell.body.includes('/env-config.js')
  ) {
    throw new Error('GET / did not return the Manifest Wallet app shell');
  }

  if (shell.headers.get('x-powered-by') !== null) {
    throw new Error('GET / leaked X-Powered-By header');
  }

  const csp = shell.headers.get('content-security-policy') ?? '';
  for (const directive of REQUIRED_CSP_DIRECTIVES) {
    if (!csp.includes(directive)) {
      throw new Error(`GET / Content-Security-Policy is missing "${directive}"`);
    }
  }
  // A provider proxy may replace DENY with SAMEORIGIN; CSP frame-ancestors 'none' still blocks framing.
  if (
    !['DENY', 'SAMEORIGIN'].includes((shell.headers.get('x-frame-options') ?? '').toUpperCase())
  ) {
    throw new Error('GET / is missing X-Frame-Options');
  }
  if (
    shell.headers.get('x-content-type-options') !== 'nosniff' ||
    shell.headers.get('referrer-policy') !== 'strict-origin-when-cross-origin'
  ) {
    throw new Error('GET / is missing X-Content-Type-Options or Referrer-Policy');
  }
  if (shell.headers.get('cross-origin-opener-policy') !== 'same-origin-allow-popups') {
    throw new Error('GET / is missing Cross-Origin-Opener-Policy: same-origin-allow-popups');
  }

  const robots = (shell.headers.get('x-robots-tag') ?? '').toLowerCase();
  if (options.expectedRobots === 'noindex' && !robots.includes('noindex')) {
    throw new Error(`GET / is missing X-Robots-Tag: noindex (got "${robots || 'none'}")`);
  }
  if (options.expectedRobots === 'index' && robots.includes('noindex')) {
    throw new Error(`GET / unexpectedly sent X-Robots-Tag: "${robots}" on an indexable host`);
  }

  const chunk = /<script[^>]+src="(\/_next\/static\/chunks\/[^"]+\.js)"/.exec(shell.body)?.[1];
  if (!chunk)
    throw new Error('GET / does not reference a Next.js chunk under /_next/static/chunks/');
  const script = await get(base, chunk, options.hostHeader);
  if (!script.type.includes('javascript') || script.body.length === 0) {
    throw new Error(`GET ${chunk} did not return JavaScript`);
  }

  const envConfigRes = await get(base, '/env-config.js', options.hostHeader);
  if (!(envConfigRes.headers.get('cache-control') ?? '').includes('no-cache')) {
    throw new Error('GET /env-config.js is missing Cache-Control: no-cache');
  }
  const runtimeEnv = parseEnvConfig(envConfigRes.body);
  if (
    options.expectedChainTier !== undefined &&
    runtimeEnv.NEXT_PUBLIC_CHAIN_TIER !== options.expectedChainTier
  ) {
    throw new Error(
      `GET /env-config.js reports NEXT_PUBLIC_CHAIN_TIER=${String(runtimeEnv.NEXT_PUBLIC_CHAIN_TIER)}, expected ${options.expectedChainTier}`
    );
  }
  if (
    options.expectedChainId !== undefined &&
    runtimeEnv.NEXT_PUBLIC_CHAIN_ID !== options.expectedChainId
  ) {
    throw new Error(
      `GET /env-config.js reports NEXT_PUBLIC_CHAIN_ID=${String(runtimeEnv.NEXT_PUBLIC_CHAIN_ID)}, expected ${options.expectedChainId}`
    );
  }

  const releaseRes = await get(base, '/release.json', options.hostHeader);
  if (!(releaseRes.headers.get('cache-control') ?? '').includes('no-cache')) {
    throw new Error('GET /release.json is missing Cache-Control: no-cache');
  }
  let marker: { release?: unknown; chainTier?: unknown };
  try {
    marker = JSON.parse(releaseRes.body) as typeof marker;
  } catch (error) {
    throw new Error('GET /release.json did not return valid JSON', { cause: error });
  }
  if (options.expectedChainTier !== undefined && marker.chainTier !== options.expectedChainTier) {
    throw new Error(
      `the site serves chainTier ${String(marker.chainTier)}, expected ${options.expectedChainTier}`
    );
  }
  if (options.expectedRelease !== undefined && marker.release !== options.expectedRelease) {
    throw new Error(
      `the site serves release ${String(marker.release)}, expected ${options.expectedRelease}`
    );
  }
}

/** Retry until every check passes, for a container or route that is still coming up. */
export async function smoke(baseUrl: string, options: SmokeOptions = {}): Promise<void> {
  const attempts = options.attempts ?? 30;
  const delayMs = options.delayMs ?? 10_000;
  const log = options.log ?? ((message: string) => console.log(message));
  let last: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await checkOnce(baseUrl, options);
      log(`smoke: ${baseUrl} serves Manifest Wallet (attempt ${attempt})`);
      return;
    } catch (error) {
      last = error;
      log(
        `smoke: attempt ${attempt}/${attempts} failed: ${error instanceof Error ? error.message : String(error)}`
      );
      if (attempt < attempts) await Bun.sleep(delayMs);
    }
  }
  throw new Error(`${baseUrl} did not pass the smoke checks after ${attempts} attempts`, {
    cause: last,
  });
}

if (import.meta.main) {
  const [url, attempts, delayMs] = process.argv.slice(2);
  if (!url) {
    console.error('usage: bun smoke.ts <base-url> [attempts] [delay-ms]');
    process.exit(2);
  }
  const robotsRaw = process.env.EXPECTED_ROBOTS?.trim();
  if (robotsRaw && robotsRaw !== 'index' && robotsRaw !== 'noindex') {
    console.error('EXPECTED_ROBOTS must be "index" or "noindex"');
    process.exit(2);
  }
  try {
    await smoke(url, {
      expectedRelease: process.env.EXPECTED_RELEASE?.trim() || undefined,
      expectedChainTier: process.env.EXPECTED_CHAIN_TIER?.trim() || undefined,
      expectedChainId: process.env.EXPECTED_CHAIN_ID?.trim() || undefined,
      expectedRobots: (robotsRaw as RobotsExpectation | undefined) || undefined,
      hostHeader: process.env.SMOKE_HOST_HEADER?.trim() || undefined,
      attempts: attempts ? Number(attempts) : undefined,
      delayMs: delayMs ? Number(delayMs) : undefined,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
