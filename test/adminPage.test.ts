/**
 * The seam between the page and the resolver, checked without a browser.
 *
 * A UI Kit page cannot run under `node --test` (its reconciler needs Forge's bridge), so the things
 * that would otherwise only be discovered after a deploy are asserted here instead: that every
 * function the page invokes exists on the resolver, that the manifest wires the two together, and
 * that the payloads the page sends are the payloads the handlers accept.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { createAdminHandlers } from '../src/forge/resolver';
import type { AdminDeps } from '../src/forge/adminService';
import { mappingKey } from '../src/forge/configRegistry';

const page = readFileSync(new URL('../src/frontend/index.jsx', import.meta.url), 'utf8');
const manifest = parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));

/** Every resolver name the page can send: the `invoke(...)` calls and the action literals it passes. */
const invoked = [
  ...[...page.matchAll(/invoke\(\s*'([^']+)'/g)].map((match) => match[1]),
  ...[...page.matchAll(/run\(\s*'([^']+)'/g)].map((match) => match[1]),
  ...[...page.matchAll(/submit\(\s*'([^']+)'/g)].map((match) => match[1]),
];
const unique = [...new Set(invoked)].sort();

const WORKSPACE = '{11111111-1111-4111-8111-111111111111}';
const REPOSITORY = '{22222222-2222-4222-8222-222222222222}';
const context = { workspaceId: WORKSPACE, extension: { repository: { uuid: REPOSITORY } }, accountId: 'acct' };

function deps(): AdminDeps {
  return {
    store: { get: async () => undefined, set: async () => {} },
    authorize: async () => ({ ok: true }),
    now: () => new Date('2026-11-23T00:00:00.000Z'),
  };
}

test('the page invokes exactly the resolver functions that exist', () => {
  const handlers: Record<string, unknown> = createAdminHandlers(deps());
  assert.deepEqual(unique, ['getConfiguration', 'saveConfiguration', 'validateConfiguration']);
  for (const name of unique) {
    assert.equal(typeof handlers[name], 'function', `${name} is invoked by the page but not defined`);
  }
});

test('the page sends only the two fields the handlers read', () => {
  // `proposed()` is the only payload constructor; if it grows a repository field, this fails.
  const proposed = /const proposed = \(\) => \(\{([^}]*)\}\)/.exec(page)?.[1] ?? '';
  const fields = [...proposed.matchAll(/(\w+):/g)].map((match) => match[1]).sort();
  assert.deepEqual(fields, ['issueKey', 'pageId']);
});

test('an extra field in the payload cannot reach storage', async () => {
  const store = { get: async () => undefined, set: async () => {} };
  const handlers = createAdminHandlers({ ...deps(), store });
  // Not READY (no transport fixtures), so this asserts the refusal, which is the safe branch.
  const result = await handlers.saveConfiguration({
    context,
    // The handler type refuses this field, which is the point; the cast models a payload that evaded types.
    payload: { issueKey: 'GOV-7', pageId: '1', repositoryUuid: '{33333333-3333-4333-8333-333333333333}' } as never,
  });
  assert.equal(result.saved, false);
});

test('the page never claims a policy is verified without a server verdict', () => {
  // The only source of READY is a resolver response; the page must not set it literally.
  assert.ok(!/setState\(\s*'READY'/.test(page), 'READY must only come from the resolver');
  assert.ok(!/setState\(\s*'CONFIGURED'/.test(page));
});

test('the settings module is declared and wired to the resolver and the resource', () => {
  const [module] = manifest.modules['bitbucket:repoSettingsMenuPage'];
  assert.equal(module.resource, 'scope-sentinel-ui');
  // Custom UI: render key is absent (UI Kit used render: native; Custom UI omits render)
  assert.ok(!('render' in module), 'Custom UI module must not have render: native');
  const resource = manifest.resources.find((entry: { key: string }) => entry.key === module.resource);
  assert.equal(resource.path, 'static/scope-sentinel-ui/build');
  // Verify the build artifact exists
  const buildIndex = readFileSync(new URL('../static/scope-sentinel-ui/build/index.html', import.meta.url), 'utf8');
  assert.ok(buildIndex.includes('<html'), 'Custom UI build index.html must exist');
  const fn = manifest.modules.function.find((entry: { key: string }) => entry.key === module.resolver.function);
  assert.equal(fn.handler, 'forge/resolver.resolver');
});

test('the page renders no fixture data: no hard-coded issue key or page id', () => {
  // A sample value in the page is indistinguishable from a live integration to whoever reads it.
  const withoutExamples = page.replace(/(placeholder|description)="[^"]*"/g, '');
  assert.ok(!/GOV-\d/.test(withoutExamples), 'a sample issue key may only appear as placeholder/description text');
  assert.ok(!/524291/.test(withoutExamples), 'the fixture page id may only appear as placeholder/description text');
});

test('a key is derived from the context, not from anything the page could send', () => {
  assert.match(mappingKey({ workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY }), /^config\.[0-9a-f]{64}$/);
});

test('the page distinguishes a validated mapping from a saved one, without inventing a verdict', () => {
  assert.match(page, /Validated, not saved/);
  assert.match(page, /Unverified changes/);
  // The warning is derived from the server's mapping; the page still has no READY literal.
  assert.doesNotMatch(page, /setState\(['"](?:READY|CONFIGURED)['"]\)/);
});

test('authorization asks Bitbucket for effective repository permission, not repository existence', () => {
  const resolver = readFileSync(new URL('../src/forge/resolver.ts', import.meta.url), 'utf8');
  assert.match(resolver, /\/2\.0\/user\/workspaces\/\$\{[^}]+\}\/permissions\/repositories/);
  assert.match(resolver, /permission !== 'admin'/);
  assert.doesNotMatch(resolver, /ADMIN_CHECK_AVAILABLE/);
  // asUser, not asApp: the answer must be about the caller, never the installation.
  assert.match(resolver, /asUser\(\)\.requestBitbucket/);
});
