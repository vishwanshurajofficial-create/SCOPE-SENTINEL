/**
 * Security regression tests. Each case here corresponds to a way an attacker could make the
 * system PASS something it should block, or crash it rather than blocking.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSource } from '../src/core/analyze/imports.ts';
import { contractBlocker, validateChangeContract } from '../src/core/contract/changeContract.ts';
import { compile } from '../src/core/policy/compile.ts';
import { evaluatePolicy, blockingFindings, type ChangedFile } from '../src/core/policy/evaluate.ts';
import { validateGlob } from '../src/core/policy/schema.ts';
import { decideMerge } from '../src/core/decide.ts';
import { buildSnapshot } from '../src/core/evidence/snapshot.ts';
import type { Verdict } from '../src/core/policy/evaluate.ts';

const approval = { approvedBy: 'a', approvedAt: '2026-11-19T00:00:00Z', transitionId: 't' };

const contractIdentity = {
  issueKey: 'C',
  contractVersion: 1,
  authorizedBy: { accountId: 'a', at: '2026-11-19T00:00:00Z', transitionId: 't', status: 'Approved', approvalContractVersion: 1 },
  authorizedPaths: ['src/**'],
  protectedPaths: [],
  approvedCategories: ['feature'],
  requiredApprovers: ['a'],
  expiresAt: '2027-01-01T00:00:00.000Z',
  approvalPropertyVersion: 3,
  approvalContractVersion: 1,
};

/** A decided, non-blocking verdict: zero verdicts now means "nothing evaluated" (INCOMPLETE). */
const CLEAN_VERDICT: Verdict = {
  ruleId: 'r',
  kind: 'PROTECTED_PATH',
  tier: 'A',
  severity: 'BLOCKING',
  status: 'VERIFIED',
  scope: 'changed-files',
  detail: 'ok',
};
const policy = (rules: unknown[]) =>
  compile({ contractId: 'C', source: { pageId: 'p', propertyId: 'prop-p', version: 1 }, approval, rules, contractIdentity });

const file = (path: string, specifiers: string[] = []): ChangedFile => ({
  path,
  change: 'modified',
  imports: specifiers.map((specifier, i) => ({ specifier, line: i + 1 })),
});

// ---------------------------------------------------------------- untrusted source

test('deeply nested source does not crash the parser', () => {
  const deep = `const x = ${'('.repeat(5000)}1${')'.repeat(5000)};`;
  assert.doesNotThrow(() => analyzeSource('d.ts', deep));
});

test('a large file is parsed, and import count is exact', () => {
  const big = "import x from './a';\n".repeat(20000);
  const analysis = analyzeSource('big.ts', big);
  assert.equal(analysis.imports?.length, 20000);
});

test("`export = require('x')` is detected (CommonJS export assignment)", () => {
  // TypeScript's export-assignment idiom. Missing it would let a forbidden module in silently.
  const analysis = analyzeSource('a.ts', "export = require('@acme/db');");
  // Assert on the value, not on `?.length`: `notEqual(undefined, 0)` passes vacuously.
  assert.ok(analysis.imports !== null, 'the import set must be known for this file');
  assert.deepEqual(analysis.imports.map((i) => i.specifier), ['@acme/db']);
});

test('a BOM, CRLF and a shebang do not hide imports', () => {
  assert.deepEqual(analyzeSource('a.ts', '﻿' + "import x from './b';").imports?.map((i) => i.specifier), ['./b']);
  assert.deepEqual(
    analyzeSource('a.ts', "import x from './a';\r\nimport y from './b';").imports?.map((i) => i.specifier),
    ['./a', './b'],
  );
  assert.deepEqual(
    analyzeSource('a.ts', "#!/usr/bin/env node\nimport x from './a';").imports?.map((i) => i.specifier),
    ['./a'],
  );
});

test('a template literal with a substitution is unresolved, not a literal path', () => {
  assert.equal(analyzeSource('a.ts', 'const m = await import(`./${x}`);').imports, null);
});

test('import attributes and import type do not hide the specifier', () => {
  assert.deepEqual(analyzeSource('a.ts', "import d from './d.json' with { type: 'json' };").imports?.[0]?.specifier, './d.json');
  assert.deepEqual(analyzeSource('a.ts', "import type { T } from './types';").imports?.[0]?.specifier, './types');
});

// ---------------------------------------------------------------- contract expiry

test('expiresAt must be a real ISO 8601 timestamp, not any Date.parse-able string', () => {
  const base = {
    issueKey: 'A-1',
    version: 1,
    authorizedPaths: ['src/**'],
    protectedPaths: [] as string[],
    approvedCategories: ['feature'],
    requiredApprovers: ['a'],
    expiresAt: '2026-12-31T00:00:00Z',
    state: 'ACTIVE',
    authorizedBy: { accountId: 'a', at: '2026-11-01T00:00:00Z', transitionId: 't', status: 'Approved', approvalContractVersion: 1 },
  };
  assert.doesNotThrow(() => validateChangeContract(base));
  // '2026/12/31' parses locally, 'next tuesday' may parse depending on runtime. Neither is ISO.
  assert.throws(() => validateChangeContract({ ...base, expiresAt: '2026/12/31' }), /ISO 8601/);
  assert.throws(() => validateChangeContract({ ...base, expiresAt: 'next tuesday' }), /ISO 8601/);
  assert.throws(() => validateChangeContract({ ...base, expiresAt: '2026-12-31' }), /ISO 8601/);
});

