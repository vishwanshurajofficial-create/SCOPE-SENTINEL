/**
 * Frontend build-target contract.
 *
 * The runtime mode is chosen from the build target compiled into the bundle
 * (see static/scope-sentinel-ui/src/bridge.ts). A Forge-target build that never
 * receives VITE_BUILD_TARGET silently falls back to the local target, which
 * would make the deployed settings page run in LOCAL_DEMO and never contact the
 * backend resolvers. These checks pin the npm scripts that pass the target to
 * the processes that need it:
 *     node --test test/frontendBuild.test.ts
 *
 * What this protects:
 *   - build:forge passes VITE_BUILD_TARGET=forge to the Vite build itself, not
 *     only to the preceding typecheck;
 *   - the plain build and the Forge build remain distinct target invocations.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const packagePath = fileURLToPath(
  new URL('../static/scope-sentinel-ui/package.json', import.meta.url)
);
const { scripts } = JSON.parse(readFileSync(packagePath, 'utf8')) as {
  scripts: Record<string, string>;
};

test('build:forge exports the forge target to the Vite build process', () => {
  const script = scripts['build:forge'] ?? '';
  assert.match(
    script,
    /VITE_BUILD_TARGET=forge\s+vite build/,
    'the Forge target must reach vite build, not only tsc'
  );
});

test('the plain build still builds the default local target without the forge target', () => {
  const script = scripts['build'] ?? '';
  assert.doesNotMatch(script, /VITE_BUILD_TARGET=forge/);
});
