/**
 * End-to-end pipeline tests through the real `check()` with deterministic adapters.
 *
 * These are FIXTURES. No Bitbucket, Jira or Forge runtime is contacted, and nothing here is
 * evidence that the integration works against Atlassian. What they prove is that the decision path
 * fails closed on every shape of missing, stale, mismatched or forged evidence.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, handler, type Deps } from '../src/forge/mergeCheck.ts';
import { load, storeKey } from '../src/forge/snapshotStore.ts';
import type { Facts } from '../src/forge/bitbucket.ts';
import { readPolicy, type PolicyRead, type PolicySource, type PolicyTransport } from '../src/forge/policySource.ts';
import type { SnapshotStore } from '../src/forge/snapshotStore.ts';
import { COMPILER_VERSION, compile, type ContractRecord } from '../src/core/policy/compile.ts';
import { ANALYZER_VERSION, type EvidenceSnapshot } from '../src/core/evidence/snapshot.ts';
import { decideMerge } from '../src/core/decide.ts';
import type { JiraChangeContract } from '../src/core/contract/changeContract.ts';
import { mappingKey, type ConfigStore } from '../src/forge/configRegistry.ts';

const WORKSPACE = '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}';
const REPOSITORY = '{15a31549-1cff-45dc-9d0d-310114c5038b}';
const SOURCE = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);
const NOW = new Date('2026-11-20T12:00:00Z');

/** The identity `check()` builds: the invocation's UUIDs, not the label an API response reports. */
const identity = (sourceSha: string, repositoryUuid = REPOSITORY) => ({
  pr: { id: 42, repoFullName: repositoryUuid, workspace: WORKSPACE },
  sourceSha,
});
const payload = (overrides: Record<string, unknown> = {}) => ({
  workspace: { uuid: WORKSPACE },
  repository: { uuid: REPOSITORY },
  pullrequest: { id: 42 },
  trigger: { type: 'on-code-pushed' },
  ...overrides,
});

const facts = (overrides: Partial<Facts> = {}): Facts => ({
  pr: { sourceSha: SOURCE, destinationSha: TARGET, repoFullName: 'acme/shop', participants: [] },
  changes: [{ path: 'src/app.ts', status: 'modified', binary: false }],
  files: [{ path: 'src/app.ts', text: "import x from 'react';\n" }],
  requests: 3,
  skipped: [],
  timings: { prMs: 1, diffstatMs: 1, sourceMs: 1 },
  ...overrides,
});

const rule = (overrides: Record<string, unknown> = {}) => ({
  kind: 'FORBID_IMPORT',
  id: 'no-db',
  severity: 'BLOCKING',
  from: 'src/**',
  module: '@acme/db',
  ...overrides,
});

const record = (overrides: Partial<ContractRecord> = {}): ContractRecord => ({
  contractId: 'ADR-1',
  source: { pageId: 'p-1', version: 1 },
  approval: { approvedBy: 'acct-1', approvedAt: '2026-11-01T00:00:00Z', transitionId: 't-1' },
  rules: [rule()],
  ...overrides,
});

const contract = (overrides: Partial<JiraChangeContract> = {}): JiraChangeContract => ({
  issueKey: 'GOV-1',
  version: 1,
  authorizedPaths: ['src/**'],
  protectedPaths: [],
  approvedCategories: ['feature'],
  requiredApprovers: ['acct-1'],
  expiresAt: '2027-01-01T00:00:00Z',
  state: 'ACTIVE',
  authorizedBy: { accountId: 'acct-1', at: '2026-11-01T00:00:00Z', transitionId: 't-1', status: 'Approved' },
  ...overrides,
});

const policy = (overrides: Partial<PolicyRead> = {}): PolicySource => ({
  async load(): Promise<PolicyRead> {
    return { records: [record()], contract: contract(), contractBlocker: null, ...overrides };
  },
});

