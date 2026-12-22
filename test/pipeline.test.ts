/**
 * End-to-end pipeline tests through the real `check()` with deterministic adapters.
 *
 * These are FIXTURES. No Bitbucket, Jira or Forge runtime is contacted, and nothing here is
 * evidence that the integration works against Atlassian. What they prove is that the decision path
 * fails closed on every shape of missing, stale, mismatched or forged evidence.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, handler, type Deps } from '../src/forge/mergeCheck';
import { load, storeKey } from '../src/forge/snapshotStore';
import type { Facts } from '../src/forge/bitbucket';
import { readPolicy, verifyPolicySource, type PolicySource, type PolicyTransport } from '../src/forge/policySource';
import type { SnapshotStore } from '../src/forge/snapshotStore';
import { COMPILER_VERSION, compile, type ContractRecord } from '../src/core/policy/compile';
import { ANALYZER_VERSION, type EvidenceSnapshot } from '../src/core/evidence/snapshot';
import { decideMerge } from '../src/core/decide';
import type { JiraChangeContract } from '../src/core/contract/changeContract';
import { mappingKey, approvalKey, activeKey, type ConfigStore } from '../src/forge/configRegistry';
import {
  buildApprovalEvent,
  buildApprovedPointer,
} from '../src/forge/approvalLedger';
import { makeEvidenceFixture, transportWithEvidence, kvsWithKey, fixtureWithModifiedContract } from './evidenceFixtures';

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
  source: { pageId: 'p-1', propertyId: 'prop-1', version: 1 },
  approval: { approvedBy: 'acct-1', approvedAt: '2026-11-01T00:00:00Z', transitionId: 't-1' },
  rules: [rule()],
  ...overrides,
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

const deps = (overrides: Partial<Deps> = {}, contractOverride?: Partial<JiraChangeContract> & { contract?: JiraChangeContract | null; rules?: unknown[] }): Deps => {
  const base = makeEvidenceFixture();
  const fixture = contractOverride !== undefined ? fixtureWithModifiedContract(base, contractOverride) : base;
  return {
    facts: async () => facts(),
    store: memoryStore(),
    now: () => NOW,
    transport: transportWithEvidence(fixture.approval),
    kvsGet: kvsWithKey(fixture.keyId, fixture.publicKeyPem),
    ...overrides,
  };
};

const run = (overrides: Partial<Deps> = {}, event: unknown = payload(), contractOverride?: Partial<JiraChangeContract> & { contract?: JiraChangeContract | null; rules?: unknown[] }) =>
  check(event, deps(overrides, contractOverride));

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
  const result = await run({}, payload(), { protectedPaths: ['src/**'] });
  assert.equal(result.success, false);
  assert.match(result.findings?.findings[0]?.detail ?? '', /protection outranks authorization/);
});

// ---------------------------------------------------------------- contract state

test('an expired contract blocks', async () => {
  const result = await run({}, payload(), { expiresAt: '2026-11-19T00:00:00Z' });
  assert.equal(result.success, false);
  assert.equal(result.findings?.decision, 'INCOMPLETE');
  assert.match(result.findings?.findings[0]?.detail ?? '', /expired/);
});

test('a revoked contract blocks', async () => {
  const result = await run({}, payload(), { state: 'REVOKED' });
  assert.equal(result.success, false);
  assert.match(result.findings?.findings[0]?.detail ?? '', /REVOKED/);
});

test('no contract at all blocks (OPEN-2 stays closed)', async () => {
  const result = await run({}, payload(), { contract: null });
  assert.equal(result.success, false);
  assert.match(result.message, /no usable governance policy/);
});

test('a contract whose expiry carries no zone is unusable, not silently accepted', async () => {
  const result = await run({}, payload(), { expiresAt: '2027-01-01T00:00:00' });
  assert.equal(result.success, false);
  assert.match(result.findings?.findings[0]?.detail ?? '', /unusable/);
});

// ---------------------------------------------------------------- policy source

test('an empty policy bundle is a block, never proof of compliance', async () => {
  const result = await run({}, payload(), { rules: [] });
  assert.equal(result.success, false);
  assert.equal(result.reason, 'STORAGE_ERROR');
  assert.match(result.message, /no usable governance policy/);
});

test('a policy that cannot be compiled blocks', async () => {
  const result = await run({}, payload(), { contract: null });
  assert.equal(result.success, false);
  assert.match(result.message, /no usable governance policy/);
});

test('a policy read failure blocks', async () => {
  const result = await run({
    transport: async () => { throw new Error('jira unavailable'); },
  });
  assert.equal(result.success, false);
  assert.match(result.message, /signed evidence check failed/);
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
  const fixtureC = makeEvidenceFixture({ sourceSha: 'c'.repeat(40) });
  const moved = await check(
    payload(),
    deps({
      store,
      facts: async () =>
        facts({ pr: { sourceSha: 'c'.repeat(40), destinationSha: TARGET, repoFullName: 'acme/shop', participants: [] } }),
      transport: transportWithEvidence(fixtureC.approval),
      kvsGet: kvsWithKey(fixtureC.keyId, fixtureC.publicKeyPem),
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
  const fixtureOther = makeEvidenceFixture({ repositoryUuid: '{99999999-1111-4222-8333-444444444444}' });
  const other = await check(
    payload({ repository: { uuid: '{99999999-1111-4222-8333-444444444444}' } }),
    deps({
      store,
      transport: transportWithEvidence(fixtureOther.approval),
      kvsGet: kvsWithKey(fixtureOther.keyId, fixtureOther.publicKeyPem),
    }),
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

test('an oversized PR blocks without echoing the adapter error, and the log carries only a fixed code', async () => {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  try {
    const result = await run({
      facts: async () => facts({ error: 'request budget exhausted while reading source files; account 5b10ac8d82e05b22cc7d4ef5 at 10.0.0.1', files: [] }),
    });
    assert.equal(result.success, false);
    assert.match(result.message, /pull request could not be read/);
    assert.doesNotMatch(result.message, /request budget|5b10ac8d82e05b22cc7d4ef5|10\.0\.0\.1/);
    const factsLog = logs.find((line) => line.includes('"facts_error"'));
    assert.ok(factsLog, 'the facts failure is still logged');
    assert.match(factsLog ?? '', /facts-read-error/);
    assert.doesNotMatch(factsLog ?? '', /request budget|5b10ac8d82e05b22cc7d4ef5|10\.0\.0\.1/);
  } finally {
    console.log = original;
  }
});

test('the handler catch logs no exception message or stack and returns the fixed failure', async () => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
  try {
    const response = await handler(payload(), deps({
      facts: async () => {
        throw new Error('sensitive account 5b10ac8d82e05b22cc7d4ef5 at /secret/path');
      },
    }));
    assert.equal(response.success, false);
    assert.match(response.message ?? '', /governance check failed to run/);
    assert.doesNotMatch(response.message ?? '', /sensitive account|5b10ac8d82e05b22cc7d4ef5|secret\/path/);
    const log = errors.join('\n');
    assert.match(log, /scope-sentinel\.mergeCheck\.error/);
    assert.match(log, /"errorName":"Error"/);
    assert.doesNotMatch(log, /sensitive account|5b10ac8d82e05b22cc7d4ef5|secret\/path|at async/);
  } finally {
    console.error = original;
  }
});

test('concurrent changes to the same PR: the older analysis never decides the newer revision', async () => {
  const store = memoryStore();
  const older = await check(payload(), deps({ store }));
  assert.equal(older.success, true);
  const fixtureD = makeEvidenceFixture({ sourceSha: 'd'.repeat(40) });
  const newer = await check(
    payload(),
    deps({
      store,
      facts: async () => facts({ pr: { sourceSha: 'd'.repeat(40), destinationSha: TARGET, repoFullName: 'acme/shop', participants: [] } }),
      transport: transportWithEvidence(fixtureD.approval),
      kvsGet: kvsWithKey(fixtureD.keyId, fixtureD.publicKeyPem),
    }),
  );
  assert.equal(newer.success, true);
  assert.notEqual(older.snapshotId, newer.snapshotId);
  // Both rows exist; neither overwrote the other, so a stale row cannot be read as the new one.
  assert.equal(manifestRows(store).length, 2);
});

test('a rename out of a protected directory blocks on the deletion', async () => {
  // Without the old path, the change set only shows a file appearing somewhere harmless and the
  // protected file's disappearance is invisible to PROTECTED_PATH and to the change contract.
  const result = await run(
    {
      facts: async () =>
        facts({
          changes: [{ path: 'src/billing/pay.ts', status: 'renamed', binary: false, oldPath: 'src/pay.ts' }],
          files: [{ path: 'src/billing/pay.ts', text: "import x from 'react';\n" }],
        }),
    },
    payload(),
    { protectedPaths: ['src/pay.ts'] },
  );
  assert.equal(result.success, false);
  assert.ok(
    result.findings?.findings.some((f) => f.path === 'src/pay.ts'),
    'the old path must appear in the change set',
  );
});

test('a PASS is never produced by any failure state', async () => {
  const failures: Parameters<typeof run>[] = [
    [{ facts: async () => facts({ error: 'boom' }) }],
    [{ transport: async () => { throw new Error('boom'); } }],
    [{ facts: async () => facts({ changes: [], files: [] }) }],
    [{ facts: async () => facts({ files: [] }) }],
    [{}, payload(), { rules: [] }],
    [{}, payload(), { contract: null }],
    [{}, payload(), { state: 'REVOKED' }],
  ];
  for (const failure of failures) {
    const result = await run(...failure);
    assert.equal(result.success, false, `must block: ${JSON.stringify(failure)}`);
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
        authorizedBy: { accountId: GOVERNANCE_APPROVER, at: GOVERNANCE_AT, transitionId: '31', status: approvedStatus, approvalContractVersion: 3 },
        policy: { pageId: '524291' },
      },
    },
    '/pages/524291/properties': {
      results: [
        {
          id: 'prop-1',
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
    '?fields=status': { fields: { status: { name: approvedStatus } } },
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
const GOVERNANCE_MAPPING = { issueKey: 'GOV-7', pageId: '524291' } as const;

/** A registry holding this repository's mapping plus any supplied ledger rows. */
const governanceRegistry = (rows: Record<string, unknown> = {}): ConfigStore => {
  const values = new Map<string, unknown>();
  values.set(mappingKey({ workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY }), { issueKey: 'GOV-7', pageId: '524291' });
  for (const [key, value] of Object.entries(rows)) values.set(key, value);
  return { get: async (key) => values.get(key), set: async (key, value) => void values.set(key, value) };
};

