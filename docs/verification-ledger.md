# Verification ledger

Statuses: **VERIFIED** (read on the official doc, quoted), **MEASURED** (observed by running something
locally), **UNKNOWN** (not established). No claim enters the architecture without one of these labels.

Last updated: 2026-11-19.

---

## VERIFIED — 2026-11-19

Source: `https://developer.atlassian.com/platform/forge/manifest-reference/modules/bitbucket-merge-check/`
(read 2026-11-19; page states "Last updated Jan 13, 2026")

| ID | Claim (quoted or near-verbatim) | Consequence |
|---|---|---|
| V1 | Module `bitbucket:mergeCheck` exists: "defines a custom merge check that runs in the context of a pull request … can prevent pull requests from merging in Bitbucket until the specified conditions have been met." | The enforcement thesis rests on a real, documented module. |
| V2 | Properties: `key` (req, `^[a-zA-Z0-9_-]+$`), `function` (req unless `endpoint`), `endpoint` (req unless `function`), `name` (req), `description` (opt), `triggers` (req, ≥1). | Manifest shape known; implemented in `manifest.yml`. |
| V3 | Triggers: `on-code-pushed` (pre-merge), `on-reviewer-status-changed` (pre-merge), `on-merge` (pre-merge, see V10). | Three triggers exist, all documented. |
| V4 | Scope required: `read:pullrequest:bitbucket`. | Only scope declared in M0. |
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

## UNKNOWN — open gates

| ID | Question | Settles it |
|---|---|---|
| U1 | Can a **Required** merge check block on Free/Standard, or is Premium mandatory? | Manual test in a real workspace |
| U2 | Function execution timeout / memory on the chosen runtime | Deployed probe |
| U3 | App bundle size limit; does `typescript` fit? | `forge deploy` |
| U4 | Availability of `fs`, `child_process`, `vm`, workers, `eval` in the Forge runtime | Deployed probe |
| U5 | Storage item/collection limits; KVS vs Forge Storage vs SQL semantics and isolation | Storage docs read |
| U6 | `api.fetch` egress model, rate limits, and Bitbucket API latency from inside a function | Docs + deployed probe |
| U7 | Forge pricing, free allowance, invocation overage | Pricing page (never assume "free") |
| U8 | Rovo module keys and release status | Rovo module reference |
| U9 | Teamwork Graph API shape (overview states GraphQL only; an app may call the API **or** ship a connector, not both) | TWG API reference |
| U10 | Cross-tenant storage isolation guarantees | Storage docs |
| U11 | Whether `rovo:mcp` exists as a manifest module | Rovo module reference |
| U12 | Async analysis trigger mechanism — **downgraded**: not needed for M0–M3 under a sync-first design; still the answer for large PRs | `.../runtime-reference/async-events-api/` etc. |
| U13 | Authoritative approver identity: transition author/ID, group membership API, whether Confluence has a native approved state | Jira REST v3 changelog + groups; Confluence REST v2 |
| U14 | **`@forge/kvs` vs `@forge/storage`** — which is current for general key-value storage and how each is imported | Storage reference pages |
| U15 | Scope strings for Confluence / Jira / repository reads (only V4 known) | `.../manifest-reference/permissions` |
| U16 | ~~Does the payload carry SHAs?~~ | **RESOLVED: no (V8)** |
| **U17** | **How many API calls and how much wall-clock a check needs to turn `pullrequest.id` into a diff** — i.e. the true per-invocation cost of sync-first | Deployed probe against a real PR |
| U18 | Whether a Forge function handler must be a *default* export, and whether `forge/mergeCheck.handler` resolves the `handler` named export under a custom `src/` root | `forge deploy` (or the CLI bundler) — **not** inferable from the manifest schema |
| U19 | Whether the platform runs a `bitbucket:mergeCheck` function before or after the `on-merge` merge commit is created when configured Required | Deployed test; docs say "prior to the merge completing" (V10) but not whether the response can still abort |

## Retired claims

| Was claimed in v1/v2 | Reality |
|---|---|
| "The merge check recomputes the inputs hash from live policy, cheaply." | Dead. The payload has only a PR id (V8), so even *locating* the revision costs an API call. Freshness must be designed around measured cost, not assumed cheap. |
| "`on-merge` is a post-merge reporting trigger." | False. It runs **prior to the merge completing** and can abort it (V10). It is the blocking trigger. |
| "`@forge/kvs` is confirmed as the storage package." | Not confirmed. `@forge/storage` also exists with a different description (V13). |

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
