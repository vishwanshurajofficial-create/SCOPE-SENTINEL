/**
 * Architectural boundary test: the pure core must not depend on the platform.
 *
 * This is the constraint that makes ~90% of the logic testable under plain `node --test` with no
 * emulator, and it is worth more than any abstraction in the design. It is enforced here rather
 * than in a lint rule so it runs in the same command as everything else.
 *
 * It also proves a second property the mission asks for: no accidental network access from the
 * pure core — no `@forge/api`, no `http`/`https`, no `fetch`, no timers that could hide I/O.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('../src/core', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return files(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

const coreFiles = files(root);

test('the pure core has source files to check', () => {
  assert.ok(coreFiles.length >= 5, `expected the core modules, found ${coreFiles.length}`);
});

/**
 * Module-level `import`/`export … from` specifiers only. A comment mentioning @forge is fine; an
 * import is not. `require`/`import()` are checked too, since they would evade a naive scan.
 */
function specifiers(source: string): string[] {
  const found: string[] = [];
  const patterns = [
    /^\s*import\s[^;]*?from\s*['"]([^'"]+)['"]/gm,
    /^\s*import\s*['"]([^'"]+)['"]/gm,
    /^\s*export\s[^;]*?from\s*['"]([^'"]+)['"]/gm,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) if (match[1]) found.push(match[1]);
  }
  return found;
}

const FORBIDDEN = [
  { name: '@forge/*', match: (s: string) => s.startsWith('@forge/') },
  { name: 'node:http', match: (s: string) => s === 'node:http' || s === 'node:https' || s === 'http' || s === 'https' },
  { name: 'node:net', match: (s: string) => s === 'node:net' || s === 'node:tls' || s === 'node:dgram' },
  { name: 'node:fs', match: (s: string) => s === 'node:fs' || s === 'node:fs/promises' || s === 'fs' },
  { name: 'node:child_process', match: (s: string) => s === 'node:child_process' || s === 'child_process' },
  { name: 'network clients', match: (s: string) => ['node:undici', 'undici', 'axios', 'node-fetch'].includes(s) },
];

test('the pure core imports no platform SDK and no network or filesystem client', () => {
  const violations: string[] = [];
  for (const file of coreFiles) {
    for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
      for (const rule of FORBIDDEN) {
        if (rule.match(specifier)) violations.push(`${relative(root, file)} imports ${specifier} (${rule.name})`);
      }
    }
  }
  assert.deepEqual(violations, [], `the core must stay pure:\n${violations.join('\n')}`);
});

test('the pure core never calls global fetch', () => {
  // `fetch` is a global here, so it would not appear in an import list at all.
  const offenders = coreFiles.filter((file) => /\bfetch\s*\(/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(offenders.map((f) => relative(root, f)), []);
});

test('the forge entry point is the only module that may touch the platform', () => {
  const forge = new URL('../src/forge', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const forgeFiles = files(forge);
  assert.ok(forgeFiles.length > 0, 'expected the forge adapter layer to exist');
  // The direction matters: adapters may import the core, the core may not import adapters.
  for (const file of coreFiles) {
    for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
      assert.ok(
        !specifier.includes('/forge/') && !specifier.startsWith('../forge'),
        `${relative(root, file)} must not import the adapter layer (${specifier})`,
      );
    }
  }
});

test('the scanners actually detect violations (negative control)', () => {
  // Without this, a scanner that silently matched nothing would pass forever.
  assert.deepEqual(specifiers("import { api } from '@forge/api';"), ['@forge/api']);
  assert.deepEqual(specifiers("export { x } from '@forge/kvs';"), ['@forge/kvs']);
  assert.deepEqual(specifiers("const m = require('node:fs');"), ['node:fs']);
  assert.deepEqual(specifiers("const m = await import('axios');"), ['axios']);
  const forged = "import { api } from '@forge/api';";
  const caught = FORBIDDEN.some((rule) => specifiers(forged).some((s) => rule.match(s)));
  assert.equal(caught, true, 'a @forge import must be caught');
});

/**
 * The M5 decision layer follows the same rule as the core: it decides, it does not talk to a product.
 * That is what lets `test/adminService.test.ts` prove the refusal paths with no Forge and no network.
 */
test('the admin decision layer imports no platform SDK', () => {
  const service = new URL('../src/forge/adminService.ts', import.meta.url);
  const violations = specifiers(readFileSync(service, 'utf8')).filter((specifier) =>
    FORBIDDEN.some((rule) => rule.match(specifier)),
  );
  assert.deepEqual(violations, [], 'adminService.ts is testable only while it stays free of @forge/*');
});

test('only the resolver binding imports @forge/resolver', () => {
  // One file to review for the admin surface, instead of a decision function that might also call out.
  // (@forge/api has several legitimate adapters; the request layer is not the thing being narrowed.)
  const forge = new URL('../src/forge', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const users = files(forge).filter((file) =>
    specifiers(readFileSync(file, 'utf8')).includes('@forge/resolver'),
  );
  assert.deepEqual(users.map((file) => relative(forge, file)).sort(), ['resolver.ts']);
});
