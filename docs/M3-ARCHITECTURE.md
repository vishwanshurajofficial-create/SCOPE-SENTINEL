# M3 — Evidence and the decision engine

Scope: `src/core/evidence/snapshot.ts`, `src/core/decide.ts`. This is the layer that answers one
question: **may this pull request merge?**

It is pure. No I/O, no clock, no `@forge/*` import (proved by `test/architecture.test.ts`). The
adapter fetches facts; this decides. That split is what makes the fail-closed behaviour testable
without a platform.

---

## 1. The snapshot

A snapshot records what was analysed, against which policy, by which code.

### Hashed vs not hashed

The choice of hashed fields is a security decision, so it is written down in the file header:

| Hashed (editing breaks the id) | Not hashed (provenance) |
|---|---|
| `pr`, `sourceSha`, `targetSha` | `analyzedAt` |
| `inputsHash` | `trigger.eventId` |
| `policies[{contractId, contentHash}]` | |
| `verdicts`, `decision`, `completeness` | |
| `analyzerVersion`, `compilerVersion`, `snapshotVersion` | |

The exclusion of `analyzedAt` is deliberate: two analyses of the same revision with the same inputs
must produce the same id, or a duplicate webhook writes a second row. The inclusion of the version
fields means a snapshot's claimed versions are authenticated — editing them breaks the id.

`inputsHash` is hashed **as stored**, not recomputed. Recomputing it made the field's value
unauthenticated: editing it was invisible to verification.

Verdicts are sorted before hashing. Findings are a set; two analyses that found the same things in a
different order are the same evidence.

### What hashing does not do

It does not make storage immutable. Anyone who can write the row can write a **consistent** forgery
with a recomputed id. The id detects inconsistent edits only. The real protection against a forged
snapshot is `decideMerge` recomputing `inputsHash` from live policy — a forger who cannot control the
policy page cannot predict it. No claim of immutability is made anywhere in the code or in these docs.

| Mechanism | What it actually gives you |
|---|---|
| Snapshot id | Tamper **evidence** for inconsistent edits |
| `inputsHash` vs live policy | Detects policy drift since analysis (a **freshness** control) |
| Storage access control | Whatever the platform provides — unverified (U5, U10) |
| App-level append-only | Not implemented; would not be a platform guarantee |

### Validation at the read boundary

`validateSnapshot` is the only door. It validates **every field and every array element**:

- `pr.id` is an integer; `repoFullName` and `workspace` are non-empty strings
- `sourceSha` / `targetSha` are hex (`/^[0-9a-f]{7,64}$/i`) — `''` and `'HEAD'` are not revisions
- `verdicts` is an array of objects each with a non-empty `ruleId` and a string `status`
- `policies` is an array of objects each with `contractId`, `contentHash`, `compilerVersion`
- `decision` and `completeness` are known members

The array-element checks exist because the first version checked only that the arrays *were* arrays,
and `policies: [null]` then threw out of the decision. Catching a corrupt row is not the same as
never throwing on one.

---

## 2. Decision states

```
PASS | FAIL | NEEDS_REVIEW | INCOMPLETE | UNRESOLVED
```

`deriveDecision` maps evidence to a state, and `decideMerge` maps a state to allow or block.

| State | Meaning | Merge |
|---|---|---|
| `PASS` | complete, no blocking finding, current | **allow** |
| `FAIL` | a blocking Tier A finding | block |
| `NEEDS_REVIEW` | approvals required | block (not emitted yet — approvals are M5) |
| `INCOMPLETE` | a rule could not be decided | block |
| `UNRESOLVED` | a target could not be resolved (e.g. a deleted protected file) | block |

`NEEDS_REVIEW` is in the type and in the mapping, but nothing emits it: approvals are not modelled
until M5. It is listed so the switch is exhaustive, not so it can be faked.

### The order of checks

Cheap identity before expensive analysis of the evidence, so the reported reason is the real one:

1. `storageError` / `policyError` present → `STORAGE_ERROR`
2. snapshot is `null` → `NO_SNAPSHOT`
3. `validateSnapshot` throws → `MALFORMED`
4. pr/workspace/repo differ → `WRONG_SUBJECT`
5. `sourceSha` differs → `STALE_REVISION`
6. id does not recompute → `TAMPERED`
7. `inputsHash` differs from live policy → `POLICY_CHANGED`
8. versions differ from what this engine supports → `VERSION_CHANGED`
9. not complete → `INCOMPLETE`
10. decision ≠ PASS → `NOT_PASS`
11. blocking findings present despite PASS → `NOT_PASS` (belt and braces)
12. otherwise → allow

Step 11 exists because trusting `decision` alone would let an analyser bug become a merge.

Tier is derived from `kind`, not read from the stored `tier` field (C18): a snapshot is untrusted
data, and a relabelled tier must not be able to turn a real violation into an allow.

---

## 3. Concurrency

There is no threading, no `async`, and no shared mutable state in the core. Every race is therefore a
race in the **facts handed in**, and that is what the tests exercise.

### The invariant

> A race may cause a false block. It must never cause a stale or mismatched analysis to produce an
> allow.

### How it holds

Binding is structural: the snapshot must match `subject` on `(pr, workspace, repo, sourceSha)` before
anything else is considered. A snapshot for another PR, another repository, an older commit, or a
sibling PR that shares a repo cannot reach the allow path — it fails at step 4 or 5.

`targetSha` is **not** part of the cache identity and does not invalidate a snapshot. The destination
branch advancing does not change whether the source revision is safe; it is carried as provenance.
Tested explicitly.

### Tested interleavings

| Race | Result |
|---|---|
| Two analyses write for one `(pr, sha)` | One id, one row (determinism) |
| A stale snapshot read after a newer push | `STALE_REVISION` |
| A snapshot for a sibling PR in the same repo | `WRONG_SUBJECT` |
| Duplicate merge-check invocations | Same decision both times |
| Analysis run under a policy that has since changed | `POLICY_CHANGED` |
| Target branch advances after analysis | allow (by design) |

**NOT TESTED:** genuinely concurrent invocations against live storage. That needs a deploy.

---

## 4. Cache identity

`cacheKey({ pr, sourceSha })` → `workspace|repoFullName#prId@sourceSha`.

Preferred over including `targetSha` because the destination moving is not a change to the code being
merged. The claim that this is cheap enough to use synchronously is **not** made here — per-invocation
cost is U17 and needs a deploy.

The adapter's measured cost is in `docs/M4-ADAPTER.md` §3: 1 PR read, 1 diffstat page, and one source
read per analysable changed file (202 requests for 200 files). That is the number this cache has to
beat, and the reason a cache is not an optimisation here but a requirement once analysis is wired.
