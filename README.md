# SCOPE-SENTINEL

A Bitbucket Forge app that blocks a pull request merge until governance evidence exists for that
exact revision.

The enforcement point is the `bitbucket:mergeCheck` module, configured as Required. A merge is
allowed only when a complete, current analysis of the **same** source commit exists and found no
blocking violation. Everything else blocks.

## Status

| Milestone | State |
|---|---|
| M0 — manifest, merge-check wiring | done, local only |
| M1 — ADR policy contracts, deterministic compiler | done, tested |
| M2 — Jira change contracts, import analysis | done, tested |
| M3 — evidence snapshots, decision engine | done, tested |
| M4 — Forge adapter, end-to-end pipeline, chunked storage | done, tested, **not deployed** |
| M5 — repository governance admin page | done, tested, **not deployed** |
| M5 — approvals and waivers | not started |

**Nothing has been deployed.** `forge login`/`forge build`/`forge deploy` were not run: the local Node
version is below the Forge CLI floor and this work was done under an explicit no-authentication rule.
See `docs/gate-log.md`.

**The production path reads real Atlassian records, but has never run against Atlassian.** The
default policy source (`forgePolicySource`) reads the governance mapping from this app's own KVS, then
a Jira issue property, a Confluence page property (from the dedicated page-properties endpoint) and the
Jira issue changelog — no fixtures, no cache. Every read failure, every missing record and every
unproven approval blocks. What is *unverified* is the live integration: no Forge KVS or
Bitbucket/Jira/Confluence call has been exercised against a real installation. See
`docs/verification-deployment.md` for the exact blockers.

Verification: 355 tests pass; `tsc --noEmit` clean; manifest valid against `@forge/manifest`.

## How it decides

```
Bitbucket merge check
        |
        v
  adapter: validate payload -> fetch PR + diffstat + source at sourceSha
        |                                    (one read per changed file)
        v
  policy bundle + Jira change contract  (live; a failed read blocks)
        |
        v
  analyze: Verdict[] -> deriveDecision -> EvidenceSnapshot (deterministic id)
        |
        v
  publish: verdict chunks -> read back and verify -> manifest -> read back
        |
        v
  decideMerge(snapshot as read back, live policies)   pure, no I/O, no clock
        |
        v
  { success: boolean, message }    false blocks the merge
```

`src/core/**` imports no `@forge/*`, no network client and no filesystem — enforced by
`test/architecture.test.ts`, which has a negative control proving the check can fail.

Four ways a caller might hope to pass without evidence, and what stops each:

| Attempt | Outcome |
|---|---|
| a well-formed payload | validation only produces an address; nothing is decided |
| a successfully fetched PR | facts without a compiled policy are `INCOMPLETE` |
| an empty policy list | reported as a policy error; blocks |
| a forged storage row | `inputsHash` is recomputed from live policy, which a forger cannot predict |

Reasons a merge is blocked: no evidence, storage failure, malformed row, wrong PR or repo, stale
revision, tampered evidence, policy changed since analysis, analyser version changed, incomplete
analysis, non-PASS decision. Detail in `docs/M3-ARCHITECTURE.md`.

## Evidence storage

A snapshot for a 500-file PR with widespread violations serialises to **3.76 MB**; the documented
single-value KVS limit is **240 KiB**. Evidence is therefore two tiers:

- a bounded manifest (~1.2–2.7 KB at every PR size) carrying the decision, completeness, provenance,
  per-rule aggregates and the evidence root hash
- the verdicts verbatim, chunked at ≤160 KiB and stored under content-addressed keys

Publication is chunks first, manifest last, then a full read-back that re-hashes every chunk and
reproduces the snapshot id. Orphaned chunks point at nothing and cannot be read as evidence. There is
**no cross-key atomicity and no immutability** — see `docs/M4-ADAPTER.md` §5.

## Layout

