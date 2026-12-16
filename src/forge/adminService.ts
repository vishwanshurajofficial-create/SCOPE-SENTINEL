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
import { compile } from '../core/policy/compile.ts';
import { contractBlocker, validateChangeContract } from '../core/contract/changeContract.ts';
import { sha256, canonicalJson } from '../core/policy/compile.ts';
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
} from './configRegistry.ts';
import { verifyPolicy, type PolicyTransport, readStatusChanges, readContract, readRules, readCurrentIssueStatus, text, transitionBlocker, forgePolicyTransport } from './policySource.ts';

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
  /** Present once a mapping was verified far enough to describe it. */
  policy?: {
    contractId: string;
    ruleCount: number;
    tierACount: number;
    tierBCount: number;
    pageVersion: number;
    expiresAt: string;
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

/**
 * The readiness of a mapping, with expiry decided here from the injected clock.
 *
 * Order matters. A contract that will not validate is INVALID (something is wrong with the evidence),
 * while a contract that is merely absent is INCOMPLETE (evidence has not been provided yet). That
 * distinction is the difference between "fix this" and "finish this", and only the merge check's
 * clock may say a contract expired.
 */
export async function readinessOf(
  mapping: Mapping,
  deps: Pick<AdminDeps, 'transport' | 'now'>,
): Promise<Readiness> {
  const read = await verifyPolicy(mapping, deps.transport);
  if (read.error !== undefined) {
    const { error, stage } = read;
    // Missing or unreadable evidence is INCOMPLETE; evidence that exists and does not prove what it
    // claims is INVALID. Neither is ever READY, and the difference is what the page tells the user.
    const incomplete = stage === 'changelog' || stage === 'contract-absent' || stage === 'rules';
    return {
      state: incomplete ? 'INCOMPLETE' : 'INVALID',
      detail: error,
      mapping,
      ...(stage === undefined ? {} : { stage }),
    };
  }

  let contract;
  try {
    contract = read.contract === null ? null : validateChangeContract(read.contract);
  } catch (error) {
    return {
      state: 'INVALID',
      detail: `the change contract is unusable: ${error instanceof Error ? error.message : 'unknown'}`,
      mapping,
      stage: 'contract',
    };
  }
  // Decided before the null check: a contract that failed to parse arrives here as `contract: null`
  // *with* a blocker, and that is a defect to fix, not evidence still to supply.
  if (read.contractBlocker !== null) {
    return { state: 'INVALID', detail: read.contractBlocker, mapping, stage: 'contract' };
  }
  if (contract === null) {
    return {
      state: 'INCOMPLETE',
      detail: 'the Jira issue carries no change contract',
      mapping,
      stage: 'contract-absent',
    };
  }
  // The contract's own expiry is decided against the merge check's clock, once, here.
  const blocked = contractBlocker(contract, deps.now());
  if (blocked !== null) {
    return { state: 'INVALID', detail: blocked, mapping, stage: 'contract' };
  }

  const record = read.records[0];
  if (record === undefined) {
    return { state: 'INCOMPLETE', detail: 'no governance records were returned', mapping, stage: 'rules' };
  }
  let ruleCount = 0;
  let tierACount = 0;
  let tierBCount = 0;
  try {
    const compiled = compile(record);
    ruleCount = compiled.ruleCount;
    tierACount = compiled.tierACount;
    tierBCount = compiled.tierBCount;
  } catch (error) {
    // The approval is proven but the rules are not usable. Enforcement blocks; so does READY.
    return {
      state: 'INVALID',
      detail: `the policy does not compile: ${error instanceof Error ? error.message : 'unknown'}`,
      mapping,
      stage: 'rules',
    };
  }

  return {
    state: 'READY',
    detail: `the policy compiles from ${ruleCount} rule${ruleCount === 1 ? '' : 's'} and its approval is proven by the Jira changelog.`,
    mapping,
    policy: {
      contractId: record.contractId,
      ruleCount,
      tierACount,
      tierBCount,
      pageVersion: record.source.version,
      expiresAt: contract.expiresAt,
    },
  };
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
  if (context.accountId === undefined) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this page must be used by a signed-in account that administers this repository',
      mapping: null,
    };
  }
  const mapping = await storedMapping(addressOf(context), deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail:
        'no governance mapping is saved for this repository. Merges are blocked until one is saved and verified.',
      mapping: null,
    };
  }
  return {
    state: 'CONFIGURED',
    detail:
      'a mapping is saved, but its policy has not been verified in this session. Use Validate to check that the contract, its approval and the rules actually enforce.',
    mapping,
  };
}

