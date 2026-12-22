/**
 * Approval-ledger integrity, schema v2.
 *
 * The ledger has one immutable approval record and one immutable revocation marker per approval,
 * plus a mutable active pointer. The pointer is an index: it names the current approval, but every
 * verification reads and validates the immutable records themselves. An approval record is written
 * with `FAIL_IF_EXISTS`; a revocation marker is written with `FAIL_IF_EXISTS`; the pointer is written
 * with `OVERRIDE`. No transaction is used for these writes, and `@forge/kvs` 2.1.2 conditions in
 * transactions apply only to Custom Entity Store records (not configured here), so there is no
 * conditional transaction/CAS across these plain keys (see `docs/M5-SECURITY-REVIEW.md`, Phase 4,
 * and `docs/verification-deployment.md`).
 *
 * Everything in this module is deterministic: digests, approval IDs, revocation IDs and pointer
 * revision IDs are pure functions of validated source content. That is what makes a retry after a
 * partial write safe: the same approval ID is found again, never duplicated.
 */
import { canonicalJson, sha256 } from '../core/policy/compile';
import { requireIsoInstant, type JiraChangeContract } from '../core/contract/changeContract';
import {
  APPROVAL_LEDGER_SCHEMA_VERSION,
  activeKey,
  approvalKey,
  getInstallationId,
  issueHash,
  revokedKey,
  scopeHash,
  ISSUE_KEY,
  PAGE_ID,
  type ActivePointer,
  type ApprovalEvent,
  type ConfigStore,
  type Mapping,
  type PolicyAddress,
  type RevocationEvent,
} from './configRegistry';
import { isAccountId } from './approverAllowlist';

export const CONTRACT_PROPERTY_KEY = 'scope-sentinel-contract';
export const RULES_PROPERTY_KEY = 'scope-sentinel-rules';

const HEX64 = /^[a-f0-9]{64}$/;
const ISSUE_KEY_PATTERN = ISSUE_KEY;
const PAGE_ID_PATTERN = PAGE_ID;
const SAFE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_TEXT = 256;

/** The scope facts the ledger is bound to. */
export interface LedgerIdentity {
  installationId: string;
  workspaceUuid: string;
  repositoryUuid: string;
  scopeHash: string;
  issueHash: string;
  jiraIssueKey: string;
}

export function ledgerIdentity(
  address: PolicyAddress,
  mapping: Mapping,
  installationId = getInstallationId(),
): LedgerIdentity {
  const scope = scopeHash({ installationId, workspaceUuid: address.workspaceUuid, repositoryUuid: address.repositoryUuid });
  return {
    installationId,
    workspaceUuid: address.workspaceUuid,
    repositoryUuid: address.repositoryUuid,
    scopeHash: scope,
    issueHash: issueHash(scope, mapping.issueKey),
    jiraIssueKey: mapping.issueKey,
  };
}

/** The source-only facts the digest binds, beyond the validated contract itself. */
export interface SourceBinding {
  pageId: string;
  propertyKey: string;
  propertyId: string;
  propertyVersion: number;
}

export interface ApprovalSourceClaim {
  accountId: string;
  transitionId: string;
  at: string;
  approvalPropertyVersion: number;
}

export interface PolicyDigestInput {
  identity: LedgerIdentity;
  mapping: Mapping;
  contract: JiraChangeContract;
  approvedStatus: string;
  approval: ApprovalSourceClaim;
  source: SourceBinding;
  rules: readonly unknown[];
  /** Cross-checked against the actual Confluence property version, never trusted alone. */
  approvalPropertyVersion: number;
}

export interface PolicyDigests {
  contractDigest: string;
  rulesDigest: string;
  policyDigest: string;
}

function contractContent(contract: JiraChangeContract): Record<string, unknown> {
  return {
    issueKey: contract.issueKey,
    version: contract.version,
    authorizedPaths: contract.authorizedPaths,
    protectedPaths: contract.protectedPaths,
    approvedCategories: contract.approvedCategories,
    requiredApprovers: contract.requiredApprovers,
    expiresAt: contract.expiresAt,
    state: contract.state,
    authorizedBy: {
      accountId: contract.authorizedBy.accountId,
      at: contract.authorizedBy.at,
      transitionId: contract.authorizedBy.transitionId,
      status: contract.authorizedBy.status,
      approvalContractVersion: contract.authorizedBy.approvalContractVersion,
    },
  };
}

function canonicalRules(rules: readonly unknown[]): unknown[] {
  return [...rules]
    .map((rule) => ({ canonical: canonicalJson(rule), value: rule }))
    .sort((a, b) => (a.canonical < b.canonical ? -1 : a.canonical > b.canonical ? 1 : 0))
    .map((entry) => entry.value);
}

/** The policy digest is derivable from the two content digests and the identified metadata. */
export function policyDigestFor(input: {
  identity: LedgerIdentity;
  source: SourceBinding;
  contractVersion: number;
  approvalContractVersion: number;
  approvalPropertyVersion: number;
  confluencePropertyVersion: number;
  contractDigest: string;
  rulesDigest: string;
}): string {
  return sha256(canonicalJson({
    domain: 'scope-sentinel/policy-digest/v2',
    installationId: input.identity.installationId,
    workspaceUuid: input.identity.workspaceUuid,
    repositoryUuid: input.identity.repositoryUuid,
    scopeHash: input.identity.scopeHash,
    issueHash: input.identity.issueHash,
    jiraIssueKey: input.identity.jiraIssueKey,
    contractDigest: input.contractDigest,
    rulesDigest: input.rulesDigest,
    contractVersion: input.contractVersion,
    approvalContractVersion: input.approvalContractVersion,
    approvalPropertyVersion: input.approvalPropertyVersion,
    confluencePropertyVersion: input.confluencePropertyVersion,
    confluencePageId: input.source.pageId,
    confluencePropertyKey: input.source.propertyKey,
    confluencePropertyId: input.source.propertyId,
  }));
}

/**
 * Compute the content digests. Refuses mismatched mapping/contract/page bindings and a claimed
 * property version that is not the actual one. `rulesDigest` is order-insensitive over rules (the
 * compiler orders by rule id), so a serialization-only reorder does not invalidate an approval; any
 * rule content change does.
 */
