# Deploying Manifest Wallet on Manifest Network (Fred)

Manifest Wallet (`manifest-app`) runs as a Next.js standalone container on Manifest Network leases,
on providers that run [Fred](https://github.com/manifest-network/fred).

Testnet and mainnet both run from the **same generic container image**
(`ghcr.io/manifest-network/manifest-app/manifest-app@sha256:...`). All `NEXT_PUBLIC_*`
configuration is passed at container start in the Fred lease manifest and written to
`/tmp/env-config.js` by `docker-entrypoint.mjs`. QA (`release/qa`) continues to use its legacy
baked image until moved.

|                    | Testnet                                                         | Mainnet                                                                |
| ------------------ | --------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Chain              | Manifest testnet (`manifest-ledger-testnet`)                    | Manifest mainnet (`manifest-ledger-mainnet`)                           |
| Lease service name | `manifest-app-testnet`                                          | `manifest-app`                                                         |
| Default SKU        | `docker-micro` (0.5 vCPU, 512 MiB RAM)                          | `docker-nano` (0.5 vCPU, 2 GiB RAM)                                    |
| Image              | `ghcr.io/manifest-network/manifest-app/manifest-app@sha256:...` | `ghcr.io/manifest-network/manifest-app/manifest-app@sha256:...`        |
| Trigger branch     | `release/testnet` (`promote:testnet` label)                     | `release/mainnet` (`promote:mainnet` label)                            |
| GitHub environment | `fred-testnet` (`release/testnet` only)                         | `fred-mainnet` (`release/mainnet` only, **approval required**)         |
| Deploy switch      | `TESTNET_DEPLOY_ENABLED` (`true`)                               | `MAINNET_DEPLOY_ENABLED` (`true`)                                      |
| Lease pin variable | `TESTNET_LEASE_UUID`                                            | `MAINNET_LEASE_UUID`                                                   |
| Public hostname    | `testnet-wallet.manifest.network`                               | `wallet.manifest.network`                                              |
| Routing            | Fred native custom domain + DNS CNAME (no CF Worker)            | Fred native custom domain + DNS CNAME (no CF Worker)                   |
| Search indexing    | `X-Robots-Tag: noindex, ...`                                    | Indexable on `wallet.manifest.network`; `noindex` on `*.manifest0.net` |

## Why separate `fred-*` environments?

While the legacy baked `:testnet` and `:mainnet` builds remain active during cutover, their build
jobs run `bun install` and `next build` inside the legacy `testnet` and `mainnet` environments.
Keeping `MANIFEST_MNEMONIC` strictly in `fred-testnet` and `fred-mainnet`:

1. Prevents any image build job (which executes application dependencies) from ever sharing an
   environment with a deployment wallet mnemonic.
2. Lets `fred-mainnet` require manual **Required reviewers** approval without blocking image builds
   or container smoke tests.
3. Lets the legacy `testnet` / `mainnet` environments and baked jobs be deleted cleanly once
   cutover completes.

## What a push to `release/testnet` or `release/mainnet` does

All of it is in `.github/workflows/docker.yml` and `.github/workflows/_docker-build.yml`.

1. **Build & smoke-test (`fred_image`)** builds the `linux/amd64` generic image with **no
   environment and no secrets**, runs it under Fred's exact container limits (`--read-only`,
   `--tmpfs /tmp:rw,noexec,nosuid,size=64m`, `--cap-drop ALL`, `--security-opt no-new-privileges`,
   `--pids-limit 256`), and verifies `/healthz`, `bun healthcheck.mjs`, security headers,
   `/env-config.js`, `/release.json`, and runtime `X-Robots-Tag` behavior across testnet,
   mainnet lease (`*.manifest0.net`), and canonical mainnet (`wallet.manifest.network`).
2. **Push & attest** runs in a separate job with no repository code, pushing the exact OCI archive
   with `skopeo` (`--all --preserve-digests`) under tag `sha-<commit>` and generating a build
   provenance attestation.
