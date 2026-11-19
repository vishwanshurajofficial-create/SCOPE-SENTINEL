# M3 Security Review — SCOPE-SENTINEL

Date: 2026-11-19. Scope: `src/core/**` and `src/forge/mergeCheck.ts` as of commit `c0caec8`.
Method: targeted adversarial testing (not a read-only review), plus a delegated audit of the M1
policy core, plus direct probing of the M2 parser with hostile inputs.

Every finding below was reproduced before it was fixed, and every fix has a regression test in
`test/security.test.ts` or `test/decide.test.ts`. Nothing here is a hypothetical.

**No finding in this document was verified against a deployed Forge runtime.** Everything is local.

---

## Findings

### C1 — CRITICAL — Stack exhaustion on deeply nested source (FIXED)

`analyzeSource` called `ts.createSourceFile` without a guard. Input such as
`'('.repeat(5000) + '1' + ')'.repeat(5000)` makes the TypeScript parser exceed the call stack and
throw `RangeError: Maximum call stack size exceeded`.

Impact: the merge check runs inside a serverless function on attacker-controlled PR content. An
uncaught throw becomes a platform failure, not a decision. The practical result was a crash rather
than a block — and a crash is not a governed outcome even if Bitbucket treats it as a failure.

Evidence: `test/security.test.ts` → *deeply nested source does not crash the parser* (failed with
the RangeError before the fix).

Fix: the parser call is wrapped; a parse abort returns `imports: null` plus a named parse error, so
the file becomes `INCOMPLETE` and the decision blocks.

Residual risk: this converts a crash into a block for *this* nesting shape. Very large files still
consume proportional CPU. There is no per-file byte cap yet — see **OPEN-1**.

---

### C2 — HIGH — Ambiguous expiry timestamps (FIXED)

`expiresAt` and `authorizedBy.at` were validated only with `Date.parse`, which accepts
`'2026/12/31'`, `'next tuesday'` (in some engines) and — worse — treats `'2026-12-31'` as **UTC**
midnight but `'2026-12-31T00:00:00'` as **local** midnight. The same authored expiry could therefore
land hours earlier or later depending on the reader's timezone, and a contract could stay
"ACTIVE" past the moment its author intended, or expire early.

Impact: an authorization window is a security control. A timezone-dependent one is not a control.

Evidence: `test/security.test.ts` → *expiresAt must be a real ISO 8601 timestamp* and *a date-only
expiry is rejected*, both of which failed before the fix.

Fix: `requireIsoInstant` — a strict regex demanding a full timestamp with an explicit `Z` or
`±HH:MM` offset, applied to every instant field.

---

### C3 — HIGH — Snapshot identity not bound to the merge subject (FIXED)

`decideMerge` verified that a snapshot was internally consistent but never checked **whose** work it
described. A correctly-signed snapshot for another pull request, another repository, or an earlier
commit of the same PR verified successfully and was read as an allow.

Impact: this is precisely the invariant the mission forbids races from breaking — a stale analysis
producing an allow. It was reachable without any race at all: a stale row left in storage was
enough, because the cache key was never compared to the merge being attempted.

Evidence: `test/decide.test.ts` → *a snapshot for another pull request, repo or workspace blocks* and
*a snapshot for an older commit of the same PR blocks as stale*.

Fix: `subject: { pr, sourceSha }` is now a required input; identity is compared before any other
check. New reasons: `WRONG_SUBJECT`, `STALE_REVISION`.

---

### C4 — MEDIUM — Snapshot id was not deterministic (FIXED)

`identityOf` hashed `analyzedAt` and `trigger.eventId`. Two analyses of identical inputs produced
different ids, so the claim "a duplicate webhook is a harmless no-op write" was false: every retry
wrote a new row.

Impact: not a bypass, but it defeats deduplication and makes replay detection impossible to
implement later on top of this schema.

Fix: the hashed set is now explicit and documented in `snapshot.ts`. Provenance is excluded;
decision-bearing fields are included.

---

### C5 — MEDIUM — `inputsHash` was recomputed rather than authenticated (FIXED)

The hash input included `inputsHash(input.policies)` computed from the policies rather than the
stored `inputsHash` field. Editing the stored field was therefore invisible to `verifySnapshot`.

Impact: a tampered `inputsHash` would pass integrity verification and then be compared against live
policy in the decision — which happened to still block, by luck of ordering rather than design.

