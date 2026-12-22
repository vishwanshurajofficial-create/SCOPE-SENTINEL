# SCOPE-SENTINEL

A Bitbucket Forge app that evaluates signed governance evidence for a pull request at merge
time. Whether a failed custom check prevents merging depends on the Bitbucket plan and repository
configuration.

The enforcement point is the `bitbucket:mergeCheck` module. It evaluates
whether the pull request has complete, current governance evidence for
the exact source revision and whether that evidence has a valid approval
record. Verification fails closed when evidence is missing or invalid.

Whether a failed custom check actually prevents merging depends on the
Bitbucket workspace plan and repository configuration. Do not treat a
passing or failing check as a guaranteed merge blocker without verifying
the enforcement configuration.

## Status

| Milestone | State |
|---|---|
| M0 — manifest, merge-check wiring | done, local only |
| M1 — ADR policy contracts, deterministic compiler | done, tested |
| M2 — Jira change contracts, import analysis | done, tested |
| M3 — evidence snapshots, decision engine | done, tested |
| M4 — Forge adapter, end-to-end pipeline, chunked storage | implemented; v2.1.0 deployed and installed; current checkout parity must be verified |
| M5 — repository governance page, approvals, allowlist, revocation | implemented in current checkout; live UI and deployment parity unverified; waivers not implemented |

**Deployment status:** Forge app version 2.1.0 was deployed and
installed in Development and Production on 2026-12-22. This confirms
that release only. It does not establish that every subsequent local
change in this checkout is included in the deployed version.
Deployment parity and live end-to-end behavior must be verified
separately. See `docs/verification-deployment.md` and `docs/gate-log.md`.

**Evidence acquisition and verification are separate components.**

The operator-run local signer (`scripts/signer.ts`) retrieves Jira issue
data and Confluence page properties using credentials supplied through
environment variables. It validates the change contract and approval
inputs, then creates an Ed25519-signed attestation.

The Forge merge-check runtime does not declare Jira or Confluence
permissions. Its manifest declares Bitbucket pull-request reads,
repository reads and Forge app storage. It verifies signed evidence
against source-pinned public keys in
`src/forge/trustedEvidenceKeys.ts`, checks repository, pull-request and
source-revision bindings, and evaluates expiry, revocation and the
application approval ledger.

The approver allowlist is checked when an approval or revocation is
requested. Merge-time evaluation uses the verified ledger state; removing
an approver later does not retroactively invalidate an existing valid
ledger approval.

Missing, malformed, untrusted, expired or revoked evidence must fail
verification. The signing private key is stored outside the repository
at `~/.scope-sentinel/signing-key.json`. Evidence stored on a Git branch
is not immutable against repository administrators.

The presence of API retrieval code and a successful Forge deployment do
not, by themselves, prove a successful end-to-end live integration.
Live Jira, Confluence, Bitbucket and Forge behavior must be described
only to the extent supported by recorded tests.

Local gate results are recorded in `docs/gate-log.md`; `npm run check` runs typecheck, tests and
manifest validation. This README does not freeze a test count.

## How it decides

Evidence acquisition and merge-time verification are separate stages.

The operator-run local signer retrieves Jira issue data and Confluence
page properties, validates the change contract and approval inputs,
and produces an Ed25519-signed attestation. It stops when required
evidence cannot be retrieved or validated.

The Forge merge-check runtime uses its declared Bitbucket permissions
and Forge app storage. It does not directly query Jira or Confluence.
It validates the Bitbucket pull-request context, loads governance
configuration and approval-ledger state, and verifies signed evidence
against source-pinned public keys.

The settings-page resolvers (`validateConfiguration`, `saveConfiguration`,
`getApprovalStatus`, `approveCurrentPolicy`, `revokeCurrentApproval`)
default to `forgePolicyTransport` in `src/forge/policySource.ts`, which
calls `requestJira` and `requestConfluence` from `@forge/api`. Those
calls require `read:jira-work` and `read:page:confluence` scopes — neither
is declared in `manifest.yml`. The resolver operations are therefore not
functional against live Jira/Confluence with the current three-scope
manifest. Only `getConfiguration` (reads only the saved mapping from KVS)
and `initializeApprovers`, `addApprover`, `removeApprover` (KVS-only)
avoid `forgePolicyTransport`.

