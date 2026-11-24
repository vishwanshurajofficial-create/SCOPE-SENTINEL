# Verification ledger

Statuses: **VERIFIED** (read on the official doc, quoted), **MEASURED** (observed by running something
locally), **UNKNOWN** (not established). No claim enters the architecture without one of these labels.

Last updated: 2026-11-20.

---

## VERIFIED — 2026-11-19

Source: `https://developer.atlassian.com/platform/forge/manifest-reference/modules/bitbucket-merge-check/`
(read 2026-11-19; page states "Last updated Jan 13, 2026")

| ID | Claim (quoted or near-verbatim) | Consequence |
|---|---|---|
| V1 | Module `bitbucket:mergeCheck` exists: "defines a custom merge check that runs in the context of a pull request … can prevent pull requests from merging in Bitbucket until the specified conditions have been met." | The enforcement thesis rests on a real, documented module. |
| V2 | Properties: `key` (req, `^[a-zA-Z0-9_-]+$`), `function` (req unless `endpoint`), `endpoint` (req unless `function`), `name` (req), `description` (opt), `triggers` (req, ≥1). | Manifest shape known; implemented in `manifest.yml`. |
| V3 | Triggers: `on-code-pushed` (pre-merge), `on-reviewer-status-changed` (pre-merge), `on-merge` (pre-merge, see V10). | Three triggers exist, all documented. |
| V4 | Scope required: `read:pullrequest:bitbucket`. | Declared in M0. **Superseded as "sufficient" by V14/V15** — it covers the PR read only. |
| V5 | "If the same check is configured at multiple levels … it will run once for each level. … if the check was configured as Required at one level, and it fails, the pull request merge will be blocked, regardless of whether or not it was configured as Not required at another level." | Repeated invocation is guaranteed → the decision function must be idempotent. |
| V6 | "Once a Forge app with a `bitbucket:mergeCheck` module has been installed … the workspace admin must enable the Custom merge checks feature in the workspace settings before they can be configured." | Install ≠ active. An admin toggle gates the product. |
| V7 | (runtime) Node.js runtime versions `nodejs24.x / nodejs22.x / nodejs20.x` via `runtime.name`; adding `runtime.name` "will not trigger a major version upgrade". | `nodejs22.x` pinned in the manifest. |
| **V8** | **Invocation payload contains no commit SHAs.** Exact type reference: `PRCheckEvent { workspace:{uuid}, repository:{uuid}, pullrequest:{id}, trigger:{type}, mergeProperties? }`. `mergeProperties` is present only for `on-merge`. | **U16 resolved, negatively.** The merge check must call the API to learn the source/target SHAs. Any "cheap synchronous check with no network" design is dead on arrival. |
| **V9** | Response contract: `MergeCheckResponse { success: boolean; message?: string }`. "If `false` Bitbucket will prevent the pull request from being merged." "If any exceptions are thrown when executing the check logic, the check result will be treated as a failure." | Exact response shape implemented and unit-tested. Fail-closed is also platform-enforced. |
| **V10** | `on-merge`: "When the user attempts to merge the pull request, all `on-merge` custom merge checks will immediately be invoked, **prior to the merge completing**. If this type of check fails, the merge will be aborted if the check was configured to be Required. To retry the failed `on-merge` checks, another merge needs to be attempted by the user." | **`on-merge` is a genuine pre-merge blocking gate**, not a post-merge report. This is the strongest enforcement trigger and the correct primary trigger for blocking decisions. |
| V11 | "unlike traditional Forge Functions, `bitbucket:mergeCheck` triggers will only invoke the subscribed merge check functions if the repository … has the respective check enabled for that repository." | No invocations on repos that have not opted in. Reduces blast radius. |
| V12 | The admin "is also able to specify the PR target branch pattern that the check should be run against and whether or not the check should be Required." | Branch scoping is admin-configured; the app does not need to filter branches itself. |
| **V13** | `@forge/kvs` is described as "Forge Key Value Store SDK" (2.1.2); `@forge/storage` as "Forge Storage methods" (2.0.3). Both published and maintained (`time.modified` 2026-11-18 and 2026-06-15 respectively). `@forge/api` 8.5.0, `@forge/sql` 4.0.10, `@forge/resolver` 2.0.2, `@forge/react` 12.5.0, `@forge/bridge` 7.3.0, `@forge/runtime` 7.0.3. | **U14 partially resolved:** the package *names* are real. The distinction between `@forge/kvs` and `@forge/storage` is **not** yet understood — do not pick one until read. See U14 below. |

## MEASURED — 2026-11-19 (local machine, not the Forge runtime)