3. **Deploy (`deploy_testnet` / `deploy_mainnet`)** runs when `TESTNET_DEPLOY_ENABLED` /
   `MAINNET_DEPLOY_ENABLED` is `true` (and after approval on `fred-mainnet`). It installs only
   `deploy/lease` with `bun install --frozen-lockfile --ignore-scripts --production`, verifies the
   image can be pulled anonymously, and runs `deploy/lease/lease.ts deploy`:
   - verifies `MANIFEST_MNEMONIC` matches the wallet address pinned in `deploy/lease/lease.ts`;
   - moves spare wallet PWR into lease credit (leaving 1 PWR for fees on mainnet);
   - creates the lease if absent, otherwise verifies the existing lease runs our image repository
     and matching `NEXT_PUBLIC_CHAIN_TIER` before sending `updateApp`;
   - never moves backwards: older workflow runs exit with `outcome=superseded`;
   - waits until Fred reports the manifest active and running the exact digest, then runs
     `deploy/lease/smoke.ts` against the `*.manifest0.net` lease URL (asserting `noindex`);
   - rolls back automatically to the previous manifest if the update or lease smoke fails;
   - if the deployment's custom domain is already claimed on-chain, also smoke-tests
     `https://<customDomain>` (asserting indexable on `wallet.manifest.network` and `noindex` on
     `testnet-wallet.manifest.network`).

## One-time setup

Use **separate wallets** for testnet and mainnet so `release/testnet` never holds the key that
controls `wallet.manifest.network`.

### 1. Create GitHub environments

Create two GitHub environments under **Settings → Environments**:

- **`fred-testnet`**
  - Deployment branches: selected branches → `release/testnet`
  - Secrets: `MANIFEST_MNEMONIC`, `NEXT_PUBLIC_WALLETCONNECT_KEY`, `NEXT_PUBLIC_WEB3AUTH_CLIENT_ID`
  - Variables: copy the `NEXT_PUBLIC_*` variables from the existing `testnet` environment (omit
    unused `NEXT_PUBLIC_LEAP_DEEPLINK`). Optionally set `MANIFEST_SKU` (default: `docker-micro`).
- **`fred-mainnet`**
  - Protection rules: enable **Required reviewers**
  - Deployment branches: selected branches → `release/mainnet`
  - Secrets: `MANIFEST_MNEMONIC`, `NEXT_PUBLIC_WALLETCONNECT_KEY`, `NEXT_PUBLIC_WEB3AUTH_CLIENT_ID`
  - Variables: copy the `NEXT_PUBLIC_*` variables from the existing `mainnet` environment (omit
    unused `NEXT_PUBLIC_LEAP_DEEPLINK`). Optionally set `MANIFEST_SKU` (default: `docker-nano`).

### 2. Pin wallet addresses & enable Code Owners

1. Create dedicated Manifest wallets for testnet and mainnet and store their mnemonics as
   `MANIFEST_MNEMONIC` on `fred-testnet` and `fred-mainnet`.
2. Fill in `DEPLOYMENTS.testnet.wallet` and `DEPLOYMENTS.mainnet.wallet` in
   `deploy/lease/lease.ts` and merge that PR to `main` (and promote to `release/testnet` and
   `release/mainnet`). Scheduled credit checks run from `main`, so `main` must have the pinned
   addresses too.
3. Ensure the repository ruleset for `main` enforces **Require review from Code Owners** so
   changes under `/deploy/` and `/.github/` require review (`.github/CODEOWNERS`).

### 3. Fund the wallets

- **Testnet**: send MFX (for transaction fees) and PWR (for credit — `docker-micro` burns
  43.2 PWR/day, ~302 PWR/week).
- **Mainnet**: send PWR only (fees are paid in PWR; `topup` keeps a 1 PWR reserve in the wallet
  and sweeps the rest into credit). `docker-nano` burns 0.0864 PWR/day (~31.5 PWR/year), so
  sending 40–50 PWR covers more than a year plus fees.

### 4. Stand up the leases (before touching DNS)

1. Set repository variable `TESTNET_DEPLOY_ENABLED` to `true` and push/promote to `release/testnet`
   (or re-run the latest `Docker (GHCR) & Fred Deploy` workflow on `release/testnet`).
2. Copy the created lease UUID from the run summary into repository variable `TESTNET_LEASE_UUID`.
3. Verify the app directly on the generated `https://manifest-app-testnet-<hash>.<provider>.testnet.manifest0.net`
   URL. _(Note: Keplr and all read/write flows work immediately; Web3Auth social login is bound to
   allowlisted origins, so test social login right after flipping DNS in the cutover step below.)_

