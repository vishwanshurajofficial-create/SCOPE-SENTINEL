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
  type AdminContext,
  type AdminDeps,
  type Authorization,
  type Readiness,
} from './adminService.ts';
import { forgeConfigStore } from './configRegistry.ts';
import { forgePolicyTransport } from './policySource.ts';

/** A caller's effective permission on one repository, as Bitbucket reports it. */
export interface RepoPermission {
  ok: boolean;
  status: number;
  permission: string | null;
}

const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bitbucket paths take a UUID wrapped in braces; contexts are not consistent about the braces. */
function wrapUuid(value: string): string {
  return BARE_UUID.test(value) ? `{${value}}` : value;
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Is this caller an administrator of this repository?
 *
 * The oracle is Bitbucket's own effective-permission endpoint, called with the caller's credentials
 * (`asUser()`) and the workspace + repository from the validated invocation context:
 *
 *   GET /2.0/user/workspaces/{workspace}/permissions/repositories
 *       ?q=repository.uuid="..."&pagelen=100
 *
 * It returns the highest permission the caller has on each repository, including implicit workspace
 * privileges, and the app already holds its documented `read:repository:bitbucket` scope. Its
 * `permission` is therefore the authority check, not a repository read: a read-only collaborator can
 * read the repository but cannot be `admin`.
 *
 * Every failure mode is closed. 401/403/404 and a non-admin permission are denials; a thrown request,
 * a 5xx, a rate limit or an unreadable body is *unverifiable* and is reported as such rather than
 * described to an administrator as a permission problem. The repository path is taken from context,
 * never the payload; `route` refuses interpolated values containing a path separator, and the query
 * value is encoded by `route` because it follows a `?`.
 *
 * Documented at:
 * https://developer.atlassian.com/cloud/bitbucket/rest/api-group-workspaces/#api-user-workspaces-workspace-permissions-repositories-get
 */
export const forgeAuthorizer: (deps?: {
  requestPermission?: (workspaceUuid: string, repositoryUuid: string) => Promise<RepoPermission>;
}) => AdminDeps['authorize'] = (deps = {}) => {
  const requestPermission =
    deps.requestPermission ??
    (async (workspaceUuid: string, repositoryUuid: string): Promise<RepoPermission> => {
      const repository = wrapUuid(repositoryUuid);
      const response = await asUser().requestBitbucket(
        route`/2.0/user/workspaces/${wrapUuid(workspaceUuid)}/permissions/repositories?q=${`repository.uuid="${repository}"`}&pagelen=100`,
      );
      if (!response.ok) return { ok: false, status: response.status, permission: null };
      const body = object(await response.json());
      const values = body?.values;
      if (!Array.isArray(values)) throw new Error('the repository permission response has no values array');
      const match = values
        .map(object)
        .find((entry) => typeof object(entry?.repository)?.uuid === 'string' && wrapUuid(object(entry?.repository)!.uuid as string) === repository);
      const permission = object(match)?.permission;
      return { ok: true, status: response.status, permission: typeof permission === 'string' ? permission : null };
    });

  return async (address, accountId): Promise<Authorization> => {
    if (accountId.length === 0) {
      return { ok: false, reason: 'denied', detail: 'no signed-in account is associated with this request' };
    }
    let permission: RepoPermission;
    try {
      permission = await requestPermission(address.workspaceUuid, address.repositoryUuid);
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
 * The resolver. Three functions, each of which re-derives the repository from context rather than
 * trusting anything in `payload` other than the two field values being proposed.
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
  };
}

/** Forge resolver entrypoint: bitbucket:repoSettingsMenuPage -> src/forge/resolver.resolver */
// One handler set, so a test asserting these three keys is asserting the real surface.
const handlers = createAdminHandlers();
export const resolver = new Resolver()
  .define('getConfiguration', handlers.getConfiguration)
  .define('validateConfiguration', handlers.validateConfiguration)
  .define('saveConfiguration', handlers.saveConfiguration);

export { readinessOf };
