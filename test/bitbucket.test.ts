/**
 * Bitbucket facts client, exercised through an injected transport.
 *
 * These are FIXTURES. No request leaves the process and nothing here proves the client works against
 * the live Bitbucket API. What they pin is the behaviour that matters for enforcement: which shapes
 * are refused before a request is made, and that every incomplete or surprising response becomes an
 * `error` rather than a quietly smaller change set.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchFacts, type Transport } from '../src/forge/bitbucket.ts';

const WORKSPACE = '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}';
const REPOSITORY = '{15a31549-1cff-45dc-9d0d-310114c5038b}';
const SOURCE = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);

const address = { workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY, pullRequestId: 1 };

const prBody = (overrides: Record<string, unknown> = {}) => ({
  source: { commit: { hash: SOURCE } },
  destination: { commit: { hash: TARGET }, repository: { full_name: 'acme/shop' } },
  participants: [{ user: { uuid: '{u-1}' }, role: 'REVIEWER', approved: true }],
  ...overrides,
});

const response = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: '',
  headers: new Headers(),
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  arrayBuffer: async () => new ArrayBuffer(0),
});

/** Routes by URL suffix. Anything unrouted is a 404, so a missing fixture is a loud failure. */
function transport(routes: Record<string, unknown>): Transport & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (route: { value: string }) => {
    const url = route.value;
    calls.push(url);
    for (const [suffix, body] of Object.entries(routes)) {
      if (url.endsWith(suffix)) return response(body);
    }
    return response({ error: 'not found' }, 404);
  }) as unknown as Transport & { calls: string[] };
  fn.calls = calls;
  return fn;
}

const prRoute = `/pullrequests/1`;
const diffRoute = (body: unknown) => ({ [`/diffstat/${SOURCE}..${TARGET}?pagelen=5000`]: body });

const change = (path: string, status = 'modified', attributes?: unknown) => ({
  status,
  ...(status === 'removed' ? { old: { path } } : { new: { path, ...(attributes ? { attributes } : {}) } }),
});

// ---------------------------------------------------------------- guards: no request at all

test('a non-UUID workspace or repository costs zero requests', async () => {
  for (const bad of [
    { ...address, workspaceUuid: '../../etc' },
    { ...address, workspaceUuid: 'ws' },
    { ...address, repositoryUuid: 'repo/slug' },
    { ...address, repositoryUuid: '' },
  ]) {
    const t = transport({});
    const facts = await fetchFacts(bad, t);
    assert.equal(facts.requests, 0, `${JSON.stringify(bad)} must be rejected before any request`);
    assert.equal(t.calls.length, 0);
    assert.equal(typeof facts.error, 'string');
  }
});

test('a non-positive pull request id costs zero requests', async () => {
  for (const id of [0, -1, 1.5, Number.NaN]) {
    const t = transport({});
    const facts = await fetchFacts({ ...address, pullRequestId: id }, t);
    assert.equal(facts.requests, 0);
    assert.equal(t.calls.length, 0);
  }
});

// ---------------------------------------------------------------- PR read

test('a well-formed address reads the pull request, diffstat and one source file', async () => {
  const t = transport({
    [prRoute]: prBody(),
    ...diffRoute({ values: [change('src/app.ts')] }),
    [`/src/${SOURCE}/src/app.ts`]: "import x from 'react';\n",
  });
  const facts = await fetchFacts(address, t);
  assert.equal(facts.error, undefined);
  assert.equal(facts.pr.sourceSha, SOURCE);
  assert.equal(facts.pr.destinationSha, TARGET);
  assert.equal(facts.pr.repoFullName, 'acme/shop');
  assert.deepEqual(facts.pr.participants, [{ uuid: '{u-1}', role: 'REVIEWER', approved: true }]);
  assert.equal(facts.files.length, 1);
  assert.equal(facts.requests, 3);
  assert.equal(t.calls.length, 3);
});

test('an API error on the pull request is reported, not thrown', async () => {
  const t = transport({});
  const facts = await fetchFacts(address, t);
  assert.equal(typeof facts.error, 'string');
  assert.match(facts.error ?? '', /HTTP 404/);
  assert.equal(facts.requests, 1);
});

test('a missing or malformed source SHA is refused', async () => {
  for (const source of [
    { commit: {} },
    { commit: { hash: 'HEAD' } },
    { commit: { hash: '' } },
    {},
  ]) {
    const facts = await fetchFacts(address, transport({ [prRoute]: prBody({ source }) }));
    assert.match(facts.error ?? '', /source commit hash/, JSON.stringify(source));
    assert.equal(facts.files.length, 0);
  }
});

