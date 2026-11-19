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

## BLOCKED — not yet run

| Item | Why blocked | What unblocks it |
|---|---|---|
| `forge lint` result | Local Node below CLI floor; retry under 24.22.1 was interrupted by tool outages on this machine | rerun the command above |
| `forge deploy` | Requires Atlassian login (interactive) and an app id | user authorises `forge login` |
| Install into a workspace | No admin Bitbucket workspace available | user provides one |
| Required merge check blocks a real merge (U1) | Same | same |
| Invocation payload from the real runtime (confirms V8 in situ) | Needs a deploy | deploy |
| Per-invocation wall-clock and bundle size (U2, U3, U17) | Needs a deploy | deploy |

Nothing above is reported as passing.