export function computePolicyDigests(input: PolicyDigestInput): PolicyDigests {
  const { identity, mapping, contract, source, approval, approvedStatus, rules } = input;
  // The identity is supplied by the caller, so check that it really names the mapped issue in the
  // scope its hashes claim. Otherwise a mismatched identity could seal one issue's approval with
  // another issue's key or scope and still hash consistently.
  if (identity.jiraIssueKey !== mapping.issueKey) {
    throw new Error(`mapping issue key (${mapping.issueKey}) does not match the ledger identity issue (${identity.jiraIssueKey})`);
  }
  if (identity.scopeHash !== scopeHash({ installationId: identity.installationId, workspaceUuid: identity.workspaceUuid, repositoryUuid: identity.repositoryUuid })) {
    throw new Error('ledger identity scopeHash does not match its installation, workspace and repository');
  }
  if (identity.issueHash !== issueHash(identity.scopeHash, mapping.issueKey)) {
    throw new Error('ledger identity issueHash does not match its scope and issue');
  }
  if (mapping.issueKey !== contract.issueKey) {
    throw new Error(`mapping issue key (${mapping.issueKey}) does not match the contract issue key (${contract.issueKey})`);
  }
  if (mapping.pageId !== source.pageId) {
    throw new Error(`mapping page id (${mapping.pageId}) does not match the rules page id (${source.pageId})`);
  }
  if (source.propertyKey !== RULES_PROPERTY_KEY) {
    throw new Error(`unexpected rules property key "${source.propertyKey}"`);
  }
  if (!Number.isInteger(source.propertyVersion) || source.propertyVersion < 1) {
    throw new Error('the Confluence rules property version must be a positive integer');
  }
  if (input.approvalPropertyVersion !== approval.approvalPropertyVersion) {
    throw new Error(
      `approvalPropertyVersion (${input.approvalPropertyVersion}) disagrees with the approval claim's property version (${approval.approvalPropertyVersion})`,
    );
  }
  if (approval.approvalPropertyVersion !== source.propertyVersion) {
    throw new Error(
      `approvalPropertyVersion (${approval.approvalPropertyVersion}) does not match the actual Confluence property version (${source.propertyVersion})`,
    );
  }
  if (!Number.isInteger(approval.approvalPropertyVersion) || approval.approvalPropertyVersion < 1) {
    throw new Error('approvalPropertyVersion must be a positive integer');
  }
  if (typeof approvedStatus !== 'string' || approvedStatus.trim().length === 0) {
    throw new Error('approvedStatus must be a non-empty string');
  }
  if (!Number.isInteger(contract.version) || contract.version < 1) {
    throw new Error('contract version must be a positive integer');
  }
  if (!Number.isInteger(contract.authorizedBy.approvalContractVersion) || contract.authorizedBy.approvalContractVersion < 1) {
    throw new Error('approvalContractVersion must be a positive integer');
  }

  const rulesCanonical = canonicalRules(rules);
  const contractDigest = sha256(canonicalJson({
    domain: 'scope-sentinel/contract-digest/v2',
    installationId: identity.installationId,
    workspaceUuid: identity.workspaceUuid,
    repositoryUuid: identity.repositoryUuid,
    scopeHash: identity.scopeHash,
    issueHash: identity.issueHash,
    jiraIssueKey: identity.jiraIssueKey,
    confluencePageId: source.pageId,
    contract: contractContent(contract),
  }));

  const rulesDigest = sha256(canonicalJson({
    domain: 'scope-sentinel/rules-digest/v2',
    installationId: identity.installationId,
    workspaceUuid: identity.workspaceUuid,
    repositoryUuid: identity.repositoryUuid,
    scopeHash: identity.scopeHash,
    issueHash: identity.issueHash,
    jiraIssueKey: identity.jiraIssueKey,
    confluencePageId: source.pageId,
    confluencePropertyKey: source.propertyKey,
    confluencePropertyId: source.propertyId,
    actualConfluencePropertyVersion: source.propertyVersion,
    approvalPropertyVersion: approval.approvalPropertyVersion,
    approvedStatus,
    approvalClaim: {
      accountId: approval.accountId,
      transitionId: approval.transitionId,
      at: approval.at,
    },
    rules: rulesCanonical,
  }));

  const policyDigest = policyDigestFor({
    identity,
    source,
    contractVersion: contract.version,
    approvalContractVersion: contract.authorizedBy.approvalContractVersion,
    approvalPropertyVersion: approval.approvalPropertyVersion,
    confluencePropertyVersion: source.propertyVersion,
    contractDigest,
    rulesDigest,
  });
  return { contractDigest, rulesDigest, policyDigest };
}

export function approvalOperationIdFor(approvalId: string): string {
  return approvalId;
}

/** Content-derived ID: independent of actor, clock and any client request identifier. */
export function approvalIdFor(identity: LedgerIdentity, policyDigest: string): string {
  return sha256(canonicalJson({
    domain: 'scope-sentinel/approval-id/v2',
    scopeHash: identity.scopeHash,
    issueHash: identity.issueHash,
    jiraIssueKey: identity.jiraIssueKey,
    policyDigest,
  }));
}

export function revocationIdFor(approvalId: string): string {
  return sha256(canonicalJson({ domain: 'scope-sentinel/revocation-id/v2', approvalId }));
}

export function approvalReferenceFor(approvalId: string): string {
  return `APPR-${approvalId.slice(0, 12).toUpperCase()}`;
}

export function revocationReferenceFor(revocationId: string): string {
  return `REVK-${revocationId.slice(0, 12).toUpperCase()}`;
}

export function approvedPointerRevisionId(input: {
  scopeHash: string;
  issueHash: string;
  approvalId: string;
  policyDigest: string;
}): string {
  return sha256(canonicalJson({
    domain: 'scope-sentinel/active-pointer-revision/v2',
    scopeHash: input.scopeHash,
    issueHash: input.issueHash,
    status: 'APPROVED',
    approvalId: input.approvalId,
    policyDigest: input.policyDigest,
  }));
}

export function revokedPointerRevisionId(input: {
  scopeHash: string;
  issueHash: string;
  approvalId: string;
  revocationId: string;
  policyDigest: string;
}): string {
  return sha256(canonicalJson({
    domain: 'scope-sentinel/active-pointer-revision/v2',
    scopeHash: input.scopeHash,
    issueHash: input.issueHash,
    status: 'REVOKED',
    approvalId: input.approvalId,
    revocationId: input.revocationId,
    policyDigest: input.policyDigest,
  }));
}

export interface BuildApprovalInput {
  identity: LedgerIdentity;
  mapping: Mapping;
  contract: JiraChangeContract;
  source: SourceBinding;
  digests: PolicyDigests;
  approverAccountId: string;
  at: Date;
}

