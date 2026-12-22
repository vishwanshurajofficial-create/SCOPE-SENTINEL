# M5 security review: the governance admin surface and approval ledger

Date: 2026-12-20. Scope: `src/forge/adminService.ts`, `src/forge/approvalLedger.ts`,
`src/forge/approverAllowlist.ts`, `src/forge/resolver.ts`, `src/forge/configRegistry.ts`, the
approval/ledger seam in `src/forge/policySource.ts`, the Custom UI under
`static/scope-sentinel-ui/src/**`, and the `bitbucket:repoSettingsMenuPage` module plus the three scopes
in `manifest.yml`. The merge check, payload validation and the Bitbucket facts adapter are unchanged
and are covered by M4-SECURITY-REVIEW; this review only covers how the merge check consumes the
ledger.

The legacy `src/frontend/index.jsx` (UI Kit) is still in the tree, but the manifest's
`scope-sentinel-ui` resource serves the Custom UI build. The legacy file is not a runtime surface and
is not described as one below.

Local static analysis was run earlier for the admin page (M58); FSRT could not analyse the resolver
(M57), so nothing below rests on a tool's silence. No finding here has been verified against a deployed
Forge runtime, live Bitbucket or live KVS. The approval-ledger and allowlist code was reviewed by hand
and by fixture tests; live semantics remain unverified (see "What the tests do and do not prove").

## Threats and what answers them

### T1 — A caller writes a mapping or an allowlist for a repository they do not administer

*Answered locally; live behaviour unverified (U35).*

- **Repository identity is never read from the payload.** `save(context, proposed)` takes only
  `{issueKey, pageId}` from the payload; workspace and repository UUIDs come from the invocation
  context (`parseAdminContext`), which Forge validates. A payload carrying `repositoryUuid` is ignored
  and `test/adminService.test.ts` proves the other repository's key stays empty. The allowlist and
  ledger address is derived the same way.
- **Malformed identity is a refusal, not a key.** `parseAdminContext` rejects a non-UUID workspace or
  repository before `mappingKey` can hash it, so two typos cannot become two repositories. Braced and
  unbraced UUIDs are canonicalised to one form. This is pinned in `test/adminService.test.ts`.
- **Mapping save requires effective repository admin.** `forgeAuthorizer` calls
  `GET /2.0/user/workspaces/{workspace}/permissions/repositories?pagelen=100&page=N` through
  `asUser().requestBitbucket`, using the existing `read:repository:bitbucket` scope. That endpoint
  returns the caller's **effective** repository permission, and only `permission: "admin"` is accepted
  (`write`, `read` and `none` are denials). The listing is walked page by page until the exact
  repository UUID is found or the listing ends (capped at 20 pages; exceeding it is unverifiable). No
  `q` filter is used, because the endpoint documents filtering by repository name, not UUID. Response
  handling is closed: 401/403/404 are denials without distinguishing which (so an unauthorised caller
  is not told whether the repository exists); a thrown request, 5xx, 429, malformed body, malformed
  entry or missing `permission` is `unverifiable`, reported separately from a denial. A repository
  absent from every page is denied with "Bitbucket did not report an administrative permission", which
  is what was observed, not a claim that the person is definitely not an administrator.
- **Allowlist mutations require effective repository admin.** `initializeApprovers`, `addApprover` and
  `removeApprover` call the same authorizer. `commitAllowlist` re-authorizes before its `OVERRIDE`
  write; the caller's payload can name accounts, but not the repository, the schema or the revision
  they expect. Account ids must pass the shared validation in `approverAllowlist.ts`; names, e-mails
  and arbitrary text are rejected, duplicates are rejected, and the final approver cannot be removed.
- **What remains unproven.** The effective-permission request has never been made against Bitbucket.
  The docs say the listing returns repositories the caller has *explicit* access to and omits public
  repositories with no specific grant; whether a workspace administrator whose right is only implicit
  appears is unknown. The code accepts `admin` if it appears and otherwise fails closed; a false denial
  for such an administrator is U35. The allowlist manager cannot prove that an account id exists or is
  a person; it only enforces the bounded identifier shape.

### T1b — The frontend is the authorization boundary

*Answered.*

