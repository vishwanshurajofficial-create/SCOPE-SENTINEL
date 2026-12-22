/**
 * The admin page's server side: who may write, what is currently configured, and whether a mapping
 * would actually enforce anything.
 *
 * Three rules shape this file:
 *
 *  1. **Repository identity never comes from the payload.** A resolver is callable by anyone who can
 *     load the surface, and the payload is whatever they sent. The workspace and repository UUIDs come
 *     from the invocation context, which Forge validates in full.
 *  2. **The frontend does not authorize.** Every entry point re-derives the repository, re-checks the
 *     caller, and reads or writes only the key that identity hashes to.
 *  3. **Saved is not ready.** A mapping is only READY when the contract, its approval provenance, the
 *     page property and the compile all pass. Anything less is reported as what it is.
 *  4. **Approval and revocation require explicit backend authorization.** The resolver context accountId
 *     is the only trusted identity; client payloads are never trusted for actor identity.
 *
 * No `@forge/api` here: authorisation is injected as a function so the tests can prove the refusal
 * paths, and so this file can be reviewed without knowing which product answered.
 */
import { compile } from '../core/policy/compile';
import { contractBlocker } from '../core/contract/changeContract';
import {
  ISSUE_KEY,
  PAGE_ID,
  mappingKey,
  parseMapping,
  readMapping,
  writeMapping,
  scopeHash,
  issueHash,
  approvalKey,
  revokedKey,
  activeKey,
  approversKey,
  getInstallationId,
  generateApprovalId,
  type ConfigStore,
  type Mapping,
  type PolicyAddress,
  type ApproverList,
  type ApprovalEvent,
  type RevocationEvent,
  type ActivePointer,
  APPROVER_LIST_SCHEMA_VERSION,
} from './configRegistry';
import {
  approvalIdFor,
  buildApprovalEvent,
  buildApprovedPointer,
  buildRevocationEvent,
  buildRevokedPointer,
  isVerifiedApproval,
  ledgerIdentity,
  parseApprovalEvent,
  parseRevocationEvent,
  resolveApprovalLedger,
} from './approvalLedger';
import {
  forgePolicyTransport,
  verifyPolicySource,
  verifyPolicyWithLedger,
  type LedgerVerificationResult,
  type PolicySourceEvidence,
  type PolicyTransport,
} from './policySource';
import {
  MAX_APPROVER_ACCOUNTS,
  allowlistContains,
  isAccountId,
  parseStoredApproverList,
  validateAccountList,
} from './approverAllowlist';

/**
 * The states the page reports. `VALIDATING` is a frontend-only state (a request is in flight), so it
 * is not produced here; every value below is something the server can actually establish.
 */
export type ReadinessState =
  | 'NOT_CONFIGURED'
  | 'CONFIGURED'
  | 'READY'
  | 'INVALID'
  | 'INCOMPLETE'
  | 'AUTHORIZATION_DENIED'
  | 'POLICY_CHANGED'
  | 'APPROVED'
  | 'REVOKED'
  | 'CONFLICT';

/**
 * The result of asking whether the *caller* may manage this repository's governance.
 *
 * `denied` is a decision; `unverifiable` means the check could not be completed. They are kept apart
 * because they lead to different advice ("ask a repository administrator" vs "try again / contact
 * support"), and because collapsing the second into the first would report an outage as a policy.
 */
export type Authorization =
  | { ok: true }
  | { ok: false; reason: 'denied' | 'unverifiable'; detail: string };

/** Reads the caller's authority over one repository. Injected: the platform binding lives in resolver.ts. */
export type Authorizer = (address: PolicyAddress, accountId: string) => Promise<Authorization>;

export interface Readiness {
  state: ReadinessState;
  /** One sentence, safe to show. Never contains a token, a storage value or a stack. */
  detail: string;
  mapping: Mapping | null;
  /**
   * Present once a mapping was verified far enough to describe it. Counts and the page/expiry
   * binding are absent on a revocation response, where the source was not re-read, rather than
   * being filled with placeholders that read like real policy values.
   */
  policy?: {
    contractId?: string;
    ruleCount?: number;
    tierACount?: number;
    tierBCount?: number;
    pageVersion?: number;
    expiresAt?: string;
    approvalStatus?: {
      status: 'ABSENT' | 'APPROVED' | 'REVOKED' | 'POLICY_CHANGED';
      approvalId?: string;
      approvalReference?: string;
      approvedAt?: string;
      revokedAt?: string;
      revokedBy?: string;
      policyDigest?: string;
    };
  };
  /** Which step refused. Drives the page's advice, not the decision. */
  stage?: string;
  /**
   * Source readiness is reported separately from approval-ledger readiness. `source.state` says
   * whether the contract, changelog provenance, rules, page binding and compile are valid on their
   * own; `ledger` says what the application approval ledger proved about that exact content. A page
   * can show "source valid, no application approval yet" without either fact masking the other.
   */
  source?: {
    state: 'READY' | 'INCOMPLETE' | 'INVALID';
    detail: string;
  };
  ledger?: {
    state: 'APPROVED' | 'REVOKED' | 'POLICY_CHANGED' | 'ABSENT' | 'INCOMPLETE' | 'INVALID';
    checked: boolean;
    detail: string;
  };
  /**
   * The repository this answer is about, from the invocation context. Echoed so the page can name it
   * instead of asserting "the repository you opened"; it is not a capability and grants nothing.
   */
  repository?: { workspaceUuid: string; repositoryUuid: string };
}

/** The repository identity the page is operating on, as read from the invocation context. */
export interface AdminContext {
  workspaceUuid: string;
  repositoryUuid: string;
  /** Absent for an unauthenticated invocation; those are refused rather than trusted. */
  accountId?: string;
}

export interface AdminDeps {
  store: ConfigStore;
  transport?: PolicyTransport;
  authorize: Authorizer;
  now: () => Date;
}

const UUID = /^\{?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}?$/;

/**
 * Validates the context this file is allowed to act on. A malformed UUID is a refusal, not something
 * to hash into a key: `mappingKey` would happily accept it, and two different bad strings would then
 * be two different repositories.
 */
const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One spelling of an identity, so a bare UUID and its wrapped form never become two commits. */
function canonicalUuid(value: string): string {
  return BARE_UUID.test(value) ? `{${value}}` : value;
}

export function parseAdminContext(context: unknown): AdminContext | null {
  if (typeof context !== 'object' || context === null) return null;
  const c = context as Record<string, unknown>;
  const extension = typeof c.extension === 'object' && c.extension !== null
    ? (c.extension as Record<string, unknown>)
    : null;
  const extensionRepository = typeof extension?.repository === 'object' && extension.repository !== null
    ? (extension.repository as Record<string, unknown>)
    : null;
  // Exactly the resolver contract: @forge/resolver 2.0.2 adds `accountId` at the top level from the
  // backend principal, and docs define `workspaceId` plus the module's `extension`. `principal` is
  // not part of the resolver context, so it is deliberately not accepted as actor identity.
  const workspaceUuid = c.workspaceId;
  const repositoryUuid = extensionRepository?.uuid;
  if (typeof workspaceUuid !== 'string' || !UUID.test(workspaceUuid)) return null;
  if (typeof repositoryUuid !== 'string' || !UUID.test(repositoryUuid)) return null;
  const accountId = typeof c.accountId === 'string' && c.accountId.length > 0 ? c.accountId : undefined;
  return {
    workspaceUuid: canonicalUuid(workspaceUuid),
    repositoryUuid: canonicalUuid(repositoryUuid),
    ...(accountId === undefined ? {} : { accountId }),
  };
}

const addressOf = (context: AdminContext): PolicyAddress => ({
  workspaceUuid: context.workspaceUuid,
  repositoryUuid: context.repositoryUuid,
});

