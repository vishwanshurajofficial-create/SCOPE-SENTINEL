/**
 * Jira Change Contract: the authorization for what a PR is allowed to touch.
 *
 * Two properties are load-bearing and easy to get wrong:
 *  - `expiresAt` is mandatory. A contract with no expiry is an unbounded authorization.
 *  - a Jira *comment* is never an authorization. Only a re-issued contract version whose
 *    `authorizedBy` came from an attributable transition counts, so `transitionId` is required
 *    for the same reason it is required on a policy approval.
 */
import { type PathGlob, validateGlob } from '../policy/schema';

export type ChangeCategory = 'refactor' | 'feature' | 'dependency' | 'config' | 'migration';
export const CHANGE_CATEGORIES: readonly ChangeCategory[] = [
  'refactor',
  'feature',
  'dependency',
  'config',
  'migration',
];

export type ContractState = 'ACTIVE' | 'EXPIRED' | 'REVOKED';

export interface JiraChangeContract {
  issueKey: string;
  version: number;
  authorizedPaths: PathGlob[];
  protectedPaths: PathGlob[];
  approvedCategories: ChangeCategory[];
  requiredApprovers: string[];
  /** ISO 8601. Mandatory: no expiry means an unbounded authorization. */
  expiresAt: string;
  state: ContractState;
  /**
   * `status` is the target state the authorising transition moved the issue to. Without it an
   * approval is unverifiable: a transition into *any* status — including a rejection — would satisfy
   * "a status change by the right account".
   * `approvalContractVersion` pins the contract version at the time of approval. If the contract
   * version changes after approval, the approval is stale and re-approval is required.
   */
  authorizedBy: { accountId: string; at: string; transitionId: string; status: string; approvalContractVersion: number };
}

/**
 * Strict ISO 8601 with an explicit zone. `Date.parse` alone accepts '2026/12/31' and 'next tuesday'.
 * Both offset forms are accepted because Jira's changelog `created` and `author` timestamps use
 * `+0000` (no colon), and a contract's `authorizedBy.at` is meant to be that same instant. Refusing
 * `+0000` would reject every contract written against a real transition.
 */
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * An expiry without a zone is ambiguous: ES parses `2026-12-31` as UTC but
 * `2026-12-31T00:00:00` as *local* time, so the same string expires hours apart on different
 * machines. A governance deadline must not depend on the reader's timezone.
 */
