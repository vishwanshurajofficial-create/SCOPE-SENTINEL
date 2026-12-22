# M4 — the Forge adapter

Scope: `src/forge/**` (payload, facts, policy source, storage, the entry point) and the core it calls.
This layer turns a merge-check payload into facts, facts into an analysis, and an analysis into
persisted evidence and a decision. `src/core/**` stays pure (`test/architecture.test.ts` enforces it).

---

## 1. The pipeline, step by step

```
payload ──validate──> address ──fetch──> facts ──> change set + source text
                  │                         │
                  │                         ├─ PR: source SHA, destination SHA, participants
                  │                         ├─ diffstat: per-path status, old path on rename
                  │                         └─ source at the source SHA, one read per file
                  │
                  ├─> mapping (KVS) ──> policy source: Jira issue property + changelog,
                  │                                     Confluence rules property + approval claim
                  │
                  └─> approval ledger (KVS): approval event, revocation marker, active pointer
                        ──verify source + ledger──> CompiledPolicy[] + contract validity + blocker

facts + policies + contract ──analyze──> Verdict[] ──deriveDecision──> EvidenceSnapshot
                                              │
                       ──publish──> chunks ──> read back and verify ──> manifest ──> read back
                                              │
                       stored snapshot ──decideMerge──> allow / block ──> {success, message}
```

Every arrow can produce a block, and only the last one produces an allow. The three things a caller
must not be able to fake their way past:

- **a valid payload proves nothing.** Validation runs before any network call, and passing it only
  produces an address.
- **a fetched PR proves nothing.** Facts without a compiled policy and a valid contract are
  analysed as `INCOMPLETE`, which blocks.
- **an empty policy list proves nothing.** `records.length === 0` is reported as a policy error and
  blocks. It is not read as "no rules, therefore compliant".

`deps` in `mergeCheck.ts` exists so tests can inject a fixture transport, a fixture policy source and
a fixture store. The production values are the module defaults. **No test in this repository is
evidence of a live Atlassian integration.**

**The production policy read is ledger-required.** `forgePolicySource` uses `readPolicy` /
`verifyPolicyWithLedger`. The policy is not "the current Jira and Confluence content"; it is that
content plus a verified approval event and active pointer in this app's KVS, for the exact policy
digest. An approval claim in the Confluence property makes the source `READY`, but a merge also needs
the recorded ledger approval. A source-only helper (`verifyPolicySource`) still exists for
approval/revocation preconditions and tests; it is not the merge path, and a ledger store that is
absent or unreadable is an explicit refusal, not a fallback to source-only verification. Revocation
markers are content-addressed and take precedence over a stale APPROVED pointer.

The mapping, allowlist and approval ledger are separate governance records with their own write
protocol, described in §5 and `docs/M5-SECURITY-REVIEW.md`. Overview's Initial setup panel can save a
first mapping, add one approver and, after the backend reports the list absent, initialize it with
that account behind explicit confirmation; full allowlist management and saved-mapping re-pointing
remain backend-only. Approve and revoke are available in the Approval Ledger screen when the page is
Forge-hosted.

## 2. Enforcement trigger

`on-merge` is the authoritative gate. Bitbucket invokes it immediately before the merge completes and
aborts the merge when a Required check fails (V10); retrying means the user attempts the merge again.

`on-code-pushed` stays subscribed. It runs the same code and returns the same decision, so a
developer sees the block on push rather than at the merge button. It is a **warning path**: the
merge-time invocation is the one that guards the merge, because it runs last and because it fires on
the revision being merged rather than on an earlier push.

The adapter does not branch on `trigger.type`. The payload's `mergeProperties` field is what marks a
merge attempt, and the invocation is logged with both values because the documented example
contradicts itself (§3).

## 3. Payload validation

`validateCheckEvent` is the only door, and it runs before any network call, so a malformed payload
can never be turned into a request against an attacker-chosen repository.

It rejects: a non-object payload; a missing/empty `workspace.uuid` or `repository.uuid`; a
`pullrequest.id` that is not a positive integer; a missing/empty `trigger.type`.

It does **not** reject a `trigger.type` it does not recognise, or one that disagrees with
`mergeProperties`. The reason is a defect in Atlassian's own documentation: the `on-merge` example
payload shows `"type": "on-code-pushed"` while carrying `mergeProperties`, which the same page says
exists only for `on-merge`. Rejecting that shape would block every merge. So the adapter records
`triggerRecognised` and `triggerDisagreesWithPayload` and lets the decision depend on facts, not on a
field whose example is wrong. `test/payload.test.ts` pins exactly that shape.