/** Build an approval event from already-verified and digest-bound source evidence. */
export function buildApprovalEvent(input: BuildApprovalInput): ApprovalEvent {
  const { identity, source, digests } = input;
  if (!isAccountId(input.approverAccountId)) throw new Error('approver account id is not valid');
  if (!Number.isInteger(source.propertyVersion) || source.propertyVersion < 1) {
    throw new Error('Confluence property version must be a positive integer');
  }
  const approvalId = approvalIdFor(identity, digests.policyDigest);
  const timestamp = input.at.toISOString();
  return {
    schemaVersion: APPROVAL_LEDGER_SCHEMA_VERSION,
    approvalId,
    operationId: approvalOperationIdFor(approvalId),
    eventType: 'APPROVED',
    scopeHash: identity.scopeHash,
    issueHash: identity.issueHash,
    installationId: identity.installationId,
    workspaceUuid: identity.workspaceUuid,
    repositoryUuid: identity.repositoryUuid,
    jiraIssueKey: identity.jiraIssueKey,
    contractDigest: digests.contractDigest,
    rulesDigest: digests.rulesDigest,
    policyDigest: digests.policyDigest,
    contractVersion: input.contract.version,
    approvalContractVersion: input.contract.authorizedBy.approvalContractVersion,
    approvalPropertyVersion: source.propertyVersion,
    confluencePropertyVersion: source.propertyVersion,
    approverAccountId: input.approverAccountId,
    approvalTimestamp: timestamp,
    approvalReference: approvalReferenceFor(approvalId),
    confluencePageId: source.pageId,
    confluencePropertyKey: source.propertyKey,
    confluencePropertyId: source.propertyId,
  };
}

export function buildApprovedPointer(input: {
  identity: LedgerIdentity;
  approval: ApprovalEvent;
  actorAccountId: string;
  at: Date;
}): ActivePointer {
  const { identity, approval } = input;
  return {
    schemaVersion: APPROVAL_LEDGER_SCHEMA_VERSION,
    scopeHash: identity.scopeHash,
    issueHash: identity.issueHash,
    installationId: identity.installationId,
    workspaceUuid: identity.workspaceUuid,
    repositoryUuid: identity.repositoryUuid,
    jiraIssueKey: identity.jiraIssueKey,
    status: 'APPROVED',
    approvalId: approval.approvalId,
    policyDigest: approval.policyDigest,
    contractDigest: approval.contractDigest,
    rulesDigest: approval.rulesDigest,
    pointerRevisionId: approvedPointerRevisionId({
      scopeHash: identity.scopeHash,
      issueHash: identity.issueHash,
      approvalId: approval.approvalId,
      policyDigest: approval.policyDigest,
    }),
    lastOperationId: approval.operationId,
    updatedAt: input.at.toISOString(),
    updatedBy: input.actorAccountId,
  };
}

export function buildRevocationEvent(input: {
  approval: ApprovalEvent;
  revokerAccountId: string;
  at: Date;
  reason?: string;
}): RevocationEvent {
  const { approval } = input;
  if (!isAccountId(input.revokerAccountId)) throw new Error('revoker account id is not valid');
  const revocationId = revocationIdFor(approval.approvalId);
  const reason = input.reason;
  if (reason !== undefined && (typeof reason !== 'string' || reason.length === 0 || reason.length > 500)) {
    throw new Error('revocation reason must be a non-empty string of at most 500 characters');
  }
  return {
    schemaVersion: APPROVAL_LEDGER_SCHEMA_VERSION,
    revocationId,
    operationId: revocationId,
    eventType: 'REVOKED',
    approvalId: approval.approvalId,
    scopeHash: approval.scopeHash,
    issueHash: approval.issueHash,
    installationId: approval.installationId,
    workspaceUuid: approval.workspaceUuid,
    repositoryUuid: approval.repositoryUuid,
    jiraIssueKey: approval.jiraIssueKey,
    contractDigest: approval.contractDigest,
    rulesDigest: approval.rulesDigest,
    policyDigest: approval.policyDigest,
    contractVersion: approval.contractVersion,
    approvalContractVersion: approval.approvalContractVersion,
    approvalPropertyVersion: approval.approvalPropertyVersion,
    confluencePropertyVersion: approval.confluencePropertyVersion,
    confluencePageId: approval.confluencePageId,
    confluencePropertyKey: approval.confluencePropertyKey,
    confluencePropertyId: approval.confluencePropertyId,
    revokerAccountId: input.revokerAccountId,
    revocationTimestamp: input.at.toISOString(),
    revocationReference: revocationReferenceFor(revocationId),
    ...(reason !== undefined ? { reason } : {}),
  };
}

export function buildRevokedPointer(input: {
  identity: LedgerIdentity;
  approval: ApprovalEvent;
  revocation: RevocationEvent;
  actorAccountId: string;
  at: Date;
}): ActivePointer {
  const { identity, approval, revocation } = input;
  return {
    schemaVersion: APPROVAL_LEDGER_SCHEMA_VERSION,
    scopeHash: identity.scopeHash,
    issueHash: identity.issueHash,
    installationId: identity.installationId,
    workspaceUuid: identity.workspaceUuid,
    repositoryUuid: identity.repositoryUuid,
    jiraIssueKey: identity.jiraIssueKey,
    status: 'REVOKED',
    approvalId: approval.approvalId,
    policyDigest: approval.policyDigest,
    contractDigest: approval.contractDigest,
    rulesDigest: approval.rulesDigest,
    revocationId: revocation.revocationId,
    pointerRevisionId: revokedPointerRevisionId({
      scopeHash: identity.scopeHash,
      issueHash: identity.issueHash,
      approvalId: approval.approvalId,
      revocationId: revocation.revocationId,
      policyDigest: approval.policyDigest,
    }),
    lastOperationId: revocation.operationId,
    updatedAt: input.at.toISOString(),
    updatedBy: input.actorAccountId,
    revokedAt: revocation.revocationTimestamp,
    revokedBy: revocation.revokerAccountId,
  };
}

// ---------------------------------------------------------------- validation

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): string | null {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return `${where} has an unexpected field "${key}"`;
  }
  return null;
}

function requiredString(value: unknown, where: string, max = MAX_TEXT): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return `${where} must be a non-empty string`;
  if (value.length > max) return `${where} is too long`;
  if (/[\u0000-\u001f\u007f]/.test(value)) return `${where} contains control characters`;
  return null;
}

function requiredHash(value: unknown, where: string): string | null {
  if (typeof value !== 'string' || !HEX64.test(value)) return `${where} must be a lowercase 64-hex digest`;
  return null;
}

