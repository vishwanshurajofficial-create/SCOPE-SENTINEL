# Deployment: what is built, what is unverified, and what blocks a live run

Rewritten 2026-11-23 for the policy-source hardening. `src/forge/policySource.ts` reads real Atlassian
records through `@forge/api`. **Nothing here has been run against a live installation.** This file is
the list of things that must be true before any claim of "works with Bitbucket/Jira" is honest.

## The chain that now runs

```
on-code-pushed / on-merge
  validate payload                       src/forge/payload.ts
  fetch facts (PR, diffstat, sources)    src/forge/bitbucket.ts
  read mapping from KVS                  src/forge/configRegistry.ts   ws+repo UUID -> {issueKey,pageId}
  read governance                        src/forge/policySource.ts
    Jira issue property      scope-sentinel-contract    -> change contract
    Jira issue changelog     /issue/{key}/changelog     -> status changes + changelog ids
    Confluence property      /wiki/api/v2/pages/{id}/properties?key=scope-sentinel-rules
                                                        -> rules + approval + approvedStatus
  verify approvals                       src/core/contract/provenance.ts
  compile rules                          src/core/policy/compile.ts
  analyse + verdicts                     src/core/pipeline.ts
  decide + persist + read back           src/core/decide.ts, src/forge/snapshotStore.ts
  respond { success, message }
```

Every failure in the read or verification stage blocks, with a fixed message. Missing policy data is
never a PASS: an empty rule set, an unconfigured repository, an unproven transition and an HTTP failure
all end in `success: false`.

## Configuration that must exist on the installation

| Item | Where | Shape |
|---|---|---|
| **Governance mapping** | this app's KVS, `config.<sha256(wsUuid\|repoUuid)>` | `{ "issueKey": "GOV-7", "pageId": "524291" }` |
| Jira issue property | issue `GOV-7`, property `scope-sentinel-contract` | a valid change contract, including `authorizedBy.{accountId,at,transitionId,status}` |
| Jira status transition | the issue changelog | an entry whose author is `authorizedBy.accountId`, whose `created` equals `authorizedBy.at`, and whose status item's `toString` equals `authorizedBy.status` |
| Confluence page property | page `524291`, property `scope-sentinel-rules` | `{ "rules": [ >= 1 rule ], "approval": { "approvedBy", "transitionId", "approvedAt" }, "approvedStatus": "Approved" }` |
| Scopes granted by an admin | app installation | `read:pullrequest:bitbucket`, `read:repository:bitbucket`, `storage:app`, `read:jira-work`, `read:page:confluence` |

The mapping is **not** a Bitbucket repository application property any more. It used to be
`GET /2.0/repositories/{ws}/{slug}/properties/scope-sentinel/governance`; that was a second product's
API carrying this app's configuration, with its own deprecation schedule. The claim that Atlassian has
deprecated it (2027-01-31, `admin:workspace:bitbucket`) is **user-asserted and unverified here** — the
docs could not be fetched. The replacement stands on its own merits regardless: the mapping belongs in
this app's storage, keyed by the UUIDs the invocation already supplies.

`transitionId` is now a **label, not the proof**. The changelog never carries a workflow transition id,
only its own entry id, so the approval is proven by the *effect* — this account moved this issue into
`approvedStatus` at this instant. A claim whose id matches a changelog entry id is refused by name,
because that is the identifier confusion the brief asked about.

## Blockers, in order

1. **No Forge deployment has happened.** `forge login`, `forge register`, `forge deploy` were never run
   (local Node below the Forge CLI floor; explicit no-authentication rule). The manifest still carries a
   placeholder `app.id`; until `forge register` replaces it, nothing can install.
2. **The scopes are not doc-verified in this environment.** `read:jira-work` and
   `read:page:confluence` are asserted from memory of the permissions reference; a network fetch failed
   here (ECONNREFUSED). `test/manifest.test.ts` pins the *declaration* and its least-privilege shape,
   not the docs. Confirm both strings before requesting admin consent.
3. **The Confluence v2 property endpoint is unverified live.** `GET /wiki/api/v2/pages/{id}/properties`
   with `key=`, `limit=`, and a `_links.next` cursor is the endpoint now used; the response shape
   (`results[].{key,value,version.number}`) is assumed, not fetched. Two things to check first on a real
   page:
   - that `key=` filters server-side (if it does not, the read still works — it pages and matches —
     but it is slower than expected);
   - that a property carries its own `version.number` (the code refuses one that does not, rather than
     falling back to the page version, which would hide property rewrites).
   A wrong shape here fails closed: it blocks every merge.
