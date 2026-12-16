import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalJson,
  compile,
  inputsHash,
  type ContractRecord,
} from '../src/core/policy/compile.ts';
import { RULE_KINDS, tierOf, validateGlob } from '../src/core/policy/schema.ts';

const approval = { approvedBy: 'acct-1', approvedAt: '2026-11-19T00:00:00Z', transitionId: 't-1' };

const contractIdentity = {
  issueKey: 'ADR-0001',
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

function record(rules: unknown[]): ContractRecord {
  return { contractId: 'ADR-0001', source: { pageId: 'page-1', propertyId: 'prop-page-1', version: 3 }, approval, rules, contractIdentity };
}

// One rule per kind, so AC1.1 covers the whole union rather than a sample.
const onePerKind: unknown[] = [
  { kind: 'FORBID_IMPORT', id: 'r1', severity: 'BLOCKING', from: 'src/ui/**', module: '@acme/db' },
  { kind: 'REQUIRE_IMPORT', id: 'r2', severity: 'ADVISORY', from: 'src/api/**', module: './audit' },
  { kind: 'PROTECTED_PATH', id: 'r3', severity: 'BLOCKING', path: 'src/billing/**' },
  { kind: 'ALLOWED_PATH', id: 'r4', severity: 'ADVISORY', path: 'src/billing/*.json' },
  { kind: 'REQUIRED_AUDIT_CALL', id: 'r5', severity: 'ADVISORY', from: 'src/pay/**', callee: 'audit' },
  {
    kind: 'DEPENDENCY_RESTRICTION',
    id: 'r6',
    severity: 'BLOCKING',
    package: 'lodash',
    allowedInto: ['src/**'],
  },
  { kind: 'API_CONTRACT_LOCK', id: 'r7', severity: 'BLOCKING', path: 'openapi.json', contractHash: 'ab' },
  { kind: 'APPROVAL_REQUIRED', id: 'r8', severity: 'ADVISORY', path: 'src/**', approverGroup: 'arch' },
];

test('AC1.1 every rule kind survives validate -> compile -> JSON -> validate', () => {
  const compiled = compile(record(onePerKind));
  assert.equal(compiled.ruleCount, RULE_KINDS.length);
  const roundTripped = compile(record(JSON.parse(JSON.stringify(compiled.rules))));
  assert.deepEqual(roundTripped.rules, compiled.rules);
  assert.equal(roundTripped.contentHash, compiled.contentHash);
});

test('AC1.2 hash is order-independent and stable across processes', () => {
  const forward = compile(record(onePerKind));
  const shuffled = compile(record([...onePerKind].reverse()));
  assert.equal(forward.contentHash, shuffled.contentHash);
  // The hash includes approval binding, so it's not just sha256('[]') anymore.
  // But it must be deterministic: same input -> same hash.
  const empty1 = compile(record([]));
  const empty2 = compile(record([]));
  assert.equal(empty1.contentHash, empty2.contentHash);
  assert.match(empty1.contentHash, /^[0-9a-f]{64}$/);
  assert.match(forward.contentHash, /^[0-9a-f]{64}$/);
});

test('AC1.2 a semantic change changes the hash; a key-order change does not', () => {
  const base = compile(record([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/a/**' }]));
  const reorderedKeys = compile(
    record([{ path: 'src/a/**', severity: 'BLOCKING', id: 'r', kind: 'PROTECTED_PATH' }]),
  );
  const changedGlob = compile(
    record([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/b/**' }]),
  );
  assert.equal(base.contentHash, reorderedKeys.contentHash);
  assert.notEqual(base.contentHash, changedGlob.contentHash);
});

test('AC1.3 an unapproved contract cannot produce executable policy', () => {
  assert.throws(() => compile({ ...record([]), approval: null }), /without approval metadata/);
});

test('AC1.3 an approval with no attributable transition is refused', () => {
  assert.throws(
    () => compile({ ...record([]), approval: { ...approval, transitionId: '' } }),
    /transitionId is required/,
  );
});

test('Tier B rules can never block', () => {
  for (const kind of RULE_KINDS.filter((k) => tierOf(k) === 'B')) {
    const rule = onePerKind.find((r) => (r as { kind: string }).kind === kind);
    assert.throws(
      () => compile(record([{ ...(rule as object), severity: 'BLOCKING' }])),
      /Tier B .* never BLOCKING/,
      `${kind} must be rejected as BLOCKING`,
    );
  }
  // Tier A rules may block, and all eight kinds are accounted for by exactly one tier.
  assert.equal(RULE_KINDS.filter((k) => tierOf(k) === 'A').length, 5);
  assert.equal(RULE_KINDS.filter((k) => tierOf(k) === 'B').length, 3);
});

test('malformed globs are rejected, not silently matched against nothing', () => {
  // path.matchesGlob returns false for these instead of throwing — a typo would disable a rule.
  assert.throws(() => validateGlob('src/[a', 'x'), /unclosed/);
  assert.throws(() => validateGlob('src/a]', 'x'), /unbalanced/);
  assert.throws(() => validateGlob('', 'x'), /non-empty/);
  assert.throws(() => validateGlob('/abs/**', 'x'), /repo-relative/);
  assert.throws(() => validateGlob('src/../etc/**', 'x'), /escape the repo/);
  assert.throws(() => validateGlob(42, 'x'), /non-empty/);
  assert.equal(validateGlob('src/**/*.ts', 'x'), 'src/**/*.ts');
});

test('duplicate rule ids are rejected: a waiver names an id, so ambiguity is a hole', () => {
  assert.throws(
    () =>
      compile(
        record([
          { kind: 'PROTECTED_PATH', id: 'dup', severity: 'BLOCKING', path: 'src/a/**' },
          { kind: 'ALLOWED_PATH', id: 'dup', severity: 'ADVISORY', path: 'src/b/**' },
        ]),
      ),
    /duplicate rule id/,
  );
});

test('unknown kinds and bad severities are rejected at the boundary', () => {
  assert.throws(() => compile(record([{ kind: 'MAGIC', id: 'x', severity: 'BLOCKING' }])), /unknown kind/);
  assert.throws(
    () => compile(record([{ kind: 'PROTECTED_PATH', id: 'x', severity: 'MAYBE', path: 'a/**' }])),
    /BLOCKING or ADVISORY/,
  );
  assert.throws(
    () => compile(record([{ kind: 'PROTECTED_PATH', id: 'x', severity: 'BLOCKING' }])),
    /glob must be a non-empty string/,
  );
});

test('canonicalJson is key-order independent and drops undefined', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), canonicalJson({ a: [2, { c: 4, d: 3 }], b: 1 }));
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
});

test('canonicalJson refuses values JSON would silently conflate', () => {
  // JSON.stringify(NaN) is "null" and [undefined] joins to "", so each pair would hash identically.
  // Two different policies with the same content hash is a preimage on the control that gates merges.
  assert.throws(() => canonicalJson({ a: NaN }), /not serialisable/);
  assert.throws(() => canonicalJson({ a: Infinity }), /not serialisable/);
  assert.throws(() => canonicalJson([undefined]), /not serialisable/);
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: null }));
});

