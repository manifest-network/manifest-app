# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Manifest Wallet ("Alberto") — a Next.js 15 web app for interacting with the Manifest Network blockchain and its modules (groups, factory, bank, admins). Built with the Pages Router, Cosmos SDK tooling, and multi-chain support (Manifest + Osmosis).

## Commands

```bash
bun install              # Install dependencies
bun run dev              # Dev server with Turbopack (localhost:3000)
bun run build            # Production build
bun run lint             # ESLint
bun run format           # Prettier (write mode)
bun test                 # Run all unit tests (Bun test runner)
bun test path/to/file    # Run a single test file
bun run test:coverage    # Tests with coverage report
```

Package manager is **Bun** (not npm/yarn). Use `bun install`, `bun run`, `bun test`.

## Architecture

### Routing & Pages

Next.js **Pages Router** (`pages/` directory). Dynamic routes: `pages/factory/[id].tsx`, `pages/groups/[id].tsx`.

### Provider Stack

`ManifestAppProviders` in `contexts/manifestAppProviders.tsx` composes the full provider tree:
`QueryClientProvider` → `ContactsProvider` → `Web3AuthProvider` → `ChainProvider` (cosmos-kit) → `ThemeProvider` → `ToastProvider`

### State Management

- **Server state**: TanStack React Query v5 — query hooks in `hooks/useQueries.ts`
- **Blockchain transactions**: `hooks/useTx.tsx`
- **LCD queries**: `hooks/useLcdQueryClient.ts`
- **Client state**: React Context (`contexts/`) for theme, toasts, advanced mode, web3auth
- **Form state**: Formik + Yup (schemas in `schemas/`)
- **Local persistence**: `hooks/useLocalStorage.ts`

### Component Organization

Feature-based directories under `components/`:

- `admins/`, `bank/`, `factory/`, `groups/`, `tokens/` — domain features
- `react/` — shared layout and UI components (Nav, Sidebar, etc.)
- `3js/` — Three.js visualizations (dynamically imported to avoid SSR issues)
- `icons/` — custom SVG icon components

### Blockchain Integration

- **@manifest-network/manifestjs** — proto-generated types, registries, amino converters
- **cosmos-kit** — wallet management (Keplr, Ledger, Web3Auth social login)
- **@cosmjs** — signing, stargate client, proto-signing
- Multi-chain: Manifest (primary) + Osmosis (IBC/swaps)

### Configuration & Runtime Environment Variables

- `config/env.ts` — centralized env var access via `getEnvVar(key)` helper. All consumer files import `env` from here.
- `config/manifestChain.ts` / `config/osmosisChain.ts` — chain registry, selected by `NEXT_PUBLIC_CHAIN_TIER` (qa/testnet/mainnet)
- `.env.test` for test environment variables

**Runtime env vars**: `NEXT_PUBLIC_*` values can be overridden at container start:

