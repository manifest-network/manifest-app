<h1 align="center">Manifest Wallet</h1>

<p align="center">
  <img src="https://raw.githubusercontent.com/cosmos/chain-registry/00df6ff89abd382f9efe3d37306c353e2bd8d55c/manifest/images/manifest.png" alt="Manifest Network" width="100"/>
</p>

This is a web app that allows users to interact with the Manifest Network and its various modules.

For more information on the Manifest Network and its modules, please visit the [Manifest Network GitHub](https://github.com/manifest-network/manifest-ledger).

[![codecov](https://codecov.io/gh/manifest-network/manifest-app/branch/main/graph/badge.svg)](https://codecov.io/gh/manifest-network/manifest-app)

## Getting Started

### Installation

1. Clone the repository

   - `git clone https://github.com/manifest-network/manifest-app`
   - `cd manifest-app`

2. Install dependencies
   - `bun install`

Use Bun 1.3.14 (matching CI). If using Node.js to run Next.js, Web3Auth v11 requires Node.js 22 or later.

### Web3Auth

Social login uses Web3Auth Modal v11 through the application-owned TypeScript adapter in
`lib/web3auth/`. `@cosmos-kit/web3auth` supplies its signing worker, encrypted worker
transport, and Cosmos signer. Bun patches add the Cosmos Kit core `restore()` hook,
and replace timestamp signer request IDs with a counter shared across chains. No Web3Auth package is patched. The adapter keeps Cosmos Kit mount and sync connections silent;
only the modal calls `connectFromUser()`, which supplies a typed login request.

The lifecycle contract is explicit:

| Operation       | Owner and outcome                                                                                                                                                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Restore         | Never opens OAuth. Returns `restored`, `absent`, or `busy`; another owner's session is not evidence of expiry. Initialization/transport failures remain errors. An upstream refresh failure can clear the Auth session (see below).          |
| Login           | Requires a typed social request or a validated passwordless hint. The SDK owns popup/OTP completion; the modal has no competing timeout.                                                                                                     |
| Dismiss restore | Hides progress only; the saved-session restore continues. Back explicitly cancels it and signs out; the view explains this.                                                                                                                  |
| Cancel          | Immediately invalidates local signing. An open popup keeps ownership until the SDK settles; late success is logged out. A pending redirect reloads the document to discard the abandoned SDK.                                                |
| Disconnect      | Clears local selection, pending publication, and signing before remote I/O; remote completion cannot reset a newer selection. Remote failure is reported separately, and a persisted logout marker prevents silently restoring that session. |
| Change account  | One coordinator shared by all eight methods invalidates the previous signer and serializes SDK operations. A new email/SMS hint starts fresh authentication; SDK profile text is never compared against the typed hint after OTP.            |

The client state is a discriminated union: only `ready` owns a `SigningSession`. A confirmed
`absent` state skips remote logout, including when Cosmos Kit disconnects an expired wallet before
switching methods. Unknown or failed initialization, and restoration suppressed by a local logout
marker, remain distinct and still verify sign-out.
Worker keys and
ownership use JavaScript `#private` fields, retaining runtime privacy as well as compile-time
checks. Only an
`AuthorizedSession`, constructed after validating the SDK state and provider, can prepare a
worker. A scoped consumer receives only the provider and profile, with no raw SDK, logout, or
disposal authority. One browser-session scope owns initialization, authentication, worker
handoff, cancellation cleanup, and disposal on every exit. The app explicitly retains connect-only mode; the SDK boundary also supports the v11
default by waiting for `AUTHORIZED`. Initialization is bounded at 60 seconds and worker
handshakes at ten seconds. Human interaction has no application deadline. Cancelling a popup
cannot close every provider's window; close that window before starting another sign-in.

The client is available before restoration starts. Concurrent clicks share preparation; an
explicit click can retry a failed silent restore. Logout is idempotent across chain callers,
and new login requests wait for preparation, signing setup, or remote cleanup. An open interactive login rejects another method immediately. Session disposal clears every
chain wallet's cached signer and connected account, including when remote logout fails or an email/SMS hint changes.
The modal uses a discriminated union for preparation, Continue, interaction, wallet setup, and sign-out. Every asynchronous UI completion must still own its operation; an old logout cannot close or replace a new login. Web3Auth logout does not remount `ChainProvider`. If preparation consumes browser user activation, a one-shot
Continue button opens the popup directly from a fresh click; cancelling revokes that continuation. Every explicit popup-blocked failure offers a fresh Continue using the same SDK instance, with guidance to allow popups. Auth connector readiness is checked separately from SDK readiness, and a login must synchronously acknowledge startup with the pinned SDK’s `CONNECTING` event before it can own interaction.
An Auth `sessionId` is live even when the SDK connector is disconnected. Restoration reports that the user must sign in again; SDK cached-connector clearing means reload alone need not rehydrate it. Login/logout must clear it and verify removal before proceeding.
A mobile login clears the previous logout marker before navigation so its new callback can restore.
Redirect restoration may replace the saved selection present at its start, including a removed
wallet, but yields to a different selection made while it is pending. An absent session does
not initiate logout or create a logout marker.
A deterministic method mismatch clears only that method's redirect marker. A settled unsuccessful
restore releases coordinator ownership so the valid saved method can restore; a pending SDK drain
keeps ownership. Busy restoration preserves the saved selection and remains retryable.
A rejected redirect clears its own selection so Cosmos Kit cannot replace the cancellation notice
with an expiry message.
A popup closed by its user is a typed cancellation. After failed initialization, an empty Auth
object is not evidence of sign-out: it may not have read storage yet. Sign-out only proceeds
when the failed SDK still exposes a connected or nonempty Auth session to clear.
Temporary wallet-key bytes and failed handshake keys are zeroed. The adapter does not advertise
ADR-36 `signArbitrary`, which the existing worker's chain-bound signer cannot fulfill.
The modal clears React Query data synchronously at local social sign-out, without remounting
`ChainProvider`. Old query responses cannot repopulate the cache, and late remote logout cannot
clear a newer wallet's data. Cancelling a pending login completes locally for
every disconnect caller while the coordinator retains unfinished SDK cleanup. Other wallets'
local reset starts independently of remote disconnect so a stalled relay cannot block it.
Failures after that reset are logged without updating the unmounted modal or its old wallet.
While a login popup is interactive, Escape and backdrop clicks are ignored; explicit Back/Close
controls still cancel. Web3Auth error headlines use typed application messages or generic retry
guidance, with original SDK errors kept in diagnostics. The error view uses the wallet's display name.

Remote session clearing has a 75-second observation deadline in both login and logout.
This accommodates one 60-second HTTP timeout, not the whole SDK logout: an in-flight token
refresh can add another request, and wallet-services logout has no deadline. The SDK cannot abort
logout and can clear shared storage after its network request returns, so a timeout carries its
outstanding promise into the coordinator's `draining` state. Queued and subsequent logins fail
with a wait/reload message instead of hanging or racing that mutation. Once it settles, login
can be retried without reloading. Failed logout can also be retried and is logged even after
the modal closes. Cancelling a preparation clears its stored or late-arriving session through
the same SDK scope; it never initializes another SDK just to discover what was cancelled.

A 60-second initialization deadline stops observation, not the SDK. The scope keeps Auth
alive to save a consumed redirect callback, and the coordinator retains ownership until
initialization settles. This applies even without a redirect callback: the SDK exposes no
reliable cancellation boundary. Retries during cancellation wait up to ten seconds for cleanup, then continue through a fresh
Continue click. If cleanup stays pending, they show a distinct wait/reload error. The coordinator
retains the timed-out attempt so a later explicit sign-out can still revoke it and clear a late session. A late result cannot publish a signer. Cancellation and an explicit
sign-out retain their intent to clear that result before releasing ownership. A permanently stalled operation requires a reload.

SDK resources belong to an explicit scope, released after worker handoff, absence, settled
initialization failure/cancellation, and logout. Cleanup retains connector references until iframe teardown;
late connector initialization triggers cleanup again. One upstream exception remains: WsEmbed
can append a hidden wallet-services iframe after cleanup if favicon metadata was still loading.
We accept that resource leak until reload rather than patch this transitive dependency or
rely on its private initialization promise. Its pending message listener also remains. Offline,
the iframe may never signal readiness.
Cleanup therefore does not guarantee release of every iframe. Auth initialization is observed separately
from SDK READY, which another connector can emit early. Private-key reads and worker handshakes
race local cancellation; a late response cannot grant signing authority. Both wallet controls
open the modal during restoration so the user can cancel or choose another wallet.

Both `sessionId` and `nonce`/`loginParams` callbacks are consumed by the SDK. The adapter consumes a rejected callback before offering another login, preserving unrelated URL parameters and history state. A transient return-path failure retains the redirect marker
for reload/retry; Back without a callback or session clears it quietly. Returning to an unresolved
redirect through the back/forward cache reloads the document, preventing an abandoned SDK from
sharing session ownership with a new login.

Run `bun run typecheck:web3auth` for the isolated strict type check and compile-time contract
regressions, plus `bun test lib/web3auth/__tests__` for lifecycle
tests. CI runs both. Real `ChainProvider`, `useChain`, repository, and modal tests cover pending logout and restore/selection races. Installed-SDK tests exercise event ordering, logout, and real Auth initialization (including an EIP155 connector whose failure the SDK swallows); they replace remote responses and do not prove browser OAuth.

Upstream limitation: Auth v11 clears its session when token refresh fails, including some network failures. Once it has removed that session, the adapter cannot distinguish the cause from expiry and may report absence. Failures that the SDK surfaces without removing its session remain visible and preserve the saved selection.

Dependabot holds version updates for Web3Auth, its Cosmos Kit dependency family, and the shared
`@toruslabs/eccrypto` signing transport; update
the pins and both Cosmos Kit patches together, then validate lifecycle and browser flows.
Whether the `update-types` ignore rules still permit security update PRs has not been verified.
Monitor Dependabot security alerts and review security fixes manually; do not rely on automated
PRs for these held packages. After merge, trigger a version update for an unrelated package and
verify that Dependabot preserves `patchedDependencies` and produces an installable `bun.lock`;
that updater/patch interaction has not yet been validated.

The coordinator serializes operations within one tab. Simultaneous authentication changes in
multiple tabs still share SDK storage and require separate browser validation.

Keep the existing Web3Auth client ID, Sapphire network, and dashboard connection configuration
when upgrading so existing users retain their wallet addresses. This v10-to-v11 upgrade needs
no dashboard changes. Before deployment, smoke-test social login, session restoration, signing,
logout/account switching, and mobile redirect login (including email/SMS) with the existing
project. Include a redirect return with a stale Leap, Cosmostation, or WalletConnect selection,
then a return where another wallet is selected while restoration is pending. Also verify that
opening the app with an expired or pre-upgrade session does not
navigate away until the user selects a login method.

### .env

```
NEXT_PUBLIC_WALLETCONNECT_KEY=
NEXT_PUBLIC_WEB3AUTH_NETWORK=
NEXT_PUBLIC_WEB3AUTH_CLIENT_ID=
NEXT_PUBLIC_CHAIN=
NEXT_PUBLIC_CHAIN_ID=
NEXT_PUBLIC_CHAIN_TIER=
NEXT_PUBLIC_RPC_URL=
NEXT_PUBLIC_API_URL=
NEXT_PUBLIC_EXPLORER_URL=
NEXT_PUBLIC_INDEXER_URL=
NEXT_PUBLIC_OSMOSIS_CHAIN_ID=
NEXT_PUBLIC_OSMOSIS_RPC_URL=
NEXT_PUBLIC_OSMOSIS_API_URL=
NEXT_PUBLIC_OSMOSIS_EXPLORER_URL=
NEXT_PUBLIC_UPGRADE_MIN_BLOCK_OFFSET=
NEXT_PUBLIC_MFX_TO_PWR_CONVERSION_CONTRACT_ADDRESS=

```

where

- `NEXT_PUBLIC_WALLETCONNECT_KEY` is the WalletConnect key
- `NEXT_PUBLIC_WEB3AUTH_NETWORK` is the Web3Auth network to use for social login
- `NEXT_PUBLIC_WEB3AUTH_CLIENT_ID` is the Web3Auth client ID to use for social login
- `NEXT_PUBLIC_CHAIN` is the chain name
- `NEXT_PUBLIC_CHAIN_ID` is the chain ID
- `NEXT_PUBLIC_CHAIN_TIER` is the chain tier (e.g., `testnet`, `mainnet`)
- `NEXT_PUBLIC_RPC_URL` is the chain RPC URL
- `NEXT_PUBLIC_API_URL` is the chain API URL
- `NEXT_PUBLIC_EXPLORER_URL` is the block explorer URL
- `NEXT_PUBLIC_INDEXER_URL` is the YACI indexer URL
- `NEXT_PUBLIC_OSMOSIS_CHAIN_ID` is the osmosis chain ID
- `NEXT_PUBLIC_OSMOSIS_RPC_URL` is the osmosis RPC URL
- `NEXT_PUBLIC_OSMOSIS_API_URL` is the osmosis API URL
- `NEXT_PUBLIC_OSMOSIS_EXPLORER_URL` is the osmosis block explorer URL
- `NEXT_PUBLIC_UPGRADE_MIN_BLOCK_OFFSET` sets how many blocks in the future a chain upgrade height must be from the current block.
- `NEXT_PUBLIC_MFX_TO_PWR_CONVERSION_CONTRACT_ADDRESS` is the contract address for converting MFX to PWR

### Development

1. Start the server

   - `bun run dev`

2. Navigate to `http://localhost:3000` in your browser

### Production

1. Build the app

   - `bun run build`

2. Start the server

   - `bun run start`

3. Navigate to `http://localhost:3000` in your browser

4. Enjoy!

### Docker

The Docker image can be configured at runtime via environment variables, so one image can serve any environment. No `.env` file is needed at build time. If one is present, its `NEXT_PUBLIC_*` values become build-time defaults, and values passed at container start override them. Other `.env*` files, such as `.env.local`, are kept out of the build (`.dockerignore`). CI still bakes per-environment defaults until every deployment passes its values at runtime.

#### Build

```bash
docker build --build-arg GIT_COMMIT=$(git rev-parse HEAD) -t manifest-app .
```

`.git` is not part of the build context, so `GIT_COMMIT` supplies the commit for the version shown in the app. Without it, the version ends in `-unknown`.

#### Run

Pass `NEXT_PUBLIC_*` variables at container start:

```bash
docker run -p 3000:3000 \
  -e NEXT_PUBLIC_CHAIN=manifest \
  -e NEXT_PUBLIC_CHAIN_ID=manifest-ledger-mainnet \
  -e NEXT_PUBLIC_CHAIN_TIER=mainnet \
  -e NEXT_PUBLIC_RPC_URL=https://rpc.manifest.example.com \
  -e NEXT_PUBLIC_API_URL=https://api.manifest.example.com \
  manifest-app
```

At container start, `docker-entrypoint.mjs` writes all non-empty `NEXT_PUBLIC_*` environment variables to `/tmp/env-config.js` as `window.__ENV__` and writes `/tmp/release.json` from `MANIFEST_RELEASE_ID`, `NEXT_PUBLIC_CHAIN_TIER`, and `APP_GIT_COMMIT`. The browser loads `/env-config.js` before React hydrates. Only `/tmp` needs to be writable, so the container can run with a read-only root filesystem (e.g. `--read-only --tmpfs /tmp`).

For testnet and mainnet deployments on Manifest Network (Fred), see [docs/deployment/fred.md](docs/deployment/fred.md).
