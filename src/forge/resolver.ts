/**
 * The Forge binding of the admin page: invocation context → service, and the platform's answer to
 * "may this caller administer this repository?".
 *
 * Everything here is platform glue; every decision is in `adminService.ts`. The one thing this file
 * has to get right on its own is authorisation, and it does not invent a mechanism for it:
 *
 *  - The repository UUIDs come from `context`, which Forge validates in full. The payload is never
 *    consulted for identity, so a caller cannot address another repository by sending different JSON.
 *  - The caller's *administration* authority is established with their own credentials
 *    (`asUser().requestBitbucket`) against Bitbucket's effective-permission endpoint for the
 *    repository the context names. That endpoint reports the caller's highest permission — including
 *    implicit workspace privileges — and only `admin` is accepted.
 *
 * The check fails closed: no account, no workspace, a non-admin permission or an unverifiable
 * response all leave the mapping unwritten. See `forgeAuthorizer` and docs/M5-SECURITY-REVIEW.md.
 */
import ResolverModule from '@forge/resolver';

// The package ships CJS, so under plain node --test the default import is a namespace wrapping the
// class; the Forge bundler hands back the class. Unwrap once so both agree. `src/forge/resolver.ts`
// is platform glue; `adminService.ts` is where the logic under test lives.
const Resolver = ((ResolverModule as unknown as { default?: unknown }).default ?? ResolverModule) as typeof ResolverModule;
import { asUser, route } from '@forge/api';
import {
  describe,
  parseAdminContext,
  readinessOf,
  save,
  validate,
  withRepository,
  getApprovalStatus,
  initializeApprovers,
  addApprover,
  removeApprover,
  approveCurrentPolicy,
  revokeCurrentApproval,
  type AdminContext,
  type AdminDeps,
  type Authorization,
  type Readiness,
} from './adminService';
import { forgeConfigStore } from './configRegistry';
import { forgePolicyTransport } from './policySource';

/** A caller's effective permission on one repository, as Bitbucket reports it. */
export interface RepoPermission {
  ok: boolean;
  status: number;
  permission: string | null;
  /** Whether Bitbucket returned an entry for this exact repository UUID. */
  matched: boolean;
}

/** One page of a Bitbucket listing. The transport is injected so pagination is testable offline. */
export interface PermissionPage {
  ok: boolean;
  status: number;
  body?: unknown;
}

export type PermissionPageRequest = (
  workspaceUuid: string,
  repositoryUuid: string,
  page: number,
) => Promise<PermissionPage>;

const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bitbucket paths take a UUID wrapped in braces; contexts are not consistent about the braces. */
function wrapUuid(value: string): string {
  return BARE_UUID.test(value) ? `{${value}}` : value;
}

