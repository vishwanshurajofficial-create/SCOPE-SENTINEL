/**
 * The merge check: payload → facts → policy → analysis → evidence → decision → response.
 *
 * Verified contract (2026-11-19/20,
 * https://developer.atlassian.com/platform/forge/manifest-reference/modules/bitbucket-merge-check/):
 *   payload  = { workspace:{uuid}, repository:{uuid}, pullrequest:{id}, trigger:{type},
 *                mergeProperties? }
 *   response = { success: boolean; message?: string }
 *   a thrown exception is treated as a failure by Bitbucket
 *
 * The payload carries NO commit SHAs (V8), so the adapter fetches them.
 *
 * The three things a caller must not be able to fake their way past:
 *   - a valid payload proves nothing (validation precedes facts, facts precede policy)
 *   - a fetched PR proves nothing (the analysis needs a contract and a policy bundle)
 *   - an empty policy list proves nothing (`records.length === 0` is a block, not a pass)
 *
 * `deps` exists so tests can inject deterministic fixtures. The production values are the module
 * defaults, and nothing in the test suite is evidence of a live Atlassian integration.
 */
import { fetchFacts, type CheckAddress, type Facts } from './bitbucket.ts';
import { validateCheckEvent } from './payload.ts';
import {
  forgePolicySource,
  type PolicyRead,
  type PolicySource,
} from './policySource.ts';
import { forgeSnapshotStore, publish, type Publication, type SnapshotStore } from './snapshotStore.ts';
import { validateChangeContract, contractBlocker, type JiraChangeContract } from '../core/contract/changeContract.ts';
import { COMPILER_VERSION, compile, type CompiledPolicy } from '../core/policy/compile.ts';
import { ANALYZER_VERSION, cacheKey, type EvidenceSnapshot } from '../core/evidence/snapshot.ts';
import { verdictStats } from '../core/evidence/manifest.ts';
import { decideMerge, type MergeDecision } from '../core/decide.ts';
import { analyze } from '../core/pipeline.ts';
import { describeFindings, type FindingsReport } from '../core/findings.ts';

export const INVALID_PAYLOAD_MESSAGE =
  'SCOPE-SENTINEL: the merge check received a payload it could not interpret. Contact the repository administrator.';

export const FAILED_MESSAGE =
  'SCOPE-SENTINEL: the governance check failed to run. Contact the repository administrator.';

const POLICY_READ_FAILED = 'the governance policy could not be read.';
const NO_USABLE_POLICY = 'no usable governance policy applies to this repository.';

export interface MergeCheckResponse {
  success: boolean;
  message?: string;
}

export interface Deps {
  facts(address: CheckAddress): Promise<Facts>;
  policies: PolicySource;
  store: SnapshotStore;
  now: () => Date;
}

export const defaultDeps: Deps = {
  facts: fetchFacts,
  policies: forgePolicySource,
  store: forgeSnapshotStore,
  now: () => new Date(),
};

export interface CheckResult extends MergeDecision {
  findings: FindingsReport | null;
  /** Present when the run reached the analysis stage. Never sent to Bitbucket. */
  snapshotId?: string;
}

function block(reason: MergeDecision['reason'], message: string): CheckResult {
  return { success: false, message: `SCOPE-SENTINEL: ${message}`, reason, findings: null };
}

/** Compile, or report why not. A record that will not compile is a policy error, never a skip. */
function compileAll(read: PolicyRead): { policies: CompiledPolicy[] } | { error: string } {
  if (read.records.length === 0) {
    // "No policies" is not "compliant". Reported as a read problem so the merge blocks with a
    // message that names the real cause rather than an unexplained NOT_PASS.
    return { error: 'no applicable governance policies were found for this repository' };
  }
  const policies: CompiledPolicy[] = [];
  for (const record of read.records) {
    try {
      policies.push(compile(record));
    } catch (error) {
      return { error: `a governance policy could not be compiled: ${error instanceof Error ? error.message : 'unknown'}` };
    }
  }
  return { policies };
}