It is not. The page can be edited in a browser or bypassed with a direct resolver call; it holds no
authority. Every mutation is server-side, and the resolver ignores the caller's claims about itself
except for the two mapping field values and the allowlist accounts it is asked to store. The
Custom UI's `FORGE_HOSTED` gate is presentation: it prevents the page from calling the backend outside
a Forge iframe and never grants permission to any call. The backend derives repository identity from
the resolver context on every invocation. Mapping and allowlist mutations require effective repository
`admin`; approve and revoke require allowlist membership. The read-only operations
(`getConfiguration`, `validateConfiguration`, `getApprovalStatus`) require effective repository
`admin` or current allowlist membership, resolved before any mapping, ledger or product read, and
perform no mutation. Non-admin approvers receive a minimized view (C45, now resolved).

### T1c — The resolver context contract

*Answered from the installed package and docs; live values still U34.*

`@forge/resolver` 2.0.2 (`out/index.js`) builds the handler argument as
`{...context, installContext, accountId: backendRuntimePayload?.principal?.accountId, license, jobId, installation}`.
`accountId` is therefore the correct top-level field, and no `principal` object reaches this handler.
The package's own `Context` type is `{[key: string]: any}`; the documented resolver context adds
`workspaceId` and the module's `extension`, and the repository-settings module documents
`extension.repository.uuid`. `parseAdminContext` accepts exactly
`{accountId?, workspaceId, extension.repository.uuid}` and no longer accepts the merge-check-shaped
`workspace.uuid` / `repository.uuid` or a nested `principal` as fallbacks. The docs warn that not every
context value is safe for authorization; this handler uses only the platform identity fields above and
independently checks effective repository administration before mapping/allowlist mutations, or
allowlist membership before approve/revoke. It does not check repository administration for reads;
those require effective repository `admin` or current allowlist membership and resolve that
authorization before any sensitive read (C45, now resolved).

### T2 — One repository reads or overwrites another's configuration

*Answered.*

The mapping key is `config.<sha256(workspaceUuid|repositoryUuid)>`, derived inside the server from
context. The allowlist and ledger scope hash binds the installation id, workspace and repository, and
the issue hash binds the Jira issue key. The page cannot supply either UUID to the key. Tests cover
cross-repository invisibility, cross-workspace key divergence and payload injection in
`test/adminService.test.ts`.

### T3 — Installation isolation

*Answered structurally, unproven live (U34/U33).*

`storage:app` is partitioned per app installation and environment by the platform, so one installation
cannot address another's keys at all. Within an installation, isolation comes from the scope hash
above. That the KVS partition is per installation is platform behaviour, not something this code
arranges; it is listed as U33/U34 rather than claimed.

### T4 — The frontend authorizes or fabricates an approval

*Answered; the UI can request, but not authorize.*

The Approval Ledger screen can call `approveCurrentPolicy` and `revokeCurrentApproval` in
`FORGE_HOSTED` mode. Those calls are requests: the resolver re-derives the repository, checks the
caller's account against the stored allowlist, re-reads the Jira/Confluence source and requires the
approver to be a member at the commit boundary. A non-member, a malformed allowlist or a caller with no
signed-in account is denied server-side. The page cannot read the allowlist and cannot remove or
re-point anything; Initial setup can call `addApprover` for one account and, only when the backend
reports the list absent, the explicitly confirmed `initializeApprovers` for that account. Both
remain repository-admin operations, and the backend does not accept an actor id from the request.

The page never invents an approval status: `LOCAL_DEMO` rows are labelled sample data and never call the
resolver; `HOST_UNAVAILABLE` and `UNKNOWN` show no sample data; in `FORGE_HOSTED` the approval signal
comes from `getApprovalStatus`. `test/frontendGovernance.test.ts` and `test/adminPage.test.ts` cover the
mode and payload contract. The frontend's authority is not what makes a merge pass: the merge check
reads the same ledger directly.

### T5 — A stored mapping is presented as a working policy

*Answered; setup and approval are now distinct steps.*

`describe()` (`getConfiguration`) performs **no** Jira or Confluence read and returns `CONFIGURED`: a
mapping is saved and has not been verified in this session. `validateConfiguration` and
`getApprovalStatus` perform the full source-plus-ledger verification. `READY` is returned only when the
source is READY and the ledger has a valid, current approval.