| ID | Measurement | Value |
|---|---|---|
| M1 | Local Node.js | `v24.21.0` |
| M2 | npm | `11.19.0` |
| M3 | git | `2.55.0` |
| M4 | Forge CLI | not on PATH; installed as devDependency `@forge/cli@15.1.0` |
| **M5** | **Forge CLI Node requirement** | `Error: Unsupported Node.js version. The CLI requires Node.js ^22.23.4 \|\| ^24.22.1 \|\| >=26.12.1, but you're using Node.js v24.21.0.` — local Node is below the floor. |
| M6 | Compatible Node fetched locally | `npx node@24.22.1 -v` → `v24.22.1` |
| M7 | Typecheck | `tsc --noEmit` → clean, 0 errors |
| M8 | Tests | `node --test test/*.test.ts` → 5 pass, 0 fail (M0), then 31 pass, 0 fail (after M1) |
| M9 | `forge` CLI reachable under pinned Node | `npx node@24.22.1 …/cli.js whoami` → `Error: Not logged in` — the CLI runs; only auth is missing |
| M10 | `forge lint` is not an offline check | `… cli.js lint` → same `Not logged in`. It authenticates before reading the manifest, so it cannot replace offline schema validation |
| M11 | `path.matchesGlob` exists and is typed | `node_modules/@types/node/path.d.ts:105`. Returns `false` (not an error) for malformed patterns — the reason globs are validated at compile time |
| M12 | `matchesGlob('src/billing', 'src/billing/**')` | `false` — a directory-level glob does not cover its own path; handled in `matches()` |

These are **local** results. Nothing here is evidence about the Forge runtime.

## VERIFIED — 2026-11-20 (M4 adapter: API surface)

Source: Bitbucket Cloud REST OpenAPI via Forge MCP `fetch-api-operation` / `get-api-required-scopes`
(2026-11-20). Scopes are quoted from `x-atlassian-oauth2-scopes`, not from prose.

| ID | Claim | Consequence |
|---|---|---|
| **V14** | `GET /2.0/repositories/{workspace}/{repo_slug}/diffstat/{spec}` requires **`read:repository:bitbucket`** — *not* `read:pullrequest:bitbucket`. | **V4 was insufficient.** A check that reads any changed-file metadata needs a second scope. This was a real gap, not a nuance. |
| **V15** | `GET /2.0/repositories/{workspace}/{repo_slug}/src/{commit}/{path}` requires **`read:repository:bitbucket`**. | Source retrieval at a SHA is possible but needs the same second scope. Implemented in `src/forge/bitbucket.ts`. |
| V16 | `/pullrequests/{id}/diffstat` returns only a **302 redirect** "to the repository diff with the revspec that corresponds to the pull request". | Call the repository diffstat directly with `{source}..{destination}`: one fewer round trip and no redirect handling. |
| V17 | Diffstat pagination: "The default value is 500 with 5000 being the maximum allowed value." `next` is present when more pages exist. | 200 files = 1 diffstat page, not many. Page size asked for is 5000. |
| V18 | `/src/{commit}/{path}`: raw content per file, **no pagination**; directory listings are paginated separately; `format=meta` returns size/attributes/binary without the body; LFS files 301 to media services; recursion via `max_depth` can return **555** on timeout. | One request **per file**, unavoidably. Binary/LFS files must be skipped and named, never fetched as text. |
| **V19** | `participants[]` is returned **only** "when an API requests a pull request by id", and each entry is `{user, role: PARTICIPANT\|REVIEWER, approved: boolean, state: approved\|changes_requested\|null, participated_on}`. The `user` account object carries `uuid`, `display_name`, `created_on`, `links` — **no `account_id`**. | Approval identity **is** obtainable from the PR read, with no extra call. But it yields a Bitbucket UUID only: it cannot be silently mapped to a Jira account, which is the correct outcome for keeping approval ≠ Jira authorisation. |
| V20 | `repo_slug` and `workspace` path segments each accept "the slug **or** the UUID of the repository/workspace, surrounded by curly-braces". | The payload's UUIDs can be used verbatim as path segments. No slug resolution call is needed. |
| V21 | `source.commit.hash` and `destination.commit.hash` are `pullrequests/{id}` fields, pattern `[0-9a-f]{7,}`. | The adapter's SHA regex (`^[0-9a-f]{7,64}$`) matches the documented pattern. |

## MEASURED — 2026-11-20, M4 (local machine, not the Forge runtime)

