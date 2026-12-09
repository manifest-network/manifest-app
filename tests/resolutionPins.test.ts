import { describe, expect, test } from 'bun:test';

import pkg from '@/package.json';

/**
 * `resolutions` forces one version of a package across the whole tree, the app's own dependency
 * included. Dependabot bumps the direct entry but never the resolution, so such a PR passes CI
 * while installing nothing new. This test fails it instead, until the resolution moves too.
 */
describe('resolutions', () => {
  const direct: Record<string, string> = { ...pkg.dependencies, ...pkg.devDependencies };
  const pinned = Object.entries(pkg.resolutions as Record<string, string>)
    .map(([pattern, version]) => ({ name: pattern.replace(/^\*\*\//, ''), version }))
    .filter(({ name }) => name in direct);

  test('some direct dependencies are also pinned by a resolution', () => {
    // Guards the test itself: if the lookup stops matching, the next test would pass vacuously.
    expect(pinned.map(({ name }) => name)).toContain('axios');
  });

  test('a direct dependency and its resolution name the same version', () => {
    const mismatches = pinned
      .filter(({ name, version }) => direct[name] !== version)
      .map(
        ({ name, version }) =>
          `${name}: dependency ${direct[name]}, resolution ${version}; move the resolution too`
      );
    expect(mismatches).toEqual([]);
  });
});
