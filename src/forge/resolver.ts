/**
 * The Forge binding of the admin page: invocation context → service, and the platform's answer to
 * "may this caller administer this repository?".
 *
 * Everything here is platform glue; every decision is in `adminService.ts`. The one thing this file
 * has to get right on its own is authorisation, and it does not invent a mechanism for it:
 *
 *  - The repository UUIDs come from `context`, which Forge validates in full. The payload is never
 *    consulted for identity, so a caller cannot address another repository by sending different JSON.
 *  - The caller's *access* to the repository is established with their own credentials
 *    (`asUser().requestBitbucket`) against the repository the context names. Bitbucket answers 404 or
 *    403 for a repository the caller cannot see, so the API is the oracle.
 *
 * What that does **not** establish is *administration* authority: a caller with read access gets a 200
 * from the repository endpoint. There is no documented Bitbucket repository-permission endpoint in the
 * installed `@forge/auth` (it ships Jira and Confluence helpers only), so the write path treats a
 * successful access check as necessary but refuses to call it sufficient on its own. See `AUTHORIZE`
 * below and docs/M5-SECURITY-REVIEW.md — this is the blocker, stated rather than papered over.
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

/**
 * Is this caller an administrator of this repository?
 *
 * Necessary: a repository read with the caller's own authority, which fails for anyone who cannot see
 * the repository at all. That closes cross-repository writes from an unrelated account.
 *
 * Not yet sufficient, and deliberately so: read access also returns 200. `allowReadOnly` is therefore
 * `false` until a documented repository-administration check is available. Flipping it is the one line
 * a future proof of the permission API has to change, and the fail-closed behaviour below is what keeps
 * the current state safe rather than merely unfinished.
 *
 * The repository path is taken from the validated context (never the payload); `route` refuses any
 * interpolated value containing a path separator, so neither UUID can escape its segment.
 */
const ADMIN_CHECK_AVAILABLE = false;

export const forgeAuthorizer: (deps?: {
  requestRepo?: (workspaceUuid: string, repositoryUuid: string) => Promise<{ ok: boolean; status: number }>;
}) => AdminDeps['authorize'] = (deps = {}) => {
  const requestRepo =
    deps.requestRepo ??
    (async (workspaceUuid: string, repositoryUuid: string) => {
      const response = await asUser().requestBitbucket(
        route`/2.0/repositories/${workspaceUuid}/${repositoryUuid}`,
      );
      return { ok: response.ok, status: response.status };
    });

  return async (address, accountId): Promise<Authorization> => {
    if (accountId.length === 0) {
      return { ok: false, reason: 'denied', detail: 'no signed-in account is associated with this request' };
    }
    let access: { ok: boolean; status: number };
    try {
      access = await requestRepo(address.workspaceUuid, address.repositoryUuid);
    } catch (error) {
      // A thrown request is not a denial: the check could not be made. Reported separately so an
      // outage is not described to an administrator as a permission problem.
      return {
        ok: false,
        reason: 'unverifiable',
        detail: `repository access could not be verified: ${error instanceof Error ? error.message : 'unknown error'}`,
      };
    }
    if (!access.ok) {
      // 401/403/404 are all "you may not act here", and none of them is distinguished to the caller:
      // saying which would tell an unauthorised caller whether a repository exists.
      return {
        ok: false,
        reason: 'denied',
        detail: 'this account cannot access this repository, so it cannot configure its governance',
      };
    }
    if (!ADMIN_CHECK_AVAILABLE) {
      return {
        ok: false,
        reason: 'unverifiable',
        detail:
          'repository access was confirmed, but repository administration cannot be verified by this app yet, so saving is disabled',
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