## 4. What the facts cost

| Need | Call | Scope |
|---|---|---|
| source/destination SHA, `repoFullName`, `participants[]` | `GET /pullrequests/{id}` | `read:pullrequest:bitbucket` |
| per-path change metadata | `GET /diffstat/{src}..{dst}?pagelen=5000` | `read:repository:bitbucket` |
| file text at the source commit | `GET /src/{sourceSha}/{path}` — **one per file** | `read:repository:bitbucket` |

200 changed files is **202 requests** (M25), not three. `bitbucket.ts` caps that with a request
budget (`MAX_CHANGES = 5000`), a source-byte budget and a total time budget (`TOTAL_BUDGET_MS =
60_000`); every breach returns `error` and the merge blocks. A `content-length` header is checked
before `text()` so an enormous file is refused before it is buffered. Skipped paths are recorded with
a reason, never dropped, and they become `INCOMPLETE` verdicts.

**Diffstat is metadata, not content.** `lines_added`, `status` and `binary` can answer a path or size
rule; they cannot answer `FORBID_IMPORT` or `API_CONTRACT_LOCK`, which need the file's text. Source is
therefore fetched separately, keyed to `sourceSha` and never to a branch name — an analysis must
describe the revision being merged.

**Two silent-pass holes were closed here during the audit** (both are real defects, not theory):

- **A rename out of a protected directory.** The diffstat reports a rename only as its new path. A
  change moving `src/pay/charge.ts` to `docs/charge.ts` therefore never presented the old path to
  `PROTECTED_PATH` or to the change contract, and a protected file could leave its protected
  directory with no finding. `ChangeMeta.oldPath` now records the previous path, and the change set
  contains the old path as a deletion as well as the new path as a modification.
- **A binary file with an analysable extension.** If `/src/` returned "binary" for a `.ts` file, the
  file was skipped instead of failing the fetch, so its imports were never examined and the analysis
  could still be `COMPLETE`. It now sets `sourceError` and the analysis is `INCOMPLETE`.

## 5. Storage: evidence tiers, plus separate governance records

The single-value shape was measured, not assumed. A snapshot is one KVS value and the documented
limit is **240 KiB raw** (V26). Measured fixtures (M28):

| Fixture | Snapshot bytes | vs 240 KiB |
|---|---|---|
| 20 files / 820 verdicts | 149 110 | fits |
| 200 files / 200 verdicts | 37 250 | fits |
| **500 files / 20 500 verdicts** | **3 761 960** | **15.7× over** |
| 1000 files / 1000 verdicts | 183 650 | fits, barely |

So evidence is stored as two tiers:

- **`EvidenceManifest`** — everything the snapshot has except `verdicts`, plus an `evidence` block:
  schema version, evidence root hash, ordered chunk hashes, chunk count, verdict count, finding
  count, total chunk bytes and per-rule aggregates. Each rule aggregate carries verdict/violation/
  undecided counts, distinct file count, the declared severities, a `blocking` flag computed with the
  *same* predicate the decision uses (`isBlockingVerdict`), and up to five sorted `path:line`
  representative locations. Measured at **1 246 – 2 804 B** across all four fixtures, whatever the PR
  size: the aggregate is bounded by rule count, and the sample is capped at five per rule. This is
  the value the merge check reads first.
- **`VerdictChunk[]`** — the verdicts verbatim, in order, split into chunks of at most 160 KiB
  serialised, each stored under `chunk.<sha256(canonical chunk)>`.

Nothing compacts or dedupes verdicts. The full stream that produced the decision is the stream that
is stored, which is the only way to guarantee that storage shape cannot change the verdict. The
per-rule aggregates and representative locations exist for the log and for a human reading the
manifest, not as a substitute for the verdicts. `test/snapshotStore.test.ts` proves the property
exhaustively: every status × kind × severity × completeness × count (0–4) shape, at three budgets,
through `chunkVerdicts` → `summarise` → `restore`, must yield the same `deriveDecision`, the same
`isComplete`, and the same blocking-finding count as the originals.

**Publication order is the atomicity story, and it is weak. Say so plainly:**

1. chunk the verdicts, compute the manifest
2. refuse early if the manifest itself is over the limit (before any chunk is written)
3. refuse early, by name, if any single chunk is over the limit — a verdict too large to fit is
   named (`ruleId path:line`) rather than left for the platform to reject opaquely
4. write every chunk
5. read every chunk back and verify it against the manifest's hash list, recompute the root over the
   ordered list and check the chunk count — **all before the manifest is written**