4. **`approvedStatus` is a new required field.** Every existing governance page property must gain it
   before deploy, or every merge blocks. There is no default, and none should be added: a default target
   status is exactly the bug the field exists to prevent.
5. **The admin page has never rendered or made its permission call.** The module
   (`bitbucket:repoSettingsMenuPage`), UI Kit resource and resolver are in `manifest.yml`; the server
   side is tested. Two live assumptions remain. First, `workspaceId` / `extension.repository.uuid` must
   actually be present in the resolver context (U34); `parseAdminContext` refuses if they are not.
   Second, `GET /2.0/user/workspaces/{ws}/permissions/repositories?pagelen=100&page=N` must return the
   caller's effective permission, and must include a workspace administrator whose right is only
   implicit, under the existing `read:repository:bitbucket` scope (U35). The code requires
   `workspaceId` in UUID form (a slug is refused), so the live form is part of U34. The code walks every page and
   matches the exact repository UUID, so a grant after page 1 is found; an absent entry is a denial. If
   either assumption is false, every save fails closed. Confirm both before treating the page as the
   supported way to write a mapping; until then an operator can still write KVS directly.
6. **`storage:app` quota is unmeasured live.** A 500-file violating PR is ~369 write + ~369 read units
   of a documented 4000/minute, per publication. Whether the budget is per app or per installation is
   unverified (U28).
7. **`typescript` is ~23 MB.** If the Forge bundler cannot ship it, the analyser needs a remote backend.
   Largest open technical risk; unmeasured.
8. **Value-size serialisation (U29) is locally bounded, not platform-confirmed.** The 160 KiB budget is
   measured in worst-case escaped bytes (ledger M39/M40), so no JSON escaping can push a value over
   240 KiB — but whether the platform counts bytes the same way is untested.

## The live-validation checklist

Run in this order; each step is a gate, and a failure stops the run.

1. `forge register` → real `app.id` in `manifest.yml`; `npm run validate` still passes.
2. `forge deploy` to a development environment; confirm the bundle size and that `typescript` ships.
3. Install into a test workspace; grant exactly the five scopes above; confirm no `write`/`admin` scope
   is requested at consent time.
4. Create the governance records: Jira issue + contract property, a real status transition to the
   approved status performed by a named account, and the Confluence page property with
   `approvedStatus` agreeing with that transition.
5. Open **Repository settings → Governance** as a repository administrator and save the mapping. This
   also settles U34/U35. Repeat as a workspace administrator whose only repository right is implicit
   (the U35 positive case), and as a read-only collaborator (negative control), expecting
   `AUTHORIZATION_DENIED` with no write for the latter. Record the raw context key names, the
   `workspaceId` form (UUID or slug), and the permission response page count.
6. Open a PR that violates a rule → expect a **block** with a policy-violation message, plus a stored
   evidence manifest. Confirm the block is on the `on-merge` invocation.
7. Open a compliant PR → expect a **pass**.
8. Adversarial, each must block:
   - clear the mapping (expect "no governance mapping is configured");
   - point `approvedStatus` at a status the transition did not reach;
   - set `approvedBy` to a Bitbucket participant UUID;
   - set `authorizedBy.transitionId` to a changelog entry id;
   - edit the page property after push, then merge (expect `POLICY_CHANGED`).
9. Record, in the ledger, which of blockers 3, 5, 6 and 8 the run actually resolved. Nothing in this
   document is replaced by "tests pass".

## What the tests do and do not prove

- `test/policySource.test.ts`, `test/provenance.test.ts`, `test/configRegistry.test.ts` and the "wired
  chain" block in `test/pipeline.test.ts` run the **real** read, verification, compile, analyse, decide
  and storage code. Only the network transport, the KVS store and the clock are fixtures.
- They prove the refusal behaviour: unconfigured repository → block, missing property → block, unproven
  transition → block, wrong target status → block, changelog id as transition id → block, Bitbucket UUID
  as approver → block, zero rules → block, HTTP failure → block.
- They do **not** prove the live URL paths, response shapes, scopes, or latency. Those are the blockers
  above.

Keeping the two apart is deliberate: a fixture that happens to match the code is not evidence the code
matches Atlassian. Any test that would contact Atlassian belongs in its own file, run only against a
real installation, and does not exist yet.