/** Read the stored mapping without throwing: "not configured" is a state, not an error, for the page. */
async function storedMapping(address: PolicyAddress, store: ConfigStore): Promise<Mapping | null> {
  try {
    return await readMapping(address, store);
  } catch {
    // Both "nothing stored" and "stored but unparseable" land here. The page reports the resulting
    // state as NOT_CONFIGURED either way, and deliberately does not echo the stored bytes back.
    return null;
  }
}

type ReadRole = 'admin' | 'approver';

/**
 * Read authority: effective repository admin, or an allowlisted approver. The allowlist is the only
 * storage read made before the role is known; mapping, ledger and product reads happen after it.
 * A failed admin check is not a denial by itself: an allowlisted non-admin is a legitimate reader.
 */
async function readRole(
  context: AdminContext,
  deps: AdminDeps,
): Promise<{ ok: true; role: ReadRole } | { ok: false; readiness: Readiness }> {
  const denied = { ok: false as const, readiness: {
    state: 'AUTHORIZATION_DENIED' as const,
    detail: 'this account is not authorized to read this repository\'s governance configuration',
    mapping: null,
    stage: 'authorization',
  } };
  if (context.accountId === undefined) return denied;
  const address = addressOf(context);
  let authorization: Authorization;
  try {
    authorization = await deps.authorize(address, context.accountId);
  } catch {
    authorization = { ok: false, reason: 'unverifiable', detail: 'repository administration could not be verified' };
  }
  if (authorization.ok) return { ok: true, role: 'admin' };
  if ((await allowlistMembership(address, context.accountId, deps)) === 'member') {
    return { ok: true, role: 'approver' };
  }
  return denied;
}

const APPROVER_DETAIL: Record<ReadinessState, string> = {
  NOT_CONFIGURED: 'no governance mapping is saved for this repository; merges are blocked until setup and approval complete',
  CONFIGURED: 'a mapping is saved; its policy has not been verified against the current content',
  READY: 'the current policy is verified and approved by the application approval ledger',
  INVALID: 'the policy could not be verified; merges are blocked',
  INCOMPLETE: 'the policy is not ready for approval; merges are blocked',
  AUTHORIZATION_DENIED: 'this account is not authorized to perform that action',
  POLICY_CHANGED: 'the policy content changed; the current content is not approved',
  APPROVED: 'the current policy is approved and verified',
  REVOKED: 'the approval has been revoked; merges are blocked until new content is approved',
  CONFLICT: 'the governance state could not be confirmed; retry before relying on it',
};

/**
 * The same governance status for an allowlisted non-admin approver, without account ids, approval
 * references, digests or raw source errors. State, stage, policy metadata and source/ledger state
 * are what an approval decision needs; the identifiers and raw details are not.
 */
function minimizeForApprover(readiness: Readiness): Readiness {
  const status = readiness.policy?.approvalStatus;
  const approvalStatus = status === undefined ? undefined : {
    status: status.status,
    ...(status.approvedAt === undefined ? {} : { approvedAt: status.approvedAt }),
    ...(status.revokedAt === undefined ? {} : { revokedAt: status.revokedAt }),
  };
  const policy = readiness.policy === undefined ? undefined : {
    ...(readiness.policy.contractId === undefined ? {} : { contractId: readiness.policy.contractId }),
    ...(readiness.policy.ruleCount === undefined ? {} : { ruleCount: readiness.policy.ruleCount }),
    ...(readiness.policy.tierACount === undefined ? {} : { tierACount: readiness.policy.tierACount }),
    ...(readiness.policy.tierBCount === undefined ? {} : { tierBCount: readiness.policy.tierBCount }),
    ...(readiness.policy.pageVersion === undefined ? {} : { pageVersion: readiness.policy.pageVersion }),
    ...(readiness.policy.expiresAt === undefined ? {} : { expiresAt: readiness.policy.expiresAt }),
    ...(approvalStatus === undefined ? {} : { approvalStatus }),
  };
  const source = readiness.source === undefined ? undefined : {
    state: readiness.source.state,
    detail: readiness.source.state === 'READY'
      ? 'the policy source is valid'
      : readiness.source.state === 'INCOMPLETE'
        ? 'the policy source is not complete'
        : 'the policy source could not be verified',
  };
  const ledger = readiness.ledger === undefined ? undefined : {
    state: readiness.ledger.state,
    checked: readiness.ledger.checked,
    detail: readiness.ledger.state === 'APPROVED'
      ? 'the current content is approved by the application approval ledger'
      : readiness.ledger.state === 'REVOKED'
        ? 'a revocation marker is authoritative for this content'
        : readiness.ledger.state === 'POLICY_CHANGED'
          ? 'the recorded approval is for different content'
          : readiness.ledger.state === 'ABSENT'
            ? 'no approval is recorded for the current content'
            : readiness.ledger.state === 'INCOMPLETE'
              ? 'the approval ledger is incomplete'
              : 'the approval ledger could not be verified',
  };
  return {
    state: readiness.state,
    detail: APPROVER_DETAIL[readiness.state],
    mapping: readiness.mapping,
    ...(readiness.stage === undefined ? {} : { stage: readiness.stage }),
    ...(policy === undefined ? {} : { policy }),
    ...(source === undefined ? {} : { source }),
    ...(ledger === undefined ? {} : { ledger }),
    ...(readiness.repository === undefined ? {} : { repository: readiness.repository }),
  };
}

type PolicyApprovalStatus = NonNullable<NonNullable<Readiness['policy']>['approvalStatus']>;

interface Assessment {
  readiness: Readiness;
  result: LedgerVerificationResult;
}

function ledgerSummary(ledger: NonNullable<LedgerVerificationResult['ledger']>): NonNullable<Readiness['ledger']> {
  return { state: ledger.state, checked: ledger.checkedCurrentContent, detail: ledger.detail };
}

function approvalStatusOf(
  ledger: NonNullable<LedgerVerificationResult['ledger']>,
): PolicyApprovalStatus | undefined {
  const approval = ledger.approval;
  switch (ledger.state) {
    case 'APPROVED':
      const approvedApprovalId = ledger.approvalId ?? approval?.approvalId;
      return {
        status: 'APPROVED',
        ...(approvedApprovalId === undefined ? {} : { approvalId: approvedApprovalId }),
        ...(approval?.approvalReference === undefined ? {} : { approvalReference: approval.approvalReference }),
        ...(approval?.approvalTimestamp === undefined ? {} : { approvedAt: approval.approvalTimestamp }),
        ...(approval?.policyDigest === undefined ? {} : { policyDigest: approval.policyDigest }),
      };
    case 'REVOKED':
      const revokedApprovalId = ledger.approvalId ?? approval?.approvalId;
      return {
        status: 'REVOKED',
        ...(revokedApprovalId === undefined ? {} : { approvalId: revokedApprovalId }),
        ...(approval?.approvalReference === undefined ? {} : { approvalReference: approval.approvalReference }),
        ...(approval?.approvalTimestamp === undefined ? {} : { approvedAt: approval.approvalTimestamp }),
        ...(ledger.revocation?.revocationTimestamp === undefined ? {} : { revokedAt: ledger.revocation.revocationTimestamp }),
        ...(ledger.revocation?.revokerAccountId === undefined ? {} : { revokedBy: ledger.revocation.revokerAccountId }),
        ...(approval?.policyDigest === undefined ? {} : { policyDigest: approval.policyDigest }),
      };
    case 'POLICY_CHANGED':
      const changedApprovalId = ledger.approvalId ?? approval?.approvalId;
      return {
        status: 'POLICY_CHANGED',
        ...(changedApprovalId === undefined ? {} : { approvalId: changedApprovalId }),
        ...(approval?.approvalReference === undefined ? {} : { approvalReference: approval.approvalReference }),
        ...(approval?.approvalTimestamp === undefined ? {} : { approvedAt: approval.approvalTimestamp }),
      };
    case 'ABSENT':
      return { status: 'ABSENT' };
    default:
      return undefined;
  }
}