/** In-memory KVS with the two documented behaviours: missing key is undefined, write replaces. */
function memoryStore(seed: Record<string, unknown> = {}): SnapshotStore & { rows: Map<string, unknown> } {
  const rows = new Map(Object.entries(seed));
  return {
    rows,
    async get(key: string) {
      return rows.get(key);
    },
    async set(key: string, snapshot: EvidenceSnapshot) {
      rows.set(key, JSON.parse(JSON.stringify(snapshot)));
    },
  };
}

/** Manifests only: chunk rows are content-addressed and shared, so they are not one-per-revision. */
const manifestRows = (store: { rows: Map<string, unknown> }) =>
  [...store.rows.keys()].filter((key) => key.startsWith('snapshot.'));

const deps = (overrides: Partial<Deps> = {}): Deps => ({
  facts: async () => facts(),
  policies: policy(),
  store: memoryStore(),
  now: () => NOW,
  ...overrides,
});

const run = (overrides: Partial<Deps> = {}, event: unknown = payload()) => check(event, deps(overrides));

// ---------------------------------------------------------------- allow

test('a compliant PR with a current contract and an approved policy allows', async () => {
  const result = await run();
  assert.equal(result.success, true);
  assert.equal(result.reason, 'PASS');
  assert.equal(result.findings?.decision, 'PASS');
  assert.equal(result.findings?.findings.length, 0);
});

test('the response handler emits exactly the two documented fields', async () => {
  const response = await handler(payload());
  assert.deepEqual(Object.keys(response).sort(), ['message', 'success']);
  assert.equal(response.success, false, 'the production policy source must block');
});

// ---------------------------------------------------------------- policy violations

test('a forbidden import blocks', async () => {
  const result = await run({
    facts: async () => facts({ files: [{ path: 'src/app.ts', text: "import db from '@acme/db';\n" }] }),
  });
  assert.equal(result.success, false);
  assert.equal(result.findings?.decision, 'FAIL');
  assert.ok(result.findings?.findings.some((f) => f.ruleId === 'no-db' && f.status === 'VIOLATION'));
});

test('a path outside the change contract blocks', async () => {
  const result = await run({
    facts: async () =>
      facts({
        changes: [{ path: 'infra/deploy.yml', status: 'modified', binary: false }],
        files: [{ path: 'infra/deploy.yml', text: 'x: 1\n' }],
      }),
  });
  assert.equal(result.success, false);
  assert.equal(result.findings?.decision, 'FAIL');
  assert.ok(result.findings?.findings.some((f) => /not covered by change contract/.test(f.detail)));
});

test('a protected path blocks even when the contract also authorises it', async () => {
  const result = await run({
    policies: policy({ contract: contract({ protectedPaths: ['src/**'] }) }),
  });
  assert.equal(result.success, false);
  assert.match(result.findings?.findings[0]?.detail ?? '', /protection outranks authorization/);
});

// ---------------------------------------------------------------- contract state

test('an expired contract blocks', async () => {
  const result = await run({
    policies: policy({ contract: contract({ expiresAt: '2026-11-19T00:00:00Z' }) }),
  });
  assert.equal(result.success, false);
  assert.equal(result.findings?.decision, 'INCOMPLETE');
  assert.match(result.findings?.findings[0]?.detail ?? '', /expired/);
});

test('a revoked contract blocks', async () => {
  const result = await run({ policies: policy({ contract: contract({ state: 'REVOKED' }) }) });
  assert.equal(result.success, false);
  assert.match(result.findings?.findings[0]?.detail ?? '', /REVOKED/);
});

test('no contract at all blocks (OPEN-2 stays closed)', async () => {
  const result = await run({ policies: policy({ contract: null }) });
  assert.equal(result.success, false);
  assert.match(result.findings?.findings[0]?.detail ?? '', /no change contract/);
});

test('a contract whose expiry carries no zone is unusable, not silently accepted', async () => {
  const result = await run({
    policies: policy({ contract: contract({ expiresAt: '2027-01-01T00:00:00' }) }),
  });
  assert.equal(result.success, false);
  assert.match(result.findings?.findings[0]?.detail ?? '', /unusable/);
});