function requiredPositiveInteger(value: unknown, where: string): string | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    return `${where} must be a positive integer`;
  }
  return null;
}

function requiredIso(value: unknown, where: string): string | null {
  try {
    requireIsoInstant(value, where);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : `${where} must be an ISO 8601 timestamp`;
  }
}

function requiredAccount(value: unknown, where: string): string | null {
  if (!isAccountId(value)) return `${where} is not a valid account id`;
  return null;
}

function requiredIssueKey(value: unknown, where: string): string | null {
  if (typeof value !== 'string' || !ISSUE_KEY_PATTERN.test(value)) return `${where} is not a valid Jira issue key`;
  return null;
}

function requiredPageId(value: unknown, where: string): string | null {
  if (typeof value !== 'string' || !PAGE_ID_PATTERN.test(value)) return `${where} is not a valid page id`;
  return null;
}

function requiredReference(value: unknown, where: string): string | null {
  if (typeof value !== 'string' || !SAFE_REFERENCE.test(value)) return `${where} is not a valid reference`;
  return null;
}

export type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

function identityMismatch(
  value: Record<string, unknown>,
  identity: LedgerIdentity,
  where: string,
): string | null {
  if (value.scopeHash !== identity.scopeHash) return `${where}.scopeHash does not match this repository scope`;
  if (value.issueHash !== identity.issueHash) return `${where}.issueHash does not match this issue`;
  if (value.installationId !== identity.installationId) return `${where}.installationId does not match this installation`;
  if (value.workspaceUuid !== identity.workspaceUuid) return `${where}.workspaceUuid does not match this workspace`;
  if (value.repositoryUuid !== identity.repositoryUuid) return `${where}.repositoryUuid does not match this repository`;
  if (value.jiraIssueKey !== identity.jiraIssueKey) return `${where}.jiraIssueKey does not match this issue`;
  return null;
}

export interface ApprovalEventExpectation {
  identity: LedgerIdentity;
  mapping: Mapping;
  /** When set, the record must be this exact approval ID (e.g. the pointer's). */
  approvalId?: string;
  /** Current source evidence, when available. */
  source?: SourceBinding;
  /** Current content digests, when available. */
  digests?: PolicyDigests;
  contractVersion?: number;
  approvalContractVersion?: number;
}

const APPROVAL_EVENT_KEYS = [
  'schemaVersion', 'approvalId', 'operationId', 'eventType', 'scopeHash', 'issueHash',
  'installationId', 'workspaceUuid', 'repositoryUuid', 'jiraIssueKey', 'contractDigest',
  'rulesDigest', 'policyDigest', 'contractVersion', 'approvalContractVersion',
  'approvalPropertyVersion', 'confluencePropertyVersion', 'approverAccountId',
  'approvalTimestamp', 'approvalReference', 'confluencePageId', 'confluencePropertyKey',
  'confluencePropertyId',
] as const;

export function parseApprovalEvent(raw: unknown, expected: ApprovalEventExpectation): Validated<ApprovalEvent> {
  const where = 'approval event';
  if (!isRecord(raw)) return { ok: false, error: `${where} is not an object` };
  const keys = exactKeys(raw, APPROVAL_EVENT_KEYS, where);
  if (keys !== null) return { ok: false, error: keys };
  if (raw.schemaVersion !== APPROVAL_LEDGER_SCHEMA_VERSION) {
    return { ok: false, error: `${where} has unsupported schemaVersion ${JSON.stringify(raw.schemaVersion)} (expected ${APPROVAL_LEDGER_SCHEMA_VERSION})` };
  }
  if (raw.eventType !== 'APPROVED') return { ok: false, error: `${where} eventType must be APPROVED` };
  const checks: Array<string | null> = [
    requiredHash(raw.approvalId, `${where}.approvalId`),
    requiredHash(raw.operationId, `${where}.operationId`),
    requiredHash(raw.scopeHash, `${where}.scopeHash`),
    requiredHash(raw.issueHash, `${where}.issueHash`),
    requiredString(raw.installationId, `${where}.installationId`),
    requiredString(raw.workspaceUuid, `${where}.workspaceUuid`),
    requiredString(raw.repositoryUuid, `${where}.repositoryUuid`),
    requiredIssueKey(raw.jiraIssueKey, `${where}.jiraIssueKey`),
    requiredHash(raw.contractDigest, `${where}.contractDigest`),
    requiredHash(raw.rulesDigest, `${where}.rulesDigest`),
    requiredHash(raw.policyDigest, `${where}.policyDigest`),
    requiredPositiveInteger(raw.contractVersion, `${where}.contractVersion`),
    requiredPositiveInteger(raw.approvalContractVersion, `${where}.approvalContractVersion`),
    requiredPositiveInteger(raw.approvalPropertyVersion, `${where}.approvalPropertyVersion`),
    requiredPositiveInteger(raw.confluencePropertyVersion, `${where}.confluencePropertyVersion`),
    requiredAccount(raw.approverAccountId, `${where}.approverAccountId`),
    requiredIso(raw.approvalTimestamp, `${where}.approvalTimestamp`),
    requiredReference(raw.approvalReference, `${where}.approvalReference`),
    requiredPageId(raw.confluencePageId, `${where}.confluencePageId`),
    requiredString(raw.confluencePropertyKey, `${where}.confluencePropertyKey`),
    requiredString(raw.confluencePropertyId, `${where}.confluencePropertyId`),
  ];
  const failed = checks.find((item) => item !== null);
  if (failed) return { ok: false, error: failed };

  const identityError = identityMismatch(raw, expected.identity, where);
  if (identityError) return { ok: false, error: identityError };
  if (raw.confluencePropertyKey !== RULES_PROPERTY_KEY) return { ok: false, error: `${where}.confluencePropertyKey must be ${RULES_PROPERTY_KEY}` };
  if (raw.confluencePageId !== expected.mapping.pageId) {
    return { ok: false, error: `${where}.confluencePageId does not match the mapped page` };
  }
  if (raw.approvalPropertyVersion !== raw.confluencePropertyVersion) {
    return { ok: false, error: `${where}.approvalPropertyVersion does not match the actual Confluence property version` };
  }
  if (raw.operationId !== approvalOperationIdFor(raw.approvalId as string)) {
    return { ok: false, error: `${where}.operationId does not correspond to the approval` };
  }
  if (raw.approvalReference !== approvalReferenceFor(raw.approvalId as string)) {
    return { ok: false, error: `${where}.approvalReference does not correspond to the approval` };
  }
  const expectedPolicy = policyDigestFor({
    identity: expected.identity,
    source: {
      pageId: raw.confluencePageId as string,
      propertyKey: raw.confluencePropertyKey as string,
      propertyId: raw.confluencePropertyId as string,
      propertyVersion: raw.confluencePropertyVersion as number,
    },
    contractVersion: raw.contractVersion as number,
    approvalContractVersion: raw.approvalContractVersion as number,
    approvalPropertyVersion: raw.approvalPropertyVersion as number,
    confluencePropertyVersion: raw.confluencePropertyVersion as number,
    contractDigest: raw.contractDigest as string,
    rulesDigest: raw.rulesDigest as string,
  });
  if (raw.policyDigest !== expectedPolicy) {
    return { ok: false, error: `${where}.policyDigest is not the digest of its content fields` };
  }
  if (expected.approvalId !== undefined && raw.approvalId !== expected.approvalId) {
    return { ok: false, error: `${where}.approvalId does not match the active pointer` };
  }
  if (raw.approvalId !== approvalIdFor(expected.identity, raw.policyDigest as string)) {
    return { ok: false, error: `${where}.approvalId is not derived from this approval content` };
  }

  if (expected.source !== undefined) {
    if (raw.confluencePageId !== expected.source.pageId) return { ok: false, error: `${where}.confluencePageId does not match the current source` };
    if (raw.confluencePropertyKey !== expected.source.propertyKey) return { ok: false, error: `${where}.confluencePropertyKey does not match the current source` };
    if (raw.confluencePropertyId !== expected.source.propertyId) return { ok: false, error: `${where}.confluencePropertyId does not match the current source` };
    if (raw.confluencePropertyVersion !== expected.source.propertyVersion) return { ok: false, error: `${where}.confluencePropertyVersion does not match the current source` };
  }
  if (expected.digests !== undefined) {
    if (raw.contractDigest !== expected.digests.contractDigest) return { ok: false, error: `${where} contract content does not match the current contract` };
    if (raw.rulesDigest !== expected.digests.rulesDigest) return { ok: false, error: `${where} rules/approval content does not match the current source` };
    if (raw.policyDigest !== expected.digests.policyDigest) return { ok: false, error: `${where} policy binding does not match the current source` };
  }
  if (expected.contractVersion !== undefined && raw.contractVersion !== expected.contractVersion) {
    return { ok: false, error: `${where} contract version does not match the current contract` };
  }
  if (expected.approvalContractVersion !== undefined && raw.approvalContractVersion !== expected.approvalContractVersion) {
    return { ok: false, error: `${where} approval contract version does not match the current contract` };
  }
  return { ok: true, value: raw as unknown as ApprovalEvent };
}

