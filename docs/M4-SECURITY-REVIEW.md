# M4 Security Review — SCOPE-SENTINEL

Date: 2026-11-20. Scope: `src/forge/**` (payload, Bitbucket client, policy source, storage boundary,
entry point) and the core it calls (`src/core/pipeline.ts`, `src/core/findings.ts`,
`src/core/evidence/manifest.ts`).
Method: the deterministic layer first (FSRT + OpenGrep with the packaged Forge rule packs), then a
manual source-to-sink review of every reachable entry point, then adversarial reasoning about the new
storage protocol.

**No finding in this document was verified against a deployed Forge runtime.** Everything is local.

---

## 1. Coverage, and what it is worth

`security-audit-artifacts/static-analysis-summary.json`:

| Tool | Version | Status | Findings | What that means |
|---|---|---|---|---|
| FSRT | v0.1.1 | completed | 0 | **Not a clean result.** `report.json` says `"scanned": [""]` — it does not report which files it analysed. Treat as a coverage gap. |
| OpenGrep | v1.16.2 | completed | 305 (202 ERROR, 103 WARNING) | All 305 are inside vendored copies of the security skill's own eval fixtures (`.agents/`, `.claude/`, `.gemini/`, `.github/`, `.codex/` → `skills/forge-security-review/evals/fixtures/…`). |
| — | — | — | **0** | Findings whose path is under `src/`, `test/`, `scripts/` or is `manifest.yml`. That is the number that matters for this app. |

Files the scanners cover: 549 tracked files, 94 JS + 15 TS by language. The 305 hits are the
deliberately-vulnerable fixtures the rule pack ships with; they are copies of test data, not app code,
and they are scanned because the skill is vendored into the repository rather than installed outside
it.

**Tool coverage gaps, stated rather than glossed:** `npm audit`, Snyk and gitleaks were not run. The
OpenGrep rules are intra-procedural, so a taint path that crosses a helper function is not detected
and had to be traced by hand (§3).

## 2. Confirmed findings

### C26 — HIGH — Rename out of a protected directory bypassed path governance (FIXED)

**Source → sink.** The Bitbucket diffstat reports a rename only as its new path
(`{status: "renamed", new: {path: "docs/charge.ts"}}`). `bitbucket.ts` mapped that to a change whose
`path` was the new one. `checkScope` and every `PROTECTED_PATH` rule read `changed[].path`, so a change
moving `src/pay/charge.ts` to `docs/charge.ts` presented neither path to a protected-directory rule:
the old path was never in the change set, and the new path is outside the protected glob.

**Impact.** A protected file could leave the directory the policy protects and merge clean. This is a
silent pass produced by a legal, ordinary git operation — the worst kind.

**Fix.** `ChangeMeta.oldPath` records `new`'s predecessor; `mergeCheck.ts` expands one diffstat entry
into a deletion of the old path plus a modification of the new one. Two verdicts, both hashed.

**Test.** `test/pipeline.test.ts` → *a rename out of a protected directory is seen as a deletion of
the old path*. It asserts the old path appears in the findings. Before the fix the decision was
`PASS` with no finding naming the old path.

**Residual risk.** A rename *into* a protected path was already caught, because the new path is in the
change set. A rename whose old path left the analysed tree entirely (cross-repository move) is
reported by Bitbucket as a remove plus an add, so it is covered too.

### C27 — HIGH — A binary file with an analysable extension was skipped, not failed (FIXED)

**Source → sink.** `bitbucket.ts` fetched `/src/{sha}/{path}`; if the response looked binary it pushed
the path into `skipped` instead of setting `sourceError`. `mergeCheck.ts` passed `skipped` to
`pipeline.ts` as `notAnalysed`, and `toChangedFiles` gave those files `imports: []` — a *fact* that
produces no `INCOMPLETE`, deliberately, because a genuine binary file cannot hold imports.

**Impact.** A `.ts` file that the API reported as binary — through misdetection, an encoding quirk, or
a crafted file — was treated as having no imports. `FORBID_IMPORT` and `API_CONTRACT_LOCK` saw a clean
file, and the analysis could still be `COMPLETE` and `PASS`.

**Fix.** An analysable extension reported binary is now a `sourceError`, which makes the analysis
`INCOMPLETE` and blocks. Only genuinely non-analysable paths (images, lockfiles) are `skipped`.