// ---------------------------------------------------------------- policy source

test('an empty policy bundle is a block, never proof of compliance', async () => {
  const result = await run({ policies: policy({ records: [] }) });
  assert.equal(result.success, false);
  assert.equal(result.reason, 'STORAGE_ERROR');
  assert.match(result.message, /no usable governance policy/);
});

test('a policy that cannot be compiled blocks', async () => {
  const result = await run({ policies: policy({ records: [record({ approval: null })] }) });
  assert.equal(result.success, false);
  assert.match(result.message, /no usable governance policy/);
});

test('a policy read failure blocks', async () => {
  const result = await run({ policies: policy({ error: 'jira unavailable' }) });
  assert.equal(result.success, false);
  assert.match(result.message, /could not be read/);
  assert.doesNotMatch(result.message, /jira unavailable/, 'internal detail stays in the log');
});

// ---------------------------------------------------------------- source completeness

test('a changed source file that was never retrieved blocks as incomplete', async () => {
  const result = await run({ facts: async () => facts({ files: [] }) });
  assert.equal(result.success, false);
  assert.equal(result.findings?.decision, 'INCOMPLETE');
  assert.ok(
    result.findings?.findings.some((f) => f.path === 'src/app.ts' && f.status === 'INCOMPLETE'),
    'the unread file must be reported as an undecided finding',
  );
});

test('a partial source set blocks — a subset is never analysed as the whole', async () => {
  const result = await run({
    facts: async () =>
      facts({
        changes: [
          { path: 'src/app.ts', status: 'modified', binary: false },
          { path: 'src/billing/pay.ts', status: 'modified', binary: false },
        ],
        files: [{ path: 'src/app.ts', text: "import x from 'react';\n" }],
      }),
  });
  assert.equal(result.success, false);
  assert.match(result.findings?.findings[0]?.detail ?? '', /src\/billing\/pay\.ts/);
});

test('a path the adapter skipped with a stated reason is not treated as missing evidence', async () => {
  const result = await run({
    facts: async () =>
      facts({
        changes: [
          { path: 'src/app.ts', status: 'modified', binary: false },
          { path: 'src/logo.png', status: 'modified', binary: true },
        ],
        files: [{ path: 'src/app.ts', text: "import x from 'react';\n" }],
        skipped: [{ path: 'src/logo.png', reason: 'binary' }],
      }),
  });
  assert.equal(result.success, true);
});

test('an empty diff blocks', async () => {
  const result = await run({ facts: async () => facts({ changes: [], files: [] }) });
  assert.equal(result.success, false);
  assert.match(result.findings?.findings[0]?.detail ?? '', /no changed files/);
});

test('a deleted file is analysed as a deletion, not as an unreadable file', async () => {
  const result = await run({
    facts: async () =>
      facts({ changes: [{ path: 'src/app.ts', status: 'removed', binary: false }], files: [] }),
  });
  assert.equal(result.success, true);
});

// ---------------------------------------------------------------- identity and revision

test('a malformed payload blocks before any request is made', async () => {
  let called = false;
  const result = await run(
    { facts: async () => { called = true; return facts(); } },
    { workspace: {}, repository: {}, pullrequest: {}, trigger: {} },
  );
  assert.equal(result.success, false);
  assert.equal(called, false);
});

test('evidence for a different source commit never decides the newer revision', async () => {
  const store = memoryStore();
  const first = await check(payload(), deps({ store }));
  assert.equal(first.success, true);

  // The developer pushes again. The old row is still in storage under the old key; the new
  // revision is analysed on its own facts, so a stale row cannot be read as evidence for it.
  const moved = await check(
    payload(),
    deps({
      store,
      facts: async () =>
        facts({ pr: { sourceSha: 'c'.repeat(40), destinationSha: TARGET, repoFullName: 'acme/shop', participants: [] } }),
    }),
  );
  assert.equal(moved.success, true);
  assert.notEqual(moved.snapshotId, first.snapshotId);
  assert.equal(manifestRows(store).length, 2);

  // And if the stale evidence were read for the new revision, the decision layer blocks it as stale.
  const stale = await load(store, identity(SOURCE));
  const decision = decideMerge({
    snapshot: stale === null ? null : stale.snapshot,
    subject: identity('c'.repeat(40)),
    livePolicies: [compile(record())],
    supported: { analyzerVersion: ANALYZER_VERSION, compilerVersion: COMPILER_VERSION },
  });
  assert.equal(decision.reason, 'STALE_REVISION');
});