const REVOCATION_EVENT_KEYS = [
  'schemaVersion', 'revocationId', 'operationId', 'eventType', 'approvalId', 'scopeHash',
  'issueHash', 'installationId', 'workspaceUuid', 'repositoryUuid', 'jiraIssueKey',
  'contractDigest', 'rulesDigest', 'policyDigest', 'contractVersion', 'approvalContractVersion',
  'approvalPropertyVersion', 'confluencePropertyVersion', 'confluencePageId',
  'confluencePropertyKey', 'confluencePropertyId', 'revokerAccountId', 'revocationTimestamp',
  'revocationReference',
] as const;

const REVOCATION_EVENT_KEYS_OPTIONAL = [...REVOCATION_EVENT_KEYS, 'reason'] as const;

export interface RevocationEventExpectation {
  identity: LedgerIdentity;
  mapping: Mapping;
  approvalId?: string;
  approval?: ApprovalEvent;
  digests?: PolicyDigests;
}

export function parseRevocationEvent(raw: unknown, expected: RevocationEventExpectation): Validated<RevocationEvent> {
  const where = 'revocation marker';
  if (!isRecord(raw)) return { ok: false, error: `${where} is not an object` };
  const keys = exactKeys(raw, REVOCATION_EVENT_KEYS_OPTIONAL, where);
  if (keys !== null) return { ok: false, error: keys };
  if (raw.schemaVersion !== APPROVAL_LEDGER_SCHEMA_VERSION) {
    return { ok: false, error: `${where} has unsupported schemaVersion ${JSON.stringify(raw.schemaVersion)} (expected ${APPROVAL_LEDGER_SCHEMA_VERSION})` };
  }
  if (raw.eventType !== 'REVOKED') return { ok: false, error: `${where} eventType must be REVOKED` };
  const checks: Array<string | null> = [
    requiredHash(raw.revocationId, `${where}.revocationId`),
    requiredHash(raw.operationId, `${where}.operationId`),
    requiredHash(raw.approvalId, `${where}.approvalId`),
    requiredHash(raw.scopeHash, `${where}.scopeHash`),
    requiredHash(raw.issueHash, `${where}.issueHash`),
    requiredString(raw.installationId, `${where}.installationId`),
    requiredString(raw.workspaceUuid, `${where}.workspaceUuid`),
    requiredString(raw.repositoryUuid, `${where}.repositoryUuid`),
    requiredIssueKey(raw.jiraIssueKey, `${where}.jiraIssueKey`),
    requiredHash(raw.contractDigest, `${where}.contractDigest`),
    requiredHash(raw.rulesDigest, `${where}.rulesDigest`),
    requiredHash(raw.policyDigest, `${where}.policyDigest`),
    requiredPositiveInteger(raw.contractVersion, `${where}.contractVersion`),
    requiredPositiveInteger(raw.approvalContractVersion, `${where}.approvalContractVersion`),
    requiredPositiveInteger(raw.approvalPropertyVersion, `${where}.approvalPropertyVersion`),
    requiredPositiveInteger(raw.confluencePropertyVersion, `${where}.confluencePropertyVersion`),
    requiredPageId(raw.confluencePageId, `${where}.confluencePageId`),
    requiredString(raw.confluencePropertyKey, `${where}.confluencePropertyKey`),
    requiredString(raw.confluencePropertyId, `${where}.confluencePropertyId`),
    requiredAccount(raw.revokerAccountId, `${where}.revokerAccountId`),
    requiredIso(raw.revocationTimestamp, `${where}.revocationTimestamp`),
    requiredReference(raw.revocationReference, `${where}.revocationReference`),
  ];
  if (raw.reason !== undefined) {
    checks.push(requiredString(raw.reason, `${where}.reason`, 500));
  }
  const failed = checks.find((item) => item !== null);
  if (failed) return { ok: false, error: failed };

  const identityError = identityMismatch(raw, expected.identity, where);
  if (identityError) return { ok: false, error: identityError };
  if (raw.confluencePropertyKey !== RULES_PROPERTY_KEY) return { ok: false, error: `${where}.confluencePropertyKey must be ${RULES_PROPERTY_KEY}` };
  if (raw.confluencePageId !== expected.mapping.pageId) {
    return { ok: false, error: `${where}.confluencePageId does not match the mapped page` };
  }
  if (raw.approvalPropertyVersion !== raw.confluencePropertyVersion) {
    return { ok: false, error: `${where}.approvalPropertyVersion does not match the actual Confluence property version` };
  }
  if (raw.approvalId !== undefined && raw.approvalId !== expected.approvalId && expected.approvalId !== undefined) {
    return { ok: false, error: `${where}.approvalId does not match the approval it revokes` };
  }
  if (raw.revocationId !== revocationIdFor(raw.approvalId as string)) {
    return { ok: false, error: `${where}.revocationId is not derived from the approval` };
  }
  if (raw.operationId !== raw.revocationId) {
    return { ok: false, error: `${where}.operationId does not correspond to the revocation` };
  }
  if (raw.revocationReference !== revocationReferenceFor(raw.revocationId as string)) {
    return { ok: false, error: `${where}.revocationReference does not correspond to the revocation` };
  }
  const expectedPolicy = policyDigestFor({
    identity: expected.identity,
    source: {
      pageId: raw.confluencePageId as string,
      propertyKey: raw.confluencePropertyKey as string,
      propertyId: raw.confluencePropertyId as string,
      propertyVersion: raw.confluencePropertyVersion as number,
    },
    contractVersion: raw.contractVersion as number,
    approvalContractVersion: raw.approvalContractVersion as number,
    approvalPropertyVersion: raw.approvalPropertyVersion as number,
    confluencePropertyVersion: raw.confluencePropertyVersion as number,
    contractDigest: raw.contractDigest as string,
    rulesDigest: raw.rulesDigest as string,
  });
  if (raw.policyDigest !== expectedPolicy) {
    return { ok: false, error: `${where}.policyDigest is not the digest of its content fields` };
  }
  if (expected.approval !== undefined) {
    const approval = expected.approval;
    for (const field of [
      'approvalId', 'scopeHash', 'issueHash', 'installationId', 'workspaceUuid', 'repositoryUuid',
      'jiraIssueKey', 'contractDigest', 'rulesDigest', 'policyDigest', 'contractVersion',
      'approvalContractVersion', 'approvalPropertyVersion', 'confluencePropertyVersion',
      'confluencePageId', 'confluencePropertyKey', 'confluencePropertyId',
    ] as const) {
      if (raw[field] !== approval[field]) return { ok: false, error: `${where}.${field} does not match the approval it revokes` };
    }
  }
  if (expected.digests !== undefined) {
    if (raw.contractDigest !== expected.digests.contractDigest || raw.rulesDigest !== expected.digests.rulesDigest || raw.policyDigest !== expected.digests.policyDigest) {
      return { ok: false, error: `${where} does not match the current policy content` };
    }
  }
  return { ok: true, value: raw as unknown as RevocationEvent };
}

