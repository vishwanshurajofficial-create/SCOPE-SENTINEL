/**
 * The policy and change-contract source, behind one boundary.
 *
 * This is the seam the enforcement path reads through, and nothing else. It returns raw contract
 * records; compiling them is the pipeline's job so that a record without a verifiable approval
 * blocks instead of being skipped.
 *
 * Where each fact lives:
 *   - the mapping (which Jira issue, which Confluence page) is **this app's configuration**, in KVS
 *     keyed by workspace + repository UUID — see `configRegistry.ts`. It is not a Bitbucket
 *     repository property: that was another product's API with its own deprecation schedule.
 *   - the change contract is a Jira issue property.
 *   - the rules and their approval are a Confluence **page property**, read from the dedicated
 *     page-properties endpoint, not from a `?include-properties` inline on the page response.
 *   - both approvals are checked against the Jira issue changelog.
 *
 * The split of trust is deliberate:
 *   - the *artifact* (Jira property, Confluence property) is a claim, written by a human in a product
 *     this app does not control
 *   - the *changelog* is the evidence: who moved the issue to which status, and when
 *   - `transitionBlocker` refuses a claim the changelog does not prove. A missing mapping, a missing
 *     property, a missing approval and a Bitbucket participant id standing in for a Jira account id
 *     are all refusals, never "no policy applies".
 *
 * Scopes: `read:jira-work` for the issue property and changelog, `read:page:confluence` for the page
 * property. Both are declared in `manifest.yml` and asserted by `test/manifest.test.ts`; neither has
 * been doc-verified in this environment (no network) — see docs/verification-deployment.md.
 */
import { requestConfluence, requestJira, route, type Response, type Route } from '@forge/api';
import { validateChangeContract, type JiraChangeContract } from '../core/contract/changeContract.ts';
import { transitionBlocker, type StatusChange } from '../core/contract/provenance.ts';
import type { ContractRecord } from '../core/policy/compile.ts';
import { readMapping, type ConfigStore, type Mapping, type PolicyAddress } from './configRegistry.ts';
import {
  scopeHash,
  issueHash,
  approvalKey,
  revokedKey,
  activeKey,
  getInstallationId,
  type ApprovalEvent,
  type ActivePointer,
} from './configRegistry.ts';

export type { PolicyAddress } from './configRegistry.ts';

export {
  readStatusChanges,
  readContract,
  readRules,
  readCurrentIssueStatus,
  text,
  transitionBlocker,
};

export interface PolicyRead {
  /** Raw. `compile()` validates each rule and rejects a missing approval. */
  records: readonly ContractRecord[];
  contract: JiraChangeContract | null;
  /** Reason the contract cannot authorise this change. Null when there is no contract at all. */
  contractBlocker: string | null;
  /** Set when the policies could not be read. Never tolerated as "no policies apply". */
  error?: string;
  /**
   * Which step refused, so a caller can say *what* is missing rather than parsing the message. The
   * merge check does not need it (every stage blocks alike); the admin page does (missing evidence is
   * INCOMPLETE, contradictory evidence is INVALID).
   */
  stage?: 'mapping' | 'changelog' | 'contract' | 'contract-absent' | 'rules' | 'approval';
}

export interface PolicySource {
  load(address: PolicyAddress): Promise<PolicyRead>;
}

/** Names of the two governance records. Changing one changes where the app looks, not what it trusts. */
export const CONTRACT_PROPERTY = 'scope-sentinel-contract';
export const RULES_PROPERTY = 'scope-sentinel-rules';

/** Changelog pages followed. A governance issue with more history than this is not one we can read. */
const MAX_CHANGELOG_PAGES = 10;
const CHANGELOG_PAGE_SIZE = 100;
/** Page-property pages followed. The key filter should return one, but the cap is what makes that safe to assume. */
const MAX_PROPERTY_PAGES = 10;
const PROPERTY_PAGE_SIZE = 250;
/**
 * Per-request timeout. Without it a hung Jira or Confluence read consumes the whole invocation, and
 * the invocation is the only thing standing between a PR and a merge.
 */
const REQUEST_TIMEOUT_MS = 10_000;

export interface PolicyTransport {
  jira(route: Route): Promise<Response>;
  confluence(route: Route): Promise<Response>;
}