**Test.** `test/pipeline.test.ts` → *a source file reported binary produces INCOMPLETE, never PASS*.

**Residual risk.** "Analysable extension" is a fixed list. A novel source extension outside it is
skipped, not analysed. That is a deliberate coverage limit, recorded in the README.

### C28 — MEDIUM — Unbounded work on attacker-controlled file count (MITIGATED)

`MAX_CHANGES = 5000` bounds the diffstat, `content-length` is checked before `text()` so an enormous
file is refused before it is buffered, and `TOTAL_BUDGET_MS = 60_000` bounds wall clock. Every breach
returns `error`, and `mergeCheck` blocks on `facts.error` rather than analysing a partial set.

**Residual risk.** A PR with 4999 small files is within the cap and costs 4999 requests. The 60 s
budget should stop it, but the budget's interaction with the platform timeout is UNKNOWN (U2, U23).

## 3. Storage protocol review — the attack surface this milestone added

The storage layer is new, so it was reviewed as an adversary would. The honest summary: **content
addressing gives detection, not immutability.**

| Question | Answer, with evidence |
|---|---|
| Can a hand-written manifest name chunks that reconstruct a *different* decision? | The manifest carries the decision and provenance; the chunks carry verdicts. `restore()` recomputes `chunkHash` for every chunk and refuses a mismatch with the manifest's hash list, and `evidenceRoot` over the ordered list must match. But a forger who writes a *self-consistent* manifest + chunks controls both. `decideMerge` then recomputes `inputsHash` from **live policy**, and the snapshot must reproduce `snapshotId` over all of it. A forger cannot predict `inputsHash` without the live policy bundle. That recomputation is the actual defence; the hashes only make an inconsistent edit detectable. |
| Can a corrupted, missing, duplicated, reordered or truncated chunk produce PASS? | No. Chunk keys are `chunk.<sha256(canonical chunk)>`, so a substituted chunk is fetched under the wrong hash and `chunkHash(chunk) !== hash` throws. A missing chunk throws in `readChunk`. A duplicated or reordered chunk fails the `seq` check and the per-index hash-list comparison. `verdictCount` must equal the reconstructed length. `load` throws for all of these, `publish` turns the throw into a block, and a throw is never a pass. Tested: *a missing chunk is refused*, *a duplicated chunk is refused*, *a reordered chunk list is refused*, *a corrupted chunk is refused*, *a manifest naming more chunks than exist is refused*. |
| Can a partial write yield a published complete snapshot? | No. Chunks are written first, the manifest last; nothing points at an orphaned chunk. If a chunk write throws, the manifest is not written at all and the *previous* manifest (if any) still names its own old chunks. If the manifest write succeeds but the read-back fails, `publish` returns `snapshot: null` → `NO_SNAPSHOT` → block. Tested: *a failure during manifest publication leaves no readable evidence*, *a chunk write failure leaves the previous manifest intact*, *a store that silently drops writes yields no snapshot*. |
| Can concurrent publications for one revision mix evidence? | For the same `(workspace, repo, PR, sourceSha)` the analysis is deterministic, so both publications write byte-identical manifests and chunks, and last-write-wins is a no-op. For **different** revisions the keys differ (`storeKey` hashes the cache identity, which includes `sourceSha`), so they cannot collide. Tested both. **The residual risk is a store that reorders our writes internally** — there is no cross-key atomicity, and the read-back only proves what was there at the moment it ran. |
| Does chunking ever change the decision? | No. `publish` never influences the decision except by returning the snapshot it read back; `decideMerge` sees a rebuilt snapshot, not the manifest. `identityOf` sorts verdicts before hashing, so reconstruction order cannot affect the id. Tested: *storage shape never changes the decision* and *chunking preserves the decision for every shape in the table* run the four fixtures through `deriveDecision` and through `publish`+`load`+`deriveDecision` and assert equality. |
| Can one KVS value exceed 240 KiB? | `CHUNK_BUDGET_BYTES = 160 KiB`, and `forgeSnapshotStore.set` refuses anything over 245 760 bytes with a named error that becomes a block. A single verdict larger than the budget becomes its own over-budget chunk, which the store refuses rather than the platform throwing opaquely. `serializedBytes` uses `TextEncoder`, so multibyte characters are counted as 2–4 bytes, not 1. The manifest limit is checked **before** any chunk is written, so an oversized manifest never leaves orphans. |