`saveConfiguration` requires the source to be READY at save time, but deliberately permits saving
before any approval exists. The result is `INCOMPLETE` until an allowlisted approver records the first
approval; the mapping can then be re-validated to `READY`. That is a setup affordance, not a bypass:
the merge check still requires the verified approval. Post-approval changes to the Jira contract,
contract version, Confluence property or rules produce a different policy digest, so the old approval
no longer matches and the state is `POLICY_CHANGED`, never `READY`. Revoking content leaves an
create-only marker written using per-key `FAIL_IF_EXISTS` for that content, so the same content cannot be re-approved; a changed policy digest
is required for a new approval.

### T6 — Missing evidence, wrong evidence and absent ledger are conflated

*Answered, and closed in the ledger path.*

Source absence stays distinct from source invalidity: a 404 on the contract property is
`contract-absent` → `INCOMPLETE` (evidence to supply); a contract that is present but unparseable,
expired or failing provenance is `INVALID` (evidence to fix). A malformed-but-present contract is
decided before the null check.

The approval ledger is resolved after the source has been verified, and every state is explicit:

- **APPROVED** requires a valid approval event written using per-key `FAIL_IF_EXISTS` matching the pointer, the current content
  digests, both contract versions, the current Confluence page/property identity and the approval claim.
  A pointer that says APPROVED with no event, a malformed event, or a pointer/event mismatch is
  `INVALID`. Nothing falls back to source-only or to a stale approval.
- **REVOKED** comes from a valid revocation marker written using per-key `FAIL_IF_EXISTS`. The marker wins over an APPROVED pointer;
  if current content no longer matches the marker's digests the result is `POLICY_CHANGED`. A REVOKED
  pointer without a valid marker is `INVALID`.
- **PARTIAL WRITES** are explicit: a missing pointer with an event and no marker is `INCOMPLETE` and
  retrying approval repairs it; a missing pointer with event plus marker is `REVOKED` and retrying
  revocation repairs it; a marker without an event is `INVALID`. Malformed records never fall back.
- **NO LEDGER** is not "no evidence needed": when the source is valid but no approval exists, the state
  is `INCOMPLETE`; when the store is absent or unreadable, the read fails closed (`INVALID` or a
  storage error); merge still blocks. `readPolicy` and `verifyPolicyWithLedger` always require the
  ledger. The source-only `verifyPolicySource` helper is not a substitute for them; it is used inside
  the approve/revoke preconditions and tests. `saveConfiguration` computes full readiness but permits
  a save when the source is READY while the ledger is `INCOMPLETE`, so the first approval can be bound
  to a stored mapping.
- **READINESS** separates `source` and `ledger`. A source can be READY while the ledger is absent or
  invalid; overall readiness is READY only when both are verified. The merge decision uses the overall
  result.

The older state where a stored mapping was treated as READY before approval no longer exists.

### T7 — Storage contents or secrets leak through the page or the logs

*Answered for this surface; new ledger fields live in the UI response.*

For a repository admin, `Readiness` carries a state, a sentence, the mapping's two public
identifiers, a policy summary of counts and versions, the approval summary (status, approval id and
reference, timestamps, revoker account id, policy digest) and raw source/ledger detail. A non-admin
allowlisted approver receives a minimized view: the saved mapping, safe policy metadata, approval
status and timestamps, and fixed detail; approval ids, references, digests, approver/revoker account
ids and raw verification errors are omitted. Approve/revoke responses are minimized by the same rule.
Repository admins can still see those fields and should treat the page and resolver responses as
admin-visible.

Parse failures in the new parsers name the field at fault; they do not echo the stored value or value
text. An unexpected field *name* in a corrupted record can appear in a parse error detail, so this is
not a claim that arbitrary corrupted bytes can never be reflected. Corrupt stored mapping data is not
echoed: `describe` reports `NOT_CONFIGURED` and `test/adminService.test.ts` asserts `passwd` does not
appear. The save log line records event, both UUIDs, `saved` and `state` — no issue key, page id or
rules. Approval and revocation do not write server-side log lines.

Source-verification failures are still described in `Readiness.detail` for effective repository
admins. Those sentences can name the Jira/Confluence account ids involved in a cross-system or
changelog mismatch, and compile errors can echo a stored rule id or glob. They are not credentials,
but they are more than identifiers: the read handlers return that detail only to effective repository
admins; non-admin approvers get fixed detail (C45, now resolved). The PR-visible merge message is a
fixed string. The merge `policy_error` log records only `errorCode` and `stage`, the facts-read
failure log records only a fixed error code, and the outer handler catch records only the error name
— never raw error text, account ids, rule content or stacks (C46, C49).

