# M5 — Admin experience

This document describes the governance page that exists in this tree: a **Custom UI** loaded from
`static/scope-sentinel-ui/build`, not the older UI Kit prototype. The legacy `src/frontend/index.jsx`
file remains in the repository but is not referenced by `manifest.yml`.

The page shows governance state, bootstraps an initial policy mapping and first approver from
Overview, and lets an allowlisted approver approve or revoke the current policy from the Approval
Ledger screen. It is not a general repository-governance console: a saved mapping cannot be
re-pointed, and the approver list cannot be viewed, extended from this page after setup, or have
members removed here.

## Module and runtime

`manifest.yml` declares:

- `bitbucket:repoSettingsMenuPage` key `scope-sentinel-settings`, title **Governance**, function
  `ss-settings-resolver`;
- function handler `forge/resolver.resolver` in `src/forge/resolver.ts`;
- resource `scope-sentinel-ui` served from `static/scope-sentinel-ui/build`;
- app runtime `nodejs22.x`, and the app id present in the manifest.

The resolver has **nine** operations. Every operation derives the repository from the Forge
invocation context; no payload can select another workspace or repository. No webtrigger exists.

The page has not been verified inside a live Forge iframe through a full end-to-end test, but v2.1.0
has been deployed to both Development and Production environments and installed into the
`scope-sentinel-lab` Bitbucket workspace. The build is produced locally for both the `local` and `forge`
targets. See `docs/verification-deployment.md`.

## Runtime modes

The mode is resolved once by `static/scope-sentinel-ui/src/bridge.ts` from the explicit Vite build
target and, for a `forge` build, `view.getContext()`. `invoke()` success is never used as proof of
the environment.

| Mode | How it is reached | Data and actions |
|---|---|---|
| `LOCAL_DEMO` | Vite dev, or a `local` build | Sample governance data only. Never invokes a resolver. Approve/Revoke only produce a simulated, clearly labelled outcome. |
| `FORGE_HOSTED` | `forge` build, `view.getContext()` succeeds, and `moduleKey` is `scope-sentinel-settings` | Live resolver data only. Approve/Revoke call the backend. |
| `HOST_UNAVAILABLE` | `forge` build but context resolution fails, is malformed, or has a different module key | No backend data and no sample data. Backend tools and privileged actions are disabled. |
| `UNKNOWN` | No explicit build target | Fail-closed. No backend calls, no sample data, no privileged actions. |

Sample data is never substituted for a failed backend read. The mode is labelled in the top bar
(`LOCAL_DEMO · SAMPLE`, `FORGE_HOSTED · LIVE`, `HOST_UNAVAILABLE`, `UNKNOWN · FAIL-CLOSED`).

`src/frontend/index.jsx` (UI Kit) is unreferenced by the manifest. The nine resolver operations are
the only backend surface of the Custom UI.

## Navigation

Seven destinations are in the left rail, in this order:

1. Overview (`#/command-center`)
2. Repository Governance (`#/unavailable/repository-governance`)
3. Policies & ADRs (`#/unavailable/policies-adrs`)
4. Approvers (`#/unavailable/approvers`)
5. Approval Ledger (`#/approval-ledger`)
6. Pull Requests (`#/unavailable/pull-requests`)
7. Evidence & Audit (`#/unavailable/evidence-audit`)

Only **Overview** and **Approval Ledger** are supported screens. The other five render the explicit
Unavailable screen, which makes no backend calls and shows no sample records. Unknown or malformed
hashes fall back to Overview. Legacy hashes without the slash (`#command-center`,
`#approval-ledger`) are still accepted.

Routing, labels and mode metadata are pure modules (`routing.ts`, `modeMeta.ts`) covered by
`test/frontendRouting.test.ts`.

## Overview

Overview is the default screen. In `FORGE_HOSTED` it loads two resolver results in parallel:

- `getConfiguration()` — a mapping-only read. It returns `NOT_CONFIGURED` or `CONFIGURED` and does
  **not** read Jira or Confluence. "Configured" does not mean "verified" or "approved".
- `getApprovalStatus()` — the full source-plus-ledger verification. The backend re-reads the current
  contract, changelog provenance, Confluence approval claim and property version, and the approval
  event, revocation marker and active pointer. It reports the verified state, not a cached status.

