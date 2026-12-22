/**
 * Frontend governance contract — pure-model behaviour used by both screens.
 *
 * governanceModel.ts has no React, DOM or bridge imports, so the UI's
 * interpretation layer can be pinned from Node's test runner:
 *     node --test test/frontendGovernance.test.ts
 *
 * What this protects:
 *   - only resolver-returned fields are shown; approval reads never gain
 *     pageVersion/counts/expiry values that getApprovalStatus does not populate;
 *   - policy readiness and approval status stay separate signals, and neither
 *     is translated into an enforcement/merge decision;
 *   - privileged actions stay requestable only when the UX preconditions hold,
 *     while success is declared only when the backend returns the exact state
 *     the action is meant to produce;
 *   - every failure path keeps the raw backend state and detail visible.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  allowlistWriteConfirmed,
  approvalSignal,
  approvalVerificationCopy,
  approverProbeVerdict,
  backendApprovalEvidence,
  classifyPrivilegedOutcome,
  describeError,
  mappingFrom,
  mappingSaveBlockReason,
  normalizeMappingDraft,
  policyReadinessLabel,
  privilegedBlockReason,
  repositoryLabel,
  repositoryTitle,
  saveConfirmed,
  setupPhase,
  toneForState,
  type ApproverProbe,
  type Mapping,
  type MappingSaveGateInput,
  type PrivilegedGateInput,
  type ReadinessSnapshot,
  type RepositoryIdentity,
  type SetupGateInput,
} from '../static/scope-sentinel-ui/src/governanceModel';

const MAPPING: Mapping = { issueKey: 'SS-42', pageId: '884129' };
const OTHER_MAPPING: Mapping = { issueKey: 'SS-99', pageId: '771001' };
const REPOSITORY: RepositoryIdentity = {
  workspaceUuid: '12345678-1111-2222-3333-444455556666',
  repositoryUuid: 'abcdef01-7777-8888-9999-000011112222',
};

const APPROVED_APPROVAL: ReadinessSnapshot = {
  state: 'APPROVED',
  mapping: MAPPING,
  policy: { approvalStatus: { status: 'APPROVED' } },
};

function ready(overrides: Partial<ReadinessSnapshot> = {}): ReadinessSnapshot {
  return { state: 'READY', mapping: MAPPING, ...overrides };
}

function gate(overrides: Partial<PrivilegedGateInput> = {}): PrivilegedGateInput {
  return {
    mode: 'FORGE_HOSTED',
    config: ready(),
    approval: APPROVED_APPROVAL,
    error: null,
    loading: false,
    ...overrides,
  };
}

test('mappingFrom prefers the configuration mapping, falls back to approval, and rejects partial mappings', () => {
  assert.deepEqual(mappingFrom(ready(), ready({ mapping: OTHER_MAPPING })), MAPPING);
  assert.deepEqual(mappingFrom({ state: 'READY' }, ready({ mapping: OTHER_MAPPING })), OTHER_MAPPING);
  assert.deepEqual(mappingFrom(ready({ mapping: null }), ready({ mapping: OTHER_MAPPING })), OTHER_MAPPING);
  assert.equal(mappingFrom(null, null), null);
  assert.equal(mappingFrom(null, undefined), null);
  assert.equal(mappingFrom(ready({ mapping: null }), { state: 'READY' }), null);

  // A malformed/partial backend mapping must not become an approval target.
  const missingPage = {
    state: 'READY',
    mapping: { issueKey: 'SS-42' },
  } as unknown as ReadinessSnapshot;
  const missingIssue = {
    state: 'READY',
    mapping: { pageId: '884129' },
  } as unknown as ReadinessSnapshot;
  assert.equal(mappingFrom(missingPage, null), null);
  assert.equal(mappingFrom(missingIssue, null), null);
  assert.equal(mappingFrom({ state: 'READY', mapping: { issueKey: '', pageId: '884129' } }, null), null);
});

test('repository labels come only from resolver-echoed UUIDs, never invented names', () => {
  const readiness = ready({ repository: REPOSITORY });
  assert.equal(
    repositoryLabel(readiness),
    'workspace 12345678… / repository abcdef01…',
  );
  assert.equal(
    repositoryTitle(readiness),
    `Workspace UUID: ${REPOSITORY.workspaceUuid} · Repository UUID: ${REPOSITORY.repositoryUuid}`,
  );
  assert.equal(repositoryLabel(null), null);
  assert.equal(repositoryLabel(ready()), null);
  assert.equal(repositoryLabel({ state: 'READY', repository: { workspaceUuid: '', repositoryUuid: 'abc' } }), null);
  assert.equal(repositoryLabel({ state: 'READY', repository: { workspaceUuid: 'abc', repositoryUuid: '' } }), null);
  assert.equal(repositoryTitle(undefined), undefined);
  assert.equal(repositoryTitle({ state: 'READY', repository: { workspaceUuid: '', repositoryUuid: 'abc' } }), undefined);
});

test('approval status and policy readiness remain separate signals', () => {
  assert.equal(approvalSignal(APPROVED_APPROVAL), 'APPROVED');
  assert.equal(approvalSignal({ state: 'APPROVED' }), 'APPROVED');
  assert.equal(approvalSignal({ state: 'READY', policy: { approvalStatus: { status: 'ABSENT' } } }), 'ABSENT');
  assert.equal(approvalSignal({ state: 'INCOMPLETE', policy: { approvalStatus: { status: 'REVOKED' } } }), 'REVOKED');
  assert.equal(approvalSignal(null), '—');
  assert.equal(approvalSignal(undefined), '—');

  assert.equal(policyReadinessLabel(ready(), null), 'READY');
  assert.equal(policyReadinessLabel({ state: 'INVALID' }, null), 'INVALID');
  assert.equal(policyReadinessLabel(ready(), { phase: 'running' }), 'READY');
  assert.equal(policyReadinessLabel(ready(), { phase: 'error' }), 'READY');
  assert.equal(policyReadinessLabel(ready(), { phase: 'result' }), 'READY');
  assert.equal(policyReadinessLabel(null, null), '—');

  // A completed verification result overrides configuration readiness, while
  // the approval record read is left exactly as the backend reported it.
  const failedVerification = {
    phase: 'result',
    readiness: { state: 'INVALID' },
  };
  assert.equal(policyReadinessLabel(ready(), failedVerification), 'INVALID');
  assert.equal(approvalSignal(APPROVED_APPROVAL), 'APPROVED');
});

test('toneForState maps backend states to visual tones and fails neutral on unknown values', () => {
  const cases: Array<[string, string]> = [
    ['READY', 'approved'],
    ['APPROVED', 'approved'],
    ['INVALID', 'blocked'],
    ['REVOKED', 'blocked'],
    ['POLICY_CHANGED', 'blocked'],
    ['AUTHORIZATION_DENIED', 'blocked'],
    ['CONFLICT', 'blocked'],
    ['CONFIGURED', 'pending'],
    ['NOT_CONFIGURED', 'incomplete'],
    ['INCOMPLETE', 'incomplete'],
    ['ABSENT', 'incomplete'],
    ['UNAVAILABLE', 'incomplete'],
    ['SOMETHING_NEW', 'incomplete'],
  ];
  for (const [state, expected] of cases) {
    assert.equal(toneForState(state), expected, `${state} should render as ${expected}`);
  }
  assert.equal(toneForState(null), 'incomplete');
  assert.equal(toneForState(undefined), 'incomplete');
  // READY (enforcement wording) is not a backend state the UI may invent, and
  // no state is mapped to an "approved merge" tone.
  assert.equal(toneForState('MERGE_ALLOWED'), 'incomplete');
});

test('approvalVerificationCopy describes the stored approval read without claiming verification', () => {
  const copies = [
    approvalVerificationCopy(null),
    approvalVerificationCopy(APPROVED_APPROVAL),
    approvalVerificationCopy({ state: 'REVOKED', policy: { approvalStatus: { status: 'REVOKED' } } }),
    approvalVerificationCopy({ state: 'POLICY_CHANGED', policy: { approvalStatus: { status: 'POLICY_CHANGED' } } }),
    approvalVerificationCopy({ state: 'ABSENT', policy: { approvalStatus: { status: 'ABSENT' } } }),
    approvalVerificationCopy({ state: 'NOT_CONFIGURED' }),
    approvalVerificationCopy({ state: 'INCOMPLETE', detail: 'Approval status is absent.' }),
    approvalVerificationCopy({ state: 'READY' }),
  ];
  assert.equal(copies[0], 'No approval status has been loaded.');
  assert.equal(copies[1], 'Backend reports an active approval record.');
  assert.equal(copies[2], 'Backend reports the approval was revoked.');
  assert.equal(copies[3], 'Backend reports the policy changed since approval.');
  assert.equal(copies[4], 'Backend reports no approval record.');
  assert.equal(copies[5], 'No active approval record is stored for this repository.');
  assert.equal(copies[6], 'Approval status is absent.');
  assert.equal(copies[7], 'Backend has not reported an approval verification status.');
  for (const copy of copies) {
    assert.ok(!/\bverified\b/i.test(copy), `copy must not claim verification: "${copy}"`);
  }
});

test('backendApprovalEvidence omits values getApprovalStatus does not populate', () => {
  const approval: ReadinessSnapshot = {
    state: 'APPROVED',
    detail: 'Approval record found.',
    stage: 'approval',
    mapping: MAPPING,
    repository: REPOSITORY,
    policy: {
      contractId: 'SS-42',
      // These fields exist on PolicySnapshot but are not part of the approval
      // read. They must never leak into the evidence inspector.
      pageVersion: 7,
      ruleCount: 4,
      tierACount: 3,
      tierBCount: 2,
      expiresAt: '2026-01-01T00:00:00.000Z',
      approvalStatus: {
        status: 'APPROVED',
        approvalId: 'approval-17',
        approvalReference: 'approval-ref-17',
        approvedAt: '2025-12-01T10:00:00.000Z',
        policyDigest: 'sha256:abc123',
      },
    },
  };

  const rows = backendApprovalEvidence(approval);
  const labels = rows.map((row) => row.label);
  const rowMap = new Map(rows.map((row) => [row.label, row.value]));

  for (const label of [
    'Resolver state',
    'Backend detail',
    'Resolver stage',
    'Approval record status',
    'Approval ID',
    'Approval reference',
    'Approved at (backend)',
    'Policy digest (backend-reported)',
    'Policy identifier',
    'Issue key (mapping)',
    'Confluence page ID (mapping)',
    'Workspace UUID',
    'Repository UUID',
  ]) {
    assert.ok(labels.includes(label), `missing backend-attested row: ${label}`);
  }
  assert.equal(rowMap.get('Resolver state'), 'APPROVED');
  assert.equal(rowMap.get('Approval ID'), 'approval-17');
  assert.equal(rowMap.get('Approval reference'), 'approval-ref-17');
  assert.equal(rowMap.get('Policy digest (backend-reported)'), 'sha256:abc123');
  assert.equal(rowMap.get('Policy identifier'), 'SS-42');
  assert.equal(rowMap.get('Issue key (mapping)'), 'SS-42');
  assert.equal(rowMap.get('Confluence page ID (mapping)'), '884129');
  assert.equal(rowMap.get('Workspace UUID'), REPOSITORY.workspaceUuid);
  assert.equal(rowMap.get('Repository UUID'), REPOSITORY.repositoryUuid);

  const serialized = JSON.stringify(rows);
  assert.ok(!serialized.includes('2026-01-01T00:00:00.000Z'), 'expiry from an approval read must not be shown');
  for (const forbidden of ['"value":"7"', '"value":"4"', '"value":"3"', '"value":"2"']) {
    assert.ok(!serialized.includes(forbidden), `unpopulated policy field leaked: ${forbidden}`);
  }
  assert.ok(rows.every((row) => row.value.trim().length > 0), 'no empty placeholder rows');
  assert.ok(rows.every((row) => row.value !== '—'), 'no invented placeholder values');

  assert.deepEqual(backendApprovalEvidence(null), []);
  assert.deepEqual(backendApprovalEvidence({ state: 'NOT_CONFIGURED' }), [
    { label: 'Resolver state', value: 'NOT_CONFIGURED' },
  ]);
});

test('LOCAL_DEMO privileged actions open the simulated path regardless of backend state', () => {
  assert.equal(
    privilegedBlockReason({
      mode: 'LOCAL_DEMO',
      config: null,
      approval: null,
      error: 'No backend',
      loading: true,
      refreshing: true,
    }),
    null,
  );
  assert.equal(
    privilegedBlockReason({
      mode: 'LOCAL_DEMO',
      config: ready(),
      approval: APPROVED_APPROVAL,
      error: null,
      loading: false,
    }),
    null,
  );
});

test('HOST_UNAVAILABLE and UNKNOWN fail closed before any request', () => {
  const unavailable = privilegedBlockReason(gate({ mode: 'HOST_UNAVAILABLE' }));
  assert.ok(unavailable !== null);
  assert.match(unavailable, /unavailable/i);

  const unknown = privilegedBlockReason(gate({ mode: 'UNKNOWN' }));
  assert.ok(unknown !== null);
  assert.match(unknown, /unknown/i);
  assert.match(unknown, /fail/i);
});

test('FORGE_HOSTED gating requires settled, error-free, mapped configuration and approval', () => {
  assert.equal(privilegedBlockReason(gate()), null);

  for (const reason of [
    privilegedBlockReason(gate({ loading: true })),
    privilegedBlockReason(gate({ loading: false, refreshing: true })),
    privilegedBlockReason(gate({ error: 'Network failure' })),
    privilegedBlockReason(gate({ config: null })),
    privilegedBlockReason(gate({ approval: null })),
    privilegedBlockReason(gate({ config: { state: 'READY' }, approval: { state: 'APPROVED' } })),
    privilegedBlockReason(gate({ config: null, approval: null })),
  ]) {
    assert.ok(reason !== null);
  }

  // The mapping may come from the approval read alone.
  assert.equal(
    privilegedBlockReason(gate({ config: { state: 'READY' }, approval: APPROVED_APPROVAL })),
    null,
  );

  // This helper is a UX precondition only. A backend-reported authorization
  // denial does not disable the request in the client; the resolver remains
  // the authority and its denial is rendered as a non-success.
  assert.equal(
    privilegedBlockReason(
      gate({
        approval: { state: 'AUTHORIZATION_DENIED', mapping: MAPPING },
      }),
    ),
    null,
  );
});

test('success is declared only for the exact state each action must produce', () => {
  const states = [
    'READY',
    'CONFIGURED',
    'INCOMPLETE',
    'INVALID',
    'AUTHORIZATION_DENIED',
    'CONFLICT',
    'NOT_CONFIGURED',
    'REVOKED',
    'APPROVED',
    'POLICY_CHANGED',
    'SOMETHING_ELSE',
  ];
  for (const action of ['approve', 'revoke'] as const) {
    const expected = action === 'approve' ? 'APPROVED' : 'REVOKED';
    for (const state of states) {
      const outcome = classifyPrivilegedOutcome(action, { state });
      assert.equal(
        outcome.kind === 'success',
        state === expected,
        `${action} with backend state ${state} should not be treated as ${state === expected ? 'failure' : 'success'}`,
      );
      assert.equal(outcome.state, state);
      if (state !== expected) {
        assert.notEqual(outcome.tone, 'approved', `non-success ${state} must not render green`);
      }
    }
  }
});

test('success outcomes keep the backend state, stage and detail', () => {
  const approved = classifyPrivilegedOutcome('approve', {
    state: 'APPROVED',
    detail: '  Approval stored for rev 4.2.  ',
    stage: 'approval',
  });
  assert.equal(approved.action, 'approve');
  assert.equal(approved.kind, 'success');
  assert.equal(approved.tone, 'approved');
  assert.equal(approved.heading, 'Approval recorded');
  assert.equal(approved.message, 'Approval stored for rev 4.2.');
  assert.equal(approved.state, 'APPROVED');
  assert.equal(approved.stage, 'approval');

  const revoked = classifyPrivilegedOutcome('revoke', { state: 'REVOKED' });
  assert.equal(revoked.action, 'revoke');
  assert.equal(revoked.kind, 'success');
  assert.equal(revoked.tone, 'approved');
  assert.equal(revoked.heading, 'Approval revoked');
  assert.equal(revoked.message, 'The backend confirmed REVOKED.');
  assert.equal(revoked.state, 'REVOKED');
  assert.equal(revoked.stage, undefined);
});

test('authorization denial and conflict are distinct non-success outcomes', () => {
  for (const action of ['approve', 'revoke'] as const) {
    const label = action === 'approve' ? 'Approval' : 'Revocation';
    const denied = classifyPrivilegedOutcome(action, {
      state: 'AUTHORIZATION_DENIED',
      detail: 'Only allowlisted approvers may perform this action.',
    });
    assert.equal(denied.kind, 'authorization-denied');
    assert.equal(denied.tone, 'blocked');
    assert.equal(denied.heading, `${label} not authorized`);
    assert.equal(denied.message, 'Only allowlisted approvers may perform this action.');
    assert.equal(denied.state, 'AUTHORIZATION_DENIED');

    const deniedDefault = classifyPrivilegedOutcome(action, { state: 'AUTHORIZATION_DENIED' });
    assert.equal(deniedDefault.message, 'The backend rejected this action for the current identity.');

    const conflict = classifyPrivilegedOutcome(action, { state: 'CONFLICT', detail: 'State moved.' });
    assert.equal(conflict.kind, 'conflict');
    assert.equal(conflict.tone, 'blocked');
    assert.equal(conflict.heading, `${label} conflicted with the current state`);
    assert.equal(conflict.message, 'State moved.');
    assert.equal(conflict.state, 'CONFLICT');
    assert.notEqual(conflict.kind, 'success');

    const conflictDefault = classifyPrivilegedOutcome(action, { state: 'CONFLICT' });
    assert.equal(conflictDefault.message, 'The backend reported a conflict; refresh and review the latest state.');
  }
});

test('INVALID distinguishes contract failure (including expiry) from approval-state failure', () => {
  const expired = classifyPrivilegedOutcome('approve', {
    state: 'INVALID',
    stage: 'contract',
    detail: 'Policy expired before approval.',
  });
  assert.equal(expired.kind, 'invalid');
  assert.equal(expired.tone, 'blocked');
  assert.equal(expired.heading, 'Approval rejected — policy failed backend validation');
  assert.equal(expired.message, 'Policy expired before approval.');
  assert.equal(expired.state, 'INVALID');
  assert.equal(expired.stage, 'contract');

  const badApproval = classifyPrivilegedOutcome('revoke', {
    state: 'INVALID',
    stage: 'approval',
    detail: 'Approval record state is inconsistent.',
  });
  assert.equal(badApproval.kind, 'invalid');
  assert.equal(badApproval.tone, 'blocked');
  assert.equal(badApproval.heading, 'Revocation rejected — approval state is not valid');
  assert.equal(badApproval.message, 'Approval record state is inconsistent.');

  const otherStage = classifyPrivilegedOutcome('approve', { state: 'INVALID', stage: 'contract-check' });
  assert.equal(otherStage.heading, 'Approval rejected — backend validation failed');
  assert.equal(otherStage.message, 'The backend did not include a detail message.');
  assert.equal(otherStage.stage, 'contract-check');

  const noStage = classifyPrivilegedOutcome('revoke', { state: 'INVALID' });
  assert.equal(noStage.heading, 'Revocation rejected — backend validation failed');
  assert.equal(noStage.stage, undefined);
});

test('INCOMPLETE and NOT_CONFIGURED stay non-success with their own headings and tones', () => {
  const incomplete = classifyPrivilegedOutcome('approve', {
    state: 'INCOMPLETE',
    detail: 'One or more policy requirements could not be verified by the backend.',
  });
  assert.equal(incomplete.kind, 'incomplete');
  assert.equal(incomplete.tone, 'pending');
  assert.equal(incomplete.heading, 'Approval incomplete — backend could not verify all requirements');
  assert.equal(incomplete.message, 'One or more policy requirements could not be verified by the backend.');
  assert.equal(incomplete.state, 'INCOMPLETE');

  const incompleteDefault = classifyPrivilegedOutcome('revoke', { state: 'INCOMPLETE' });
  assert.equal(incompleteDefault.message, 'The backend did not include a detail message.');
  assert.notEqual(incompleteDefault.kind, 'success');

  const unconfigured = classifyPrivilegedOutcome('approve', { state: 'NOT_CONFIGURED' });
  assert.equal(unconfigured.kind, 'unconfigured');
  assert.equal(unconfigured.tone, 'incomplete');
  assert.equal(unconfigured.heading, 'No policy mapping is configured');
  assert.equal(unconfigured.message, 'The backend did not find a stored mapping for this repository.');
  assert.equal(unconfigured.state, 'NOT_CONFIGURED');

  const unconfiguredDetail = classifyPrivilegedOutcome('revoke', {
    state: 'NOT_CONFIGURED',
    detail: 'No repository mapping stored.',
  });
  assert.equal(unconfiguredDetail.message, 'No repository mapping stored.');
});

test('unrecognized backend states are surfaced raw and never assumed to be success', () => {
  const unexpected = classifyPrivilegedOutcome('approve', { state: 'READY', stage: 'contract' });
  assert.equal(unexpected.kind, 'unexpected');
  assert.equal(unexpected.tone, 'incomplete');
  assert.equal(unexpected.heading, 'Unexpected backend response');
  assert.equal(unexpected.message, 'The backend returned "READY". No success is assumed.');
  assert.equal(unexpected.state, 'READY');
  assert.equal(unexpected.stage, 'contract');

  const unexpectedDetail = classifyPrivilegedOutcome('revoke', {
    state: 'REVOKED_ELSEWHERE',
    detail: 'Revocation routed to another service.',
  });
  assert.equal(unexpectedDetail.kind, 'unexpected');
  assert.equal(unexpectedDetail.message, 'Revocation routed to another service.');
  assert.equal(unexpectedDetail.state, 'REVOKED_ELSEWHERE');
  assert.notEqual(unexpectedDetail.kind, 'success');
});

test('describeError always returns a non-empty, human-readable message', () => {
  assert.equal(describeError(new Error('  resolver unavailable  ')), 'resolver unavailable');
  assert.equal(describeError('  plain failure  '), 'plain failure');
  assert.equal(describeError({ message: '  object failure  ' }), 'object failure');
  assert.equal(describeError({ code: 'E_FAIL' }), '{"code":"E_FAIL"}');
  assert.equal(describeError(new Error('   ')), 'Unknown error (no detail was provided).');
  assert.equal(describeError(''), 'Unknown error (no detail was provided).');
  assert.equal(describeError(null), 'Unknown error (no detail was provided).');
  assert.equal(describeError(undefined), 'Unknown error (no detail was provided).');
  assert.equal(describeError({}), 'Unknown error (no detail was provided).');

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(describeError(circular), 'Unknown error (no detail was provided).');
});

function frontendSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return frontendSourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

test('the WebGL fallback never draws a fabricated enforcement verdict', () => {
  const fallbackPath = fileURLToPath(
    new URL('../static/scope-sentinel-ui/src/components/SentinelFallback.tsx', import.meta.url),
  );
  const text = readFileSync(fallbackPath, 'utf8');
  for (const token of ['ENFORCEMENT DECISION', '>PASS<', 'SIMULATED · SAMPLE']) {
    assert.ok(
      !text.includes(token),
      `SentinelFallback must not draw "${token}" — enforcement decisions are not exposed to this UI`,
    );
  }
  assert.ok(text.includes('NOT EXPOSED'), 'fallback should mark enforcement as not exposed');
});

test('frontend source never hardcodes repository context or invents an enforcement/verification verdict', () => {
  const sourceRoot = fileURLToPath(new URL('../static/scope-sentinel-ui/src', import.meta.url));
  const files = frontendSourceFiles(sourceRoot);
  assert.ok(files.length > 0, 'frontend source files should be discoverable');

  const forbidden: Array<{ token: string; why: string }> = [
    { token: 'MERGE_ALLOWED', why: 'enforcement verdicts are not exposed by the backend' },
    { token: 'fintech-core', why: 'hardcoded production repository context' },
    { token: 'payments-ledger', why: 'hardcoded production repository context' },
    {
      token: 'Approval verified against Confluence property',
      why: 'getApprovalStatus reads the stored record and performs no live re-verification',
    },
  ];

  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const rule of forbidden) {
      assert.ok(
        !text.includes(rule.token),
        `${relative(sourceRoot, file)} contains "${rule.token}" (${rule.why})`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// Initial setup (bounded bootstrap)
// ---------------------------------------------------------------------------

const NO_MAPPING_CONFIG: ReadinessSnapshot = { state: 'NOT_CONFIGURED', mapping: null };
const NO_MAPPING_APPROVAL: ReadinessSnapshot = { state: 'NOT_CONFIGURED', mapping: null };
const SAVED_MAPPING_CONFIG: ReadinessSnapshot = ready();
const INCOMPLETE_APPROVAL: ReadinessSnapshot = {
  state: 'INCOMPLETE',
  mapping: MAPPING,
  stage: 'approvers',
};
const READY_SOURCE: ReadinessSnapshot = {
  state: 'INCOMPLETE',
  mapping: MAPPING,
  source: { state: 'READY' },
};
const NON_HOSTED_MODES: Array<SetupGateInput['mode']> = ['LOCAL_DEMO', 'HOST_UNAVAILABLE', 'UNKNOWN'];

function setupGate(overrides: Partial<SetupGateInput> = {}): SetupGateInput {
  return {
    mode: 'FORGE_HOSTED',
    config: NO_MAPPING_CONFIG,
    approval: NO_MAPPING_APPROVAL,
    error: null,
    loading: false,
    refreshing: false,
    ...overrides,
  };
}

function finishGate(overrides: Partial<SetupGateInput> = {}): SetupGateInput {
  return setupGate({
    config: SAVED_MAPPING_CONFIG,
    approval: INCOMPLETE_APPROVAL,
    ...overrides,
  });
}

function saveGate(overrides: Partial<MappingSaveGateInput> = {}): MappingSaveGateInput {
  return {
    mode: 'FORGE_HOSTED',
    draft: MAPPING,
    validation: { target: MAPPING, readiness: READY_SOURCE },
    busy: false,
    ...overrides,
  };
}

function allowlistProbe(result: ReadinessSnapshot, accountId = 'acct-123456'): ApproverProbe {
  return { accountId, result };
}

function frontendSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

test('Initial setup is FORGE_HOSTED-only and hides while loading, refreshing, errored, or missing a read', () => {
  for (const mode of NON_HOSTED_MODES) {
    assert.equal(setupPhase(setupGate({ mode })), 'none', `${mode} must not show the mapping step`);
    assert.equal(setupPhase(finishGate({ mode })), 'none', `${mode} must not show the finish step`);
  }

  for (const blocked of [
    { loading: true },
    { refreshing: true },
    { error: 'Failed to read governance state.' },
  ] as Array<Partial<SetupGateInput>>) {
    assert.equal(setupPhase(setupGate(blocked)), 'none');
    assert.equal(setupPhase(finishGate(blocked)), 'none');
  }

  assert.equal(setupPhase(setupGate({ config: null })), 'none');
  assert.equal(setupPhase(setupGate({ approval: null })), 'none');
  assert.equal(setupPhase(finishGate({ config: null })), 'none');
  assert.equal(setupPhase(finishGate({ approval: null })), 'none');
});

test('Initial setup shows the mapping step exactly when no mapping exists, before any approval state', () => {
  assert.equal(setupPhase(setupGate()), 'mapping');

  const approvals: ReadinessSnapshot[] = [
    { state: 'NOT_CONFIGURED' },
    { state: 'READY' },
    { state: 'INCOMPLETE', stage: 'approvers' },
    { state: 'APPROVED' },
    { state: 'REVOKED' },
  ];
  for (const approval of approvals) {
    assert.equal(
      setupPhase(setupGate({ approval })),
      'mapping',
      `no mapping must win over approval state ${approval.state}`,
    );
  }

  // Mapping absence wins even when the configuration read carries no mapping
  // but the approval read could not find one either.
  assert.equal(
    setupPhase(setupGate({ config: { state: 'READY', mapping: null }, approval: { state: 'APPROVED', mapping: null } })),
    'mapping',
  );

  // A mapping present on either read counts as existing; absent config mapping
  // with an approval-echoed mapping is the finish step, not the mapping step.
  assert.equal(
    setupPhase(setupGate({ approval: { state: 'INCOMPLETE', mapping: MAPPING } })),
    'finish',
  );
  assert.equal(
    setupPhase(
      setupGate({
        config: { state: 'READY', mapping: null },
        approval: { state: 'INCOMPLETE', mapping: MAPPING },
      }),
    ),
    'finish',
  );
});

test('Initial setup finishes only for a mapped INCOMPLETE approval and hides APPROVED, REVOKED, POLICY_CHANGED, and INVALID', () => {
  assert.equal(setupPhase(finishGate()), 'finish');
  assert.equal(
    setupPhase(finishGate({ approval: { state: 'INCOMPLETE', mapping: MAPPING } })),
    'finish',
    'the allowlist step is offered for INCOMPLETE regardless of the reported stage',
  );

  for (const state of ['APPROVED', 'REVOKED', 'POLICY_CHANGED', 'INVALID', 'READY', 'NOT_CONFIGURED']) {
    assert.equal(
      setupPhase(finishGate({ approval: { state, mapping: MAPPING } })),
      'none',
      `approval state ${state} must not render the finish step`,
    );
  }
});

test('mapping draft normalization trims only; syntax and authorization stay with the backend', () => {
  assert.deepEqual(normalizeMappingDraft('  SS-42  ', '\t884129\n'), MAPPING);
  assert.deepEqual(normalizeMappingDraft('   ', '  '), { issueKey: '', pageId: '' });
  assert.deepEqual(normalizeMappingDraft('not a key', 'page with spaces'), {
    issueKey: 'not a key',
    pageId: 'page with spaces',
  });
});

test('mapping Save unlocks only for matching validated inputs and readiness.source.state READY', () => {
  assert.equal(
    mappingSaveBlockReason(saveGate()),
    null,
    'INCOMPLETE top-level with a READY source must allow Save',
  );

  assert.equal(
    mappingSaveBlockReason(
      saveGate({
        validation: {
          target: MAPPING,
          readiness: { state: 'READY', mapping: MAPPING, source: { state: 'READY' } },
        },
      }),
    ),
    null,
    'a READY top-level state with a READY source also allows Save',
  );

  const sourceNotReady =
    'The backend did not report readiness.source.state = READY for this mapping, so it cannot be saved.';
  const sourceStates: Array<'INCOMPLETE' | 'INVALID' | undefined> = ['INCOMPLETE', 'INVALID', undefined];
  for (const sourceState of sourceStates) {
    const readiness: ReadinessSnapshot = {
      state: 'INCOMPLETE',
      mapping: MAPPING,
      ...(sourceState === undefined ? {} : { source: { state: sourceState } }),
    };
    assert.equal(
      mappingSaveBlockReason(saveGate({ validation: { target: MAPPING, readiness } })),
      sourceNotReady,
      `source ${sourceState ?? 'missing'} must block Save`,
    );
  }

  const changedInputs =
    'The inputs changed since the last validation. Validate the current inputs again before saving.';
  assert.equal(
    mappingSaveBlockReason(
      saveGate({ draft: { issueKey: MAPPING.issueKey, pageId: '771001' } }),
    ),
    changedInputs,
    'a changed page ID invalidates the validation',
  );
  assert.equal(
    mappingSaveBlockReason(
      saveGate({ draft: { issueKey: 'SS-99', pageId: MAPPING.pageId } }),
    ),
    changedInputs,
    'a changed issue key invalidates the validation',
  );
  assert.equal(
    mappingSaveBlockReason(
      saveGate({ validation: { target: OTHER_MAPPING, readiness: READY_SOURCE } }),
    ),
    changedInputs,
    'a validation of other inputs cannot be reused',
  );
  assert.equal(
    mappingSaveBlockReason(
      saveGate({
        draft: normalizeMappingDraft('  SS-42  ', '884129 '),
        validation: { target: MAPPING, readiness: READY_SOURCE },
      }),
    ),
    null,
    'a validated target still matching after trimming can save',
  );

  const emptyDraft =
    'Enter both an issue key and a Confluence page ID, then validate the mapping.';
  assert.equal(
    mappingSaveBlockReason(saveGate({ draft: normalizeMappingDraft(' SS-42 ', '  ') })),
    emptyDraft,
    'whitespace-only page IDs do not count as input',
  );
  assert.equal(
    mappingSaveBlockReason(saveGate({ draft: normalizeMappingDraft('  ', '  ') })),
    emptyDraft,
  );

  assert.equal(
    mappingSaveBlockReason(saveGate({ validation: null })),
    'Validate the mapping before saving.',
  );
  for (const mode of NON_HOSTED_MODES) {
    assert.equal(
      mappingSaveBlockReason(saveGate({ mode })),
      'Forge hosting is required to save a mapping.',
      `${mode} must not allow a mapping write`,
    );
  }
  assert.equal(
    mappingSaveBlockReason(saveGate({ busy: true })),
    'A mapping request is already in progress.',
  );
  assert.equal(
    mappingSaveBlockReason(saveGate({ busy: true, validation: null })),
    'A mapping request is already in progress.',
    'an in-flight request wins over the missing-validation reason',
  );
});

test('save success trusts only the backend saved === true flag, not top-level readiness', () => {
  assert.equal(saveConfirmed({ saved: true }), true);
  assert.equal(saveConfirmed({ saved: false }), false);

  const savedWhilePending = { saved: true, readiness: { state: 'INCOMPLETE' } };
  assert.equal(saveConfirmed(savedWhilePending), true, 'saved: true is success even while approval is pending');

  assert.equal(saveConfirmed({ saved: 1 } as unknown as { saved: boolean }), false);
  assert.equal(saveConfirmed({ saved: 'true' } as unknown as { saved: boolean }), false);
  assert.equal(saveConfirmed({} as unknown as { saved: boolean }), false);
});

test('allowlist writes are confirmed only on READY; INCOMPLETE is never success', () => {
  assert.equal(allowlistWriteConfirmed({ state: 'READY' }), true);
  for (const state of [
    'INCOMPLETE',
    'INVALID',
    'AUTHORIZATION_DENIED',
    'CONFLICT',
    'NOT_CONFIGURED',
    'READY_PENDING',
    '',
  ]) {
    assert.equal(
      allowlistWriteConfirmed({ state }),
      false,
      `state ${state} must not be treated as allowlist success`,
    );
  }
});

test('addApprover offers initialize only for INCOMPLETE at stage approvers against the same account', () => {
  const account = 'acct-123456';
  const incompleteAtApprovers: ReadinessSnapshot = {
    state: 'INCOMPLETE',
    stage: 'approvers',
    mapping: MAPPING,
  };

  assert.equal(approverProbeVerdict(null, account), 'stop');
  assert.equal(approverProbeVerdict(allowlistProbe(incompleteAtApprovers, account), account), 'offer-initialize');
  assert.equal(
    approverProbeVerdict(allowlistProbe(incompleteAtApprovers, account), `  ${account}  `),
    'offer-initialize',
    'the current account field is trimmed before comparison',
  );

  const readyProbe = allowlistProbe({ state: 'READY', mapping: MAPPING }, account);
  assert.equal(approverProbeVerdict(readyProbe, account), 'on-allowlist');
  assert.notEqual(
    approverProbeVerdict(readyProbe, account),
    'offer-initialize',
    'a READY add must never offer initialize',
  );

  const otherStages: Array<string | undefined> = [undefined, 'policy', 'contract', 'approval'];
  for (const stage of otherStages) {
    const probe = allowlistProbe(
      stage === undefined
        ? { state: 'INCOMPLETE', mapping: MAPPING }
        : { state: 'INCOMPLETE', stage, mapping: MAPPING },
      account,
    );
    assert.equal(
      approverProbeVerdict(probe, account),
      'stop',
      `stage ${stage ?? 'missing'} must not offer initialize`,
    );
  }

  for (const state of ['INVALID', 'AUTHORIZATION_DENIED', 'CONFLICT', 'NOT_CONFIGURED', 'UNEXPECTED']) {
    assert.equal(
      approverProbeVerdict(allowlistProbe({ state, mapping: MAPPING }, account), account),
      'stop',
      `state ${state} must not offer initialize`,
    );
  }

  // A stale probe (account edited or cleared) never offers initialize.
  assert.equal(approverProbeVerdict(allowlistProbe(incompleteAtApprovers, account), 'acct-999999'), 'stop');
  assert.equal(approverProbeVerdict(allowlistProbe(incompleteAtApprovers, account), ''), 'stop');
  assert.equal(approverProbeVerdict(allowlistProbe(incompleteAtApprovers, account), '   '), 'stop');
  assert.equal(approverProbeVerdict(allowlistProbe(incompleteAtApprovers, ''), account), 'stop');
});

test('Initial setup calls only existing bridge wrappers and never approves, revokes, or removes approvers', () => {
  const text = frontendSource('../static/scope-sentinel-ui/src/components/InitialSetupPanel.tsx');

  assert.ok(!text.includes('@forge/bridge'), 'panel must not import @forge/bridge directly');
  assert.ok(!/\binvoke\s*\(/.test(text), 'panel must not call invoke directly');
  assert.ok(
    text.includes("import { forge, getForgeContext } from '../bridge';"),
    'panel uses the existing bridge wrappers',
  );
  assert.ok(
    text.includes("import type { GovernanceData } from '../useGovernanceData';"),
    'panel receives governance data as a type-only prop',
  );
  assert.ok(!text.includes('useGovernanceData('), 'panel must not start a second data hook');

  for (const forbidden of ['approveCurrentPolicy', 'revokeCurrentApproval', 'removeApprover']) {
    assert.ok(!text.includes(forbidden), `panel must not reference ${forbidden}`);
  }
  assert.ok(!text.includes('forge.approve'), 'panel must never call an approve wrapper');

  for (const idField of ['workspaceUuid', 'repositoryUuid', 'cloudId', 'workspaceId']) {
    assert.ok(!text.includes(idField), `panel must not send ${idField}`);
  }
  assert.ok(text.includes('issueKey: target.issueKey'), 'mapping calls send only the normalized issue key');
  assert.ok(text.includes('pageId: target.pageId'), 'mapping calls send only the normalized page ID');
  assert.ok(text.includes('forge.addApprover({ accountId: account })'), 'addApprover sends only the trimmed account ID');
  assert.ok(text.includes('accounts: [account]'), 'initializeApprovers sends only the probed account');
  assert.ok(text.includes('getForgeContext()?.accountId'), 'the account field prefills from the Forge context');
  assert.ok(text.includes("hashFor('approval-ledger')"), 'approval stays on the existing Approval Ledger');

  for (const call of ['forge.validateConfiguration({', 'forge.saveConfiguration({', 'forge.addApprover({']) {
    assert.equal(text.split(call).length - 1, 1, `${call} should have exactly one call site`);
  }

  assert.ok(
    text.includes('The backend exposes no read of the approver allowlist'),
    'panel states the backend exposes no allowlist read',
  );
  assert.ok(text.includes('whether quorum is met'), 'panel admits it cannot verify quorum');
  assert.ok(
    text.includes('cannot read the allowlist'),
    'the initialize confirmation admits the list cannot be read back',
  );
  assert.ok(!/setup complete/i.test(text), 'allowlist READY is never described as setup complete');
});

test('Initial setup derives its phase and Save eligibility from pure helpers and never writes optimistic state', () => {
  const text = frontendSource('../static/scope-sentinel-ui/src/components/InitialSetupPanel.tsx');

  assert.ok(text.includes('const phase = setupPhase({'), 'panel derives its phase from the pure helper');
  assert.ok(text.includes("if (phase === 'none') return null;"), 'panel renders nothing when the gate returns none');
  assert.ok(
    text.includes('const saveBlockReason = mappingSaveBlockReason({'),
    'Save eligibility comes from the pure helper',
  );
  assert.ok(
    text.includes('disabled={saveBlockReason !== null}'),
    'Save is disabled whenever the helper reports a blocker',
  );
  assert.ok(text.includes('const saved = saveConfirmed(result);'), 'success is derived only from the saved flag');
  assert.ok(
    text.includes('if (allowlistWriteConfirmed(readiness))'),
    'allowlist success is derived only from READY',
  );
  assert.ok(!text.includes('setData('), 'panel never writes optimistic governance data');
  assert.equal(
    text.split('await data.refresh()').length - 1,
    3,
    'panel refreshes after the mapping save and after each READY allowlist write',
  );
  assert.equal(text.split('if (saved) {').length - 1, 1, 'mapping refresh is behind the saved flag');
  assert.equal(
    text.split('if (allowlistWriteConfirmed(readiness)) {').length - 1,
    2,
    'both allowlist refreshes are behind READY confirmation',
  );
});

test('initializeApprovers is reachable only through the confirmed offer for the probed account', () => {
  const text = frontendSource('../static/scope-sentinel-ui/src/components/InitialSetupPanel.tsx');
  const initCall = 'forge.initializeApprovers({';
  assert.equal(text.split(initCall).length - 1, 1, 'initializeApprovers must have one call site');

  const addIndex = text.indexOf('const handleAddApprover =');
  const openIndex = text.indexOf('const handleOpenInitialize =');
  const confirmIndex = text.indexOf('const handleConfirmInitialize =');
  const callIndex = text.indexOf(initCall);
  assert.ok(
    addIndex >= 0 && addIndex < openIndex && openIndex < confirmIndex && confirmIndex < callIndex,
    'the only initialize call sits inside the confirmed handler, after the add handler',
  );
  assert.ok(
    !text.slice(addIndex, openIndex).includes('initializeApprovers('),
    'the addApprover handler never calls initializeApprovers',
  );
  assert.ok(
    text.includes('if (inFlight.current || !initializeOffered || initializeAccount === null) return;'),
    'initialize is guarded by the offer verdict and the probed account',
  );
  assert.ok(
    text.includes("const initializeOffered = verdict === 'offer-initialize';"),
    'the offer requires the offer-initialize verdict',
  );
  assert.ok(
    text.includes('const verdict = approverProbeVerdict(probe, currentAccount);'),
    'the verdict comes from the pure probe helper',
  );
  assert.ok(
    text.includes('open={initDialogOpen && initializeOffered}'),
    'the confirmation dialog exists only for the offer verdict',
  );
  assert.ok(text.includes('accounts: [account]'), 'the initialize payload contains exactly the probed account');
});

test('Overview mounts Initial setup once with the shared data; Unavailable copy reflects the bounded panel', () => {
  const overview = frontendSource('../static/scope-sentinel-ui/src/screens/GovernanceCommandCenter.tsx');
  assert.ok(overview.includes("import { InitialSetupPanel } from '../components/InitialSetupPanel';"));
  assert.equal(overview.split('<InitialSetupPanel').length - 1, 1, 'Overview mounts one Initial setup panel');
  assert.ok(
    overview.includes('<InitialSetupPanel mode={mode} data={data} />'),
    'Overview passes the resolved mode and shared governance data',
  );

  const unavailable = frontendSource('../static/scope-sentinel-ui/src/screens/Unavailable.tsx');
  assert.ok(
    unavailable.includes('Initial mapping setup is available in Overview'),
    'repository governance copy points at the bounded mapping step',
  );
  assert.ok(
    unavailable.includes('Initial approver bootstrap is available in Overview'),
    'approvers copy points at the bounded allowlist step',
  );
  assert.ok(
    unavailable.includes('no resolver returns the current allowlist'),
    'Unavailable stays honest that the allowlist cannot be read',
  );
  assert.ok(
    unavailable.includes('cannot show who is on the list'),
    'Unavailable says the UI cannot list current approvers',
  );
  assert.ok(
    !unavailable.includes('no mapping editor in this Custom UI yet'),
    'stale "no mapping editor yet" copy is gone',
  );
  assert.ok(
    !unavailable.includes('This section exposes none of those mutations.'),
    'stale "exposes none of those mutations" copy is gone',
  );
});