Fix: the stored `inputsHash` participates in the hash. `buildSnapshot` computes it once, so the two
cannot disagree.

---

### C6 — MEDIUM — Verdict order changed the snapshot id (FIXED)

Findings are a set, but they were hashed as an ordered array. Reordering the same findings produced
a different id.

Impact: idempotency broke for any analyser change that altered traversal order, producing spurious
re-analysis and spurious blocks.

Fix: verdicts are sorted on a stable composite key before hashing.

---

### C7 — MEDIUM — Malformed stored evidence threw instead of blocking (FIXED)

`identityBlocker` read `snapshot.pr.id` before validation. A corrupt row produced an uncaught
`TypeError`.

Impact: a corrupt row crashed the check rather than blocking. Fail-closed held only because the
platform treats a throw as failure; the decision function itself was not total.

Fix: `validateSnapshot` runs before any field is read; the throw is caught and mapped to
`MALFORMED`.

---

### C8 — LOW — Backslash in globs accepted (FIXED)

A glob containing `\` was accepted and then never matched anything on POSIX.

Impact: a Windows-authored policy would silently protect nothing. Silent non-enforcement.

Fix: `validateGlob` refuses backslashes.

---

### C9 — LOW — Vacuous test assertion (FIXED)

`assert.notEqual(analysis.imports?.length, 0)` passes when `imports` is `null`, i.e. when the import
set is unknown. The test asserted nothing in exactly the case it was written to catch.

Fix: the test now asserts the actual specifier list.

---

### C10 — MEDIUM — Contract `version` was unvalidated (FIXED)

`compile()` did not check `source.version`, and `Number.isInteger` was not applied to `record.rules`
being an array before use. Covered by new tests; both now throw.

---

### C11 — MEDIUM — `canonicalJson` conflated distinct values (FIXED)

`JSON.stringify(NaN)` is `"null"`, `JSON.stringify(Infinity)` is `"null"`, and an array containing
`undefined` joins to the empty string. So `{a: NaN}` and `{a: null}` canonicalised identically, and
`[undefined]` canonicalised as `[]`.

Impact: two semantically different policies could produce the **same content hash**. The content
hash is what `POLICY_CHANGED` compares against, so a policy edit landing on a conflated value would
not be detected as a change.

Severity: MEDIUM rather than HIGH because policy rules are validated field-by-field before hashing,
so a `NaN` cannot currently reach a hashed field through `compile()`. The hole is in the shared
serialiser, which is also used for snapshot identity — a future caller could reach it.

Fix: `canonicalJson` now throws on `undefined` and on non-finite numbers. Tests assert the throw and
that `{a: 1}` and `{a: null}` differ.

---

## Second pass — delegated adversarial audit of the M1 policy core

The audits below were run against the code as fixed above, by an independent reviewer instructed to
find false negatives. Each was reproduced before it was fixed.

### C12 — CRITICAL — `validateGlob` accepted globs that match nothing (FIXED)

The validator checked bracket *pairing* but never *content*. All of these were accepted and then
matched no path at all:

| Accepted glob | Effect |
|---|---|
| `src/[]/**` | empty character class — matches nothing |
| `src/{}/**` | empty alternation — matches nothing |
| `src/[z-a]/**` | reversed range — matches nothing |
| `src/**/` | trailing slash — matches nothing |

Reproduced: `PROTECTED_PATH path:'src/[]/**'` with a changed file `src/billing/x.ts` produced zero
findings and zero blocking findings, so the decision could PASS. This is the same silent-pass class
as the unclosed-bracket defect, which had been "fixed" by pairing checks that did not go far enough.

Fix: `validateGlob` rejects empty classes/alternations, reversed ranges and trailing slashes. Valid
classes (`[a-z]`) and alternations (`{a,b}`) still pass.

### C13 — HIGH — Directory-replacement bypass survived for metacharacter prefixes (FIXED)

`matches()` added a fallback so `src/billing/**` covers a file named `src/billing`, but compared the
prefix by **string equality**. For `src/*/secrets/**` the prefix is the literal text `src/*`, so a
file added at `src/billing/secrets` was not covered. Reproduced: zero findings for a protected path.

Fix: the prefix is matched **as a glob**. Regression test adds a file exactly at the protected
directory for a metacharacter prefix.

### C14 — MEDIUM — `imports: undefined` read as "imports nothing" (FIXED)

`undecidable()` tested `=== null`; the loops used `?? []`. A `ChangedFile` with `imports` absent — an
adapter bug, not a legitimate state — therefore produced zero findings instead of INCOMPLETE.

Fix: `undefined` is treated as unresolved. `ChangedFile` remains an unvalidated boundary by design
(the adapter is responsible), but the evaluator no longer fails open on it.

### C15 — MEDIUM — `FORBID_IMPORT` did not cover subpaths (FIXED)

`import specifier === rule.module` meant banning `@acme/db` still permitted `@acme/db/internal`.
Both import the same package.

Fix: `samePackage()` — exact match or `module + '/'` prefix. A lookalike such as `@acme/dbx` is
still not matched. Applied to `DEPENDENCY_RESTRICTION` as well.

### C16 — MEDIUM — An empty changed-file list passed as "no violations" (FIXED)

`evaluatePolicy(policy, [])` returned `[]` for every rule. A failed or empty diff enumeration was
therefore indistinguishable from "this PR changed nothing", and the decision could PASS.

Fix: zero changed files yields one `INCOMPLETE` verdict per Tier A rule.

### INFORMATIONAL — accepted, not changed

- `[]]` is a valid character class for `]` and is *rejected* by `validateGlob`. This fails closed
  (the policy author sees an error), so it is left as-is.
- `DEPENDENCY_RESTRICTION` is over-scoped: one unresolved file anywhere makes the rule INCOMPLETE,
  even outside `allowedInto`. Over-blocking, not a hole.
- `contentHash: ''` is rejected by `requireString`; `contentHash: undefined` yields INCOMPLETE, never
  VERIFIED; `contentHash: null` is a VIOLATION. Checked, no defect.


---

## Third pass — delegated audit of the decision boundary

### C18 — HIGH — A stored `tier` could downgrade a violation to an allow (FIXED)

`blockingFindings()` filtered on `v.tier === 'A'`. A snapshot is untrusted data, so a stored
`PROTECTED_PATH` **VIOLATION** relabelled `tier: 'B'` was skipped and the merge allowed.

Found by inverting the existing Tier B test: that test asserted a Tier B verdict does not block, so
the reviewer asked what a forged tier would do to a Tier A verdict.

Fix: the tier is derived from `kind` via `tierOf(v.kind)`, never read from the stored field. Both
directions are tested — a fake Tier B verdict is ignored, and a `PROTECTED_PATH` verdict labelled
`'B'` still blocks.

### C19 — MEDIUM — A failed policy read was indistinguishable from "no policies" (FIXED)

`inputsHash([])` is a perfectly good value, so a policy read that failed and yielded `[]` matched a
snapshot analysed against no contracts — an allow produced by an infrastructure failure.
`storageError` existed for the evidence read; there was no equivalent for the policy read.

Fix: `DecisionInput.policyError`, checked before the freshness comparison. Tested with a row that
otherwise allows.

### C20 — MEDIUM — Internal detail was rendered to the user (FIXED)

`decideMerge` interpolated `storageError` into the message and `handler`'s catch returned
`error.message`. Both are shown to the developer in Bitbucket.

Fix: messages state the outcome only; the diagnosis stays in `reason` and the structured server log.
An existing test asserted the leaking behaviour (`/ECONNRESET/`); it was changed, and that change is
part of the finding — the test encoded the defect.

### C21 — LOW — Documented gap: adapter duty for `subject`

`decideMerge` binds snapshot→`subject`, not snapshot→"the revision Bitbucket is about to merge". The
adapter must fetch the source SHA, and a PR can be pushed to between that fetch and the merge.

Status: **NOT FIXED — not fixable in the pure core.** Recorded as an explicit adapter obligation
below. The exposure is bounded by the platform re-invoking `on-merge` at merge time (V10), so the
window is one invocation.

---

## Adapter contract (required of the M4 adapter layer)

The decision engine is sound only if the adapter supplies the real subject:

1. `subject.pr` and `subject.sourceSha` are read from the Bitbucket API **during** this invocation,
   never from a cache or module scope.
2. If the source SHA cannot be read, return a block — never call `decideMerge` with a guessed subject.
3. A failed policy read sets `policyError`, not `livePolicies: []`.
4. A throw from `decideMerge` is not swallowed.
5. Persisting a snapshot is best-effort: a write failure must not turn a block into an allow.

**None of 1–5 is verified.** The adapter does not exist yet (M4). Recorded so M4 can be reviewed
against it.

---

## Verified-as-correct (tested, not assumed)

| Property | Evidence |
|---|---|
| A Tier B rule can never block | `compile` rejects Tier B at `BLOCKING`; `blockingFindings` derives tier from `kind`, so a forged `tier` field is inert (C18) |
| A stored tier cannot downgrade a Tier A violation | tested in `test/decide.test.ts` (C18) |
| A policy-read failure blocks | tested with a row that otherwise allows (C19) |
| User-visible messages carry no infrastructure detail | tested in `test/decide.test.ts` and `test/security.test.ts` (C20) |
| An ADVISORY finding never blocks | `blockingFindings` filters on severity; tested |
| A PASS carrying a blocking violation is refused | belt-and-braces check in `decideMerge`; tested |
| Distinct policies cannot share a content hash through JSON coercion | `canonicalJson` refuses `NaN`/`Infinity`/`undefined`; tested (C11) |
| Forged `analyzerVersion`/`compilerVersion` is detected | versions are inside the hash; tested |
| `export = require('x')` is detected | regression test |
| BOM, CRLF, shebang do not hide imports | regression test |
| A template literal with a substitution is `null`, never `[]` | regression test |
| The pure core imports no `@forge/*`, no network, no filesystem | `test/architecture.test.ts`, with a negative control proving the scanner works |

Note on prototype pollution: `canonicalJson` iterates `Object.entries` of a rebuilt object, so a
polluted `Object.prototype` adds no keys. This is reasoned from the code, **not** covered by a test —
the only plausible vector would be `JSON.parse` of a payload containing `"__proto__"`, which creates
an own property rather than mutating the prototype. Recorded as INFORMATIONAL.


---

## Open risks — NOT fixed, with reasons

### OPEN-1 — MEDIUM — No per-file or per-PR size cap

Analysis cost is linear in input. Measured locally: 20 000 imports parse in ~50 ms; 200 × 600-line
files in ~154 ms. A hostile multi-megabyte file inside a single PR could still exceed the function
timeout.

Status: **NOT FIXED.** The correct cap depends on the platform timeout (U2), which is unmeasurable
without a deploy. Guessing a cap would be a fabricated constant. The mitigation is already
fail-closed: a timeout produces no snapshot, and no snapshot blocks.

### OPEN-2 — HIGH — `transitionId` is trusted, not verified

`authorizedBy.transitionId` is required, but **nothing verifies it came from a real Jira
transition**. It is a claimed identifier. Verifying it requires calling the Jira changelog API and
checking that the transition author held approver permission at that time (U13).

Status: **NOT FIXED — out of M3 scope.** It is an adapter-layer capability, not a core decision.
Recorded here rather than implied fixed. The contract validator is honest that a comment is not an
authorization, but it cannot itself prove a transition happened.

### OPEN-3 — MEDIUM — Storage forgery is detectable, not prevented

Anyone who can write the storage row can write a *self-consistent* one: recompute the id and it
verifies. The id detects inconsistent edits only.

Status: **by design, and documented.** Real protection is the merge check recomputing `inputsHash`
from live policy, which a storage writer cannot predict without controlling policy too. No claim of
immutability is made anywhere in the code or docs.

### OPEN-4 — MEDIUM — Premium entitlement for a Required check is unknown (U1)

Whether a Required merge check blocks on a non-Premium plan is unverified. If it does not, the
entire enforcement thesis fails on free plans.

Status: **NOT TESTED — needs a deployed app and a workspace.**

### OPEN-5 — HIGH — The `typescript` bundle is 23 MB (U3)

If the Forge bundler cannot ship a 23 MB dependency, the analyser cannot run in-function and needs a
Remote backend — which contradicts the zero-cost constraint.

Status: **NOT TESTED — needs a deploy.** This is the largest single risk in the project.

### OPEN-6 — LOW — Replay of a legitimate snapshot

A valid snapshot for the exact (pr, sourceSha) can be read many times; that is the design, not a
flaw. Cross-PR and cross-workspace replay is blocked by C3's fix. Cross-*tenant* isolation is U10
and unverified.

---

## Threat-model boundaries this review did NOT cover

- Forge runtime isolation, network egress, secret handling (no secrets exist in the core).
- Bitbucket's own authn/authz around who may configure a Required check.
- The Confluence page truthfulness: a human approver can approve a malicious policy. The system
  detects *change*, not *intent*.
- Denial of service at the platform layer (webhook floods, API rate limits).