/** Validate a mapping without saving it. Expensive by design: this is the only way to learn readiness. */
export async function validate(
  context: AdminContext,
  proposed: unknown,
  deps: AdminDeps,
): Promise<Readiness> {
  if (context.accountId === undefined) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this page must be used by a signed-in account that administers this repository',
      mapping: null,
    };
  }
  let mapping: Mapping;
  try {
    mapping = parseMapping(proposed);
  } catch (error) {
    return {
      state: 'INVALID',
      detail: error instanceof Error ? error.message : 'the proposed mapping is not valid',
      mapping: null,
      stage: 'mapping',
    };
  }
  return readinessOf(mapping, deps);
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
  const readiness = await readinessOf(mapping, deps);
  if (readiness.state !== 'READY') return { saved: false, readiness };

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
  if (context.accountId === undefined) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this page must be used by a signed-in account that administers this repository',
      mapping: null,
    };
  }
  const address = addressOf(context);
  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    };
  }

  const sc = scopeHash({ ...address, installationId: getInstallationId() });
  const ih = issueHash(sc, mapping.issueKey);
  const activeRaw = await deps.store.get(activeKey(sc, ih));
  const active = activeRaw as ActivePointer | null;

  if (!active || active.status === 'ABSENT') {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no approval has been recorded for this issue',
      mapping,
    };
  }

  return {
    state: active.status === 'APPROVED' ? 'APPROVED' : 'REVOKED',
    detail: active.status === 'APPROVED'
      ? `approved by ${active.updatedBy} at ${active.updatedAt}`
      : `revoked by ${active.revokedBy || 'unknown'} at ${active.revokedAt || 'unknown'}`,
    mapping,
    policy: {
      contractId: mapping.issueKey,
      ruleCount: 0,
      tierACount: 0,
      tierBCount: 0,
      pageVersion: 0,
      expiresAt: '',
      approvalStatus: {
        status: active.status,
        approvalId: active.approvalId ?? '',
        ...(active.policyDigest ? { policyDigest: active.policyDigest } : {}),
        ...(active.status === 'APPROVED' ? { approvedAt: active.updatedAt } : {}),
        ...(active.status === 'REVOKED' ? { revokedAt: active.revokedAt, revokedBy: active.revokedBy } : {}),
      },
    },
    stage: 'approval',
  };
}

/**
 * Initialize or replace the approver allowlist for this repository.
 * Requires workspace admin + repository admin authorization.
 */
export async function initializeApprovers(
  context: AdminContext,
  accounts: string[],
  deps: AdminDeps,
): Promise<Readiness> {
  if (context.accountId === undefined) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this page must be used by a signed-in account that administers this repository',
      mapping: null,
    };
  }
  if (!accounts.length) {
    return {
      state: 'INVALID',
      detail: 'approver list cannot be empty',
      mapping: null,
      stage: 'approvers',
    };
  }

  const address = addressOf(context);
  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    };
  }

  const authorization = await deps.authorize(address, context.accountId);
  if (!authorization.ok) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: authorization.detail,
      mapping,
      stage: authorization.reason,
    };
  }

  const sc = scopeHash({ ...address, installationId: getInstallationId() });
  const approverList: ApproverList = {
    schemaVersion: 1,
    accounts,
    updatedAt: deps.now().toISOString(),
    updatedBy: context.accountId,
  };
  await deps.store.set(approversKey(sc), approverList, { keyPolicy: 'OVERRIDE' });

  return {
    state: 'READY',
    detail: `approver list initialized with ${accounts.length} account(s)`,
    mapping,
    stage: 'approvers',
  };
}