### T8 — A webtrigger creates or modifies approvals or waivers

*Not applicable, and pinned — but the mutation surface has grown.*

This app has no webtrigger module. The settings module is a resolver with nine operations:
`getConfiguration`, `validateConfiguration`, `saveConfiguration`, `getApprovalStatus`,
`initializeApprovers`, `addApprover`, `removeApprover`, `approveCurrentPolicy` and
`revokeCurrentApproval`. Policy-writing and approval-writing methods now exist by design; every one is a
resolver call behind Forge's invocation context, not an HTTP endpoint. `manifest.yml` pins the function
and module set, and `test/manifest.test.ts` asserts it. Adding a webtrigger or a new policy mutation
would be a deliberate manifest edit.

### T9 — Privilege escalation through scopes

*Answered.*

The page adds **no** scope. It reuses the three the merge check already holds:
`read:pullrequest:bitbucket`, `read:repository:bitbucket`, `storage:app`. `test/manifest.test.ts` asserts the allowlist is unchanged and that no
`write:`/`manage:`/`admin:` scope exists. Reading the policy and writing the app's own KVS therefore
uses only existing scopes; the app still never writes to Jira or Confluence.

### T10 — An unauthorized caller approves, revokes or changes approvers

*Answered locally; residual authorization races documented.*

- Approval and revocation require the caller's account to be a member of the repository's stored
  allowlist. Membership is checked before any source read or write and again before the commit; an
  unreadable or malformed allowlist denies. A caller who is a repository admin but not an allowlisted
  approver cannot approve or revoke.
- Allowlist changes require effective repository admin (T1). The final approver cannot be removed, the
  list cannot be empty, and duplicates are rejected, so a repository cannot silently lose all eligible
  approvers through a removal.
- `approveCurrentPolicy` and `revokeCurrentApproval` re-check allowlist membership after writing the
  approval/revocation record and before updating the pointer. If membership disappears during the
  request, the write reports a conflict or denial instead of a clean success; the event/marker may
  remain as an explicit, retryable partial state (see T11). A residual race remains between the last
  membership check and the pointer write, and there is no lock serializing approvals, revocations or
  allowlist changes. A pointer that fails verification is refused on later reads, but races are not
  guaranteed to preserve any particular interleaving.
- Removing an account from the allowlist blocks that account's future approve/revoke requests but does
  not revoke an approval it already recorded. The merge read verifies the ledger and does not consult
  current allowlist membership, so an approval stands until it is explicitly revoked by a current
  allowlisted approver or the policy digest changes. Revocation is not automatic on removal.
- No separation-of-duties rule is enforced: a repository admin who is also an allowlisted approver can
  approve their own content. That is a policy choice of the allowlist, not an access-control bypass;
  deployments that need two-person approval must express it through the allowlist and process.

### T11 — Concurrent or partial writes produce a false approval

*Answered as far as per-key KVS operations allow; see the KVS limitations below.*

`@forge/kvs` 2.1.2 supports per-key conditional writes (`FAIL_IF_EXISTS` and `OVERRIDE`) and
all-or-nothing transactions for plain-key set/delete, but transaction conditions apply only to Custom
Entity Store records. This app declares no custom entities, so there is no conditional transaction or
compare-and-set across the plain keys used here. The implementation does not pretend otherwise.

- Approval, revocation and pointer updates are separate writes. The event and revocation marker are
  written with `FAIL_IF_EXISTS` at deterministic content-derived keys; the active pointer is a separate
  `OVERRIDE` write. A failure between writes leaves a partial state that `resolveApprovalLedger`
  reports as `INCOMPLETE`, `INVALID` or `CONFLICT`, with instructions to retry the operation that
  completes the state. No partial state is reported as APPROVED.
- Approval and revocation ids are deterministic sha256 values over the content/identity, so a retry
  lands on the same event or marker key instead of creating an unaccountable duplicate. Revocation
  takes precedence: a valid marker blocks approval and blocks READY even if a stale APPROVED pointer is
  present.
- Pointer revisions are derived from the record; the pointer is an index, not authority. A pointer that
  names no event, names a mismatched event, or says REVOKED without a valid marker is `INVALID`.
  A pointer written by a race can therefore make the read fail closed, but cannot make a different
  content or a revoked content appear approved.
