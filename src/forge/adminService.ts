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
 *
 * No `@forge/api` here: authorisation is injected as a function so the tests can prove the refusal
 * paths, and so this file can be reviewed without knowing which product answered.
 */
import { compile } from '../core/policy/compile.ts';
import { contractBlocker, validateChangeContract } from '../core/contract/changeContract.ts';
import {
  ISSUE_KEY,
  PAGE_ID,
  mappingKey,
  parseMapping,
  readMapping,
  writeMapping,
  type ConfigStore,
  type Mapping,
  type PolicyAddress,
} from './configRegistry.ts';
import { verifyPolicy, type PolicyTransport } from './policySource.ts';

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
  | 'AUTHORIZATION_DENIED';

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
  // Resolver context (forge-resolver.md): workspaceId at the top level, and the module's extension
  // context under `extension` — for a repository settings page that is `{ repository: { uuid } }`.
  // The older `workspace.uuid` / `repository.uuid` spellings are accepted so the same service can be
  // driven by a merge-check-shaped context, which carries them nested.
  const nestedRepository = typeof c.repository === 'object' && c.repository !== null
    ? (c.repository as Record<string, unknown>)
    : null;
  const extensionRepository = typeof extension?.repository === 'object' && extension.repository !== null
    ? (extension.repository as Record<string, unknown>)
    : null;
  const workspace = typeof c.workspace === 'object' && c.workspace !== null
    ? (c.workspace as Record<string, unknown>)
    : null;
  const principal = typeof c.principal === 'object' && c.principal !== null
    ? (c.principal as Record<string, unknown>)
    : null;
  const workspaceUuid = c.workspaceId ?? workspace?.uuid;
  const repositoryUuid = extensionRepository?.uuid ?? nestedRepository?.uuid ?? c.repositoryUuid;
  if (typeof workspaceUuid !== 'string' || !UUID.test(workspaceUuid)) return null;
  if (typeof repositoryUuid !== 'string' || !UUID.test(repositoryUuid)) return null;
  const accountId = typeof c.accountId === 'string' && c.accountId.length > 0
    ? c.accountId
    : typeof principal?.accountId === 'string' && principal.accountId.length > 0
      ? principal.accountId
      : undefined;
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
export { mappingKey, ISSUE_KEY, PAGE_ID };