| ID | Measurement | Value |
|---|---|---|
| M22 | Typecheck after adapter | `tsc --noEmit` → exit 0 |
| M23 | Test suite after adapter | `node --test test/*.test.ts` → **123 pass, 0 fail, 0 skipped** (was 117) |
| M24 | Manifest with the second scope | `node scripts/validate-manifest.mjs` → VALID; negative control still rejected |
| M25 | Request cost, computed from V17/V18 | 200 changed files → **202 requests** (1 PR + 1 diffstat + 200 source). The "three requests" figure was wrong by a factor of ~67. |
| **M26** | Test suite, M4 end-to-end | `node --test test/*.test.ts` → **220 pass, 0 fail, 0 skipped** |
| **M27** | Coverage, M4 | `node --test --experimental-test-coverage` → **98.34% lines, 91.91% branch, 97.89% funcs** |
| **M28** | Snapshot size vs the 240 KiB limit | 20 files/820 verdicts → 149 110 B; 200 files/200 verdicts → 37 250 B; **500 files/20 500 verdicts → 3 761 960 B**; 1000 files/1000 verdicts → 183 650 B. The 500-file case is 15.7× the single-value limit. |
| **M29** | Chunked persistence of the same fixtures | 20 files → 1 chunk, manifest 1 191 B; 200 → 1 chunk, 1 191 B; **500 → 23 chunks, largest 163 837 B, manifest 2 676 B**; 1000 → 2 chunks, largest 163 788 B, manifest 1 262 B. Every value is under the 240 KiB limit; every manifest is under 3 KB. |
| **M30** | KVS operations per publication | 1 chunk → 2 writes + 2 reads; 23 chunks → 24 writes + 24 reads. At V29's 10 KB rounding a 23-chunk publication costs ~400 write units and ~400 read units of 4000/minute per installation. |
| **M31** | Local persistence timing (fixture store) | 23-chunk publication: 8.8 ms publish, 2.6 ms load-and-verify. **This measures hashing and JSON, not KVS latency.** |
| **M32** | Chunking cost before the fix | The first implementation re-serialised the candidate chunk per verdict (quadratic): the 1000-file fixture took ~4 s. Accumulating per-verdict byte cost made it linear; the same fixture now chunks in well under 100 ms. |
| **M33** | Test suite, M4 storage hardening | `node --test test/*.test.ts` → **231 pass, 0 fail, 0 skipped** (was 220). Typecheck `tsc --noEmit` → exit 0. |
| **M34** | Chunked persistence with the extended aggregate | 20 files/820 verdicts → 1 chunk, manifest 1 246 B; 200/200 → 1 chunk, 1 246 B; **500/20 500 → 23 chunks, largest 163 795 B, manifest 2 804 B**; 1000/1000 → 2 chunks, largest 163 788 B, manifest 1 317 B. Every value is under the 240 KiB limit; every manifest is under 3 KB. |
| **M35** | The compaction invariant, exhaustive | Every status × kind × severity × scopeComplete × verdict-count(0–4) shape at budgets {200 B, 1 000 B, 160 KiB}: `chunkVerdicts → summarise → restore` preserves `deriveDecision`, `isComplete` and the blocking-finding count exactly. ≥100 cases per run; fails if any blocking finding is lost. |
| **M36** | KVS operation and cost counts (fixture store) | Calls and quota units are different figures and are now reported separately. 1 chunk: 2 write + 2 read *calls* (publish), 2 + 2 again on a separate `load`; 23 chunks: 24 write + 24 read calls per operation, 48 read calls if a `load` also runs. **Quota units are per value, `ceil(bytes/10 KiB)`, min 1**: a 163 8xx-byte chunk is **16 units**, the manifest is **1**, so a 23-chunk publication is **369 write units and 369 read units — not 24, and not 48**. `check()` uses publish's read-back only and never calls `load`, so one merge-check invocation bills ≈369 + 369. Units are computed from `worstCaseBytes` (M39), the same measure the store's size guard uses. Local publish 5–26 ms / 440–560 ms / 20–27 ms; load+verify 1–5 ms / 105–131 ms / 5 ms for 20 / 500 / 1000 files. **Fixture store and `TextEncoder` — not KVS latency.** |
| **M37** | Pre-publication chunk verification | A chunk that cannot be read back, is corrupted between write and read-back, or exceeds the value limit now blocks *before* the manifest is written: no manifest row exists, so nothing points at the chunks. Tested at both the store layer and the `check()` level. |
| **M38** | Persisted-manifest tamper check | `publish` rebuilds from the manifest it reads back, not the one it sent, and requires it to reproduce `snapshotId`. A manifest forged in place after the write (same shape, `decision: 'PASS'`) is rejected. Tested: *a manifest forged in place after publication is detected on read-back*. |

| **M39** | Serialisation overhead, measured per content class (U29) | `serializedBytes` (UTF-8 of `JSON.stringify`) vs `worstCaseBytes` (conforming re-serialiser) for one verdict per class: ASCII 301/301 B (1.00×), CJK 501/801 (1.60×), emoji 601/1401 (**2.33×**, 12 escaped bytes per 4-byte char), backslash 401/601 (1.50×), tab+newline+control 401/501 (1.25×), quote 401/501 (1.25×), lone surrogate 801/901 (1.12×). **The real ceiling is 3.0×**, not 2.0×: an astral char is a surrogate *pair* (2 code units → 12 escaped bytes) against 4 UTF-8 bytes. Test asserts `worst ≤ 3 × serialized` for every class and that a chunk full of the most escaper-hostile content still stores under 160 KiB worst case. |
| **M40** | Quota units recomputed from the stored measure | `publish` now bills `worstCaseBytes`, matching the store's size guard, so the logged `writeUnits`/`readUnits` equal what the quota charges rather than what was sent. Test walks every chunk row and asserts `units === ceil(storedBytes/10 240)` per value, that `writeUnits` is their sum, and that operations ≠ units in both directions: small revision 4 read calls / 2 units; large revision 26 read calls / 190 units. |
| **M41** | Test suite after the policy/provenance integration | `node --test test/*.test.ts` → **262 pass, 0 fail, 0 skipped** (was 231). `tsc --noEmit` → exit 0. 31 new tests: 10 provenance, 15 policy source over an injected transport, 4 wired end-to-end, 2 storage (U29 + quota). |


