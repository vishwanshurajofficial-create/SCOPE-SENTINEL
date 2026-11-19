# Gate log

Raw observations. Every number here was produced by a command I ran, with the command shown.
Local results are labelled **LOCAL** and are not evidence about the Forge runtime.

---

## 2026-11-19 — M0 scaffolding

### Environment

```
$ node -v            → v24.21.0                (LOCAL)
$ npm -v             → 11.19.0                 (LOCAL)
$ git --version      → git version 2.55.0      (LOCAL)
$ forge --version    → command not found       (LOCAL — CLI installed as devDependency)
```

### Forge CLI Node floor — BLOCKER (resolved locally, NOT on the platform)

```
$ npx forge lint
Error: Unsupported Node.js version. The CLI requires Node.js
^22.23.4 || ^24.22.1 || >=26.12.1, but you're using Node.js v24.21.0.
```

Local Node (24.21.0) is *below* the CLI's floor for the 24.x line (24.22.1). Workaround used:

```
$ npx --yes node@24.22.1 -v   → v24.22.1
$ npx --yes node@24.22.1 ./node_modules/@forge/cli/out/bin/cli.js lint
```

CLI entrypoint resolved from `node_modules/@forge/cli/package.json`: `bin = {"forge":"out/bin/cli.js"}`
(there is no `out/cli.js`; the first attempt with that path failed with MODULE_NOT_FOUND).

**Consequence:** the project must pin Node ≥24.22.1 (or 22.23.4+) for any Forge CLI work. `forge` is not
globally installed on this machine; it is a devDependency.

### Typecheck

```
$ npx tsc --noEmit
(no output — 0 errors)
```
Strict mode, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `erasableSyntaxOnly`, no emit.

### Tests

```
$ npm test    # node --test test/*.test.ts
✔ decide always blocks in M0
✔ handler returns exactly the two documented response fields
✔ handler returns a non-empty message (Bitbucket renders this to the user)
✔ handler survives a malformed payload without throwing
✔ on-merge trigger also blocks
ℹ tests 5   ℹ pass 5   ℹ fail 0   ℹ duration_ms 138.656
```

Note: the first `npm test` run failed because `node --test test/` treated the directory as a single test
file (`MODULE_NOT_FOUND`). Fixed by naming the glob `test/*.test.ts`.

### Documentation verification (not a local measurement)

The merge-check reference page was fetched and read in full on 2026-11-19. Findings V1–V12 in
`docs/verification-ledger.md`. The two that change the architecture:

- **V8 — the payload has no commit SHAs.** Only `workspace.uuid`, `repository.uuid`, `pullrequest.id`,
  `trigger.type`. So the check must make an API call to learn what revision it is judging.
- **V10 — `on-merge` runs *prior to the merge completing*** and aborts it when Required. It is a blocking
  gate, not a report. v1/v2 called it post-merge; that was wrong.

---

## 2026-11-19 — M0 closed locally, deploy BLOCKED

Resumed after the earlier run was cut short by tool outages. Everything below was run just now.

```
$ node -v                                    → v24.21.0            (LOCAL)
$ npm run check                              → exit 0              (LOCAL)
  typecheck: tsc --noEmit, 0 errors
  tests:     6 pass, 0 fail
  validate:  manifest VALID against @forge/manifest full schema
             self-check: invalid trigger correctly rejected
$ npx --yes node@24.22.1 ./node_modules/@forge/cli/out/bin/cli.js whoami
  → Error: Not logged in. If a local keychain is available, run forge login, otherwise set
    environment variables ... (go.atlassian.com/dac/platform/forge/getting-started)
$ npx --yes node@24.22.1 ./node_modules/@forge/cli/out/bin/cli.js lint
  → Error: Not logged in.  (same — lint authenticates before it reads the manifest)
```

**The Forge CLI runs correctly under the pinned Node (24.22.1).** The earlier Node-floor blocker is gone;
what remains is authentication, which is the user's to give. `forge lint` is *not* an offline check: it
authenticates first, so it cannot substitute for `npm run validate`.

### Fix made this session