/**
 * Add an approver to the allowlist.
 * Requires workspace admin + repository admin authorization.
 */
export async function addApprover(
  context: AdminContext,
  accountId: string,
  deps: AdminDeps,
): Promise<Readiness> {
  if (context.accountId === undefined) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this page must be used by a signed-in account that administers this repository',
      mapping: null,
    };
  }
  if (!accountId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId)) {
    return {
      state: 'INVALID',
      detail: 'invalid Jira accountId format',
      mapping: null,
      stage: 'approvers',
    };
  }

  const address = addressOf(context);
  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    };
  }

  const authorization = await deps.authorize(address, context.accountId);
  if (!authorization.ok) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: authorization.detail,
      mapping,
      stage: authorization.reason,
    };
  }

  const sc = scopeHash({ ...address, installationId: getInstallationId() });
  const existing = await deps.store.get(approversKey(sc));
  if (!existing) {
    return {
      state: 'INCOMPLETE',
      detail: 'approver list not initialized',
      mapping,
      stage: 'approvers',
    };
  }
  const approvers = existing as ApproverList;
  if (!approvers.accounts.includes(accountId)) {
    approvers.accounts.push(accountId);
    approvers.updatedAt = deps.now().toISOString();
    approvers.updatedBy = context.accountId;
    await deps.store.set(approversKey(sc), approvers, { keyPolicy: 'OVERRIDE' });
  }

  return {
    state: 'READY',
    detail: `approver added: ${accountId}`,
    mapping,
    stage: 'approvers',
  };
}

/**
 * Remove an approver from the allowlist.
 * Requires workspace admin + repository admin authorization.
 */
export async function removeApprover(
  context: AdminContext,
  accountId: string,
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
  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    };
  }

  const authorization = await deps.authorize(address, context.accountId);
  if (!authorization.ok) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: authorization.detail,
      mapping,
      stage: authorization.reason,
    };
  }

  const sc = scopeHash({ ...address, installationId: getInstallationId() });
  const existing = await deps.store.get(approversKey(sc));
  if (!existing) {
    return {
      state: 'INCOMPLETE',
      detail: 'approver list not initialized',
      mapping,
      stage: 'approvers',
    };
  }
  const approvers = existing as ApproverList;
  const idx = approvers.accounts.indexOf(accountId);
  if (idx === -1) {
    return {
      state: 'INVALID',
      detail: 'account not in approver list',
      mapping,
      stage: 'approvers',
    };
  }
  approvers.accounts.splice(idx, 1);
  approvers.updatedAt = deps.now().toISOString();
  approvers.updatedBy = context.accountId;
  await deps.store.set(approversKey(sc), approvers, { keyPolicy: 'OVERRIDE' });

  return {
    state: 'READY',
    detail: `approver removed: ${accountId}`,
    mapping,
    stage: 'approvers',
  };
}

/**
 * Approve the current policy for the mapped issue.
 * Requires the caller to be in the trusted approver allowlist.
 */