## VERIFIED — 2026-11-20 (M4 storage: `@forge/kvs` limits and semantics)

Source: `https://developer.atlassian.com/platform/forge/limits-kvs-ce/` and
`https://developer.atlassian.com/platform/forge/storage-reference/kvs-api/` and
`https://developer.atlassian.com/platform/forge/storage-reference/kvs-transactions/`
(read 2026-11-20 via Forge MCP `search-forge-docs`), plus the installed `@forge/kvs@2.1.2` typings.

| ID | Claim | Consequence |
|---|---|---|
| **V26** | "Value size \| 240 KiB \| Maximum size of a single persisted value (in RAW)". | **This is the constraint that forced chunking.** A 500-file PR with widespread violations serialises to ~3.76 MB (M29), sixteen times the limit. |
| V27 | "Key length \| 500"; "Key format \| `/^(?!\s+$)[a-zA-Z0-9:._\s-#\]+$/`". | The core's cache identity contains `|`, `/`, `@`, `#` — three outside the charset. Hence `storeKey` hashes it: `snapshot.<64 hex>` = 73 chars. |
| V28 | "Object depth \| 31". | Snapshots are 4 deep (snapshot → verdicts[] → verdict → scalar). Not close. |
| V29 | "Request rate (RPS) \| 1000"; "Read (10KB request per min) \| 4000"; "Write (10KB request per min) \| 4000"; "Request sizes are rounded up to the nearest 10KB… a request with a payload of 65KB will be rounded up to 70KB, resulting in a count of 7 requests". | **Cost is per 10 KB, not per call.** A 163 837-byte chunk costs 17 write units, so a 23-chunk publication costs ~400 write units of the 4000/minute budget. Batching would cut this materially. |
| **V30** | Transactions: "Each transaction can contain a maximum of 25 operations", "Each key can only be used once in a transaction", "Each transaction is limited to a payload size of 4MB", and a transaction is "treated as a single **Write** operation". | 25 ops × 240 KiB ≈ 6 MB, so the 4 MB payload cap binds first. A 23-chunk + 1-manifest publication (24 ops) *just* fits one transaction in op count but not in payload (3.9 MB of chunk data plus JSON overhead). The implementation therefore does **not** use transactions — see U26. |
| **V31** | Batch operations exist and "use rate limits more efficiently and can be 5 times faster"; "10 individual writes of 1KB each will be counted as 100KB of limit use. However, if set in a single batch operation, it will count as 10KB of use." | **Not used yet**, deliberately: `batchSet` returns `{successfulKeys, failedKeys}` and does not guarantee order or atomicity, so the write path would need per-key failure handling before it is worth the change. Recorded as U27 rather than adopted unmeasured. |
| V32 | "You don't need to include any identifiers for apps or installations in your key. Internally, Forge automatically prepends an identifier to every key, mapping it to the right app and installation." | **U10 resolved:** storage is partitioned per app + installation by the platform, so two installations cannot read each other's rows even with an identical key. The app still includes workspace/repo/PR/SHA in the key, because one installation can span many repositories. |
| V33 | `@forge/kvs` typings: `get<T>(key): Promise<T \| undefined>`, `set<T>(key, value, options?): Promise<void>`, `batchSet`, `batchGet`, `delete`, `transact`, `query`. Implementation converts a `KEY_NOT_FOUND` API error to `undefined` (`out/storage-api.js`, `handleKeyNotFound`). | **U5 and U14 resolved.** The package is `@forge/kvs` 2.1.2, missing key is `undefined` and not a throw, and no KVS method was invented. |
| V34 | "Forge hosted storage retains data for 28 days after uninstallation"; reinstalling does **not** restore it automatically. | Evidence rows vanish on uninstall/reinstall. Acceptable: the merge check recomputes rather than depending on history. |
| **V35** | Forge Object Store: "not supported on Bitbucket apps". | **Rules out the obvious "just store the big blob" escape.** Chunking in KVS is the only hosted option for a Bitbucket app; SQL would be the alternative and is not needed at these sizes. |

## UNKNOWN — open gates

