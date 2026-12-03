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

Social login uses Web3Auth Modal v11 through `@cosmos-kit/web3auth`. Two versioned Bun patches
in `patches/` adapt Cosmos Kit 2.18.1:

- The Web3Auth adapter uses `connection.ethereumProvider` and waits for SDK events. In the
  default connect-and-sign mode it waits for `AUTHORIZED`; `CONNECTED` is final only in
  connect-only mode. Initialization/restoration is bounded at 60 seconds, interactive login
  at two minutes, and each signing-worker handshake at ten seconds.
- Cosmos Kit's wallet manager calls an optional `restore()` hook before automatic reconnect.
  The adapter exposes its client immediately and shares concurrent setup attempts. Confirmed
  missing sessions clear the saved wallet selection; network, timeout, and worker failures
  preserve it and expose an error for retry, without starting OAuth.

Passwordless sessions restore without another login hint. Both `sessionId` and
`nonce`/`loginParams` redirect callbacks are handled by the SDK; a pending redirect marker is
retained after a transient failure so a reload can retry an already-consumed callback. Before
reusing a session, the adapter checks its login method and any supplied email/SMS hint. An
explicit login for another account completes logout before starting the requested login.

Bun applies both patches during installation, including Docker builds. Dependabot ignores
`@web3auth/*`, `@cosmos-kit/web3auth`, and `@cosmos-kit/core`: update their pins and patches
together by hand, then run the adapter and installed-SDK lifecycle tests.

Keep the existing Web3Auth client ID, Sapphire network, and dashboard connection configuration
when upgrading so existing users retain their wallet addresses. This v10-to-v11 upgrade needs
no dashboard changes. Before deployment, smoke-test social login, session restoration, signing,
logout/account switching, and mobile redirect login (including email/SMS) with the existing
project. Also verify that opening the app with an expired or pre-upgrade session does not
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

At container start, `docker-entrypoint.mjs` writes all non-empty `NEXT_PUBLIC_*` environment variables to `/tmp/env-config.js` as `window.__ENV__`. The browser loads that file as `/env-config.js` before React hydrates. Only `/tmp` needs to be writable, so the container can run with a read-only root filesystem (e.g. `--read-only --tmpfs /tmp`).
