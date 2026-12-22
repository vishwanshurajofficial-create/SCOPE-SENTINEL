# Deployment: what is built, what is unverified, and what blocks a live run

This file lists what must be true before any claim that the app works with Bitbucket, Jira and
Confluence is honest. **Nothing here has been run against a live installation.** The repository has
unit, fixture and production-path tests; those are not evidence that the Atlassian URLs, response
shapes, Forge context, permissions or KVS behaviour match the code. See
`docs/M5-SECURITY-REVIEW.md` for the threat model and `docs/M5-ADMIN-EXPERIENCE.md` for the page that
exists.

**Phase 4.2 live verification attempt: BLOCKED.** The Forge CLI never reached an API call: with the
project's Node, CLI startup fails on the Node version check; with a compatible Node, the macOS
keychain access for Forge's stored login hangs. `forge whoami`, `forge install list`, `forge
environments list` and `forge version list` all stopped before network access. No installation was
inspected from this session. U34/U35 and the live KVS/Confluence version checks remain unverified.
Unblock by approving the keychain prompt for the compatible Node or supplying Forge credentials through
the process environment; do not extract secrets from the keychain.

**Deployment status:** Forge app version 2.1.0 was deployed to Development and Production on
2026-12-22 and installed into the `scope-sentinel-lab` Bitbucket workspace. See `README.md` for the
deployment parity caveat: the deployed version confirms the v2.1.0 release only; subsequent local
changes in the checkout are not necessarily included.

## The production chain that now runs

```
on-code-pushed / on-merge
  validate payload                         src/forge/payload.ts
  fetch facts (PR, diffstat, sources)      src/forge/bitbucket.ts
  verify signed evidence                   src/forge/evidenceVerifier.ts
    read attestation from evidence branch  Bitbucket /src API (read:pullrequest:bitbucket)
    check subject binding (workspace/repo/PR/sourceSha)
    verify Ed25519 signature vs trusted key (src/forge/trustedEvidenceKeys.ts, KVS fallback)
    read revocation marker if present
  compile attested policy                  src/core/policy/compile.ts
    contract and rules from verified attestation
  analyse + verdicts                       src/core/pipeline.ts
  decide + persist + read back             src/core/decide.ts, src/forge/snapshotStore.ts
  respond { success, message }