| ID | Question | Settles it |
|---|---|---|
| U1 | Can a **Required** merge check block on Free/Standard, or is Premium mandatory? | Manual test in a real workspace |
| U2 | Function execution timeout / memory on the chosen runtime | Deployed probe |
| U3 | App bundle size limit; does `typescript` fit? | `forge deploy` |
| U4 | Availability of `fs`, `child_process`, `vm`, workers, `eval` in the Forge runtime | Deployed probe |
| U5 | ~~Storage item/collection limits; KVS vs Forge Storage vs SQL semantics and isolation~~ | **RESOLVED by V26–V33.** 240 KiB per value, 500-char keys, per-installation partitioning, `undefined` for a missing key. |
| U6 | `api.fetch` egress model, rate limits, and Bitbucket API latency from inside a function | Docs + deployed probe |
| U7 | Forge pricing, free allowance, invocation overage | Pricing page (never assume "free") |
| U8 | Rovo module keys and release status | Rovo module reference |
| U9 | Teamwork Graph API shape (overview states GraphQL only; an app may call the API **or** ship a connector, not both) | TWG API reference |
| U10 | ~~Cross-tenant storage isolation guarantees~~ | **RESOLVED by V32:** Forge prepends an app+installation identifier to every key, so keys cannot collide across installations. |
| U11 | Whether `rovo:mcp` exists as a manifest module | Rovo module reference |
| U12 | Async analysis trigger mechanism — **downgraded**: not needed for M0–M3 under a sync-first design; still the answer for large PRs | `.../runtime-reference/async-events-api/` etc. |
| U13 | Authoritative approver identity: transition author/ID, group membership API, whether Confluence has a native approved state | Jira REST v3 changelog + groups; Confluence REST v2 |
| U14 | ~~`@forge/kvs` vs `@forge/storage`~~ | **RESOLVED by V33:** `@forge/kvs` 2.1.2 is the current package; the legacy `storage` module inside `@forge/api` stopped receiving features 2025-03-17. |
| **U26** | Is a single transaction (≤25 ops, ≤4 MB) better than the current chunk-then-manifest order? A 23-chunk publication is 24 ops — inside the op limit, but 3.9 MB of chunks plus JSON overhead is at the payload edge, and a 1000-file violating PR would exceed both. | Deployed probe: measure whether `transact().execute()` rejects an over-payload batch and what error it gives. Until then, sequential writes plus a read-back are the safe shape. |
| **U27** | Does `batchSet` report partial failure reliably enough to replace the sequential write loop? It returns `{successfulKeys, failedKeys}` and is 5× faster per V31. | Deployed probe with an induced failure; the read-back would still be the authority. |
| **U28** | Real KVS write/read latency for a 163 837-byte value from a merge-check invocation, and whether the 4000-units/minute budget is per app or per installation in practice. | Deployed probe (M30/M31 are fixture numbers only). |
| **U29** | Does the KVS 240 KiB limit apply to the platform's serialisation or to the JSON we send? If the platform re-serialises with escaping, a value at 239 KiB could still be rejected. | **Locally bounded, platform-check still open.** `worstCaseBytes` measures the stored value under the worst escaping JSON permits (backslash → 2, any code unit > 0x7e → 6), and the budget is enforced in *those* bytes. Measured ratios (M39): ASCII 1.0×, CJK 1.6×, emoji/surrogate pairs **3.0×** (2 units × 6 bytes vs 4 UTF-8 bytes — this is the real ceiling, a 2× assumption is wrong), backslash 1.5×, controls 1.25×. A 160 KiB worst-case budget is therefore ≤ 240 KiB with the platform charging zero, and can never exceed it under any conforming escape. What is still unverified is whether the platform's own counter agrees with `worstCaseBytes`. |

| U15 | Scope strings for Confluence / Jira / repository reads (only V4 known) | `.../manifest-reference/permissions` |
| U16 | ~~Does the payload carry SHAs?~~ | **RESOLVED: no (V8)** |
| **U17** | **How many API calls and how much wall-clock a check needs to turn `pullrequest.id` into a diff** — i.e. the true per-invocation cost of sync-first | **Request count RESOLVED by M25 (202 requests for 200 files).** Wall-clock still needs a deployed probe |
| U23 | Does a 200-file source fetch finish inside one merge-check invocation's unknown wall-clock budget? | Deployed probe; the adapter blocks on its own budget rather than assuming |
| U24 | Does `AbortSignal.timeout` actually abort a `requestBitbucket` call, or does the SDK ignore the signal? | Deployed probe — no local evidence either way |
| U25 | Are `read:pullrequest:bitbucket` + `read:repository:bitbucket` granted on install without an admin re-consent prompt? | Install on a real workspace |
| U18 | Whether a Forge function handler must be a *default* export, and whether `forge/mergeCheck.handler` resolves the `handler` named export under a custom `src/` root | `forge deploy` (or the CLI bundler) — **not** inferable from the manifest schema |
| U19 | Whether the platform runs a `bitbucket:mergeCheck` function before or after the `on-merge` merge commit is created when configured Required | Deployed test; docs say "prior to the merge completing" (V10) but not whether the response can still abort |