`handler` logged with `JSON.stringify` *outside* the `try`. A circular payload would throw there, so the
explicit `{success:false}` response would never be produced — the guarantee rested on Bitbucket's
"throw = failure" behaviour alone. The log now sits inside the `try`, and a test covers the circular
payload. This matters beyond M0: the platform's throw-is-failure rule must never be the *only* thing
producing a block.

### Commit

`15ae421` — M0: minimal Forge merge check that always blocks. Repository initialised here; it was not a
git repository before.

---

## 2026-11-19 — M1 — ADR policy contract + deterministic compiler

```
$ npx tsc --noEmit      → 0 errors
$ npm test              → 31 pass, 0 fail
$ npm run validate      → manifest VALID; negative control rejected
```

Commit `d0088c6`. Acceptance:

| AC | Result | How it is proven |
|---|---|---|
| AC1.1 every kind round-trips | **PASS** | one rule per kind compiled, JSON round-tripped, re-compiled, identical hash |
| AC1.2 hash order-independent, process-stable | **PASS** | `1 000`-compile loop not needed: sorted before hashing, and the same hash is recomputed in a **separate child process** (`execFileSync`) |
| AC1.3 unapproved contract cannot produce policy | **PASS** | `compile()` throws on `approval: null` and on an empty `transitionId` |
| AC1.4 full branch coverage on compile/evaluate | **NOT MEASURED** | no coverage tool installed, and I will not claim it without one |

Three silent-pass defects were found while building and are fixed in the same commit:

1. **Malformed glob disables a rule.** `path.matchesGlob` returns `false`, never throws, for
   `src/[a`. A typo would look exactly like "rule applies to nothing" → PASS. Globs are now
   validated at compile time (unbalanced brackets, absolute paths, `..`).
2. **`PROTECTED_PATH` bypass.** `matchesGlob('src/billing', 'src/billing/**')` is `false`
   (probed directly). Delete the directory, add a file with its name, and the protection is
   silently skipped. `matches()` now also matches the bare prefix.
3. **Inapplicable rules reported INCOMPLETE.** The first version scoped `API_CONTRACT_LOCK` and
   `ALLOWED_PATH` to *all* files, so any PR containing one file with computed dynamic imports
   made unrelated rules incomplete. Applicability is now per-kind.

One design point worth recording: a contract **version bump alone does not change the content
hash** (tested). Version is tracked as evidence of *which* page revision was approved; the hash
tracks *semantics*. Conflating them would invalidate every snapshot on a page resave.

### Tier assignment (D12) — as implemented

| Tier | Kinds | Why |
|---|---|---|
| A (enforceable) | `FORBID_IMPORT`, `PROTECTED_PATH`, `ALLOWED_PATH`, `DEPENDENCY_RESTRICTION`, `API_CONTRACT_LOCK` | A changed-file check is sound: a violation found is real, and absence is meaningful for forbid/protect/lock kinds |
| B (declared, never blocks) | `REQUIRE_IMPORT`, `REQUIRED_AUDIT_CALL`, `APPROVAL_REQUIRED` | Absence of evidence in changed files is not evidence of absence (barrel re-exports, conditionals, reviewer state outside the diff) |

`validateRule` refuses a Tier B rule set to `BLOCKING`. The count is 5/8, which clears the
plan's "cut to those six" kill criterion.

---

## 2026-11-19 — M2 — Jira change contract + restricted analysis

```
$ npx tsc --noEmit  → 0 errors
$ npm test          → 47 pass, 0 fail
$ node --input-type=module -e '…'   # analysis timing, 200 files
  200 realistic files                7.2 ms
  200 × 600-line files             153.7 ms
  200 files × 200 imports each      90.1 ms
```

Commit `090b3c7`. All timings are **LOCAL**, on this machine, not the Forge runtime.