/**
 * Evaluate source and ledger together and describe both independently.
 *
 * `source.state` is READY only when the contract, its changelog provenance, its cross-system approval
 * claim, the page/property binding, the Confluence property version, expiry and compile all pass.
 * `ledger` reports what the immutable records prove about that exact content. Overall readiness is
 * READY only when BOTH are true; a valid source with no application approval is INCOMPLETE (its
 * approval awaiting) even though setup can still be saved.
 */
async function assessPolicy(
  mapping: Mapping,
  deps: Pick<AdminDeps, 'transport' | 'now' | 'store'>,
  address: PolicyAddress,
): Promise<Assessment> {
  const transport = deps.transport ?? forgePolicyTransport;
  const result = await verifyPolicyWithLedger(mapping, transport, deps.store, address);
  const { read, evidence, ledger } = result;
  const ledgerField = ledger === null ? undefined : ledgerSummary(ledger);
  const base = {
    mapping,
    ...(ledgerField === undefined ? {} : { ledger: ledgerField }),
  };

  if (evidence === null) {
    // Source verification failed or there is no contract yet. The ledger may still have been read
    // structurally, but it is never reported as a current-content approval.
    const incompleteStage = read.stage === 'changelog' || read.stage === 'contract-absent' || read.stage === 'rules';
    const state: ReadinessState = read.error !== undefined
      ? (incompleteStage ? 'INCOMPLETE' : 'INVALID')
      : 'INCOMPLETE';
    const detail = read.error
      ?? (read.contract === null
        ? 'the Jira issue carries no change contract'
        : 'the policy source could not be verified');
    return {
      readiness: {
        ...base,
        state,
        detail,
        source: { state: state === 'INCOMPLETE' ? 'INCOMPLETE' : 'INVALID', detail },
        ...(read.stage === undefined ? {} : { stage: read.stage }),
      },
      result,
    };
  }

  const contract = evidence.contract;
  const sourceInvalid = (state: 'READY' | 'INCOMPLETE' | 'INVALID', detail: string, stage: string, policy?: Readiness['policy']): Assessment => ({
    readiness: {
      ...base,
      state,
      detail,
      source: { state, detail },
      ...(policy === undefined ? {} : { policy }),
      ...(stage === '' ? {} : { stage }),
    },
    result,
  });

  // Expiry is decided once, here, from the merge clock's injected now.
  const expired = contractBlocker(contract, deps.now());
  if (expired !== null) {
    return sourceInvalid('INVALID', expired, 'contract');
  }

  let compiled: ReturnType<typeof compile>;
  try {
    compiled = compile(evidence.record);
  } catch (error) {
    return sourceInvalid(
      'INVALID',
      `the policy does not compile: ${error instanceof Error ? error.message : 'unknown'}`,
      'rules',
    );
  }

  const source = { state: 'READY' as const, detail: 'the contract, changelog approval, rules, page binding and compile are valid' };
  const policyBase = {
    contractId: evidence.mapping.issueKey,
    ruleCount: compiled.ruleCount,
    tierACount: compiled.tierACount,
    tierBCount: compiled.tierBCount,
    pageVersion: evidence.source.propertyVersion,
    expiresAt: contract.expiresAt,
  };
  const withLedger = (state: ReadinessState, detail: string, approvalStatus?: PolicyApprovalStatus): Assessment => ({
    readiness: {
      ...base,
      state,
      detail,
      mapping,
      source,
      ...(ledgerField === undefined ? {} : { ledger: ledgerField }),
      policy: {
        ...policyBase,
        ...(approvalStatus === undefined ? {} : { approvalStatus }),
      },
      stage: 'approval',
    },
    result,
  });

  if (ledger === null) {
    // The source above was verified READY; only the ledger could not be checked (for example, a
    // caller supplied no store). Keep that distinction: do not report the source itself as INVALID.
    const detail = 'the approval ledger could not be checked; an application approval store is required';
    return {
      readiness: {
        ...base,
        state: 'INVALID',
        detail,
        mapping,
        source,
        ledger: { state: 'INVALID', checked: false, detail },
        policy: policyBase,
        stage: 'approval',
      },
      result,
    };
  }

  const status = approvalStatusOf(ledger);

  switch (ledger.state) {
    case 'APPROVED':
      if (!ledger.checkedCurrentContent || !isVerifiedApproval(ledger)) {
        return { readiness: { ...withLedger('INVALID', 'the approval ledger was not checked against the current policy content').readiness, source }, result };
      }
      return withLedger('READY', `the policy compiles from ${compiled.ruleCount} rule${compiled.ruleCount === 1 ? '' : 's'} and its approval is verified by the application approval ledger${ledger.approval?.approvalReference === undefined ? '' : ` (${ledger.approval.approvalReference})`}.`, status);
    case 'REVOKED':
      return withLedger('REVOKED', ledger.detail, status);
    case 'POLICY_CHANGED':
      return withLedger('POLICY_CHANGED', ledger.detail, status);
    case 'ABSENT':
      return withLedger('INCOMPLETE', 'the policy source is valid, but no application-level approval has been recorded for this content; approve it before merges can pass.', status);
    case 'INCOMPLETE':
      return withLedger('INCOMPLETE', ledger.detail);
    case 'INVALID':
    default:
      return withLedger('INVALID', ledger.detail);
  }
}

/**
 * The readiness of a mapping. This is both source and ledger readiness: a valid source without a
 * verified application approval is INCOMPLETE, not READY. `source` and `ledger` report the two facts
 * separately so setup can proceed while approval is still pending.
 */
export async function readinessOf(
  mapping: Mapping,
  deps: Pick<AdminDeps, 'transport' | 'now' | 'store'>,
  address: PolicyAddress,
): Promise<Readiness> {
  return (await assessPolicy(mapping, deps, address)).readiness;
}

/**
 * What the page loads on open: the saved configuration, and nothing more.
 *
 * Deliberately performs no Jira or Confluence read. Opening a settings page must not cost four product
 * requests per view, and `CONFIGURED` is precisely the truthful state of "something is saved and it
 * has not been verified here" — the distinction the page exists to make. Readiness is what VALIDATE
 * is for, and it is never inferred from the presence of two ids.
 */
export async function describe(context: AdminContext, deps: AdminDeps): Promise<Readiness> {
  const grant = await readRole(context, deps);
  if (!grant.ok) return grant.readiness;
  const mapping = await storedMapping(addressOf(context), deps.store);
  const readiness: Readiness = mapping === null
    ? {
        state: 'NOT_CONFIGURED',
        detail:
          'no governance mapping is saved for this repository. Merges are blocked until one is saved and verified.',
        mapping: null,
      }
    : {
        state: 'CONFIGURED',
        detail:
          'a mapping is saved, but its policy has not been verified in this session. Use Validate to check that the contract, its approval and the rules actually enforce.',
        mapping,
      };
  return grant.role === 'admin' ? readiness : minimizeForApprover(readiness);
}