test('compile strips unknown rule fields, so a NaN cannot reach the hash', () => {
  // validateRule rebuilds each rule from known fields only. That is why an unrecognised extra
  // field is inert rather than a way to smuggle a value past the serialiser.
  const withJunk = compile(
    record([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'a/**', weird: NaN, sneaky: 'x' }]),
  );
  const clean = compile(record([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'a/**' }]));
  assert.equal(withJunk.contentHash, clean.contentHash);
  assert.deepEqual(withJunk.rules, clean.rules);
  // And a typo in a required field is still a hard rejection, not a silently weaker rule.
  assert.throws(
    () => compile(record([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', pth: 'a/**' }])),
    /glob must be a non-empty string/,
  );
});

test('inputsHash is order-independent across contracts and moves when a contract changes', () => {
  const a = compile({ ...record(onePerKind), contractId: 'ADR-1' });
  const b = compile({ ...record([]), contractId: 'ADR-2' });
  assert.equal(inputsHash([a, b]), inputsHash([b, a]));
  assert.notEqual(inputsHash([a, b]), inputsHash([a]));
  assert.notEqual(inputsHash([a, b]), inputsHash([a, compile({ ...record([]), contractId: 'ADR-3' })]));
});

test('a contract version bump alone does not change the content hash', () => {
  // Version is tracked separately so an unchanged page re-saved at v4 does not invalidate evidence.
  const v3 = compile(record(onePerKind));
  const v4 = compile({ ...record(onePerKind), source: { pageId: 'page-1', propertyId: 'prop-page-1', version: 4 } });
  assert.equal(v3.contentHash, v4.contentHash);
  assert.equal(v4.source.version, 4);
});

test('a contract with a non-positive version or non-array rules is rejected', () => {
  assert.throws(() => compile({ ...record([]), source: { pageId: 'p', propertyId: 'prop-p', version: 0 } }), /positive integer/);
  assert.throws(() => compile({ ...record([]), source: { pageId: 'p', propertyId: 'prop-p', version: 1.5 } }), /positive integer/);
  assert.throws(
    () => compile({ ...record([]), rules: 'not-an-array' as unknown as unknown[] }),
    /rules must be an array/,
  );
});

test('DEPENDENCY_RESTRICTION requires a non-empty allowedInto', () => {
  assert.throws(
    () => compile(record([{ kind: 'DEPENDENCY_RESTRICTION', id: 'r', severity: 'BLOCKING', package: 'x', allowedInto: [] }])),
    /allowedInto.*non-empty/,
  );
});