The merge decision pipeline is:

```text
Operator-run local signer
        |
        v
  retrieve Jira and Confluence evidence
        |
        v
  validate contract and approval inputs
        |
        v
  create Ed25519-signed attestation
        |
        v
  publish signed evidence
        |
        v
Bitbucket Forge merge check
        |
        v
  validate event and fetch PR, diffstat and source revision
        |
        v
  load governance policy and approval ledger from app storage
        |
        v
  verify signed evidence, trust and revision bindings
        |
        v
  analyze: Verdict[] -> deriveDecision -> EvidenceSnapshot
        |
        v
  publish: verdict chunks -> read back and verify
            -> manifest -> read back
        |
        v
  decideMerge(snapshot as read back, live policies)
            pure function: no I/O, no clock
        |
        v
  { success: boolean, message }
```

The policy and ledger reads are not optional. `readPolicy` and
`verifyPolicyWithLedger` fail closed when required policy mappings,
storage records, signed evidence or approval records are missing,
malformed or inconsistent.

The approver allowlist is checked when an approval or revocation is
requested. It is not re-read as a merge-time prerequisite. Merge-time
verification evaluates the approval ledger, active pointer and
revocation state.

`src/core/**` imports no `@forge/*`, network client or filesystem module.
This architectural boundary is enforced by
`test/architecture.test.ts`, which includes a negative control.

`decideMerge` operates on already-retrieved and verified inputs. A
failed decision returns a failure response. Whether that response
actually prevents merging depends on the Bitbucket workspace plan
and repository enforcement configuration.

Ways a caller might hope to pass without evidence, and what stops each:

| Attempt | Outcome |
|---|---|
| a well-formed payload | validation only produces an address; nothing is decided |
| a successfully fetched PR | facts without a compiled policy are `INCOMPLETE` |
| an empty policy list | reported as a policy error; blocks |
| a forged evidence storage row | the verifier recomputes `inputsHash` from live policy and compares it with the snapshot; a mismatch blocks. The hash is a consistency binding, not a secret |
| a Jira/Confluence approval claim but no app approval | source may be READY, but the ledger is absent or not current (`INCOMPLETE`/`POLICY_CHANGED`); merge blocks |
| an approval for older content, or a revoked approval | policy digest mismatch → `POLICY_CHANGED`; revocation marker → `REVOKED`; both block |
| a malformed approval, revocation or pointer record | strict schema/consistency check fails → `INVALID`; no source-only fallback |

Reasons a merge is blocked: no evidence, storage failure, malformed row, wrong PR or repo, stale
revision, tampered evidence, policy changed since analysis, analyser version changed, incomplete
analysis, non-PASS decision, missing or unreadable approval ledger, missing approval, revoked
approval, malformed or mismatched approval records. Detail in `docs/M3-ARCHITECTURE.md` and
`docs/M5-SECURITY-REVIEW.md`.

## Approval ledger

A policy approval is recorded in this app's KVS, separate from the Jira/Confluence approval claim.
The source claim is evidence that the policy content was authorised in the source systems; it is not
the application approval that the merge checks for.

- **Schema v2 records.** Approval events are content-addressed records written using `FAIL_IF_EXISTS`; revocation markers are separate content-addressed records written using the same create-only operation. This is application-level write-once behavior requested by the code, not WORM storage or protection against privileged app-storage writers. The active pointer uses `OVERRIDE`, is mutable and is not authoritative by itself. Verification loads the event and marker and validates them against the current source. Key shapes are `approval.<scopeHash>.<approvalId>`, `revoked.<scopeHash>.<approvalId>` and `active.<scopeHash>.<issueHash>`, with the allowlist at `approvers.<scopeHash>`.

- **What the digest binds.** The approval/revocation/operation ids and pointer revisions are derived
  deterministically from the content and identity, not random request ids. The policy digest binds
  the installation, workspace, repository and issue; the contract content and `contract.version`;
  `authorizedBy.approvalContractVersion`; the verification claim and approved status; the Confluence
  page id, property key, property id and the **actual** Confluence property version; the claim's
  pinned `approval.approvalPropertyVersion`; and the rules. Changing any of those after approval
  changes the expected digest, so the old approval is `POLICY_CHANGED`.
