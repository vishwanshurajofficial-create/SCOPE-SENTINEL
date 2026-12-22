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

---

## 2026-11-20 — M4 adapter

### What was retrieved (no auth needed)

```
$ fetch-api-operation GET …/src/{commit}/{path}   → x-atlassian-oauth2-scopes: read:repository:bitbucket
$ fetch-api-operation GET …/diffstat/{spec}       → x-atlassian-oauth2-scopes: read:repository:bitbucket
$ fetch-api-operation GET …/pullrequests/{id}     → read:pullrequest:bitbucket
$ fetch-api-operation GET …/pullrequests/{id}/diffstat → 302 only
```

Consequence: the manifest's single `read:pullrequest:bitbucket` scope could never have read a changed
file. `read:repository:bitbucket` added.

### Measured (LOCAL)

```
$ npx tsc --noEmit                          → exit 0
$ node --test test/*.test.ts                → 126 pass, 0 fail, 0 skipped
$ node scripts/validate-manifest.mjs        → VALID; negative control rejected
```

### Not run, and why

```
$ forge login / forge deploy                → NOT RUN. Requires interactive authentication that this
                                              session is not permitted to perform.
```

So: no deploy, no live PR, no claim that the adapter works against Bitbucket. Everything below the
HTTP boundary is unproven on the platform.

---

## 2026-11-20 — M4 end-to-end pipeline and storage hardening

### Why storage changed

The single-value snapshot shape had a measured limit problem, not a theoretical one. Fixtures built
from the real analyser and evaluator:

```
500 files / 20 500 verdicts → snapshot 3 761 960 B
documented KVS single-value limit → 240 KiB (245 760 B)
```

15.7× over. Chunking was forced by the platform, so the constraint is recorded rather than designed
around twice.

### Measured (LOCAL)

```
$ npx tsc --noEmit                                 → exit 0
$ node --test test/*.test.ts                       → 220 pass, 0 fail, 0 skipped
$ node --test --experimental-test-coverage         → 98.73% lines, 93.18% branch, 97.89% funcs
$ node scripts/validate-manifest.mjs               → VALID; negative control rejected
$ node scripts/bench-pipeline.mjs 20               → 22 requests, 1 chunk, 2 writes, 2 reads
$ node scripts/bench-pipeline.mjs 200              → 202 requests, 1 chunk, 2 writes, 2 reads
```

Chunked persistence of the same four fixtures (test/snapshotStore.test.ts prints this table):

```
20 files / 820 verdicts     snapshot 149 110 B  manifest 1 191 B   1 chunk  largest 148 280 B
200 files / 200 verdicts    snapshot  37 250 B  manifest 1 191 B   1 chunk  largest  36 420 B
500 files / 20 500 verdicts snapshot 3 761 960 B manifest 2 676 B  23 chunks largest 163 837 B
1000 files / 1000 verdicts  snapshot 183 650 B  manifest 1 262 B   2 chunks largest 163 788 B
```

Every value is under 240 KiB, every manifest under 3 KB, and the 500-file case — the one that could
not be stored at all before — is now 23 chunks.

### Introduced defects, found and fixed, in order

| # | Defect | Fix |
|---|---|---|
| C26 | **Rename out of a protected directory bypassed both `PROTECTED_PATH` and the change contract.** The diffstat reports a rename only as its new path, so `src/pay/charge.ts → docs/charge.ts` never presented the old path to any path rule. | `ChangeMeta.oldPath` records the previous path; the change set carries it as a deletion as well as the new path as a modification. |
| C27 | **A binary file with an analysable extension was skipped, not failed.** If `/src/` said "binary" for a `.ts` file, its imports were never examined and the analysis could still be `COMPLETE`. | It now sets `sourceError`, which makes the analysis `INCOMPLETE`. |
| C28 | **`chunkVerdicts` was quadratic.** It re-serialised the candidate chunk per verdict: ~4 s on the 20 500-verdict fixture. | Running byte total: `emptyBytes(seq) + Σ(serializedBytes(v) + 1)`, which is exactly what `JSON.stringify` produces. |
| C29 | **`store.rows.size` assertions broke** once chunks added rows. | `manifestRows()` filters to `snapshot.` keys; the tests assert on evidence, not on row count. |
| C30 | **The stale-evidence test read the raw row**, which is now a manifest. | It goes through `load()` and asserts `STALE_REVISION`, which is the property that matters. |
| C31 | **A concurrency test built its second snapshot by overwriting `sourceSha` after hashing.** `snapshotId` no longer matched, so `publish` rejected it. | The fixture takes `sourceSha` as a parameter, so both snapshots are built correctly before hashing. |

### KVS facts verified this session

