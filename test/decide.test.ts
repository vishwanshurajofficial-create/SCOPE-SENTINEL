import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile, type CompiledPolicy } from '../src/core/policy/compile.ts';
import type { Verdict } from '../src/core/policy/evaluate.ts';
import {
  ANALYZER_VERSION,
  SNAPSHOT_VERSION,
  buildSnapshot,
  cacheKey,
  validateSnapshot,
  verifySnapshot,
  type EvidenceSnapshot,
  type SnapshotInput,
} from '../src/core/evidence/snapshot.ts';
import { decideMerge, deriveDecision, type DecisionInput } from '../src/core/decide.ts';

const approval = { approvedBy: 'acct-1', approvedAt: '2026-11-19T00:00:00Z', transitionId: 't-1' };
const PR = { id: 7, repoFullName: 'acme/shop', workspace: 'acme' };
const SOURCE = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);

const contractIdentity = {
  issueKey: 'ADR-1',
  contractVersion: 1,
  authorizedBy: { accountId: 'acct-1', at: '2026-11-19T00:00:00Z', transitionId: 't-1', status: 'Approved', approvalContractVersion: 1 },
  authorizedPaths: ['src/**'],
  protectedPaths: [],
  approvedCategories: ['feature'],
  requiredApprovers: ['acct-1'],
  expiresAt: '2027-01-01T00:00:00.000Z',
  approvalPropertyVersion: 3,
  approvalContractVersion: 1,
};

function policy(rules: unknown[] = [], contractId = 'ADR-1'): CompiledPolicy {
  return compile({ contractId, source: { pageId: 'p', propertyId: 'prop-p', version: 1 }, approval, rules, contractIdentity });
}