The screen shows separate **Policy Readiness** and **Approval Verification** cards, the mapping
identifiers, policy summary fields the backend provides, approval summary fields, and the last read
state. Those two cards come from the two calls above. The Initial setup panel reads the backend's
`Readiness.source` state only to decide whether Save may be enabled; it does not compute or
recompute a digest.

**Refresh** repeats both reads. **Verify** first re-reads the saved mapping with `getConfiguration()`;
if a mapping target exists it calls `validateConfiguration({issueKey, pageId})`, which performs the
full source-plus-ledger check without saving or approving anything. If no mapping is saved it says
verification was skipped. Verification does not mutate governance state.

Loading errors are shown as errors, not replaced by sample values. In `LOCAL_DEMO` the cards are
explicitly sample values and the Refresh/Verify controls are disabled. In `HOST_UNAVAILABLE` and
`UNKNOWN` no backend reads are attempted.

The resolver response is authoritative. The UI copy states that `getApprovalStatus` re-verifies
the current source and ledger on each call and that neither readiness nor approval is an enforcement
or merge decision.

## Initial setup

Overview mounts a bounded **Initial setup** panel only in `FORGE_HOSTED` after both reads have
loaded without a read error, and only for these two states:

- **Mapping** — no mapping is saved. The administrator enters a Jira issue key and Confluence page
  ID, runs **Validate mapping**, and may **Save mapping** only when the validated target still
  matches the trimmed inputs and `readiness.source.state` is `READY`. The top-level state may still
  be `INCOMPLETE` while approval is pending. Saving does not approve anything, and a saved mapping
  is shown read-only (no re-point or re-save control).
- **Finish** — a mapping exists and `getApprovalStatus()` reports `INCOMPLETE`. The panel can call
  `addApprover` for one account (prefilled from the Forge context, editable). A separate
  **Initialize first approver** action is offered only after `addApprover` returns `INCOMPLETE` at
  stage `approvers` for the account still in the field. It requires explicit confirmation in a
  dialog, states that it will call `initializeApprovers` with exactly that one account, and is never
  sent automatically. If another administrator initialized the list meanwhile, initialization
  replaces that list; the UI has no allowlist read and cannot detect this.
- **Not initial setup** — `APPROVED`, `REVOKED`, `POLICY_CHANGED`, `INVALID` and `READY` hide the
  panel; those states belong to the Approval Ledger. The panel never calls approve or revoke.

After a successful mapping save or a successful allowlist write the panel refreshes both reads.
`READY` on an allowlist write does not mean setup is complete: approval is still required on the
Approval Ledger. The panel shows raw resolver state, stage and detail, cannot list current
approvers or verify quorum, and cannot remove an approver. These are backend-admin operations; the
form is not the authorization boundary and the backend denies any caller who is not authorized.

## Approval Ledger

In `FORGE_HOSTED` the Approval Ledger screen shows the verified approval state from
`getApprovalStatus()` and the currently exposed approval evidence fields. It has **Approve** and
**Revoke** actions (behind a confirmation dialog) and a **Refresh** action.

- **Approve** calls `approveCurrentPolicy()`. The backend requires the signed-in account to be on the
  stored allowlist and requires a valid, currently verifiable source. It records a schema v2,
  content-addressed approval event for the current policy digest and writes the active pointer. It
  refuses when the current content cannot be verified or when the allowlist is unreadable.
- **Revoke** calls `revokeCurrentApproval()`. The backend requires allowlist membership and a valid
  approval for the current content, writes a revocation marker using per-key `FAIL_IF_EXISTS` bound to the approval id
  and that content's policy digest, and makes the state `REVOKED`. Revocation takes precedence over a
  stale APPROVED pointer.
- There is **no note, reason, signature or two-person step** in the dialog. The backend records the
  caller account id and time. A repository admin who is also an allowlisted approver can approve
  their own content.
- The UI does not optimistically show success: it displays the backend's response and then refreshes
  both reads, so it reflects what storage actually holds. A failed or conflicted operation is shown as
  such. Frontend gating is not an authorization boundary; the resolver checks identity, allowlist
  membership and repository administration.