const POINTER_KEYS = [
  'schemaVersion', 'scopeHash', 'issueHash', 'installationId', 'workspaceUuid', 'repositoryUuid',
  'jiraIssueKey', 'status', 'approvalId', 'policyDigest', 'contractDigest', 'rulesDigest',
  'revocationId', 'pointerRevisionId', 'lastOperationId', 'updatedAt', 'updatedBy', 'revokedAt',
  'revokedBy',
] as const;

export interface ActivePointerExpectation {
  identity: LedgerIdentity;
  mapping: Mapping;
}

export function parseActivePointer(raw: unknown, expected: ActivePointerExpectation): Validated<ActivePointer> {
  const where = 'active pointer';
  if (!isRecord(raw)) return { ok: false, error: `${where} is not an object` };
  const keys = exactKeys(raw, POINTER_KEYS, where);
  if (keys !== null) return { ok: false, error: keys };
  if (raw.schemaVersion !== APPROVAL_LEDGER_SCHEMA_VERSION) {
    return { ok: false, error: `${where} has unsupported schemaVersion ${JSON.stringify(raw.schemaVersion)} (expected ${APPROVAL_LEDGER_SCHEMA_VERSION})` };
  }
  const checks: Array<string | null> = [
    requiredHash(raw.scopeHash, `${where}.scopeHash`),
    requiredHash(raw.issueHash, `${where}.issueHash`),
    requiredString(raw.installationId, `${where}.installationId`),
    requiredString(raw.workspaceUuid, `${where}.workspaceUuid`),
    requiredString(raw.repositoryUuid, `${where}.repositoryUuid`),
    requiredIssueKey(raw.jiraIssueKey, `${where}.jiraIssueKey`),
    requiredHash(raw.pointerRevisionId, `${where}.pointerRevisionId`),
    requiredHash(raw.lastOperationId, `${where}.lastOperationId`),
    requiredIso(raw.updatedAt, `${where}.updatedAt`),
    requiredAccount(raw.updatedBy, `${where}.updatedBy`),
  ];
  const status = raw.status;
  if (status !== 'APPROVED' && status !== 'REVOKED' && status !== 'ABSENT') {
    return { ok: false, error: `${where}.status must be APPROVED, REVOKED or ABSENT` };
  }
  if (status !== 'ABSENT') {
    checks.push(
      requiredHash(raw.approvalId, `${where}.approvalId`),
      requiredHash(raw.policyDigest, `${where}.policyDigest`),
      requiredHash(raw.contractDigest, `${where}.contractDigest`),
      requiredHash(raw.rulesDigest, `${where}.rulesDigest`),
    );
  }
  if (status === 'REVOKED') {
    checks.push(
      requiredHash(raw.revocationId, `${where}.revocationId`),
      requiredIso(raw.revokedAt, `${where}.revokedAt`),
      requiredAccount(raw.revokedBy, `${where}.revokedBy`),
    );
  }
  const failed = checks.find((item) => item !== null);
  if (failed) return { ok: false, error: failed };
  if (status === 'ABSENT') {
    if (raw.approvalId !== undefined || raw.policyDigest !== undefined || raw.contractDigest !== undefined || raw.rulesDigest !== undefined || raw.revocationId !== undefined || raw.revokedAt !== undefined || raw.revokedBy !== undefined) {
      return { ok: false, error: `${where} with status ABSENT must not carry approval or revocation fields` };
    }
  }
  if (status === 'APPROVED') {
    if (raw.revocationId !== undefined || raw.revokedAt !== undefined || raw.revokedBy !== undefined) {
      return { ok: false, error: `${where} with status APPROVED must not carry revocation fields` };
    }
  }
  if (status === 'REVOKED') {
    if (raw.revokedAt === undefined || raw.revokedBy === undefined || raw.revocationId === undefined) {
      return { ok: false, error: `${where} with status REVOKED must carry revocationId, revokedAt and revokedBy` };
    }
  }
  const identityError = identityMismatch(raw, expected.identity, where);
  if (identityError) return { ok: false, error: identityError };
  const scope = expected.identity.scopeHash;
  const issue = expected.identity.issueHash;

  if (status === 'APPROVED') {
    if (raw.lastOperationId !== raw.approvalId) {
      return { ok: false, error: `${where}.lastOperationId does not name its approval` };
    }
    const revision = approvedPointerRevisionId({
      scopeHash: scope,
      issueHash: issue,
      approvalId: raw.approvalId as string,
      policyDigest: raw.policyDigest as string,
    });
    if (raw.pointerRevisionId !== revision) return { ok: false, error: `${where}.pointerRevisionId does not correspond to its approval` };
  }
  if (status === 'REVOKED') {
    if (raw.lastOperationId !== raw.revocationId) {
      return { ok: false, error: `${where}.lastOperationId does not name its revocation` };
    }
    const revision = revokedPointerRevisionId({
      scopeHash: scope,
      issueHash: issue,
      approvalId: raw.approvalId as string,
      revocationId: raw.revocationId as string,
      policyDigest: raw.policyDigest as string,
    });
    if (raw.pointerRevisionId !== revision) return { ok: false, error: `${where}.pointerRevisionId does not correspond to its revocation` };
  }
  if (status === 'ABSENT') {
    // An ABSENT pointer is just a marker; the revision is derived so a stale pointer cannot claim it.
    const revision = sha256(canonicalJson({
      domain: 'scope-sentinel/active-pointer-revision/v2',
      scopeHash: scope,
      issueHash: issue,
      status: 'ABSENT',
      lastOperationId: raw.lastOperationId,
    }));
    if (raw.pointerRevisionId !== revision) return { ok: false, error: `${where}.pointerRevisionId does not correspond to its status` };
    if (raw.lastOperationId !== sha256(canonicalJson({ domain: 'scope-sentinel/absent-operation/v2', scopeHash: scope, issueHash: issue }))) {
      return { ok: false, error: `${where}.lastOperationId does not correspond to this issue` };
    }
  }
  return { ok: true, value: raw as unknown as ActivePointer };
}

