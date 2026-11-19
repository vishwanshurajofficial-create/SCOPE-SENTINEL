/**
 * Offline manifest validation against Atlassian's own published schema package
 * (@forge/manifest), so the manifest can be checked without `forge login`.
 *
 * This uses the same schema the platform validates against, but it is NOT the platform's
 * lint: it does not prove the app deploys, that scopes suffice, or that the handler runs.
 */
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from '@forge/manifest';

const manifestPath = fileURLToPath(new URL('../manifest.yml', import.meta.url));

async function check(path) {
  // full validation, not basic: basic accepted an invalid trigger value (see gate-log)
  const result = await validate(false, path);
  return { ok: result.success, errors: result.errors ?? [] };
}

function report(label, ok, errors) {
  if (ok) {
    console.log(`${label}: VALID against @forge/manifest full schema`);
    return;
  }
  console.error(`${label}: INVALID`);
  for (const error of errors) {
    const where = error.line ? ` (line ${error.line}:${error.column ?? 0})` : '';
    console.error(`  - ${error.message ?? JSON.stringify(error)}${where}`);
  }
}

const real = await check(manifestPath);
report('manifest', real.ok, real.errors);
if (!real.ok) process.exitCode = 1;

// Negative control: if a deliberately broken manifest still validates, the check above means nothing.
const scratch = mkdtempSync(join(tmpdir(), 'scope-sentinel-'));
const brokenPath = join(scratch, 'manifest.yml');
writeFileSync(
  brokenPath,
  readFileSync(manifestPath, 'utf8').replace('on-code-pushed', 'on-code-pushd'),
);
const broken = await check(brokenPath);
if (broken.ok) {
  console.error(
    'self-check FAILED: a manifest with an invalid trigger value validated — this validator is not ' +
      'actually checking anything.',
  );
  process.exitCode = 1;
} else {
  console.log('self-check: invalid trigger correctly rejected (validator is live)');
}