/** Validate a mapping without saving it. Expensive by design: this is the only way to learn readiness. */
export async function validate(
  context: AdminContext,
  proposed: unknown,
  deps: AdminDeps,
): Promise<Readiness> {
  const grant = await readRole(context, deps);
  if (!grant.ok) return grant.readiness;
  const invalid = (detail: string): Readiness => ({
    state: 'INVALID',
    detail,
    mapping: null,
    stage: 'mapping',
  });

  if (grant.role === 'approver') {
    let proposedMapping: Mapping;
    try {
      proposedMapping = parseMapping(proposed);
    } catch {
      return minimizeForApprover(invalid('the proposed mapping is not valid'));
    }
    // The approver's validation is a read of the already-saved target, not an arbitrary probe.
    const saved = await storedMapping(addressOf(context), deps.store);
    if (saved === null) {
      return minimizeForApprover({
        state: 'NOT_CONFIGURED',
        detail: 'no governance mapping is saved for this repository',
        mapping: null,
      });
    }
    if (proposedMapping.issueKey !== saved.issueKey || proposedMapping.pageId !== saved.pageId) {
      return {
        state: 'AUTHORIZATION_DENIED',
        detail: 'allowlisted approvers may only validate the saved mapping',
        mapping: null,
        stage: 'authorization',
      };
    }
    return minimizeForApprover(await readinessOf(saved, deps, addressOf(context)));
  }

  let mapping: Mapping;
  try {
    mapping = parseMapping(proposed);
  } catch (error) {
    return invalid(error instanceof Error ? error.message : 'the proposed mapping is not valid');
  }
  return readinessOf(mapping, deps, addressOf(context));
}

/**
 * Save. Authorisation is checked before the write and the key is derived from the context, so a caller
 * cannot name another repository no matter what they send: `proposed` is only ever {issueKey, pageId}.
 */
export async function save(
  context: AdminContext,
  proposed: unknown,
  deps: AdminDeps,
): Promise<{ saved: true; mapping: Mapping; readiness: Readiness } | { saved: false; readiness: Readiness }> {
  if (context.accountId === undefined) {
    const readiness: Readiness = {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this page must be used by a signed-in account that administers this repository',
      mapping: null,
    };
    return { saved: false, readiness };
  }
  const address = addressOf(context);
  const authorization = await deps.authorize(address, context.accountId);
  if (!authorization.ok) {
    return {
      saved: false,
      readiness: {
        state: 'AUTHORIZATION_DENIED',
        detail: authorization.detail,
        mapping: null,
        stage: authorization.reason,
      },
    };
  }

  let mapping: Mapping;
  try {
    mapping = parseMapping(proposed);
  } catch (error) {
    return {
      saved: false,
      readiness: {
        state: 'INVALID',
        detail: error instanceof Error ? error.message : 'the proposed mapping is not valid',
        mapping: null,
        stage: 'mapping',
      },
    };
  }

  // Validate before writing. A mapping that cannot enforce anything is not saved as if it could: the
  // stored record is the thing the merge check trusts, so it must never hold a mapping the page has
  // already proven unusable.
  const readiness = await readinessOf(mapping, deps, address);
  // Saving is setup, not approval. It is allowed once the SOURCE is valid so a first approval can be
  // recorded against a stored mapping, but readiness still reports the ledger truthfully (for
  // example INCOMPLETE while the application approval is pending). A source that cannot enforce is
  // never saved as if it could.
  if (readiness.source?.state !== 'READY') return { saved: false, readiness };
  const commitAuthorization = await deps.authorize(address, context.accountId);
  if (!commitAuthorization.ok) {
    return {
      saved: false,
      readiness: {
        state: 'AUTHORIZATION_DENIED',
        detail: commitAuthorization.detail,
        mapping,
        stage: commitAuthorization.reason,
      },
    };
  }

  await writeMapping(address, mapping, deps.store);
  // Re-read through the store, so the page shows what storage received rather than what was sent.
  const stored = await storedMapping(address, deps.store);
  if (stored === null || stored.issueKey !== mapping.issueKey || stored.pageId !== mapping.pageId) {
    return {
      saved: false,
      readiness: {
        state: 'INVALID',
        detail: 'the mapping could not be read back after saving, so it is not treated as configured',
        mapping: null,
        stage: 'storage',
      },
    };
  }
  return { saved: true, mapping: stored, readiness };
}

/**
 * Get the current approval status for the mapped issue.
 * Returns the active pointer state and the approval event if approved.
 */
export async function getApprovalStatus(
  context: AdminContext,
  deps: AdminDeps,
): Promise<Readiness> {
  const grant = await readRole(context, deps);
  if (!grant.ok) return grant.readiness;
  const view = (readiness: Readiness): Readiness => grant.role === 'admin' ? readiness : minimizeForApprover(readiness);
  const address = addressOf(context);
  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return view({
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    });
  }

  const { readiness, result } = await assessPolicy(mapping, deps, address);
  const { evidence } = result;

  if (evidence === null || readiness.source?.state !== 'READY' || readiness.policy === undefined) {
    // The current source cannot be verified (or it no longer compiles/is expired). Do not report an
    // approval signal from the ledger: a recorded status is not a verified current approval.
    return view({
      ...readiness,
      detail: `approval status is not verified against the current policy: ${readiness.detail}`,
    });
  }

  switch (readiness.ledger?.state) {
    case 'APPROVED':
      if (readiness.state !== 'READY') return view(readiness);
      return view({
        ...readiness,
        state: 'APPROVED',
        detail: readiness.detail,
      });
    case 'REVOKED':
      return view({
        ...readiness,
        state: 'REVOKED',
        detail: readiness.detail,
      });
    case 'POLICY_CHANGED':
      return view({
        ...readiness,
        state: 'POLICY_CHANGED',
        detail: readiness.detail,
      });
    case 'ABSENT':
      return view({
        ...readiness,
        state: 'INCOMPLETE',
        detail: 'no application-level approval has been recorded for the current policy content',
      });
    default:
      return view(readiness);
  }
}

const allowlistScope = (address: PolicyAddress): string => scopeHash({ ...address, installationId: getInstallationId() });

function sameAccountList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Authorisation for allowlist administration is the effective repository-administrator permission
 * reported by Bitbucket. A workspace administrator who is not reported as a repository admin is not
 * accepted through this check; where Bitbucket reports a workspace admin as an effective repository
 * admin, that is the same verified permission and is accepted. The check runs before any mapping or
 * allowlist read, and again before the write commits.
 */
async function allowlistAdmin(
  context: AdminContext,
  deps: AdminDeps,
  address: PolicyAddress,
): Promise<{ ok: true } | { ok: false; readiness: Readiness }> {
  if (context.accountId === undefined) {
    return {
      ok: false,
      readiness: {
        state: 'AUTHORIZATION_DENIED',
        detail: 'this page must be used by a signed-in account that administers this repository',
        mapping: null,
      },
    };
  }
  const authorization = await deps.authorize(address, context.accountId);
  if (!authorization.ok) {
    return {
      ok: false,
      readiness: {
        state: 'AUTHORIZATION_DENIED',
        detail: authorization.detail,
        mapping: null,
        stage: authorization.reason,
      },
    };
  }
  if (!isAccountId(context.accountId)) {
    return {
      ok: false,
      readiness: {
        state: 'INVALID',
        detail: 'the signed-in account identifier is not a valid account id for an allowlist write',
        mapping: null,
        stage: 'approvers',
      },
    };
  }
  return { ok: true };
}

async function commitAllowlist(
  address: PolicyAddress,
  expected: ApproverList,
  context: AdminContext,
  deps: AdminDeps,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  if (context.accountId === undefined) return { ok: false, detail: 'no signed-in account' };
  // Re-check authority at the commit boundary. KVS has no compare-and-set for the list key. The
  // revision and readback below can catch a clobbering write that lands before the readback or a
  // storage fault, reporting CONFLICT instead of success. They cannot detect a concurrent write
  // after the readback, nor an update another admin wrote before ours that ours overwrote; the RMW
  // is not linearizable and a concurrent update can be silently lost.
  const recheck = await deps.authorize(address, context.accountId);
  if (!recheck.ok) return { ok: false, detail: recheck.detail };
  const key = approversKey(allowlistScope(address));
  try {
    await deps.store.set(key, expected, { keyPolicy: 'OVERRIDE' });
    const readback = parseStoredApproverList(await deps.store.get(key));
    if (
      readback === null
      || readback.revision !== expected.revision
      || readback.updatedBy !== expected.updatedBy
      || readback.updatedAt !== expected.updatedAt
      || !sameAccountList(readback.accounts, expected.accounts)
    ) {
      return { ok: false, detail: 'the allowlist readback does not match the write; a concurrent update or a storage fault is possible' };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, detail: `the allowlist write failed: ${error instanceof Error ? error.message : 'unknown storage error'}` };
  }
}

