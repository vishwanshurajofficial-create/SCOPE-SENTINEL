# M5: the repository governance admin experience

What a repository administrator sees, what the server does on their behalf, and what is still not proven.
Companion to `docs/M5-SECURITY-REVIEW.md` (the threat model and findings) and
`docs/verification-deployment.md` (what blocks a live run).

## The module

| Item | Value |
|---|---|
| Forge module | `bitbucket:repoSettingsMenuPage` |
| Module key | `scope-sentinel-settings` |
| Title | Governance |
| `render` | `native` — Forge renders the UI Kit tree; there is **no** Vite, no webpack, no `index.html` |
| Resource | `scope-sentinel-ui` → `src/frontend/index.jsx` |
| Resolver function | `ss-settings-resolver` → `src/forge/resolver.ts` (handler `forge/resolver.resolver`) |
| Resolver methods | `getConfiguration`, `validateConfiguration`, `saveConfiguration` |
| New dependencies | `@forge/react@^12.6.0`, `@forge/resolver@^2.0.2`, plus direct declarations of the `@forge/bridge@^7.4.0` and `react@^18.3.1` it already pulled in |
| New scopes | **none.** The page reuses `storage:app`, `read:jira-work`, `read:page:confluence`, `read:repository:bitbucket` |

`render: native` is not cosmetic. The schema checks `module.render === 'native'` to decide whether a
resource may be a file; without it, the resource must be a directory containing `index.html`, which is the
custom-UI path this app does not take.

## What the page does

1. **Repository identity** — the workspace and repository UUIDs, echoed from the invocation context. The
   page cannot choose them; it only displays what the server derived.
2. **Policy status** — one of the seven states below, as a Lozenge *with a word* plus a sentence. Never
   colour alone.
3. **Jira change contract issue key** and **Confluence rules page ID** — the two fields of the mapping.
4. **Save mapping** — disabled while a request is in flight or when the caller is not permitted.
5. **Validate without saving** — a full verification that changes nothing.
6. **Verified policy summary** — contract id, rule count, tier split, property version, expiry. Present
   only after the server has actually verified it.
7. **Error state** — a resolver failure is shown as *"the configuration service did not answer"* and
   explicitly *not* as a policy verdict.

## The seven states

| State | Means | Who decides |
|---|---|---|
| `NOT_CONFIGURED` | nothing saved for this repository; merges are blocked | server (`describe`) |
| `CONFIGURED` | something is saved and has **not** been verified in this session | server (`describe`, no product read) |
| `VALIDATING` | a request is in flight | **the page only** — the server cannot report this about itself |
| `READY` | contract + changelog provenance + page property + compile all passed | server (`readinessOf`) |
| `INVALID` | evidence exists and is wrong: expired, revoked, unproven actor, wrong status, non-compiling rules | server |
| `INCOMPLETE` | evidence is missing: no contract (404), no rules property, zero rules | server |
| `AUTHORIZATION_DENIED` | this account may not do this, or the app cannot verify that it may | server (`save` → `authorizer`) |

`READY` has exactly one source: a resolver response after a full verification. `test/adminPage.test.ts`
forbids the page from setting it literally. The page also refuses to present a verdict about values the
user has since edited: when the fields differ from the server's last read, the status becomes
*Unverified changes* until Validate or Save checks them again. A validation that has not been saved is
labelled as such, because enforcement still reads the saved mapping.

## Who may write

The frontend has no authority. `saveConfiguration` resolves the workspace and repository from the
invocation context (never the payload), then calls Bitbucket's effective-repository-permission endpoint
with the caller's own credentials:

```
GET /2.0/user/workspaces/{workspace}/permissions/repositories?pagelen=100&page=N
```

The listing is read page by page (capped at 20) until the exact repository UUID appears, so a grant
after page 1 is not mistaken for absence. Only `permission: "admin"` proceeds. Read and write
collaborators are denied; 401/403/404 are denied without being distinguished; a thrown request, 5xx,
429 or unreadable body is reported as `AUTHORIZATION_DENIED` with an `unverifiable` stage so an outage
is not described as a permission problem. The check is server-side on every save; the disabled-button
state is presentation only.

## Readiness is not derived from the presence of two ids

The verification is the merge check's own read (`verifyPolicy` in `src/forge/policySource.ts`), not a
second implementation: the Jira changelog must show the claimed account moving the issue to the claimed
status at the claimed instant; the page property must carry its own version; the rules must compile. A
mapping that fails is not saved, because the stored record is what the merge check will trust.

Expiry is decided by `contractBlocker(contract, now)` with the resolver's clock — the same single-clock
rule as enforcement, so the page and the gate cannot disagree about whether a contract has expired.

## What is deliberately absent

- **No execution or dry-run of the policy against a PR.** That would need diff facts and would invite a
  "sample result" that reads as a live integration. Validation answers "would this enforce?", which is the
  question a settings page can answer honestly.
- **No policy editing.** The rules live in Confluence, approved there. This page points at them.
- **No waiver, approval or override controls.** The brief forbids these on any non-merge-check surface;
  see the security review.
- **No removal action.** Clearing a mapping blocks merges, which is the safe direction; adding a
  "delete" flow needs its own authorisation story and was not asked for.

## Not proven

The page has never rendered. It cannot run under `node --test` (UI Kit needs Forge's reconciler and
bridge), and `forge lint`/`deploy` cannot run here: the local Node (v24.21.0) is below the CLI floor, and
running the CLI under a temporary Node 24.22.1 stops because the manifest still carries a placeholder app
id and no logged-in app to check. What *is* tested is the manifest schema, the resolver contract the page
relies on, and the server side end to end. Deploying and opening the page is deployment checklist
step 0 (U36). The effective-permission call has never been made against Bitbucket: U35 records what a
deployed probe must settle.