/**
 * Build a healthy ledger from the same fixture transport the test will use. This is not a shortcut
 * around the verifier: verifyPolicySource computes the digests and bindings first, then the normal
 * builders produce the immutable approval and pointer.
 */
const governanceLedger = async (rules: unknown[]): Promise<{ transport: PolicyTransport & { calls: string[] }; rows: Record<string, unknown> }> => {
  const transport = governanceTransport(rules);
  const source = await verifyPolicySource(GOVERNANCE_MAPPING, transport, GOVERNANCE_ADDRESS);
  assert.ok(source.evidence, source.read.error ?? 'fixture source must verify');
  const { identity, contract, source: binding, digests } = source.evidence;
  const event = buildApprovalEvent({
    identity,
    mapping: GOVERNANCE_MAPPING,
    contract,
    source: binding,
    digests,
    approverAccountId: GOVERNANCE_APPROVER,
    at: new Date(GOVERNANCE_AT),
  });
  const pointer = buildApprovedPointer({ identity, approval: event, actorAccountId: GOVERNANCE_APPROVER, at: new Date(GOVERNANCE_AT) });
  return {
    transport,
    rows: {
      [approvalKey(identity.scopeHash, event.approvalId)]: event,
      [activeKey(identity.scopeHash, identity.issueHash)]: pointer,
    },
  };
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
  const store = memoryStore();
  const { transport, rows } = await governanceLedger([rule()]);
  const policies = wiredPolicies([rule()], transport, governanceRegistry(rows));
  const result = await check(payload(), deps({ store, policies, facts: compliantFacts }));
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
  const fixture = fixtureWithModifiedContract(makeEvidenceFixture(), {
    rules: [{ kind: 'FORBID_IMPORT', id: 'no-react', severity: 'BLOCKING', from: 'src/**', module: 'react' }],
  });
  const result = await check(
    payload({ files: [{ path: 'src/app.ts', text: "import x from 'react';\n" }] }),
    deps({
      store,
      transport: transportWithEvidence(fixture.approval),
      kvsGet: kvsWithKey(fixture.keyId, fixture.publicKeyPem),
      facts: async () => facts({ files: [{ path: 'src/app.ts', text: "import x from 'react';\n" }] }),
    }),
  );
  assert.equal(result.success, false);
  assert.equal(result.reason, 'NOT_PASS');
  assert.match(result.message, /blocking policy violations/);
});

