import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compile, type ContractRecord } from '../src/core/policy/compile.ts';
import { blockingFindings, isComplete, evaluatePolicy, type ChangedFile } from '../src/core/policy/evaluate.ts';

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

function policy(rules: unknown[]) {
  const record: ContractRecord = {
    contractId: 'ADR-0001',
    source: { pageId: 'page-1', propertyId: 'prop-page-1', version: 1 },
    approval,
    rules,
    contractIdentity,
  };
  return compile(record);
}

const file = (path: string, specifiers: string[] = [], extra: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  change: 'modified',
  imports: specifiers.map((specifier, i) => ({ specifier, line: i + 1 })),
  ...extra,
});

test('AC1.2 hash is identical in a separate process', () => {
  // A same-process assertion cannot prove this: module-level state would hide a divergence.
  const script = `
    import { compile, sha256 } from ${JSON.stringify(fileURLToPath(new URL('../src/core/policy/compile.ts', import.meta.url)))};
    const p = compile({ contractId: 'ADR-0001', source: { pageId: 'page-1', version: 1 },
      approval: { approvedBy: 'acct-1', approvedAt: '2026-11-19T00:00:00Z', transitionId: 't-1' },
      contractIdentity: {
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
      },
      rules: [{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/a/**' }] });
    process.stdout.write(p.contentHash);
  `;
  const fromChild = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  });
  const here = policy([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/a/**' }]);
  assert.equal(fromChild, here.contentHash);
  assert.equal(here.contentHash.length, 64);
});

test('PROTECTED_PATH blocks a modified file and reports deletion as UNRESOLVED', () => {
  const p = policy([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/billing/**' }]);
  const modified = evaluatePolicy(p, [file('src/billing/limits.ts')]);
  assert.equal(blockingFindings(modified).length, 1);
  assert.equal(modified[0]?.status, 'VIOLATION');

  const deleted = evaluatePolicy(p, [{ path: 'src/billing/limits.ts', change: 'deleted', imports: [] }]);
  assert.equal(deleted[0]?.status, 'UNRESOLVED');
  assert.equal(blockingFindings(deleted).length, 1, 'a deletion it cannot verify must still block');
  assert.equal(isComplete(deleted), false);
});

test('non-violation fixture: untouched areas produce no findings at all', () => {
  const p = policy([
    { kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/billing/**' },
    { kind: 'FORBID_IMPORT', id: 'r2', severity: 'BLOCKING', from: 'src/ui/**', module: '@acme/db' },
  ]);
  assert.deepEqual(evaluatePolicy(p, [file('src/ui/button.ts', ['./theme'])]), []);
  // No verdicts is "nothing evaluated", which is incomplete, not clean.
  assert.equal(isComplete([]), false);
});

test('PROTECTED_PATH dir/** also catches the directory path itself', () => {
  // Deleting the directory and adding a file with its name must not slip past the glob.
  const p = policy([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/billing/**' }]);
  const findings = evaluatePolicy(p, [{ path: 'src/billing', change: 'added', imports: [] }]);
  assert.equal(blockingFindings(findings).length, 1);
});

test('FORBID_IMPORT blocks with file and line', () => {
  const p = policy([{ kind: 'FORBID_IMPORT', id: 'r', severity: 'BLOCKING', from: 'src/ui/**', module: '@acme/db' }]);
  const findings = evaluatePolicy(p, [file('src/ui/cart.ts', ['./theme', '@acme/db'])]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.line, 2);
  assert.equal(findings[0]?.path, 'src/ui/cart.ts');
  assert.equal(blockingFindings(findings).length, 1);
});

test('AC2.3-style: unresolved imports make an import rule INCOMPLETE, never VERIFIED', () => {
  const p = policy([{ kind: 'FORBID_IMPORT', id: 'r', severity: 'BLOCKING', from: 'src/ui/**', module: '@acme/db' }]);
  const findings = evaluatePolicy(p, [{ path: 'src/ui/x.ts', change: 'modified', imports: null }]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.status, 'INCOMPLETE');
  assert.equal(isComplete(findings), false);
  // INCOMPLETE is not itself a blocking finding; the decision layer blocks on incompleteness.
  assert.equal(blockingFindings(findings).length, 0);
});

test('a rule scoped to a directory is unaffected by unrelated files in the same PR', () => {
  // Applicability is per-kind: an unscoped fallback made every rule INCOMPLETE on any PR
  // that happened to contain one file with unresolved imports.
  const p = policy([
    { kind: 'FORBID_IMPORT', id: 'r', severity: 'BLOCKING', from: 'src/ui/**', module: '@acme/db' },
    { kind: 'API_CONTRACT_LOCK', id: 'r2', severity: 'BLOCKING', path: 'openapi.json', contractHash: 'abc' },
  ]);
  const findings = evaluatePolicy(p, [
    file('src/ui/button.ts', ['@acme/db']),
    { path: 'scripts/tool.mjs', change: 'modified', imports: null },
  ]);
  assert.deepEqual(
    findings.map((f) => `${f.ruleId}:${f.status}`),
    ['r:VIOLATION'],
    'the unrelated unresolved file must not make r2 INCOMPLETE',
  );
});

test('ALLOWED_PATH flags every file outside the set', () => {
  const p = policy([{ kind: 'ALLOWED_PATH', id: 'r', severity: 'BLOCKING', path: 'src/billing/*.json' }]);
  const findings = evaluatePolicy(p, [
    file('src/billing/rates.json'),
    file('src/billing/deep/rates.json'),
    file('src/other.ts'),
  ]);
  assert.deepEqual(findings.map((f) => f.path), ['src/billing/deep/rates.json', 'src/other.ts']);
});

test('DEPENDENCY_RESTRICTION allows listed locations and flags the rest', () => {
  const p = policy([
    {
      kind: 'DEPENDENCY_RESTRICTION',
      id: 'r',
      severity: 'BLOCKING',
      package: 'lodash',
      allowedInto: ['src/**'],
    },
  ]);
  assert.deepEqual(evaluatePolicy(p, [file('src/a.ts', ['lodash'])]), []);
  const findings = evaluatePolicy(p, [file('scripts/build.mjs', ['lodash'])]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.status, 'VIOLATION');
});

test('API_CONTRACT_LOCK verifies a matching hash and blocks a changed one', () => {
  const p = policy([{ kind: 'API_CONTRACT_LOCK', id: 'r', severity: 'BLOCKING', path: 'openapi.json', contractHash: 'abc' }]);
  assert.equal(evaluatePolicy(p, [file('openapi.json', [], { contentHash: 'abc' })])[0]?.status, 'VERIFIED');
  const changed = evaluatePolicy(p, [file('openapi.json', [], { contentHash: 'def' })]);
  assert.equal(changed[0]?.status, 'VIOLATION');
  const unknown = evaluatePolicy(p, [file('openapi.json')]);
  assert.equal(unknown[0]?.status, 'INCOMPLETE');
});

test('Tier B declarations are never evaluated and can never block', () => {
  const p = policy([
    { kind: 'REQUIRE_IMPORT', id: 'b1', severity: 'ADVISORY', from: 'src/**', module: './audit' },
    { kind: 'REQUIRED_AUDIT_CALL', id: 'b2', severity: 'ADVISORY', from: 'src/**', callee: 'audit' },
    { kind: 'APPROVAL_REQUIRED', id: 'b3', severity: 'ADVISORY', path: 'src/**', approverGroup: 'arch' },
  ]);
  // Even with a file that imports nothing at all, a Tier B rule yields no verdict.
  const findings = evaluatePolicy(p, [file('src/x.ts', [])]);
  assert.deepEqual(findings, []);
  assert.equal(p.tierBCount, 3);
});

test('ADVISORY findings are reported but never block', () => {
  const p = policy([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'ADVISORY', path: 'src/billing/**' }]);
  const findings = evaluatePolicy(p, [file('src/billing/x.ts')]);
  assert.equal(findings[0]?.status, 'VIOLATION');
  assert.equal(blockingFindings(findings).length, 0);
});

test('verdicts always carry a scope tag (no verdict constructible without one)', () => {
  const p = policy([{ kind: 'PROTECTED_PATH', id: 'r', severity: 'BLOCKING', path: '**' }]);
  for (const v of evaluatePolicy(p, [file('a.ts')])) assert.equal(v.scope, 'changed-files');
});