## Retired claims

| Was claimed in v1/v2 | Reality |
|---|---|
| "The merge check recomputes the inputs hash from live policy, cheaply." | Dead. The payload has only a PR id (V8), so even *locating* the revision costs an API call. Freshness must be designed around measured cost, not assumed cheap. |
| "`on-merge` is a post-merge reporting trigger." | False. It runs **prior to the merge completing** and can abort it (V10). It is the blocking trigger. |
| "`@forge/kvs` is confirmed as the storage package." | **Now true, and verified.** `@forge/kvs` 2.1.2 is installed and is what the storage reference documents (V33). The earlier "`@forge/storage` also exists" doubt is resolved: nothing in the app or its dependencies uses it. |
| "The analysis path is three requests: PR, diffstat, decision." | **False.** Diffstat is metadata only and source content is one request per file (V18): 200 changed files = **202 requests** (M25). Diffstat alone cannot satisfy a rule that reads file contents. |
| "`read:pullrequest:bitbucket` is the only scope needed." | **False for any content-reading check** (V14, V15). It is enough only for identity and approval metadata. |

---

## MEASURED — 2026-11-19, M3 (local machine, not the Forge runtime)

| ID | Measurement | Value |
|---|---|---|
| M13 | Test suite | `node --test test/*.test.ts` → **117 pass, 0 fail, 0 skipped** |
| M14 | Coverage | Node built-in `--experimental-test-coverage` → **99.40% lines, 92.68% branch, 100% funcs** (no coverage dependency added) |
| M15 | Typecheck | `tsc --noEmit` → exit 0 |
| M16 | Emit | `tsc --outDir` → 9 src + test JS files; emitted `decide.js` imports cleanly under Node |
| M17 | Manifest validation | `node scripts/validate-manifest.mjs` → VALID; negative control (bad trigger) rejected |
| M18 | Architecture boundary | `test/architecture.test.ts` → core imports no `@forge/*`, no `node:fs`, no network; negative control proves the scanners fire |
| M19 | Parser DoS | `'('.repeat(5000)` → was RangeError; now returns `imports:null` with a parse error |
| M20 | Parser throughput | 20 000 imports in ~50 ms local (single-threaded, cold) |
| M21 | `typescript` on disk | 23 MB (unchanged — U3 remains the largest open risk) |

## VERIFIED-BY-CODE — 2026-11-19 (reasoned from source, no test)

| ID | Claim | Why no test |
|---|---|---|
| VC1 | `canonicalJson` cannot be polluted through `Object.prototype` | It iterates `Object.entries` of a rebuilt object; a polluted prototype adds no own keys. Testing this would require mutating a global, which leaks between tests. |

## Newly UNKNOWN from M3

| ID | Question | Settles it |
|---|---|---|
| U20 | Does the adapter's source-SHA fetch → merge window matter in practice? (C21) | Deployed test with a push racing a merge |
| U21 | Are concurrent invocations for the same PR actually possible, and does last-write-wins on a snapshot id matter? | Deployed probe; the core is idempotent by construction (M3 determinism tests) |
| U22 | Does `console.error` (added in C20) reach Forge's log retention, and for how long? | Forge logging docs |

## M5 — policy-source hardening — 2026-11-23

Baseline accepted: 262 tests. After this pass: **291 pass** (29 new), `tsc --noEmit` clean, manifest
valid. Nothing below is a live-Atlassian result; each row says what actually happened.