test('a transport exception becomes an error', async () => {
  const facts = await fetchFacts(address, async () => {
    throw new Error('socket hang up');
  });
  assert.match(facts.error ?? '', /socket hang up/);
});

// ---------------------------------------------------------------- diffstat shapes

test('an empty diff is a valid fact set with no files', async () => {
  const facts = await fetchFacts(address, transport({ [prRoute]: prBody(), ...diffRoute({ values: [] }) }));
  assert.equal(facts.error, undefined);
  assert.equal(facts.changes.length, 0);
  assert.equal(facts.files.length, 0);
});

test('a deleted file is skipped with a stated reason, not fetched', async () => {
  const t = transport({ [prRoute]: prBody(), ...diffRoute({ values: [change('src/old.ts', 'removed')] }) });
  const facts = await fetchFacts(address, t);
  assert.equal(facts.error, undefined);
  assert.equal(facts.files.length, 0);
  assert.deepEqual(facts.skipped, [{ path: 'src/old.ts', reason: 'deleted in this revision' }]);
  assert.equal(t.calls.length, 2, 'a deleted path costs no source request');
});

test('a rename is read at its new path', async () => {
  const t = transport({
    [prRoute]: prBody(),
    ...diffRoute({ values: [{ status: 'renamed', old: { path: 'src/a.ts' }, new: { path: 'src/b.ts' } }] }),
    [`/src/${SOURCE}/src/b.ts`]: "import y from 'z';\n",
  });
  const facts = await fetchFacts(address, t);
  assert.equal(facts.error, undefined);
  assert.equal(facts.changes[0]?.status, 'renamed');
  assert.deepEqual(facts.files.map((f) => f.path), ['src/b.ts']);
});

test('a binary file is skipped, never read as text', async () => {
  const t = transport({
    [prRoute]: prBody(),
    ...diffRoute({ values: [change('assets/logo.png', 'modified', 'binary')] }),
  });
  const facts = await fetchFacts(address, t);
  assert.equal(facts.error, undefined);
  assert.equal(facts.files.length, 0);
  assert.equal(facts.changes[0]?.binary, true);
  assert.equal(facts.skipped[0]?.reason, 'binary');
});

test('a source file reported binary fails the fetch rather than being skipped', async () => {
  // Otherwise a contributor hides a forbidden import behind a NUL byte and the file never gets read.
  const t = transport({
    [prRoute]: prBody(),
    ...diffRoute({ values: [change('src/app.ts', 'modified', 'binary')] }),
  });
  const facts = await fetchFacts(address, t);
  assert.match(facts.error ?? '', /reported binary and cannot be analysed/);
  assert.equal(facts.files.length, 0);
});

test('a non-source file is skipped with a reason', async () => {
  const t = transport({ [prRoute]: prBody(), ...diffRoute({ values: [change('README.md')] }) });
  const facts = await fetchFacts(address, t);
  assert.equal(facts.error, undefined);
  assert.equal(facts.skipped[0]?.reason, 'not a source file');
  assert.equal(t.calls.length, 2);
});

test('a malformed diffstat entry is an error, never "no change"', async () => {
  for (const values of [[{ status: 'modified' }], [{ status: 'copied', new: { path: 'x' } }], ['nonsense'], [null]]) {
    const facts = await fetchFacts(address, transport({ [prRoute]: prBody(), ...diffRoute({ values }) }));
    assert.equal(typeof facts.error, 'string', JSON.stringify(values));
    assert.equal(facts.files.length, 0);
  }
});

test('a diffstat response without a values array is an error', async () => {
  const facts = await fetchFacts(address, transport({ [prRoute]: prBody(), ...diffRoute({ items: [] }) }));
  assert.match(facts.error ?? '', /no values array/);
});

test('duplicate diffstat entries are kept as sent, and the duplicate is read twice', async () => {
  // A duplicate is Bitbucket's problem, not ours. The important property is that the analysis sees
  // the same file twice rather than the client silently de-duplicating one of them away.
  const t = transport({
    [prRoute]: prBody(),
    ...diffRoute({ values: [change('src/app.ts'), change('src/app.ts')] }),
    [`/src/${SOURCE}/src/app.ts`]: "import x from 'react';\n",
  });
  const facts = await fetchFacts(address, t);
  assert.equal(facts.error, undefined);
  assert.equal(facts.changes.length, 2);
  assert.equal(facts.files.length, 2);
});