- Allowlist writes are an authorize → `OVERRIDE` → readback sequence, not a compare-and-set. A
  readback checks what storage returned against the update this request wrote; it does not serialize
  writers. If two admins read revision N and both write revision N+1, both readbacks can see their
  own write and one change is silently lost. Readback can catch a writer that overwrites after this
  request's write, or a storage fault, but it is best-effort detection and can misattribute the
  conflict. There is no plain-key CAS in `@forge/kvs` 2.1.2. Authorization is re-checked at commit
  boundaries, not held as a lock.
- Approval/revocation operations are idempotent through content-derived keys and detect/repair known
  partial states; this is not a general concurrency protocol. Concurrent transitions are not
  serialized, and their interleavings are handled only by revocation precedence, pointer/event
  validation and fail-closed verification. No claim is made that every race preserves one particular
  ordering.

### T12 — A party with app-storage access rewrites the ledger

*Out of scope, and not claimed to be prevented.*

`FAIL_IF_EXISTS` and the content hashes are application-level integrity checks, not WORM storage or
signatures. A party that can write the app's KVS can write a self-consistent approval event, pointer,
marker and allowlist. This app protects against edits to the Jira/Confluence source, against
unauthorized repository users, and against inconsistent/partial storage writes; it does not protect
against a compromised app runtime or storage writer. The approval record's digests detect a policy
edited after approval, not a party who can rewrite both the policy-verification inputs and the ledger.

### T13 — A schema v1 approval or allowlist is silently accepted

*Answered: it is rejected, not migrated.*

Approval events, revocation markers, active pointers and approver lists require `schemaVersion: 2`
with exact keys; strict parsers reject schema 1 and unknown fields. A v1 allowlist is therefore treated
as unreadable, and approval/revocation are denied; a v1 approval record cannot produce APPROVED.
Existing key shapes are unchanged, but the records must be re-created: an operator must delete the
malformed allowlist key out-of-band (in-app initialization refuses to overwrite an unreadable list),
initialize a schema-2 allowlist, and re-approve current content. Nothing rewrites v1 records
automatically. A v1 mapping
(which only names the issue and page) is still parsed, but it cannot satisfy the new approval
requirements until source and ledger records exist.

## Phase 4 approval-ledger integrity

The Phase 3 audits covered production wiring (task 5), approval/revocation concurrency and ledger
schema (task 6), and approver authorization and logging (task 7). Status of each finding:

| Finding | Status | Resolution and exact locations |
|---|---|---|
| **P0-1** — the production merge-check path used source-only verification and no application approval ledger | **Resolved** | Production merge checks now verify a signed Ed25519 attestation (`src/forge/evidenceVerifier.ts`) against source-pinned trusted keys (`src/forge/trustedEvidenceKeys.ts`) before touching any policy data. The attestation carries the full contract and rules produced externally by `scripts/signer.ts`; Forge compiles the embedded policy directly — no `forgePolicySource`, no `requestJira`, no `requestConfluence` in the merge-check path. `src/forge/adminService.ts` requires source READY plus a verified current approval for resolver-page READY status. A missing source, store or ledger fails closed. Tests: `test/productionMerge.test.ts` (approved read, missing event, missing store, revocation, digest change, tamper, repo/issue/page isolation), `test/approvalFlow.test.ts`, `test/policySource.test.ts`. `test/evidenceVerifier.test.ts` covers signature verification, subject binding, expiry, revocation and unknown keys. |
| **P1-1** — approval transitions were not atomic or ordered and could overwrite a revocation or report success for a partial transition | **Partial** | Ordering and precedence are enforced in `src/forge/adminService.ts` (`approveCurrentPolicy`, `revokeCurrentApproval`) and `src/forge/approvalLedger.ts`: deterministic ids, create-only event/marker, revocation precedence, fail-closed pointer validation, readback and explicit `CONFLICT`/`INVALID`/`INCOMPLETE` states; no success is returned for an unconfirmed pointer. Tests include the partial-write and revocation cases in `test/approvalFlow.test.ts`. **Not achieved:** cross-key atomicity or serialization of concurrent transitions. This app uses per-key `FAIL_IF_EXISTS`/`OVERRIDE` and no transaction; `@forge/kvs` 2.1.2 transaction conditions apply only to Custom Entity Store records (not configured here). A crash between event and pointer writes is repaired by retry rather than rolled back, and racing calls are handled only by validation/precedence, not locks. |
| **P1-2** — the policy digest did not bind all approval-relevant content and claims (contract, rules, versions, page/property, source identity) | **Resolved** | `computePolicyDigests` in `src/forge/approvalLedger.ts` binds installation/workspace/repository/issue, contract content and version, `authorizedBy.approvalContractVersion`, the verification claim/status, Confluence page id, property key/id and actual property version, `approval.approvalPropertyVersion`, and the rules. Contract version and `approvalContractVersion` must agree. Tests in `test/approvalLedger.test.ts` cover each binding and reject mismatches; `test/approvalFlow.test.ts` covers changed contract, rules and versions. |
| **P2-1** — verification did not bind the approval claim's pinned Confluence property version to the actual property version | **Resolved** | `verifyPolicySource` in `src/forge/policySource.ts` compares `approval.approvalPropertyVersion` with the actual property version returned by the page-properties read, and `computePolicyDigests`/`parseApprovalEvent` in `src/forge/approvalLedger.ts` enforce the same binding. The actual property version is distinct from the Jira contract version. Tests: "the wrong Confluence property version blocks and never reports APPROVED" and "parseApprovalEvent rejects approvalPropertyVersion that differs from the actual Confluence property version" in `test/approvalFlow.test.ts` and `test/approvalLedger.test.ts`. |
| **P2-2** — approval/revocation/pointer records lacked runtime schema validation and cross-record consistency checks | **Resolved** | Strict, exact-key schema v2 parsers and cross-record checks are in `src/forge/approvalLedger.ts` (`parseApprovalEvent`, `parseRevocationEvent`, `parseActivePointer`, `resolveApprovalLedger`). A pointer needs a matching event; a REVOKED pointer needs a valid marker; a marker must match the event; ids and references must match derived values; malformed records never fall back. Tests in `test/approvalLedger.test.ts` and `test/approvalFlow.test.ts`. |
| **P2-3** — approval/revocation operations were not idempotent and partial-event/partial-pointer failures were not detected or safely recoverable | **Resolved within the KVS limits in P1-1** | Deterministic content-addressed approval/revocation ids make repeats land on the same key; existing records are parsed and reused. `approveCurrentPolicy` and `revokeCurrentApproval` detect a missing pointer, retry the completing write, and report `CONFLICT` when a write/readback cannot be confirmed. `resolveApprovalLedger` reports event-only and event-plus-marker partial states as `INCOMPLETE`/`REVOKED` with repair instructions. Tests: approval idempotence, the four partial-write cases, readback failure, and retry repair in `test/approvalFlow.test.ts`. This is retry/repair for known partial states, **not general concurrency protection**; see P1-1. |
| **P2-4** — the approver allowlist lacked validation, update, authority and concurrency protections | **Partial** | **Resolved:** `src/forge/approverAllowlist.ts` validates schema 2, opaque account ids (bounded, no names/e-mails), duplicates, list size and revision; `src/forge/adminService.ts` requires effective repository admin for `initializeApprovers`/`addApprover`/`removeApprover`, rejects an unreadable list, refuses removal of the final approver, authorizes before the commit, and requires allowlist membership for approve/revoke (re-checked at commit boundaries). Tests: `test/approvalFlow.test.ts` ("allowlist: ..." cases), `test/approvalLedger.test.ts`. **Open:** allowlist updates are not linearizable and have no CAS. `commitAllowlist` authorizes → `OVERRIDE` → readback; two concurrent admins can both read revision N, both write N+1 and both read back their own write, silently losing one change. Readback only catches a later overwrite or storage fault and can misattribute. Best-effort readback is not lost-update prevention. |
| **P2-5** — mapping issue/page binding was not enforced against the contract/page, so a wrong issue or page could carry an approval | **Resolved** | `verifyPolicySource` rejects a mapping whose issue key differs from the contract's issue or whose page id differs from the contract's page. `computePolicyDigests` and `parseApprovalEvent` in `src/forge/approvalLedger.ts` reject a caller-supplied identity/issue/page that disagrees with the source, and the ledger scope/issue hashes bind the approval to them. Tests: issue/page/repository isolation in `test/productionMerge.test.ts`; wrong-issue/wrong-page mapping and approval cases in `test/approvalFlow.test.ts`; digest binding tests in `test/approvalLedger.test.ts`. |
| Stale documentation described UI Kit, three resolver methods and approval/write flows that were not the current surface | **Resolved in docs** | This review, `README.md`, `docs/M5-ADMIN-EXPERIENCE.md`, `docs/verification-deployment.md` and `docs/M4-ADAPTER.md` describe the Custom UI, nine resolver methods, the ledger as a merge requirement and current limitations. The legacy `src/frontend/index.jsx` UI Kit remains in the tree but is unreferenced by `manifest.yml`. |