**The exact revoked content cannot be approved again.** The revocation marker is content-addressed:
it stays attached to the same policy digest even if the active pointer is missing or stale. Approve
is only possible for changed content with a new policy digest. A policy edit, a new Confluence
property version, a changed rule set or another bound field produces a different digest; changing
only the UI selection or retrying approval does not.

After an approval is recorded, later changes to the Jira contract, rules, versions or Confluence
property invalidate it (`POLICY_CHANGED`), and the page shows that state. An APPROVED pointer without a
matching event, or a REVOKED pointer without a valid marker, is `INVALID`; malformed records never
fall back to source-only verification.

**The screen is not an audit history.** In `FORGE_HOSTED` it has no backend list of past approval or
revocation events, no repository-wide ledger view, and no approver-list view. The event list,
evidence inspector values, actors and revisions shown in `LOCAL_DEMO` are synthetic sample data and
must not be read as backend facts. **Repository Governance** and **Approvers** remain Unavailable
screens. Initial mapping setup and first-approver setup are on Overview; saved mapping re-pointing,
approver listing and approver removal have no screen. The resolver also supports
`removeApprover` and further `addApprover` calls; the Approval Ledger does not call them.

Approve/revoke responses are reads too: a non-admin allowlisted approver receives the same minimized
view as the read handlers (no approval id, reference, digest, revoker/approver account id or raw
verification detail). An effective repository admin receives the full detail.

## Resolver operations

All nine operations are in `src/forge/resolver.ts` and `src/forge/adminService.ts`. Repository
identity always comes from the validated invocation context. Reads require effective repository
`admin` permission or current allowlist membership; they no longer accept any signed-in caller. The
backend resolves authorization before reading the mapping, ledger or product APIs.

| Operation | Payload | Caller requirement | Backend behavior | UI screen |
|---|---|---|---|---|
| `getConfiguration` | none | effective repository `admin` or current allowlist member | Mapping-only read; no Jira/Confluence/ledger read; `NOT_CONFIGURED` or `CONFIGURED`; non-admin approvers get a minimized view | Overview, Initial setup, Verify target lookup |
| `validateConfiguration` | `{issueKey, pageId}` | repository `admin` for any target; allowlisted non-admin only for the saved mapping | Full source-plus-ledger verification of the proposed mapping; no write; approvers get a minimized view | Overview **Verify**, Initial setup **Validate** |
| `saveConfiguration` | `{issueKey, pageId}` | effective repository `admin`; source must be `READY` | Verifies the mapping, saves it, reads it back. Saving is allowed before an approval exists; the result may be `INCOMPLETE` and merges stay blocked | Initial setup (mapping step) |
| `getApprovalStatus` | none | effective repository `admin` or current allowlist member | Full current source-plus-ledger verification and approval summary; re-read on every call; non-admin approvers get a minimized view | Overview, Initial setup, Approval Ledger, refresh after actions |
| `initializeApprovers` | `{accounts: string[]}` | effective repository `admin` | Creates allowlist schema 2 after validating account ids and the initial list; refuses malformed existing state and an empty list | Initial setup, only after `addApprover` reports `INCOMPLETE` at stage `approvers`, behind an explicit confirmation |
| `addApprover` | `{accountId}` | effective repository `admin` | Validates and adds; idempotent for an existing member; writes a new revision | Initial setup (first-approver step); backend supports further additions |
| `removeApprover` | `{accountId}` | effective repository `admin` | Validates and removes; refuses removal of the final approver | None |
| `approveCurrentPolicy` | none | allowlist member; source must be valid | Records approval event + active pointer; rejects wrong content, revocation and unreadable authority; response minimized for non-admin approvers | Approval Ledger **Approve** |
| `revokeCurrentApproval` | none | allowlist member; current approval must be valid | Records revocation marker + REVOKED pointer; revocation wins over stale approval; response minimized for non-admin approvers | Approval Ledger **Revoke** |

No operation reads the allowlist back to the UI, returns full approval/revocation event history, or
performs a merge decision. The merge check separately calls the production policy source and verifies
the ledger. No operation writes to Jira or Confluence.