Retrieved 2026-11-20 from `limits-kvs-ce`, `storage-reference/kvs-api` and
`storage-reference/kvs-transactions`, and from the installed `@forge/kvs@2.1.2` typings. Recorded as
V26–V35 in `docs/verification-ledger.md`. The three that shaped the design:

- value limit 240 KiB raw; key charset excludes `|`, `/`, `@`, `#`
- request sizes are rounded up to 10 KB, so a 163 837-byte chunk costs 17 write units
- a transaction is ≤25 operations and ≤4 MB, and Forge prepends an app+installation identifier to
  every key (which resolves U10)

### Not run, and why

```
$ forge login / forge deploy / forge lint on the platform   → NOT RUN.
                                              Requires interactive authentication that this session
                                              is not permitted to perform.
```

```
$ node -v → v24.21.0    vs engines >=24.22.1               → local Node is below the floor.
                                              The CLI cannot run without an isolated Node.
```

So: still no deploy, no live PR, no live KVS call. The storage measurements above are a fixture store
and a local `TextEncoder`. Nothing in this section is evidence about Forge storage latency, the 240 KiB
limit's real serialisation, or whether Bitbucket aborts the merge.

### Static analysis

```
$ scripts/run_static_analysis.sh .
   fsrt      v0.1.1    completed   0 findings    scanned: [""]   ← coverage gap, not a clean result
   opengrep  v1.16.2   completed   305 findings  all inside .{agents,claude,gemini,github,codex}/skills/
                                                  forge-security-review/evals/fixtures/
   app code (src/, test/, scripts/, manifest.yml) → 0 findings
```

The 305 hits are the security skill's own deliberately-vulnerable eval fixtures, scanned because they
are vendored copies inside the repository. Filtering to app code gives zero. FSRT's `"scanned": [""]`
means it did not report what it analysed, so its zero is not a pass. Detail in
`docs/M4-SECURITY-REVIEW.md`.


---

## 2026-11-21 — M4 storage hardening, closing pass

Starting state was 5 failing tests, all in `test/decide.test.ts`, `test/evaluate.test.ts` and
`test/security.test.ts`. Every one of them encoded the *old* semantics `isComplete([]) === true` and
`deriveDecision([], true) === 'PASS'`, which an earlier security fix had correctly tightened to
`INCOMPLETE` (zero verdicts means "nothing was evaluated"). The fixtures, not the code, were stale.
They were repaired by giving each fixture a decided non-blocking verdict rather than by weakening the
`isComplete` guard.

### Changed

- **`src/core/policy/evaluate.ts`** — extracted `isBlockingVerdict`, so the aggregate's `blocking`
  flag and `blockingFindings` use one predicate. Two copies of that rule was the drift risk.
- **`src/core/evidence/manifest.ts`** — `RuleAggregate` now carries `severities`, `blocking` and a
  capped, sorted `sample` of representative `path:line` locations (`REPRESENTATIVE_LIMIT = 5`).
  Still bounded by rule count, not PR size.
- **`src/forge/snapshotStore.ts`** — `publish` now refuses an over-limit chunk by name *before any
  write*, then verifies every chunk (hash, root, count) *before* publishing the manifest. A corrupted
  or dropped chunk therefore cannot produce a manifest that names it. Read count is now
  `2 × (chunks + 1)`; that is the measured price of the guarantee, recorded rather than hidden.

### Measured (LOCAL)

```
$ npx tsc --noEmit                        → exit 0
$ node --test test/*.test.ts              → 231 pass, 0 fail, 0 skipped
```

```
20 files / 820 verdicts      snapshot 149 110 B  manifest 1 246 B   1 chunk   largest 148 280 B
200 files / 200 verdicts     snapshot  37 250 B  manifest 1 246 B   1 chunk   largest  36 420 B
500 files / 20 500 verdicts  snapshot 3 759 460 B manifest 2 804 B  23 chunks  largest 163 795 B
1000 files / 1000 verdicts   snapshot 183 650 B  manifest 1 317 B   2 chunks   largest 163 788 B
```

KVS operations (fixture store, not KVS): 1 chunk → 2 writes / 4 reads, ≈16 write units; 23 chunks →
24 writes / 48 reads, ≈369 write units of 4000/minute. Local publish 440–560 ms and load+verify
105–131 ms for the 500-file case; those are hashing and JSON, not platform latency.

### Added tests

`test/snapshotStore.test.ts`: the extended aggregate (severity, blocking flag, bounded sample); the
sample cap at 500 findings; ADVISORY-only is not blocking; exact-budget and one-byte-over chunk
boundaries; multibyte-at-budget; a chunk that cannot be read back blocks *before* the manifest
exists; a chunk corrupted between write and read-back blocks likewise; an over-limit chunk is named
and nothing is written; a manifest forged in place after publication is detected; and an exhaustive
compaction-invariant matrix (every status × kind × severity × completeness × count 0–4 at three
budgets) proving `deriveDecision`, `isComplete` and the blocking count are unchanged.