async function readAllowlist(
  address: PolicyAddress,
  deps: AdminDeps,
  mapping: Mapping,
): Promise<{ ok: true; list: ApproverList | null } | { ok: false; readiness: Readiness }> {
  try {
    const raw = await deps.store.get(approversKey(allowlistScope(address)));
    if (raw === undefined || raw === null) return { ok: true, list: null };
    const list = parseStoredApproverList(raw);
    if (list === null) {
      return {
        ok: false,
        readiness: {
          state: 'INVALID',
          detail: 'the stored approver list is malformed or has an unsupported schema; it must be removed from storage out-of-band before an administrator can initialize a new list',
          mapping,
          stage: 'approvers',
        },
      };
    }
    return { ok: true, list };
  } catch (error) {
    return {
      ok: false,
      readiness: {
        state: 'INVALID',
        detail: `the approver list could not be read: ${error instanceof Error ? error.message : 'unknown storage error'}`,
        mapping,
        stage: 'approvers',
      },
    };
  }
}

/**
 * Initialize or replace the approver allowlist for this repository.
 * Requires effective repository-administrator authorization.
 */
export async function initializeApprovers(
  context: AdminContext,
  accounts: readonly unknown[],
  deps: AdminDeps,
): Promise<Readiness> {
  const authorization = await allowlistAdmin(context, deps, addressOf(context));
  if (!authorization.ok) return authorization.readiness;
  const address = addressOf(context);
  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    };
  }

  const validated = validateAccountList(accounts);
  if (!validated.ok) {
    return { state: 'INVALID', detail: validated.error, mapping, stage: 'approvers' };
  }

  const existing = await readAllowlist(address, deps, mapping);
  if (!existing.ok) return existing.readiness;
  const revision = existing.list === null ? 1 : existing.list.revision + 1;
  const expected: ApproverList = {
    schemaVersion: APPROVER_LIST_SCHEMA_VERSION,
    accounts: validated.accounts,
    revision,
    updatedAt: deps.now().toISOString(),
    updatedBy: context.accountId!,
  };
  const committed = await commitAllowlist(address, expected, context, deps);
  if (!committed.ok) {
    return { state: 'CONFLICT', detail: committed.detail, mapping, stage: 'approvers' };
  }
  return {
    state: 'READY',
    detail: `approver list initialized with ${validated.accounts.length} account(s)`,
    mapping,
    stage: 'approvers',
  };
}

/**
 * Add an approver to the allowlist. Adding an existing account is idempotent. Requires effective
 * repository-administrator authorization.
 */
export async function addApprover(
  context: AdminContext,
  accountId: string,
  deps: AdminDeps,
): Promise<Readiness> {
  const authorization = await allowlistAdmin(context, deps, addressOf(context));
  if (!authorization.ok) return authorization.readiness;
  const address = addressOf(context);
  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    };
  }
  if (!isAccountId(accountId)) {
    return {
      state: 'INVALID',
      detail: 'the account id is not a supported, bounded account identifier',
      mapping,
      stage: 'approvers',
    };
  }

  const existing = await readAllowlist(address, deps, mapping);
  if (!existing.ok) return existing.readiness;
  if (existing.list === null) {
    return { state: 'INCOMPLETE', detail: 'approver list not initialized', mapping, stage: 'approvers' };
  }
  if (existing.list.accounts.includes(accountId)) {
    return { state: 'READY', detail: `approver already present: ${accountId}`, mapping, stage: 'approvers' };
  }
  if (existing.list.accounts.length >= MAX_APPROVER_ACCOUNTS) {
    return {
      state: 'INVALID',
      detail: `the approver list already holds the maximum of ${MAX_APPROVER_ACCOUNTS} accounts`,
      mapping,
      stage: 'approvers',
    };
  }

  const expected: ApproverList = {
    schemaVersion: APPROVER_LIST_SCHEMA_VERSION,
    accounts: [...existing.list.accounts, accountId],
    revision: existing.list.revision + 1,
    updatedAt: deps.now().toISOString(),
    updatedBy: context.accountId!,
  };
  const committed = await commitAllowlist(address, expected, context, deps);
  if (!committed.ok) {
    return { state: 'CONFLICT', detail: committed.detail, mapping, stage: 'approvers' };
  }
  return { state: 'READY', detail: `approver added: ${accountId}`, mapping, stage: 'approvers' };
}

/**
 * Remove an approver from the allowlist. The final approver cannot be removed, so an allowlist that
 * started non-empty never becomes a state in which nobody can approve. Requires effective
 * repository-administrator authorization.
 */
export async function removeApprover(
  context: AdminContext,
  accountId: string,
  deps: AdminDeps,
): Promise<Readiness> {
  const authorization = await allowlistAdmin(context, deps, addressOf(context));
  if (!authorization.ok) return authorization.readiness;
  const address = addressOf(context);
  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    };
  }
  if (!isAccountId(accountId)) {
    return {
      state: 'INVALID',
      detail: 'the account id is not a supported, bounded account identifier',
      mapping,
      stage: 'approvers',
    };
  }

  const existing = await readAllowlist(address, deps, mapping);
  if (!existing.ok) return existing.readiness;
  if (existing.list === null) {
    return { state: 'INCOMPLETE', detail: 'approver list not initialized', mapping, stage: 'approvers' };
  }
  if (!existing.list.accounts.includes(accountId)) {
    return { state: 'INVALID', detail: 'account not in approver list', mapping, stage: 'approvers' };
  }
  if (existing.list.accounts.length <= 1) {
    return {
      state: 'INVALID',
      detail: 'the final approver cannot be removed; initialize a replacement list or add another approver first',
      mapping,
      stage: 'approvers',
    };
  }

  const expected: ApproverList = {
    schemaVersion: APPROVER_LIST_SCHEMA_VERSION,
    accounts: existing.list.accounts.filter((entry) => entry !== accountId),
    revision: existing.list.revision + 1,
    updatedAt: deps.now().toISOString(),
    updatedBy: context.accountId!,
  };
  const committed = await commitAllowlist(address, expected, context, deps);
  if (!committed.ok) {
    return { state: 'CONFLICT', detail: committed.detail, mapping, stage: 'approvers' };
  }
  return { state: 'READY', detail: `approver removed: ${accountId}`, mapping, stage: 'approvers' };
}

/**
 * Read the approval record for the *current* content. This is how approval detects a revocation
 * marker even when the non-authoritative active pointer names some other approval.
 */