## Zero-downtime cutover (testnet first, then mainnet)

Repeat these steps on `testnet-wallet.manifest.network` first, let it soak, then repeat for
`wallet.manifest.network`:

1. **Lower DNS TTL early**: in Cloudflare DNS for `manifest.network`, lower the existing record's
   TTL to **60s** at least one old-TTL window ahead of cutover.
2. **Flip the DNS record**: replace the existing record with a **grey-cloud (DNS-only)** `CNAME`
   pointing to the lease's generated hostname from the deploy summary:
   - `testnet-wallet.manifest.network` → `manifest-app-testnet-<hash>.<provider>.testnet.manifest0.net`
   - `wallet.manifest.network` → `manifest-app-<hash>.<provider>.manifest0.net`

   _Important:_ Cloudflare proxy **must be OFF (grey cloud)** so Cloudflare does not intercept
   Let's Encrypt HTTP-01 validation. (`manifest.network` has no restrictive `CAA` record.)

3. **Wait for DNS propagation** (~1 minute): verify `dig @1.1.1.1 CNAME <hostname>` returns the
   `*.manifest0.net` target.
4. **Claim the custom domain on-chain**:
   - Open Actions → **Testnet lease** (on branch `release/testnet`) or **Mainnet lease** (on branch
     `release/mainnet`, requires approval) and run `command: set-domain`.
   - The script verifies DNS first, broadcasts `MsgSetItemCustomDomain`, and polls
     `https://<hostname>` until Fred's Traefik reconciles the router, Let's Encrypt issues the TLS
     cert (~15–60s window), and every smoke check passes (including `X-Robots-Tag` parity).
5. **Manual smoke test** in browser: Keplr connect, Web3Auth social login / restore / logout,
   token balances, transactions, and response headers (`CSP`, `COOP`, `HSTS`, `X-Robots-Tag`).
6. **Rollback (if needed)**: point the Cloudflare DNS record back to the legacy origin (~60s with
   low TTL). Once confident, raise DNS TTL back up.

### Post-cutover cleanup

Once both `testnet-wallet.manifest.network` and `wallet.manifest.network` are running on Fred and
the legacy hosting is retired:

1. Remove the `testnet_legacy` and `mainnet_legacy` jobs from `.github/workflows/docker.yml`.
2. Delete the legacy `testnet` and `mainnet` GitHub environments (keeping `qa`, `fred-testnet`,
   and `fred-mainnet`).

## Settings reference

| Name                                                              | Where                                        | Meaning                                                                                                                                         |
| ----------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `MANIFEST_MNEMONIC`                                               | secret on `fred-testnet` / `fred-mainnet`    | Deployment wallet mnemonic. Must match `DEPLOYMENTS.<env>.wallet` in `deploy/lease/lease.ts`.                                                   |
| `NEXT_PUBLIC_WALLETCONNECT_KEY`, `NEXT_PUBLIC_WEB3AUTH_CLIENT_ID` | secrets on `fred-testnet` / `fred-mainnet`   | Runtime client keys injected into the container manifest `env`.                                                                                 |
| `NEXT_PUBLIC_*`                                                   | variables on `fred-testnet` / `fred-mainnet` | Runtime chain/app configuration injected into the container manifest `env`.                                                                     |
| `MANIFEST_SKU`                                                    | variable on `fred-testnet` / `fred-mainnet`  | Optional SKU override for new leases (defaults: `docker-micro` on testnet, `docker-nano` on mainnet).                                           |
| `TESTNET_DEPLOY_ENABLED`, `MAINNET_DEPLOY_ENABLED`                | repository variables                         | `true` enables deploys and scheduled credit checks for that environment.                                                                        |
| `TESTNET_LEASE_UUID`, `MAINNET_LEASE_UUID`                        | repository variables                         | Optional lease pin. When set, deploys refuse to create a new lease if the pinned lease is gone, and daily credit checks watch that exact lease. |

## Operations & credit

Use **Testnet lease** (`.github/workflows/testnet-lease.yml`) and **Mainnet lease**
(`.github/workflows/mainnet-lease.yml`) from the Actions tab:

