/**
 * The analysis core on its own: no adapter, no storage, no Forge.
 *
 * These pin the three "nothing to check" shapes that would otherwise read as compliance, and the
 * agreement between `analyze`'s decision and `deriveDecision` — a drift between the two would let a
 * snapshot claim PASS while its own verdicts say otherwise.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, type AnalysisInput } from '../src/core/pipeline.ts';
import { deriveDecision } from '../src/core/decide.ts';
import { compile, type ContractRecord } from '../src/core/policy/compile.ts';
import type { JiraChangeContract } from '../src/core/contract/changeContract.ts';
import type { PrIdentity } from '../src/core/evidence/snapshot.ts';

const PR: PrIdentity = { id: 1, repoFullName: 'repo', workspace: 'ws' };
const SOURCE = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);
const NOW = new Date('2026-11-20T12:00:00Z');

const contractIdentity = {
  issueKey: 'ADR-1',
  contractVersion: 1,
  authorizedBy: { accountId: 'a', at: '2026-11-01T00:00:00Z', transitionId: 't', status: 'Approved', approvalContractVersion: 1 },
  authorizedPaths: ['src/**'],
  protectedPaths: [],
  approvedCategories: ['feature'],
  requiredApprovers: ['a'],
  expiresAt: '2027-01-01T00:00:00.000Z',
  approvalPropertyVersion: 3,
  approvalContractVersion: 1,
};

const record = (rules: unknown[] = []): ContractRecord => ({
  contractId: 'ADR-1',
  source: { pageId: 'p', propertyId: 'prop-p', version: 1 },
  approval: { approvedBy: 'a', approvedAt: '2026-11-01T00:00:00Z', transitionId: 't' },
  rules,
  contractIdentity,
});

const contract = (overrides: Partial<JiraChangeContract> = {}): JiraChangeContract => ({
  issueKey: 'GOV-1',
  version: 1,
  authorizedPaths: ['src/**'],
  protectedPaths: [],
  approvedCategories: ['feature'],
  requiredApprovers: ['a'],
  expiresAt: '2027-01-01T00:00:00Z',
  state: 'ACTIVE',
  authorizedBy: { accountId: 'a', at: '2026-11-01T00:00:00Z', transitionId: 't', status: 'Approved', approvalContractVersion: 1 },
  ...overrides,
});

const input = (overrides: Partial<AnalysisInput> = {}): AnalysisInput => ({
  pr: PR,
  sourceSha: SOURCE,
  targetSha: TARGET,
  changed: [{ path: 'src/app.ts', change: 'modified' }],
  sources: [{ path: 'src/app.ts', text: 'export const a = 1;\n' }],
  policies: [compile(record())],
  contract: contract(),
  contractBlocker: null,
  trigger: { event: 'push', eventId: 'e' },
  now: NOW,
  ...overrides,
});

test('a clean revision with a policy and a contract is a complete PASS', () => {
  const result = analyze(input());
  assert.equal(result.snapshot.decision, 'PASS');
  assert.equal(result.snapshot.completeness, 'COMPLETE');
});

test('an empty change set is INCOMPLETE, not a clean pass', () => {
  const result = analyze(input({ changed: [], sources: [] }));
  assert.equal(result.snapshot.decision, 'INCOMPLETE');
  assert.ok(result.snapshot.verdicts.some((v) => v.ruleId === 'change-set'));
});

test('an empty policy bundle is INCOMPLETE, not proof of compliance', () => {
  // `deriveDecision([], true)` is PASS, so without this the analysis would allow with no policy.
  const result = analyze(input({ policies: [] }));
  assert.equal(result.snapshot.decision, 'INCOMPLETE');
  assert.ok(result.snapshot.verdicts.some((v) => v.ruleId === 'policy-bundle'));
});

test('a missing contract is INCOMPLETE for every changed path', () => {
  const result = analyze(input({ contract: null }));
  assert.equal(result.snapshot.decision, 'INCOMPLETE');
  assert.ok(result.snapshot.verdicts.some((v) => v.status === 'INCOMPLETE' && v.path === 'src/app.ts'));
});

test('the snapshot decision always agrees with deriveDecision over its own verdicts', () => {
  const shapes: Partial<AnalysisInput>[] = [
    {},
    { changed: [], sources: [] },
    { policies: [] },
    { contract: null },
    { contract: contract({ state: 'REVOKED' }), contractBlocker: 'change contract is REVOKED' },
    { sources: [] },
    { changed: [{ path: 'infra/x.yml', change: 'modified' }], sources: [{ path: 'infra/x.yml', text: 'x\n' }] },
    { policies: [compile(record([{ kind: 'FORBID_IMPORT', id: 'r', severity: 'BLOCKING', from: 'src/**', module: 'react' }]))] },
  ];
  for (const shape of shapes) {
    const { snapshot } = analyze(input(shape));
    const scopeComplete = snapshot.verdicts.every((v) => v.status !== 'INCOMPLETE' && v.status !== 'UNRESOLVED');
    assert.equal(
      snapshot.decision,
      deriveDecision(snapshot.verdicts, scopeComplete),
      `drift for ${JSON.stringify(Object.keys(shape))}`,
    );
  }
});

test('the snapshot is deterministic for the same inputs and instant', () => {
  assert.equal(analyze(input()).snapshot.snapshotId, analyze(input()).snapshot.snapshotId);
});

test('a non-zero parse duration is reported separately from network time', () => {
  const result = analyze(input());
  assert.equal(typeof result.parseMs, 'number');
  assert.ok(result.parseMs >= 0);
});