// ---------------------------------------------------------------- resolution

export type LedgerState = 'APPROVED' | 'REVOKED' | 'POLICY_CHANGED' | 'ABSENT' | 'INCOMPLETE' | 'INVALID';

export interface LedgerVerification {
  state: LedgerState;
  detail: string;
  /** True when current source digests were supplied and matched (or were the basis of a content mismatch). */
  checkedCurrentContent: boolean;
  approvalId?: string;
  pointer?: ActivePointer;
  approval?: ApprovalEvent;
  revocation?: RevocationEvent;
}

export interface LedgerExpectation {
  identity: LedgerIdentity;
  mapping: Mapping;
  /** Current content digests. When absent the check is structural only and never claims current binding. */
  digests?: PolicyDigests;
  source?: SourceBinding;
  contractVersion?: number;
  approvalContractVersion?: number;
}

function failure(state: LedgerState, detail: string, checkedCurrentContent: boolean, extra: Partial<LedgerVerification> = {}): LedgerVerification {
  return { state, detail, checkedCurrentContent, ...extra };
}

function pointerMatchesApproval(pointer: ActivePointer, approval: ApprovalEvent): string | null {
  if (pointer.approvalId !== approval.approvalId) return 'active pointer names a different approval';
  if (pointer.policyDigest !== approval.policyDigest) return 'active pointer policy digest does not match the approval';
  if (pointer.contractDigest !== approval.contractDigest) return 'active pointer contract digest does not match the approval';
  if (pointer.rulesDigest !== approval.rulesDigest) return 'active pointer rules digest does not match the approval';
  // A revoked pointer records the REVOCATION as its last operation, not the approval. Requiring the
  // approval operation here would make every valid REVOKED pointer structurally invalid and leave
  // revocation unreportable forever.
  if (pointer.status === 'REVOKED') {
    const revocationId = revocationIdFor(approval.approvalId);
    if (pointer.revocationId !== revocationId) return 'active pointer revocation does not correspond to the approval';
    if (pointer.lastOperationId !== revocationId) return 'active pointer operation does not match the revocation';
    return null;
  }
  if (pointer.lastOperationId !== approval.operationId) return 'active pointer operation does not match the approval';
  return null;
}

/**
 * Resolve the ledger against current source evidence. The active pointer is only an index; a
 * pointer that disagrees with its immutable approval is invalid, not authoritative. A revocation
 * marker wins over an APPROVED pointer, and a marker is only accepted after validating that it names
 * this approval and repeats its exact content binding.
 */
