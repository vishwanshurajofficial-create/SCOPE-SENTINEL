/**
 * The approver allowlist's one parser and validator.
 *
 * Account ids are opaque tokens issued by Atlassian. We do not try to prove an account exists — that
 * requires a directory lookup this app does not make. We do require a safe, bounded, real-looking
 * form: whitespace, path characters and unbounded input are rejected so a value cannot become a key
 * or an injected log line. The 24-hex Jira account id, UUID-shaped ids, prefixed ids
 * (`557058:<uuid>`, `712020:<uuid>`) and Atlassian's other opaque account identifiers all match.
 *
 * The list is stored in KVS. This module validates both what is submitted and what is read back; a
 * malformed stored list authorises nobody. Duplicate entries are refused consistently: an input list
 * with duplicates is INVALID, adding an existing account is idempotent, and a stored list with
 * duplicates is malformed.
 */
import { APPROVER_LIST_SCHEMA_VERSION, type ApproverList } from './configRegistry';
import { requireIsoInstant } from '../core/contract/changeContract';

export const MAX_APPROVER_ACCOUNTS = 100;
export const MAX_ACCOUNT_ID_LENGTH = 128;

/**
 * Supported account-id shapes:
 *   - 24 hex characters (the Jira Cloud account id form);
 *   - UUID / `accountid:`-style opaque identifiers;
 *   - prefixed Atlassian ids (`557058:...`, `712020:...`, `qm:...`);
 *   - a bounded opaque token with no whitespace or path separators.
 */
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{5,127}$/;

export function isAccountId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ACCOUNT_ID_LENGTH && ACCOUNT_ID.test(value);
}

export type AccountListResult =
  | { ok: true; accounts: string[] }
  | { ok: false; error: string };

/**
 * Validate an allowlist payload. Empty and oversized lists are refused. Duplicates are refused rather
 * than silently collapsed so an administrator sees that the submitted list was not the stored list.
 */
export function validateAccountList(input: unknown): AccountListResult {
  if (!Array.isArray(input)) return { ok: false, error: 'approver list must be an array of account ids' };
  if (input.length === 0) return { ok: false, error: 'approver list cannot be empty' };
  if (input.length > MAX_APPROVER_ACCOUNTS) {
    return { ok: false, error: `approver list cannot contain more than ${MAX_APPROVER_ACCOUNTS} accounts` };
  }
  const accounts: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < input.length; i += 1) {
    const account = input[i];
    if (!isAccountId(account)) {
      return { ok: false, error: `approver list entry ${i + 1} is not a valid account id` };
    }
    if (seen.has(account)) {
      return { ok: false, error: `approver list entry ${i + 1} duplicates an earlier account` };
    }
    seen.add(account);
    accounts.push(account);
  }
  return { ok: true, accounts };
}

/** Validate a stored list. Any unknown schema, malformed entry, duplicate or invalid metadata is refused. */
export function parseStoredApproverList(raw: unknown): ApproverList | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const keys = Object.keys(value);
  if (
    keys.length !== 5
    || !['schemaVersion', 'accounts', 'revision', 'updatedAt', 'updatedBy'].every((key) => keys.includes(key))
  ) {
    return null;
  }
  if (value.schemaVersion !== APPROVER_LIST_SCHEMA_VERSION) return null;
  const accounts = validateAccountList(value.accounts);
  if (!accounts.ok) return null;
  const { updatedAt, updatedBy } = value;
  if (typeof updatedAt !== 'string') return null;
  try {
    requireIsoInstant(updatedAt, 'approver list updatedAt');
  } catch {
    return null;
  }
  if (!isAccountId(updatedBy)) return null;
  const revision = value.revision;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) return null;
  return {
    schemaVersion: APPROVER_LIST_SCHEMA_VERSION,
    accounts: accounts.accounts,
    revision,
    updatedAt,
    updatedBy,
  };
}

/** True when the stored allowlist contains the account. Malformed storage contains nobody. */
export function allowlistContains(raw: unknown, accountId: unknown): boolean {
  if (!isAccountId(accountId)) return false;
  const list = parseStoredApproverList(raw);
  return list !== null && list.accounts.includes(accountId);
}
