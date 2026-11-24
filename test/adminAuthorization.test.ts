/**
 * The authorisation adapter: effective Bitbucket permission → the only answer the write path accepts.
 *
 * FIXTURES. `requestPage` is injected, so no network is contacted. What is pinned here is the decision
 * on Bitbucket's answer, including pagination and exact repository matching.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  forgeAuthorizer,
  type PermissionPage,
  type PermissionPageRequest,
} from '../src/forge/resolver.ts';

const WORKSPACE = '{11111111-1111-4111-8111-111111111111}';
const REPOSITORY = '{22222222-2222-4222-8222-222222222222}';
const OTHER_REPOSITORY = '{33333333-3333-4333-8333-333333333333}';
const ACCOUNT = '5b10ac8d82e05b22cc7d4ef5';
const address = { workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY };

function entry(uuid: string = REPOSITORY, permission: unknown = 'admin'): unknown {
  return { repository: { uuid }, permission };
}

function page(values: unknown[], extra: Record<string, unknown> = {}): PermissionPage {
  return { ok: true, status: 200, body: { values, ...extra } };
}

function authorizer(result: PermissionPage | Error) {
  return forgeAuthorizer({
    requestPage: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
  });
}

test('an explicit repository admin is authorized, matching the UUID across brace/case spellings', async () => {
  const bare = REPOSITORY.slice(1, -1).toUpperCase();
  assert.deepEqual(await authorizer(page([entry(bare)]))(address, ACCOUNT), { ok: true });
});

test('write and read permission are not administration', async () => {
  for (const permission of ['write', 'read', 'none']) {
    const authorization = await authorizer(page([entry(REPOSITORY, permission)]))(address, ACCOUNT);
    assert.equal(authorization.ok, false, permission);
    assert.equal(authorization.ok === false && authorization.reason, 'denied');
  }
});

test('a caller without workspace access is denied, without learning which denial it was', async () => {
  for (const status of [401, 403, 404]) {
    const authorization = await authorizer({ ok: false, status })(address, ACCOUNT);
    assert.equal(authorization.ok, false);
    assert.equal(authorization.ok === false && authorization.reason, 'denied');
  }
});

test('429, 5xx and a thrown request are unverifiable, not a denial', async () => {
  for (const result of [
    { ok: false, status: 500 },
    { ok: false, status: 429 },
    new Error('network down'),
  ]) {
    const authorization = await authorizer(result as PermissionPage | Error)(address, ACCOUNT);
    assert.equal(authorization.ok, false);
    assert.equal(authorization.ok === false && authorization.reason, 'unverifiable');
  }
});

test('an empty account never reaches the permission check', async () => {
  let called = false;
  const authorize = forgeAuthorizer({
    requestPage: async () => {
      called = true;
      return page([entry()]);
    },
  });
  const authorization = await authorize(address, '');
  assert.equal(authorization.ok, false);
  assert.equal(authorization.ok === false && authorization.reason, 'denied');
  assert.equal(called, false);
});

test('a repository absent from the listing is denied with a truthful explanation', async () => {
  const authorization = await authorizer(page([]))(address, ACCOUNT);
  assert.equal(authorization.ok, false);
  assert.equal(authorization.ok === false && authorization.reason, 'denied');
  assert.match(authorization.ok === false ? authorization.detail : '', /did not report an administrative permission/);
});

test('an inherited workspace-admin grant is accepted when Bitbucket reports admin', async () => {
  // The endpoint reports the effective highest permission and does not distinguish inherited from
  // explicit, so the app cannot and must not invent that distinction. Whether a real workspace admin
  // appears here is the live U35 question; this fixture only pins the decision once admin is reported.
  const authorization = await authorizer(page([{ type: 'repository_permission', repository: { uuid: REPOSITORY }, permission: 'admin' }]))(
    address,
    ACCOUNT,
  );
  assert.deepEqual(authorization, { ok: true });
});

test('a repository entry without a permission value is unverifiable', async () => {
  const authorization = await authorizer(page([{ repository: { uuid: REPOSITORY } }]))(address, ACCOUNT);
  assert.equal(authorization.ok, false);
  assert.equal(authorization.ok === false && authorization.reason, 'unverifiable');
  assert.match(authorization.ok === false ? authorization.detail : '', /without a permission value/);
});

test('an unexpected response shape is unverifiable, never a grant', async () => {
  for (const result of [
    page([{ repository: {}, permission: 'admin' }]),
    { ok: true, status: 200, body: { values: 'admin' } },
    { ok: true, status: 200, body: { values: [], next: 42 } },
  ] as PermissionPage[]) {
    const authorization = await authorizer(result)(address, ACCOUNT);
    assert.equal(authorization.ok, false);
    assert.equal(authorization.ok === false && authorization.reason, 'unverifiable');
  }
});

test('the target repository is found after the first page and the walk stops there', async () => {
  const pages = [
    page([entry(OTHER_REPOSITORY, 'admin')], { next: 'https://api.bitbucket.org/2.0/user/workspaces/x/permissions/repositories?page=2' }),
    page([entry(REPOSITORY, 'admin')]),
  ];
  const requested: number[] = [];
  const requestPage: PermissionPageRequest = async (_workspace, _repository, pageNumber) => {
    requested.push(pageNumber);
    return pages[pageNumber - 1]!;
  };
  const authorization = await forgeAuthorizer({ requestPage })(address, ACCOUNT);
  assert.deepEqual(authorization, { ok: true });
  assert.deepEqual(requested, [1, 2]);
});

test('a repository absent from every page is denied only after the listing ends', async () => {
  const pages = [
    page([entry(OTHER_REPOSITORY)], { next: 'next' }),
    page([entry(OTHER_REPOSITORY)]),
  ];
  let calls = 0;
  const requestPage: PermissionPageRequest = async () => {
    calls += 1;
    return pages[calls - 1]!;
  };
  const authorization = await forgeAuthorizer({ requestPage })(address, ACCOUNT);
  assert.equal(authorization.ok, false);
  assert.equal(authorization.ok === false && authorization.reason, 'denied');
  assert.equal(calls, 2);
});

test('a different repository UUID cannot authorize the context repository', async () => {
  const authorization = await authorizer(page([entry(OTHER_REPOSITORY, 'admin')]))(address, ACCOUNT);
  assert.equal(authorization.ok, false);
  assert.equal(authorization.ok === false && authorization.reason, 'denied');
});

test('the permission check is asked about the context workspace and repository', async () => {
  let asked: [string, string, number] | null = null;
  const authorize = forgeAuthorizer({
    requestPage: async (workspace, repository, pageNumber) => {
      asked = [workspace, repository, pageNumber];
      return page([entry()]);
    },
  });
  await authorize(address, ACCOUNT);
  assert.deepEqual(asked, [WORKSPACE, REPOSITORY, 1]);
});