| Command      | Branch                                   | Purpose                                                                                                                   |
| ------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `credit`     | Any (also runs daily via cron on `main`) | Read-only check that the lease is active and has ≥7d (testnet) or ≥30d (mainnet) of credit. Needs no secrets or approval. |
| `plan`       | `release/testnet` / `release/mainnet`    | Reports wallet balance, credit, active lease, image, and custom domain without broadcasting transactions.                 |
| `topup`      | `release/testnet` / `release/mainnet`    | Sweeps spare wallet PWR into credit and reports remaining runway. Run right after funding mainnet.                        |
| `set-domain` | `release/testnet` / `release/mainnet`    | Verifies DNS CNAME, claims the custom domain on-chain, and verifies HTTPS + smoke checks.                                 |
| `resume`     | `release/testnet` / `release/mainnet`    | Recovers an interrupted initial lease creation using the lease UUID, image digest, and release ID from the failed run.    |

### Credit & lease expiry

| Deployment | Default SKU    | Burn rate                       | Daily alert threshold |
| ---------- | -------------- | ------------------------------- | --------------------- |
| Testnet    | `docker-micro` | 43.2 PWR/day (~302 PWR/week)    | 7 days                |
| Mainnet    | `docker-nano`  | 0.0864 PWR/day (~31.5 PWR/year) | 30 days               |

**To add credit, send PWR to the deployment wallet** and run `topup` (or wait for the next deploy).
Do not let credit run out: a closed lease cannot be reopened, and creating a replacement lease
produces a new `*.manifest0.net` hostname that requires updating the DNS CNAME and re-running
`set-domain`.

If a lease is closed and must be replaced:

1. Fund the wallet.
2. Clear `TESTNET_LEASE_UUID` or `MAINNET_LEASE_UUID`.
3. Re-run the deploy job (or push/promote a commit to `release/testnet` / `release/mainnet`) to
   create a new lease.
4. Pin the new UUID, update the grey-cloud DNS CNAME to the new `*.manifest0.net` host, and run
   `set-domain`.

### Running locally

```bash
cd deploy/lease
bun install --frozen-lockfile --ignore-scripts
MANIFEST_MNEMONIC="..." MANIFEST_DEPLOYMENT=testnet MANIFEST_NETWORK=testnet bun run lease.ts plan
```

## Files

| Path                                                       | Role                                                                                                                                                                                                                              |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pages/api/healthz.ts`, `healthcheck.mjs`                  | Container health endpoint (`/healthz`) and zero-dependency Bun healthcheck.                                                                                                                                                       |
| `middleware.ts`, `public/robots.txt`                       | Runtime `X-Robots-Tag: noindex` on non-mainnet tiers and `*.manifest0.net` hosts; indexable on `wallet.manifest.network`.                                                                                                         |
| `next.config.mjs`                                          | Security headers (`CSP`, `COOP`, `HSTS`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `X-Frame-Options`), `poweredByHeader: false`, `/healthz` rewrite, `no-cache` on `/env-config.js` and `/release.json`. |
| `docker-entrypoint.mjs`, `Dockerfile`                      | Writes `/tmp/env-config.js` and `/tmp/release.json` for read-only rootfs compatibility.                                                                                                                                           |
| `deploy/lease/lease.ts`                                    | `deploy`, `plan`, `resume`, `topup`, and `set-domain` commands.                                                                                                                                                                   |
| `deploy/lease/credit.ts`, `deploy/lease/runway.ts`         | Single-block credit snapshot and scheduled runway alerts (no secrets).                                                                                                                                                            |
| `deploy/lease/smoke.ts`                                    | Zero-dependency container, lease, and custom-domain verification.                                                                                                                                                                 |
| `deploy/lease/*.test.ts`                                   | Offline unit tests (`bun test` + `bun run typecheck`).                                                                                                                                                                            |
| `.github/workflows/docker.yml`, `_docker-build.yml`        | Builds, smoke-tests, pushes, attests, and deploys Fred leases (while keeping legacy baked builds until cutover).                                                                                                                  |
| `.github/workflows/testnet-lease.yml`, `mainnet-lease.yml` | Daily credit checks and manual lease operations.                                                                                                                                                                                  |
| `.github/workflows/deploy-script.yml`                      | CI typecheck and offline tests for `deploy/lease/`.                                                                                                                                                                               |