export function requireIsoInstant(value: unknown, where: string): string {
  if (typeof value !== 'string' || !ISO_8601.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${where}: must be an ISO 8601 timestamp with an explicit zone, got ${JSON.stringify(value)}`);
  }
  // V8 rolls out-of-range components over (2026-02-30 becomes 2026-03-02) instead of rejecting
  // them, so validate the calendar and clock fields explicitly. The zone offset must likewise be a
  // real offset; an out-of-range hour or minute is not a timezone.
  const fields = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):?(\d{2}))$/.exec(value);
  if (fields === null) {
    throw new Error(`${where}: must be an ISO 8601 timestamp with an explicit zone, got ${JSON.stringify(value)}`);
  }
  const [year, month, day, hour, minute, second] = fields.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const calendar = new Date(Date.UTC(year, month - 1, day));
  const calendarOk = month >= 1 && month <= 12 && day >= 1
    && calendar.getUTCFullYear() === year && calendar.getUTCMonth() === month - 1 && calendar.getUTCDate() === day;
  const clockOk = hour <= 23 && minute <= 59 && second <= 59;
  const zoneOk = fields[7] === undefined || (Number(fields[7]) <= 23 && Number(fields[8]) <= 59);
  if (!calendarOk || !clockOk || !zoneOk) {
    throw new Error(`${where}: must be a real ISO 8601 instant with an explicit zone, got ${JSON.stringify(value)}`);
  }
  return value;
}

function strings(value: unknown, where: string, allowEmpty = false): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new Error(`${where}: must be ${allowEmpty ? 'an' : 'a non-empty'} array`);
  }
  return value.map((item, i) => {
    if (typeof item !== 'string' || item.length === 0) {
      throw new Error(`${where}[${i}]: must be a non-empty string`);
    }
    return item;
  });
}

/**
 * Why a contract cannot authorise a change. Returns a reason, or null when it is usable.
 * `now` is injected so this is testable without freezing the clock.
 */
export function contractBlocker(contract: JiraChangeContract, now: Date): string | null {
  if (contract.state !== 'ACTIVE') return `change contract is ${contract.state}`;
  const expiry = Date.parse(contract.expiresAt);
  if (Number.isNaN(expiry)) return `change contract expiry is unparseable (${contract.expiresAt})`;
  if (expiry <= now.getTime()) return `change contract expired at ${contract.expiresAt}`;
  // The authorizing account must be one of the required approvers.
  if (!contract.requiredApprovers.includes(contract.authorizedBy.accountId)) {
    return `change contract authorizedBy account ${contract.authorizedBy.accountId} is not in requiredApprovers`;
  }
  return null;
}

export function validateChangeContract(input: unknown): JiraChangeContract {
  if (typeof input !== 'object' || input === null) throw new Error('change contract must be an object');
  const c = input as Record<string, unknown>;
  if (typeof c.issueKey !== 'string' || c.issueKey.length === 0) {
    throw new Error('change contract: issueKey is required');
  }
  const where = `change contract ${c.issueKey}`;
  if (!Number.isInteger(c.version) || (c.version as number) < 1) {
    throw new Error(`${where}: version must be a positive integer`);
  }
  if (typeof c.expiresAt !== 'string' || Number.isNaN(Date.parse(c.expiresAt))) {
    throw new Error(`${where}: expiresAt is mandatory and must be an ISO 8601 timestamp`);
  }
  const expiresAt = requireIsoInstant(c.expiresAt, `${where}: expiresAt`);
  if (c.state !== 'ACTIVE' && c.state !== 'EXPIRED' && c.state !== 'REVOKED') {
    throw new Error(`${where}: state must be ACTIVE, EXPIRED or REVOKED`);
  }

  const categories = strings(c.approvedCategories, `${where}.approvedCategories`);
  for (const category of categories) {
    if (!(CHANGE_CATEGORIES as readonly string[]).includes(category)) {
      throw new Error(`${where}: unknown category "${category}"`);
    }
  }

  const authorizedBy = c.authorizedBy as Record<string, unknown> | undefined;
  if (typeof authorizedBy !== 'object' || authorizedBy === null) {
    throw new Error(`${where}: authorizedBy is required`);
  }
  if (typeof authorizedBy.accountId !== 'string' || authorizedBy.accountId.length === 0) {
    throw new Error(`${where}: authorizedBy.accountId is required`);
  }
  if (typeof authorizedBy.transitionId !== 'string' || authorizedBy.transitionId.length === 0) {
    // A comment is not an authorization; only a transition can be attributed and verified.
    throw new Error(`${where}: authorizedBy.transitionId is required — a comment is not an authorization`);
  }
  if (typeof authorizedBy.at !== 'string' || Number.isNaN(Date.parse(authorizedBy.at))) {
    throw new Error(`${where}: authorizedBy.at must be an ISO 8601 timestamp`);
  }
  const authorizedAt = requireIsoInstant(authorizedBy.at, `${where}: authorizedBy.at`);
  if (typeof authorizedBy.status !== 'string' || authorizedBy.status.length === 0) {
    throw new Error(
      `${where}: authorizedBy.status is required — the status the authorising transition moved the issue to`,
    );
  }
  if (typeof authorizedBy.approvalContractVersion !== 'number' || !Number.isInteger(authorizedBy.approvalContractVersion) || authorizedBy.approvalContractVersion < 1) {
    throw new Error(`${where}: authorizedBy.approvalContractVersion is required and must be a positive integer`);
  }

  return {
    issueKey: c.issueKey,
    version: c.version as number,
    authorizedPaths: strings(c.authorizedPaths, `${where}.authorizedPaths`).map((glob, i) =>
      validateGlob(glob, `${where}.authorizedPaths[${i}]`),
    ),
    protectedPaths: strings(c.protectedPaths, `${where}.protectedPaths`, true).map((glob, i) =>
      validateGlob(glob, `${where}.protectedPaths[${i}]`),
    ),
    approvedCategories: categories as ChangeCategory[],
    requiredApprovers: strings(c.requiredApprovers, `${where}.requiredApprovers`),
    expiresAt,
    state: c.state,
    authorizedBy: {
      accountId: authorizedBy.accountId,
      at: authorizedAt,
      transitionId: authorizedBy.transitionId,
      status: authorizedBy.status,
      approvalContractVersion: authorizedBy.approvalContractVersion as number,
    },
  };
}