The Phase 3 findings P0-1, P1-2, P2-1, P2-2, P2-3 and P2-5 are resolved by code. P1-1 is only
partially achievable on this platform: the observable partial-write and precedence failures are
handled, but storage provides no cross-key atomicity or serialization. P2-4 is resolved for
validation, authority, final-approver protection and idempotence; its concurrency half is open
because allowlist updates are not linearizable. No claim is made of general concurrency protection.

### Remaining KVS limitations

- **No transaction is used; no cross-key atomicity.** Approval event, revocation marker, active
  pointer and allowlist are separate keys written by separate calls. A failure can leave a partial state; the state is explicit and retryable,
  but the platform does not roll it back. The implementation never reports a successful approval or
  revocation until its readback confirms the expected records.
- **No WORM.** Create-only is an application protocol built on per-key `FAIL_IF_EXISTS`, not storage
  immutability. An app-storage writer can rewrite a self-consistent ledger; there are no signatures.
- **The pointer and allowlist are mutable and neither update is linearizable.** Pointer writes use
  `OVERRIDE` and deterministic revisions; allowlist writes use `OVERRIDE` and readback. There is no
  plain-key CAS in `@forge/kvs` 2.1.2. Verification fails closed on a pointer that does not match its
  event/marker, but approval/revocation transitions are not serialized. Concurrent allowlist updates
  can silently lose one change (both writers can read revision N, both write N+1, and both readback
  their own write); readback is best-effort detection, not lost-update prevention.
- **Authorization is checked at commit boundaries, not held as a lock.** The residual window between
  the final membership/admin check and the pointer or allowlist write is documented rather than
  eliminated.
- **The live KVS semantics are unverified.** Per-key `FAIL_IF_EXISTS`/`OVERRIDE` behavior, readback
  consistency, and racing calls have not been exercised in a deployed Forge runtime. The code's
  prepared answers for partial writes are reasoned and fixture-tested; they are not live evidence.
- **Schema v1 is fail-closed, with no migration.** Allowlist and ledger records must be recreated;
  approvals must be re-created against v2 source records. An operator cannot promote v1 records by
  editing a schema field.
- **No independent proof of an approval's human intent.** The ledger records who the app saw as the
  caller. It cannot prove that the account is a person, that the approver read the policy, or that a
  second person agreed. No separation-of-duties rule is enforced.

## Findings