- `config/env.ts` keeps a `buildTimeEnv` map of literal `process.env.NEXT_PUBLIC_*` references, which Next.js inlines at build time. In the browser, `getEnvVar` prefers `window.__ENV__[key]` and falls back to `buildTimeEnv`; on the server and in tests it reads `process.env`. New variables must be added to `buildTimeEnv`; the `EnvKey` type enforces this.
- `pages/_document.tsx` injects `<script src="/env-config.js" />` synchronously before React hydrates.
- `public/env-config.js` and `public/release.json` are committed empty placeholders, so `bun dev` and `next start` use build-time values from `.env`/`.env.local`. In the Docker image both are symlinks into `/tmp/`, which `docker-entrypoint.mjs` writes at container start from the non-empty `NEXT_PUBLIC_*` variables and `MANIFEST_RELEASE_ID`. The container can therefore run with a read-only root filesystem (Fred's default).
- `pages/api/healthz.ts` (rewritten at `/healthz`) and `healthcheck.mjs` provide the container healthcheck; `middleware.ts` applies runtime `X-Robots-Tag: noindex` on non-mainnet tiers and `*.manifest0.net` lease hosts while keeping `wallet.manifest.network` indexable.

See `docs/deployment/fred.md` for the Fred deployment architecture, cutover runbook, and lease operations (`deploy/lease/`).

### Styling

Tailwind CSS v4 + DaisyUI v5, configured entirely in `styles/globals.css` (there is no `tailwind.config.js`). Dark/light theme via the `data-theme` attribute. Custom breakpoints (`xxs: 320px`, `xs: 375px`, `3xl: 2560px`).

**Theme tokens**: every color, radius and gradient is defined once in `styles/globals.css`, in the two `@plugin "daisyui/theme"` blocks (light and dark). Components use the token names and never a literal value or a `dark:` color override:

- daisyUI colors: `primary`, `base-100/200/300`, `base-content`, `neutral`, `info`, `success`, `warning`, `error`, …
- app colors: `content-muted`, `content-subtle` (text); `surface-panel`, `surface-card`, `surface-card-hover`, `surface-inset`, `surface-field`, `surface-raised`, `surface-hover`, `surface-handle` (backgrounds); `line` (borders); `background-color` (page)
- radii: `rounded-field` (buttons, inputs) and `rounded-box` (cards, alerts) from the theme, plus Tailwind's scale (`rounded-lg`, `rounded-xl`, …). daisyUI's `btn` and `input` already use the field radius.
- Tailwind's default palette (`gray-500`, `red-600`, …) is removed, so those classes generate no CSS.

`public/theme-init.js` is loaded synchronously by `pages/_document.tsx` and applies the saved theme (or the system preference) to `<html>` before first paint. It must pick the same theme as `ThemeProvider` (`contexts/useTheme.tsx`); `contexts/__tests__/themeInit.test.tsx` compares them.

Write class names out in full. Tailwind does not generate a class assembled at runtime (`text-${color}-500`); map the value to complete class names instead, as `components/bank/handlers/amountTone.ts` does for transaction amounts.

To add a color token, register it in `@theme` and give it a value in both theme blocks. Code that needs a color as a string (third-party widgets) reads it from `useTheme().colors` (`contexts/themeColors.ts`). ESLint (`no-restricted-syntax` in `.eslintrc.json`) rejects hardcoded colors, palette classes, `dark:` color variants and arbitrary radii; `styles/__tests__/themeTokens.test.ts` and `tests/themeLint.test.ts` guard the setup.

## Code Conventions

- TypeScript strict mode
- Path alias: `@/*` maps to project root (e.g., `@/components`, `@/hooks`)
- Prettier: 100 char width, single quotes, es5 trailing commas, sorted imports (`@trivago/prettier-plugin-sort-imports`)
- Import order: `@/` prefixed paths first, then relative `.` paths, separated by blank line
- Tests co-located in `__tests__/` directories next to source files, using `*.test.tsx` pattern
- Test setup: happy-dom for DOM simulation, `@testing-library/react` + `@testing-library/jest-dom` matchers

## CI

GitHub Actions runs on PRs and on pushes to `main` and `release/*`, with three jobs: `build`, `test` (coverage uploaded to Codecov) and `prettier`. Mergify's queue requires all three. Installs use `bun install --frozen-lockfile`, so `bun.lock` must match `package.json`. Actions are pinned by commit SHA, and Dependabot keeps the pins current.

Docker builds trigger on `release/*` branches and version tags. Generic images (`sha-<commit>` and `v*.*.*`) are built with no environment or secrets, smoke-tested under Fred container limits, pushed and attested by immutable digest, and deployed to Fred on `release/testnet` and `release/mainnet` (when `TESTNET_DEPLOY_ENABLED` / `MAINNET_DEPLOY_ENABLED` are `true`, using isolated `fred-testnet` / `fred-mainnet` environments). Legacy baked `:qa`, `:testnet`, and `:mainnet` builds remain active until cutover completes. See `docs/deployment/fred.md`.
