import { writeFileSync } from 'node:fs';

// Collect all non-empty NEXT_PUBLIC_* environment variables. Empty values are skipped so
// they fall back to the build-time defaults in the client bundle instead of blanking them.
const runtimeEnv = {};
for (const [key, value] of Object.entries(process.env)) {
  if (key.startsWith('NEXT_PUBLIC_') && value) {
    runtimeEnv[key] = value;
  }
}

const keys = Object.keys(runtimeEnv);
if (keys.length === 0) {
  console.warn(
    '[entrypoint] WARNING: No NEXT_PUBLIC_* environment variables found. ' +
      'The app will start with empty configuration.'
  );
}

// Escape '<' to prevent </script> injection if values are ever served inline.
const json = JSON.stringify(runtimeEnv).replace(/</g, '\\u003c');
const script = `window.__ENV__ = ${json};`;

// public/env-config.js and public/release.json are symlinks into /tmp (created as root in the
// Dockerfile), so the image runs with a read-only root filesystem: only /tmp has to be writable.
const envOutputPath = '/tmp/env-config.js';
const releaseOutputPath = '/tmp/release.json';
const releaseMarker = {
  release: process.env.MANIFEST_RELEASE_ID?.trim() || null,
  chainTier: process.env.NEXT_PUBLIC_CHAIN_TIER?.trim() || null,
  commit: process.env.APP_GIT_COMMIT?.trim() || 'unknown',
};

try {
  writeFileSync(envOutputPath, script);
  console.log(`[entrypoint] Wrote env-config.js with keys: ${keys.join(', ')}`);
  writeFileSync(releaseOutputPath, `${JSON.stringify(releaseMarker)}\n`);
  console.log(
    `[entrypoint] Wrote release.json (release=${releaseMarker.release ?? 'none'}, chainTier=${releaseMarker.chainTier ?? 'none'})`
  );
} catch (err) {
  console.error(
    `[entrypoint] FATAL: Failed to write runtime files under /tmp: ${err.message}\n` +
      'Ensure /tmp is writable by the container user (e.g. a tmpfs mount).'
  );
  process.exit(1);
}

// Start the Next.js server.
await import('./server.js');
