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
  set(key: string, value: unknown): Promise<void>;
}

export const forgeConfigStore: ConfigStore = {
  get: (key) => kvs.get(key),
  set: (key, value) => kvs.set(key, value),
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
