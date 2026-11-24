# M5 security review: the governance admin surface

Scope: `src/forge/adminService.ts`, `src/forge/resolver.ts`, `src/frontend/index.jsx`, the
`bitbucket:repoSettingsMenuPage` module in `manifest.yml`, and the `verifyPolicy` seam added to
`src/forge/policySource.ts`. The merge check, payload validation and the Bitbucket facts adapter are
unchanged and out of scope here (M4-SECURITY-REVIEW covers them).

Local static analysis was run (see M58); FSRT could not analyse the resolver (M57), so nothing below
rests on a tool's silence.

## Threats and what answers them

### T1 — A caller writes a mapping for a repository they do not administer

*Answered locally; live behaviour unverified (U35).*

- **Repository identity is never read from the payload.** `save(context, proposed)` takes only
  `{issueKey, pageId}` from the payload; the workspace and repository UUIDs come from the invocation
  context (`parseAdminContext`), which Forge validates. A payload carrying `repositoryUuid` is ignored and
  `test/adminService.test.ts` proves the other repository's key stays empty.
- **Malformed identity is a refusal, not a key.** `parseAdminContext` rejects a non-UUID workspace or
  repository before `mappingKey` can hash it; otherwise two typos would silently be two repositories.
  Contexts that wrap a UUID in braces and contexts that do not are canonicalised to one form, so a
  repository cannot acquire two storage keys (pinned in `test/adminService.test.ts`).
- **Administration is checked with the caller's credentials on every write.** `forgeAuthorizer` calls
  `GET /2.0/user/workspaces/{workspace}/permissions/repositories?pagelen=100&page=N` through
  `asUser().requestBitbucket`, using the app's existing `read:repository:bitbucket` scope. That endpoint
  returns the caller's **effective** repository permission, and only `permission: "admin"` is accepted.
  `write`, `read` and `none` are denials.

  The listing is walked page by page until the exact repository UUID is found or the listing ends (the
  endpoint's `next` field is the end signal; the walk is capped at 20 pages and exceeding it is
  unverifiable). No `q` filter is used: the endpoint documents filtering by `repository.name`, not UUID,
  and a silently-ignored filter would have hidden repositories after page 1. UUIDs are canonicalised
  (braces/case) before comparison.

  Response handling is deliberately closed: 401/403/404 are denials without distinguishing which (so an
  unauthorised caller is not told whether the repository exists); a thrown request, 5xx, 429, a body
  without a `values` array, a malformed entry, a missing `next` type or a missing `permission` value is
  `unverifiable`, which the page reports separately from a denial. A repository absent from every page
  is denied with "Bitbucket did not report an administrative permission", which is what was observed,
  not a claim that the person is definitely not an administrator.

  **What remains unproven.** The request has never been made against Bitbucket. The docs say the
  listing returns repositories the caller has *explicit* access to and omits public repositories with no
  specific grant; whether a workspace administrator whose right is only implicit appears here is not
  known. The code accepts `admin` if it does appear and otherwise fails closed, so the remaining risk is
  a false denial for such an administrator, recorded as U35.

### T1b — The frontend is the authorization boundary

*Answered.*

It is not. The page can be edited in a browser or bypassed with a direct resolver call; it holds no
authority. Every mutation is server-side, and `test/adminService.test.ts` drives the service directly
with a denied authorizer and asserts nothing is written and no validation transport is contacted.

### T1c — The resolver context contract

*Answered from the installed package and docs; live values still U34.*

`@forge/resolver` 2.0.2 (`out/index.js`) builds the handler argument as
`{...context, installContext, accountId: backendRuntimePayload?.principal?.accountId, license, jobId, installation}`.
`accountId` is therefore the correct top-level field, and no `principal` object reaches this handler. The
package's own `Context` type is `{[key: string]: any}`; the documented resolver context adds `workspaceId`
and the module's `extension`, and the repository-settings module documents `extension.repository.uuid`.
`parseAdminContext` accepts exactly `{accountId?, workspaceId, extension.repository.uuid}` and no longer
accepts the merge-check-shaped `workspace.uuid` / `repository.uuid` or a nested `principal` as fallbacks.
The docs warn that not every context value is safe for authorization; this handler uses only the platform
identity fields above and independently checks the caller's permission before writing.

### T2 — One repository reads or overwrites another's configuration

*Answered.*