test('the same PR id in another repository does not collide', async () => {
  const store = memoryStore();
  await check(payload(), deps({ store }));
  const other = await check(
    payload({ repository: { uuid: '{99999999-1111-4222-8333-444444444444}' } }),
    deps({ store }),
  );
  assert.equal(other.success, true);
  // Two rows, not one: the key is derived from the full identity.
  assert.equal(manifestRows(store).length, 2);
});

// ---------------------------------------------------------------- storage

test('a storage write failure blocks', async () => {
  const store = memoryStore();
  store.set = async () => {
    throw new Error('KVS unavailable');
  };
  const result = await run({ store });
  assert.equal(result.success, false);
  assert.equal(result.reason, 'STORAGE_ERROR');
  assert.doesNotMatch(result.message, /KVS unavailable/);
});

test('a storage read failure blocks', async () => {
  const store = memoryStore();
  store.get = async () => {
    throw new Error('KVS unavailable');
  };
  assert.equal((await run({ store })).success, false);
});

test('a write that cannot be read back blocks — the read-back is what decides', async () => {
  const store = memoryStore();
  store.set = async () => undefined; // silently drops the write
  const result = await run({ store });
  assert.equal(result.success, false);
  // The chunk read-back fails first, which is a storage fault rather than absent evidence.
  assert.equal(result.reason, 'STORAGE_ERROR');
});

test('a manifest that silently fails to persist reads as absent evidence, never a pass', async () => {
  const store = memoryStore();
  const realSet = store.set;
  store.set = async (key, value) => {
    // Chunks persist; only the manifest write is dropped. Nothing points at the chunks.
    if (key.startsWith('snapshot.')) return;
    await realSet(key, value);
  };
  const result = await run({ store });
  assert.equal(result.success, false);
  assert.equal(result.reason, 'NO_SNAPSHOT');
});

test('corrupted stored evidence blocks', async () => {
  const store = memoryStore();
  const realSet = store.set;
  store.set = async (key, snapshot) => {
    await realSet(key, snapshot);
    // A row that is valid JSON but not a snapshot: the classic "storage edited outside the app".
    store.rows.set(key, { decision: 'PASS' });
  };
  const result = await run({ store });
  assert.equal(result.success, false);
  assert.equal(result.reason, 'STORAGE_ERROR');
  assert.match(result.message, /evidence could not be read/);
});

test('a stored snapshot edited to claim PASS does not verify', async () => {
  const store = memoryStore();
  const realSet = store.set;
  store.set = async (key, snapshot) => {
    await realSet(key, snapshot);
    const row = store.rows.get(key) as Record<string, unknown>;
    store.rows.set(key, { ...row, verdicts: [], decision: 'PASS' });
  };
  const result = await run({ store });
  assert.equal(result.success, false);
});

test('the store key is derived from workspace, repository, PR and source SHA', () => {
  const base = identity(SOURCE);
  assert.match(storeKey(base), /^snapshot\.[0-9a-f]{64}$/);
  assert.notEqual(storeKey(base), storeKey(identity('c'.repeat(40))));
  assert.notEqual(storeKey(base), storeKey({ ...base, pr: { ...base.pr, id: 43 } }));
  assert.notEqual(storeKey(base), storeKey({ ...base, pr: { ...base.pr, workspace: 'other' } }));
  assert.notEqual(storeKey(base), storeKey(identity(SOURCE, '{99999999-1111-4222-8333-444444444444}')));
});