async function currentContentRecord(
  store: ConfigStore,
  evidence: PolicySourceEvidence,
): Promise<{ ok: true; approval?: ApprovalEvent; marker?: RevocationEvent } | { ok: false; detail: string }> {
  const { identity, mapping, digests, source, contract } = evidence;
  const approvalId = approvalIdFor(identity, digests.policyDigest);
  let rawEvent: unknown;
  let rawMarker: unknown;
  try {
    [rawEvent, rawMarker] = await Promise.all([
      store.get(approvalKey(identity.scopeHash, approvalId)),
      store.get(revokedKey(identity.scopeHash, approvalId)),
    ]);
  } catch (error) {
    return { ok: false, detail: `the approval record could not be read: ${error instanceof Error ? error.message : 'unknown storage error'}` };
  }
  if (rawEvent === undefined || rawEvent === null) {
    if (rawMarker !== undefined && rawMarker !== null) {
      return { ok: false, detail: 'a revocation marker exists for the current content but its approval record is missing' };
    }
    return { ok: true };
  }
  const event = parseApprovalEvent(rawEvent, {
    identity,
    mapping,
    approvalId,
    source,
    digests,
    contractVersion: contract.version,
    approvalContractVersion: contract.authorizedBy.approvalContractVersion,
  });
  if (!event.ok) return { ok: false, detail: `approval record is invalid: ${event.error}` };
  if (rawMarker === undefined || rawMarker === null) return { ok: true, approval: event.value };
  const marker = parseRevocationEvent(rawMarker, { identity, mapping, approvalId, approval: event.value, digests });
  if (!marker.ok) return { ok: false, detail: `revocation marker is invalid: ${marker.error}` };
  return { ok: true, approval: event.value, marker: marker.value };
}

async function allowlistMembership(
  address: PolicyAddress,
  accountId: string,
  deps: Pick<AdminDeps, 'store'>,
): Promise<'member' | 'not_member' | 'unreadable'> {
  try {
    const raw = await deps.store.get(approversKey(allowlistScope(address)));
    return allowlistContains(raw, accountId) ? 'member' : 'not_member';
  } catch {
    return 'unreadable';
  }
}

function failedApprovalReadiness(
  mapping: Mapping,
  state: ReadinessState,
  detail: string,
  stage: string,
): Readiness {
  return { state, detail, mapping, stage };
}

function approvalSucceeded(readiness: Readiness, event: ApprovalEvent): Readiness {
  if (readiness.state !== 'READY') return readiness;
  return {
    ...readiness,
    state: 'APPROVED',
    detail: `policy approved by ${event.approverAccountId} (${event.approvalReference}) and verified against the current content`,
    stage: 'approval',
  };
}

function revokedReadiness(approval: ApprovalEvent, revocation: RevocationEvent, mapping: Mapping): Readiness {
  return {
    state: 'REVOKED',
    detail: `approval revoked by ${revocation.revokerAccountId} (${revocation.revocationReference}); revocation takes precedence over any active pointer`,
    mapping,
    stage: 'approval',
    // Revocation does not re-read the source, so the current rule counts and page binding are
    // unknown here. Report only the approval status that was validated; do not invent zeros.
    policy: {
      ...(mapping.issueKey === undefined ? {} : { contractId: mapping.issueKey }),
      approvalStatus: {
        status: 'REVOKED',
        approvalId: approval.approvalId,
        approvalReference: approval.approvalReference,
        approvedAt: approval.approvalTimestamp,
        revokedAt: revocation.revocationTimestamp,
        revokedBy: revocation.revokerAccountId,
        policyDigest: approval.policyDigest,
      },
    },
    ledger: { state: 'REVOKED', checked: false, detail: 'revocation marker validated against the approval record; current source was not re-read' },
  };
}

/**
 * Approve the current policy for the mapped issue.
 *
 * Order of operations and why each boundary is checked:
 *  - the caller is in the shared allowlist (effective repository admin is required to change the
 *    allowlist, not to be on it);
 *  - the source is verified in full and must compile before anything is written;
 *  - the immutable approval event is content-derived and written FAIL_IF_EXISTS;
 *  - authority is re-checked from the allowlist and the source is re-verified immediately before
 *    the non-authoritative active pointer is replaced;
 *  - success is reported only after a fresh readback verifies the entire ledger against the current
 *    content. A refusal after the event write leaves a valid approval record but no active pointer,
 *    which blocks merges and can be completed by a retry that passes every check again.
 *
 * No transaction is used here: the event and pointer are separate writes, and KVS transaction
 * conditions are Custom-Entity-only. The
 * content-derived ID, create-only records and full readback make every partial state explicit; they
 * do not make the pair atomic. A revocation marker discovered before or after the event write always
 * blocks approval of that exact content.
 */