```
manifest.yml                       module + scopes + runtime
src/core/                          pure decision logic (no platform imports)
  analyze/imports.ts               TS AST -> import specifiers, or "cannot tell"
  contract/                        Jira change contract, path scope
  evidence/snapshot.ts             canonical snapshot + deterministic id
  evidence/manifest.ts             chunking, manifest, verified reconstruction
  policy/                          rule schema, compiler, evaluator
  pipeline.ts                      facts + policy -> verdicts -> snapshot
  findings.ts                      verdicts -> the reviewer-facing report
  decide.ts                        the only allow/block decision point
src/forge/mergeCheck.ts            platform entry point: validate, fetch, analyze, persist, decide
src/forge/payload.ts               payload validation (pure, testable outside Forge)
src/forge/bitbucket.ts             REST facts client: budgets, timeouts, per-file source reads
src/forge/configRegistry.ts        the repo -> {issueKey, pageId} mapping, in this app's KVS
src/forge/policySource.ts          real reads: Jira contract + changelog, Confluence page property
src/forge/snapshotStore.ts         the only storage boundary: chunk, publish, read back, verify
test/                              node:test, no framework
scripts/validate-manifest.mjs      offline schema validation + negative control
scripts/bench-pipeline.mjs         per-stage timing with fixtures (not a Forge measurement)
docs/                              ledger (verified/unknown), gate log, security reviews
```

## Commands

```
npm run check        # typecheck + tests + manifest validation
npm run typecheck
npm test
npm run validate     # offline manifest schema check
node scripts/bench-pipeline.mjs 20
```

## Honest limitations

- **Not deployed. Not integration-tested.** Everything platform-specific (timeouts, bundle size,
  Premium entitlement, the live payload, real KVS latency) is UNKNOWN. See
  `docs/verification-ledger.md`.
- **The policy read is real code, unverified live.** `forgePolicySource` reads the governance records
  and the Jira changelog through `@forge/api`, and the mapping from this app's KVS. Fixture-based tests
  drive that code, but no live Atlassian read has been performed. The deployment blockers are in
  `docs/verification-deployment.md`.
- **The admin page is built but has never rendered.** `bitbucket:repoSettingsMenuPage` (UI Kit, no
  bundler) calls three resolver methods; the server-side service and its refusal rules are tested. The
  page itself needs Forge's reconciler and bridge, which `node --test` cannot run, and the local Node
  is below the CLI floor. Writing a mapping is therefore still unexercised end to end.
- **Repository administration is checked through Bitbucket's effective-permission API, not proven
  live.** `forgeAuthorizer` calls
  `/2.0/user/workspaces/{workspace}/permissions/repositories` as the caller, walks every page, matches
  the exact repository UUID, and accepts only `permission: "admin"`; anything else, or an unreadable
  answer, refuses the write. The endpoint and its `read:repository:bitbucket` scope are documented, but
  whether it reports a workspace administrator whose right is only implicit is unobserved (ledger U35).
- **A large PR costs one request per changed file.** 200 files = 202 requests, and whether that fits
  one invocation is unmeasured. The adapter blocks on its own budget rather than risk a partial read.
- **`typescript` is 23 MB.** If the Forge bundler cannot ship it, the analyser needs a remote backend.
  This is the largest open technical risk.
- **Analysis covers changed files only.** A violation reachable through an unchanged barrel file is
  not seen. Tier B rules exist for exactly this and never block.
- **A forged storage row with a recomputed id verifies.** The id detects inconsistent edits only;
  KVS has no immutability and last write wins.
- **`authorizedBy.transitionId` is now verified** against the Jira changelog
  (`src/core/contract/provenance.ts`): the transition must exist, be performed by the claimed account,
  have changed the issue status, and carry the claimed instant. A Bitbucket approval is still not a
  Jira contract authorisation and is never read as one.

## Reading order

1. `docs/M3-ARCHITECTURE.md` — how a decision is made, and why each check is where it is
2. `docs/M3-SECURITY-REVIEW.md` — defects found by adversarial testing, with reproductions
3. `docs/M4-ADAPTER.md` — the adapter, the pipeline, and the storage protocol
4. `docs/verification-ledger.md` — every claim labelled VERIFIED / MEASURED / UNKNOWN
5. `docs/gate-log.md` — raw command output per milestone, including what was blocked and why
