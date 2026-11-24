/**
 * The authorisation adapter: effective Bitbucket permission → the only answer the write path accepts.
 *
 * FIXTURES. `requestPermission` is injected, so no network is contacted. The production binding is one
 * wrapper around `asUser().requestBitbucket`; what is pinned here is the decision on its answer — only
 * `admin` may save, and an unavailable check is never silently a denial or a permission.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forgeAuthorizer, type RepoPermission } from '../src/forge/resolver.ts';

const WORKSPACE = '{11111111-1111-4111-8111-111111111111}';
const REPOSITORY = '{22222222-2222-4222-8222-222222222222}';
const ACCOUNT = '5b10ac8d82e05b22cc7d4ef5';
const address = { workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY };

function authorizer(result: RepoPermission | Error) {
  return forgeAuthorizer({
    requestPermission: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
  });
}

test('repository administration is granted only by Bitbucket reporting admin', async () => {
  assert.deepEqual(await authorizer({ ok: true, status: 200, permission: 'admin' })(address, ACCOUNT), { ok: true });
});

test('write and read permission are not administration', async () => {
  for (const permission of ['write', 'read', 'none']) {
    const authorization = await authorizer({ ok: true, status: 200, permission })(address, ACCOUNT);
    assert.equal(authorization.ok, false, permission);
    assert.equal(authorization.ok === false && authorization.reason, 'denied');
  }
});

test('a caller without access is denied, without learning which denial it was', async () => {
  for (const status of [401, 403, 404]) {
    const authorization = await authorizer({ ok: false, status, permission: null })(address, ACCOUNT);
    assert.equal(authorization.ok, false);
    assert.equal(authorization.ok === false && authorization.reason, 'denied');
  }
});

test('an unavailable or failed permission check is unverifiable, not a denial', async () => {
  for (const result of [
    { ok: false, status: 500, permission: null },
    { ok: false, status: 429, permission: null },
    new Error('network down'),
  ]) {
    const authorization = await authorizer(result as RepoPermission | Error)(address, ACCOUNT);
    assert.equal(authorization.ok, false);
    assert.equal(authorization.ok === false && authorization.reason, 'unverifiable');
  }
});

test('an empty account never reaches the permission check', async () => {
  let called = false;
  const authorize = forgeAuthorizer({
    requestPermission: async () => {
      called = true;
      return { ok: true, status: 200, permission: 'admin' };
    },
  });
  const authorization = await authorize(address, '');
  assert.equal(authorization.ok, false);
  assert.equal(authorization.ok === false && authorization.reason, 'denied');
  assert.equal(called, false);
});

test('the permission check is asked about the context repository, never anything else', async () => {
  let asked: [string, string] | null = null;
  const authorize = forgeAuthorizer({
    requestPermission: async (workspace, repository) => {
      asked = [workspace, repository];
      return { ok: true, status: 200, permission: 'admin' };
    },
  });
  await authorize(address, ACCOUNT);
  assert.deepEqual(asked, [WORKSPACE, REPOSITORY]);
});