async function approveCurrentPolicyInternal(
  context: AdminContext,
  deps: AdminDeps,
): Promise<Readiness> {
  if (context.accountId === undefined) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this page must be used by a signed-in account that administers this repository',
      mapping: null,
    };
  }
  const address = addressOf(context);
  const membership = await allowlistMembership(address, context.accountId, deps);
  if (membership === 'unreadable') {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'approval authority could not be read, so approval is refused',
      mapping: null,
      stage: 'approvers',
    };
  }
  if (membership !== 'member') {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this account is not authorized to approve policies for this repository',
      mapping: null,
      stage: 'approvers',
    };
  }

  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    };
  }

  const transport = deps.transport ?? forgePolicyTransport;
  const sourceResult = await verifyPolicySource(mapping, transport, address);
  const evidence = sourceResult.evidence;
  if (evidence === null) {
    // Source readiness (and the ledger's structural state) is reported truthfully.
    return readinessOf(mapping, deps, address);
  }
  if (contractBlocker(evidence.contract, deps.now()) !== null) {
    return readinessOf(mapping, deps, address);
  }
  try {
    compile(evidence.record);
  } catch {
    return readinessOf(mapping, deps, address);
  }

  const { identity, contract, digests, source } = evidence;
  const current = await currentContentRecord(deps.store, evidence);
  if (!current.ok) return failedApprovalReadiness(mapping, 'INVALID', current.detail, 'approval');

  if (current.marker !== undefined) {
    // Revocation precedence is content-addressed: once this exact content has a marker, approving
    // the same content again must not look like a fresh approval. Changing the policy content
    // produces a new property version/digest and therefore a new approval record and ID.
    return {
      state: 'REVOKED',
      detail: 'the current policy content was previously approved and revoked; its revocation marker is immutable, so this content cannot be approved again until the policy content changes',
      mapping,
      source: { state: 'READY', detail: 'the current policy source is valid, but its approval was revoked' },
      stage: 'approval',
    };
  }

  let ledger;
  try {
    ledger = await resolveApprovalLedger(deps.store, {
      identity,
      mapping,
      digests,
      source,
      contractVersion: contract.version,
      approvalContractVersion: contract.authorizedBy.approvalContractVersion,
    });
  } catch (error) {
    return failedApprovalReadiness(
      mapping,
      'INVALID',
      `the approval ledger could not be read: ${error instanceof Error ? error.message : 'unknown storage error'}`,
      'approval',
    );
  }

  if (ledger.state === 'APPROVED') {
    try {
      return approvalSucceeded(await readinessOf(mapping, deps, address), ledger.approval!);
    } catch (error) {
      return failedApprovalReadiness(mapping, 'CONFLICT', `the existing approval could not be re-verified: ${error instanceof Error ? error.message : 'unknown storage error'}`, 'approval');
    }
  }
  if (ledger.state === 'REVOKED') {
    return readinessOf(mapping, deps, address);
  }
  if (ledger.state === 'INVALID') {
    // Corruption is never silently overwritten during approval. A missing pointer with a valid
    // content event is reported INCOMPLETE and can be repaired by writing the pointer below.
    return readinessOf(mapping, deps, address);
  }

  let approval = current.approval;
  if (approval === undefined) {
    const event = buildApprovalEvent({
      identity,
      mapping,
      contract,
      source,
      digests,
      approverAccountId: context.accountId,
      at: deps.now(),
    });
    const key = approvalKey(identity.scopeHash, event.approvalId);
    try {
      await deps.store.set(key, event, { keyPolicy: 'FAIL_IF_EXISTS' });
    } catch (error) {
      // FAIL_IF_EXISTS is not a success and not necessarily a failure: a concurrent writer may
      // have created the same content-addressed record. Read it back before deciding.
      try {
        const raw = await deps.store.get(key);
        const existing = parseApprovalEvent(raw, {
          identity,
          mapping,
          approvalId: event.approvalId,
          source,
          digests,
          contractVersion: contract.version,
          approvalContractVersion: contract.authorizedBy.approvalContractVersion,
        });
        if (!existing.ok) {
          return failedApprovalReadiness(
            mapping,
            'CONFLICT',
            `the approval record could not be confirmed after a write conflict: ${existing.error}`,
            'approval',
          );
        }
        approval = existing.value;
      } catch (readError) {
        return failedApprovalReadiness(
          mapping,
          'CONFLICT',
          `the approval record could not be written or read back: ${error instanceof Error ? error.message : 'unknown storage error'}; ${readError instanceof Error ? readError.message : 'read failed'}`,
          'approval',
        );
      }
    }
    if (approval === undefined) {
      try {
        const readback = parseApprovalEvent(await deps.store.get(key), {
          identity,
          mapping,
          approvalId: event.approvalId,
          source,
          digests,
          contractVersion: contract.version,
          approvalContractVersion: contract.authorizedBy.approvalContractVersion,
        });
        if (!readback.ok) {
          return failedApprovalReadiness(
            mapping,
            'CONFLICT',
            `the approval record could not be verified after writing: ${readback.error}`,
            'approval',
          );
        }
        approval = readback.value;
      } catch (error) {
        return failedApprovalReadiness(
          mapping,
          'CONFLICT',
          `the approval record could not be read back after writing: ${error instanceof Error ? error.message : 'unknown storage error'}`,
          'approval',
        );
      }
    }
  }

  // Commit-boundary authorization re-check.
  const membershipAgain = await allowlistMembership(address, context.accountId, deps);
  if (membershipAgain === 'unreadable') {
    return failedApprovalReadiness(
      mapping,
      'CONFLICT',
      'approval authority could not be re-checked before the active pointer was committed; the approval is not active',
      'approvers',
    );
  }
  if (membershipAgain !== 'member') {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'approval authority was withdrawn before the active pointer was committed; the approval is not active',
      mapping,
      stage: 'approvers',
    };
  }

  // Commit-boundary source re-check. If the content moved, the event written above belongs to the
  // old content; no pointer is written, so the old content is not approved for the new one.
  const fresh = await verifyPolicySource(mapping, transport, address);
  const freshEvidence = fresh.evidence;
  if (
    freshEvidence === null
    || freshEvidence.digests.contractDigest !== digests.contractDigest
    || freshEvidence.digests.rulesDigest !== digests.rulesDigest
    || freshEvidence.digests.policyDigest !== digests.policyDigest
  ) {
    return {
      state: 'POLICY_CHANGED',
      detail: 'the policy content changed while the approval was being recorded; no approval is active for the current content — retry against the current content',
      mapping,
      stage: 'approval',
    };
  }

  // A revocation marker is create-only and wins over any pointer. Re-read it immediately before the
  // pointer commit so a marker recorded after the initial check is not followed by an APPROVED
  // pointer write. This narrows the race; without a conditional transaction it cannot eliminate it,
  // which is why the readback below must still confirm READY before success is reported.
  let markerBeforePointer: unknown;
  try {
    markerBeforePointer = await deps.store.get(revokedKey(identity.scopeHash, approval.approvalId));
  } catch (error) {
    return failedApprovalReadiness(
      mapping,
      'CONFLICT',
      `the revocation marker could not be re-checked before the active pointer was committed: ${error instanceof Error ? error.message : 'unknown storage error'}; no approval is active`,
      'approval',
    );
  }
  if (markerBeforePointer !== undefined && markerBeforePointer !== null) {
    // Let the normal verification path classify the marker (REVOKED) or its corruption (INVALID).
    return readinessOf(mapping, deps, address);
  }

  const pointer = buildApprovedPointer({
    identity,
    approval,
    actorAccountId: context.accountId,
    at: deps.now(),
  });
  let writeError: string | null = null;
  try {
    await deps.store.set(activeKey(identity.scopeHash, identity.issueHash), pointer, { keyPolicy: 'OVERRIDE' });
  } catch (error) {
    writeError = error instanceof Error ? error.message : 'unknown storage error';
  }

  try {
    const readback = await readinessOf(mapping, deps, address);
    if (readback.state === 'READY') return approvalSucceeded(readback, approval);
    if (readback.state === 'INCOMPLETE' && readback.ledger?.state === 'INCOMPLETE') {
      return {
        ...readback,
        state: 'CONFLICT',
        detail: `the approval record was written but the active pointer could not be confirmed${writeError === null ? '' : ` (${writeError})`}; no success is reported — retry approval to complete the pointer`,
      };
    }
    return writeError === null
      ? readback
      : { ...readback, state: readback.state === 'INVALID' ? 'INVALID' : 'CONFLICT', detail: `${readback.detail} (pointer write reported: ${writeError})` };
  } catch (error) {
    return failedApprovalReadiness(
      mapping,
      'CONFLICT',
      `the approval could not be verified after writing the active pointer: ${error instanceof Error ? error.message : 'unknown storage error'}; no success is reported`,
      'approval',
    );
  }
}

/**
 * Revoke the current approval for the mapped issue.
 *
 * Requires membership in the shared approver allowlist. The revocation marker is immutable and
 * create-only; the active pointer is then moved to REVOKED. A valid marker is authoritative even if
 * the pointer still says APPROVED, but this operation reports success only after both the marker and
 * a REVOKED pointer have been read back and validated. If the pointer update fails, the caller gets
 * an explicit CONFLICT (the marker still blocks approval and merge) and a retry repairs the pointer.
 */