`test/pipeline.test.ts`: split the old single "silently drops writes" test into a chunk-read-back
failure (`STORAGE_ERROR`) and a manifest-only dropped write (`NO_SNAPSHOT`), since the two now fail at
different stages.

### Not run, and why

```
$ forge login / forge deploy              → NOT RUN. Interactive auth this session cannot perform.
```

So: no deploy, no live PR, no live KVS call. Every storage number above is a fixture store and a
local `TextEncoder`. Nothing here is evidence about Forge storage latency, the 240 KiB measurement
boundary (U29), or the transaction payload edge (U26).

### Follow-up: log fields

The invocation log now also carries `correlationId` (the storage identity) and per-rule aggregates
(counts, severities, blocking flag, up to five `path:line` samples), so a log line can be matched to a
stored row and a large PR's shape is visible without copying verdict payloads into logs. Verified
locally: the emitted line parses, contains no source text, and the `no-db` aggregate reads
`{"verdicts":3,"violations":3,"files":3,"severities":["BLOCKING"],"blocking":true,"sample":[...]}`.

## 2026-12-20 — Phase 4 approval-ledger integrity (final gates)

All commands below were run in the project root after the last code and test edit. They are local
Node runs against fixture stores and fixture Jira/Confluence responses. No Forge runtime, KVS call,
live Bitbucket request or deploy was involved.

### Baseline before Phase 4 edits

- `npm test`: 392 tests, 379 pass, 13 fail (all in `test/pipeline.test.ts`).
- `npm run typecheck`: exit 2, six pre-existing fixture errors in `test/pipeline.test.ts`.
- Frontend typecheck: exit 0. The frontend source and built assets were hashed before any work.

### Final gates (actual)

```
$ npm run typecheck                      → exit 0
$ npm test                               → exit 0; tests 718, pass 718, fail 0, skipped 0
$ npm run validate                       → exit 0
  manifest: VALID against @forge/manifest full schema
  self-check: invalid trigger correctly rejected (validator is live)
$ cd static/scope-sentinel-ui
$ npm run typecheck                      → exit 0
$ npm run build                          → exit 0
$ npm run build:forge                    → exit 0
$ git diff --check                       → exit 0
```

Targeted counts from the same tree: `test/approvalLedger.test.ts` 281/281,
`test/approvalFlow.test.ts` 32/32, `test/productionMerge.test.ts` 13/13,
`test/policySource.test.ts` 23/23, `test/adminService.test.ts` 36/36,
`test/manifest.test.ts` 8/8.

### Frontend preservation (measured)

- 21 frontend source files: `sha256sum -c` against the pre-Phase-4 snapshot passed after all runs.
- 25 build files: the local-target build was run, then the Forge-target build. The resulting
  `static/scope-sentinel-ui/build` matched the pre-Phase-4 snapshot file-for-file (`sha256sum -c`
  exit 0). Baseline assets restored: `index-CKsNY9lY.js` `56c9e547…`, `index-Di7x5lE5.css`
  `646f4efd…`, `index-Dqyf5nOg.js` `35ed4abf…`, `index-mp6Jc4wF.js` `06d9a023…`.
- No frontend source file was edited in Phase 4. The frontend remains untracked at baseline.

### What the gates exercise

Production merge path (`bitbucket:mergeCheck` → `mergeCheck.handler` → `forgePolicySource` →
`readPolicy` → `verifyPolicyWithLedger` → `resolveApprovalLedger`) against an in-memory store with
`FAIL_IF_EXISTS`/`OVERRIDE`, fixture transport and fixed clock: approved read, revoked read, missing
event, missing mapping, missing store, changed policy after approval, tampered event, repository,
issue and page isolation, production default/factory wiring, and the policy-error log redaction.

Approval/revocation and allowlist flows: marker race during approval, four partial-write paths,
readback failures, retry repair, revocation precedence, idempotent revocation, commit-boundary
authority re-checks, malformed allowlist refusal without overwrite, and the resolver's unfiltered
`initializeApprovers` payload.

`test/approvalLedger.test.ts` covers schema v2 exact-key parsers, cross-record checks, digest
binding for every approval-relevant field, wrong property versions and allowlist parsing.

### Audit follow-ups closed in this pass

- C45 (Phase 4 state; superseded in Phase 4.2): read-only resolver handlers required only a signed-in
  account. Docs stated this instead of claiming repository-admin checks on every handler; the
  residual read exposure was recorded. Phase 4.2 closed it in code — see the final section.
- C46: the merge `policy_error` log records only `errorCode` and `stage`; regression test asserts no
  account ids or stored rule text.
- C47: docs and error text no longer say a malformed allowlist can simply be re-initialized in-app;
  its key must be removed out-of-band first. `initializeApprovers` still refuses to overwrite.