| ID | Claim | Evidence | Status |
|---|---|---|---|
| M42 | The governance mapping lives in this app's KVS, keyed `config.<sha256(wsUuid\|repoUuid)>` | `test/configRegistry.test.ts`: key is hex-only in the documented charset; workspace/repository both in the key; `{a}{b}` vs `{ab}{}` produce different keys | PASS (local) |
| M43 | No Bitbucket repository-property read remains | `test/policySource.test.ts` asserts no `/2.0/repositories/` request; `test/manifest.test.ts` asserts no `repository:admin` scope | PASS (local) |
| M44 | The mapping write path refuses invalid input and stores nothing | `test/configRegistry.test.ts`: bad issue key/page id throws; a rejected write leaves the store empty | PASS (local) |
| M45 | **The deprecation claim is not verified.** Atlassian's 2027-01-31 sunset of the repository application-property API and its `admin:workspace:bitbucket` requirement are user-asserted | Docs could not be fetched from this environment (`ECONNREFUSED`); no doc text is quoted anywhere in the repo | UNVERIFIED — blocker 2 in the deployment doc |
| M46 | The rules are read from `/wiki/api/v2/pages/{id}/properties`, not `?include-properties` | `test/policySource.test.ts`: the property URL is asserted, `include-properties` is asserted absent | PASS (local) |
| M47 | Cursor pagination follows `_links.next` without double-encoding | `route` percent-encodes interpolated values (probed: `/` → `%2F`, `%` → `%25`), so the encoded cursor is decoded once before re-interpolation; a short page stops the loop | PASS (local) |
| M48 | The property's own `version.number` is the freshness anchor, and a missing one is a read failure | `test/policySource.test.ts`: `version: undefined` → "no property version"; the page version is never used | PASS (local) |
| M49 | A changelog entry id is refused as a workflow transition id | `test/provenance.test.ts` + `test/policySource.test.ts`: a real changelog id, right actor/time/status, is refused **by name** | PASS (local) |
| M50 | **A status change into any status is not an approval.** The pre-hardening check accepted a transition to "Rejected" by the right account at the right time | `test/provenance.test.ts` pins the rejection; `approvedStatus` is now required on the page property and `authorizedBy.status` on the contract | PASS (local) |
| M51 | The changelog cannot prove a workflow transition id, so the id is a label and the effect is verified | `test/provenance.test.ts`: a bogus id cannot authorise, and cannot rescue a claim the effect does not support | PASS (local) |
| M52 | Scope declarations are minimal and pinned | `test/manifest.test.ts`: exact five-scope allowlist; no `write:`/`manage:`/`admin:` scope; Jira and Confluence reads each covered | PASS (local) — **scope strings not doc-fetched** |

### Newly UNKNOWN from M5

| ID | Question | Settles it |
|---|---|---|
| U30 | Does `/wiki/api/v2/pages/{id}/properties` honour `key=` server-side, and does the property carry `version.number`? | Live page read (deployment checklist step 3) |
| U31 | Is `items[].toString` reliably the target status name on a Jira status item, or does it carry an id on some issue types? | Live changelog read; the code refuses an entry whose target status is absent rather than assuming |
| U32 | Do the five scope strings match Atlassian's current permissions reference verbatim? | Docs fetch (blocker 2) |
| U33 | Does the KVS key derived from two UUIDs stay stable across app environments (dev vs prod partitions)? | Deployed probe |

## M5 — repository governance admin experience — 2026-11-23

Baseline accepted: 291 tests. After this pass: **346 pass** (55 new across four files), `tsc --noEmit`
clean, `@forge/manifest` full-schema validation valid. **Nothing was deployed, installed or run against
a live Atlassian product**, and — see M57 — the one tool that would have checked the resolver could not.