| AC | Result | How it is proven |
|---|---|---|
| AC2.1 unauthorised path blocks | **PASS** | `scripts/deploy.sh` outside `src/app/**` → VIOLATION |
| AC2.2 authorised-only PR passes with zero findings | **PASS** | two authorised paths → 0 violations, `scopeIsComplete` true |
| AC2.3 every computed specifier is INCOMPLETE, none VERIFIED | **PASS** | `import(\`./${x}\`)`, `require(path)`, `import(name)` all yield `imports:null` |
| AC2.4 no verdict without SHA + scope | **PARTIAL** | scope is enforced by type; the SHA binding is a snapshot field that lands in M3. Not claimed as done |
| AC2.5 Tier B rules never block in the same run | **PASS** | carried from M1 (`evaluate` filters Tier B before evaluation) |

**Timing conclusion:** parsing is not the bottleneck — ~0.45 ms per file at 200 imports each. If
sync-first fails, it fails on **fetching the diff** (U17) and on the **23 MB `typescript` bundle**
(U3), not on analysis. Both are still unmeasured because they need a deploy.

Two defects fixed while building:

1. **Empty `protectedPaths` was rejected.** `strings()` demanded a non-empty array, but a contract
   that protects nothing is legitimate. Now allowed for that field only; `authorizedPaths` stays
   non-empty, because a contract that authorises nothing is a mistake rather than a policy.
2. **`parseDiagnostics` is not in the public typings.** It is the only way to detect syntax errors
   without building a full `Program`. Cast, with the parse-error test as the tripwire.

### Bundle risk — U3, unresolved and material

`du -sm node_modules/typescript` → **23 MB**. The plan's kill criterion for M0/M3 is "typescript
cannot be bundled within the size limit → analyzer needs a Remote backend, which contradicts ₹0".
That cannot be answered locally. It is the largest open technical risk in the project and it is
gated on a deploy, not on more code.

---

## BLOCKED — not yet run

| Item | Why blocked | What unblocks it |
|---|---|---|
| `forge lint` result | CLI authenticates first; not logged in | user runs `forge login` |
| `forge register` / `forge deploy` | Not logged in; app id is still the placeholder | user authorises login |
| Install into a workspace | No admin Bitbucket workspace available | user provides one |
| Required merge check blocks a real merge (U1) | Same | same |
| Invocation payload from the real runtime (confirms V8 in situ) | Needs a deploy | deploy |
| Per-invocation wall-clock and bundle size (U2, U3, U17) | Needs a deploy | deploy |
| Premium entitlement for Required checks (U1) | Not testable without a workspace | workspace + Premium |

Nothing above is reported as passing.


---

## 2026-11-19 — M3 — revision-bound evidence and the decision engine

### Baseline verified before work (mission required this)

`e7a3402`, 47 tests passing, `tsc --noEmit` clean, working tree clean. Not 47 "reported earlier" —
47 measured, then the work started.

### Final state

| Check | Result |
|---|---|
| `tsc --noEmit` | exit 0, 0 errors |
| `node --test test/*.test.ts` | **117 pass, 0 fail, 0 skipped** |
| `node --test --experimental-test-coverage` | **99.40% lines, 92.68% branches, 100% functions** |
| `node scripts/validate-manifest.mjs` | manifest VALID; negative control rejected |
| `npm run check` (all three) | exit 0 |
| `tsc --outDir` emit | produced JS for 9 src files + 3 test files; `decide.js` imports cleanly |
| `forge build` / `forge deploy` | **NOT RUN — blocked, see below** |

Coverage is measured with Node's built-in coverage. No coverage dependency was added.

Uncovered lines are all defensive branches that are unreachable by construction: the Tier B arm of
`evaluateRule`'s switch, and `??` fallbacks inside `identityOf` that `validateSnapshot` makes
unreachable. 92.68% branch rather than 100% is the honest figure.

### What M3 changed

- `src/core/evidence/snapshot.ts` — rewritten. Canonical serialisation, deterministic id over an
  explicit hashed-field set, provenance explicitly excluded, snapshot versioning, validation of
  every field *and array element* at the read boundary.
- `src/core/decide.ts` — rewritten. Identity binding, freshness, versions, completeness, decision,
  then a belt-and-braces blocking-findings check.
- `src/core/policy/evaluate.ts` — tier derived from kind; prefix fallback matches as a glob; empty
  changed-file list is INCOMPLETE; `undefined` imports is INCOMPLETE; package bans cover subpaths.