export async function approveCurrentPolicy(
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
  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    };
  }

  // Check approver authorization
  const sc = scopeHash({ ...address, installationId: getInstallationId() });
  const approvers = await deps.store.get(approversKey(sc));
  if (!approvers || !(approvers as ApproverList).accounts.includes(context.accountId)) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this account is not authorized to approve policies for this repository',
      mapping,
      stage: 'approvers',
    };
  }

  // Read and validate current policy directly (NOT via verifyPolicy, which requires an existing
  // ledger via verifyApprovalLedger - that would make first approval impossible).
  const { statusChanges, changelogIds } = await readStatusChanges(mapping.issueKey, deps.transport ?? forgePolicyTransport);

  const { contract, pageId } = await readContract(mapping.issueKey, deps.transport ?? forgePolicyTransport);

  const blocker = contractBlocker(contract, deps.now());
  if (blocker) {
    return {
      state: 'INVALID',
      detail: blocker,
      mapping,
      stage: 'contract',
    };
  }

  const { rules, approval, approvedStatus, propertyVersion, propertyId: confluencePropertyId } = await readRules(pageId, deps.transport ?? forgePolicyTransport);

  const claim = {
    accountId: text(approval.approvedBy) ?? '',
    transitionId: text(approval.transitionId) ?? '',
    at: text(approval.approvedAt) ?? '',
    approvalPropertyVersion: Number(approval.approvalPropertyVersion ?? NaN),
  };
  const approvalBlocker = transitionBlocker(claim, statusChanges, changelogIds, approvedStatus);
  if (approvalBlocker !== null) {
    return {
      state: 'INCOMPLETE',
      detail: `policy approval is not proven: ${approvalBlocker}`,
      mapping,
      stage: 'approval',
    };
  }
  if (!Number.isInteger(claim.approvalPropertyVersion) || claim.approvalPropertyVersion < 1) {
    return {
      state: 'INCOMPLETE',
      detail: 'the governance page approval.approvalPropertyVersion is required and must be a positive integer',
      mapping,
      stage: 'approval',
    };
  }
  if (propertyVersion !== claim.approvalPropertyVersion) {
    return {
      state: 'INCOMPLETE',
      detail: `Confluence page property version (${propertyVersion}) does not match approvalPropertyVersion (${claim.approvalPropertyVersion}); the page was edited after approval — re-approval required`,
      mapping,
      stage: 'approval',
    };
  }

  // Cross-system consistency: Jira contract authorizedBy must match Confluence approval.
  const jiraAuth = contract.authorizedBy;
  if (jiraAuth.accountId !== claim.accountId) {
    return {
      state: 'INCOMPLETE',
      detail: `cross-system mismatch: Jira contract authorizedBy.accountId (${jiraAuth.accountId}) != Confluence approval.approvedBy (${claim.accountId})`,
      mapping,
      stage: 'approval',
    };
  }
  if (jiraAuth.at !== claim.at) {
    return {
      state: 'INCOMPLETE',
      detail: `cross-system mismatch: Jira contract authorizedBy.at (${jiraAuth.at}) != Confluence approval.approvedAt (${claim.at})`,
      mapping,
      stage: 'approval',
    };
  }
  if (jiraAuth.transitionId !== claim.transitionId) {
    return {
      state: 'INCOMPLETE',
      detail: `cross-system mismatch: Jira contract authorizedBy.transitionId (${jiraAuth.transitionId}) != Confluence approval.transitionId (${claim.transitionId})`,
      mapping,
      stage: 'approval',
    };
  }
  if (jiraAuth.status !== approvedStatus) {
    return {
      state: 'INCOMPLETE',
      detail: `cross-system mismatch: Jira contract authorizedBy.status (${jiraAuth.status}) != Confluence approvedStatus (${approvedStatus})`,
      mapping,
      stage: 'approval',
    };
  }
  if (typeof jiraAuth.approvalContractVersion !== 'number' || !Number.isInteger(jiraAuth.approvalContractVersion) || jiraAuth.approvalContractVersion < 1) {
    return {
      state: 'INCOMPLETE',
      detail: 'Jira contract authorizedBy.approvalContractVersion is required and must be a positive integer',
      mapping,
      stage: 'contract',
    };
  }
  if (contract.version !== jiraAuth.approvalContractVersion) {
    return {
      state: 'INCOMPLETE',
      detail: `Jira contract version (${contract.version}) does not match approvalContractVersion (${jiraAuth.approvalContractVersion}); the contract was edited after approval — re-approval required`,
      mapping,
      stage: 'contract',
    };
  }

  // Current issue status must match the approved status.
  const currentStatus = await readCurrentIssueStatus(mapping.issueKey, deps.transport ?? forgePolicyTransport);
  if (currentStatus === null) {
    return {
      state: 'INCOMPLETE',
      detail: 'could not read current Jira issue status',
      mapping,
      stage: 'contract',
    };
  }
  if (currentStatus !== approvedStatus) {
    return {
      state: 'INCOMPLETE',
      detail: `current Jira issue status (${currentStatus}) does not match approved status (${approvedStatus}); approval is stale`,
      mapping,
      stage: 'contract',
    };
  }

  // Compute digests from current policy
  const contractDigest = sha256(canonicalJson({
    issueKey: contract.issueKey,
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
    },
    policyPageId: pageId,
  }));

  const rulesDigest = sha256(canonicalJson({
    rules,
    approvedStatus,
  }));

  const policyDigest = sha256(canonicalJson({
    contractDigest,
    rulesDigest,
    confluencePageId: pageId,
    confluencePropertyKey: 'scope-sentinel-rules',
    confluencePropertyId: confluencePropertyId,
    confluencePropertyVersion: contract.authorizedBy.approvalContractVersion,
  }));

  // Generate approval ID and create event
  const approvalId = generateApprovalId(sc);
  const approvalEvent: ApprovalEvent = {
    schemaVersion: 1,
    approvalId,
    eventType: 'APPROVED',
    scopeHash: sc,
    installationId: getInstallationId(),
    workspaceUuid: address.workspaceUuid,
    repositoryUuid: address.repositoryUuid,
    jiraIssueKey: mapping.issueKey,
    contractDigest,
    rulesDigest,
    policyDigest,
    approverAccountId: context.accountId,
    approvalTimestamp: deps.now().toISOString(),
    approvalReference: `APPR-${new Date().toISOString().slice(0,10).replace(/-/g,'')}-${approvalId.slice(0,4)}`,
    // Explicit Confluence identity binding
    confluencePageId: pageId,
    confluencePropertyKey: 'scope-sentinel-rules',
    confluencePropertyId: confluencePropertyId,
    confluencePropertyVersion: contract.authorizedBy.approvalContractVersion,
  };

  // Write approval event (create-only)
  await deps.store.set(approvalKey(sc, approvalId), approvalEvent, { keyPolicy: 'FAIL_IF_EXISTS' });

  // Write active pointer
  const ih = issueHash(sc, mapping.issueKey);
  const pointer: ActivePointer = {
    schemaVersion: 1,
    scopeHash: sc,
    issueHash: ih,
    jiraIssueKey: mapping.issueKey,
    status: 'APPROVED',
    approvalId,
    policyDigest,
    pointerRevisionId: crypto.randomUUID(),
    updatedAt: deps.now().toISOString(),
    updatedBy: context.accountId,
  };
  await deps.store.set(activeKey(sc, ih), pointer, { keyPolicy: 'OVERRIDE' });

  // Verify pointer
  const verifyRaw = await deps.store.get(activeKey(sc, ih));
  const verify = verifyRaw as ActivePointer | null;
  if (!verify || verify.approvalId !== approvalId) {
    return {
      state: 'CONFLICT',
      detail: 'active pointer verification failed after approval',
      mapping,
      stage: 'approval',
    };
  }

  return {
    state: 'APPROVED',
    detail: `policy approved by ${context.accountId} (${approvalEvent.approvalReference})`,
    mapping,
    policy: {
      contractId: mapping.issueKey,
      ruleCount: rules.length,
      tierACount: (rules as Array<{ kind: string }>).filter(r => r.kind.startsWith('FORBID') || r.kind.startsWith('PROTECTED') || r.kind === 'DEPENDENCY_RESTRICTION' || r.kind === 'API_CONTRACT_LOCK').length,
      tierBCount: (rules as Array<{ kind: string }>).filter(r => r.kind.startsWith('REQUIRE') || r.kind === 'APPROVAL_REQUIRED').length,
      pageVersion: propertyVersion,
      expiresAt: contract.expiresAt,
      approvalStatus: {
        status: 'APPROVED',
        approvalId,
        approvalReference: approvalEvent.approvalReference,
        approvedAt: approvalEvent.approvalTimestamp,
        policyDigest,
      },
    },
    stage: 'approval',
  };
}