test('a diffstat path that climbs out of the repository is refused', async () => {
  const facts = await fetchFacts(
    address,
    transport({ [prRoute]: prBody(), ...diffRoute({ values: [change('src/../../etc/passwd.ts')] }) }),
  );
  assert.match(facts.error ?? '', /not a plain repository path/);
});

// ---------------------------------------------------------------- pagination

test('pagination follows a next link on the API host', async () => {
  const t = transport({
    [prRoute]: prBody(),
    [`/diffstat/${SOURCE}..${TARGET}?pagelen=5000`]: {
      values: [change('src/a.ts')],
      next: `https://api.bitbucket.org/2.0/repositories/${WORKSPACE}/${REPOSITORY}/diffstat/${SOURCE}..${TARGET}?pagelen=5000&page=2`,
    },
    'page=2': { values: [change('src/b.ts')] },
    [`/src/${SOURCE}/src/a.ts`]: 'a\n',
    [`/src/${SOURCE}/src/b.ts`]: 'b\n',
  });
  const facts = await fetchFacts(address, t);
  assert.equal(facts.error, undefined);
  assert.deepEqual(facts.changes.map((c) => c.path), ['src/a.ts', 'src/b.ts']);
});

test('a next link pointing outside the Bitbucket API is refused', async () => {
  const facts = await fetchFacts(
    address,
    transport({
      [prRoute]: prBody(),
      ...diffRoute({ values: [change('src/a.ts')], next: 'https://evil.example/steal?page=2' }),
    }),
  );
  assert.match(facts.error ?? '', /outside the Bitbucket API/);
});

test('a malformed next link is an error rather than a crash', async () => {
  const facts = await fetchFacts(
    address,
    transport({ [prRoute]: prBody(), ...diffRoute({ values: [], next: 'not a url' }) }),
  );
  assert.equal(typeof facts.error, 'string');
});

// ---------------------------------------------------------------- limits

test('a source read failure fails the whole fetch, so no subset is analysed', async () => {
  const t = transport({
    [prRoute]: prBody(),
    ...diffRoute({ values: [change('src/a.ts'), change('src/b.ts')] }),
    [`/src/${SOURCE}/src/a.ts`]: 'a\n',
    // src/b.ts is unrouted -> 404
  });
  const facts = await fetchFacts(address, t);
  assert.match(facts.error ?? '', /source read for src\/b\.ts returned HTTP 404/);
  assert.equal(facts.files.length, 1, 'the partial set is reported, and flagged by `error`');
});

test('the source byte budget stops an oversized PR', async () => {
  const big = 'x'.repeat(1_100_000);
  const t = transport({
    [prRoute]: prBody(),
    ...diffRoute({ values: [change('src/a.ts'), change('src/b.ts')] }),
    [`/src/${SOURCE}/src/a.ts`]: big,
    [`/src/${SOURCE}/src/b.ts`]: big,
  });
  const facts = await fetchFacts(address, t);
  assert.match(facts.error ?? '', /byte budget/);
});

test('a file declaring more bytes than the budget allows is refused before it is buffered', async () => {
  const t: Transport = async (route) => {
    if (route.value.endsWith(prRoute)) return response(prBody());
    if (route.value.includes('/diffstat/')) return response({ values: [change('src/huge.ts')] });
    return {
      ...response(''),
      headers: new Headers({ 'content-length': String(3_000_000) }),
      text: async () => {
        throw new Error('the body was read despite the declared size');
      },
    };
  };
  const facts = await fetchFacts(address, t);
  assert.match(facts.error ?? '', /byte budget .* exceeded \(src\/huge\.ts declares 3000000 bytes\)/);
});

test('the request budget stops a large PR before it runs out of wall clock', async () => {
  // 300 changed files: the 260-request cap is hit during source reads.
  const values = Array.from({ length: 300 }, (_, i) => change(`src/f${i}.ts`));
  const routes: Record<string, unknown> = { [prRoute]: prBody(), ...diffRoute({ values }) };
  for (let i = 0; i < 300; i += 1) routes[`/src/${SOURCE}/src/f${i}.ts`] = 'x\n';
  const facts = await fetchFacts(address, transport(routes));
  assert.match(facts.error ?? '', /request budget exhausted/);
  assert.ok(facts.requests <= 260, `issued ${facts.requests} requests`);
});

test('the timeout is passed to every request', async () => {
  const signals: unknown[] = [];
  const t: Transport = async (_route, init) => {
    signals.push(init?.signal);
    return response(prBody());
  };
  await fetchFacts(address, t);
  assert.ok(signals[0] instanceof AbortSignal);
});