**Scope limitation:** `validateConfiguration`, `saveConfiguration`, `getApprovalStatus`,
`approveCurrentPolicy` and `revokeCurrentApproval` default to `forgePolicyTransport` in
`src/forge/policySource.ts`, which calls `requestJira` and `requestConfluence` from `@forge/api`.
Those calls require `read:jira-work` and `read:page:confluence` scopes — neither is declared in
`manifest.yml` (only `read:pullrequest:bitbucket`, `read:repository:bitbucket`, `storage:app`). The
resolver operations above are therefore not functional against live Jira/Confluence with the current
manifest. Only `getConfiguration` (KVS mapping read only) and `initializeApprovers`,
`addApprover`, `removeApprover` (allowlist KVS only) avoid `forgePolicyTransport`.

## Authorization and trust boundary

- **Reads** (`getConfiguration`, `validateConfiguration`, `getApprovalStatus`) require effective
  repository `admin` permission or current allowlist membership. Authorization is resolved before
  any mapping, ledger, Jira or Confluence read; a denied caller gets a fixed detail and no sensitive
  data. Non-admin approvers receive a minimized view: the saved mapping, safe policy metadata,
  governance status and fixed detail, without approval ids, references, digests, account ids or raw
  verification errors. Repository admins receive the full detail. Reads never authorize changes.
- **Validate** is narrower for non-admin approvers: they may validate only the saved mapping, not an
  arbitrary issue/page pair. Repository admins may validate any target.
- **Mapping save** requires effective repository `admin` from Bitbucket's effective-permission
  endpoint, called with the user's own credentials. A workspace administrator is accepted only when
  Bitbucket reports `admin` for this repository; anything absent, unreadable or non-`admin` fails
  closed.
- **Allowlist management** requires the same effective repository `admin` check. The final approver
  cannot be removed. See `docs/M5-SECURITY-REVIEW.md` for account-id validation, schema 2 and the
  concurrency limits.
- **Approve and revoke** require allowlist membership, re-checked at commit boundaries. Repository
  admin is not sufficient on its own. An unreadable allowlist denies action. Removing an approver
  stops that account's future approve/revoke calls but does not revoke an approval it already
  recorded; the merge read does not consult the allowlist, so revoke explicitly if that is the intent.
  Mutation responses are minimized for non-admin approvers in the same way as reads, so they cannot
  be used to recover withheld approval identifiers, account ids, digests or raw errors.
- **Initial setup is not a bypass.** A mapping save still requires the source to verify as `READY`
  and effective repository admin; allowlist initialization and additions still require effective
  repository admin; the first approval still requires an existing allowlist member. A merge stays
  blocked until setup, approval and source verification all pass.
- **The frontend is not the security boundary.** Disabling a control in a mode, hiding a button or
  checking a role in the browser proves nothing. Every authority decision is re-derived in the
  resolver from the validated context and the backend records.
- **No general concurrency protection is claimed.** The backend detects and reports some partial or
  conflicting states, and revocation takes precedence. The ledger writes use per-key `FAIL_IF_EXISTS`
  or `OVERRIDE` and no transaction; KVS transaction conditions apply only to Custom Entity Store
  records (not configured here), so there is no conditional transaction or compare-and-set across
  plain keys. Allowlist updates are authorize → `OVERRIDE` → readback; concurrent administrators
  can both read revision N, both write
  N+1 and both read back their own write, silently losing one change. Readback is best-effort
  detection and can misattribute. Approvals/revocations are not serialized. See
  `docs/M5-SECURITY-REVIEW.md` T10/T11 and the KVS limitations.

## Not present in this revision

- No saved-mapping editor or re-pointing workflow. Initial setup is the only screen path that calls
  `saveConfiguration`, and only when no mapping exists.
- No approver-list screen, no allowlist read, and no removal path. Initial setup can call
  `addApprover` for one account and, only after the backend reports the list absent, the explicitly
  confirmed `initializeApprovers` for that one account. `removeApprover` has no screen.
- No backend event/audit history, no policy-document viewer, no pull-request or evidence browser.
- No waivers, no separation-of-duties rule and no two-person approval workflow.
- No live deployment, no rendered Forge iframe and no live Atlassian/KVS validation. The page's
  behavior against real resolver contexts, permissions and storage is unverified. v2.1.0 has been
  deployed to Development and Production and installed into `scope-sentinel-lab`, but end-to-end
  resolver execution against live Jira/Confluence has not been confirmed.

Legacy `src/frontend/index.jsx` remains as unreferenced UI Kit code. It is not the page described
here and should not be used as documentation of the current surface.