- C48: `initializeApprovers` takes the payload array intact; a mixed list is rejected, not filtered.
- Allowlist comments now say readback cannot detect a lost update, matching the docs.
- `revokedReadiness` returned placeholder policy counts on the revoke success response; recorded as
  a low, non-security residual in `docs/PHASE-4-FINAL-REPORT.md`. Corrected in Phase 4.2.

### Not run, and why

```
$ forge login / forge deploy            → NOT RUN. No deployment is authorised in this task.
$ live merge check on a real PR         → NOT RUN. No Forge runtime or test installation here.
$ live KVS concurrency / conditional passes → NOT RUN. Only the documented per-key fixture semantics.
$ live Confluence property write/version → NOT RUN. The self-referential approval property write is unverified.
```

So these gates do not establish production readiness. They establish that the local code path,
parsers, state transitions and production wiring behave as tested, and that the frontend baseline is
preserved. Live assumptions and residual limits are listed in `docs/PHASE-4-FINAL-REPORT.md` (F).


## Phase 4.2 — fast-track security closure (2026-12-20)

Baseline: Phase 4 green, 718 tests passing, 0 failing, 0 skipped. All work stayed on
`ui/obsidian-signal-custom-ui`; no commit, push, deploy or installation was performed.

### What changed

- **C45 read authorization (resolved in code, live unverified).** `getConfiguration`,
  `getApprovalStatus` and `validateConfiguration` now require effective repository `admin` or current
  allowlist membership, resolved before any mapping, ledger, Jira or Confluence read. Denied callers
  get a fixed detail and no sensitive read. Non-admin allowlisted approvers receive a minimized view:
  saved mapping, safe policy metadata, governance status and fixed detail; approval ids, references,
  digests, approver/revoker account ids and raw verification errors are omitted. Repository admins
  keep full detail. Non-admin approvers may validate only the saved mapping; arbitrary-target
  validation is admin-only. Approve/revoke responses are minimized for non-admin approvers too.
- **Bootstrap from Overview.** New `InitialSetupPanel` offers a first mapping
  (validate → save only when source is `READY`) and a first approver (`addApprover`, then an
  explicitly confirmed `initializeApprovers` for that one account only when the backend reports the
  list absent). It never approves, reads the allowlist, removes members, or re-points a saved
  mapping. No backend operations were added.
- **P3 fixes.** Merge facts-read and outer-catch logs no longer include raw exception text/stacks and
  return fixed messages (C49); revoked-readiness placeholders replaced with honest `checked:false`
  detail; allowed KVS transaction wording corrected (no conditional transaction/CAS across plain
  keys); stale approval copy corrected (C44); C45/bootstrap docs and operator runbook updated.
- **KVS conditional-transaction spike (report only).** Conditions apply only to Custom Entity Store
  records (not configured); plain-key transactions are unconditional and transaction `.set` has no
  `FAIL_IF_EXISTS`. No exactly-one-winner/concurrency guarantee was added or claimed.

### Gate run

```
$ node --test test/approvalFlow.test.ts test/adminService.test.ts test/adminAuthorization.test.ts \
    test/productionMerge.test.ts test/pipeline.test.ts test/frontendGovernance.test.ts
  → 165 pass, 0 fail, 0 skipped (includes C45, minimization, merge-redaction and setup-helper tests)

$ npm run typecheck                 → exit 0
$ (static/scope-sentinel-ui) npm run typecheck → exit 0
$ (static/scope-sentinel-ui) npm run build      → local target built
$ (static/scope-sentinel-ui) npm run build:forge → Forge target built
$ npm test                          → 732 pass, 0 fail, 0 skipped (baseline 718; +14 tests)
$ npm run validate                  → manifest VALID
```

Static review confirmed: no new manifest scopes (`storage:app` and `read:page:confluence` only; no
write scope, no `app.storage`), no direct `@forge/bridge` import or `invoke()` in the setup panel, no
approve/revoke/remove path in it, no raw exception text in the merge outer catch, and the stale
approval copy no longer appears in source or the served bundle.

### Not run

```
$ forge whoami / install list / environments list / version list → BLOCKED before any API call.
  The Forge CLI failed on the Node version check with the project Node; with a compatible Node
  (v24.22.3) macOS keychain access hung. No installation was inspected and no deployed code was
  validated.
$ live U34/U35, live KVS races, live Confluence property-version write → NOT RUN.
$ commit / push / deploy / install → NOT AUTHORISED AND NOT RUN.
```

Release verdict: code complete and locally green for the scoped fixes; **not release-ready to
production** until a live development installation validates U34/U35, read authorization (including
effective permissions and minimized views), setup flow, KVS race semantics and Confluence property
versioning. See `docs/PHASE-4.2-FINAL-REPORT.md`.