The key is `config.<sha256(workspaceUuid|repositoryUuid)>`, derived inside the server from context. The
page cannot supply either UUID to the key. Tests: cross-repository invisibility, cross-workspace key
divergence, and the payload-injection case in `test/adminService.test.ts`.

### T3 — Installation isolation

*Answered structurally, unproven live (U34/U33).*

`storage:app` is partitioned per app installation and environment by the platform, so one installation
cannot address another's keys at all. The *within-installation* isolation is the key hash above. That the
KVS partition is per installation is platform behaviour, not something this code arranges; it is listed
as U33/U34 rather than claimed.

### T4 — The frontend authorizes a write

*Not possible by construction.*

The page has no write capability: every mutation is a resolver call, and the resolver ignores the caller's
claims about itself except for the two field values. `test/adminPage.test.ts` asserts the payload shape
stays `{issueKey, pageId}` and that the page never asserts a verdict locally.

### T5 — A stored mapping is presented as a working policy

*Answered.*

`describe()` performs **no** product read and returns `CONFIGURED`; `READY` requires the full
verification. This is the brief's "never represent an unverified policy as READY" enforced at the only
place that could violate it. `save()` refuses to write a mapping that has not validated, so storage never
holds something the page has already proven unusable — which also keeps the merge check's trust assumption
intact.

### T6 — Missing evidence and wrong evidence are conflated

*Answered, and this changed the code.*

A 404 on the contract property is `contract-absent` → `INCOMPLETE` (evidence to supply). A contract that
parses and then fails (no `authorizedBy.status`, expired, revoked) is `INVALID` (evidence to fix). Getting
this wrong in either direction is a lie about who must act, so `HttpError.status` was added to carry the
distinction and a malformed-but-present contract is decided *before* the null check.

### T7 — Storage contents or secrets leak through the page or the logs

*Answered.*

`Readiness` carries a state, a sentence, the mapping's two public identifiers, and a policy summary of
counts and versions. Corrupt stored data is not echoed: `describe` reports `NOT_CONFIGURED` and the
stored value never reaches the response (`test/adminService.test.ts` asserts `passwd` does not appear).
The save log line records event, both UUIDs, `saved` and `state` — no issue key, no page id, no rules.

### T8 — A webtrigger creates or modifies approvals or waivers

*Not applicable, and pinned.*

This app has no webtrigger module, and the settings module is a resolver with three read/write-config
methods and no policy-writing method. `test/manifest.test.ts` pins the module set; adding a webtrigger or
a policy mutation would be a deliberate manifest edit.

### T9 — Privilege escalation through scopes

*Answered.*

The page adds **no** scope. It reuses the five the merge check already holds; `test/manifest.test.ts`
asserts the allowlist is unchanged and that no `write:`/`manage:`/`admin:` scope exists.

## Findings

| ID | Severity | Finding | Disposition |
|---|---|---|---|
| C36 | MEDIUM | **The administration check has never been made against Bitbucket.** The endpoint, scope, pagination and response shape are documented and fixture-tested, but implicit workspace-admin visibility is assumed | Open — live probe in the deployment checklist. Absent/unknown answers fail closed |
| C37 | LOW | The settings page should supply `workspaceId` and `extension.repository.uuid` per the resolver docs; the live values are still unobserved (U34) | `parseAdminContext` accepts exactly the documented resolver contract and refuses rather than guesses; one deployed context log settles it |
| C38 | LOW | `validateChangeContract` runs twice per verification (inside `readContract`, again in `readinessOf`) | Accepted: pure and local, CPU only (U37) |
| C39 | LOW | The page shows the full workspace and repository UUIDs | Accepted: both are identifiers of the object the user is already looking at, not secrets |

## What the tests do and do not prove

They prove, with fixtures: resolver-context parsing and refusal (exact documented shape, malformed and
non-resolver shapes, bare-UUID canonicalisation, `principal` not accepted as identity), payload-injection
resistance, cross-repository and cross-workspace key isolation, unauthenticated refusal, the authorizer's
admin/write/read/401/403/404/5xx/429/throw decisions, absent-vs-malformed responses, pagination across
pages, exact UUID matching, denied vs unverifiable separation, every readiness state's derivation,
missing-contract vs unreadable-contract separation, validate-before-save, read-back-after-save, and the
page/resolver contract.

They do **not** prove: that the page renders, that a live resolver context carries `workspaceId`, that the
effective-permission request is accepted or returns implicit administrators, or that the `asUser()` call
behaves as documented for this module. Those are U34–U36.
