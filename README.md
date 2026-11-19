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
| M4 — Forge adapter (API calls, storage) | **not started** |
| M5 — approvals and waivers | not started |

**Nothing has been deployed.** `forge login`/`forge build`/`forge deploy` were not run: the local Node
version is below the Forge CLI floor and this work was done under an explicit no-authentication rule.
See `docs/gate-log.md`.

Verification: 117 tests pass; 99.40% line / 92.68% branch coverage; `tsc --noEmit` clean.

## How it decides

```
Bitbucket merge check
        |
        v
  adapter fetches facts            (M4 — not built)
   subject (pr, sourceSha), live policies, stored snapshot
        |
        v
  decideMerge(facts)               pure, no I/O, no clock
        |
        v
  { success: boolean, message }    false blocks the merge
```

`src/core/**` imports no `@forge/*`, no network client and no filesystem — enforced by
`test/architecture.test.ts`, which has a negative control proving the check can fail.

Reasons a merge is blocked: no evidence, storage failure, malformed row, wrong PR or repo, stale
revision, tampered evidence, policy changed since analysis, analyser version changed, incomplete
analysis, non-PASS decision. Detail in `docs/M3-ARCHITECTURE.md`.

## Layout

```
manifest.yml                       module + scope + runtime
src/core/                          pure decision logic (no platform imports)
  analyze/imports.ts               TS AST -> import specifiers, or "cannot tell"
  contract/                        Jira change contract, path scope
  evidence/snapshot.ts             canonical snapshot + deterministic id
  policy/                          rule schema, compiler, evaluator
  decide.ts                        the only allow/block decision point
src/forge/mergeCheck.ts            platform entry point
test/                              node:test, no framework
scripts/validate-manifest.mjs      offline schema validation + negative control
docs/                              ledger (verified/unknown), gate log, security review
```

## Commands

```
npm run check        # typecheck + tests + manifest validation
npm run typecheck
npm test
npm run validate     # offline manifest schema check
```

## Honest limitations

- **Not deployed. Not integration-tested.** Everything platform-specific (timeouts, bundle size,
  Premium entitlement, the live payload) is UNKNOWN. See `docs/verification-ledger.md`.
- **`typescript` is 23 MB.** If the Forge bundler cannot ship it, the analyser needs a remote backend.
  This is the largest open technical risk.
- **Analysis covers changed files only.** A violation reachable through an unchanged barrel file is
  not seen. Tier B rules exist for exactly this and never block.
- **A forged storage row with a recomputed id verifies.** The id detects inconsistent edits only.
- **`authorizedBy.transitionId` is required but not verified** — nothing yet confirms it came from a
  real Jira transition (M5).

## Reading order

1. `docs/M3-ARCHITECTURE.md` — how a decision is made, and why each check is where it is
2. `docs/M3-SECURITY-REVIEW.md` — 20 defects found by adversarial testing, with reproductions
3. `docs/verification-ledger.md` — every claim labelled VERIFIED / MEASURED / UNKNOWN
4. `docs/gate-log.md` — raw command output per milestone, including what was blocked and why