- **Versions are claims, not proof.** `contract.version`, `authorizedBy.approvalContractVersion` and
  `approval.approvalPropertyVersion` live in mutable Jira/Confluence content. Verification re-reads
  the source, requires the contract versions to agree and requires the claim's pinned version to
  equal the actual property version. The Confluence property version is distinct from the Jira
  contract version; both are bound.
- **Revocation is authoritative and content-addressed.** A valid revocation marker wins over a
  stale APPROVED pointer and blocks the merge. The marker is bound to the approval id and that
  content's digests. **The exact revoked content cannot be approved again**; approval requires a
  changed policy digest (changed content). An APPROVED pointer without an event, or a REVOKED pointer
  without a valid marker, is `INVALID`. A missing pointer with an event but no marker is a repairable
  `INCOMPLETE`; retrying the operation completes it.
- **Setup is separate from approval.** `getConfiguration` is a cheap mapping read and returns
  `CONFIGURED` without verification. `validateConfiguration` and `getApprovalStatus` perform the full
  source-plus-ledger check; `getApprovalStatus` re-reads live source and ledger on every call. Saving
  a mapping requires the source to be READY, but is allowed before an approval exists so the first
  approval can be bound to it; the result is `INCOMPLETE` and merges remain blocked. Overall `READY`
  requires source READY plus a verified current approval. The source-only verification helper is not
  used by merge.
- **Who may act.** The governance page's Approve and Revoke controls require the account to be an
  allowlisted approver; membership is re-checked before the commit. Managing the allowlist and saving
  a mapping require effective repository `admin` permission. The read-only operations
  (`getConfiguration`, `getApprovalStatus`, and validating the saved mapping) require effective
  repository admin or current allowlist membership; they authorize before reading sensitive storage
  or Jira/Confluence, and non-admin approvers see a minimized view without approval ids, digests,
  account ids or raw verification errors. Arbitrary-target validation is admin-only. The Custom UI
  shows a bounded Initial setup panel on Overview: it can save the first mapping (source must be
  READY), add one approver, and initialize an absent allowlist with that one account after an explicit
  confirmation and only when the backend reports the list absent. It never approves, never reads the
  allowlist back, and cannot re-point a saved mapping or remove an approver; those remain backend-only
  operations. Removing an account from the allowlist stops its future approve/revoke calls, but it
  does not revoke an approval that account already recorded: the merge read verifies the ledger and
  does not consult the allowlist. Revoke explicitly with a current allowlisted approver.
- **Allowlist schema v2.** The list carries `schemaVersion: 2`, `accounts`, `revision`, `updatedAt`
  and `updatedBy`. Account ids are bounded opaque ids (not names, e-mails or free text), duplicates
  are refused, and the final approver cannot be removed. A v1 allowlist or v1 approval/revocation
  record is rejected, not migrated: the malformed allowlist key must first be deleted out-of-band
  (`initializeApprovers` refuses to overwrite an unreadable list), then a schema-2 allowlist
  initialized and current content re-approved.
- **What KVS does not give us here.** `@forge/kvs` 2.1.2 provides per-key `FAIL_IF_EXISTS` and
  `OVERRIDE` and has all-or-nothing multi-key transactions, but transaction conditions apply only to
  Custom Entity Store records (not configured here). It therefore offers no conditional transaction or
  compare-and-set across the plain keys used by the ledger. Approval event, revocation marker and
  pointer are separate writes; a partial state is explicit (`INCOMPLETE`/`CONFLICT`/`INVALID`) and
  repaired by retry, never reported as success. Approval/revocation idempotence and retry handling are
  not general concurrency protection; concurrent transitions are not serialized. Allowlist updates
  are an authorize → `OVERRIDE` → readback sequence, not a CAS: two admins can both read revision N,
  both write N+1, and both read back their own write, silently losing one change. Readback is
  best-effort detection and can misattribute. Authorization is re-checked at commit boundaries and a
  residual race remains. This is not WORM storage and not tamper-proof: a party with app-storage
  write access can rewrite a self-consistent ledger. The hashes detect inconsistent edits and
  content changes; they are not signatures. See `docs/M5-SECURITY-REVIEW.md`.