export async function resolveApprovalLedger(
  store: ConfigStore,
  expectation: LedgerExpectation,
): Promise<LedgerVerification> {
  const { identity, mapping, digests } = expectation;
  const checked = digests !== undefined;
  const pointerRaw = await store.get(activeKey(identity.scopeHash, identity.issueHash));

  if (pointerRaw === undefined || pointerRaw === null) {
    if (digests === undefined) {
      return failure('ABSENT', 'no approval has been recorded for this issue', false);
    }
    // The pointer is missing. A retry may have written the immutable approval but failed before the
    // pointer. We can still detect the content-derived record and marker, but merge must not pass
    // until the pointer has been safely written and read back.
    const derivedId = approvalIdFor(identity, digests.policyDigest);
    const [eventRaw, markerRaw] = await Promise.all([
      store.get(approvalKey(identity.scopeHash, derivedId)),
      store.get(revokedKey(identity.scopeHash, derivedId)),
    ]);
    if (eventRaw === undefined && markerRaw === undefined) {
      return failure('ABSENT', 'no approval has been recorded for this issue', true);
    }
    if (eventRaw === undefined && markerRaw !== undefined) {
      return failure('INVALID', 'a revocation marker exists for the current content but its approval record is missing', true);
    }
    const event = parseApprovalEvent(eventRaw, {
      identity,
      mapping,
      approvalId: derivedId,
      ...(expectation.source !== undefined ? { source: expectation.source } : {}),
      digests,
      ...(expectation.contractVersion !== undefined ? { contractVersion: expectation.contractVersion } : {}),
      ...(expectation.approvalContractVersion !== undefined ? { approvalContractVersion: expectation.approvalContractVersion } : {}),
    });
    if (!event.ok) return failure('INVALID', `approval record is invalid: ${event.error}`, true);
    if (markerRaw !== undefined) {
      const marker = parseRevocationEvent(markerRaw, { identity, mapping, approvalId: derivedId, approval: event.value, digests });
      if (!marker.ok) return failure('INVALID', `revocation marker is invalid: ${marker.error}`, true);
      return failure('REVOKED', 'this approval was revoked; the active pointer is missing and can be repaired by retrying revocation', true, {
        approvalId: derivedId,
        approval: event.value,
        revocation: marker.value,
      });
    }
    return failure('INCOMPLETE', 'the approval record exists for the current content but the active pointer is missing; retry approval to repair the pointer before merging', true, {
      approvalId: derivedId,
      approval: event.value,
    });
  }

  const pointer = parseActivePointer(pointerRaw, { identity, mapping });
  if (!pointer.ok) return failure('INVALID', `active pointer is invalid: ${pointer.error}`, checked);
  const pointerValue = pointer.value;

  if (pointerValue.status === 'ABSENT') {
    return failure('ABSENT', 'the active pointer records no approval for this issue', checked);
  }

  const approvalId = pointerValue.approvalId;
  if (approvalId === undefined) return failure('INVALID', 'active pointer names no approval', checked);
  const [eventRaw, markerRaw] = await Promise.all([
    store.get(approvalKey(identity.scopeHash, approvalId)),
    store.get(revokedKey(identity.scopeHash, approvalId)),
  ]);

  const eventExpectation: ApprovalEventExpectation = {
    identity,
    mapping,
    approvalId,
    ...(expectation.source !== undefined ? { source: expectation.source } : {}),
    ...(digests !== undefined ? { digests } : {}),
    ...(expectation.contractVersion !== undefined ? { contractVersion: expectation.contractVersion } : {}),
    ...(expectation.approvalContractVersion !== undefined ? { approvalContractVersion: expectation.approvalContractVersion } : {}),
  };
  if (eventRaw === undefined || eventRaw === null) {
    return failure('INVALID', 'the active pointer names an approval record that is missing', checked, { pointer: pointerValue });
  }
  // First validate structure/identity, without current content, so the marker can be checked too.
  const structuralEvent = parseApprovalEvent(eventRaw, { identity, mapping, approvalId });
  if (!structuralEvent.ok) {
    return failure('INVALID', `approval record is invalid: ${structuralEvent.error}`, checked, { pointer: pointerValue });
  }
  const eventValue = structuralEvent.value;
  const pointerError = pointerMatchesApproval(pointerValue, eventValue);
  if (pointerError !== null) return failure('INVALID', pointerError, checked, { pointer: pointerValue, approval: eventValue });

  // A marker at this approval's key is authoritative even while the pointer still says APPROVED.
  if (markerRaw !== undefined && markerRaw !== null) {
    const marker = parseRevocationEvent(markerRaw, { identity, mapping, approvalId, approval: eventValue });
    if (!marker.ok) return failure('INVALID', `revocation marker is invalid: ${marker.error}`, checked, { pointer: pointerValue, approval: eventValue });
    const revokedContentMatchesCurrent = digests === undefined
      || (eventValue.contractDigest === digests.contractDigest
        && eventValue.rulesDigest === digests.rulesDigest
        && eventValue.policyDigest === digests.policyDigest);
    if (pointerValue.status === 'APPROVED') {
      if (digests !== undefined && !revokedContentMatchesCurrent) {
        return failure('POLICY_CHANGED', 'the current policy differs from the revoked approval; the current content has no approval', checked, {
          approvalId,
          pointer: pointerValue,
          approval: eventValue,
          revocation: marker.value,
        });
      }
      return failure('REVOKED', 'the approval was revoked after the active pointer was written; the pointer is stale and revocation takes precedence', checked, {
        approvalId,
        pointer: pointerValue,
        approval: eventValue,
        revocation: marker.value,
      });
    }
    if (pointerValue.status === 'REVOKED') {
      if (pointerValue.revocationId !== marker.value.revocationId) {
        return failure('INVALID', 'the revoked pointer names a different revocation marker', checked, { pointer: pointerValue, approval: eventValue });
      }
      if (pointerValue.revokedAt !== marker.value.revocationTimestamp || pointerValue.revokedBy !== marker.value.revokerAccountId) {
        return failure('INVALID', 'the revoked pointer metadata does not match the revocation marker', checked, { pointer: pointerValue, approval: eventValue });
      }
      if (digests !== undefined && !revokedContentMatchesCurrent) {
        return failure('POLICY_CHANGED', 'the current policy differs from the revoked approval; the current content has no approval', checked, {
          approvalId,
          pointer: pointerValue,
          approval: eventValue,
          revocation: marker.value,
        });
      }
      return failure('REVOKED', 'the policy approval was revoked', checked, {
        approvalId,
        pointer: pointerValue,
        approval: eventValue,
        revocation: marker.value,
      });
    }
    return failure('INVALID', 'unexpected pointer state with a revocation marker', checked, { pointer: pointerValue, approval: eventValue, revocation: marker.value });
  }

  // No revocation marker.
  if (pointerValue.status === 'REVOKED') {
    return failure('INVALID', 'the active pointer says REVOKED but no valid revocation marker exists', checked, { pointer: pointerValue, approval: eventValue });
  }

  // APPROVED pointer. If current content was provided, it must match the immutable record and the
  // pointer. A mismatch means the source changed since approval; it is not an approval of the new
  // content and must not pass.
  if (digests !== undefined) {
    const currentEvent = parseApprovalEvent(eventRaw, eventExpectation);
    if (!currentEvent.ok) {
      return failure('POLICY_CHANGED', `the current policy does not match the approved record: ${currentEvent.error}`, true, {
        approvalId,
        pointer: pointerValue,
        approval: eventValue,
      });
    }
    return failure('APPROVED', 'the current policy matches the verified approval ledger', true, {
      approvalId,
      pointer: pointerValue,
      approval: eventValue,
    });
  }
  return failure('APPROVED', 'the ledger records an approval, but the current policy content was not checked', false, {
    approvalId,
    pointer: pointerValue,
    approval: eventValue,
  });
}

/** True only for a fully verified, content-bound approval. */
export function isVerifiedApproval(verification: LedgerVerification): boolean {
  return verification.state === 'APPROVED' && verification.checkedCurrentContent;
}