const PASSING = policy([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/billing/**' }]);

const passingVerdict = (): Verdict => ({
  ruleId: 'r',
  kind: 'PROTECTED_PATH',
  tier: 'A',
  severity: 'BLOCKING',
  status: 'VERIFIED',
  scope: 'changed-files',
  detail: 'ok',
});

function input(overrides: Partial<SnapshotInput> = {}): SnapshotInput {
  return {
    pr: PR,
    sourceSha: SOURCE,
    targetSha: TARGET,
    policies: [PASSING],
    verdicts: [passingVerdict()],
    decision: 'PASS',
    completeness: 'COMPLETE',
    trigger: { event: 'push', eventId: 'e-1' },
    analyzedAt: '2026-11-19T00:00:00Z',
    ...overrides,
  };
}

const snapshotOf = (overrides: Partial<SnapshotInput> = {}) => buildSnapshot(input(overrides));

function decisionInput(snapshot: EvidenceSnapshot | null, overrides: Partial<DecisionInput> = {}): DecisionInput {
  return {
    snapshot,
    subject: { pr: PR, sourceSha: SOURCE },
    livePolicies: [PASSING],
    supported: { analyzerVersion: ANALYZER_VERSION, compilerVersion: PASSING.compilerVersion },
    ...overrides,
  };
}

// ---------------------------------------------------------------- snapshot identity

test('the same canonical inputs produce the same id', () => {
  assert.equal(snapshotOf().snapshotId, snapshotOf().snapshotId);
});

test('provenance that cannot change a decision does not change the id', () => {
  // Otherwise a duplicate webhook is never an idempotent write, which defeats the whole point.
  const a = snapshotOf();
  const b = snapshotOf({ analyzedAt: '2027-01-01T00:00:00Z', trigger: { event: 'manual', eventId: 'e-9' } });
  assert.equal(a.snapshotId, b.snapshotId);
  assert.equal(verifySnapshot(b), true);
});

test('every decision-bearing field changes the id', () => {
  const base = snapshotOf().snapshotId;
  const variants: Partial<SnapshotInput>[] = [
    { pr: { ...PR, id: 8 } },
    { pr: { ...PR, repoFullName: 'acme/other' } },
    { pr: { ...PR, workspace: 'other' } },
    { sourceSha: 'c'.repeat(40) },
    { targetSha: 'd'.repeat(40) },
    { verdicts: [{ ...passingVerdict(), detail: 'a different detail' }] },
    { decision: 'FAIL' },
    { completeness: 'INCOMPLETE' },
    { policies: [PASSING, policy([], 'ADR-2')] },
  ];
  for (const variant of variants) {
    assert.notEqual(snapshotOf(variant).snapshotId, base, `id must change for ${JSON.stringify(variant).slice(0, 60)}`);
  }
});

test('verdict field order does not change the id (canonical serialisation)', () => {
  const v = passingVerdict();
  const reordered = Object.fromEntries(Object.entries(v).reverse()) as unknown as Verdict;
  assert.equal(snapshotOf({ verdicts: [v] }).snapshotId, snapshotOf({ verdicts: [reordered] }).snapshotId);
});

test('verdict order does not change the id — findings are a set, not a sequence', () => {
  const a: Verdict = { ...passingVerdict(), ruleId: 'a' };
  const b: Verdict = { ...passingVerdict(), ruleId: 'b' };
  assert.equal(snapshotOf({ verdicts: [a, b] }).snapshotId, snapshotOf({ verdicts: [b, a] }).snapshotId);
});

test('the claimed analyzer and compiler versions are inside the hash', () => {
  const snap = snapshotOf();
  assert.equal(verifySnapshot(snap), true);
  // Downgrading the claimed version must be detectable, not trusted.
  assert.equal(verifySnapshot({ ...snap, analyzerVersion: '0.0.1' }), false);
  assert.equal(verifySnapshot({ ...snap, compilerVersion: '0.0.1' }), false);
});

test('a snapshot from a different snapshot scheme does not verify', () => {
  const snap = snapshotOf();
  assert.equal(verifySnapshot({ ...snap, snapshotVersion: '0.0.1' }), false);
  assert.equal(snap.snapshotVersion, SNAPSHOT_VERSION);
});

test('editing a hashed field after the fact is detected', () => {
  const snap = snapshotOf();
  assert.equal(verifySnapshot({ ...snap, decision: 'FAIL' }), false);
  assert.equal(verifySnapshot({ ...snap, sourceSha: 'e'.repeat(40) }), false);
  assert.equal(verifySnapshot({ ...snap, inputsHash: 'f'.repeat(64) }), false);
});

test('mixing compiler versions in one snapshot is rejected', () => {
  const older = { ...policy([], 'ADR-2'), compilerVersion: '0.9.0' };
  assert.throws(() => snapshotOf({ policies: [PASSING, older] }), /different compiler versions/);
});

test('cache identity is (pr, sourceSha) and ignores targetSha', () => {
  const key = cacheKey({ pr: PR, sourceSha: SOURCE });
  assert.equal(key, cacheKey({ pr: PR, sourceSha: SOURCE }));
  assert.notEqual(key, cacheKey({ pr: { ...PR, id: 8 }, sourceSha: SOURCE }));
  assert.notEqual(key, cacheKey({ pr: PR, sourceSha: 'c'.repeat(40) }));
  assert.match(key, /^acme\|acme\/shop#7@a{40}$/);
});

// ---------------------------------------------------------------- validation boundary

test('malformed evidence is rejected at the read boundary', () => {
  assert.throws(() => validateSnapshot(null), /must be an object/);
  assert.throws(() => validateSnapshot('nope'), /must be an object/);
  assert.throws(() => validateSnapshot({}), /pr is required/);
  assert.throws(() => validateSnapshot({ ...snapshotOf(), sourceSha: '' }), /non-empty/);
  assert.throws(() => validateSnapshot({ ...snapshotOf(), sourceSha: 'HEAD' }), /hex commit SHA/);
  assert.throws(() => validateSnapshot({ ...snapshotOf(), verdicts: 'none' }), /verdicts must be an array/);
  assert.throws(() => validateSnapshot({ ...snapshotOf(), decision: 'MAYBE' }), /unknown decision/);
  assert.throws(() => validateSnapshot({ ...snapshotOf(), completeness: 'PROBABLY' }), /completeness/);
  assert.throws(() => validateSnapshot({ ...snapshotOf(), pr: { id: 1, repoFullName: '' } }), /repoFullName/);
});

test('a well-formed snapshot survives the boundary unchanged', () => {
  const snap = snapshotOf();
  assert.deepEqual(validateSnapshot(JSON.parse(JSON.stringify(snap))), snap);
});

// ---------------------------------------------------------------- decision: allow

test('the only allow is a current, complete, consistent PASS', () => {
  assert.deepEqual(decideMerge(decisionInput(snapshotOf())), {
    success: true,
    message: 'SCOPE-SENTINEL: governance evidence present and current.',
    reason: 'PASS',
  });
});

test('a PASS carrying a VERIFIED verdict still allows', () => {
  assert.equal(decideMerge(decisionInput(snapshotOf({ verdicts: [passingVerdict()] }))).success, true);
});

// ---------------------------------------------------------------- decision: block

test('missing evidence blocks', () => {
  assert.equal(decideMerge(decisionInput(null)).reason, 'NO_SNAPSHOT');
});

test('a storage read failure blocks instead of throwing', () => {
  const result = decideMerge(decisionInput(null, { storageError: 'ECONNRESET' }));
  assert.equal(result.success, false);
  assert.equal(result.reason, 'STORAGE_ERROR');
  // The message is rendered to the developer in Bitbucket, so it states the outcome without
  // exposing internal detail. The reason code carries the diagnosis for logs.
  assert.doesNotMatch(result.message, /ECONNRESET/);
  assert.match(result.message, /could not be read/);
});

test('a snapshot for another pull request, repo or workspace blocks', () => {
  for (const pr of [{ ...PR, id: 8 }, { ...PR, repoFullName: 'evil/shop' }, { ...PR, workspace: 'evil' }]) {
    assert.equal(decideMerge(decisionInput(snapshotOf(), { subject: { pr, sourceSha: SOURCE } })).reason, 'WRONG_SUBJECT');
  }
});

test('a snapshot for an older commit of the same PR blocks as stale', () => {
  const result = decideMerge(decisionInput(snapshotOf(), { subject: { pr: PR, sourceSha: 'f'.repeat(40) } }));
  assert.equal(result.reason, 'STALE_REVISION');
  assert.equal(result.success, false);
});

test('a tampered snapshot blocks', () => {
  const tampered: EvidenceSnapshot = { ...snapshotOf(), sourceSha: 'e'.repeat(40) };
  assert.equal(decideMerge(decisionInput(tampered, { subject: { pr: PR, sourceSha: 'e'.repeat(40) } })).reason, 'TAMPERED');
});

test('a malformed row blocks as malformed, not as tampering', () => {
  const broken = { ...snapshotOf(), pr: undefined } as unknown as EvidenceSnapshot;
  assert.equal(decideMerge(decisionInput(broken)).reason, 'MALFORMED');
});

test('a policy change after analysis blocks', () => {
  const changed = policy([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/pay/**' }]);
  assert.equal(decideMerge(decisionInput(snapshotOf(), { livePolicies: [changed] })).reason, 'POLICY_CHANGED');
});

test('a policy removed after analysis blocks', () => {
  assert.equal(decideMerge(decisionInput(snapshotOf(), { livePolicies: [] })).reason, 'POLICY_CHANGED');
});

test('an analyser version change blocks', () => {
  const result = decideMerge(
    decisionInput(snapshotOf(), { supported: { analyzerVersion: '9.9.9', compilerVersion: PASSING.compilerVersion } }),
  );
  assert.equal(result.reason, 'VERSION_CHANGED');
});

test('a compiler version change blocks', () => {
  const result = decideMerge(
    decisionInput(snapshotOf(), { supported: { analyzerVersion: ANALYZER_VERSION, compilerVersion: '9.9.9' } }),
  );
  assert.equal(result.reason, 'VERSION_CHANGED');
});

test('every non-PASS decision blocks with its own message', () => {
  for (const decision of ['FAIL', 'NEEDS_REVIEW', 'INCOMPLETE', 'UNRESOLVED'] as const) {
    // Completeness must stay COMPLETE here, or the INCOMPLETE gate masks the decision path.
    const result = decideMerge(decisionInput(snapshotOf({ decision })));
    assert.equal(result.success, false, `${decision} must block`);
    assert.equal(result.reason, 'NOT_PASS', `${decision} should report NOT_PASS`);
    assert.ok(result.message.length > 'SCOPE-SENTINEL: '.length, `${decision} needs a real message`);
  }
});

test('an incomplete analysis blocks even when the decision claims PASS', () => {
  const result = decideMerge(decisionInput(snapshotOf({ completeness: 'INCOMPLETE' })));
  assert.equal(result.reason, 'INCOMPLETE');
});

test('an INCOMPLETE verdict blocks even when completeness claims COMPLETE', () => {
  const gap: Verdict = { ...passingVerdict(), status: 'INCOMPLETE', detail: 'computed import' };
  const result = decideMerge(decisionInput(snapshotOf({ verdicts: [gap] })));
  assert.equal(result.reason, 'INCOMPLETE');
  assert.match(result.message, /computed import/);
});

test('an UNRESOLVED verdict blocks', () => {
  const gap: Verdict = { ...passingVerdict(), status: 'UNRESOLVED', detail: 'target missing' };
  assert.equal(decideMerge(decisionInput(snapshotOf({ verdicts: [gap] }))).reason, 'INCOMPLETE');
});

test('a PASS that carries a blocking violation is refused (belt and braces)', () => {
  const violation: Verdict = { ...passingVerdict(), status: 'VIOLATION', detail: 'changed protected path' };
  const result = decideMerge(decisionInput(snapshotOf({ verdicts: [violation] })));
  assert.equal(result.success, false);
  assert.equal(result.reason, 'NOT_PASS');
});

test('an ADVISORY violation does not block on its own', () => {
  const advisory: Verdict = { ...passingVerdict(), severity: 'ADVISORY', status: 'VIOLATION' };
  assert.equal(decideMerge(decisionInput(snapshotOf({ verdicts: [advisory] }))).success, true);
});

test('a Tier B verdict never blocks, even at BLOCKING severity', () => {
  // Tier B cannot be BLOCKING by construction, but if that invariant is ever weakened the merge
  // check must still not act on it. The kind is what makes it Tier B: a stored 'tier' field is not
  // trusted, so this verdict claims tier 'A' and is still treated as Tier B.
  const tierB: Verdict = {
    ...passingVerdict(),
    kind: 'APPROVAL_REQUIRED',
    tier: 'A',
    severity: 'BLOCKING',
    status: 'VIOLATION',
  };
  assert.equal(decideMerge(decisionInput(snapshotOf({ verdicts: [tierB] }))).success, true);
});

test('a stored tier cannot downgrade a real violation to an allow', () => {
  // The inverse attack: a PROTECTED_PATH violation relabelled tier 'B' in storage. Tier is derived
  // from kind, so the relabelling is ignored and the violation still blocks.
  const disguised: Verdict = { ...passingVerdict(), tier: 'B', severity: 'BLOCKING', status: 'VIOLATION' };
  assert.equal(decideMerge(decisionInput(snapshotOf({ verdicts: [disguised] }))).success, false);
});

// ---------------------------------------------------------------- deriveDecision

test('deriveDecision maps every verdict shape to the right state', () => {
  // Zero verdicts is "nothing was evaluated", never "nothing was wrong".
  assert.equal(deriveDecision([], true), 'INCOMPLETE');
  assert.equal(deriveDecision([{ ...passingVerdict(), status: 'VIOLATION' }], true), 'FAIL');
  assert.equal(deriveDecision([{ ...passingVerdict(), status: 'VIOLATION', severity: 'ADVISORY' }], true), 'PASS');
  assert.equal(deriveDecision([{ ...passingVerdict(), status: 'INCOMPLETE' }], true), 'INCOMPLETE');
  assert.equal(deriveDecision([{ ...passingVerdict(), status: 'UNRESOLVED' }], true), 'UNRESOLVED');
  assert.equal(deriveDecision([], false), 'INCOMPLETE');
  // An unresolved target outranks a plain gap.
  assert.equal(deriveDecision([{ ...passingVerdict(), status: 'UNRESOLVED' }], false), 'UNRESOLVED');
});

// ---------------------------------------------------------------- concurrency

test('a race may block but never allows a mismatched analysis', () => {
  // Two analyses of the same PR race. The older one is stored last (last-write-wins), while the
  // developer has already pushed again. The merge must block.
  const oldAnalysis = snapshotOf({ sourceSha: '1'.repeat(40) });
  const newAnalysis = snapshotOf({ sourceSha: '2'.repeat(40) });
  const mergedRevision = { pr: PR, sourceSha: '2'.repeat(40) };

  // Last write wins with the stale row: still correct, because identity is checked.
  assert.equal(decideMerge(decisionInput(oldAnalysis, { subject: mergedRevision })).reason, 'STALE_REVISION');
  // The fresh row allows, as it should.
  assert.equal(decideMerge(decisionInput(newAnalysis, { subject: mergedRevision })).success, true);
});

test('a snapshot from a sibling PR in the same repo never allows', () => {
  const sibling = snapshotOf({ pr: { ...PR, id: PR.id + 1 } });
  assert.equal(decideMerge(decisionInput(sibling)).reason, 'WRONG_SUBJECT');
});

test('duplicate invocations of the same check produce the same decision', () => {
  const snap = snapshotOf();
  const results = Array.from({ length: 5 }, () => decideMerge(decisionInput(snap)));
  assert.equal(new Set(results.map((r) => r.reason)).size, 1);
  assert.equal(results[0]?.success, true);
});

test('duplicate analyses write one identical snapshot, so a repeat write is a no-op', () => {
  const ids = new Set(Array.from({ length: 5 }, () => snapshotOf().snapshotId));
  assert.equal(ids.size, 1);
});

test('analysis of the same revision against different policy inputs never allows the wrong one', () => {
  // Both analyses pass, but against different policies. Only the one matching live policy may allow.
  const live = [PASSING];
  const other = policy([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/other/**' }], 'ADR-2');
  const wrong = snapshotOf({ policies: [other] });
  assert.equal(decideMerge(decisionInput(wrong, { livePolicies: live })).reason, 'POLICY_CHANGED');
});

test('a target branch advancing does not invalidate analysis of the source revision', () => {
  // (prId, sourceSha) is the identity; targetSha is provenance. This is the cache hypothesis.
  const snap = snapshotOf({ targetSha: '9'.repeat(40) });
  assert.equal(decideMerge(decisionInput(snap)).success, true, 'targetSha must not gate the decision');
});