## Evidence storage

A snapshot for a 500-file PR with widespread violations serialises to **3.76 MB**; the documented
single-value KVS limit is **240 KiB**. Evidence is therefore two tiers:

- a bounded manifest (~1.2–2.7 KB at every PR size) carrying the decision, completeness, provenance,
  per-rule aggregates and the evidence root hash
- the verdicts verbatim, chunked at ≤160 KiB and stored under content-addressed keys

Publication is chunks first, manifest last, then a full read-back that re-hashes every chunk and
reproduces the snapshot id. Orphaned chunks point at nothing and cannot be read as evidence. There is
**no cross-key atomicity and no immutability** for evidence either — see `docs/M4-ADAPTER.md` §5.
The approval ledger has its own KVS limits, stated above.

## Layout

```
manifest.yml                       module + scopes + runtime
src/core/                          pure decision logic (no platform imports)
  analyze/imports.ts               TS AST -> import specifiers, or "cannot tell"
  contract/                        Jira change contract, path scope, provenance
  evidence/snapshot.ts             canonical snapshot + deterministic id
  evidence/manifest.ts             chunking, manifest, verified reconstruction
  policy/                          rule schema, compiler, evaluator
  pipeline.ts                      facts + policy -> verdicts -> snapshot
  findings.ts                      verdicts -> the reviewer-facing report
  decide.ts                        the only allow/block decision point
src/forge/mergeCheck.ts            platform entry point: validate, fetch, analyze, persist, decide
src/forge/payload.ts               payload validation (pure, testable outside Forge)
src/forge/bitbucket.ts             REST facts client: budgets, timeouts, per-file source reads
src/forge/configRegistry.ts        mapping, schema versions, KVS key shapes
src/forge/policySource.ts          real reads + source verification; production read is ledger-required
src/forge/approvalLedger.ts        schema v2 records, digests, deterministic ids, ledger resolution
src/forge/approverAllowlist.ts     allowlist schema 2 and account-id validation
src/forge/adminService.ts          readiness, mapping save, allowlist, approve/revoke
src/forge/resolver.ts              nine resolver operations (the settings-page backend)
src/forge/snapshotStore.ts         the only evidence storage boundary: chunk, publish, read back, verify
static/scope-sentinel-ui/          Custom UI (Vite/React): Overview + Approval Ledger
src/frontend/index.jsx             legacy UI Kit page, not referenced by manifest.yml
test/                              node:test, no framework
scripts/validate-manifest.mjs      offline schema validation + negative control
scripts/bench-pipeline.mjs         per-stage timing with fixtures (not a Forge measurement)
docs/                              architecture, security reviews, deployment, ledger, gate log
```

The `bitbucket:repoSettingsMenuPage` module serves the Custom UI (`resource: scope-sentinel-ui`,
build under `static/scope-sentinel-ui/build`) and routes to the `ss-settings-resolver` function. The
resolver operations are `getConfiguration`, `validateConfiguration`, `saveConfiguration`,
`getApprovalStatus`, `initializeApprovers`, `addApprover`, `removeApprover`,
`approveCurrentPolicy` and `revokeCurrentApproval`. No webtrigger exists.

## Commands

```
npm run check        # typecheck + tests + manifest validation
npm run typecheck
npm test
npm run validate     # offline manifest schema check
node scripts/bench-pipeline.mjs 20
```

UI builds run from `static/scope-sentinel-ui` (`npm run build` / `npm run build:forge`).

## Honest limitations

- **Deployed, not integration-tested.** v2.1.0 is deployed to Development and Production and installed in
  `scope-sentinel-lab`, but end-to-end live verification (resolver context shape, effective-permission
  endpoint, KVS conditional writes, Confluence property versioning) has not been confirmed against a live
  Forge runtime. See `docs/verification-deployment.md`.
- **The policy and ledger reads are real code, unverified live.** `forgePolicySource` reads the
  governance records, Jira changelog, Confluence property and app ledger through `@forge/api` and
  `@forge/kvs`. Fixture-based tests drive that code, but no live Atlassian or KVS read has been
  performed. The deployment blockers are in `docs/verification-deployment.md`.