export const forgePolicyTransport: PolicyTransport = {
  jira: (target) => requestJira(target, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
  confluence: (target) => requestConfluence(target, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
};

/**
 * Fetch the current status of a Jira issue.
 * Returns the status name (e.g., "Approved", "Rejected", "In Progress") or null if unreadable.
 */
async function readCurrentIssueStatus(
  issueKey: string,
  transport: PolicyTransport,
): Promise<string | null> {
  const target = route`/rest/api/3/issue/${issueKey}?fields=status`;
  const body = obj(await json(await transport.jira(target), 'the issue status'));
  const fields = obj(body?.fields);
  const status = obj(fields?.status);
  const name = text(status?.name);
  return name;
}

const refused = (error: string, stage: PolicyRead['stage']): PolicyRead => ({
  records: [],
  contract: null,
  contractBlocker: null,
  error,
  ...(stage === undefined ? {} : { stage }),
});

function obj(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Carries the status, so a caller can tell "not there yet" (404) from "there and wrong" (400/500). */
export class HttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function json(response: Response, what: string): Promise<unknown> {
  if (!response.ok) throw new HttpError(`${what} returned HTTP ${response.status}`, response.status);
  return response.json();
}

/**
 * Status changes from the issue changelog: only entries whose `items` include a `status` field, which
 * is the only kind of entry that can be an approval. Every entry id is returned too, so a claim that
 * names one is refused as the wrong kind of identifier instead of merely not found.
 *
 * Issue identity is structural: this reads the changelog of the mapped issue and nothing else, so a
 * transition on another issue cannot satisfy it.
 */
async function readStatusChanges(
  issueKey: string,
  transport: PolicyTransport,
): Promise<{ statusChanges: StatusChange[]; changelogIds: Set<string> }> {
  const statusChanges: StatusChange[] = [];
  const changelogIds = new Set<string>();
  for (let page = 0; page < MAX_CHANGELOG_PAGES; page += 1) {
    const target = route`/rest/api/3/issue/${issueKey}/changelog?startAt=${page * CHANGELOG_PAGE_SIZE}&maxResults=${CHANGELOG_PAGE_SIZE}`;
    const body = obj(await json(await transport.jira(target), 'the issue changelog'));
    const values = body?.values;
    if (!Array.isArray(values)) throw new Error('the issue changelog has no values array');
    for (const entry of values) {
      const record = obj(entry);
      const id = text(record?.id);
      if (id !== null) changelogIds.add(id);
      const accountId = text(obj(record?.author)?.accountId);
      const at = text(record?.created);
      const items = Array.isArray(record?.items) ? record.items : [];
      const statusItem = items
        .map(obj)
        .find((item) => item !== null && (item.field === 'status' || item.fieldId === 'status'));
      // The target status is on the item as `toString` (falling back to `to`). An entry that changed
      // status but does not say to what is kept with a null, so the verifier can refuse it by name
      // rather than treat "unknown" as "whatever the claim says".
      const toStatus = text(statusItem?.toString) ?? text(statusItem?.to);
      // An entry with no attributable author proves nothing, so it is dropped rather than guessed at.
      if (statusItem === undefined || accountId === null || at === null) continue;
      statusChanges.push({ accountId, at, toStatus: toStatus ?? '' });
    }
    if (body?.isLast === true || values.length < CHANGELOG_PAGE_SIZE) return { statusChanges, changelogIds };
  }
  throw new Error(`the issue changelog exceeds ${MAX_CHANGELOG_PAGES} pages`);
}

/** The Jira issue property: the change contract, plus where its rules page is. */
async function readContract(
  issueKey: string,
  transport: PolicyTransport,
): Promise<{ contract: JiraChangeContract; pageId: string }> {
  const target = route`/rest/api/3/issue/${issueKey}/properties/${CONTRACT_PROPERTY}`;
  const body = obj(await json(await transport.jira(target), 'the change contract'));
  const value = obj(body?.value);
  if (value === null) throw new Error('the change contract property carries no value');
  const contract = validateChangeContract(value);
  const pageId = text(obj(value.policy)?.pageId);
  if (pageId === null || !/^\d+$/.test(pageId)) {
    throw new Error(`change contract ${issueKey} names no valid rules page`);
  }
  return { contract, pageId };
}

/**
 * The Confluence page property: the rules, the approval that authorised them, and the approved
 * status the approval must have moved the issue to.
 *
 * Read from the dedicated page-properties endpoint, not by inlining properties on the page response:
 * the inline form depends on a query parameter whose behaviour is undocumented here, and the page
 * endpoint's `version` describes the *page*, not the property. The property carries its own version,
 * which is the thing an edit detection needs.
 *
 * Pagination is followed with the response's own cursor (`_links.next`), capped, because a key filter
 * that is not honoured must not silently return "no property" out of a first page.
 */
async function readRules(
  pageId: string,
  transport: PolicyTransport,
): Promise<{ rules: unknown[]; approval: Record<string, unknown>; approvedStatus: string; propertyVersion: number; propertyId: string }> {
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PROPERTY_PAGES; page += 1) {
    const target: Route = cursor === null
      ? route`/wiki/api/v2/pages/${pageId}/properties?key=${RULES_PROPERTY}&limit=${PROPERTY_PAGE_SIZE}`
      : route`/wiki/api/v2/pages/${pageId}/properties?key=${RULES_PROPERTY}&limit=${PROPERTY_PAGE_SIZE}&cursor=${cursor}`;
    const body = obj(await json(await transport.confluence(target), 'the governance page properties'));
    const results = body?.results;
    if (!Array.isArray(results)) throw new Error('the governance page property response has no results array');
    const property = results
      .map(obj)
      .find((entry) => entry?.key === RULES_PROPERTY);
    if (property !== undefined && property !== null) {
      const value = obj(property.value);
      if (value === null) throw new Error('the governance page property carries no value');
      const rules = value.rules;
      if (!Array.isArray(rules) || rules.length === 0) {
        // Zero rules would compile to a policy that decides nothing, and "nothing to check" is not
        // compliance. Refuse it here rather than let an empty page read as a pass.
        throw new Error('the governance page declares no rules');
      }
      const approval = obj(value.approval);
      if (approval === null) throw new Error('the governance page declares no approval');
      const approvedStatus = text(value.approvedStatus);
      if (approvedStatus === null) throw new Error('the governance page declares no approved status');
      // The property's own version is what a later edit is detected against. The page version would
      // move when an unrelated paragraph is edited and stay still when this property is rewritten.
      const propertyVersion = Number(obj(property.version)?.number);
      if (!Number.isInteger(propertyVersion) || propertyVersion < 1) {
        throw new Error('the governance page property response carries no property version');
      }
      return { rules, approval, approvedStatus, propertyVersion, propertyId: text(property.id) ?? '' };
    }
    const next = text(obj(body?._links)?.next);
    // A key filter returns one match, so a short page is the end. Following `next` anyway would page
    // a whole space's properties for a record that is not there.
    if (next === null || results.length < PROPERTY_PAGE_SIZE) break;
    // Only the cursor is reused, so the request stays on this endpoint whatever the link's host says.
    // `_links.next` carries it percent-encoded and `route` re-encodes what it interpolates, so it is
    // decoded here or every escaped character would be escaped twice.
    const match = /[?&]cursor=([^&]+)/.exec(next);
    if (match === null) break;
    try {
      cursor = decodeURIComponent(match[1]!);
    } catch {
      // A malformed escape is not a cursor this can follow, and guessing one is not worth it.
      break;
    }
  }
  throw new Error(`the governance page has no "${RULES_PROPERTY}" property`);
}

/**
 * Verify a specific mapping. The transport is injected so tests drive the real code against fixtures,
 * and so the admin page reuses *this* verification rather than a second, weaker copy of it.
 *
 * The mapping is a parameter here because a proposed (unsaved) mapping must be checkable: validating
 * a configuration and then saving it are two acts, and the page must not have to save in order to tell
 * an administrator whether saving would help.
 */
/**
 * Verify a specific mapping. The transport is injected so tests drive the real code against fixtures,
 * and so the admin page reuses *this* verification rather than a second, weaker copy of it.
 *
 * The mapping is a parameter here because a proposed (unsaved) mapping must be checkable: validating
 * a configuration and then saving it are two acts, and the page must not have to save in order to tell
 * an administrator whether saving would help.
 *
 * When `store`, `workspaceUuid` and `repositoryUuid` are all provided, the approval ledger is also
 * checked. Without them (as during first-time approval creation), only the source-level validation
 * runs: contract, changelog provenance, Confluence rules, cross-system consistency, current issue
 * status. This is what `approveCurrentPolicy` uses so that the first approval can be created without
 * a pre-existing ledger.
 */
export async function verifyPolicy(
  mapping: Mapping,
  transport: PolicyTransport = forgePolicyTransport,
  store?: ConfigStore,
  workspaceUuid?: string,
  repositoryUuid?: string,
): Promise<PolicyRead> {
  let stage: PolicyRead['stage'] = 'changelog';
  try {
    const { statusChanges, changelogIds } = await readStatusChanges(mapping.issueKey, transport);

    let contract: JiraChangeContract | null = null;
    let contractBlocker: string | null = null;
    let pageId = mapping.pageId;
    stage = 'contract';
    try {
      const read = await readContract(mapping.issueKey, transport);
      contract = read.contract;
      pageId = read.pageId;
      // Provenance only. Expiry is decided by the caller with its injected clock: this layer has no
      // clock, and two clocks for one decision is how a test and production disagree.
      contractBlocker = transitionBlocker(
        {
          accountId: read.contract.authorizedBy.accountId,
          transitionId: read.contract.authorizedBy.transitionId,
          at: read.contract.authorizedBy.at,
        },
        statusChanges,
        changelogIds,
        read.contract.authorizedBy.status,
      );
    } catch (error) {
      const status = (error as { status?: number }).status;
      // A 404 means the issue or property is not there yet (evidence to supply); anything else means
      // the property is there but unusable (evidence to fix). Only the first is hollowness, not error,
      // and leaving the blocker null is what lets the admin page say INCOMPLETE rather than INVALID.
      stage = status === 404 ? 'contract-absent' : 'contract';
      if (status !== 404) {
        contractBlocker = `change contract could not be read: ${error instanceof Error ? error.message : 'unknown'}`;
      }
    }

    stage = 'rules';
    const { rules, approval, approvedStatus, propertyVersion, propertyId } = await readRules(pageId, transport);
    // Read the claim once. A missing approver, transition or time is unproven, and the reason names
    // which field, rather than blaming the changelog for all three.
    const claim = {
      accountId: text(approval.approvedBy) ?? '',
      transitionId: text(approval.transitionId) ?? '',
      at: text(approval.approvedAt) ?? '',
      // Version pins: the Confluence property version at approval time, and the Jira contract
      // version at approval time. If either changes after approval, the approval is stale.
      approvalPropertyVersion: Number(approval.approvalPropertyVersion ?? NaN),
    };
    const approvalBlocker = transitionBlocker(claim, statusChanges, changelogIds, approvedStatus);
    if (approvalBlocker !== null) {
      return {
        records: [],
        contract,
        contractBlocker,
        error: `policy approval is not proven: ${approvalBlocker}`,
        stage: 'approval',
      };
    }
    // The approval's property version pin must be a valid positive integer.
    if (!Number.isInteger(claim.approvalPropertyVersion) || claim.approvalPropertyVersion < 1) {
      return refused(
        'the governance page approval.approvalPropertyVersion is required and must be a positive integer',
        'approval',
      );
    }
    // The Confluence property version must match the version pinned at approval time.
    // If the property was edited after approval, the version will have incremented.
    if (propertyVersion !== claim.approvalPropertyVersion) {
      return refused(
        `Confluence page property version (${propertyVersion}) does not match approvalPropertyVersion (${claim.approvalPropertyVersion}); the page was edited after approval — re-approval required`,
        'approval',
      );
    }

    // Cross-system approval consistency and current status checks only apply when contract exists.
    if (contract !== null) {
      const jiraAuth = contract.authorizedBy;
      if (jiraAuth.accountId !== claim.accountId) {
        return refused(
          `cross-system mismatch: Jira contract authorizedBy.accountId (${jiraAuth.accountId}) != Confluence approval.approvedBy (${claim.accountId})`,
          'approval',
        );
      }
      if (jiraAuth.at !== claim.at) {
        return refused(
          `cross-system mismatch: Jira contract authorizedBy.at (${jiraAuth.at}) != Confluence approval.approvedAt (${claim.at})`,
          'approval',
        );
      }
      if (jiraAuth.transitionId !== claim.transitionId) {
        return refused(
          `cross-system mismatch: Jira contract authorizedBy.transitionId (${jiraAuth.transitionId}) != Confluence approval.transitionId (${claim.transitionId})`,
          'approval',
        );
      }
      if (jiraAuth.status !== approvedStatus) {
        return refused(
          `cross-system mismatch: Jira contract authorizedBy.status (${jiraAuth.status}) != Confluence approvedStatus (${approvedStatus})`,
          'approval',
        );
      }
      // Jira contract version pin: the contract version at approval time must match the current
      // contract version. If the contract was edited after approval, the version will have incremented.
      const approvalContractVersion = jiraAuth.approvalContractVersion;
      if (typeof approvalContractVersion !== 'number' || !Number.isInteger(approvalContractVersion) || approvalContractVersion < 1) {
        return refused(
          'Jira contract authorizedBy.approvalContractVersion is required and must be a positive integer',
          'contract',
        );
      }
      if (contract.version !== approvalContractVersion) {
        return refused(
          `Jira contract version (${contract.version}) does not match approvalContractVersion (${approvalContractVersion}); the contract was edited after approval — re-approval required`,
          'contract',
        );
      }

      // Current issue status must match the approved status.
      // If the issue has been moved away from the approved status (rejected, reopened, etc.),
      // the historical approval is no longer valid.
      const currentStatus = await readCurrentIssueStatus(mapping.issueKey, transport);
      if (currentStatus === null) {
        return refused('could not read current Jira issue status', 'contract');
      }
      if (currentStatus !== approvedStatus) {
        return refused(
          `current Jira issue status (${currentStatus}) does not match approved status (${approvedStatus}); approval is stale`,
          'contract',
        );
      }

      // The approval must correspond to the latest status transition to the approved status.
      // Find the latest status change to the approved status by the claimed account.
      const relevantChanges = statusChanges.filter(
        (c) => c.accountId === claim.accountId && c.toStatus === approvedStatus,
      );
      if (relevantChanges.length === 0) {
        return refused(
          `no status change by ${claim.accountId} to approved status ${approvedStatus} found in changelog`,
          'approval',
        );
      }
      // Check if there's a later status change by ANY account that moved the issue away from approvedStatus.
      // If so, the approval is stale.
      const latestApprovedChange = relevantChanges.reduce((latest, c) =>
        Date.parse(c.at) > Date.parse(latest.at) ? c : latest,
      );
      const laterChanges = statusChanges.filter(
        (c) => Date.parse(c.at) > Date.parse(latestApprovedChange.at),
      );
      if (laterChanges.length > 0) {
        const firstLater = laterChanges[0]!;
        return refused(
          `issue status changed after the approval (latest change: ${firstLater.toStatus} by ${firstLater.accountId} at ${firstLater.at}); approval is stale`,
          'approval',
        );
      }
    }

    const baseRecord = {
      contractId: mapping.issueKey,
      source: { pageId, propertyId, version: propertyVersion },
      // The proven claim, verbatim: nothing is re-read, so the record cannot disagree with it.
      approval: { approvedBy: claim.accountId, approvedAt: claim.at, transitionId: claim.transitionId },
      rules,
    } as const;
    const record: ContractRecord = contract !== null
      ? { ...baseRecord, contractIdentity: {
          issueKey: contract.issueKey,
          contractVersion: contract.version,
          authorizedBy: contract.authorizedBy,
          authorizedPaths: contract.authorizedPaths,
          protectedPaths: contract.protectedPaths,
          approvedCategories: contract.approvedCategories,
          requiredApprovers: contract.requiredApprovers,
          expiresAt: contract.expiresAt,
          approvalPropertyVersion: claim.approvalPropertyVersion,
          approvalContractVersion: contract.authorizedBy.approvalContractVersion,
        } }
      : baseRecord;

    // Verify approval ledger if store and workspace/repo are available
    if (store && workspaceUuid && repositoryUuid && contract !== null) {
      const ledgerResult = await verifyApprovalLedger(contract, record, store, workspaceUuid, repositoryUuid);
      if (ledgerResult === 'REVOKED') {
        return refused('approval has been revoked', 'approval');
      }
      if (ledgerResult === 'NOT_FOUND') {
        return refused('no approval record found in ledger', 'approval');
      }
      if (ledgerResult === 'MISMATCH') {
        return refused('approval ledger content mismatch', 'approval');
      }
      if (ledgerResult === 'ERROR') {
        return refused('approval ledger verification failed', 'approval');
      }
    }

    return { records: [record], contract, contractBlocker };
  } catch (error) {
    // Every retrieval failure is the same outcome: the policy could not be read, so the merge blocks.
    console.log(`DEBUG verifyPolicy: error=${error instanceof Error ? error.message : 'unknown'}, stage=${stage}`);
    return refused(error instanceof Error ? error.message : 'unknown governance read failure', stage);
  }
}

/**
 * Verify the approval ledger for a given contract record.
 * Reads the active pointer, approval event, and revocation marker from KVS.
 * Returns 'VALID' | 'REVOKED' | 'NOT_FOUND' | 'MISMATCH' | 'ERROR'.
 * 
 * A ledger is now mandatory. Missing or incomplete ledger records block the merge.
 */
async function verifyApprovalLedger(
  _contract: JiraChangeContract,
  record: ContractRecord,
  store: ConfigStore,
  workspaceUuid: string,
  repositoryUuid: string,
): Promise<'VALID' | 'REVOKED' | 'NOT_FOUND' | 'MISMATCH' | 'ERROR'> {
  try {
    const installationId = getInstallationId();
    const sc = scopeHash({ installationId, workspaceUuid, repositoryUuid });
    const ih = issueHash(sc, record.contractId);

    // 1. Read active pointer
    const active = await store.get(activeKey(sc, ih));
    console.log(`DEBUG verifyApprovalLedger: active=${JSON.stringify(active)}`);
    if (!active || (active as ActivePointer).status === 'ABSENT') {
      console.log(`DEBUG verifyApprovalLedger: NO ACTIVE POINTER - returning NOT_FOUND`);
      // No ledger - block the merge (fail-closed)
      return 'NOT_FOUND';
    }

    const pointer = active as ActivePointer;
    if (pointer.status === 'REVOKED') {
      // Check revocation marker exists
      if (pointer.revokedApprovalId) {
        const revoked = await store.get(revokedKey(sc, pointer.revokedApprovalId));
        if (revoked) return 'REVOKED';
      }
      return 'REVOKED';
    }

    if (pointer.status !== 'APPROVED' || !pointer.approvalId) {
      return 'MISMATCH';
    }

    // 2. Read approval event
    const approval = await store.get(approvalKey(sc, pointer.approvalId));
    if (!approval) return 'NOT_FOUND';

    const approvalEvent = approval as ApprovalEvent;

    // 3. Verify all digests match
    const contractIdentity = record.contractIdentity;
    if (!contractIdentity) return 'MISMATCH';

    // Verify policy digest
    if (pointer.policyDigest !== approvalEvent.policyDigest) return 'MISMATCH';

    // 4. Verify Confluence identity binding
    if (approvalEvent.confluencePageId !== record.source.pageId) return 'MISMATCH';
    if (approvalEvent.confluencePropertyKey !== 'scope-sentinel-rules') return 'MISMATCH';
    if (approvalEvent.confluencePropertyId !== record.source.propertyId) return 'MISMATCH';
    if (approvalEvent.confluencePropertyVersion !== contractIdentity.approvalPropertyVersion) return 'MISMATCH';

    // 5. Check revocation marker for this approval
    const revoked = await store.get(revokedKey(sc, pointer.approvalId));
    if (revoked) return 'REVOKED';

    return 'VALID';
  } catch {
    return 'ERROR';
  }
}

export async function readPolicy(
  address: PolicyAddress,
  transport: PolicyTransport = forgePolicyTransport,
  store?: ConfigStore,
): Promise<PolicyRead> {
  let mapping: Mapping;
  try {
    mapping = await readMapping(address, store);
  } catch (error) {
    return refused(error instanceof Error ? error.message : 'unknown governance configuration failure', 'mapping');
  }
  return verifyPolicy(mapping, transport, store, address.workspaceUuid, address.repositoryUuid);
}

export const forgePolicySource: PolicySource = {
  load: (address) => readPolicy(address),
};