/** Strip braces and case so a UUID from a response compares equal to one from context. */
function canonicalUuid(value: string): string | null {
  const bare = value.replace(/^\{|\}$/g, '');
  return BARE_UUID.test(bare) ? bare.toLowerCase() : null;
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Bitbucket's page limit is 100. A cap keeps a malformed `next` chain from becoming an unbounded
 * request loop; exceeding it is unverifiable, not a denial.
 */
const MAX_PERMISSION_PAGES = 20;

const defaultPageRequest: PermissionPageRequest = async (workspaceUuid, _repositoryUuid, page) => {
  const response = await asUser().requestBitbucket(
    route`/2.0/user/workspaces/${wrapUuid(workspaceUuid)}/permissions/repositories?pagelen=100&page=${page}`,
  );
  if (!response.ok) return { ok: false, status: response.status };
  return { ok: true, status: response.status, body: await response.json() };
};

/**
 * Walk every page until this repository's entry is found or the listing ends. The `q` filter is not
 * used: the endpoint documents filtering by `repository.name`, not UUID, and silently returning a
 * different result set here would turn authorisation into a guess.
 */
async function lookupPermission(
  requestPage: PermissionPageRequest,
  workspaceUuid: string,
  repositoryUuid: string,
): Promise<RepoPermission> {
  const target = canonicalUuid(repositoryUuid);
  if (target === null) throw new Error('the repository UUID is not a UUID');
  for (let page = 1; page <= MAX_PERMISSION_PAGES; page += 1) {
    const response = await requestPage(workspaceUuid, repositoryUuid, page);
    if (!response.ok) {
      return { ok: false, status: response.status, permission: null, matched: false };
    }
    const body = object(response.body);
    const values = body?.values;
    if (!Array.isArray(values)) throw new Error('the repository permission response has no values array');
    let malformed = false;
    for (const value of values) {
      const entry = object(value);
      const found = canonicalUuid(String(object(entry?.repository)?.uuid ?? ''));
      if (found === null) {
        malformed = true;
        continue;
      }
      if (found !== target) continue;
      const permission = entry?.permission;
      return {
        ok: true,
        status: response.status,
        permission: typeof permission === 'string' ? permission : null,
        matched: true,
      };
    }
    // A row with no usable repository UUID means the response cannot be read, not that access was
    // refused. Falling through to the next page could hide the target inside an unreadable row.
    if (malformed) throw new Error('a repository permission entry has an unexpected shape');
    const next = body?.next;
    if (next === undefined || next === null) {
      return { ok: true, status: response.status, permission: null, matched: false };
    }
    if (typeof next !== 'string') throw new Error('the repository permission next link is not a string');
  }
  throw new Error(`the repository permission listing exceeded ${MAX_PERMISSION_PAGES} pages`);
}

/**
 * Is this caller an administrator of this repository?
 *
 * The oracle is Bitbucket's own effective-permission endpoint, called with the caller's credentials
 * (`asUser()`) and the workspace + repository from the validated invocation context:
 *
 *   GET /2.0/user/workspaces/{workspace}/permissions/repositories?pagelen=100&page=N
 *
 * It returns the caller's effective permission on repositories they have explicit access to, and the
 * app already holds its documented `read:repository:bitbucket` scope. Its `permission` is the
 * authority check, not a repository read: a read-only collaborator can read the repository but cannot
 * be `admin`. The listing is walked to the end before an absent repository is treated as a denial.
 *
 * Every failure mode is closed. 401/403/404 and a non-admin permission are denials; a thrown request,
 * a 5xx, a rate limit, a malformed entry or an unreadable body is *unverifiable* and is reported as
 * such rather than described to an administrator as a permission problem. The workspace and
 * repository are taken from context, never the payload; `route` refuses interpolated values
 * containing a path separator.
 *
 * Documented at:
 * https://developer.atlassian.com/cloud/bitbucket/rest/api-group-workspaces/#api-user-workspaces-workspace-permissions-repositories-get
 */
export const forgeAuthorizer: (deps?: {
  requestPage?: PermissionPageRequest;
}) => AdminDeps['authorize'] = (deps = {}) => {
  const requestPage = deps.requestPage ?? defaultPageRequest;

  return async (address, accountId): Promise<Authorization> => {
    if (accountId.length === 0) {
      return { ok: false, reason: 'denied', detail: 'no signed-in account is associated with this request' };
    }
    let permission: RepoPermission;
    try {
      permission = await lookupPermission(requestPage, address.workspaceUuid, address.repositoryUuid);
    } catch (error) {
      // A thrown request is not a denial: the check could not be made. Reported separately so an
      // outage is not described to an administrator as a permission problem.
      return {
        ok: false,
        reason: 'unverifiable',
        detail: `repository administration could not be verified: ${error instanceof Error ? error.message : 'unknown error'}`,
      };
    }
    if (!permission.ok) {
      if (permission.status === 401 || permission.status === 403 || permission.status === 404) {
        // None of these is distinguished to the caller: saying which would tell an unauthorised caller
        // whether a repository exists.
        return {
          ok: false,
          reason: 'denied',
          detail: 'this account cannot access this repository, so it cannot configure its governance',
        };
      }
      return {
        ok: false,
        reason: 'unverifiable',
        detail: `repository administration could not be verified (HTTP ${permission.status})`,
      };
    }
    if (!permission.matched) {
      // Truthful: Bitbucket did not report a grant. That is not the same claim as "you are definitely
      // not an administrator", which the API cannot make for implicit or public-repository access.
      return {
        ok: false,
        reason: 'denied',
        detail: 'Bitbucket did not report an administrative permission for this repository, so it cannot be configured',
      };
    }
    if (permission.permission === null) {
      return {
        ok: false,
        reason: 'unverifiable',
        detail: 'Bitbucket reported this repository without a permission value',
      };
    }
    if (permission.permission !== 'admin') {
      return {
        ok: false,
        reason: 'denied',
        detail: 'this account does not administer this repository, so it cannot configure its governance',
      };
    }
    return { ok: true };
  };
};

/** Raised for a request whose context does not describe a repository: the page cannot act on nothing. */
export class ContextError extends Error {}

function contextOf(raw: unknown): AdminContext {
  const context = parseAdminContext(raw);
  if (context === null) {
    throw new ContextError('this page was opened without a valid repository context');
  }
  return context;
}

/** Production dependencies. `now` is the only clock, as in the merge check. */
export function adminDeps(overrides: Partial<AdminDeps> = {}): AdminDeps {
  return {
    store: forgeConfigStore,
    transport: forgePolicyTransport,
    authorize: forgeAuthorizer(),
    now: () => new Date(),
    ...overrides,
  };
}

export type AdminRequest<Payload = unknown> = { payload?: Payload; context?: unknown };

/**
 * The resolver's nine handlers. Each re-derives the repository from context rather than trusting
 * anything in `payload` beyond the explicit field values each handler validates (mapping ids, or an
 * approver account id). Approval and revocation requests take no payload.
 */
export function createAdminHandlers(deps: AdminDeps = adminDeps()) {
  return {
    getConfiguration: async (request: AdminRequest): Promise<Readiness> => {
      const context = contextOf(request.context);
      return withRepository(await describe(context, deps), context);
    },
    validateConfiguration: async (request: AdminRequest<{ issueKey?: unknown; pageId?: unknown }>): Promise<Readiness> => {
      const context = contextOf(request.context);
      // Only the two field values are taken from the payload; they are validated, not trusted.
      return withRepository(await validate(context, request.payload, deps), context);
    },
    saveConfiguration: async (
      request: AdminRequest<{ issueKey?: unknown; pageId?: unknown }>,
    ): Promise<{ saved: boolean; readiness: Readiness }> => {
      const context = contextOf(request.context);
      const saved = await save(context, request.payload, deps);
      const result = { ...saved, readiness: withRepository(saved.readiness, context) };
      // Logged without values: an issue key is fine to log, but keeping the write record uniform with
      // the rest of the app's logs (no content) is cheaper than deciding per field.
      console.log(
        JSON.stringify({
          event: 'scope-sentinel.admin.save',
          workspaceUuid: context.workspaceUuid,
          repositoryUuid: context.repositoryUuid,
          saved: result.saved,
          state: result.readiness.state,
        }),
      );
      return result;
    },
    getApprovalStatus: async (request: AdminRequest): Promise<Readiness> => {
      const context = contextOf(request.context);
      return withRepository(await getApprovalStatus(context, deps), context);
    },
    initializeApprovers: async (request: AdminRequest<{ accounts?: unknown }>): Promise<Readiness> => {
      const context = contextOf(request.context);
      // Pass the payload list through intact. Filtering non-strings here would turn a mixed
      // [validId, 123] request into a successful one-entry initialization instead of a rejection.
      const accounts = request.payload?.accounts;
      return withRepository(
        await initializeApprovers(context, Array.isArray(accounts) ? accounts : [], deps),
        context,
      );
    },
    addApprover: async (request: AdminRequest<{ accountId?: unknown }>): Promise<Readiness> => {
      const context = contextOf(request.context);
      const accountId = typeof request.payload?.accountId === 'string' ? request.payload.accountId : '';
      return withRepository(await addApprover(context, accountId, deps), context);
    },
    removeApprover: async (request: AdminRequest<{ accountId?: unknown }>): Promise<Readiness> => {
      const context = contextOf(request.context);
      const accountId = typeof request.payload?.accountId === 'string' ? request.payload.accountId : '';
      return withRepository(await removeApprover(context, accountId, deps), context);
    },
    approveCurrentPolicy: async (request: AdminRequest): Promise<Readiness> => {
      const context = contextOf(request.context);
      return withRepository(await approveCurrentPolicy(context, deps), context);
    },
    revokeCurrentApproval: async (request: AdminRequest): Promise<Readiness> => {
      const context = contextOf(request.context);
      return withRepository(await revokeCurrentApproval(context, deps), context);
    },
  };
}

/** Forge resolver entrypoint: bitbucket:repoSettingsMenuPage -> src/forge/resolver.resolver */
const handlers = createAdminHandlers();
const resolverInstance = new Resolver()
  .define('getConfiguration', handlers.getConfiguration)
  .define('validateConfiguration', handlers.validateConfiguration)
  .define('saveConfiguration', handlers.saveConfiguration)
  .define('getApprovalStatus', handlers.getApprovalStatus)
  .define('initializeApprovers', handlers.initializeApprovers)
  .define('addApprover', handlers.addApprover)
  .define('removeApprover', handlers.removeApprover)
  .define('approveCurrentPolicy', handlers.approveCurrentPolicy)
  .define('revokeCurrentApproval', handlers.revokeCurrentApproval);

/**
 * Export the dispatch function from `getDefinitions()`, not the `Resolver` instance.
 * Forge's runtime calls the exported handler directly with invoke requests.
 * `getDefinitions()` binds `this` to the resolver instance via a lexically captured arrow function.
 */
export const resolver = resolverInstance.getDefinitions();

export { readinessOf };