## 4. Log disclosure

The invocation log carries: workspace/repository UUIDs, PR id, trigger, source and destination SHA,
changed/fetched/skipped counts, request count, contract ids, `snapshotId`, a `correlationId` (the
storage identity, so a log line and a stored row can be matched), the findings *summary* string,
evidence volume (chunks, bytes, writes, reads), the per-rule aggregates (counts, severities, blocking
flag, up to five representative `path:line` locations) and per-phase timings.

It carries **no source text, no file contents, no verdict payloads**. The per-rule sample is
`path:line`, not the finding's `detail`, and the aggregates are counts. The full evidence exists only
in KVS; the log is not a copy of it. On an uncaught throw the handler logs the message and stack once
and returns a fixed string, so internal detail never reaches Bitbucket's UI.

**Disclosure note.** `snapshotId` is a hash over the analysis, including policy content hashes. It is
not reversible and does not reveal policy text. `repoFullName` comes from the API response, not from
the payload, and is logged as a label only; identity everywhere else uses the invocation UUIDs.

## 5. Concerns that need runtime verification, not a code verdict

| # | Concern | Why it cannot be settled locally |
|---|---|---|
| N1 | Does the platform's KVS serialisation match `JSON.stringify` closely enough for the 160 KiB budget to be safe? | 160 KiB leaves 80 KiB of headroom (33%), which should absorb escaping differences, but the actual serialiser is UNKNOWN (U29). |
| N2 | Does `store.set` throw on failure, or can it resolve while having written nothing? | Handled either way — `publish` reads back and treats an absent row as absent evidence — but which happens is UNKNOWN. |
| N3 | Is the 4000 read/write unit budget per installation or per app, and does a 23-chunk publication fit alongside normal traffic? | U28. Measured cost is ~400 write units per 500-file publication; nothing live has been observed. |
| N4 | Can a merge-check invocation exceed its platform timeout during a 23-chunk publication plus 202 Bitbucket reads? | U2/U23. No documented budget. The adapter bounds itself, but the platform limit is UNKNOWN. |
| N5 | Does `AbortSignal.timeout` actually abort a `requestBitbucket` call? | U24, unchanged. If it does not, the 60 s budget bounds *starting* requests, not finishing them. |

## 5b. Policy-source review — the read this milestone made real

Added 2026-11-23. `src/forge/policySource.ts` and `src/core/contract/provenance.ts` were previously
a stub and an unverified claim. Reviewing the real read found four defects, all fixed.

### C29 — MEDIUM — Path traversal via `..` in a repository segment (FIXED)

`readPointer` built the property URL with `encodeURIComponent` and passed it to
`routeFromAbsolute`, which runs `new URL()`. `encodeURIComponent('..')` is `'..'` (dots are
unreserved), and `new URL` then *collapses* dot segments. Measured: segments `['a','..','app']`
produced `/2.0/repositories/app/properties/...`, a different endpoint from the one intended. The
`repoFullName` comes from the Bitbucket PR response, so this was not attacker-controlled in the
common path, but the guard was wrong. **Fix:** `route` (not `routeFromAbsolute`), which refuses
`..`, `.`, `/`, `?` and `#` in a path parameter. All three values are single segments.

### C30 — MEDIUM — Jira `+0000` timestamps rejected, so no real contract could validate (FIXED)

`requireIsoInstant` required `±HH:MM`. Jira's changelog `created` (and the contract's own
`authorizedBy.at`, copied from it) is `+0000` without a colon. A real contract would have thrown
"must be ISO 8601", which blocks every merge — fail-closed, but the feature was dead on arrival.
**Fix:** accept both offset forms. Still rejects `Z`-less, date-only and free text.

### C31 — LOW — Approval claim re-read after verification (FIXED)

`load` verified a claim, then rebuilt the record with three separate `text(...) as string` casts.
A cast is not a check; the record could in principle disagree with what was verified. **Fix:** read
the claim once, verify that object, and build the record from the same literals.

### C32 — LOW — Two clocks for one decision (FIXED)

`policySource` computed contract expiry with `new Date()` while `mergeCheck` used its injected
`deps.now()`. The same contract could be expired in one and current in the other, and no test could
pin it. **Fix:** `policySource` decides provenance only; expiry is the merge check's, with its clock.