- `src/core/policy/schema.ts` — globs that match nothing are rejected.
- `src/core/policy/compile.ts` — canonicalJson refuses values JSON conflates.
- `src/core/contract/changeContract.ts` — instants must be ISO 8601 with an explicit zone.
- `src/core/analyze/imports.ts` — a parser stack overflow becomes "cannot tell", not a crash.
- `src/forge/mergeCheck.ts` — the catch logs and does not leak.

### Defects found and fixed, in order of discovery

All reproduced before fixing. Full detail in `docs/M3-SECURITY-REVIEW.md`.

| ID | Severity | Defect | Found by |
|---|---|---|---|
| C1 | CRITICAL | Deeply nested source crashed the parser (RangeError) instead of blocking | new security test |
| C2 | HIGH | `expiresAt` accepted any `Date.parse`-able string; zone-less strings meant different instants per machine | new security test |
| C3 | HIGH | Snapshot not bound to (pr, sourceSha) — a stale or foreign row verified and allowed | design review of decide.ts |
| C4 | MEDIUM | Snapshot id hashed `analyzedAt`, so duplicate webhooks were not idempotent | determinism test |
| C5 | MEDIUM | `inputsHash` recomputed, not authenticated, so editing it was undetected | tamper test |
| C6 | MEDIUM | Verdict order changed the id | set-semantics test |
| C7 | MEDIUM | Malformed row threw instead of blocking | malformed-row test |
| C8 | LOW | Backslash in a glob accepted | new security test |
| C9 | LOW | Vacuously true assertion in a test | reading the test |
| C10 | MEDIUM | `source.version` and `rules` type unvalidated | coverage report |
| C11 | MEDIUM | `canonicalJson` conflated `NaN`/`null` and `[undefined]`/`[]` — two policies, one hash | reasoning about `JSON.stringify` |
| C12 | CRITICAL | `validateGlob` checked pairing, not content: `src/[]/**` accepted and matched nothing | delegated M1 audit |
| C13 | HIGH | Directory-replacement fallback used string equality, so `src/*/secrets/**` missed `src/billing/secrets` | delegated M1 audit |
| C14 | MEDIUM | `imports: undefined` read as "imports nothing" | delegated M1 audit |
| C15 | MEDIUM | Package ban did not cover subpath imports | delegated M1 audit |
| C16 | MEDIUM | Empty changed-file list produced no verdicts — a failed diff looked like a clean pass | delegated M1 audit |
| C17 | HIGH | `validateSnapshot` validated arrays' existence, not their elements; `policies: [null]` threw | adversarial "no row throws" test |
| C18 | HIGH | `blockingFindings` trusted the stored `tier`, so relabelling a violation to `'B'` allowed the merge | inverting the Tier B test |
| C19 | MEDIUM | Empty `livePolicies` indistinguishable from a failed policy read; `inputsHash([])` matched | delegated decision-boundary audit |
| C20 | MEDIUM | `storageError` / `error.message` rendered to the user in Bitbucket | delegated decision-boundary audit |

### The two defects worth reading twice

**C12 and C17 share a shape**: a validator that checks a thing exists rather than checking that it is
sound. C12 checked brackets were balanced; C17 checked arrays were arrays. Both read as "validation
present" and both failed open. The lesson recorded in the review: validation must be tested by
enumerating what it *rejects*, not by confirming it exists.

**C18 was found by inverting an existing test.** The test said "Tier B does not block"; the defect
was that a forged `'B'` could make it block *as an allow*. The test was correct and the code was
correct; the untested direction was not.

### Not measured, and why

- **AC1.4 coverage** — measured now (99.40% lines). No tool was added; Node has coverage built in.
- **Concurrency under real parallelism** — the invariants are tested as *interleavings of the pure
  decision function* (stale-vs-fresh, sibling PR, duplicate invocations, wrong-policy analysis). There
  is no threading or async in the core, so this is the whole surface. Real concurrent invocations
  against live storage are **NOT TESTED** and need a deploy.
- **Everything platform-related** — timeout, memory, bundle size, Premium entitlement, live payload.
  `forge build` was not run: it requires authentication, which this session is not permitted to
  attempt.