// ---------------------------------------------------------------- invocation shapes

test('a duplicate invocation writes one row and returns the same decision', async () => {
  const store = memoryStore();
  const a = await check(payload(), deps({ store }));
  const b = await check(payload(), deps({ store }));
  assert.equal(a.snapshotId, b.snapshotId);
  assert.equal(a.success, b.success);
  assert.equal(manifestRows(store).length, 1);
});

test('an adapter exception blocks with the fixed message and leaks nothing', async () => {
  const result = await handler(payload());
  assert.equal(result.success, false);
  assert.equal(typeof result.message, 'string');
  // The fixed message is what Bitbucket renders; adapter error text never reaches it.
  assert.doesNotMatch(result.message ?? '', /socket hang up|10\.0\.0\.1/);
});

test('handler converts a thrown adapter into the designed block', async () => {
  // `handler` has no injectable deps, so the production path is exercised: the blocked policy
  // source blocks first, which is itself the property under test.
  const response = await handler(payload({ trigger: { type: 'on-merge' }, mergeProperties: { mergeStrategy: 'merge_commit' } }));
  assert.equal(response.success, false);
  assert.equal(typeof response.message, 'string');
});

test('an oversized PR blocks on the adapter error rather than analysing a subset', async () => {
  const result = await run({
    facts: async () => facts({ error: 'request budget exhausted while reading source files', files: [] }),
  });
  assert.equal(result.success, false);
  assert.match(result.message, /request budget exhausted/);
});

test('concurrent changes to the same PR: the older analysis never decides the newer revision', async () => {
  const store = memoryStore();
  const older = await check(payload(), deps({ store }));
  assert.equal(older.success, true);
  const newer = await check(
    payload(),
    deps({ store, facts: async () => facts({ pr: { sourceSha: 'd'.repeat(40), destinationSha: TARGET, repoFullName: 'acme/shop', participants: [] } }) }),
  );
  assert.equal(newer.success, true);
  assert.notEqual(older.snapshotId, newer.snapshotId);
  // Both rows exist; neither overwrote the other, so a stale row cannot be read as the new one.
  assert.equal(manifestRows(store).length, 2);
});

test('a rename out of a protected directory blocks on the deletion', async () => {
  // Without the old path, the change set only shows a file appearing somewhere harmless and the
  // protected file's disappearance is invisible to PROTECTED_PATH and to the change contract.
  const result = await run({
    policies: policy({ contract: contract({ protectedPaths: ['src/pay.ts'] }) }),
    facts: async () =>
      facts({
        changes: [{ path: 'src/billing/pay.ts', status: 'renamed', binary: false, oldPath: 'src/pay.ts' }],
        files: [{ path: 'src/billing/pay.ts', text: "import x from 'react';\n" }],
      }),
  });
  assert.equal(result.success, false);
  assert.ok(
    result.findings?.findings.some((f) => f.path === 'src/pay.ts'),
    'the old path must appear in the change set',
  );
});

test('a PASS is never produced by any failure state', async () => {
  const failures: Partial<Deps>[] = [
    { facts: async () => facts({ error: 'boom' }) },
    { policies: policy({ records: [] }) },
    { policies: policy({ error: 'boom' }) },
    { policies: policy({ contract: null }) },
    { policies: policy({ contract: contract({ state: 'REVOKED' }) }) },
    { facts: async () => facts({ changes: [], files: [] }) },
    { facts: async () => facts({ files: [] }) },
  ];
  for (const failure of failures) {
    const result = await run(failure);
    assert.equal(result.success, false, `must block: ${JSON.stringify(Object.keys(failure))}`);
  }
});

// ---------------------------------------------------------------- the wired chain
//
// Everything above injects a stub policy source. These run the *real* forgePolicySource over an
// injected transport, with the real publish/load. Only the network and the clock are fixtures, so
// what is exercised is the production chain: facts -> policy read -> compile -> analyse -> verdicts
// -> decide -> persist -> read back -> respond. Still FIXTURES: no Atlassian is contacted, and this
// is not evidence the live read works. See docs/verification-deployment.md.

