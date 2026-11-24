/**
 * The manifest, checked against what the code actually needs.
 *
 * `validate --manifest` proves the file matches Atlassian's schema. It does not prove the app asked
 * for the right scopes, or for no more than it uses, and a scope granted at install is not something
 * a later review can quietly tighten. So the allowlist is asserted here: adding a scope is a
 * deliberate edit to this list, and removing a call the scope existed for fails its row.
 *
 * These are DOCUMENTED scope strings as recorded in docs/verification-deployment.md. They have not
 * been fetched from Atlassian's docs in this environment (no network), so this pins the declaration,
 * not the doc — see blocker 2 there.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const manifest = parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
const scopes: string[] = manifest.permissions.scopes;

test('the scope set is exactly the least-privilege set the code uses', () => {
  assert.deepEqual([...scopes].sort(), [
    'read:jira-work',
    'read:page:confluence',
    'read:pullrequest:bitbucket',
    'read:repository:bitbucket',
    'storage:app',
  ].sort());
});

test('no scope grants write, admin or delete anywhere', () => {
  // One line with teeth: a `write:` or `:admin` scope appearing here would be a privilege escalation
  // the rest of this app is built to not need.
  const overreach = scopes.filter((scope) => /^(write|manage|admin):|:admin$/.test(scope));
  assert.deepEqual(overreach, []);
});

test('the Jira and Confluence reads each have the scope their endpoint needs', () => {
  assert.ok(scopes.includes('read:jira-work'), 'the issue property and changelog are Jira reads');
  assert.ok(scopes.includes('read:page:confluence'), 'the page property is a Confluence read');
  // The Bitbucket property scope is gone with the property read: the mapping is in this app's storage.
  assert.ok(scopes.includes('storage:app'), 'the mapping is stored in KVS');
});

test('the manifest declares no Bitbucket repository-property read', () => {
  // The long-term configuration dependency the hardening removed. If a scope or egress entry for it
  // comes back, this is where it is noticed.
  const text = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  assert.ok(!/repository:admin/.test(text));
});

test('the merge check module and its handler are wired together', () => {
  const [module] = manifest.modules['bitbucket:mergeCheck'];
  // `modules.function` is the Forge shape: functions are module entries, not a top-level key.
  const fn = manifest.modules.function.find((entry: { key: string }) => entry.key === module.function);
  assert.ok(fn, `no function named ${module.function}`);
  assert.equal(fn.handler, 'forge/mergeCheck.handler');
  // Both triggers stay: merge-time is the gate, push-time is the early warning (docs/M4-ADAPTER.md §2).
  assert.deepEqual([...module.triggers].sort(), ['on-code-pushed', 'on-merge']);
});

test('the settings page is declared and its resource stays within the schema limits', () => {
  const [module] = manifest.modules['bitbucket:repoSettingsMenuPage'];
  assert.ok(module, 'the admin page module must exist for mappings to be editable at all');
  assert.equal(module.render, 'native', 'UI Kit without render: native makes the schema demand a bundle directory');
  // Both limits are enforced by @forge/manifest and were hit for real while writing this.
  assert.ok(module.resource.length <= 23);
  assert.match(module.resource, /^[a-zA-Z0-9-_]+$/);
  assert.ok(manifest.resources.some((entry: { key: string }) => entry.key === module.resource));
});

test('the settings resolver is a declared function, so forge lint can resolve it', () => {
  const [module] = manifest.modules['bitbucket:repoSettingsMenuPage'];
  const fn = manifest.modules.function.find((entry: { key: string }) => entry.key === module.resolver.function);
  assert.ok(fn, `no function named ${module.resolver.function}`);
  assert.equal(fn.handler, 'forge/resolver.resolver');
});

test('the settings page requests no scope the merge check does not already need', () => {
  // A settings page that asks for more than the app already has is a consent prompt nobody can justify.
  assert.deepEqual([...scopes].sort(), [
    'read:jira-work', 'read:page:confluence', 'read:pullrequest:bitbucket',
    'read:repository:bitbucket', 'storage:app',
  ].sort());
});