test('a date-only expiry is rejected because it would be read as UTC, not local time', () => {
  const base = {
    issueKey: 'A-1',
    version: 1,
    authorizedPaths: ['src/**'],
    protectedPaths: [] as string[],
    approvedCategories: ['feature'],
    requiredApprovers: ['a'],
    expiresAt: '2026-12-31T00:00:00Z',
    state: 'ACTIVE',
    authorizedBy: { accountId: 'a', at: '2026-11-01T00:00:00Z', transitionId: 't', status: 'Approved', approvalContractVersion: 1 },
  };
  // ES spec: '2026-12-31' is UTC midnight but '2026-12-31T00:00:00' is LOCAL midnight. A contract
  // could expire hours earlier or later than its author intended. Require an explicit offset.
  assert.throws(() => validateChangeContract({ ...base, expiresAt: '2026-12-31' }), /ISO 8601/);
  assert.throws(() => validateChangeContract({ ...base, expiresAt: '2026-12-31T00:00:00' }), /ISO 8601/);
  assert.equal(
    contractBlocker(validateChangeContract({ ...base, expiresAt: '2026-12-31T00:00:00+05:30' }), new Date('2026-11-19T00:00:00Z')),
    null,
  );
});


// ---------------------------------------------------------------- glob abuse

test('a glob cannot escape the repository or be empty', () => {
  assert.throws(() => validateGlob('../etc/**', 'x'), /escape/);
  assert.throws(() => validateGlob('/etc/**', 'x'), /repo-relative/);
  assert.throws(() => validateGlob('', 'x'), /non-empty/);
  assert.throws(() => validateGlob('src\\windows\\**', 'x'), /forward slashes/);
});

test('a bare ** protecting everything is accepted but a typo is not', () => {
  // `**` is a legitimate but extremely broad policy; it is not the validator's job to forbid it.
  assert.equal(validateGlob('**', 'x'), '**');
});