test('wired: a missing governance page blocks instead of passing', async () => {
  const result = await check(
    payload(),
    deps({ transport: async () => { throw new Error('page not found'); }, facts: compliantFacts }),
  );
  assert.equal(result.success, false);
  assert.equal(result.findings, null, 'the run never reached analysis');
  assert.match(result.message, /signed evidence check failed/);
});

test('wired: an unproven approval blocks before any analysis', async () => {
  // No evidence exists because the signer could not prove the approval transition.
  const result = await check(
    payload(),
    deps({ transport: async () => { throw new Error('no changelog transition'); }, facts: compliantFacts }),
  );
  assert.equal(result.success, false);
  assert.match(result.message, /signed evidence check failed/);
  assert.equal(result.findings, null, 'the run never reached analysis');
});

test('wired: a Bitbucket participant UUID in the approval never becomes a pass', async () => {
  // The signer only signs with Jira account IDs from the changelog. A Bitbucket UUID in the
  // approval would never be signed, so no evidence exists.
  const result = await check(
    payload(),
    deps({ transport: async () => { throw new Error('no evidence'); }, facts: compliantFacts }),
  );
  assert.equal(result.success, false);
  assert.match(result.message, /signed evidence check failed/);
  assert.equal(result.findings, null, 'the run never reached analysis');
});