- **The Custom UI has never rendered inside Forge.** The Overview and Approval Ledger consume resolver
  data in `FORGE_HOSTED`; `LOCAL_DEMO` data is labelled sample data and never calls a resolver. The
  bundle has not been loaded by a live Forge iframe, so the context shape, resolver invocation,
  permissions and rendering are unverified end to end.
- **Setup is bounded; management is not.** Overview's Initial setup panel can save a first mapping,
  add one approver, and initialize an absent allowlist with that account after explicit
  confirmation. Repository Governance and Approvers are still explicit unavailable screens; there is
  no saved-mapping editor, no allowlist view, no approver removal, and no in-app recovery of a
  malformed list. Legacy `src/frontend/index.jsx` (UI Kit) remains in the tree but is not wired by
  the manifest.
- **Repository administration is checked through Bitbucket's effective-permission API, not proven
  live.** `forgeAuthorizer` calls
  `/2.0/user/workspaces/{workspace}/permissions/repositories` as the caller, walks every page, matches
  the exact repository UUID, and accepts only `permission: "admin"`; anything else, or an unreadable
  answer, refuses the write. The endpoint and its `read:repository:bitbucket` scope are documented, but
  whether it reports a workspace administrator whose right is only implicit is unobserved (ledger
  U35). Adding an allowlist entry does not prove the account exists or is a person.
- **Approval transitions are not atomic across KVS keys and are not serialized.** KVS offers per-key
  `FAIL_IF_EXISTS` and `OVERRIDE` only. A partial approval/revocation is explicit and retry-repairable,
  and revocation takes precedence, but a crash can leave a record needing repair. Concurrent
  approvals/revocations rely on validation and precedence, not locks; no general concurrency guarantee
  is claimed. Allowlist writes use readback as best-effort detection of a later overwrite or storage
  fault, not a CAS; readback can misattribute, and concurrent admin updates can silently lose one
  change. The ledger is not WORM or tamper-proof (see "Approval
  ledger").
- **Schema v1 approvals and allowlists are rejected; nothing migrates them.** Operators must delete
  the malformed allowlist key out-of-band before initializing a schema-2 list, then re-approve
  current content. The exact revoked content cannot be re-approved; change the content to get a new
  policy digest.
- **No separation-of-duties rule.** A repository admin who is also an allowlisted approver can
  approve their own content, and can change the allowlist to permit it. Deployments needing
  two-person approval must implement that through their allowlist and process.
- **A large PR costs one request per changed file.** 200 files = 202 requests, and whether that fits
  one invocation is unmeasured. The adapter blocks on its own budget rather than risk a partial read.
- **`typescript` is 23 MB.** If the Forge bundler cannot ship it, the analyser needs a remote backend.
  This is the largest open technical risk.
- **Analysis covers changed files only.** A violation reachable through an unchanged barrel file is
  not seen. Tier B rules exist for exactly this and never block.
- **A forged evidence row with a recomputed id verifies.** The id detects inconsistent edits only;
  KVS has no immutability and last write wins. Evidence storage and the approval ledger both trust
  the app-storage partition.
- **`authorizedBy.transitionId` is verified** against the Jira changelog
  (`src/core/contract/provenance.ts`): the transition must exist, be performed by the claimed account,
  have changed the issue status, and carry the claimed instant. A Bitbucket approval is still not a
  Jira contract authorisation and is never read as one.

## Reading order

1. `docs/M3-ARCHITECTURE.md` — how a decision is made, and why each check is where it is
2. `docs/M3-SECURITY-REVIEW.md` — defects found by adversarial testing, with reproductions
3. `docs/M4-ADAPTER.md` — the adapter, the pipeline, and the storage protocol
4. `docs/M5-ADMIN-EXPERIENCE.md` — what the Custom UI actually exposes
5. `docs/M5-SECURITY-REVIEW.md` — the approval ledger, authorization and remaining KVS limits
6. `docs/verification-deployment.md` — deployment blockers and the live-validation checklist
7. `docs/verification-ledger.md` — every claim labelled VERIFIED / MEASURED / UNKNOWN
8. `docs/gate-log.md` — raw command output per milestone, including what was blocked and why