| ID | Severity | Finding | Disposition |
|---|---|---|---|
| C36 | MEDIUM | **The administration check has never been made against Bitbucket.** The endpoint, scope, pagination and response shape are documented and fixture-tested, but implicit workspace-admin visibility is assumed | Open — live probe in the deployment checklist. Absent/unknown answers fail closed |
| C37 | LOW | The settings page should supply `workspaceId` and `extension.repository.uuid` per the resolver docs; the live values and the `workspaceId` form (UUID, not slug) are still unobserved (U34) | `parseAdminContext` refuses rather than guesses; one deployed context log settles it |
| C38 | LOW | `validateChangeContract` runs twice per verification (inside `readContract`, again in `readinessOf`) | Accepted: pure and local, CPU only (U37) |
| C39 | LOW | The page shows the full workspace and repository UUIDs | Accepted: both are identifiers of the object the user is already looking at, not secrets |
| C40 | LOW | Approval/revocation records are create-only by application protocol, not KVS WORM; an app-storage writer could rewrite a self-consistent ledger | Accepted platform limitation; no immutability claim (T12) |
| C41 | LOW | Event, marker, pointer and allowlist are separate keys written without a transaction; a crash can leave a repairable partial state | Accepted; explicit INVALID/INCOMPLETE/CONFLICT and retry. No PARTIAL state is reported as success (T11) |
| C42 | LOW | Pointer and allowlist writes are not linearizable compare-and-set; concurrent allowlist admin updates can silently lose one change; approval/revocation transitions are not serialized | Accepted platform limitation. Best-effort readback (which catches only a later overwrite or storage fault), deterministic revisions, revocation precedence and fail-closed verification (T10/T11); no lost-update or concurrency guarantee |
| C43 | LOW | Schema v1 approvals and allowlists are rejected with no automatic migration | Accepted; a deliberate fail-closed migration rule, documented for operators (T13) |
| C44 | LOW | The frontend displayed stale "stored approval record, not a live re-check" copy and had no mapping or allowlist screens | Resolved in Phase 4.2: copy corrected in `ApprovalLedger.tsx`, `GovernanceCommandCenter.tsx` and `governanceModel.ts`; Overview's Initial setup panel can save a first mapping and add/initialize the first approver. Still no saved-mapping re-pointing, allowlist view or removal UI |
| C45 | MEDIUM (conditional on U34) | `getConfiguration`, `validateConfiguration` and `getApprovalStatus` required only a signed-in account, not repository administration. A signed-in caller with resolver access could read mapping identifiers, policy/approval metadata and error detail, including account ids and some stored rule text | **Resolved in code**: reads require effective repository `admin` or current allowlist membership, resolved before sensitive storage/product reads. Non-admin approvers get a minimized view; repository admins keep full detail. `validateConfiguration` permits non-admin approvers only the saved mapping. Approve/revoke responses are minimized for non-admin approvers. Neither `/2.0/user/workspaces/{uuid}/permissions/repositories` nor the live resolver context has been exercised (U34/U35); no deployed-code claim |
| C46 | LOW | The merge `policy_error` log recorded raw `read.error`, which can name account ids or echo rule content from compile errors | Fixed: `src/forge/mergeCheck.ts` logs only `errorCode` (`policy-read-error` / `policy-compile-error`) and `stage`; the PR-visible message stays fixed. Test: "merge log on a policy read failure records a code, not account ids or stored content" |
| C47 | LOW | A malformed/v1 allowlist could not be re-initialized in-app, while docs and the error text said to initialize it again | Docs and error text corrected: the malformed key must be removed out-of-band before initialization. `initializeApprovers` still refuses to overwrite an unreadable list (fail closed, tested). Initial setup can initialize only an absent list and cannot read or remove members; there is no in-app recovery screen for a malformed list |
| C48 | LOW | The resolver filtered non-string entries out of `initializeApprovers` before validation, so `[validId, 123]` truncated to a valid list. Also corrected the earlier resolver comment that described three handlers and two payload fields | Fixed: `src/forge/resolver.ts` passes the array through intact, and `initializeApprovers` accepts `readonly unknown[]`; mixed lists are rejected by the shared validator. Test: "resolver: initializeApprovers rejects a mixed payload instead of filtering non-strings" |
| C49 | LOW | The merge check risked leaking raw exception text: a facts-read exception logged the full error, and the outer catch logged the exception message and stack | Fixed: a facts-read failure logs only `errorCode: 'facts-read-error'` and returns a fixed PR message; the outer catch logs only the error name and returns the fixed failure. Tests: "an adapter exception blocks with the fixed message and leaks nothing", "an oversized PR blocks without echoing the adapter error, and the log carries only a fixed code", "the handler catch logs no exception message or stack and returns the fixed failure" |

## What the tests do and do not prove

The test inventory is fixture-driven. It exercises resolver-context parsing and refusal, payload
injection resistance, cross-repository and cross-workspace key isolation, unauthenticated refusal, the
authorizer's admin/write/read/401/403/404/5xx/429/throw decisions, absent-vs-malformed responses,
pagination, exact UUID matching, denied-vs-unverifiable separation, readiness-state derivation, the
ledger parsers and state resolver, deterministic ids/digests, the allowlist parser, allowlist/approval
authorization, and the page/resolver contract. Current pass/fail totals are recorded in
`docs/gate-log.md`; this review does not freeze a count.

They do **not** prove: that the page renders under Forge, that a live resolver context carries
`workspaceId`, that the effective-permission request is accepted or returns implicit administrators,
that `asUser()` behaves as documented for this module, that KVS conditional writes and readback behave
as assumed under concurrency, that a live Confluence property returns the expected version, or that the
source-only/Jira/Confluence integration works end to end. Those are U33–U36 and the deployment
checklist in `docs/verification-deployment.md`. No claim here is a claim of production readiness.