| ID | Claim | Evidence | Status |
|---|---|---|---|
| M53 | `bitbucket:repoSettingsMenuPage` takes `resource` + `resolver`, and UI Kit needs `render: native` | Probed against `@forge/manifest` directly: `function`+`resource`+`resolver` and `function`+`resource` are both rejected ("required properties are 'title, function, key' or 'title, resource, key'"); without `render: native` the resource must be a *directory* containing `index.html` | PASS (local) |
| M54 | Resource keys are capped at 23 chars and `^[a-zA-Z0-9-_]+$` | The schema rejected `scope-sentinel-settings-ui` (27 chars) twice; the shipped key is `scope-sentinel-ui` | PASS (local) |
| M55 | The page cannot address a repository other than the one it was opened on | Repository comes from `context` only; `test/adminService.test.ts` sends `repositoryUuid` in the payload and asserts the other key is untouched and the context key holds the value | PASS (local) |
| M56 | A saved mapping is never reported as verified | `describe()` does no product read and returns `CONFIGURED`; `test/adminService.test.ts` asserts zero transport calls on open and that the detail says "not been verified" | PASS (local) |
| M57 | **The resolver was not statically checked.** FSRT reported `"scanned": [""]`, 0 findings, and logged `no resolver found` plus `error while running secret checker: Not a function: resolver` | `security-audit-artifacts/fsrt/`. Its silence is not a clean result | NOT RUN — see M58 |
| M58 | OpenGrep found 0 of 44 Forge rules tripping in 22 tracked source files | `opengrep scan --config … -- src manifest.yml`, git-tracked only. The earlier 305 findings were the skill's own **deliberately vulnerable** eval fixtures under `.claude/`/`.agents/`, not this app | PASS (local) |
| M59 | READY requires the contract, its changelog provenance, the page property **and** the compile | `test/adminService.test.ts`: READY only from a full fixture chain; empty changelog, wrong `approvedStatus`, changelog-id-as-transition, zero rules and a non-compiling rule each give INVALID/INCOMPLETE, never READY | PASS (local) |
| M60 | Missing evidence is INCOMPLETE; wrong evidence is INVALID | A 404 on the contract is `contract-absent` → INCOMPLETE; a contract that parses and fails (no `status`, expired, revoked) is INVALID. Distinguishing them required adding `HttpError.status` and a `contract-absent` stage | PASS (local) |
| M61 | A mapping that fails validation is not written | `save()` validates before `writeMapping` and asserts the store is empty on failure | PASS (local) |
| M62 | A save that storage does not return is not reported as configured | A store whose `set` drops the value yields `saved: false` with "could not be read back" | PASS (local) |
| M63 | Repository **administration** is checked server-side, and anything short of `admin` refuses the write | `forgeAuthorizer` calls the documented effective-permission endpoint as the caller (`/2.0/user/workspaces/{ws}/permissions/repositories?pagelen=100&page=N`), under the existing `read:repository:bitbucket` scope, and accepts only `permission: "admin"`. It walks every page, matches the canonical UUID exactly, and treats an absent or malformed response as a denial or unverifiable respectively. `test/adminAuthorization.test.ts` pins admin / write / read / absent / malformed / 401 / 403 / 404 / 5xx / 429 / throw / pagination / empty-account behaviour. The live semantics remain unverified (U35) | PASS (local, decision logic) — live check U35 |
| M64 | The decision layer has no platform dependency | `test/architecture.test.ts` asserts `adminService.ts` imports no `@forge/*` and only `resolver.ts` imports `@forge/resolver` | PASS (local) |
| M65 | The page and resolver agree on the three action names and payload shape | `test/adminPage.test.ts` extracts every `invoke`/`run`/`submit` literal from the JSX and every field of `proposed()`, and asserts they match the handlers | PASS (local) |
| M66 | The page never fabricates a verdict or fixture data | `test/adminPage.test.ts` forbids `setState('READY'|'CONFIGURED')` and sample ids outside placeholder/description text | PASS (local) |
| M67 | The merge check's decision semantics are unchanged | The M4 decision tests (`test/mergeCheck.test.ts`, `test/pipeline.test.ts`) pass unchanged; the M5 policy-source change only reclassifies a 404 contract read from `INVALID` to absent/`INCOMPLETE`, and the merge check already blocks a null contract. No M5 change alters a pass condition | PASS (local) |
| M68 | The page never presents a verdict about values it has not verified, and distinguishes validated from saved | The JSX derives *Unverified changes* whenever the fields differ from the last server-read mapping, and shows *Validated, not saved* when a READY mapping differs from the stored one; `test/adminPage.test.ts` forbids local READY/CONFIGURED literals | PASS (local, static) |
| M69 | A 404 contract and an unreadable contract are separated | `test/policySource.test.ts` pins 404 → null contract + null blocker + rules still read; 500 → blocker. `test/adminService.test.ts` pins INCOMPLETE vs INVALID respectively | PASS (local) |
| M70 | The actor and repository identities come from the resolver contract, not the payload | `@forge/resolver` 2.0.2 injects top-level `accountId` from the backend principal and no `principal` object; docs define `workspaceId` and the module's `extension`. `parseAdminContext` accepts exactly that shape; tests prove nested `principal`, `workspace.uuid` and `repositoryUuid` are refused. A payload `repositoryUuid` cannot redirect a save (M5 payload-injection test) | PASS (local, package + docs) |
| M71 | Pagination and exact repository matching cannot turn a missing repository into a grant | `lookupPermission` stops at the exact canonical UUID on any page, follows the listing until `next` is absent, and caps the walk at 20 pages. Tests put the admin grant on page 2, put another repository on page 1, and deny an absent repository | PASS (local) |

### M6A audit

M6A verified the resolver context contract from the installed `@forge/resolver` 2.0.2 and tightened
`parseAdminContext` to exactly that shape; added pagination and exact-UUID matching to the permission
check; and added the A–K authorization matrix. `npm test` is now **355 pass**, `tsc --noEmit` clean,
manifest valid. No deployment or live call was made.

### Newly UNKNOWN from M5

| ID | Question | Settles it |
|---|---|---|
| U34 | **OPEN (live).** Does a live `repoSettingsMenuPage` resolver invocation carry `workspaceId` and `extension.repository.uuid`, and is `workspaceId` the UUID form this code requires? The installed resolver injects `accountId`, and the docs define the other two only as strings; the live values and forms have not been observed | A deployed log of the raw context keys and the `workspaceId` form on one invocation |
| U35 | **OPEN (live).** Does `GET /2.0/user/workspaces/{ws}/permissions/repositories` return a workspace administrator whose right is only implicit, under `read:repository:bitbucket`? The docs say explicit access and no public repository without a grant; pagination and exact matching are implemented and fixture-tested | One deployed save as a repository admin, one as a workspace-only admin, one as a read-only collaborator; capture the response pages |
| U36 | Does the page render correctly under the real UI Kit reconciler? It cannot run under `node --test` (bridge + reconciler) | First `forge deploy` to a dev environment |
| U37 | Does `validateChangeContract` run twice (once in `readContract`, once in `readinessOf`) cost enough latency to matter on the settings page? | Deployed timing; it is pure and local, so the cost is CPU only |