### Controls confirmed present

| Control | Where | Evidence |
|---|---|---|
| A Bitbucket participant UUID is never a Jira account id | `provenance.ts` `BITBUCKET_UUID` | refused before lookup; test asserts even a changelog echoing the uuid is refused |
| Approval needs a transition *into the approved status*, by that account, at that instant | `provenance.ts` | 15 provenance tests; rejection, wrong target, wrong actor, unknown target and changelog-id-as-transition refused |
| Missing policy is a block | `policySource.ts` | zero rules, missing page, missing property, HTTP failure all return `error` |
| No fixture in the production path | `mergeCheck.ts` `defaultDeps` | `policies: forgePolicySource` |
| Internal read detail not echoed to Bitbucket | `mergeCheck.ts` | fixed message; detail only in the log |
| Every read bounded | `policySource.ts` `REQUEST_TIMEOUT_MS` | 10 s per request, changelog capped at 10 pages |

### C33 — HIGH — Any status change authorised a merge, including a rejection (FIXED)

Found while reviewing item 4. `transitionBlocker` checked only that *a* status change existed by the
claimed account at the claimed instant. Nothing compared the status it moved the issue *to*. So an
issue rejected by the right account at the right time authorised the merge it was rejected from —
the one case the approval gate exists to stop, passing it. `load` also never read a target status,
because none was declared anywhere. **Fix:** the page property now declares a required `approvedStatus`
and the contract's `authorizedBy.status`; the change must reach that exact status. An entry that does
not record its target status is refused rather than treated as matching. Pinned by
"a move to a different status is not an approval — including a rejection".

### C34 — MEDIUM — Server cursor double-encoded on page 2 of the property read (FIXED)

The cursor is extracted from `_links.next`, which carries it percent-encoded, and interpolated into a
`route` template — which percent-encodes what it interpolates. Measured against `@forge/api`: `/` →
`%2F`, `%` → `%25`. A cursor containing an escape would be sent escaped twice, matching nothing. It
failed closed (no property found → block), so this was availability, not authentication: it would have
blocked every merge on a page whose rules sat past the first 250 properties. **Fix:** decode once
before interpolating; a malformed escape stops paging rather than guessing. `route`'s own encoding is
the traversal guard here, which is why this file uses `route` while `bitbucket.ts` uses
`routeFromAbsolute` (its segments legitimately contain `/`).

### C35 — LOW — `transitionId` was being treated as verifiable (FIXED)

The changelog carries a changelog history id, never a workflow transition id. A verification that
"finds" one is comparing the claim against itself. **Fix:** a claim whose id equals a changelog entry
id is refused *by name*, and the id is documented as a label while the effect (account, target status,
instant) is what is proven — strictly stronger than a transition id, which a whole workflow shares.

### Still open (runtime, not code)

| # | Concern | Why it cannot be settled locally |
|---|---|---|
| N6 | Does `GET /wiki/api/v2/pages/{id}/properties` honour `key=`, and does each property carry its own `version.number`? | The `include-properties` parameter is no longer used. A wrong shape fails closed. Unverified (network unavailable here). |
| N7 | Are `read:jira-work` and `read:page:confluence` still needed? | No — removed from `manifest.yml`. The Forge merge-check runtime no longer calls Jira or Confluence; only `read:pullrequest:bitbucket`, `read:repository:bitbucket`, `storage:app` are declared. The resolver page's Jira/Confluence reads go through `forgePolicyTransport` and require those scopes only if invoked live, but they are not in the manifest because they are not reachable from the merge-check path. |
| N8 | Does `AbortSignal.timeout` abort `requestJira`/`requestConfluence`? | U24, unchanged for the new transports. |
| N9 | Changelog paging: is `isLast` present and `startAt` honoured at page size 100? | Shape assumed from the v3 API; a wrong assumption blocks, does not pass. |


## 6. Out of scope for this review

- Approval semantics were reviewed in 5b (C33–C35). `participants[].approved` is still never treated
  as authorisation: a Bitbucket approval is not a Jira transition. `authorizedBy.transitionId` is a
  label, not a proof (C35).
- The TypeScript compiler's own parser hardening. Covered in `docs/M3-SECURITY-REVIEW.md` (C1).
- Forge Remote, UI Kit, Custom UI and Rovo: this app has none of them.