async function revokeCurrentApprovalInternal(
  context: AdminContext,
  deps: AdminDeps,
): Promise<Readiness> {
  if (context.accountId === undefined) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this page must be used by a signed-in account that administers this repository',
      mapping: null,
    };
  }
  const address = addressOf(context);
  const membership = await allowlistMembership(address, context.accountId, deps);
  if (membership === 'unreadable') {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'revocation authority could not be read, so revocation is refused',
      mapping: null,
      stage: 'approvers',
    };
  }
  if (membership !== 'member') {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this account is not authorized to revoke approvals for this repository',
      mapping: null,
      stage: 'approvers',
    };
  }

  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    };
  }
  const identity = ledgerIdentity(address, mapping);
  const transport = deps.transport ?? forgePolicyTransport;

  let structural;
  try {
    structural = await resolveApprovalLedger(deps.store, { identity, mapping });
  } catch (error) {
    return failedApprovalReadiness(
      mapping,
      'INVALID',
      `the approval ledger could not be read: ${error instanceof Error ? error.message : 'unknown storage error'}`,
      'approval',
    );
  }

  let approval = structural.approval;
  let marker = structural.revocation;
  let pointerAlreadyRevoked = structural.state === 'REVOKED' && structural.pointer?.status === 'REVOKED';

  if (structural.state === 'INVALID') {
    return failedApprovalReadiness(mapping, 'INVALID', structural.detail, 'approval');
  }

  if (approval === undefined && (structural.state === 'ABSENT')) {
    // A previous approval event can exist without an active pointer (partial failure). If the
    // current content has that record, it is the one to revoke; the marker makes it authoritative.
    const sourceResult = await verifyPolicySource(mapping, transport, address);
    if (sourceResult.evidence !== null) {
      const current = await currentContentRecord(deps.store, sourceResult.evidence);
      if (!current.ok) return failedApprovalReadiness(mapping, 'INVALID', current.detail, 'approval');
      if (current.approval !== undefined) {
        approval = current.approval;
        marker = current.marker;
        pointerAlreadyRevoked = false;
      }
    }
  }

  if (approval === undefined) {
    if (marker !== undefined || structural.state === 'REVOKED') {
      return failedApprovalReadiness(mapping, 'INVALID', 'a revocation state exists without a valid approval record', 'approval');
    }
    return failedApprovalReadiness(mapping, 'INCOMPLETE', 'no active approval to revoke', 'approval');
  }

  // Idempotent path: marker and pointer already agree. resolveApprovalLedger has validated both.
  if (structural.state === 'REVOKED' && pointerAlreadyRevoked && structural.revocation !== undefined) {
    return revokedReadiness(approval, structural.revocation, mapping);
  }

  // Find or create the create-only revocation marker.
  if (marker === undefined) {
    let rawMarker: unknown;
    try {
      rawMarker = await deps.store.get(revokedKey(identity.scopeHash, approval.approvalId));
    } catch (error) {
      return failedApprovalReadiness(mapping, 'CONFLICT', `the revocation marker could not be read: ${error instanceof Error ? error.message : 'unknown storage error'}`, 'approval');
    }
    if (rawMarker !== undefined && rawMarker !== null) {
      const parsed = parseRevocationEvent(rawMarker, {
        identity,
        mapping,
        approvalId: approval.approvalId,
        approval,
        digests: { contractDigest: approval.contractDigest, rulesDigest: approval.rulesDigest, policyDigest: approval.policyDigest },
      });
      if (!parsed.ok) return failedApprovalReadiness(mapping, 'INVALID', `revocation marker is invalid: ${parsed.error}`, 'approval');
      marker = parsed.value;
    }
  }

  if (marker === undefined) {
    const membershipBeforeMarker = await allowlistMembership(address, context.accountId, deps);
    if (membershipBeforeMarker !== 'member') {
      return {
        state: 'AUTHORIZATION_DENIED',
        detail: 'revocation authority could not be confirmed before the revocation marker was written',
        mapping,
        stage: 'approvers',
      };
    }
    const revocation = buildRevocationEvent({
      approval,
      revokerAccountId: context.accountId,
      at: deps.now(),
    });
    const key = revokedKey(identity.scopeHash, approval.approvalId);
    try {
      await deps.store.set(key, revocation, { keyPolicy: 'FAIL_IF_EXISTS' });
    } catch (error) {
      try {
        const raw = await deps.store.get(key);
        const existing = parseRevocationEvent(raw, {
          identity,
          mapping,
          approvalId: approval.approvalId,
          approval,
          digests: { contractDigest: approval.contractDigest, rulesDigest: approval.rulesDigest, policyDigest: approval.policyDigest },
        });
        if (!existing.ok) {
          return failedApprovalReadiness(
            mapping,
            'CONFLICT',
            `the revocation marker could not be confirmed after a write conflict: ${existing.error}`,
            'approval',
          );
        }
        marker = existing.value;
      } catch (readError) {
        return failedApprovalReadiness(
          mapping,
          'CONFLICT',
          `the revocation marker could not be written or read back: ${error instanceof Error ? error.message : 'unknown storage error'}; ${readError instanceof Error ? readError.message : 'read failed'}`,
          'approval',
        );
      }
    }
    if (marker === undefined) {
      try {
        const parsed = parseRevocationEvent(await deps.store.get(key), {
          identity,
          mapping,
          approvalId: approval.approvalId,
          approval,
          digests: { contractDigest: approval.contractDigest, rulesDigest: approval.rulesDigest, policyDigest: approval.policyDigest },
        });
        if (!parsed.ok) {
          return failedApprovalReadiness(mapping, 'CONFLICT', `the revocation marker could not be verified after writing: ${parsed.error}`, 'approval');
        }
        marker = parsed.value;
      } catch (error) {
        return failedApprovalReadiness(
          mapping,
          'CONFLICT',
          `the revocation marker could not be read back after writing: ${error instanceof Error ? error.message : 'unknown storage error'}`,
          'approval',
        );
      }
    }
  }

  // Commit-boundary authorization re-check before the pointer write.
  const membershipAgain = await allowlistMembership(address, context.accountId, deps);
  if (membershipAgain === 'unreadable') {
    return failedApprovalReadiness(
      mapping,
      'CONFLICT',
      'revocation authority could not be re-checked before the active pointer was committed; the revocation marker exists and blocks approval, but success is not reported',
      'approvers',
    );
  }
  if (membershipAgain !== 'member') {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'revocation authority was withdrawn before the active pointer was committed; the revocation marker exists and blocks approval, but success is not reported',
      mapping,
      stage: 'approvers',
    };
  }

  const pointer = buildRevokedPointer({
    identity,
    approval,
    revocation: marker,
    actorAccountId: context.accountId,
    at: deps.now(),
  });
  let writeError: string | null = null;
  try {
    await deps.store.set(activeKey(identity.scopeHash, identity.issueHash), pointer, { keyPolicy: 'OVERRIDE' });
  } catch (error) {
    writeError = error instanceof Error ? error.message : 'unknown storage error';
  }

  try {
    const verified = await resolveApprovalLedger(deps.store, { identity, mapping });
    if (
      verified.state === 'REVOKED'
      && verified.pointer?.status === 'REVOKED'
      && verified.pointer.revocationId === marker.revocationId
      && verified.revocation !== undefined
      && verified.approval !== undefined
    ) {
      return revokedReadiness(verified.approval, verified.revocation, mapping);
    }
    const reason = writeError === null ? verified.detail : `pointer write reported: ${writeError}`;
    return failedApprovalReadiness(
      mapping,
      'CONFLICT',
      `the revocation marker exists and blocks approval, but the REVOKED active pointer could not be confirmed${reason === '' ? '' : ` (${reason})`}; retry revocation to repair the pointer`,
      'approval',
    );
  } catch (error) {
    return failedApprovalReadiness(
      mapping,
      'CONFLICT',
      `the revocation could not be verified after writing the active pointer: ${error instanceof Error ? error.message : 'unknown storage error'}; success is not reported`,
      'approval',
    );
  }
}

/**
 * Attaches the repository identity to whatever the service decided. Wrapping rather than threading it
 * through every return keeps the decision functions free of an argument they never branch on.
 */
export function withRepository(readiness: Readiness, context: AdminContext): Readiness {
  return {
    ...readiness,
    repository: { workspaceUuid: context.workspaceUuid, repositoryUuid: context.repositoryUuid },
  };
}

/** Exported for the key-shape test: two repositories must never share one. */
export {
  mappingKey,
  ISSUE_KEY,
  PAGE_ID,
  scopeHash,
  issueHash,
  approvalKey,
  revokedKey,
  activeKey,
  approversKey,
  getInstallationId,
  generateApprovalId,
  type ApproverList,
  type ApprovalEvent,
  type RevocationEvent,
  type ActivePointer,
};

/**
 * A mutation response is a read of the resulting readiness. Non-admin approvers get the same
 * minimized view as the read handlers so an approval/revocation cannot be used to obtain approval
 * references, account ids, digests or raw source/storage errors. Effective repository admins keep
 * the full response. Authorization is resolved once, before the mutation, and an unverifiable
 * authorization is treated as non-admin.
 */
async function mutationView(
  context: AdminContext,
  deps: AdminDeps,
): Promise<(readiness: Readiness) => Readiness> {
  if (context.accountId === undefined) return minimizeForApprover;
  try {
    const authorization = await deps.authorize(addressOf(context), context.accountId);
    return authorization.ok ? (readiness) => readiness : minimizeForApprover;
  } catch {
    return minimizeForApprover;
  }
}

export async function approveCurrentPolicy(context: AdminContext, deps: AdminDeps): Promise<Readiness> {
  const view = await mutationView(context, deps);
  return view(await approveCurrentPolicyInternal(context, deps));
}

export async function revokeCurrentApproval(context: AdminContext, deps: AdminDeps): Promise<Readiness> {
  const view = await mutationView(context, deps);
  return view(await revokeCurrentApprovalInternal(context, deps));
}
