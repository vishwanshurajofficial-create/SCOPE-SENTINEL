/**
 * Which governance records a repository uses: this app's own configuration.
 *
 * This used to be a Bitbucket repository *application property*
 * (`GET /2.0/repositories/{ws}/{slug}/properties/{app_key}/{property_name}`). That is another
 * product's API with its own deprecation schedule and its own scope: the mapping is this app's
 * configuration, so it belongs in this app's storage. `@forge/kvs` is already partitioned per app +
 * installation + environment + Atlassian product, so the installation identity *is* the partition;
 * the key only has to add the workspace and repository UUIDs.
 *
 * The UUIDs come from the merge-check invocation, which is authoritative for them. Nothing here
 * uses an API-reported repository name, so no part of this key is attacker-influenced text.
 *
 * Pure apart from the injected store: no clock, no network, no `@forge/api` route building.
 */
import { kvs } from '@forge/kvs';
import { sha256 } from '../core/policy/compile.ts';

export interface PolicyAddress {
  /** From the invocation payload, never from a response body. */
  workspaceUuid: string;
  repositoryUuid: string;
}

export interface Mapping {
  issueKey: string;
  pageId: string;
}

/** The two operations the registry needs, so a fixture store in a test is four lines. */
export interface ConfigStore {
  get(key: string): Promise<unknown>;
  set<T>(key: string, value: T, options?: Record<string, unknown>): Promise<void>;
}

export const forgeConfigStore: ConfigStore = {
  get: (key) => kvs.get(key),
  set: (key, value, options) => kvs.set(key, value, options),
};

/** A Jira issue key is used in a URL path and as a record id. `route` refuses separators; this refuses nonsense. */
export const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
export const PAGE_ID = /^\d+$/;

/**
 * `config.<sha256(workspaceUuid|repositoryUuid)>` — hex only, inside the documented KVS key charset
 * (`[a-zA-Z0-9:._\s-#]`). Both UUIDs are hashed together so one repository's mapping can never be
 * read for another, including across workspaces that happen to reuse a repository UUID.
 */
export function mappingKey(address: PolicyAddress): string {
  return `config.${sha256(`${address.workspaceUuid}|${address.repositoryUuid}`)}`;
}

/** Derive a scope hash that binds installation, workspace, and repository identity. */
export function scopeHash(address: PolicyAddress & { installationId: string }): string {
  return sha256(`${address.installationId}|${address.workspaceUuid}|${address.repositoryUuid}`);
}

/** Derive an issue hash that binds the scope and the Jira issue key. */
export function issueHash(scopeHash: string, issueKey: string): string {
  return sha256(`${scopeHash}|${issueKey}`);
}

/** Approval event key: `approval.<scopeHash>.<approvalId>` — create-only via FAIL_IF_EXISTS. */
export function approvalKey(scopeHash: string, approvalId: string): string {
  return `approval.${scopeHash}.${approvalId}`;
}

/** Revocation marker key: `revoked.<scopeHash>.<approvalId>` — create-only via FAIL_IF_EXISTS. */
export function revokedKey(scopeHash: string, approvalId: string): string {
  return `revoked.${scopeHash}.${approvalId}`;
}

/** Active pointer key: `active.<scopeHash>.<issueHash>` — mutable via OVERRIDE. */
export function activeKey(scopeHash: string, issueHash: string): string {
  return `active.${scopeHash}.${issueHash}`;
}

/** Approver allowlist key: `approvers.<scopeHash>` — mutable via OVERRIDE (admin only). */
export function approversKey(scopeHash: string): string {
  return `approvers.${scopeHash}`;
}

/** Get the Forge installation ID from the environment. */
export function getInstallationId(): string {
  const id = process.env.FORGE_INSTALLATION_ID ?? process.env.INSTALLATION_ID ?? 'local-dev';
  return id;
}

/** Validates and narrows a stored or submitted mapping. Throws: a bad mapping is never half-used. */
export function parseMapping(input: unknown): Mapping {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('the governance mapping must be an object');
  }
  const value = input as Record<string, unknown>;
  const issueKey = value.issueKey;
  const pageId = value.pageId;
  if (typeof issueKey !== 'string' || !ISSUE_KEY.test(issueKey)) {
    throw new Error('the governance mapping names no valid Jira issue key');
  }
  if (typeof pageId !== 'string' || !PAGE_ID.test(pageId)) {
    throw new Error('the governance mapping names no valid Confluence page id');
  }
  return { issueKey, pageId };
}

/**
 * The mapping for this repository. A missing one is a refusal that says how to fix it, because
 * "not configured" must never read as "no policy applies".
 */
export async function readMapping(
  address: PolicyAddress,
  store: ConfigStore = forgeConfigStore,
): Promise<Mapping> {
  const stored = await store.get(mappingKey(address));
  if (stored === undefined) {
    throw new Error(
      'no governance mapping is configured for this repository — an administrator must add it in the app configuration',
    );
  }
  return parseMapping(stored);
}

/**
 * The write half, for the authenticated admin surface. The caller is responsible for establishing
 * *who* is writing: the Forge admin page that will call this only renders for workspace admins, and
 * the installation that owns the storage is the one whose admin configured it.
 */
export async function writeMapping(
  address: PolicyAddress,
  mapping: unknown,
  store: ConfigStore = forgeConfigStore,
): Promise<Mapping> {
  const parsed = parseMapping(mapping);
  await store.set(mappingKey(address), parsed);
  return parsed;
}

/** Generate a cryptographically random approval ID. */
export function generateApprovalId(scopeHash: string): string {
  const timestamp = new Date().toISOString();
  const nonce = crypto.randomUUID();
  return sha256(`${scopeHash}|${timestamp}|${nonce}`);
}

/** Approver allowlist stored in KVS. */
export interface ApproverList {
  schemaVersion: 1;
  accounts: string[];
  updatedAt: string;
  updatedBy: string;
}

/** Approval event — immutable, create-only via FAIL_IF_EXISTS. */
export interface ApprovalEvent {
  schemaVersion: 1;
  approvalId: string;
  eventType: 'APPROVED';
  scopeHash: string;
  installationId: string;
  workspaceUuid: string;
  repositoryUuid: string;
  jiraIssueKey: string;
  contractDigest: string;
  rulesDigest: string;
  policyDigest: string;
  approverAccountId: string;
  approvalTimestamp: string;
  approvalReference: string;
  // Explicit Confluence identity binding
  confluencePageId: string;
  confluencePropertyKey: string;
  confluencePropertyId: string;
  confluencePropertyVersion: number;
}

/** Revocation marker — immutable, create-only via FAIL_IF_EXISTS. */
export interface RevocationEvent {
  schemaVersion: 1;
  revocationId: string;
  eventType: 'REVOKED';
  approvalId: string;
  scopeHash: string;
  revokerAccountId: string;
  revocationTimestamp: string;
  revocationReference: string;
  reason?: string;
}

/** Active pointer — mutable, updated via OVERRIDE. */
export interface ActivePointer {
  schemaVersion: 1;
  scopeHash: string;
  issueHash: string;
  jiraIssueKey: string;
  status: 'APPROVED' | 'REVOKED' | 'ABSENT';
  approvalId?: string;
  policyDigest?: string;
  pointerRevisionId: string;
  updatedAt: string;
  updatedBy: string;
  // Revoked state fields
  revokedAt?: string;
  revokedBy?: string;
  revokedApprovalId?: string;
}