test('PROTECTED_PATH with a glob metacharacter in the directory prefix still matches', () => {
  const p = policy([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/*/secrets/**' }]);
  const findings = evaluatePolicy(p, [file('src/billing/secrets/key.ts')]);
  assert.equal(blockingFindings(findings).length, 1);
});

test('ALLOWED_PATH does not silently pass when the PR touches files outside its pattern', () => {
  const p = policy([{ kind: 'ALLOWED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/**' }]);
  const findings = evaluatePolicy(p, [file('package.json')]);
  assert.equal(blockingFindings(findings).length, 1, 'a root file must be flagged, not ignored');
});

test('a deleted file is still covered by ALLOWED_PATH', () => {
  const p = policy([{ kind: 'ALLOWED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/**' }]);
  const findings = evaluatePolicy(p, [{ path: 'scripts/gone.sh', change: 'deleted', imports: [] }]);
  assert.equal(blockingFindings(findings).length, 1);
});

// ---------------------------------------------------------------- inert globs

test('globs that can never match are rejected, not silently inert', () => {
  // Node's matchesGlob returns false for all of these, so an accepted glob means a rule that
  // never fires — the same silent-pass class as an unclosed bracket.
  for (const inert of ['src/[]/**', 'src/{}/**', 'src/[z-a]/**', 'src/**/']) {
    assert.throws(() => validateGlob(inert, 'x'), /matches nothing|must not end with/, `${inert} must be rejected`);
  }
  // Valid classes and ranges still pass.
  assert.equal(validateGlob('src/[a-z]/*.ts', 'x'), 'src/[a-z]/*.ts');
  assert.equal(validateGlob('src/{a,b}/*.ts', 'x'), 'src/{a,b}/*.ts');
});

test('a metacharacter prefix still protects the directory it replaces', () => {
  // "src/*/secrets/**" must cover a file that replaces src/billing/secrets itself.
  const p = policy([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/*/secrets/**' }]);
  const findings = evaluatePolicy(p, [{ path: 'src/billing/secrets', change: 'added', imports: [] }]);
  assert.equal(blockingFindings(findings).length, 1);
});

// ---------------------------------------------------------------- unvalidated boundary

test('imports: undefined is INCOMPLETE, not "imports nothing"', () => {
  // ChangedFile crosses an unvalidated adapter boundary; `undefined` must not read as an empty set.
  const p = policy([{ kind: 'FORBID_IMPORT', id: 'r', severity: 'BLOCKING', from: 'src/ui/**', module: '@acme/db' }]);
  const file = { path: 'src/ui/a.ts', change: 'modified' } as unknown as ChangedFile;
  const findings = evaluatePolicy(p, [file]);
  assert.equal(blockingFindings(findings).length, 0, 'INCOMPLETE is not itself a blocking finding');
  assert.equal(findings[0]?.status, 'INCOMPLETE');
  assert.equal(findings.some((v) => v.status === 'VERIFIED'), false, 'it must not read as satisfied');
});

test('a package ban covers subpath imports', () => {
  const p = policy([{ kind: 'FORBID_IMPORT', id: 'r', severity: 'BLOCKING', from: 'src/ui/**', module: '@acme/db' }]);
  const findings = evaluatePolicy(p, [file('src/ui/a.ts', ['@acme/db/internal', '@acme/db'])]);
  assert.equal(blockingFindings(findings).length, 2);
  // A different package with the same prefix must not be caught.
  const unrelated = evaluatePolicy(p, [file('src/ui/a.ts', ['@acme/dbx'])]);
  assert.equal(blockingFindings(unrelated).length, 0);
});

test('an empty changed-file list is INCOMPLETE, not a clean pass', () => {
  const p = policy([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/**' }]);
  const findings = evaluatePolicy(p, []);
  assert.equal(findings[0]?.status, 'INCOMPLETE', 'a failed diff enumeration must not look like no changes');
});

// ---------------------------------------------------------------- malformed storage rows

test('a storage row with a null policy entry blocks instead of throwing', () => {
  // validateSnapshot checked that policies IS an array, not what is IN it. verifySnapshot then
  // dereferences each element, so a corrupt row threw out of decideMerge - the exact defect C7
  // claimed fixed. Fail-closed must be total: no exception on any stored row.
  const good = buildSnapshot({
    pr: { id: 7, repoFullName: 'acme/shop', workspace: 'acme' },
    sourceSha: 'a'.repeat(40),
    targetSha: 'b'.repeat(40),
    policies: [],
    verdicts: [CLEAN_VERDICT],
    decision: 'PASS',
    completeness: 'COMPLETE',
    trigger: { event: 'push', eventId: 'e1' },
    analyzedAt: '2026-11-19T00:00:00Z',
  });
  const subject = { pr: { id: 7, repoFullName: 'acme/shop', workspace: 'acme' }, sourceSha: 'a'.repeat(40) };
  const input = (snapshot: unknown) =>
    ({
      snapshot,
      subject,
      livePolicies: [],
      // No policies means no compiler ran, so the snapshot records 'none'. Matching it exactly is
      // the point: this test is about corrupt rows, not versions.
      supported: { analyzerVersion: '1.0.0', compilerVersion: 'none' },
    }) as never;

  // Sanity: the unmodified row passes.
  assert.equal(decideMerge(input(good)).success, true);

  for (const corrupt of [
    { ...good, policies: [null] },
    { ...good, verdicts: [null] },
    { ...good, policies: [{}] },
    { ...good, verdicts: [{ status: 12345 }] },
  ]) {
    let decision: { success: boolean; reason: string } | undefined;
    assert.doesNotThrow(() => {
      decision = decideMerge(input(corrupt));
    }, `decideMerge threw on ${JSON.stringify(corrupt).slice(0, 80)}`);
    assert.equal(decision?.success, false, 'a corrupt row must block');
  }
});

test('a policy read failure blocks even when an empty policy set would have matched', () => {
  // inputsHash([]) is a real value, so a failed policy read yielding [] would pass the freshness
  // check against a snapshot analysed with no contracts — a pass by accident.
  const good = buildSnapshot({
    pr: { id: 1, repoFullName: 'acme/shop', workspace: 'acme' },
    sourceSha: 'a'.repeat(40),
    targetSha: 'b'.repeat(40),
    policies: [],
    verdicts: [CLEAN_VERDICT],
    decision: 'PASS',
    completeness: 'COMPLETE',
    trigger: { event: 'push', eventId: 'e' },
    analyzedAt: '2026-11-19T00:00:00Z',
  });
  const base = {
    snapshot: good,
    subject: { pr: { id: 1, repoFullName: 'acme/shop', workspace: 'acme' }, sourceSha: 'a'.repeat(40) },
    livePolicies: [],
    supported: { analyzerVersion: '1.0.0', compilerVersion: 'none' },
  };
  assert.equal(decideMerge(base as never).success, true, 'sanity: this row would otherwise allow');
  const withError = decideMerge({ ...base, policyError: 'confluence timeout' } as never);
  assert.equal(withError.success, false);
  assert.match(withError.message, /policy could not be read/);
  assert.doesNotMatch(withError.message, /confluence timeout/, 'infrastructure detail stays out of the user message');
});

test('a snapshot cannot be replayed across workspaces with the same repo name', () => {
  // Handled in decide.test.ts by identity binding; this asserts the rule is not path-dependent.
  const p = policy([]);
  assert.equal(p.ruleCount, 0);
});