export async function check(raw: unknown, deps: Deps = defaultDeps): Promise<CheckResult> {
  const validation = validateCheckEvent(raw);
  if (!validation.ok) {
    console.log(JSON.stringify({ event: 'scope-sentinel.mergeCheck.invalid', problem: validation.problem }));
    return { success: false, message: INVALID_PAYLOAD_MESSAGE, reason: 'MALFORMED', findings: null };
  }

  const checkEvent = validation.value;
  const base = {
    event: 'scope-sentinel.mergeCheck.invoked',
    workspaceUuid: checkEvent.workspaceUuid,
    repositoryUuid: checkEvent.repositoryUuid,
    pullRequestId: checkEvent.pullRequestId,
    declaredTrigger: checkEvent.declaredTrigger,
    triggerRecognised: checkEvent.triggerRecognised,
    mergeAttempt: checkEvent.mergeAttempt,
    triggerTypeDisagreesWithPayload: checkEvent.disagreement,
  };

  const started = Date.now();
  const factsStart = started;
  const facts = await deps.facts({
    workspaceUuid: checkEvent.workspaceUuid,
    repositoryUuid: checkEvent.repositoryUuid,
    pullRequestId: checkEvent.pullRequestId,
  });
  const factsMs = Date.now() - factsStart;
  if (facts.error !== undefined) {
    // Fail closed: a partial change set must never be analysed as if it were the whole one.
    console.log(JSON.stringify({ ...base, outcome: 'facts_error', error: facts.error, requests: facts.requests }));
    return block('NO_SNAPSHOT', `${facts.error}. The merge is blocked until the check can read this pull request.`);
  }

  // Identity comes from the invocation's UUIDs: they are authoritative for this check. The reported
  // `full_name` is a label for the log, not an identity — two repositories must never share a cache
  // key because an API response happened to name them the same thing.
  const pr = {
    id: checkEvent.pullRequestId,
    repoFullName: checkEvent.repositoryUuid,
    workspace: checkEvent.workspaceUuid,
  };
  const subject = { pr, sourceSha: facts.pr.sourceSha };

  const policyStart = Date.now();
  const read = await deps.policies.load({
    workspaceUuid: checkEvent.workspaceUuid,
    repositoryUuid: checkEvent.repositoryUuid,
  });
  const policyMs = Date.now() - policyStart;

  const compiled = read.error === undefined ? compileAll(read) : null;
  const policyError =
    read.error ?? (compiled !== null && 'error' in compiled ? compiled.error : undefined);
  const policies = compiled !== null && 'policies' in compiled ? compiled.policies : [];

  let contract: JiraChangeContract | null = null;
  // The source's blocker wins when it has one: it carries provenance the contract's own fields
  // cannot (was that transition performed by that account, and did it change the status?). It is
  // also set when the contract could not be read at all, which is why it starts here and not inside.
  let blocker: string | null = read.contractBlocker;
  if (read.contract !== null) {
    try {
      contract = validateChangeContract(read.contract);
      blocker ??= contractBlocker(contract, deps.now());
    } catch (error) {
      // An unvalidatable contract authorises nothing, and says so rather than throwing.
      blocker = `change contract is unusable: ${error instanceof Error ? error.message : 'unknown'}`;
    }
  }

  const supported = { analyzerVersion: ANALYZER_VERSION, compilerVersion: COMPILER_VERSION };

  // Nothing has been analysed yet, so there is no snapshot for this revision whatever the reason.
  // The message says which of the two policy failures it was; neither echoes stored content.
  if (policyError !== undefined) {
    console.log(JSON.stringify({ ...base, outcome: 'policy_error', error: policyError, policyMs }));
    return block('STORAGE_ERROR', read.error !== undefined ? POLICY_READ_FAILED : NO_USABLE_POLICY);
  }

  const analysis = analyze({
    pr,
    sourceSha: facts.pr.sourceSha,
    targetSha: facts.pr.destinationSha,
    changed: facts.changes.flatMap((change) => {
      const next = {
        path: change.path,
        // The core's vocabulary is added/modified/deleted; a rename modifies the new path.
        change: change.status === 'removed' ? ('deleted' as const) : change.status === 'renamed' ? ('modified' as const) : change.status,
      };
      // A rename also removes the old path. Reporting only the new one would let a protected file
      // leave its protected directory unnoticed, so the deletion is part of the change set.
      return change.oldPath === undefined
        ? [next]
        : [{ path: change.oldPath, change: 'deleted' as const }, next];
    }),
    sources: facts.files,
    notAnalysed: facts.skipped.map((entry) => entry.path),
    policies,
    contract,
    contractBlocker: blocker,
    trigger: {
      event: checkEvent.mergeAttempt ? 'manual' : checkEvent.declaredTrigger === 'on-reviewer-status-changed' ? 'reviewer' : 'push',
      eventId: `${checkEvent.declaredTrigger}:${checkEvent.pullRequestId}`,
    },
    now: deps.now(),
  });
  const snapshot = analysis.snapshot;

  // Persist, then read back. A write that cannot be read is not evidence, so the read-back is the
  // one that decides — it proves what is actually in storage rather than what was sent to it.
  const storageStart = Date.now();
  let stored: EvidenceSnapshot | null = null;
  let storageError: string | undefined;
  let publication: Publication | undefined;
  try {
    publication = await publish(deps.store, subject, snapshot);
    // `publish` reads the evidence back itself and returns what storage actually holds. A null here
    // means the write did not persist, which is missing evidence rather than a storage fault.
    stored = publication.snapshot;
  } catch (error) {
    // Everything that could go wrong here — an oversized value, a dropped chunk, a corrupted row, a
    // platform error — is the same outcome: the evidence is not usable, so the merge blocks.
    storageError = error instanceof Error ? error.message : 'unknown';
  }
  const storageMs = Date.now() - storageStart;

  const decision = decideMerge({
    snapshot: stored,
    subject,
    livePolicies: policies,
    supported,
    ...(storageError === undefined ? {} : { storageError }),
  });

  const findings = describeFindings(
    snapshot.verdicts,
    policies,
    snapshot.decision,
    snapshot.completeness,
    snapshot.sourceSha,
  );

  console.log(
    JSON.stringify({
      ...base,
      // Correlates the push-time and merge-time invocations for one revision. Same value as the
      // storage identity, so a log line and a stored row can be matched without guessing.
      correlationId: cacheKey(subject),
      outcome: decision.reason,
      sourceSha: facts.pr.sourceSha,
      destinationSha: facts.pr.destinationSha,
      repoFullName: facts.pr.repoFullName,
      changedPaths: facts.changes.length,
      fetchedPaths: facts.files.length,
      skippedPaths: facts.skipped.length,
      requests: facts.requests,
      policies: policies.map((policy) => policy.contractId),
      snapshotId: snapshot.snapshotId,
      findings: findings.summary,
      // Evidence volume and per-rule counts, not evidence content: enough to see that a large PR
      // was chunked and what blocked, without copying source or verdict payloads into logs.
      // `reads`/`writes` are KVS calls; the `*Units` figures are what the quota bills, per 10 KiB.
      evidence: {
        chunks: publication?.chunks ?? 0,
        bytes: publication?.bytes ?? 0,
        writes: publication?.writes ?? 0,
        reads: publication?.reads ?? 0,
        writeUnits: publication?.writeUnits ?? 0,
        readUnits: publication?.readUnits ?? 0,
        rules: verdictStats(snapshot.verdicts).ruleCounts,
      },
      ms: {
        facts: factsMs,
        // The client measures its own phases; the difference is payload handling in this function.
        network: facts.timings,
        policy: policyMs,
        parse: analysis.parseMs,
        storage: storageMs,
        total: Date.now() - started,
      },
    }),
  );

  return { ...decision, findings, snapshotId: snapshot.snapshotId };
}

/** Forge function entrypoint: bitbucket:mergeCheck -> src/forge/mergeCheck.handler */
export async function handler(event: unknown): Promise<MergeCheckResponse> {
  try {
    const result = await check(event);
    // Bitbucket accepts exactly these two fields; the internal reason and findings stay in the log.
    return result.message === undefined
      ? { success: result.success }
      : { success: result.success, message: result.message };
  } catch (error) {
    // The message is user-visible in Bitbucket. Echoing error.message leaks internal detail, so the
    // full error is logged once and the user gets a fixed string.
    console.error(
      JSON.stringify({
        event: 'scope-sentinel.mergeCheck.error',
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      }),
    );
    return { success: false, message: FAILED_MESSAGE };
  }
}
