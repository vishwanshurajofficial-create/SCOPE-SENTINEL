/**
 * Adversarial unit tests for the v2 approval-ledger validators in
 * src/forge/approvalLedger.ts.
 *
 * Every negative case starts from a fully valid fixture and mutates exactly one field, so a
 * rejection is attributable to that mutation. Any truthy-but-unproven value (a bare marker, a
 * pointer without its immutable record, an approval record without current-content evidence) must
 * never be reported as a verified approval.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTRACT_PROPERTY_KEY,
  RULES_PROPERTY_KEY,
  approvalIdFor,
  approvalOperationIdFor,
  approvalReferenceFor,
  approvedPointerRevisionId,
  buildApprovalEvent,
  buildApprovedPointer,
  buildRevocationEvent,
  buildRevokedPointer,
  computePolicyDigests,
  isVerifiedApproval,
  ledgerIdentity,
  parseActivePointer,
  parseApprovalEvent,
  parseRevocationEvent,
  policyDigestFor,
  resolveApprovalLedger,
  revocationIdFor,
  revocationReferenceFor,
  revokedPointerRevisionId,
  type ActivePointerExpectation,
  type ApprovalEventExpectation,
  type ApprovalSourceClaim,
  type LedgerExpectation,
  type LedgerIdentity,
  type LedgerState,
  type LedgerVerification,
  type PolicyDigestInput,
  type PolicyDigests,
  type RevocationEventExpectation,
  type SourceBinding,
  type Validated,
} from '../src/forge/approvalLedger';
import {
  APPROVAL_LEDGER_SCHEMA_VERSION,
  APPROVER_LIST_SCHEMA_VERSION,
  activeKey,
  approvalKey,
  revokedKey,
  type ActivePointer,
  type ApprovalEvent,
  type ConfigStore,
  type Mapping,
  type PolicyAddress,
  type RevocationEvent,
} from '../src/forge/configRegistry';
import { parseStoredApproverList, validateAccountList } from '../src/forge/approverAllowlist';
import { canonicalJson, sha256 } from '../src/core/policy/compile';
import type { JiraChangeContract } from '../src/core/contract/changeContract';
import type { ApproverList } from '../src/forge/configRegistry';

// ------------------------------------------------------------------ fixtures

type Raw = Record<string, unknown>;

const APPROVER_A = '557058:11111111-1111-4111-8111-111111111111';
const APPROVER_B = '712020:22222222-2222-4222-8222-222222222222';
const ACTOR = '5b10ac8d82e05b22cc7d4ef5';
const REVOKER = 'qm:33333333-3333-4333-8333-333333333333';

const ADDRESS: PolicyAddress = {
  workspaceUuid: '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}',
  repositoryUuid: '{15a31549-1cff-45dc-9d0d-310114c5038b}',
};
const MAPPING: Mapping = { issueKey: 'GOV-7', pageId: '524291' };
const INSTALLATION = 'inst-0f3a9c';
const identity: LedgerIdentity = ledgerIdentity(ADDRESS, MAPPING, INSTALLATION);

const CONTRACT: JiraChangeContract = {
  issueKey: 'GOV-7',
  version: 3,
  authorizedPaths: ['src/**'],
  protectedPaths: ['infra/**'],
  approvedCategories: ['feature'],
  requiredApprovers: [APPROVER_A, APPROVER_B],
  expiresAt: '2030-01-01T00:00:00Z',
  state: 'ACTIVE',
  authorizedBy: {
    accountId: APPROVER_A,
    at: '2026-01-01T00:00:00Z',
    transitionId: 'wf-transition-42',
    status: 'Approved',
    approvalContractVersion: 2,
  },
};

const RULE_NO_SECRETS = {
  id: 'no-secrets',
  kind: 'forbiddenContent',
  pattern: 'AKIA[0-9A-Z]{16}',
  severity: 'BLOCKING',
};
const RULE_REQUIRED_TESTS = {
  id: 'requires-tests',
  kind: 'requiredPath',
  pattern: 'test/**',
  severity: 'ADVISORY',
};
const RULES: PolicyDigestInput['rules'] = [RULE_NO_SECRETS, RULE_REQUIRED_TESTS];

const SOURCE: SourceBinding = {
  pageId: MAPPING.pageId,
  propertyKey: RULES_PROPERTY_KEY,
  propertyId: 'property-7',
  propertyVersion: 7,
};

const CLAIM: ApprovalSourceClaim = {
  accountId: APPROVER_A,
  transitionId: 'wf-transition-42',
  at: '2026-01-02T03:04:05.678Z',
  approvalPropertyVersion: 7,
};

const APPROVAL_AT = new Date('2026-01-02T03:04:05.678Z');
const POINTER_AT = new Date('2026-01-02T03:05:00.000Z');
const REVOCATION_AT = new Date('2026-01-03T04:05:06.000Z');
const REVOKED_POINTER_AT = new Date('2026-01-03T04:05:07.000Z');
const APPROVAL_TIMESTAMP = APPROVAL_AT.toISOString();

interface DigestOverrides {
  identity?: LedgerIdentity;
  mapping?: Mapping;
  contract?: JiraChangeContract;
  approvedStatus?: string;
  approval?: ApprovalSourceClaim;
  source?: SourceBinding;
  rules?: PolicyDigestInput['rules'];
  approvalPropertyVersion?: number;
}

function computeWith(overrides: DigestOverrides = {}): PolicyDigests {
  return computePolicyDigests({
    identity: overrides.identity ?? identity,
    mapping: overrides.mapping ?? MAPPING,
    contract: overrides.contract ?? CONTRACT,
    approvedStatus: overrides.approvedStatus ?? 'Approved',
    approval: overrides.approval ?? CLAIM,
    source: overrides.source ?? SOURCE,
    rules: overrides.rules ?? RULES,
    approvalPropertyVersion: overrides.approvalPropertyVersion ?? overrides.approval?.approvalPropertyVersion ?? SOURCE.propertyVersion,
  });
}

const digests: PolicyDigests = computeWith();

const approval: ApprovalEvent = buildApprovalEvent({
  identity,
  mapping: MAPPING,
  contract: CONTRACT,
  source: SOURCE,
  digests,
  approverAccountId: APPROVER_A,
  at: APPROVAL_AT,
});
const pointer: ActivePointer = buildApprovedPointer({
  identity,
  approval,
  actorAccountId: ACTOR,
  at: POINTER_AT,
});
const revocation: RevocationEvent = buildRevocationEvent({
  approval,
  revokerAccountId: REVOKER,
  at: REVOCATION_AT,
  reason: 'superseded by GOV-8',
});
const revokedPointer: ActivePointer = buildRevokedPointer({
  identity,
  approval,
  revocation,
  actorAccountId: REVOKER,
  at: REVOKED_POINTER_AT,
});

const ABSENT_LAST_OPERATION_ID = sha256(canonicalJson({
  domain: 'scope-sentinel/absent-operation/v2',
  scopeHash: identity.scopeHash,
  issueHash: identity.issueHash,
}));
const ABSENT_POINTER: ActivePointer = {
  schemaVersion: APPROVAL_LEDGER_SCHEMA_VERSION,
  scopeHash: identity.scopeHash,
  issueHash: identity.issueHash,
  installationId: identity.installationId,
  workspaceUuid: identity.workspaceUuid,
  repositoryUuid: identity.repositoryUuid,
  jiraIssueKey: identity.jiraIssueKey,
  status: 'ABSENT',
  lastOperationId: ABSENT_LAST_OPERATION_ID,
  pointerRevisionId: sha256(canonicalJson({
    domain: 'scope-sentinel/active-pointer-revision/v2',
    scopeHash: identity.scopeHash,
    issueHash: identity.issueHash,
    status: 'ABSENT',
    lastOperationId: ABSENT_LAST_OPERATION_ID,
  })),
  updatedAt: '2026-01-04T00:00:00.000Z',
  updatedBy: ACTOR,
};

const EXPECTED_APPROVAL: ApprovalEventExpectation = {
  identity,
  mapping: MAPPING,
  approvalId: approval.approvalId,
  source: SOURCE,
  digests,
  contractVersion: CONTRACT.version,
  approvalContractVersion: CONTRACT.authorizedBy.approvalContractVersion,
};
const EXPECTED_REVOCATION: RevocationEventExpectation = {
  identity,
  mapping: MAPPING,
  approvalId: approval.approvalId,
  approval,
  digests,
};
const EXPECTED_POINTER: ActivePointerExpectation = { identity, mapping: MAPPING };
const STRUCTURAL_APPROVAL: ApprovalEventExpectation = { identity, mapping: MAPPING };
const SOURCE_ONLY_APPROVAL: ApprovalEventExpectation = { identity, mapping: MAPPING, source: SOURCE };
const DIGESTS_ONLY_APPROVAL: ApprovalEventExpectation = { identity, mapping: MAPPING, digests };

const FULL_LEDGER: LedgerExpectation = {
  identity,
  mapping: MAPPING,
  digests,
  source: SOURCE,
  contractVersion: CONTRACT.version,
  approvalContractVersion: CONTRACT.authorizedBy.approvalContractVersion,
};
const STRUCTURAL_LEDGER: LedgerExpectation = { identity, mapping: MAPPING };

// Alternate, internally consistent records used to simulate stale or tampered evidence.
const ALT_MAPPING: Mapping = { issueKey: 'GOV-7', pageId: '999999' };
const ALT_PAGE_SOURCE: SourceBinding = { ...SOURCE, pageId: ALT_MAPPING.pageId };
const ALT_RULES: PolicyDigestInput['rules'] = [
  ...RULES,
  { id: 'no-extra-files', kind: 'forbiddenPath', pattern: 'vendor/**', severity: 'BLOCKING' },
];
const ALT_CONTRACT: JiraChangeContract = {
  ...CONTRACT,
  authorizedPaths: [...CONTRACT.authorizedPaths, 'docs/**'],
};

const altPageDigests = computeWith({ mapping: ALT_MAPPING, source: ALT_PAGE_SOURCE });
const altPageApproval = buildApprovalEvent({
  identity,
  mapping: ALT_MAPPING,
  contract: CONTRACT,
  source: ALT_PAGE_SOURCE,
  digests: altPageDigests,
  approverAccountId: APPROVER_A,
  at: APPROVAL_AT,
});
const altRulesDigests = computeWith({ rules: ALT_RULES });
const altRulesApproval = buildApprovalEvent({
  identity,
  mapping: MAPPING,
  contract: CONTRACT,
  source: SOURCE,
  digests: altRulesDigests,
  approverAccountId: APPROVER_A,
  at: APPROVAL_AT,
});
const altRulesRevocation = buildRevocationEvent({
  approval: altRulesApproval,
  revokerAccountId: REVOKER,
  at: REVOCATION_AT,
});
const altContractDigests = computeWith({ contract: ALT_CONTRACT });
const altContractApproval = buildApprovalEvent({
  identity,
  mapping: MAPPING,
  contract: ALT_CONTRACT,
  source: SOURCE,
  digests: altContractDigests,
  approverAccountId: APPROVER_A,
  at: APPROVAL_AT,
});
const altStatusDigests = computeWith({ approvedStatus: 'Rejected' });
const altStatusApproval = buildApprovalEvent({
  identity,
  mapping: MAPPING,
  contract: CONTRACT,
  source: SOURCE,
  digests: altStatusDigests,
  approverAccountId: APPROVER_A,
  at: APPROVAL_AT,
});
const altRulesPointer: ActivePointer = buildApprovedPointer({
  identity,
  approval: altRulesApproval,
  actorAccountId: ACTOR,
  at: POINTER_AT,
});

const WRONG_HASH_A = '1'.repeat(64);
const WRONG_HASH_B = '2'.repeat(64);
const ZERO_HASH = '0'.repeat(64);
const FORGED_HASH = 'f'.repeat(64);

const APPROVAL_EVENT_FIELDS = [
  'schemaVersion', 'approvalId', 'operationId', 'eventType', 'scopeHash', 'issueHash',
  'installationId', 'workspaceUuid', 'repositoryUuid', 'jiraIssueKey', 'contractDigest',
  'rulesDigest', 'policyDigest', 'contractVersion', 'approvalContractVersion',
  'approvalPropertyVersion', 'confluencePropertyVersion', 'approverAccountId',
  'approvalTimestamp', 'approvalReference', 'confluencePageId', 'confluencePropertyKey',
  'confluencePropertyId',
] as const;

const REVOCATION_EVENT_FIELDS = [
  'schemaVersion', 'revocationId', 'operationId', 'eventType', 'approvalId', 'scopeHash',
  'issueHash', 'installationId', 'workspaceUuid', 'repositoryUuid', 'jiraIssueKey',
  'contractDigest', 'rulesDigest', 'policyDigest', 'contractVersion', 'approvalContractVersion',
  'approvalPropertyVersion', 'confluencePropertyVersion', 'confluencePageId',
  'confluencePropertyKey', 'confluencePropertyId', 'revokerAccountId', 'revocationTimestamp',
  'revocationReference',
] as const;

const POINTER_BASE_FIELDS = [
  'schemaVersion', 'scopeHash', 'issueHash', 'installationId', 'workspaceUuid', 'repositoryUuid',
  'jiraIssueKey', 'status', 'pointerRevisionId', 'lastOperationId', 'updatedAt', 'updatedBy',
] as const;

// ---------------------------------------------------------------- mutations

function changed(base: object, key: string, value: unknown): Raw {
  return { ...base, [key]: value };
}

function without(base: object, key: string): Raw {
  const raw: Raw = { ...base };
  delete raw[key];
  return raw;
}

// ------------------------------------------------------- negative-value tables

const BAD_ROOTS: ReadonlyArray<readonly [string, unknown]> = [
  ['null', null],
  ['undefined', undefined],
  ['array', []],
  ['string', 'APPROVED'],
  ['number', 42],
  ['boolean', true],
];

const BAD_HASHES: ReadonlyArray<readonly [string, unknown]> = [
  ['63 hex characters', 'a'.repeat(63)],
  ['65 hex characters', 'a'.repeat(65)],
  ['uppercase hex', 'A'.repeat(64)],
  ['non-hex characters', 'g'.repeat(64)],
  ['empty string', ''],
  ['padded hash', ` ${'a'.repeat(64)} `],
  ['base64-ish', `${'a'.repeat(64)}=`],
  ['number', 42],
  ['null', null],
];

const BAD_TEXT_VALUES: ReadonlyArray<readonly [string, unknown]> = [
  ['empty string', ''],
  ['number', 42],
  ['null', null],
  ['control character', 'bad\u0000value'],
  ['257 characters', 'x'.repeat(257)],
  ['whitespace only', '   '],
  ['tab and newline only', '\t\n'],
];

const BAD_INTEGERS: ReadonlyArray<readonly [string, unknown]> = [
  ['zero', 0],
  ['negative', -1],
  ['fractional', 1.5],
  ['numeric string', '3'],
  ['null', null],
];

const BAD_TIMESTAMPS: ReadonlyArray<readonly [string, unknown]> = [
  ['date only', '2026-01-02'],
  ['space separator', '2026-01-02 03:04:05Z'],
  ['no zone', '2026-01-02T03:04:05.678'],
  ['lowercase z', '2026-01-02T03:04:05.678z'],
  ['trailing space', '2026-01-02T03:04:05.678Z '],
  ['epoch number', 1767323045678],
  ['Date object', new Date('2026-01-02T03:04:05.678Z')],
  ['garbage', 'not-a-timestamp'],
  ['month 13', '2026-13-01T00:00:00Z'],
  ['month 0', '2026-00-10T00:00:00Z'],
  ['day 0', '2026-01-00T00:00:00Z'],
  ['day 32', '2026-01-32T00:00:00Z'],
  ['February 30', '2026-02-30T00:00:00Z'],
  ['February 29 in a non-leap year', '2026-02-29T00:00:00Z'],
  ['April 31', '2026-04-31T00:00:00Z'],
  ['hour 24', '2026-01-02T24:00:00Z'],
  ['minute 60', '2026-01-02T03:60:00Z'],
  ['second 60', '2026-01-02T03:04:60Z'],
  ['offset hour 25', '2026-01-02T03:04:05+25:00'],
  ['offset hour 24 (compact)', '2026-01-02T03:04:05+2400'],
  ['offset minute 60', '2026-01-02T03:04:05+00:60'],
  ['null', null],
];

const BAD_ACCOUNTS: ReadonlyArray<readonly [string, unknown]> = [
  ['Bitbucket UUID with braces', '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}'],
  ['too short', 'abc12'],
  ['embedded whitespace', '557058:1111 1111'],
  ['129 characters', 'a'.repeat(129)],
  ['empty string', ''],
  ['leading punctuation', '-not-an-account'],
  ['number', 42],
  ['null', null],
  ['object', { accountId: APPROVER_A }],
];

const BAD_PAGE_IDS: ReadonlyArray<readonly [string, unknown]> = [
  ['non-numeric', 'page-abc'],
  ['empty string', ''],
  ['number', 524291],
  ['trailing space', '524291 '],
  ['leading space', ' 524291'],
  ['null', null],
];

const BAD_ISSUE_KEYS: ReadonlyArray<readonly [string, unknown]> = [
  ['lowercase project', 'gov-7'],
  ['missing separator', 'GOV7'],
  ['leading digit project', '7OV-7'],
  ['trailing space', 'GOV-7 '],
  ['non-numeric issue', 'GOV-X'],
  ['empty string', ''],
  ['number', 7],
  ['null', null],
];

const BAD_REFERENCES: ReadonlyArray<readonly [string, unknown]> = [
  ['empty string', ''],
  ['space', 'bad reference'],
  ['slash', 'approval/7'],
  ['leading hyphen', '-leading'],
  ['129 characters', 'a'.repeat(129)],
  ['number', 42],
  ['null', null],
];

const BAD_EVENT_TYPES: ReadonlyArray<readonly [string, unknown]> = [
  ['REVOKED', 'REVOKED'],
  ['wrong case', 'Approved'],
  ['lowercase', 'approved'],
  ['empty string', ''],
  ['null', null],
  ['undefined', undefined],
];

const BAD_SCHEMA_VERSIONS: ReadonlyArray<readonly [string, unknown]> = [
  ['1', 1],
  ['0', 0],
  ['3', 3],
  ['numeric string "2"', '2'],
  ['null', null],
];

const BAD_REASONS: ReadonlyArray<readonly [string, unknown, RegExp]> = [
  ['empty string', '', /reason must be a non-empty string/],
  ['non-string number', 42, /reason must be a non-empty string/],
  ['null', null, /reason must be a non-empty string/],
  ['control character', 'superseded\u0000by', /reason contains control characters/],
  ['newline', 'superseded\nby', /reason contains control characters/],
  ['501 characters', 'x'.repeat(501), /reason is too long/],
  ['whitespace only', '   ', /reason must be a non-empty string/],
  ['tab and newline only', '\t\n', /reason must be a non-empty string/],
];

// -------------------------------------------------------------------- helpers

function assertRejected<T>(result: Validated<T>, pattern: RegExp, label: string): void {
  if (result.ok) assert.fail(`${label}: expected rejection but the parser accepted the record`);
  assert.match(result.error, pattern, label);
}

function assertAccepted<T>(result: Validated<T>, label: string): T {
  if (!result.ok) assert.fail(`${label}: expected acceptance but the parser rejected: ${result.error}`);
  return result.value;
}

function assertThrowsLike(fn: () => unknown, pattern: RegExp, label: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof Error, `${label}: thrown value is not an Error`);
    assert.match(error.message, pattern, label);
    return true;
  }, label);
}

function assertVerification(
  verification: LedgerVerification,
  expected: { state: LedgerState; checkedCurrentContent: boolean; detail?: RegExp },
  label: string,
): void {
  assert.equal(verification.state, expected.state, `${label}: state (detail: ${verification.detail})`);
  assert.equal(
    verification.checkedCurrentContent,
    expected.checkedCurrentContent,
    `${label}: checkedCurrentContent (detail: ${verification.detail})`,
  );
  assert.equal(
    isVerifiedApproval(verification),
    expected.state === 'APPROVED' && expected.checkedCurrentContent,
    `${label}: isVerifiedApproval must be true only for a current-content-checked APPROVED state`,
  );
  if (expected.detail !== undefined) assert.match(verification.detail, expected.detail, label);
}

function makeStore(options: {
  pointer?: unknown;
  events?: ReadonlyArray<readonly [string, unknown]>;
  markers?: ReadonlyArray<readonly [string, unknown]>;
} = {}): ConfigStore {
  const records = new Map<string, unknown>();
  if (options.pointer !== undefined) records.set(activeKey(identity.scopeHash, identity.issueHash), options.pointer);
  for (const [approvalId, raw] of options.events ?? []) records.set(approvalKey(identity.scopeHash, approvalId), raw);
  for (const [approvalId, raw] of options.markers ?? []) records.set(revokedKey(identity.scopeHash, approvalId), raw);
  return {
    async get(key) {
      return records.get(key);
    },
    async set(key, value) {
      records.set(key, value);
    },
  };
}

const LEDGER_STATES: readonly LedgerState[] = [
  'APPROVED', 'REVOKED', 'POLICY_CHANGED', 'ABSENT', 'INCOMPLETE', 'INVALID',
];

// -------------------------------------------------- fixture and derivation tests

test('valid approval fixture parses and its derived fields are self-consistent', () => {
  const parsed = assertAccepted(parseApprovalEvent(approval, EXPECTED_APPROVAL), 'approval fixture');
  assert.deepEqual(parsed, approval);
  assert.equal(approval.schemaVersion, APPROVAL_LEDGER_SCHEMA_VERSION);
  assert.equal(approval.approvalId, approvalIdFor(identity, digests.policyDigest));
  assert.equal(approval.operationId, approvalOperationIdFor(approval.approvalId));
  assert.equal(approval.operationId, approval.approvalId);
  assert.equal(approval.approvalReference, approvalReferenceFor(approval.approvalId));
  assert.equal(approval.approvalTimestamp, APPROVAL_TIMESTAMP);
  assert.equal(approval.approvalPropertyVersion, SOURCE.propertyVersion);
  assert.equal(approval.confluencePropertyVersion, SOURCE.propertyVersion);
});

test('valid revocation fixture parses and binds to the exact approval record', () => {
  const parsed = assertAccepted(parseRevocationEvent(revocation, EXPECTED_REVOCATION), 'revocation fixture');
  assert.deepEqual(parsed, revocation);
  assert.equal(revocation.revocationId, revocationIdFor(approval.approvalId));
  assert.equal(revocation.operationId, revocation.revocationId);
  assert.equal(revocation.revocationReference, revocationReferenceFor(revocation.revocationId));
  assert.equal(revocation.approvalId, approval.approvalId);
  assert.equal(revocation.reason, 'superseded by GOV-8');
});

test('valid approved, revoked and absent pointer fixtures parse', () => {
  assert.deepEqual(
    assertAccepted(parseActivePointer(pointer, EXPECTED_POINTER), 'approved pointer'),
    pointer,
  );
  assert.equal(pointer.lastOperationId, approval.operationId);
  assert.equal(pointer.approvalId, approval.approvalId);
  assert.equal(pointer.pointerRevisionId, approvedPointerRevisionId({
    scopeHash: identity.scopeHash,
    issueHash: identity.issueHash,
    approvalId: approval.approvalId,
    policyDigest: approval.policyDigest,
  }));

  assert.deepEqual(
    assertAccepted(parseActivePointer(revokedPointer, EXPECTED_POINTER), 'revoked pointer'),
    revokedPointer,
  );
  assert.equal(revokedPointer.revocationId, revocation.revocationId);
  assert.equal(revokedPointer.lastOperationId, revocation.revocationId);
  assert.notEqual(revokedPointer.lastOperationId, approval.operationId);
  assert.equal(revokedPointer.revokedAt, revocation.revocationTimestamp);
  assert.equal(revokedPointer.revokedBy, revocation.revokerAccountId);
  assert.equal(revokedPointer.pointerRevisionId, revokedPointerRevisionId({
    scopeHash: identity.scopeHash,
    issueHash: identity.issueHash,
    approvalId: approval.approvalId,
    revocationId: revocation.revocationId,
    policyDigest: approval.policyDigest,
  }));

  assert.deepEqual(
    assertAccepted(parseActivePointer(ABSENT_POINTER, EXPECTED_POINTER), 'absent pointer'),
    ABSENT_POINTER,
  );
  assert.equal(ABSENT_POINTER.approvalId, undefined);
  assert.equal(ABSENT_POINTER.revocationId, undefined);
});

test('approvalIdFor is deterministic and content-addressed; different content yields a different id', () => {
  assert.equal(approvalIdFor(identity, digests.policyDigest), approval.approvalId);
  assert.equal(approvalIdFor(identity, digests.policyDigest), approvalIdFor(identity, digests.policyDigest));
  assert.match(approvalIdFor(identity, digests.policyDigest), /^[0-9a-f]{64}$/);
  assert.notEqual(approvalIdFor(identity, WRONG_HASH_A), approval.approvalId);
  assert.notEqual(approvalIdFor(identity, altRulesDigests.policyDigest), approval.approvalId);
  assert.notEqual(altRulesApproval.approvalId, approval.approvalId);
  assert.notEqual(altContractApproval.approvalId, approval.approvalId);
  assert.notEqual(altStatusApproval.approvalId, approval.approvalId);
  assert.notEqual(altPageApproval.approvalId, approval.approvalId);

  const otherIssueMapping: Mapping = { issueKey: 'GOV-8', pageId: MAPPING.pageId };
  const otherIssue = ledgerIdentity(ADDRESS, otherIssueMapping, INSTALLATION);
  const otherInstallation = ledgerIdentity(ADDRESS, MAPPING, 'inst-other');
  const otherAddress = ledgerIdentity(
    { workspaceUuid: ADDRESS.workspaceUuid, repositoryUuid: '{00000000-0000-4000-8000-000000000000}' },
    MAPPING,
    INSTALLATION,
  );
  assert.notEqual(approvalIdFor(otherIssue, digests.policyDigest), approval.approvalId);
  assert.notEqual(approvalIdFor(otherInstallation, digests.policyDigest), approval.approvalId);
  assert.notEqual(approvalIdFor(otherAddress, digests.policyDigest), approval.approvalId);
});

test('approval operation identity is independent of approver and timestamp metadata', () => {
  const sameContentOtherActor = buildApprovalEvent({
    identity,
    mapping: MAPPING,
    contract: CONTRACT,
    source: SOURCE,
    digests,
    approverAccountId: APPROVER_B,
    at: new Date('2026-02-01T00:00:00.000Z'),
  });
  assert.equal(sameContentOtherActor.approvalId, approval.approvalId);
  assert.equal(sameContentOtherActor.operationId, approval.operationId);
  assert.equal(sameContentOtherActor.approvalReference, approval.approvalReference);
  assert.equal(sameContentOtherActor.policyDigest, approval.policyDigest);
  assert.notEqual(sameContentOtherActor.approverAccountId, approval.approverAccountId);
  assert.notEqual(sameContentOtherActor.approvalTimestamp, approval.approvalTimestamp);
});

test('revocation identity derives only from the approval id and is stable', () => {
  assert.equal(revocationIdFor(approval.approvalId), revocation.revocationId);
  assert.equal(revocationIdFor(approval.approvalId), revocationIdFor(approval.approvalId));
  assert.notEqual(revocationIdFor(approval.approvalId), revocationIdFor(altRulesApproval.approvalId));
  assert.notEqual(revocationIdFor(approval.approvalId), approval.approvalId);
  assert.match(revocation.revocationId, /^[0-9a-f]{64}$/);
});

// --------------------------------------------------------- computePolicyDigests

test('computePolicyDigests is deterministic and returns three distinct 64-hex digests', () => {
  const again = computeWith();
  assert.deepEqual(again, digests);
  for (const digest of [digests.contractDigest, digests.rulesDigest, digests.policyDigest]) {
    assert.match(digest, /^[0-9a-f]{64}$/);
  }
  assert.notEqual(digests.contractDigest, digests.rulesDigest);
  assert.notEqual(digests.contractDigest, digests.policyDigest);
  assert.notEqual(digests.rulesDigest, digests.policyDigest);
});

test('computePolicyDigests ignores rules array order and object key order', () => {
  const reordered = computeWith({ rules: [RULE_REQUIRED_TESTS, RULE_NO_SECRETS] });
  assert.equal(reordered.rulesDigest, digests.rulesDigest);
  assert.equal(reordered.policyDigest, digests.policyDigest);
  assert.equal(reordered.contractDigest, digests.contractDigest);

  const reorderedKeys = computeWith({
    rules: [
      { severity: RULE_NO_SECRETS.severity, pattern: RULE_NO_SECRETS.pattern, kind: RULE_NO_SECRETS.kind, id: RULE_NO_SECRETS.id },
      { severity: RULE_REQUIRED_TESTS.severity, pattern: RULE_REQUIRED_TESTS.pattern, kind: RULE_REQUIRED_TESTS.kind, id: RULE_REQUIRED_TESTS.id },
    ],
  });
  assert.equal(reorderedKeys.rulesDigest, digests.rulesDigest);
  assert.equal(reorderedKeys.policyDigest, digests.policyDigest);
});

test('computePolicyDigests: every rule-content change changes rulesDigest and policyDigest only', () => {
  const variants: ReadonlyArray<readonly [string, PolicyDigestInput['rules']]> = [
    ['rule pattern', [{ ...RULE_NO_SECRETS, pattern: 'AKIA[0-9A-Z]{17}' }, RULE_REQUIRED_TESTS]],
    ['rule severity', [{ ...RULE_NO_SECRETS, severity: 'ADVISORY' }, RULE_REQUIRED_TESTS]],
    ['rule id', [{ ...RULE_NO_SECRETS, id: 'no-secrets-renamed' }, RULE_REQUIRED_TESTS]],
    ['rule kind', [{ ...RULE_NO_SECRETS, kind: 'requiredPath' }, RULE_REQUIRED_TESTS]],
    ['extra rule property', [{ ...RULE_NO_SECRETS, note: 'extra' }, RULE_REQUIRED_TESTS]],
    ['added rule', [...RULES, { id: 'extra', kind: 'requiredPath', pattern: 'docs/**', severity: 'ADVISORY' }]],
    ['removed rule', [RULE_NO_SECRETS]],
    ['empty rules', []],
  ];
  for (const [label, rules] of variants) {
    const changedDigests = computeWith({ rules });
    assert.notEqual(changedDigests.rulesDigest, digests.rulesDigest, `${label}: rulesDigest must change`);
    assert.notEqual(changedDigests.policyDigest, digests.policyDigest, `${label}: policyDigest must change`);
    assert.equal(changedDigests.contractDigest, digests.contractDigest, `${label}: contractDigest must not change`);
  }
});

test('computePolicyDigests rejects a contract for a different issue, and hashes the issue binding', () => {
  assertThrowsLike(
    () => computeWith({ contract: { ...CONTRACT, issueKey: 'GOV-8' } }),
    /issue key/i,
    'contract.issueKey disagrees with mapping/identity',
  );

  // With a matching mapping/identity the issue-key change is observable in all three digests.
  const altMapping: Mapping = { issueKey: 'GOV-8', pageId: MAPPING.pageId };
  const altIdentity = ledgerIdentity(ADDRESS, altMapping, INSTALLATION);
  const otherIssue = computeWith({
    identity: altIdentity,
    mapping: altMapping,
    contract: { ...CONTRACT, issueKey: 'GOV-8' },
  });
  assert.notEqual(otherIssue.contractDigest, digests.contractDigest);
  assert.notEqual(otherIssue.rulesDigest, digests.rulesDigest);
  assert.notEqual(otherIssue.policyDigest, digests.policyDigest);
});

test('computePolicyDigests: contract changes that do not trip the issue-key guard change contractDigest and policyDigest only', () => {
  const variants: ReadonlyArray<readonly [string, JiraChangeContract]> = [
    ['contract version', { ...CONTRACT, version: CONTRACT.version + 1 }],
    ['authorizedPaths', { ...CONTRACT, authorizedPaths: ['src/**', 'docs/**'] }],
    ['protectedPaths', { ...CONTRACT, protectedPaths: ['infra/**', 'secrets/**'] }],
    ['approvedCategories', { ...CONTRACT, approvedCategories: ['feature', 'config'] }],
    ['requiredApprovers order', { ...CONTRACT, requiredApprovers: [APPROVER_B, APPROVER_A] }],
    ['requiredApprovers content', { ...CONTRACT, requiredApprovers: [APPROVER_A] }],
    ['expiresAt', { ...CONTRACT, expiresAt: '2031-01-01T00:00:00Z' }],
    ['state', { ...CONTRACT, state: 'EXPIRED' }],
    ['authorizedBy.accountId', { ...CONTRACT, authorizedBy: { ...CONTRACT.authorizedBy, accountId: APPROVER_B } }],
    ['authorizedBy.at', { ...CONTRACT, authorizedBy: { ...CONTRACT.authorizedBy, at: '2026-01-01T00:00:01Z' } }],
    ['authorizedBy.transitionId', { ...CONTRACT, authorizedBy: { ...CONTRACT.authorizedBy, transitionId: 'wf-transition-43' } }],
    ['authorizedBy.status', { ...CONTRACT, authorizedBy: { ...CONTRACT.authorizedBy, status: 'Rejected' } }],
    ['authorizedBy.approvalContractVersion', { ...CONTRACT, authorizedBy: { ...CONTRACT.authorizedBy, approvalContractVersion: 3 } }],
  ];
  for (const [label, contract] of variants) {
    const changedDigests = computeWith({ contract });
    assert.notEqual(changedDigests.contractDigest, digests.contractDigest, `${label}: contractDigest must change`);
    assert.notEqual(changedDigests.policyDigest, digests.policyDigest, `${label}: policyDigest must change`);
    assert.equal(changedDigests.rulesDigest, digests.rulesDigest, `${label}: rulesDigest must not change`);
  }
});

test('computePolicyDigests: claim, status, source, property version and installation changes alter the expected digests', () => {
  const claimVariants: ReadonlyArray<readonly [string, ApprovalSourceClaim]> = [
    ['claim accountId', { ...CLAIM, accountId: APPROVER_B }],
    ['claim transitionId', { ...CLAIM, transitionId: 'wf-transition-43' }],
    ['claim at', { ...CLAIM, at: '2026-01-02T03:04:05.679Z' }],
  ];
  for (const [label, claim] of claimVariants) {
    const changedDigests = computeWith({ approval: claim });
    assert.notEqual(changedDigests.rulesDigest, digests.rulesDigest, `${label}: rulesDigest must change`);
    assert.notEqual(changedDigests.policyDigest, digests.policyDigest, `${label}: policyDigest must change`);
    assert.equal(changedDigests.contractDigest, digests.contractDigest, `${label}: contractDigest must not change`);
  }

  const statusDigests = computeWith({ approvedStatus: 'Rejected' });
  assert.notEqual(statusDigests.rulesDigest, digests.rulesDigest);
  assert.notEqual(statusDigests.policyDigest, digests.policyDigest);
  assert.equal(statusDigests.contractDigest, digests.contractDigest);

  // confluencePageId is bound into both the contract digest and the rules digest.
  const altPage = computeWith({ mapping: ALT_MAPPING, source: ALT_PAGE_SOURCE });
  assert.notEqual(altPage.rulesDigest, digests.rulesDigest);
  assert.notEqual(altPage.policyDigest, digests.policyDigest);
  assert.notEqual(altPage.contractDigest, digests.contractDigest);

  const altPropertySource: SourceBinding = { ...SOURCE, propertyId: 'property-8' };
  const altProperty = computeWith({ source: altPropertySource });
  assert.notEqual(altProperty.rulesDigest, digests.rulesDigest);
  assert.notEqual(altProperty.policyDigest, digests.policyDigest);
  assert.equal(altProperty.contractDigest, digests.contractDigest);

  const altVersionSource: SourceBinding = { ...SOURCE, propertyVersion: 8 };
  const altVersionClaim: ApprovalSourceClaim = { ...CLAIM, approvalPropertyVersion: 8 };
  const altVersion = computeWith({ source: altVersionSource, approval: altVersionClaim });
  assert.notEqual(altVersion.rulesDigest, digests.rulesDigest);
  assert.notEqual(altVersion.policyDigest, digests.policyDigest);
  assert.equal(altVersion.contractDigest, digests.contractDigest);

  // A different Jira issue changes scopeHash/issueHash, so all three digests move.
  const otherIssueMapping: Mapping = { issueKey: 'GOV-8', pageId: MAPPING.pageId };
  const otherIssueIdentity = ledgerIdentity(ADDRESS, otherIssueMapping, INSTALLATION);
  const otherIssue = computeWith({
    identity: otherIssueIdentity,
    mapping: otherIssueMapping,
    contract: { ...CONTRACT, issueKey: 'GOV-8' },
  });
  assert.notEqual(otherIssue.contractDigest, digests.contractDigest);
  assert.notEqual(otherIssue.rulesDigest, digests.rulesDigest);
  assert.notEqual(otherIssue.policyDigest, digests.policyDigest);

  // A different installation changes the identity binding, so all three digests move even though
  // the property key/page/contract content are unchanged.
  const otherInstallation = computeWith({ identity: ledgerIdentity(ADDRESS, MAPPING, 'inst-other') });
  assert.notEqual(otherInstallation.contractDigest, digests.contractDigest);
  assert.notEqual(otherInstallation.rulesDigest, digests.rulesDigest);
  assert.notEqual(otherInstallation.policyDigest, digests.policyDigest);
});

test('computePolicyDigests throws when mapping and contract disagree on the issue', () => {
  assertThrowsLike(
    () => computeWith({ mapping: { issueKey: 'GOV-8', pageId: MAPPING.pageId } }),
    /issue key/i,
    'mapping.issueKey disagrees with contract.issueKey',
  );
  assertThrowsLike(
    () => computeWith({ contract: { ...CONTRACT, issueKey: 'GOV-8' } }),
    /issue key/i,
    'contract.issueKey disagrees with mapping.issueKey',
  );
});

test('computePolicyDigests rejects a caller-supplied identity that is not self-consistent', () => {
  assertThrowsLike(
    () => computeWith({ identity: { ...identity, jiraIssueKey: 'GOV-8' } }),
    /does not match the ledger identity issue/,
    'identity.jiraIssueKey names a different issue than mapping.issueKey',
  );
  assertThrowsLike(
    () => computeWith({ identity: { ...identity, scopeHash: WRONG_HASH_A } }),
    /scopeHash does not match its installation, workspace and repository/,
    'identity.scopeHash is not derived from its own installation/workspace/repository',
  );
  assertThrowsLike(
    () => computeWith({ identity: { ...identity, issueHash: WRONG_HASH_B } }),
    /issueHash does not match its scope and issue/,
    'identity.issueHash is not derived from its scope and issue key',
  );
  const swappedScope = ledgerIdentity(
    { workspaceUuid: ADDRESS.workspaceUuid, repositoryUuid: '{00000000-0000-4000-8000-000000000000}' },
    MAPPING,
    INSTALLATION,
  );
  assertThrowsLike(
    () => computeWith({ identity: { ...swappedScope, scopeHash: identity.scopeHash } }),
    /scopeHash does not match its installation, workspace and repository/,
    'scopeHash borrowed from another repository',
  );
});

test('computePolicyDigests throws when source property key, page or property version is wrong', () => {
  assertThrowsLike(
    () => computeWith({ source: { ...SOURCE, propertyKey: 'scope-sentinel-contract' } }),
    /property key/i,
    'wrong rules property key',
  );
  assertThrowsLike(
    () => computeWith({ mapping: ALT_MAPPING, source: SOURCE }),
    /page id|mapping/i,
    'source pageId disagrees with mapping.pageId',
  );
  assertThrowsLike(
    () => computeWith({ source: { ...SOURCE, pageId: '999999' } }),
    /page id|mapping/i,
    'source pageId disagrees with mapping while mapping is unchanged',
  );
  for (const [label, propertyVersion] of [
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ['numeric string', '7'],
  ] as const) {
    assertThrowsLike(
      () => computeWith({
        source: { ...SOURCE, propertyVersion: propertyVersion as number },
        approval: { ...CLAIM, approvalPropertyVersion: propertyVersion as number },
      }),
      /property version/i,
      `source propertyVersion ${label}`,
    );
  }
});

test('computePolicyDigests throws when the claim approvalPropertyVersion disagrees with the actual source version', () => {
  for (const [label, claimVersion] of [
    ['8', 8],
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ['numeric string', '7'],
  ] as const) {
    assertThrowsLike(
      () => computeWith({ approval: { ...CLAIM, approvalPropertyVersion: claimVersion as number } }),
      /property version/i,
      `claim approvalPropertyVersion ${label}`,
    );
  }
});

test('computePolicyDigests rejects a top-level approvalPropertyVersion that disagrees with the approval claim', () => {
  // The top-level field used to be ignored entirely. It is still bound to the same version the
  // approval claim carries and the source actually has.
  for (const [label, topLevelVersion] of [
    ['next version', SOURCE.propertyVersion + 1],
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
  ] as const) {
    assertThrowsLike(
      () => computeWith({ approvalPropertyVersion: topLevelVersion as number }),
      /approvalPropertyVersion \(.*\) disagrees with the approval claim's property version \(.*\)/,
      `top-level approvalPropertyVersion ${label}`,
    );
  }

  // A matching top-level value is accepted and yields the same digests.
  assert.deepEqual(computeWith({ approvalPropertyVersion: SOURCE.propertyVersion }), digests, 'matching top-level version');
});

test('computePolicyDigests throws for invalid contractVersion and approvalContractVersion', () => {
  for (const [label, contractVersion] of [
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['numeric string', '3'],
  ] as const) {
    assertThrowsLike(
      () => computeWith({ contract: { ...CONTRACT, version: contractVersion as number } }),
      /contractVersion|contract version/i,
      `contract.version ${label}`,
    );
  }
  for (const [label, approvalContractVersion] of [
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['numeric string', '2'],
  ] as const) {
    assertThrowsLike(
      () => computeWith({
        contract: {
          ...CONTRACT,
          authorizedBy: { ...CONTRACT.authorizedBy, approvalContractVersion: approvalContractVersion as number },
        },
      }),
      /contractVersion|contract version/i,
      `authorizedBy.approvalContractVersion ${label}`,
    );
  }
});

test('computePolicyDigests throws for an empty, non-string or whitespace-only approvedStatus', () => {
  for (const [label, approvedStatus] of [
    ['empty string', ''],
    ['spaces only', '   '],
    ['tab and newline only', '\t\n'],
    ['number', 42],
    ['null', null],
    ['object', { status: 'Approved' }],
  ] as const) {
    assertThrowsLike(
      () => computePolicyDigests({
        identity,
        mapping: MAPPING,
        contract: CONTRACT,
        approvedStatus: approvedStatus as unknown as string,
        approval: CLAIM,
        source: SOURCE,
        rules: RULES,
        approvalPropertyVersion: SOURCE.propertyVersion,
      }),
      /status/i,
      `approvedStatus ${label}`,
    );
  }
});


// ------------------------------------------------------------ parseApprovalEvent

for (const [label, value] of BAD_ROOTS) {
  test(`parseApprovalEvent rejects a non-object root: ${label}`, () => {
    assertRejected(parseApprovalEvent(value, EXPECTED_APPROVAL), /approval event is not an object/, label);
  });
}

for (const [label, value] of BAD_SCHEMA_VERSIONS) {
  test(`parseApprovalEvent rejects schemaVersion ${label}`, () => {
    assertRejected(
      parseApprovalEvent(changed(approval, 'schemaVersion', value), EXPECTED_APPROVAL),
      /approval event has unsupported schemaVersion/,
      label,
    );
  });
}

for (const [label, value] of BAD_EVENT_TYPES) {
  test(`parseApprovalEvent rejects eventType ${label}`, () => {
    assertRejected(
      parseApprovalEvent(changed(approval, 'eventType', value), EXPECTED_APPROVAL),
      /approval event eventType must be APPROVED/,
      label,
    );
  });
}

for (const field of APPROVAL_EVENT_FIELDS) {
  test(`parseApprovalEvent rejects an approval event missing ${field}`, () => {
    const pattern = field === 'schemaVersion'
      ? /unsupported schemaVersion/
      : field === 'eventType'
        ? /eventType must be APPROVED/
        : new RegExp(`approval event\\.${field}`);
    assertRejected(parseApprovalEvent(without(approval, field), EXPECTED_APPROVAL), pattern, field);
  });
}

for (const [label, field, value] of [
  ['unknown field', 'unexpected', true],
  ['revocation reason smuggled onto an approval', 'reason', 'superseded'],
  ['revocation id smuggled onto an approval', 'revocationId', FORGED_HASH],
  ['revoker smuggled onto an approval', 'revokerAccountId', REVOKER],
] as const) {
  test(`parseApprovalEvent rejects extra field: ${label}`, () => {
    assertRejected(
      parseApprovalEvent(changed(approval, field, value), EXPECTED_APPROVAL),
      new RegExp(`approval event has an unexpected field "${field}"`),
      label,
    );
  });
}

const APPROVAL_HASH_FIELDS = [
  'approvalId', 'operationId', 'scopeHash', 'issueHash', 'contractDigest', 'rulesDigest', 'policyDigest',
] as const;

for (const field of APPROVAL_HASH_FIELDS) {
  test(`parseApprovalEvent rejects malformed ${field}`, () => {
    const pattern = new RegExp(`approval event\\.${field} must be a lowercase 64-hex digest`);
    for (const [label, value] of BAD_HASHES) {
      assertRejected(parseApprovalEvent(changed(approval, field, value), EXPECTED_APPROVAL), pattern, `${field}: ${label}`);
    }
    assertRejected(parseApprovalEvent(changed(approval, field, undefined), EXPECTED_APPROVAL), pattern, `${field}: present but undefined`);
  });
}

test('parseApprovalEvent rejects a well-formed but wrong scopeHash or issueHash', () => {
  assertRejected(
    parseApprovalEvent(changed(approval, 'scopeHash', WRONG_HASH_A), EXPECTED_APPROVAL),
    /approval event\.scopeHash does not match this repository scope/,
    'wrong scopeHash',
  );
  assertRejected(
    parseApprovalEvent(changed(approval, 'issueHash', WRONG_HASH_B), EXPECTED_APPROVAL),
    /approval event\.issueHash does not match this issue/,
    'wrong issueHash',
  );
});

const FORGED_APPROVAL_ID_RECORD: Raw = {
  ...approval,
  approvalId: FORGED_HASH,
  operationId: approvalOperationIdFor(FORGED_HASH),
  approvalReference: approvalReferenceFor(FORGED_HASH),
};

test('parseApprovalEvent rejects a self-consistent approvalId that is not derived from the content', () => {
  assertRejected(
    parseApprovalEvent(FORGED_APPROVAL_ID_RECORD, STRUCTURAL_APPROVAL),
    /approval event\.approvalId is not derived from this approval content/,
    'forged approvalId with matching operationId and reference',
  );
});

test('parseApprovalEvent rejects a record that names a different approval than the pointer', () => {
  // The forged record is internally consistent (operationId/reference derive from the forged id);
  // only the expected approvalId (the pointer's index entry) disagrees.
  assertRejected(
    parseApprovalEvent(FORGED_APPROVAL_ID_RECORD, EXPECTED_APPROVAL),
    /approval event\.approvalId does not match the active pointer/,
    'pointer names the original approval, record names a forged one',
  );
});

test('parseApprovalEvent rejects a well-formed but wrong operationId', () => {
  assertRejected(
    parseApprovalEvent(changed(approval, 'operationId', FORGED_HASH), EXPECTED_APPROVAL),
    /approval event\.operationId does not correspond to the approval/,
    'wrong operationId',
  );
});

test('parseApprovalEvent rejects a well-formed but wrong approvalReference', () => {
  assertRejected(
    parseApprovalEvent(changed(approval, 'approvalReference', 'FORGED-REFERENCE'), EXPECTED_APPROVAL),
    /approval event\.approvalReference does not correspond to the approval/,
    'wrong approvalReference',
  );
});

test('parseApprovalEvent rejects raw digest fields that do not hash to the policy digest', () => {
  for (const field of ['contractDigest', 'rulesDigest', 'policyDigest'] as const) {
    assertRejected(
      parseApprovalEvent(changed(approval, field, ZERO_HASH), EXPECTED_APPROVAL),
      /approval event\.policyDigest is not the digest of its content fields/,
      `${field} tampered without recomputing policyDigest`,
    );
  }
});

test('parseApprovalEvent rejects contract content that does not match the current contract digest', () => {
  assertRejected(
    parseApprovalEvent(approval, { ...EXPECTED_APPROVAL, digests: { ...digests, contractDigest: ZERO_HASH } }),
    /approval event contract content does not match the current contract/,
    'expected contractDigest differs',
  );
  // Internally consistent record whose contract version differs from current evidence.
  assertRejected(
    parseApprovalEvent(altContractApproval, DIGESTS_ONLY_APPROVAL),
    /approval event contract content does not match the current contract/,
    'record built for a different contract',
  );
});

test('parseApprovalEvent rejects rules/approval content that does not match the current source', () => {
  assertRejected(
    parseApprovalEvent(approval, { ...EXPECTED_APPROVAL, digests: { ...digests, rulesDigest: ZERO_HASH } }),
    /approval event rules\/approval content does not match the current source/,
    'expected rulesDigest differs',
  );
  assertRejected(
    parseApprovalEvent(altRulesApproval, DIGESTS_ONLY_APPROVAL),
    /approval event rules\/approval content does not match the current source/,
    'record built for different rules',
  );
  assertRejected(
    parseApprovalEvent(altStatusApproval, DIGESTS_ONLY_APPROVAL),
    /approval event rules\/approval content does not match the current source/,
    'record built for a different approved status',
  );
});

test('parseApprovalEvent rejects a policy digest that does not match the current source', () => {
  // Changing only the expected policyDigest leaves contractDigest and rulesDigest matching, so the
  // failure is specifically the policy binding (a hash of both digests plus the binding metadata).
  assertRejected(
    parseApprovalEvent(approval, { ...EXPECTED_APPROVAL, digests: { ...digests, policyDigest: ZERO_HASH } }),
    /approval event policy binding does not match the current source/,
    'expected policyDigest differs',
  );
});

test('parseApprovalEvent rejects a record whose contract version differs from the current contract', () => {
  assertRejected(
    parseApprovalEvent(approval, { ...EXPECTED_APPROVAL, contractVersion: CONTRACT.version + 1 }),
    /approval event contract version does not match the current contract/,
    'expected contractVersion differs',
  );
});

test('parseApprovalEvent rejects a record whose approval contract version differs from the current contract', () => {
  assertRejected(
    parseApprovalEvent(approval, {
      ...EXPECTED_APPROVAL,
      approvalContractVersion: CONTRACT.authorizedBy.approvalContractVersion + 1,
    }),
    /approval event approval contract version does not match the current contract/,
    'expected approvalContractVersion differs',
  );
});

test('parseApprovalEvent rejects a source binding whose page or property disagrees with current evidence', () => {
  const cases: ReadonlyArray<readonly [string, SourceBinding, RegExp]> = [
    ['pageId', { ...SOURCE, pageId: '999999' }, /approval event\.confluencePageId does not match the current source/],
    ['propertyKey', { ...SOURCE, propertyKey: 'scope-sentinel-contract' }, /approval event\.confluencePropertyKey does not match the current source/],
    ['propertyId', { ...SOURCE, propertyId: 'property-8' }, /approval event\.confluencePropertyId does not match the current source/],
    ['propertyVersion', { ...SOURCE, propertyVersion: 8 }, /approval event\.confluencePropertyVersion does not match the current source/],
  ];
  for (const [label, source, pattern] of cases) {
    assertRejected(
      parseApprovalEvent(approval, { ...SOURCE_ONLY_APPROVAL, source }),
      pattern,
      `current source ${label} differs`,
    );
  }
});

test('parseApprovalEvent rejects a record mapped to a different Confluence page', () => {
  assertRejected(
    parseApprovalEvent(approval, { ...SOURCE_ONLY_APPROVAL, mapping: ALT_MAPPING }),
    /approval event\.confluencePageId does not match the mapped page/,
    'mapping names page 999999, record names page 524291',
  );
});

for (const field of ['installationId', 'workspaceUuid', 'repositoryUuid'] as const) {
  test(`parseApprovalEvent rejects malformed ${field}`, () => {
    const pattern = new RegExp(`approval event\\.${field} (?:must be a non-empty string|is too long|contains control characters)`);
    for (const [label, value] of BAD_TEXT_VALUES) {
      assertRejected(parseApprovalEvent(changed(approval, field, value), EXPECTED_APPROVAL), pattern, `${field}: ${label}`);
    }
  });
}

test('parseApprovalEvent rejects identity fields that belong to another installation, workspace or repository', () => {
  assertRejected(
    parseApprovalEvent(changed(approval, 'installationId', 'inst-other'), EXPECTED_APPROVAL),
    /approval event\.installationId does not match this installation/,
    'other installation',
  );
  assertRejected(
    parseApprovalEvent(changed(approval, 'workspaceUuid', '{00000000-0000-4000-8000-000000000000}'), EXPECTED_APPROVAL),
    /approval event\.workspaceUuid does not match this workspace/,
    'other workspace',
  );
  assertRejected(
    parseApprovalEvent(changed(approval, 'repositoryUuid', '{00000000-0000-4000-8000-000000000001}'), EXPECTED_APPROVAL),
    /approval event\.repositoryUuid does not match this repository/,
    'other repository',
  );
  assertRejected(
    parseApprovalEvent(changed(approval, 'jiraIssueKey', 'GOV-8'), EXPECTED_APPROVAL),
    /approval event\.jiraIssueKey does not match this issue/,
    'other issue',
  );
});

test('parseApprovalEvent rejects malformed jiraIssueKey', () => {
  for (const [label, value] of BAD_ISSUE_KEYS) {
    assertRejected(
      parseApprovalEvent(changed(approval, 'jiraIssueKey', value), EXPECTED_APPROVAL),
      /approval event\.jiraIssueKey is not a valid Jira issue key/,
      label,
    );
  }
});

test('parseApprovalEvent rejects malformed confluencePageId', () => {
  for (const [label, value] of BAD_PAGE_IDS) {
    assertRejected(
      parseApprovalEvent(changed(approval, 'confluencePageId', value), EXPECTED_APPROVAL),
      /approval event\.confluencePageId is not a valid page id/,
      label,
    );
  }
});

test('parseApprovalEvent rejects a page that differs from the mapped page', () => {
  assertRejected(
    parseApprovalEvent(changed(approval, 'confluencePageId', '999999'), EXPECTED_APPROVAL),
    /approval event\.confluencePageId does not match the mapped page/,
    'raw record page differs from mapping',
  );
});

test('parseApprovalEvent rejects a wrong Confluence property key', () => {
  assertRejected(
    parseApprovalEvent(changed(approval, 'confluencePropertyKey', 'scope-sentinel-contract'), EXPECTED_APPROVAL),
    /approval event\.confluencePropertyKey must be scope-sentinel-rules/,
    'contract property key used as rules key',
  );
});

for (const field of ['installationId', 'workspaceUuid', 'repositoryUuid', 'confluencePropertyKey', 'confluencePropertyId'] as const) {
  test(`parseApprovalEvent rejects malformed text field ${field}`, () => {
    const pattern = new RegExp(`approval event\\.${field} (?:must be a non-empty string|is too long|contains control characters)`);
    for (const [label, value] of BAD_TEXT_VALUES) {
      assertRejected(parseApprovalEvent(changed(approval, field, value), EXPECTED_APPROVAL), pattern, `${field}: ${label}`);
    }
  });
}

for (const field of ['contractVersion', 'approvalContractVersion', 'approvalPropertyVersion', 'confluencePropertyVersion'] as const) {
  test(`parseApprovalEvent rejects invalid ${field}`, () => {
    const pattern = new RegExp(`approval event\\.${field} must be a positive integer`);
    for (const [label, value] of BAD_INTEGERS) {
      assertRejected(parseApprovalEvent(changed(approval, field, value), EXPECTED_APPROVAL), pattern, `${field}: ${label}`);
    }
  });
}

test('parseApprovalEvent rejects a self-consistent record whose contractVersion was changed without re-digesting', () => {
  assertRejected(
    parseApprovalEvent(changed(approval, 'contractVersion', CONTRACT.version + 1), EXPECTED_APPROVAL),
    /approval event\.policyDigest is not the digest of its content fields/,
    'raw contractVersion tampered',
  );
});

test('parseApprovalEvent rejects a self-consistent record whose approvalContractVersion was changed without re-digesting', () => {
  assertRejected(
    parseApprovalEvent(
      changed(approval, 'approvalContractVersion', CONTRACT.authorizedBy.approvalContractVersion + 1),
      EXPECTED_APPROVAL,
    ),
    /approval event\.policyDigest is not the digest of its content fields/,
    'raw approvalContractVersion tampered',
  );
});

test('parseApprovalEvent rejects approvalPropertyVersion that differs from the actual Confluence property version', () => {
  assertRejected(
    parseApprovalEvent(changed(approval, 'approvalPropertyVersion', 8), EXPECTED_APPROVAL),
    /approval event\.approvalPropertyVersion does not match the actual Confluence property version/,
    'claimed version 8, actual 7',
  );
});

test('parseApprovalEvent rejects confluencePropertyVersion that differs from the approval property version', () => {
  assertRejected(
    parseApprovalEvent(changed(approval, 'confluencePropertyVersion', 8), EXPECTED_APPROVAL),
    /approval event\.approvalPropertyVersion does not match the actual Confluence property version/,
    'actual version 8, approval version 7',
  );
});

test('parseApprovalEvent rejects every invalid approver account shape', () => {
  for (const [label, value] of BAD_ACCOUNTS) {
    assertRejected(
      parseApprovalEvent(changed(approval, 'approverAccountId', value), EXPECTED_APPROVAL),
      /approval event\.approverAccountId is not a valid account id/,
      label,
    );
  }
});

test('parseApprovalEvent rejects non-strict ISO timestamps', () => {
  for (const [label, value] of BAD_TIMESTAMPS) {
    assertRejected(
      parseApprovalEvent(changed(approval, 'approvalTimestamp', value), EXPECTED_APPROVAL),
      /approval event\.approvalTimestamp: must be (?:a real ISO 8601 instant|an ISO 8601 timestamp) with an explicit zone/,
      label,
    );
  }
});

test('parseApprovalEvent accepts a calendar-valid instant in each supported explicit-zone format', () => {
  const validTimestamps = [
    '2026-01-02T03:04:05Z',
    '2026-01-02T03:04:05.678Z',
    '2026-01-02T03:04:05+0000',
    '2026-01-02T03:04:05+05:30',
    '2026-01-02T03:04:05-08:00',
    '2026-01-02T03:04:05+23:59',
    '2026-01-02T03:04:05-2359',
    '2024-02-29T23:59:59Z',
  ];
  for (const timestamp of validTimestamps) {
    assertAccepted(
      parseApprovalEvent(changed(approval, 'approvalTimestamp', timestamp), EXPECTED_APPROVAL),
      timestamp,
    );
  }
});

test('parseApprovalEvent rejects malformed approvalReference shapes', () => {
  for (const [label, value] of BAD_REFERENCES) {
    assertRejected(
      parseApprovalEvent(changed(approval, 'approvalReference', value), EXPECTED_APPROVAL),
      /approval event\.approvalReference is not a valid reference/,
      label,
    );
  }
});


test('parseApprovalEvent rejects an otherwise valid record built for a different mapped page', () => {
  // altPageApproval is fully self-consistent for page 999999; against mapping page 524291 it must
  // not be treated as an approval of this page.
  assertRejected(
    parseApprovalEvent(altPageApproval, { identity, mapping: MAPPING }),
    /approval event\.confluencePageId does not match the mapped page/,
    'record for a different page',
  );
});

// --------------------------------------------------------- parseRevocationEvent

for (const [label, value] of BAD_ROOTS) {
  test(`parseRevocationEvent rejects a non-object root: ${label}`, () => {
    assertRejected(parseRevocationEvent(value, EXPECTED_REVOCATION), /revocation marker is not an object/, label);
  });
}

for (const [label, value] of BAD_SCHEMA_VERSIONS) {
  test(`parseRevocationEvent rejects schemaVersion ${label}`, () => {
    assertRejected(
      parseRevocationEvent(changed(revocation, 'schemaVersion', value), EXPECTED_REVOCATION),
      /revocation marker has unsupported schemaVersion/,
      label,
    );
  });
}

for (const [label, value] of [
  ['APPROVED', 'APPROVED'],
  ['wrong case', 'Revoked'],
  ['lowercase', 'revoked'],
  ['empty string', ''],
  ['null', null],
  ['undefined', undefined],
] as const) {
  test(`parseRevocationEvent rejects eventType ${label}`, () => {
    assertRejected(
      parseRevocationEvent(changed(revocation, 'eventType', value), EXPECTED_REVOCATION),
      /revocation marker eventType must be REVOKED/,
      label,
    );
  });
}

for (const field of REVOCATION_EVENT_FIELDS) {
  test(`parseRevocationEvent rejects a revocation marker missing ${field}`, () => {
    const pattern = field === 'schemaVersion'
      ? /unsupported schemaVersion/
      : field === 'eventType'
        ? /eventType must be REVOKED/
        : new RegExp(`revocation marker\\.${field}`);
    assertRejected(parseRevocationEvent(without(revocation, field), EXPECTED_REVOCATION), pattern, field);
  });
}

for (const [label, field, value] of [
  ['unknown field', 'unexpected', true],
  ['approver smuggled onto a revocation marker', 'approverAccountId', APPROVER_A],
  ['approval timestamp smuggled onto a revocation marker', 'approvalTimestamp', APPROVAL_TIMESTAMP],
  ['approval reference smuggled onto a revocation marker', 'approvalReference', approval.approvalReference],
  ['revocation of a different approval', 'extraApprovalId', FORGED_HASH],
] as const) {
  test(`parseRevocationEvent rejects extra field: ${label}`, () => {
    assertRejected(
      parseRevocationEvent(changed(revocation, field, value), EXPECTED_REVOCATION),
      new RegExp(`revocation marker has an unexpected field "${field}"`),
      label,
    );
  });
}

const REVOCATION_HASH_FIELDS = [
  'revocationId', 'operationId', 'approvalId', 'scopeHash', 'issueHash', 'contractDigest', 'rulesDigest', 'policyDigest',
] as const;

for (const field of REVOCATION_HASH_FIELDS) {
  test(`parseRevocationEvent rejects malformed ${field}`, () => {
    const pattern = new RegExp(`revocation marker\\.${field} must be a lowercase 64-hex digest`);
    for (const [label, value] of BAD_HASHES) {
      assertRejected(parseRevocationEvent(changed(revocation, field, value), EXPECTED_REVOCATION), pattern, `${field}: ${label}`);
    }
    assertRejected(parseRevocationEvent(changed(revocation, field, undefined), EXPECTED_REVOCATION), pattern, `${field}: present but undefined`);
  });
}

test('parseRevocationEvent rejects a revocationId that is self-consistent but not derived from the approval', () => {
  const forged: Raw = {
    ...revocation,
    revocationId: FORGED_HASH,
    operationId: FORGED_HASH,
    revocationReference: revocationReferenceFor(FORGED_HASH),
  };
  assertRejected(
    parseRevocationEvent(forged, EXPECTED_REVOCATION),
    /revocation marker\.revocationId is not derived from the approval/,
    'forged revocationId with matching operationId and reference',
  );
});

test('parseRevocationEvent rejects a marker whose approvalId does not name the expected approval', () => {
  assertRejected(
    parseRevocationEvent(changed(revocation, 'approvalId', FORGED_HASH), EXPECTED_REVOCATION),
    /revocation marker\.approvalId does not match the approval it revokes/,
    'raw approvalId names another approval',
  );
  assertRejected(
    parseRevocationEvent(revocation, { ...EXPECTED_REVOCATION, approvalId: FORGED_HASH }),
    /revocation marker\.approvalId does not match the approval it revokes/,
    'expectation names another approval',
  );
});

test('parseRevocationEvent rejects a well-formed but wrong operationId', () => {
  assertRejected(
    parseRevocationEvent(changed(revocation, 'operationId', FORGED_HASH), EXPECTED_REVOCATION),
    /revocation marker\.operationId does not correspond to the revocation/,
    'wrong operationId',
  );
});

test('parseRevocationEvent rejects a well-formed but wrong revocationReference', () => {
  assertRejected(
    parseRevocationEvent(changed(revocation, 'revocationReference', 'FORGED-REFERENCE'), EXPECTED_REVOCATION),
    /revocation marker\.revocationReference does not correspond to the revocation/,
    'wrong revocationReference',
  );
});

test('parseRevocationEvent rejects raw digest fields that do not hash to the policy digest', () => {
  for (const field of ['contractDigest', 'rulesDigest', 'policyDigest'] as const) {
    assertRejected(
      parseRevocationEvent(changed(revocation, field, ZERO_HASH), EXPECTED_REVOCATION),
      /revocation marker\.policyDigest is not the digest of its content fields/,
      `${field} tampered without recomputing policyDigest`,
    );
  }
});

test('parseRevocationEvent rejects a self-consistent marker whose contractVersion was changed without re-digesting', () => {
  assertRejected(
    parseRevocationEvent(changed(revocation, 'contractVersion', CONTRACT.version + 1), EXPECTED_REVOCATION),
    /revocation marker\.policyDigest is not the digest of its content fields/,
    'raw contractVersion tampered',
  );
});

test('parseRevocationEvent rejects a self-consistent marker whose approvalContractVersion was changed without re-digesting', () => {
  assertRejected(
    parseRevocationEvent(
      changed(revocation, 'approvalContractVersion', CONTRACT.authorizedBy.approvalContractVersion + 1),
      EXPECTED_REVOCATION,
    ),
    /revocation marker\.policyDigest is not the digest of its content fields/,
    'raw approvalContractVersion tampered',
  );
});

test('parseRevocationEvent rejects a marker bound to a different approval record', () => {
  // Every field that ties the marker to the approval record must match exactly. Mutating any one
  // of them in the expectation (the evidence the caller holds) must reject the marker.
  const mutations: ReadonlyArray<readonly [string, unknown]> = [
    ['approvalId', FORGED_HASH],
    ['scopeHash', WRONG_HASH_A],
    ['issueHash', WRONG_HASH_B],
    ['installationId', 'inst-other'],
    ['workspaceUuid', '{00000000-0000-4000-8000-000000000000}'],
    ['repositoryUuid', '{00000000-0000-4000-8000-000000000001}'],
    ['jiraIssueKey', 'GOV-8'],
    ['contractDigest', ZERO_HASH],
    ['rulesDigest', ZERO_HASH],
    ['policyDigest', ZERO_HASH],
    ['contractVersion', CONTRACT.version + 1],
    ['approvalContractVersion', CONTRACT.authorizedBy.approvalContractVersion + 1],
    ['approvalPropertyVersion', SOURCE.propertyVersion + 1],
    ['confluencePropertyVersion', SOURCE.propertyVersion + 1],
    ['confluencePageId', '999999'],
    ['confluencePropertyKey', 'scope-sentinel-contract'],
    ['confluencePropertyId', 'property-8'],
  ];
  for (const [field, value] of mutations) {
    const alteredApproval = { ...approval, [field]: value } as ApprovalEvent;
    assertRejected(
      parseRevocationEvent(revocation, { ...EXPECTED_REVOCATION, approval: alteredApproval }),
      new RegExp(`revocation marker\\.${field} does not match the approval it revokes`),
      `approval.${field} differs from the marker`,
    );
  }
});

test('parseRevocationEvent rejects a marker that does not match the current policy content', () => {
  const cases: ReadonlyArray<readonly [string, PolicyDigests]> = [
    ['contractDigest', { ...digests, contractDigest: ZERO_HASH }],
    ['rulesDigest', { ...digests, rulesDigest: ZERO_HASH }],
    ['policyDigest', { ...digests, policyDigest: ZERO_HASH }],
  ];
  for (const [label, expectedDigests] of cases) {
    assertRejected(
      parseRevocationEvent(revocation, { ...EXPECTED_REVOCATION, digests: expectedDigests }),
      /revocation marker does not match the current policy content/,
      `expected ${label} differs`,
    );
  }

  // A self-consistent marker and approval record for different rules still fails the current
  // content comparison.
  assertRejected(
    parseRevocationEvent(altRulesRevocation, {
      identity,
      mapping: MAPPING,
      approvalId: altRulesApproval.approvalId,
      approval: altRulesApproval,
      digests,
    }),
    /revocation marker does not match the current policy content/,
    'marker built for different rules',
  );
});

test('parseRevocationEvent rejects a marker whose identity fields belong to another scope', () => {
  const cases: ReadonlyArray<readonly [string, Raw, RegExp]> = [
    ['scopeHash', changed(revocation, 'scopeHash', WRONG_HASH_A), /revocation marker\.scopeHash does not match this repository scope/],
    ['issueHash', changed(revocation, 'issueHash', WRONG_HASH_B), /revocation marker\.issueHash does not match this issue/],
    ['installationId', changed(revocation, 'installationId', 'inst-other'), /revocation marker\.installationId does not match this installation/],
    ['workspaceUuid', changed(revocation, 'workspaceUuid', '{00000000-0000-4000-8000-000000000000}'), /revocation marker\.workspaceUuid does not match this workspace/],
    ['repositoryUuid', changed(revocation, 'repositoryUuid', '{00000000-0000-4000-8000-000000000001}'), /revocation marker\.repositoryUuid does not match this repository/],
    ['jiraIssueKey', changed(revocation, 'jiraIssueKey', 'GOV-8'), /revocation marker\.jiraIssueKey does not match this issue/],
  ];
  for (const [label, raw, pattern] of cases) {
    assertRejected(parseRevocationEvent(raw, EXPECTED_REVOCATION), pattern, label);
  }
});

for (const field of ['installationId', 'workspaceUuid', 'repositoryUuid', 'confluencePropertyKey', 'confluencePropertyId'] as const) {
  test(`parseRevocationEvent rejects malformed text field ${field}`, () => {
    const pattern = new RegExp(`revocation marker\\.${field} (?:must be a non-empty string|is too long|contains control characters)`);
    for (const [label, value] of BAD_TEXT_VALUES) {
      assertRejected(
        parseRevocationEvent(changed(revocation, field, value), EXPECTED_REVOCATION),
        pattern,
        `${field}: ${label}`,
      );
    }
  });
}

test('parseRevocationEvent rejects malformed jiraIssueKey', () => {
  for (const [label, value] of BAD_ISSUE_KEYS) {
    assertRejected(
      parseRevocationEvent(changed(revocation, 'jiraIssueKey', value), EXPECTED_REVOCATION),
      /revocation marker\.jiraIssueKey is not a valid Jira issue key/,
      label,
    );
  }
});

test('parseRevocationEvent rejects malformed confluencePageId', () => {
  for (const [label, value] of BAD_PAGE_IDS) {
    assertRejected(
      parseRevocationEvent(changed(revocation, 'confluencePageId', value), EXPECTED_REVOCATION),
      /revocation marker\.confluencePageId is not a valid page id/,
      label,
    );
  }
});

test('parseRevocationEvent rejects a page that differs from the mapped page', () => {
  assertRejected(
    parseRevocationEvent(changed(revocation, 'confluencePageId', '999999'), EXPECTED_REVOCATION),
    /revocation marker\.confluencePageId does not match the mapped page/,
    'raw record page differs from mapping',
  );
  assertRejected(
    parseRevocationEvent(revocation, { ...EXPECTED_REVOCATION, mapping: ALT_MAPPING }),
    /revocation marker\.confluencePageId does not match the mapped page/,
    'expectation mapping names page 999999',
  );
});

test('parseRevocationEvent rejects a wrong Confluence property key', () => {
  assertRejected(
    parseRevocationEvent(changed(revocation, 'confluencePropertyKey', 'scope-sentinel-contract'), EXPECTED_REVOCATION),
    /revocation marker\.confluencePropertyKey must be scope-sentinel-rules/,
    'contract property key used as rules key',
  );
});

test('parseRevocationEvent rejects approvalPropertyVersion that differs from the actual Confluence property version', () => {
  assertRejected(
    parseRevocationEvent(changed(revocation, 'approvalPropertyVersion', 8), EXPECTED_REVOCATION),
    /revocation marker\.approvalPropertyVersion does not match the actual Confluence property version/,
    'claimed version 8, actual 7',
  );
  assertRejected(
    parseRevocationEvent(changed(revocation, 'confluencePropertyVersion', 8), EXPECTED_REVOCATION),
    /revocation marker\.approvalPropertyVersion does not match the actual Confluence property version/,
    'actual version 8, approval version 7',
  );
});

for (const field of ['contractVersion', 'approvalContractVersion', 'approvalPropertyVersion', 'confluencePropertyVersion'] as const) {
  test(`parseRevocationEvent rejects invalid ${field}`, () => {
    const pattern = new RegExp(`revocation marker\\.${field} must be a positive integer`);
    for (const [label, value] of BAD_INTEGERS) {
      assertRejected(parseRevocationEvent(changed(revocation, field, value), EXPECTED_REVOCATION), pattern, `${field}: ${label}`);
    }
  });
}

test('parseRevocationEvent rejects every invalid revoker account shape', () => {
  for (const [label, value] of BAD_ACCOUNTS) {
    assertRejected(
      parseRevocationEvent(changed(revocation, 'revokerAccountId', value), EXPECTED_REVOCATION),
      /revocation marker\.revokerAccountId is not a valid account id/,
      label,
    );
  }
});

test('parseRevocationEvent rejects non-strict ISO revocationTimestamp values', () => {
  for (const [label, value] of BAD_TIMESTAMPS) {
    assertRejected(
      parseRevocationEvent(changed(revocation, 'revocationTimestamp', value), EXPECTED_REVOCATION),
      /revocation marker\.revocationTimestamp: must be (?:a real ISO 8601 instant|an ISO 8601 timestamp) with an explicit zone/,
      label,
    );
  }
});

test('parseRevocationEvent rejects malformed revocationReference shapes', () => {
  for (const [label, value] of BAD_REFERENCES) {
    assertRejected(
      parseRevocationEvent(changed(revocation, 'revocationReference', value), EXPECTED_REVOCATION),
      /revocation marker\.revocationReference is not a valid reference/,
      label,
    );
  }
});

test('parseRevocationEvent accepts an absent reason and reason lengths up to the 500 limit', () => {
  assertAccepted(parseRevocationEvent(without(revocation, 'reason'), EXPECTED_REVOCATION), 'absent reason');
  for (const length of [1, 500]) {
    assertAccepted(
      parseRevocationEvent(changed(revocation, 'reason', 'x'.repeat(length)), EXPECTED_REVOCATION),
      `reason of ${length} characters`,
    );
  }
});

test('parseRevocationEvent rejects invalid reasons when present', () => {
  for (const [label, value, pattern] of BAD_REASONS) {
    assertRejected(
      parseRevocationEvent(changed(revocation, 'reason', value), EXPECTED_REVOCATION),
      pattern,
      label,
    );
  }
  assertRejected(
    parseRevocationEvent(changed(revocation, 'reason', { text: 'superseded' }), EXPECTED_REVOCATION),
    /reason must be a non-empty string/,
    'object reason',
  );
  assertRejected(
    parseRevocationEvent(changed(revocation, 'reason', true), EXPECTED_REVOCATION),
    /reason must be a non-empty string/,
    'boolean reason',
  );
});

test('parseRevocationEvent rejects a builder-produced marker carrying a control character in its reason', () => {
  const unsafe = buildRevocationEvent({
    approval,
    revokerAccountId: REVOKER,
    at: REVOCATION_AT,
    reason: 'superseded\u0000by GOV-8',
  });
  assertRejected(
    parseRevocationEvent(unsafe, EXPECTED_REVOCATION),
    /revocation marker\.reason contains control characters/,
    'builder does not validate reason; parser must',
  );
});


// ----------------------------------------------------------- parseActivePointer

for (const [label, value] of BAD_ROOTS) {
  test(`parseActivePointer rejects a non-object root: ${label}`, () => {
    assertRejected(parseActivePointer(value, EXPECTED_POINTER), /active pointer is not an object/, label);
  });
}

test('parseActivePointer rejects empty and status-only truthy objects', () => {
  assertRejected(parseActivePointer({}, EXPECTED_POINTER), /active pointer has unsupported schemaVersion/, 'empty object');
  assertRejected(
    parseActivePointer({ status: 'APPROVED' }, EXPECTED_POINTER),
    /active pointer has unsupported schemaVersion/,
    'status-only object',
  );
  assertRejected(
    parseActivePointer({ status: 'REVOKED', schemaVersion: APPROVAL_LEDGER_SCHEMA_VERSION }, EXPECTED_POINTER),
    /active pointer\.scopeHash must be a lowercase 64-hex digest/,
    'status + schema only',
  );
});

for (const [label, value] of BAD_SCHEMA_VERSIONS) {
  test(`parseActivePointer rejects schemaVersion ${label}`, () => {
    assertRejected(
      parseActivePointer(changed(pointer, 'schemaVersion', value), EXPECTED_POINTER),
      /active pointer has unsupported schemaVersion/,
      label,
    );
  });
}

for (const [label, value] of [
  ['UNKNOWN', 'UNKNOWN'],
  ['PENDING', 'PENDING'],
  ['lowercase approved', 'approved'],
  ['padded APPROVED', 'APPROVED '],
  ['empty string', ''],
  ['null', null],
  ['number', 42],
] as const) {
  test(`parseActivePointer rejects status ${label}`, () => {
    assertRejected(
      parseActivePointer(changed(pointer, 'status', value), EXPECTED_POINTER),
      /active pointer\.status must be APPROVED, REVOKED or ABSENT/,
      label,
    );
  });
}

for (const field of POINTER_BASE_FIELDS) {
  test(`parseActivePointer rejects an approved pointer missing base field ${field}`, () => {
    const pattern = field === 'schemaVersion'
      ? /unsupported schemaVersion/
      : field === 'status'
        ? /status must be APPROVED, REVOKED or ABSENT/
        : new RegExp(`active pointer\\.${field}`);
    assertRejected(parseActivePointer(without(pointer, field), EXPECTED_POINTER), pattern, field);
  });
}

for (const field of ['approvalId', 'policyDigest', 'contractDigest', 'rulesDigest'] as const) {
  test(`parseActivePointer rejects an approved pointer missing ${field}`, () => {
    assertRejected(
      parseActivePointer(without(pointer, field), EXPECTED_POINTER),
      new RegExp(`active pointer\\.${field} must be a lowercase 64-hex digest`),
      field,
    );
  });
}

for (const field of ['revocationId', 'revokedAt', 'revokedBy'] as const) {
  test(`parseActivePointer rejects a revoked pointer missing ${field}`, () => {
    const pattern = field === 'revocationId'
      ? /active pointer\.revocationId must be a lowercase 64-hex digest/
      : field === 'revokedAt'
        ? /active pointer\.revokedAt: must be (?:a real ISO 8601 instant|an ISO 8601 timestamp) with an explicit zone/
        : /active pointer\.revokedBy is not a valid account id/;
    assertRejected(parseActivePointer(without(revokedPointer, field), EXPECTED_POINTER), pattern, field);
  });
}

test('parseActivePointer rejects unknown and cross-record extra fields', () => {
  const pointerExtras: ReadonlyArray<readonly [string, unknown]> = [
    ['extra', true],
    ['approverAccountId', APPROVER_A],
    ['approvalTimestamp', APPROVAL_TIMESTAMP],
    ['approvalReference', approval.approvalReference],
    ['revocationReference', revocation.revocationReference],
    ['revocationTimestamp', revocation.revocationTimestamp],
    ['revokerAccountId', REVOKER],
    ['issueKey', 'GOV-7'],
  ];
  for (const [field, value] of pointerExtras) {
    assertRejected(
      parseActivePointer(changed(pointer, field, value), EXPECTED_POINTER),
      new RegExp(`active pointer has an unexpected field "${field}"`),
      `approved pointer with ${field}`,
    );
  }
});

for (const field of ['scopeHash', 'issueHash', 'pointerRevisionId', 'lastOperationId'] as const) {
  test(`parseActivePointer rejects malformed ${field}`, () => {
    const pattern = new RegExp(`active pointer\\.${field} must be a lowercase 64-hex digest`);
    for (const [label, value] of BAD_HASHES) {
      assertRejected(parseActivePointer(changed(pointer, field, value), EXPECTED_POINTER), pattern, `${field}: ${label}`);
    }
    assertRejected(parseActivePointer(changed(pointer, field, undefined), EXPECTED_POINTER), pattern, `${field}: present but undefined`);
  });
}

for (const field of ['installationId', 'workspaceUuid', 'repositoryUuid'] as const) {
  test(`parseActivePointer rejects malformed text field ${field}`, () => {
    const pattern = new RegExp(`active pointer\\.${field} (?:must be a non-empty string|is too long|contains control characters)`);
    for (const [label, value] of BAD_TEXT_VALUES) {
      assertRejected(parseActivePointer(changed(pointer, field, value), EXPECTED_POINTER), pattern, `${field}: ${label}`);
    }
  });
}

test('parseActivePointer rejects malformed jiraIssueKey', () => {
  for (const [label, value] of BAD_ISSUE_KEYS) {
    assertRejected(
      parseActivePointer(changed(pointer, 'jiraIssueKey', value), EXPECTED_POINTER),
      /active pointer\.jiraIssueKey is not a valid Jira issue key/,
      label,
    );
  }
});

test('parseActivePointer rejects non-strict ISO updatedAt values', () => {
  for (const [label, value] of BAD_TIMESTAMPS) {
    assertRejected(
      parseActivePointer(changed(pointer, 'updatedAt', value), EXPECTED_POINTER),
      /active pointer\.updatedAt: must be (?:a real ISO 8601 instant|an ISO 8601 timestamp) with an explicit zone/,
      label,
    );
  }
});

test('parseActivePointer rejects malformed updatedBy account ids', () => {
  for (const [label, value] of BAD_ACCOUNTS) {
    assertRejected(
      parseActivePointer(changed(pointer, 'updatedBy', value), EXPECTED_POINTER),
      /active pointer\.updatedBy is not a valid account id/,
      label,
    );
  }
});

test('parseActivePointer rejects pointer identity fields that belong to another scope', () => {
  const cases: ReadonlyArray<readonly [string, Raw, RegExp]> = [
    ['scopeHash', changed(pointer, 'scopeHash', WRONG_HASH_A), /active pointer\.scopeHash does not match this repository scope/],
    ['issueHash', changed(pointer, 'issueHash', WRONG_HASH_B), /active pointer\.issueHash does not match this issue/],
    ['installationId', changed(pointer, 'installationId', 'inst-other'), /active pointer\.installationId does not match this installation/],
    ['workspaceUuid', changed(pointer, 'workspaceUuid', '{00000000-0000-4000-8000-000000000000}'), /active pointer\.workspaceUuid does not match this workspace/],
    ['repositoryUuid', changed(pointer, 'repositoryUuid', '{00000000-0000-4000-8000-000000000001}'), /active pointer\.repositoryUuid does not match this repository/],
    ['jiraIssueKey', changed(pointer, 'jiraIssueKey', 'GOV-8'), /active pointer\.jiraIssueKey does not match this issue/],
  ];
  for (const [label, raw, pattern] of cases) {
    assertRejected(parseActivePointer(raw, EXPECTED_POINTER), pattern, label);
  }
});

test('parseActivePointer rejects an approved pointer whose lastOperationId does not name its approval', () => {
  assertRejected(
    parseActivePointer(changed(pointer, 'lastOperationId', FORGED_HASH), EXPECTED_POINTER),
    /active pointer\.lastOperationId does not name its approval/,
    'lastOperationId is not the approval operation id',
  );
});

test('parseActivePointer rejects an approved pointer whose revision does not derive from its approval', () => {
  assertRejected(
    parseActivePointer(changed(pointer, 'pointerRevisionId', FORGED_HASH), EXPECTED_POINTER),
    /active pointer\.pointerRevisionId does not correspond to its approval/,
    'arbitrary pointerRevisionId',
  );
  assertRejected(
    parseActivePointer(changed(pointer, 'policyDigest', FORGED_HASH), EXPECTED_POINTER),
    /active pointer\.pointerRevisionId does not correspond to its approval/,
    'policyDigest tampered without recomputing the revision',
  );
});

test('parseActivePointer rejects an approved pointer with any revocation field', () => {
  const forbidden: ReadonlyArray<readonly [string, unknown]> = [
    ['revocationId', revocation.revocationId],
    ['revokedAt', revocation.revocationTimestamp],
    ['revokedBy', revocation.revokerAccountId],
  ];
  for (const [field, value] of forbidden) {
    assertRejected(
      parseActivePointer(changed(pointer, field, value), EXPECTED_POINTER),
      /active pointer with status APPROVED must not carry revocation fields/,
      field,
    );
  }
});

test('parseActivePointer rejects an absent pointer carrying any approval or revocation field', () => {
  const forbidden: ReadonlyArray<readonly [string, unknown]> = [
    ['approvalId', approval.approvalId],
    ['policyDigest', approval.policyDigest],
    ['contractDigest', approval.contractDigest],
    ['rulesDigest', approval.rulesDigest],
    ['revocationId', revocation.revocationId],
    ['revokedAt', revocation.revocationTimestamp],
    ['revokedBy', revocation.revokerAccountId],
  ];
  for (const [field, value] of forbidden) {
    assertRejected(
      parseActivePointer(changed(ABSENT_POINTER, field, value), EXPECTED_POINTER),
      /active pointer with status ABSENT must not carry approval or revocation fields/,
      field,
    );
  }
});

test('parseActivePointer rejects a revoked pointer whose lastOperationId still names the approval', () => {
  // Regression guard for the resolver bug: a revoked pointer must point at the revocation
  // operation, never at the stale approval operation.
  assertRejected(
    parseActivePointer(changed(revokedPointer, 'lastOperationId', approval.operationId), EXPECTED_POINTER),
    /active pointer\.lastOperationId does not name its revocation/,
    'revoked pointer reusing approval.operationId',
  );
  assertRejected(
    parseActivePointer(changed(revokedPointer, 'lastOperationId', FORGED_HASH), EXPECTED_POINTER),
    /active pointer\.lastOperationId does not name its revocation/,
    'revoked pointer with arbitrary lastOperationId',
  );
});

test('parseActivePointer rejects a revoked pointer whose revision does not derive from its revocation', () => {
  assertRejected(
    parseActivePointer(changed(revokedPointer, 'pointerRevisionId', FORGED_HASH), EXPECTED_POINTER),
    /active pointer\.pointerRevisionId does not correspond to its revocation/,
    'arbitrary pointerRevisionId',
  );
  assertRejected(
    parseActivePointer(
      { ...revokedPointer, revocationId: FORGED_HASH, lastOperationId: FORGED_HASH },
      EXPECTED_POINTER,
    ),
    /active pointer\.pointerRevisionId does not correspond to its revocation/,
    'revocationId tampered without recomputing the revision',
  );
});

test('parseActivePointer rejects an absent pointer whose revision or operation does not derive from its status', () => {
  assertRejected(
    parseActivePointer(changed(ABSENT_POINTER, 'pointerRevisionId', FORGED_HASH), EXPECTED_POINTER),
    /active pointer\.pointerRevisionId does not correspond to its status/,
    'arbitrary pointerRevisionId',
  );
  assertRejected(
    parseActivePointer(changed(ABSENT_POINTER, 'lastOperationId', FORGED_HASH), EXPECTED_POINTER),
    /active pointer\.pointerRevisionId does not correspond to its status/,
    'lastOperationId tampered without recomputing the revision',
  );

  // Even a self-consistent forgery (revision recomputed for a chosen lastOperationId) must be
  // rejected because lastOperationId is not the absent-operation hash for this issue.
  const forgedAbsent: ActivePointer = {
    ...ABSENT_POINTER,
    lastOperationId: FORGED_HASH,
    pointerRevisionId: sha256(canonicalJson({
      domain: 'scope-sentinel/active-pointer-revision/v2',
      scopeHash: identity.scopeHash,
      issueHash: identity.issueHash,
      status: 'ABSENT',
      lastOperationId: FORGED_HASH,
    })),
  };
  assertRejected(
    parseActivePointer(forgedAbsent, EXPECTED_POINTER),
    /active pointer\.lastOperationId does not correspond to this issue/,
    'self-consistent absent pointer with forged lastOperationId',
  );
});

test('parseActivePointer accepts structurally valid but unbound digests; only the resolver can reject them', () => {
  // The parser derives pointerRevisionId from approvalId + policyDigest only. contractDigest and
  // rulesDigest are not covered by the revision, so the parser accepts tampering there.
  assertAccepted(parseActivePointer(changed(pointer, 'contractDigest', FORGED_HASH), EXPECTED_POINTER), 'approved pointer contractDigest tamper');
  assertAccepted(parseActivePointer(changed(pointer, 'rulesDigest', FORGED_HASH), EXPECTED_POINTER), 'approved pointer rulesDigest tamper');

  // A forged policyDigest is self-consistent if the revision is recomputed for it. The parser has
  // no approval record to compare against, so it accepts.
  const forgedPolicyPointer: ActivePointer = {
    ...pointer,
    policyDigest: FORGED_HASH,
    pointerRevisionId: approvedPointerRevisionId({
      scopeHash: identity.scopeHash,
      issueHash: identity.issueHash,
      approvalId: approval.approvalId,
      policyDigest: FORGED_HASH,
    }),
  };
  assertAccepted(parseActivePointer(forgedPolicyPointer, EXPECTED_POINTER), 'approved pointer with self-consistent forged policy digest');

  // A revoked pointer can be forged to be self-consistent around a bogus revocationId. Only the
  // resolver, which requires the exact revocation marker, can reject it.
  const forgedRevokedPointer: ActivePointer = {
    ...revokedPointer,
    revocationId: FORGED_HASH,
    lastOperationId: FORGED_HASH,
    revokedAt: '2026-01-05T00:00:00.000Z',
    revokedBy: ACTOR,
    pointerRevisionId: revokedPointerRevisionId({
      scopeHash: identity.scopeHash,
      issueHash: identity.issueHash,
      approvalId: approval.approvalId,
      revocationId: FORGED_HASH,
      policyDigest: approval.policyDigest,
    }),
  };
  assertAccepted(parseActivePointer(forgedRevokedPointer, EXPECTED_POINTER), 'self-consistent forged revoked pointer');
});


// ------------------------------------------------------- resolveApprovalLedger

test('resolveApprovalLedger resolves a fully valid APPROVED ledger with current content checked', async () => {
  const store = makeStore({
    pointer,
    events: [[approval.approvalId, approval]],
  });
  const verification = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(verification, {
    state: 'APPROVED',
    checkedCurrentContent: true,
    detail: /^the current policy matches the verified approval ledger$/,
  }, 'valid approved ledger');
  assert.equal(verification.approvalId, approval.approvalId);
  assert.deepEqual(verification.pointer, pointer);
  assert.deepEqual(verification.approval, approval);
  assert.equal(verification.revocation, undefined);
});

test('resolveApprovalLedger resolves structurally without claiming current content when no digests are supplied', async () => {
  const store = makeStore({
    pointer,
    events: [[approval.approvalId, approval]],
  });
  const verification = await resolveApprovalLedger(store, STRUCTURAL_LEDGER);
  assertVerification(verification, {
    state: 'APPROVED',
    checkedCurrentContent: false,
    detail: /current policy content was not checked/,
  }, 'structural approved ledger');
  assert.equal(verification.approvalId, approval.approvalId);
  assert.deepEqual(verification.approval, approval);
});

test('resolveApprovalLedger accepts an approval for alternate current content when the expectation matches it', async () => {
  const store = makeStore({
    pointer: altRulesPointer,
    events: [[altRulesApproval.approvalId, altRulesApproval]],
  });
  const verification = await resolveApprovalLedger(store, {
    identity,
    mapping: MAPPING,
    digests: altRulesDigests,
    source: SOURCE,
    contractVersion: CONTRACT.version,
    approvalContractVersion: CONTRACT.authorizedBy.approvalContractVersion,
  });
  assertVerification(verification, {
    state: 'APPROVED',
    checkedCurrentContent: true,
    detail: /^the current policy matches the verified approval ledger$/,
  }, 'alternate content approved ledger');
  assert.equal(verification.approvalId, altRulesApproval.approvalId);
  assert.deepEqual(verification.approval, altRulesApproval);
});

test('resolveApprovalLedger: an ABSENT pointer short-circuits even when approval and marker records exist', async () => {
  const store = makeStore({
    pointer: ABSENT_POINTER,
    events: [[approval.approvalId, approval]],
    markers: [[approval.approvalId, revocation]],
  });
  const full = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(full, {
    state: 'ABSENT',
    checkedCurrentContent: true,
    detail: /^the active pointer records no approval for this issue$/,
  }, 'absent pointer with records and digests');
  assert.equal(full.approval, undefined);
  assert.equal(full.revocation, undefined);

  const structural = await resolveApprovalLedger(store, STRUCTURAL_LEDGER);
  assertVerification(structural, {
    state: 'ABSENT',
    checkedCurrentContent: false,
    detail: /^the active pointer records no approval for this issue$/,
  }, 'absent pointer with records, no digests');
});

test('resolveApprovalLedger: a missing pointer with no current digests is ABSENT, never a record hunt', async () => {
  const empty = makeStore();
  const structural = await resolveApprovalLedger(empty, STRUCTURAL_LEDGER);
  assertVerification(structural, {
    state: 'ABSENT',
    checkedCurrentContent: false,
    detail: /^no approval has been recorded for this issue$/,
  }, 'empty store, structural');

  const full = await resolveApprovalLedger(empty, FULL_LEDGER);
  assertVerification(full, {
    state: 'ABSENT',
    checkedCurrentContent: true,
    detail: /^no approval has been recorded for this issue$/,
  }, 'empty store, current digests');

  const nullPointer = makeStore({ pointer: null });
  assertVerification(await resolveApprovalLedger(nullPointer, FULL_LEDGER), {
    state: 'ABSENT',
    checkedCurrentContent: true,
    detail: /^no approval has been recorded for this issue$/,
  }, 'null pointer treated as missing');
});

test('resolveApprovalLedger: a pointer-less approval record for current content is INCOMPLETE, not an approval', async () => {
  const store = makeStore({ events: [[approval.approvalId, approval]] });
  const verification = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(verification, {
    state: 'INCOMPLETE',
    checkedCurrentContent: true,
    detail: /the approval record exists for the current content but the active pointer is missing/,
  }, 'retry wrote approval but not pointer');
  assert.equal(verification.approvalId, approval.approvalId);
  assert.deepEqual(verification.approval, approval);
  assert.equal(verification.pointer, undefined);

  // Without current digests the resolver cannot locate an unindexed approval and must not guess.
  assertVerification(await resolveApprovalLedger(store, STRUCTURAL_LEDGER), {
    state: 'ABSENT',
    checkedCurrentContent: false,
    detail: /^no approval has been recorded for this issue$/,
  }, 'pointer-less record, structural');
});

test('resolveApprovalLedger: a pointer-less revoked record still reports REVOKED', async () => {
  const store = makeStore({
    events: [[approval.approvalId, approval]],
    markers: [[approval.approvalId, revocation]],
  });
  const verification = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(verification, {
    state: 'REVOKED',
    checkedCurrentContent: true,
    detail: /this approval was revoked; the active pointer is missing/,
  }, 'pointer missing, revocation marker present');
  assert.equal(verification.pointer, undefined);
  assert.deepEqual(verification.approval, approval);
  assert.deepEqual(verification.revocation, revocation);
});

test('resolveApprovalLedger: a pointer-less orphan revocation marker is INVALID', async () => {
  const store = makeStore({ markers: [[approval.approvalId, revocation]] });
  const verification = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(verification, {
    state: 'INVALID',
    checkedCurrentContent: true,
    detail: /^a revocation marker exists for the current content but its approval record is missing$/,
  }, 'marker without approval');
});

test('resolveApprovalLedger: a pointer-less record under the current content key must itself validate', async () => {
  // The record lives at the content-derived approval key but was built for different rules.
  const store = makeStore({ events: [[approval.approvalId, altRulesApproval]] });
  const verification = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(verification, {
    state: 'INVALID',
    checkedCurrentContent: true,
    detail: /^approval record is invalid: approval event\.approvalId does not match the active pointer$/,
  }, 'pointer-less mismatched record');
});

test('resolveApprovalLedger: a pointer naming a missing approval record is INVALID, not trusted', async () => {
  const approvedStore = makeStore({ pointer });
  const approved = await resolveApprovalLedger(approvedStore, FULL_LEDGER);
  assertVerification(approved, {
    state: 'INVALID',
    checkedCurrentContent: true,
    detail: /^the active pointer names an approval record that is missing$/,
  }, 'approved pointer without record');
  assert.deepEqual(approved.pointer, pointer);
  assert.equal(approved.approval, undefined);

  const revokedStore = makeStore({ pointer: revokedPointer });
  const revoked = await resolveApprovalLedger(revokedStore, FULL_LEDGER);
  assertVerification(revoked, {
    state: 'INVALID',
    checkedCurrentContent: true,
    detail: /^the active pointer names an approval record that is missing$/,
  }, 'revoked pointer without record');
  assert.equal(revoked.approval, undefined);
});

test('resolveApprovalLedger: truthy-but-not-a-pointer values are INVALID', async () => {
  const badPointers: ReadonlyArray<readonly [string, unknown]> = [
    ['empty object', {}],
    ['true', true],
    ['string APPROVED', 'APPROVED'],
    ['array', []],
    ['status-only APPROVED', { status: 'APPROVED' }],
  ];
  for (const [label, raw] of badPointers) {
    const store = makeStore({
      pointer: raw,
      events: [[approval.approvalId, approval]],
    });
    const verification = await resolveApprovalLedger(store, FULL_LEDGER);
    assertVerification(verification, {
      state: 'INVALID',
      checkedCurrentContent: true,
      detail: /^active pointer is invalid: /,
    }, `pointer ${label}`);
  }
});

test('resolveApprovalLedger: truthy-but-not-an-approval values at the pointer key are INVALID', async () => {
  for (const [label, raw] of [
    ['true', true],
    ['string APPROVED', 'APPROVED'],
    ['empty object', {}],
    ['array', []],
  ] as const) {
    const store = makeStore({
      pointer,
      events: [[approval.approvalId, raw]],
    });
    const verification = await resolveApprovalLedger(store, FULL_LEDGER);
    assertVerification(verification, {
      state: 'INVALID',
      checkedCurrentContent: true,
      detail: /^approval record is invalid: /,
    }, `approval record ${label}`);
    assert.equal(verification.approval, undefined);
    assert.equal(verification.revocation, undefined);
  }
});

test('resolveApprovalLedger: a pointer whose digests do not bind to its approval is INVALID', async () => {
  const forgedPolicyPointer: Raw = {
    ...pointer,
    policyDigest: FORGED_HASH,
    pointerRevisionId: approvedPointerRevisionId({
      scopeHash: identity.scopeHash,
      issueHash: identity.issueHash,
      approvalId: approval.approvalId,
      policyDigest: FORGED_HASH,
    }),
  };
  const cases: ReadonlyArray<readonly [string, unknown, RegExp]> = [
    ['contractDigest', changed(pointer, 'contractDigest', FORGED_HASH), /^active pointer contract digest does not match the approval$/],
    ['rulesDigest', changed(pointer, 'rulesDigest', FORGED_HASH), /^active pointer rules digest does not match the approval$/],
    ['policyDigest (self-consistent revision)', forgedPolicyPointer, /^active pointer policy digest does not match the approval$/],
  ];
  for (const [label, rawPointer, pattern] of cases) {
    const store = makeStore({
      pointer: rawPointer,
      events: [[approval.approvalId, approval]],
    });
    const verification = await resolveApprovalLedger(store, FULL_LEDGER);
    assertVerification(verification, {
      state: 'INVALID',
      checkedCurrentContent: true,
      detail: pattern,
    }, `pointer ${label} tampered`);
    assert.equal(verification.approval, approval);
    assert.equal(verification.revocation, undefined);
  }
});

test('resolveApprovalLedger: a revoked pointer with a self-consistent forged revocationId is rejected against the real marker', async () => {
  const forgedRevokedPointer: Raw = {
    ...revokedPointer,
    revocationId: FORGED_HASH,
    lastOperationId: FORGED_HASH,
    revokedAt: '2026-01-05T00:00:00.000Z',
    revokedBy: ACTOR,
    pointerRevisionId: revokedPointerRevisionId({
      scopeHash: identity.scopeHash,
      issueHash: identity.issueHash,
      approvalId: approval.approvalId,
      revocationId: FORGED_HASH,
      policyDigest: approval.policyDigest,
    }),
  };
  const store = makeStore({
    pointer: forgedRevokedPointer,
    events: [[approval.approvalId, approval]],
    markers: [[approval.approvalId, revocation]],
  });
  const verification = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(verification, {
    state: 'INVALID',
    checkedCurrentContent: true,
    detail: /^active pointer revocation does not correspond to the approval$/,
  }, 'forged revoked pointer');
  assert.equal(verification.approval, approval);
  assert.equal(verification.revocation, undefined);
});

test('resolveApprovalLedger: a valid REVOKED pointer with its event and marker resolves REVOKED (regression)', async () => {
  const store = makeStore({
    pointer: revokedPointer,
    events: [[approval.approvalId, approval]],
    markers: [[approval.approvalId, revocation]],
  });
  const full = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(full, {
    state: 'REVOKED',
    checkedCurrentContent: true,
    detail: /^the policy approval was revoked$/,
  }, 'valid revoked ledger');
  assert.equal(full.approvalId, approval.approvalId);
  assert.deepEqual(full.pointer, revokedPointer);
  assert.deepEqual(full.approval, approval);
  assert.deepEqual(full.revocation, revocation);
  assert.equal(isVerifiedApproval(full), false, 'a revoked approval must never be treated as verified');

  const structural = await resolveApprovalLedger(store, STRUCTURAL_LEDGER);
  assertVerification(structural, {
    state: 'REVOKED',
    checkedCurrentContent: false,
    detail: /^the policy approval was revoked$/,
  }, 'valid revoked ledger, structural');
  assert.equal(isVerifiedApproval(structural), false, 'structural revocation still is not an approval');
});

test('resolveApprovalLedger: a stale APPROVED pointer plus a valid marker resolves REVOKED and is never verified', async () => {
  const store = makeStore({
    pointer,
    events: [[approval.approvalId, approval]],
    markers: [[approval.approvalId, revocation]],
  });
  const full = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(full, {
    state: 'REVOKED',
    checkedCurrentContent: true,
    detail: /revocation takes precedence/,
  }, 'stale approved pointer, full digests');
  assert.deepEqual(full.pointer, pointer, 'the stale pointer is reported for repair, not trusted as APPROVED');
  assert.deepEqual(full.approval, approval);
  assert.deepEqual(full.revocation, revocation);
  assert.equal(isVerifiedApproval(full), false);

  const structural = await resolveApprovalLedger(store, STRUCTURAL_LEDGER);
  assertVerification(structural, {
    state: 'REVOKED',
    checkedCurrentContent: false,
    detail: /revocation takes precedence/,
  }, 'stale approved pointer, structural');
  assert.equal(isVerifiedApproval(structural), false);
});

test('resolveApprovalLedger: a stale APPROVED pointer plus marker plus changed current content is POLICY_CHANGED', async () => {
  const store = makeStore({
    pointer,
    events: [[approval.approvalId, approval]],
    markers: [[approval.approvalId, revocation]],
  });
  const verification = await resolveApprovalLedger(store, {
    identity,
    mapping: MAPPING,
    digests: altRulesDigests,
  });
  assertVerification(verification, {
    state: 'POLICY_CHANGED',
    checkedCurrentContent: true,
    detail: /^the current policy differs from the revoked approval; the current content has no approval$/,
  }, 'stale approved pointer, changed content');
  assert.deepEqual(verification.revocation, revocation);
  assert.equal(isVerifiedApproval(verification), false);
});

test('resolveApprovalLedger: a revoked pointer plus marker plus changed current content is POLICY_CHANGED', async () => {
  const store = makeStore({
    pointer: revokedPointer,
    events: [[approval.approvalId, approval]],
    markers: [[approval.approvalId, revocation]],
  });
  const verification = await resolveApprovalLedger(store, {
    identity,
    mapping: MAPPING,
    digests: altRulesDigests,
  });
  assertVerification(verification, {
    state: 'POLICY_CHANGED',
    checkedCurrentContent: true,
    detail: /^the current policy differs from the revoked approval; the current content has no approval$/,
  }, 'revoked pointer, changed content');
  assert.deepEqual(verification.pointer, revokedPointer);
  assert.deepEqual(verification.revocation, revocation);
  assert.equal(isVerifiedApproval(verification), false);
});

test('resolveApprovalLedger: revoked pointer metadata must match the revocation marker', async () => {
  const cases: ReadonlyArray<readonly [string, Raw, RegExp]> = [
    ['revokedAt', changed(revokedPointer, 'revokedAt', '2026-02-01T00:00:00.000Z'), /^the revoked pointer metadata does not match the revocation marker$/],
    ['revokedBy', changed(revokedPointer, 'revokedBy', ACTOR), /^the revoked pointer metadata does not match the revocation marker$/],
  ];
  for (const [label, rawPointer, pattern] of cases) {
    const store = makeStore({
      pointer: rawPointer,
      events: [[approval.approvalId, approval]],
      markers: [[approval.approvalId, revocation]],
    });
    const verification = await resolveApprovalLedger(store, FULL_LEDGER);
    assertVerification(verification, {
      state: 'INVALID',
      checkedCurrentContent: true,
      detail: pattern,
    }, `revoked pointer ${label} tampered`);
    assert.equal(verification.revocation, undefined);
    assert.equal(isVerifiedApproval(verification), false);
  }
});

test('resolveApprovalLedger: a REVOKED pointer without a revocation marker is INVALID', async () => {
  const store = makeStore({
    pointer: revokedPointer,
    events: [[approval.approvalId, approval]],
  });
  const verification = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(verification, {
    state: 'INVALID',
    checkedCurrentContent: true,
    detail: /^the active pointer says REVOKED but no valid revocation marker exists$/,
  }, 'revoked pointer without marker');
  assert.equal(verification.revocation, undefined);
});

test('resolveApprovalLedger: a revoked pointer that still names the approval operation is rejected at the pointer parser', async () => {
  // This is the exact shape the pre-fix resolver wrongly required for valid revoked pointers.
  const staleRevokedPointer: Raw = {
    ...revokedPointer,
    lastOperationId: approval.operationId,
  };
  const store = makeStore({
    pointer: staleRevokedPointer,
    events: [[approval.approvalId, approval]],
    markers: [[approval.approvalId, revocation]],
  });
  const verification = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(verification, {
    state: 'INVALID',
    checkedCurrentContent: true,
    detail: /^active pointer is invalid: active pointer\.lastOperationId does not name its revocation$/,
  }, 'revoked pointer reusing the stale approval operation id');
});

test('resolveApprovalLedger: truthy-but-not-a-marker values are INVALID', async () => {
  for (const [label, raw] of [
    ['empty object', {}],
    ['true', true],
    ['string REVOKED', 'REVOKED'],
    ['array', []],
  ] as const) {
    const store = makeStore({
      pointer,
      events: [[approval.approvalId, approval]],
      markers: [[approval.approvalId, raw]],
    });
    const verification = await resolveApprovalLedger(store, FULL_LEDGER);
    assertVerification(verification, {
      state: 'INVALID',
      checkedCurrentContent: true,
      detail: /^revocation marker is invalid: /,
    }, `marker ${label}`);
    assert.equal(verification.revocation, undefined);
    assert.equal(isVerifiedApproval(verification), false);
  }
});

test('resolveApprovalLedger: a marker for a different approval is INVALID even at this approval key', async () => {
  const store = makeStore({
    pointer,
    events: [[approval.approvalId, approval]],
    markers: [[approval.approvalId, altRulesRevocation]],
  });
  const verification = await resolveApprovalLedger(store, FULL_LEDGER);
  assertVerification(verification, {
    state: 'INVALID',
    checkedCurrentContent: true,
    detail: /^revocation marker is invalid: revocation marker\.approvalId does not match the approval it revokes$/,
  }, 'marker names another approval');
  assert.equal(verification.revocation, undefined);
});

test('resolveApprovalLedger: structurally malformed markers are INVALID', async () => {
  const cases: ReadonlyArray<readonly [string, Raw, RegExp]> = [
    ['operationId', changed(revocation, 'operationId', FORGED_HASH), /^revocation marker is invalid: revocation marker\.operationId does not correspond to the revocation$/],
    ['policyDigest', changed(revocation, 'policyDigest', ZERO_HASH), /^revocation marker is invalid: revocation marker\.policyDigest is not the digest of its content fields$/],
    ['revocationReference', changed(revocation, 'revocationReference', 'FORGED-REFERENCE'), /^revocation marker is invalid: revocation marker\.revocationReference does not correspond to the revocation$/],
    ['missing revocationId', without(revocation, 'revocationId'), /^revocation marker is invalid: revocation marker\.revocationId must be a lowercase 64-hex digest$/],
  ];
  for (const [label, rawMarker, pattern] of cases) {
    const store = makeStore({
      pointer,
      events: [[approval.approvalId, approval]],
      markers: [[approval.approvalId, rawMarker]],
    });
    const verification = await resolveApprovalLedger(store, FULL_LEDGER);
    assertVerification(verification, {
      state: 'INVALID',
      checkedCurrentContent: true,
      detail: pattern,
    }, `malformed marker ${label}`);
    assert.equal(verification.revocation, undefined);
  }
});

test('resolveApprovalLedger: an approved record whose current content changed is POLICY_CHANGED, not APPROVED', async () => {
  const store = makeStore({
    pointer,
    events: [[approval.approvalId, approval]],
  });
  const cases: ReadonlyArray<readonly [string, PolicyDigests, RegExp]> = [
    ['rules', altRulesDigests, /approval event rules\/approval content does not match the current source/],
    ['approvedStatus', altStatusDigests, /approval event rules\/approval content does not match the current source/],
    ['contract', altContractDigests, /approval event contract content does not match the current contract/],
    ['page', altPageDigests, /approval event contract content does not match the current contract/],
  ];
  for (const [label, currentDigests, pattern] of cases) {
    const verification = await resolveApprovalLedger(store, {
      ...FULL_LEDGER,
      digests: currentDigests,
    });
    assertVerification(verification, {
      state: 'POLICY_CHANGED',
      checkedCurrentContent: true,
      detail: pattern,
    }, `current ${label} differs from approved record`);
    assert.match(
      verification.detail,
      /^the current policy does not match the approved record: /,
      `${label}: POLICY_CHANGED detail must explain the mismatch`,
    );
    assert.deepEqual(verification.approval, approval);
    assert.equal(verification.revocation, undefined);
    assert.equal(isVerifiedApproval(verification), false);
  }
});

test('isVerifiedApproval is true only for an APPROVED state that checked current content', () => {
  for (const state of LEDGER_STATES) {
    for (const checkedCurrentContent of [true, false]) {
      const verification: LedgerVerification = {
        state,
        detail: 'test',
        checkedCurrentContent,
      };
      assert.equal(
        isVerifiedApproval(verification),
        state === 'APPROVED' && checkedCurrentContent,
        `${state} with checkedCurrentContent=${String(checkedCurrentContent)}`,
      );
    }
  }
});


// ------------------------------------------------------- approver list parser

const approverList: ApproverList = {
  schemaVersion: APPROVER_LIST_SCHEMA_VERSION,
  revision: 3,
  accounts: [APPROVER_A, APPROVER_B],
  updatedAt: APPROVAL_TIMESTAMP,
  updatedBy: ACTOR,
};

test('parseStoredApproverList parses a valid approver list', () => {
  const parsed = parseStoredApproverList(approverList);
  assert.deepEqual(parsed, approverList, 'valid list round-trips');
  assert.deepEqual(
    parseStoredApproverList({ ...approverList, revision: 1, accounts: [APPROVER_A] }),
    { ...approverList, revision: 1, accounts: [APPROVER_A] },
    'single-approver list',
  );
});

test('parseStoredApproverList rejects malformed storage as null', () => {
  const cases: ReadonlyArray<readonly [string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['true', true],
    ['string', 'approver list'],
    ['array', []],
    ['empty object', {}],
    ['schema 1', { ...approverList, schemaVersion: 1 }],
    ['schema 3', { ...approverList, schemaVersion: 3 }],
    ['schema string', { ...approverList, schemaVersion: '2' }],
    ['revision 0', { ...approverList, revision: 0 }],
    ['revision -1', { ...approverList, revision: -1 }],
    ['fractional revision', { ...approverList, revision: 1.5 }],
    ['string revision', { ...approverList, revision: '3' }],
    ['missing revision', without(approverList as unknown as Raw, 'revision')],
    ['empty accounts', { ...approverList, accounts: [] }],
    ['non-array accounts', { ...approverList, accounts: 'all' }],
    ['null accounts', { ...approverList, accounts: null }],
    ['invalid account', { ...approverList, accounts: [APPROVER_A, 'abc12'] }],
    ['bitbucket uuid with braces', { ...approverList, accounts: ['{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}'] }],
    ['duplicate accounts', { ...approverList, accounts: [APPROVER_A, APPROVER_B, APPROVER_A] }],
    ['over 100 accounts', {
      ...approverList,
      accounts: Array.from({ length: 101 }, (_, index) => `acct-${String(index).padStart(3, '0')}`),
    }],
    ['invalid updatedAt', { ...approverList, updatedAt: 'not-a-date' }],
    ['numeric updatedAt', { ...approverList, updatedAt: 5 }],
    ['missing updatedAt', without(approverList as unknown as Raw, 'updatedAt')],
    ['invalid updatedBy', { ...approverList, updatedBy: 'x' }],
    ['missing updatedBy', without(approverList as unknown as Raw, 'updatedBy')],
  ];
  for (const [label, value] of cases) {
    assert.equal(parseStoredApproverList(value), null, label);
  }
});

test('validateAccountList accepts a valid list and explains rejections', () => {
  const valid = validateAccountList([APPROVER_A, APPROVER_B]);
  assert.deepEqual(valid, { ok: true, accounts: [APPROVER_A, APPROVER_B] }, 'valid accounts');
  assert.deepEqual(validateAccountList([APPROVER_A]), { ok: true, accounts: [APPROVER_A] }, 'single account');

  const empty = validateAccountList([]);
  assert.equal(empty.ok, false, 'empty list rejected');
  if (!empty.ok) assert.match(empty.error, /approver list cannot be empty/);

  const duplicate = validateAccountList([APPROVER_A, APPROVER_B, APPROVER_A]);
  assert.equal(duplicate.ok, false, 'duplicate rejected');
  if (!duplicate.ok) assert.match(duplicate.error, /duplicates an earlier account/);

  const invalid = validateAccountList([APPROVER_A, 'abc12']);
  assert.equal(invalid.ok, false, 'invalid account rejected');
  if (!invalid.ok) assert.match(invalid.error, /not a valid account id/);

  const notArray = validateAccountList('all');
  assert.equal(notArray.ok, false, 'non-array rejected');
  if (!notArray.ok) assert.match(notArray.error, /must be an array/);
});


test('policyDigestFor binds identity, source, digests and all four versions', () => {
  const baseInput: Parameters<typeof policyDigestFor>[0] = {
    identity,
    source: SOURCE,
    contractVersion: CONTRACT.version,
    approvalContractVersion: CONTRACT.authorizedBy.approvalContractVersion,
    approvalPropertyVersion: approval.approvalPropertyVersion,
    confluencePropertyVersion: SOURCE.propertyVersion,
    contractDigest: digests.contractDigest,
    rulesDigest: digests.rulesDigest,
  };
  assert.equal(policyDigestFor(baseInput), digests.policyDigest, 'direct recomputation matches computePolicyDigests');
  assert.equal(policyDigestFor({ ...baseInput }), policyDigestFor(baseInput), 'deterministic');

  const variants: ReadonlyArray<readonly [string, Parameters<typeof policyDigestFor>[0]]> = [
    ['contractDigest', { ...baseInput, contractDigest: ZERO_HASH }],
    ['rulesDigest', { ...baseInput, rulesDigest: ZERO_HASH }],
    ['contractVersion', { ...baseInput, contractVersion: baseInput.contractVersion + 1 }],
    ['approvalContractVersion', { ...baseInput, approvalContractVersion: baseInput.approvalContractVersion + 1 }],
    ['approvalPropertyVersion', { ...baseInput, approvalPropertyVersion: baseInput.approvalPropertyVersion + 1 }],
    ['confluencePropertyVersion', { ...baseInput, confluencePropertyVersion: baseInput.confluencePropertyVersion + 1 }],
    ['source.pageId', { ...baseInput, source: { ...SOURCE, pageId: '999999' } }],
    ['source.propertyKey', { ...baseInput, source: { ...SOURCE, propertyKey: CONTRACT_PROPERTY_KEY } }],
    ['source.propertyId', { ...baseInput, source: { ...SOURCE, propertyId: 'property-8' } }],
    ['identity.installationId', { ...baseInput, identity: { ...identity, installationId: 'inst-other' } }],
    ['identity.workspaceUuid', { ...baseInput, identity: { ...identity, workspaceUuid: '{00000000-0000-4000-8000-000000000000}' } }],
    ['identity.repositoryUuid', { ...baseInput, identity: { ...identity, repositoryUuid: '{00000000-0000-4000-8000-000000000001}' } }],
    ['identity.jiraIssueKey', { ...baseInput, identity: { ...identity, jiraIssueKey: 'GOV-8' } }],
  ];
  for (const [label, variant] of variants) {
    assert.notEqual(policyDigestFor(variant), policyDigestFor(baseInput), `${label} must change the policy digest`);
  }
});