/**
 * Revoke the current approval for the mapped issue.
 * Requires the caller to be in the trusted approver allowlist.
 */
export async function revokeCurrentApproval(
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
  const mapping = await storedMapping(address, deps.store);
  if (mapping === null) {
    return {
      state: 'NOT_CONFIGURED',
      detail: 'no governance mapping is saved for this repository',
      mapping: null,
    };
  }

  // Check approver authorization
  const sc = scopeHash({ ...address, installationId: getInstallationId() });
  const approvers = await deps.store.get(approversKey(sc));
  if (!approvers || !(approvers as ApproverList).accounts.includes(context.accountId)) {
    return {
      state: 'AUTHORIZATION_DENIED',
      detail: 'this account is not authorized to revoke approvals for this repository',
      mapping,
      stage: 'approvers',
    };
  }

  const ih = issueHash(sc, mapping.issueKey);
  const activeRaw = await deps.store.get(activeKey(sc, ih));
  const active = activeRaw as ActivePointer | null;
  if (!active || active.status !== 'APPROVED' || !active.approvalId) {
    return {
      state: 'INVALID',
      detail: 'no active approval to revoke',
      mapping,
      stage: 'approval',
    };
  }

  // Verify the approval event exists
  const approvalRaw = await deps.store.get(approvalKey(sc, active.approvalId));
  const approval = approvalRaw as ApprovalEvent | null;
  if (!approval) {
    return {
      state: 'INVALID',
      detail: 'approval event missing for active pointer',
      mapping,
      stage: 'approval',
    };
  }

  // Create revocation marker
  const revocationId = generateApprovalId(sc); // Reuse for unique ID
  const revocation: RevocationEvent = {
    schemaVersion: 1,
    revocationId,
    eventType: 'REVOKED',
    approvalId: active.approvalId,
    scopeHash: sc,
    revokerAccountId: context.accountId,
    revocationTimestamp: deps.now().toISOString(),
    revocationReference: `REVK-${new Date().toISOString().slice(0,10).replace(/-/g,'')}-${revocationId.slice(0,4)}`,
  };
  await deps.store.set(revokedKey(sc, active.approvalId), revocation, { keyPolicy: 'FAIL_IF_EXISTS' });

  // Update active pointer to REVOKED
  const revokedPointer: ActivePointer = {
    schemaVersion: 1,
    scopeHash: sc,
    issueHash: ih,
    jiraIssueKey: mapping.issueKey,
    status: 'REVOKED',
    policyDigest: active.policyDigest ?? '',
    pointerRevisionId: crypto.randomUUID(),
    updatedAt: deps.now().toISOString(),
    updatedBy: context.accountId,
    revokedAt: deps.now().toISOString(),
    revokedBy: context.accountId,
    revokedApprovalId: active.approvalId,
  };
  await deps.store.set(activeKey(sc, ih), revokedPointer, { keyPolicy: 'OVERRIDE' });

  // Verify
  const verifyRaw = await deps.store.get(activeKey(sc, ih));
  const verify = verifyRaw as ActivePointer | null;
  if (!verify || verify.status !== 'REVOKED') {
    return {
      state: 'CONFLICT',
      detail: 'active pointer verification failed after revocation',
      mapping,
      stage: 'approval',
    };
  }

  return {
    state: 'REVOKED',
    detail: `approval revoked by ${context.accountId} (${revocation.revocationReference})`,
    mapping,
    policy: {
      contractId: mapping.issueKey,
      ruleCount: 0,
      tierACount: 0,
      tierBCount: 0,
      pageVersion: 0,
      expiresAt: '',
      approvalStatus: {
        status: 'REVOKED' as const,
        approvalId: active.approvalId ?? '',
        revokedAt: revokedPointer.revokedAt!,
        revokedBy: context.accountId,
      },
    },
    stage: 'approval',
  };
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