```

The production merge-check path is **Bitbucket-only**: it reads PR facts from Bitbucket REST
(`read:pullrequest:bitbucket`, `read:repository:bitbucket`) and stores/reads its own state in KVS
(`storage:app`). It does **not** call Jira or Confluence inside the Forge runtime. The signed
attestation — produced externally by `scripts/signer.ts` from Jira/Confluence evidence — carries the
complete validated contract, rules, and source binding. Forge verifies the Ed25519 signature against
source-pinned public keys (`src/forge/trustedEvidenceKeys.ts`), then compiles the embedded policy
directly. No `requestJira`, `requestConfluence`, `read:jira-work`, or `read:page:confluence` scopes are
required.

The attested policy (`contract`, `rules`, `source`, digests) feeds `compile()` directly — the same
deterministic compiler used by the resolver path. Compile failures are policy errors, never skips.

Every read or verification failure blocks with a fixed message. Missing policy data is never a PASS:
an empty rule set, an unconfigured repository, an unproven transition, a missing or revoked approval,
a malformed ledger record and an HTTP failure all end in `success: false`.

`verifyPolicySource` still exists as a source-only helper and is used by approval/revocation
preconditions and tests. It is not the merge decision. `saveConfiguration` may save a mapping while
the ledger is absent or `INCOMPLETE`, because setup has to be possible before the first approval; the
saved mapping does not authorize a merge.

## Configuration that must exist

| Item | Where | Shape and requirements |
|---|---|---|
| **Governance mapping** | this app's KVS, `config.<sha256(wsUuid\|repoUuid)>` | `{ "issueKey": "GOV-7", "pageId": "524291" }`. Written through `saveConfiguration` (repository admin; source must verify) or seeded out-of-band. The merge path uses the same stored mapping. |
| **Approver allowlist** | this app's KVS, `approvers.<scopeHash>` | Schema 2 `{ schemaVersion: 2, accounts: string[], revision, updatedAt, updatedBy }`. Only this exact schema is read; a malformed or older-schema record authorizes nobody. At least one valid account id, at most 100, no duplicates. Required before approve or revoke. |
| **Approval ledger** | this app's KVS: `approval.<scopeHash>.<approvalId>`, `revoked.<scopeHash>.<approvalId>`, `active.<scopeHash>.<issueHash>` | Schema 2 records written only by `approveCurrentPolicy` / `revokeCurrentApproval`. Approval and revocation events are written `FAIL_IF_EXISTS`; the active pointer is written `OVERRIDE`. Do not hand-author these records. Old, malformed or mismatched records fail closed. |
| Jira issue property | issue `GOV-7`, property `scope-sentinel-contract` | A valid change contract, including `authorizedBy { accountId, at, transitionId, status, approvalContractVersion }`. `approvalContractVersion` must be a positive integer and must equal the contract's current `version`. |
| Jira status transition | the issue changelog | A real transition whose author is `authorizedBy.accountId`, whose `created` equals `authorizedBy.at`, and whose status item's `toString` equals `authorizedBy.status`. The claimed transition must be the latest change to the approved status, the issue's current status must equal the approved status, and no later status change may follow it. The changelog entry id is not a workflow transition id. |
| Confluence page property | page `524291`, property `scope-sentinel-rules` | `{ "rules": [ >= 1 rule ], "approvedStatus": "<the Jira status the approved transition reached>", "approval": { "approvedBy", "transitionId", "approvedAt", "approvalPropertyVersion" } }`. `approvedBy`, `transitionId`, `approvedAt` and the status must agree with the Jira contract and evidence. `approval.approvalPropertyVersion` must be a positive integer and must equal the property's actual `version.number` returned by Confluence. |
| Scopes granted by an admin | app installation | `read:pullrequest:bitbucket`, `read:repository:bitbucket`, `storage:app`. No `write`/`admin` scope is declared. The resolver page's Jira/Confluence reads (`validateConfiguration`, `getApprovalStatus`, `saveConfiguration`) are not in the manifest because they go through `forgePolicyTransport` through the adapter's transport injection point; they are not reachable from the merge-check path and require the corresponding scopes only if invoked live. |

The mapping is not a Bitbucket repository application property. It belongs in this app's own storage.
`transitionId` is a label, not the proof: the approval is proven by the changelog effect (this account
moved this issue to this status at this instant) plus the cross-system equality checks and the two
version pins. A claim whose id matches a changelog entry id is refused.

The **two approvals are different things**. The Confluence `approval` claim is a source-level
attestation that must line up with Jira and the current content. The resolver's `approveCurrentPolicy`
creates the content-addressed approval event and active pointer in KVS. Both are required: source
`READY` plus ledger `APPROVED`. Editing the contract, rules, page binding or either pinned version
after approval changes the policy digest or fails a binding, so the old ledger approval no longer
applies (`POLICY_CHANGED` or an earlier refusal). The exact content that was revoked cannot be
approved again; changed content can. The merge read does not consult the allowlist, so removing an
approver blocks their future approve/revoke calls but does not revoke an approval they already
recorded; revoke explicitly if that is the intent.

## Blockers, in order

1. **Forge deployment to live verification is blocked.** `forge login`, `forge register` and `forge
   deploy` have not been run through the macOS keychain in this session; with a compatible Node,
   keychain access hangs. v2.1.0 was deployed to Development and Production via a compatible Node
   binary and installed into `scope-sentinel-lab`, but end-to-end live verification (resolver context
   shape, effective-permission endpoint, KVS conditional writes, Confluence property versioning) has
   not been confirmed against a live Forge runtime. The app id
   (`ari:cloud:ecosystem::app/363faa04-3bbe-43de-8cc4-eb21dccfcac1`) is declared in `manifest.yml`.
2. **Scopes declared are three, not five.** `manifest.yml` declares only
   `read:pullrequest:bitbucket`, `read:repository:bitbucket`, `storage:app`. `read:jira-work` and
   `read:page:confluence` were removed because the Forge merge-check runtime no longer calls Jira or
   Confluence. `test/manifest.test.ts` pins the three-scope declaration. The resolver page
   (`validateConfiguration`, `getApprovalStatus`, `saveConfiguration`) still uses `forgePolicyTransport`
   to read Jira/Confluence evidence — those calls are made through the Bitbucket adapter's transport
   abstraction and require the corresponding scopes if invoked live; they are not reachable from the
   merge-check path.
3. **The Confluence v2 property endpoint is unverified live.** `GET /wiki/api/v2/pages/{id}/properties`
   with `key=`, `limit=` and a `_links.next` cursor is assumed to return
   `results[].{key,value,version.number}`. The property's own version is used, not the page version. A
   wrong shape fails closed and blocks every merge.
4. **The approval claim is stored inside the property whose version it must name.** Because
   `approval.approvalPropertyVersion` must equal the actual `version.number` of the same
   `scope-sentinel-rules` property, the write that records an approval must set the claim to the
   version that write will produce (ordinarily the current version + 1). Whether Confluence increments
   the property version exactly once for this write, and whether the returned `version.number` is
   1-based as assumed, is unverified live. If it differs, every merge blocks until the claim is
   rewritten. This is a usability and setup risk in the source design, not a security relaxation.
5. **Old governance records must be migrated.** Existing data without `approval.approvalPropertyVersion`
   or `authorizedBy.approvalContractVersion` now blocks. There is no default and none should be added.
   Any existing approval claim must be rewritten with the new fields and then re-approved in the
   ledger. A schema 1 allowlist is malformed under schema 2 and authorizes nobody; it must be removed
   and re-initialized (see below). Existing ledger records of an unsupported schema are refused, with
   no automatic migration.
6. **Setup is now possible from Overview, but not fully self-service.** The Initial setup panel can
   save the first mapping (only when validation shows `source.state = READY`), add one approver, and,
   only after `addApprover` reports `INCOMPLETE` at stage `approvers`, initialize an absent allowlist
   with that account behind an explicit confirmation. It does not approve; the first approval is still
   an allowlisted approver's action on the Approval Ledger. It cannot re-point a saved mapping, read
   the allowlist, remove an approver, or recover a malformed/schema-1 allowlist; those remain
   backend/out-of-band operations, and a malformed list still denies all approval authority until its
   KVS key is deleted out-of-band. Initial setup needs the same effective-admin checks as the backend
   mutations (U34/U35), so a failed check makes setup unavailable rather than permissive.
7. **The admin page has never rendered or made its permission call in Forge.** Two live assumptions
   remain: the resolver context must carry `workspaceId` and `extension.repository.uuid` in the forms
   `parseAdminContext` requires (U34), and Bitbucket's effective-permission endpoint must report the
   caller's effective repository permission, including an implicit workspace-administrator right,
   under `read:repository:bitbucket` (U35). The endpoint is
   `GET /2.0/user/workspaces/{ws}/permissions/repositories?pagelen=100&page=N`. It is used for mapping
   save, allowlist administration and read authorization (effective admin or allowlist membership).
   If the assumptions are false, those operations fail closed and the page cannot be used to
   configure or read repository governance.
8. **Approval and revocation are not serialized and are not a general concurrency protocol.** KVS
   offers per-key `FAIL_IF_EXISTS` / `OVERRIDE` and all-or-nothing plain-key transactions, but
   transaction conditions apply only to Custom Entity Store records (not configured here), so there
   is no conditional transaction or plain-key CAS. Event, marker and pointer writes can be
   interrupted; retries and repair paths handle known partial states,
   but there is no claim of atomic multi-key transition or lost-update prevention. Allowlist updates
   use authorize → `OVERRIDE` → readback; two administrators can both read revision N, both write
   N+1 and both read back their own write, silently losing one change. Readback is best-effort
   detection and can misattribute. Revocation precedence is enforced when records are consistent;
   storage faults can still leave a state that needs repair or fails closed. See
   `docs/M5-SECURITY-REVIEW.md` T10/T11.
9. **`storage:app` quota and ledger growth are unmeasured live.** A 500-file violating PR is roughly
   369 write + 369 read units of a documented 4000/minute, per publication. Approval events and
   revocation markers are immutable and are never garbage-collected by this app; the active pointer is
   overwritten. Whether the budget is per app or per installation, and how much ledger history
   accumulates under real use, is unverified (U28).
10. **`typescript` is ~23 MB.** If the Forge bundler cannot ship it, the analyser needs a remote
    backend. Largest open technical risk; unmeasured.
11. **Value-size serialisation (U29) is locally bounded, not platform-confirmed.** The 160 KiB budget
    is measured in worst-case escaped bytes (ledger M39/M40), so no JSON escaping can push a value over
    240 KiB — but whether the platform counts bytes the same way is untested.

## The live-validation checklist

Run in this order; each step is a gate, and a failure stops the run.

1. Confirm the manifest's app id belongs to the intended account/workspace. If it does not, register
   the app and reconcile the manifest; `npm run validate` must still pass. No deploy has validated the
   current manifest.
2. `forge deploy` to a development environment; confirm the bundle size, that `typescript` ships, and
   that the Custom UI resource at `static/scope-sentinel-ui/build` is served.
3. Install into a test workspace; grant exactly the three scopes. Confirm no `write`/`admin` scope is
   requested at consent time.
4. Create governance records the new code accepts:
   - Jira issue and a contract with `authorizedBy.approvalContractVersion` equal to its `version`;
   - a real status transition to the approved status, performed by the named account at the claimed
     instant, with no later status change after it;
   - a Confluence page property with at least one rule, `approvedStatus`, and `approval` containing
     `approvedBy`, `transitionId`, `approvedAt` and `approvalPropertyVersion` equal to the property
     version the write produced. Confirm the actual `version.number` returned after the write matches
     the claim before proceeding.
5. Bootstrap the mapping and allowlist from Overview's **Initial setup** as an effective repository
   administrator. This exercises the admin authorization and effective-permission path (U34/U35).
   - No mapping: enter the issue key and page ID, **Validate mapping**, then **Save mapping**. Save
     must stay disabled until validation matches the trimmed inputs and reports `source.state = READY`.
     Confirm a saved mapping is read-only in the panel and that no approve call is made.
   - Mapping present, approval `INCOMPLETE`: **Add approver** for a valid account. If the backend
     returns `INCOMPLETE` at stage `approvers`, confirm the separate **Initialize first approver**
     dialog and check the resulting state. Never treat `READY` on an allowlist write as approval.
   - Record whether a read-only collaborator is denied before any sensitive read, whether a
     workspace-only administrator is accepted or denied by the effective-permission response, and
     whether a non-admin allowlisted approver sees the saved mapping/status without approval ids,
     references, account ids or raw errors. Capture raw context keys, the `workspaceId` form and the
     permission response pages; this settles U34/U35. A non-admin approver attempting to validate an
     arbitrary target must be denied without Jira/Confluence calls.
   - A malformed/schema-1 allowlist cannot be recovered in the page. Delete the old KVS key
     out-of-band first, then initialize from Initial setup; record that this recovery step bypassed
     in-app checks. Hand-seeding the mapping instead leaves the admin authorization cases unverified.
   - After the mapping exists, open the page and **Verify**. It must report source readiness without
     treating that as a ledger approval.
6. Confirm the page is in `FORGE_HOSTED` mode (not `LOCAL_DEMO`), open **Approval Ledger**, and
   approve the current policy as an allowlisted approver. Confirm:
   - the merge path reports a pass only when the policy digest is approved in the ledger;
   - before this approval, a source `READY` repository still blocks merges;
   - Approve is idempotent for the same content: the state stays APPROVED and no second event is
     created (a non-admin approver's response is minimized, so confirm through the state and, if
     available, the event count rather than an approval id in the response);
   - revoking makes the merge block with `REVOKED`, and the same unchanged content cannot be approved
     again until the policy digest changes;
   - approving after a content change creates a new approval and does not reuse the old one.
7. Open a PR that violates a rule → expect a **block** with a policy-violation message, plus a stored
   evidence manifest. Confirm the block is on the `on-merge` invocation.
8. Open a compliant PR with a current approval → expect a **pass**. Then change the contract, rules,
   page or property version and merge again; expect a block, not a stale approval.
9. Adversarial checks, each must block:
   - clear the mapping (expect "no governance mapping is configured");
   - point the mapping at an issue/page that do not belong to the approval or repository;
   - point `approvedStatus` at a status the transition did not reach;
   - set `approvedBy` to a Bitbucket participant UUID;
   - set `authorizedBy.transitionId` to a changelog entry id;
   - edit the page property after approval without updating the claim → property-version mismatch;
   - use an unsupported ledger record, a pointer without an event, an event without a pointer, or a
     revocation marker whose approval id or content does not match;
   - revoke, then restore an old APPROVED pointer → revocation must still win or the state must be
     `INVALID`/`REVOKED`, never a pass.
10. Record, in the ledger, which blockers above the run actually resolved. Nothing in this document is
    replaced by "tests pass".

Do not run concurrent allowlist updates as proof of correctness. They can lose one update by design
of the platform's per-key writes; that is an accepted limitation, not a feature to validate as safe.

## What the tests do and do not prove

- `test/policySource.test.ts`, `test/provenance.test.ts`, `test/configRegistry.test.ts` and the
  "wired chain" block in `test/pipeline.test.ts` drive the real read, verification, compile, analyse,
  decide and storage code with fixtures for the network transport, KVS store and clock.
- `test/approvalLedger.test.ts`, `test/approvalFlow.test.ts` and `test/productionMerge.test.ts` cover
  the digest bindings, schema parsing, revocation precedence, partial/repair states, idempotent
  retries, mapping issue/page isolation, allowlist authorization and the production merge path
  requiring a ledger approval.
- `test/adminService.test.ts`, `test/adminPage.test.ts`, `test/adminAuthorization.test.ts` and
  `test/approvalFlow.test.ts` cover the admin decisions: effective-admin or allowlist-member reads,
  no Jira/Confluence or sensitive-storage read before authorization, minimized non-admin approver
  views (reads and approve/revoke responses), saved-mapping-only validation for non-admin approvers,
  source-gated save, allowlist validation, no final-approver removal, and membership-only approval.
  Live effective-permission calls remain unverified (U34/U35).
- `test/frontendBuild.test.ts`, `test/frontendGovernance.test.ts` and `test/frontendRouting.test.ts`
  cover build artefacts, routing, UI-model logic and the Initial setup gating/save/approver helpers.
  They do **not** render the page or the Initial setup component in a Forge iframe or exercise its
  bridge calls end to end.
- The tests prove refusal behaviour: unconfigured repository → block, missing property → block,
  unproven transition → block, wrong target status → block, changelog id as transition id → block,
  Bitbucket UUID as approver → block, zero rules → block, HTTP failure → block, source READY without
  ledger approval → block, missing/malformed/revoked approval → block, wrong policy binding → block.
- They do **not** prove the live URL paths, response shapes, Confluence version increments, Forge
  context fields, effective-permission semantics, scopes, KVS quota/atomicity, bundling, the Custom UI
  rendering, or latency. Those are the blockers above.

Keeping the two apart is deliberate: a fixture that happens to match the code is not evidence the code
matches Atlassian. Any test that would contact Atlassian belongs in its own file, run only against a
real installation, and does not exist yet.
