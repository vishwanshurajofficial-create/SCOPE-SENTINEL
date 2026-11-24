/**
 * The Forge-owned configuration registry: which governance records a repository uses.
 *
 * FIXTURES. No KVS is contacted; these pin the key derivation and the refusal rules, which are what
 * decide *where* the app looks. A wrong key here reads another repository's mapping, so the collision
 * properties are asserted directly rather than inferred.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ISSUE_KEY,
  PAGE_ID,
  mappingKey,
  parseMapping,
  readMapping,
  writeMapping,
  type ConfigStore,
  type PolicyAddress,
} from '../src/forge/configRegistry.ts';

const ADDRESS: PolicyAddress = {
  workspaceUuid: '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}',
  repositoryUuid: '{15a31549-1cff-45dc-9d0d-310114c5038b}',
};

function memory(): ConfigStore & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return {
    values,
    get: async (key) => values.get(key),
    set: async (key, value) => void values.set(key, value),
  };
}

test('the key is hex only and inside the documented KVS key charset', () => {
  const key = mappingKey(ADDRESS);
  assert.match(key, /^config\.[0-9a-f]{64}$/);
  // The documented charset is [a-zA-Z0-9:._\s-#]; `{`, `}`, `|` would all be refused by the platform.
  assert.match(key, /^[a-zA-Z0-9:._\s#-]+$/);
});

test('workspace and repository are both in the key, so neither alone can collide', () => {
  const base = mappingKey(ADDRESS);
  assert.notEqual(base, mappingKey({ ...ADDRESS, workspaceUuid: '{00000000-0000-4000-8000-000000000001}' }));
  assert.notEqual(base, mappingKey({ ...ADDRESS, repositoryUuid: '{00000000-0000-4000-8000-000000000001}' }));
});

test('the workspace/repository split cannot be shifted: swapping them is a different key', () => {
  // Without a separator, {a}{b} and {ab}{} would hash the same input. The `|` prevents that.
  assert.notEqual(
    mappingKey({ workspaceUuid: 'w', repositoryUuid: 'r' }),
    mappingKey({ workspaceUuid: 'wr', repositoryUuid: '' }),
  );
});

test('a written mapping reads back for the same repository', async () => {
  const store = memory();
  await writeMapping(ADDRESS, { issueKey: 'GOV-7', pageId: '524291' }, store);
  assert.deepEqual(await readMapping(ADDRESS, store), { issueKey: 'GOV-7', pageId: '524291' });
});

test('a mapping stored for one repository is not returned for another', async () => {
  const store = memory();
  await writeMapping(ADDRESS, { issueKey: 'GOV-7', pageId: '524291' }, store);
  await assert.rejects(
    readMapping({ ...ADDRESS, repositoryUuid: '{00000000-0000-4000-8000-000000000009}' }, store),
    /no governance mapping is configured/,
  );
});

test('the missing-mapping message tells an administrator how to fix it', async () => {
  await assert.rejects(readMapping(ADDRESS, memory()), /administrator must add it/);
});

test('issue keys that could reach another URL path are refused', () => {
  for (const bad of ['../../etc', 'GOV-7/../X-1', 'gov-7', 'GOV7', 'GOV-', '']) {
    assert.throws(() => parseMapping({ issueKey: bad, pageId: '1' }), /valid Jira issue key/, bad);
  }
  assert.equal(ISSUE_KEY.test('GOV_2-17'), true);
});

test('page ids must be digits only, because they are a URL path segment', () => {
  for (const bad of ['abc', '1/2', '-1', '1.5', '']) {
    assert.throws(() => parseMapping({ issueKey: 'GOV-7', pageId: bad }), /valid Confluence page id/, bad);
  }
  assert.equal(PAGE_ID.test('524291'), true);
});

test('a mapping that is not an object is refused rather than coerced', async () => {
  for (const bad of [null, [], 'GOV-7', 42, true]) {
    assert.throws(() => parseMapping(bad), /must be an object/);
    await assert.rejects(writeMapping(ADDRESS, bad, memory()), /must be an object/);
  }
});

test('an invalid write stores nothing', async () => {
  const store = memory();
  await assert.rejects(writeMapping(ADDRESS, { issueKey: 'GOV-7', pageId: 'x' }, store));
  assert.equal(store.values.size, 0);
});

test('the write returns the normalised mapping, which is what was stored', async () => {
  const store = memory();
  const written = await writeMapping(ADDRESS, { issueKey: 'GOV-7', pageId: '524291', extra: 'dropped' }, store);
  assert.deepEqual(written, { issueKey: 'GOV-7', pageId: '524291' });
  assert.deepEqual(store.values.get(mappingKey(ADDRESS)), { issueKey: 'GOV-7', pageId: '524291' });
});