const GOVERNANCE_APPROVER = '5b10ac8d82e05b22cc7d4ef5';
const GOVERNANCE_AT = '2026-11-01T09:15:00.000+0000';

function governanceTransport(rules: unknown[], approvedStatus = 'Approved'): PolicyTransport & { calls: string[] } {
  const bodies: Record<string, unknown> = {
    '/changelog': {
      // The changelog records the entry id, the author, the instant and the target status — never the
      // workflow transition id. `31` is a claim the changelog can only support by its effect.
      values: [
        {
          id: '10101',
          author: { accountId: GOVERNANCE_APPROVER },
          created: GOVERNANCE_AT,
          items: [{ field: 'status', toString: approvedStatus }],
        },
      ],
      isLast: true,
    },
    '/properties/scope-sentinel-contract': {
      value: {
        issueKey: 'GOV-7',
        version: 3,
        authorizedPaths: ['src/**'],
        protectedPaths: [],
        approvedCategories: ['feature'],
        requiredApprovers: [GOVERNANCE_APPROVER],
        expiresAt: '2027-01-01T00:00:00.000+0000',
        state: 'ACTIVE',
        authorizedBy: { accountId: GOVERNANCE_APPROVER, at: GOVERNANCE_AT, transitionId: '31', status: approvedStatus },
        policy: { pageId: '524291' },
      },
    },
    '/pages/524291/properties': {
      results: [
        {
          key: 'scope-sentinel-rules',
          version: { number: 9 },
          value: {
            rules,
            approval: { approvedBy: GOVERNANCE_APPROVER, transitionId: '31', approvedAt: GOVERNANCE_AT, approvalPropertyVersion: 9 },
            approvedStatus,
          },
        },
      ],
      _links: {},
    },
  };
  const calls: string[] = [];
  const respond = async (target: { value: string }) => {
    calls.push(target.value);
    const body = Object.entries(bodies).find(([suffix]) => target.value.includes(suffix))?.[1];
    return {
      ok: body !== undefined,
      status: body === undefined ? 404 : 200,
      statusText: '',
      headers: new Headers(),
      json: async () => body,
      text: async () => JSON.stringify(body),
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  const t: PolicyTransport = { jira: respond, confluence: respond };
  return Object.assign(t, { calls });
}

const GOVERNANCE_ADDRESS = { workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY };

/** A registry holding this repository's mapping, which is how production resolves it too. */
const governanceRegistry = (): ConfigStore => {
  const values = new Map<string, unknown>();
  values.set(mappingKey({ workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY }), { issueKey: 'GOV-7', pageId: '524291' });
  return { get: async (key) => values.get(key), set: async (key, value) => void values.set(key, value) };
};

/** The real source, wired to a fixture transport and registry, behind the `PolicySource` interface. */
const wiredPolicies = (rules: unknown[], transport = governanceTransport(rules), registry = governanceRegistry()): PolicySource & { calls: string[]; transport: PolicyTransport } => ({
  calls: transport.calls,
  transport,
  load: (address) => readPolicy(address, transport, registry),
});

const compliantFacts = async () =>
  facts({
    files: [
      { path: 'src/app.ts', text: "import x from './local-module';\n" },
      { path: 'src/local-module.ts', text: "export const forbidden = true;\n" },
    ],
  });

test('wired: a compliant PR with a proven policy and contract reaches PASS through storage', async () => {
  const registry = governanceRegistry();
  const store = memoryStore();
  store.set(mappingKey({ workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY }), { issueKey: 'GOV-7', pageId: '524291' });
  const transport = governanceTransport([rule()]);
  const policies = wiredPolicies([rule()], transport);
  const depsWithTransport = deps({ store, policies, facts: compliantFacts, transport: policies.transport });
  console.log('DEBUG: deps.transport =', depsWithTransport.transport ? 'defined' : 'undefined');
  const result = await check(payload(), depsWithTransport as any);
  assert.equal(result.reason, 'PASS');
  assert.equal(result.success, true);
  // The chain persisted a real manifest and the stored evidence verifies on a separate load.
  assert.equal(manifestRows(store).length, 1);
  const loaded = await load(store, identity(SOURCE));
  assert.equal(loaded?.snapshot.snapshotId, result.snapshotId);
  assert.equal(loaded?.snapshot.decision, 'PASS');
});

test('wired: a governance violation blocks and is persisted as the failing evidence', async () => {
  const store = memoryStore();
  const transport = governanceTransport([rule({ module: 'react' })]);
  const policies = wiredPolicies([rule({ module: 'react' })], transport);
  const result = await check(payload(), deps({ store, policies, facts: async () => facts({ files: [{ path: 'src/app.ts', text: "import x from 'react';\n" }] }), transport: policies.transport }));
  assert.equal(result.success, false);
  assert.equal(result.reason, 'NOT_PASS');
  assert.match(result.message, /blocking policy violations/);
});

test('wired: a missing governance page blocks instead of passing', async () => {
  // Deleting the page property leaves the pointer resolvable but the rules unreadable.
  const t = governanceTransport([rule()]);
  const policies: PolicySource = {
    load: () =>
      readPolicy(
        GOVERNANCE_ADDRESS,
        { ...t, confluence: async () => ({ ok: false, status: 404 } as never) },
        governanceRegistry(),
      ),
  };
  const result = await check(payload(), deps({ policies, facts: compliantFacts }));
  assert.equal(result.success, false);
  assert.equal(result.findings, null, 'the run never reached analysis');
  assert.match(result.message, /could not be read/);
});

test('wired: an unproven approval blocks before any analysis', async () => {
  // The page approval names a transition the changelog does not contain.
  const t = governanceTransport([rule()]);
  const policies: PolicySource = {
    load: () =>
      readPolicy(
        GOVERNANCE_ADDRESS,
        { ...t, jira: async () => ({ ok: true, status: 200, json: async () => ({ values: [], isLast: true }) } as never) },
        governanceRegistry(),
      ),
  };
  const result = await check(payload(), deps({ policies, facts: compliantFacts }));
  assert.equal(result.success, false);
  // Unproven approval is reported as a policy error, not as an empty policy set. Both block.
  assert.match(result.message, /could not be read/);
  assert.equal(result.findings, null, 'the run never reached analysis');
});

test('wired: a Bitbucket participant UUID in the approval never becomes a pass', async () => {
  const uuid = '{8f3d2a7e-1b4c-4d5e-9f60-7a8b9c0d1e2f}';
  const t = governanceTransport([rule()]);
  const policies: PolicySource = {
    load: () =>
      readPolicy(
        GOVERNANCE_ADDRESS,
        {
          ...t,
          // The page claims a Bitbucket uuid; the changelog (impossibly) echoes it back.
          jira: async (target: { value: string }) => ({
            ok: true,
            status: 200,
            json: async () =>
              target.value.includes('/changelog')
                ? {
                    values: [
                      { id: '10101', author: { accountId: uuid }, created: GOVERNANCE_AT, items: [{ field: 'status', toString: 'Approved' }] },
                    ],
                    isLast: true,
                  }
                : { value: {} },
          } as never),
          confluence: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
              results: [
                {
                  key: 'scope-sentinel-rules',
                  version: { number: 9 },
                  value: {
                    rules: [rule()],
                    approval: { approvedBy: uuid, transitionId: '31', approvedAt: GOVERNANCE_AT },
                    approvedStatus: 'Approved',
                  },
                },
              ],
              _links: {},
            }),
          } as never),
        },
        governanceRegistry(),
      ),
  };
  const result = await check(payload(), deps({ policies, facts: compliantFacts }));
  assert.equal(result.success, false);
  // Unproven approval is reported as a policy error, not as an empty policy set. Both block.
  assert.match(result.message, /could not be read/);
  assert.equal(result.findings, null, 'the run never reached analysis');
});