6. publish the manifest — nothing points at the chunks until this succeeds
7. read the manifest back, `restore()` the snapshot from the chunks already verified, and require it
   to reproduce `snapshotId`

Step 5 is what makes a partial or corrupted write unable to produce a "complete" snapshot: if any
chunk is missing, substituted or reordered, the manifest is never written, so no reader can see a
manifest that names bad chunks. A crash between (4) and (6) leaves content-addressed chunks that
nothing references; they are unreachable and cannot be read as evidence. **There is no cross-key
atomicity and no immutability.** Last write wins, so anyone who can write this app's storage can
write a consistent forgery. What the hashes buy is detection of an *inconsistent* edit; the real
protection is the merge check recomputing `inputsHash` from live policy, which a forger cannot
predict.

The read-back is not a formality: a `set` that silently does nothing is indistinguishable from a
successful one at the call site. An absent manifest read-back is reported as absent evidence
(`snapshot: null`) rather than as a storage fault, because "nothing was stored" and "the storage call
failed" are the same outcome for the merge: block.

**Read cost is now `2 × (chunks + 1)` per publish-then-verify cycle**: `publish` reads each chunk
plus the manifest, and the merge check's own `load` reads them again. Measured on a fixture store
(M36): 1 chunk → 4 reads, 23 chunks → 48 reads. That is deliberate — the second read is the merge
check proving what storage actually holds rather than trusting `publish`'s report.
**Batch operations are not used.** `kvs.batchSet` exists and is 5× cheaper per V31, but its
`{successfulKeys, failedKeys}` result does not preserve the write ordering the protocol relies on.
With 23 chunks a publication costs 24 writes; at V29's 10 KB rounding that is about 370 write units
of a 4000/minute installation budget. Recorded as U27 rather than adopted unmeasured.

**The governance records are not part of the snapshot protocol above.** The mapping
(`config.<hash>`), approver allowlist (`approvers.<scopeHash>`) and approval ledger
(`approval.*`, `revoked.*`, `active.*`) are separate KVS keys with separate readers and writers. They
are written by separate calls with no transaction, have no WORM guarantee and no plain-key
compare-and-set. (`@forge/kvs` 2.1.2 does have unconditional plain-key transactions and
transaction conditions, but the conditions apply only to Custom Entity Store records, which this
app does not declare.) Approval and revocation events are written `FAIL_IF_EXISTS`; the active
pointer is `OVERRIDE`. A partial
event/marker/pointer write is repaired on retry where a known state allows it or fails closed, but the
writes are not serialized and no general concurrency guarantee is claimed. Allowlist updates use
authorize → `OVERRIDE` → readback; two concurrent updates can both read revision N, both write N+1 and
silently lose one change, with readback catching only some later overwrite or storage faults. These
limits and the residual authorization race are recorded in `docs/M5-SECURITY-REVIEW.md` T10/T11.

## 6. The decision boundary

`decideMerge({ snapshot, subject, livePolicies, supported, storageError? })` is the only allow/block
point, and it is pure. Order: `storageError` → `policyError` → `NO_SNAPSHOT` → malformed → wrong
subject → stale revision → tampered → policy changed → version changed → incomplete → not PASS →
blocking findings (a belt-and-braces recount) → allow. A `storageError` from `publish` is passed in
and short-circuits to a block; a `null` snapshot is `NO_SNAPSHOT`, which also blocks.

`decideMerge` does not read approvals itself. The policy read that feeds it must already have passed
both source and ledger verification; a missing, malformed, stale or revoked approval becomes a policy
read error before the decision and blocks. There is no source-only fallback that reaches this
boundary without a ledger-approved policy.

## 7. What is deliberately not built

- **No *verified-live* Jira or Confluence policy read.** `forgePolicySource` performs real reads — the
  governance mapping from this app's KVS, a Jira issue property, a Confluence page property and the
  Jira changelog — and refuses on every failure. No read has been performed against a real
  installation: the fixture tests drive the real code, but they are not a live integration test.
- **Approval identity is enforced; it is not the Bitbucket click.** `participants[].approved` is
  fetched and logged because it is free (same PR call), but it is never read as authorisation. The
  policy approval claim and the contract's `authorizedBy` are checked against the Jira changelog
  (`src/core/contract/provenance.ts`): the named transition must exist, have been performed by the
  named account, have changed the issue status, and carry the claimed instant. A Bitbucket UUID as
  the approver is refused explicitly. That source claim is necessary but not sufficient for a merge:
  the current policy digest must also have a matching approval event and active pointer in the KVS
  ledger.
- **The Approval Ledger and a bounded initial-setup panel are built; broader management is not.**
  The Custom UI in `static/scope-sentinel-ui/build` invokes `approveCurrentPolicy` and
  `revokeCurrentApproval` from the Approval Ledger and, from Overview's Initial setup panel,
  `saveConfiguration` (first mapping only), `addApprover`, and — only after `addApprover` reports the
  list absent — the explicitly confirmed `initializeApprovers` with that one account. The resolver
  remains the authority, and the panel never approves. There is no saved-mapping re-pointing, no
  allowlist read, no approver-list view, no removal UI and no in-app recovery of a malformed/v1
  allowlist; `removeApprover` exists and is tested in the backend but no screen calls it. There is
  no separate "write mapping" module in this tree: `writeMapping` is the KVS helper used by
  `saveConfiguration`.
- **No `on-code-pushed`-specific fast path.** Same code path by design; a separate one would be a
  second thing to keep correct for no measured gain.

## 8. Three accommodations forced by the platform

**Two different URL builders, for two different reasons.** `bitbucket.ts` (facts) uses
`routeFromAbsolute`, not `route`: `route` rejects any interpolated parameter containing `/` or `..`,
and both a repository path (`ws/repo`) and a SHA revspec (`aaa..bbb`) contain those, so the template
helper cannot express either URL. Path segments are validated and percent-encoded by hand instead,
because a PR author controls the file paths that come back in the diffstat. `UUID_SHAPE` and the
`..`-segment check are that guard.

`policySource.ts` is the opposite, deliberately: every value it interpolates is a single path segment
(`issueKey`, `pageId`) that it validates first — `ISSUE_KEY` / `PAGE_ID` in `configRegistry.ts` — so
`route` is usable, and its refusal of `.`/`..` is the guard rather than a manual check. That was a
real defect fixed in M4 (C29): `encodeURIComponent('..')` is `'..'`, which `new URL()` then collapses.

**The storage key is a hash, not the cache identity.** The core's cache identity is
`workspace|repo#id@sha`, and `|` and `#` are not in the documented KVS key charset (V27). `storeKey`
therefore stores `snapshot.<sha256(cacheKey)>`: 73 characters, hex only.

**`@forge/api` is imported statically.** It reads `global.__forge_runtime__` lazily, inside each call,
not at import time, so the handler and the client are both importable under `node --test`. A dynamic
import was written first and then deleted once that was verified.

---

## Open, and honest about it

| Question | Why it is open |
|---|---|
| Does 200 source reads fit one invocation's wall clock? | No documented budget (U17/U23); adapter blocks on its own budget instead |
| Does `AbortSignal.timeout` abort a `requestBitbucket` call? | No local evidence (U24) |
| Does `forge/mergeCheck.handler` resolve a nested path? | Undocumented (U18); deploy-time |
| Does the merge still abort after the merge commit exists? | U19; docs say "prior to the merge completing" |
| Is a single `transact()` better than chunks-then-manifest? | U26: op count fits for 23 chunks, payload is at the 4 MB edge, and a larger PR exceeds both |
| Real KVS latency for a 160 KiB value, and whether 4000 units/minute is per app or per install | U28; M30/M31/M36 measure a fixture store, not KVS |
| Does the 240 KiB limit apply to our JSON or the platform's re-serialisation? | U29; the 160 KiB budget assumes under 33% platform overhead |
| Can a `publish` read-back double as the merge check's load, halving read cost? | It could, but then `publish`'s report would be the authority on what the merge sees. The second read is the point of the protocol; left as a measured cost, not optimised away |
| Are the approval event, revocation marker and active pointer written atomically? | No. This app writes them with separate calls. KVS supports `FAIL_IF_EXISTS`/`OVERRIDE` and all-or-nothing plain-key transactions, but transaction conditions apply only to Custom Entity Store records (not configured here), so there is no conditional transaction/CAS across these keys. The reader resolves the three records and repair states are handled or fail closed, but writes are not serialized. See `docs/M5-SECURITY-REVIEW.md` T10/T11 |
| Can two concurrent allowlist updates lose one change? | Yes. Both can read revision N, write N+1, and read back their own write. Readback catches only a later overwrite or storage fault and can misattribute. Accepted platform limitation; there is no plain-key CAS in `@forge/kvs` 2.1.2 |
| Does the Custom UI render correctly inside a Forge iframe, and does the resolver context carry the expected keys? | Never rendered under Forge; U34/U35 live checks are still open. Fixture tests do not cover the iframe, resolver context or effective-permission endpoint |
