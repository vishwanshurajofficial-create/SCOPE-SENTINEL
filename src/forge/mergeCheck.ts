/**
 * The merge check: payload → facts → evidence → policy → analysis → decision → response.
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
 *   - a valid payload proves nothing (validation precedes facts, facts precede evidence)
 *   - a fetched PR proves nothing (the analysis needs a contract and a policy bundle)
 *   - an empty policy list proves nothing (`records.length === 0` is a block, not a pass)
 *
 * `deps` exists so tests can inject deterministic fixtures. The production values are the module
 * defaults, and nothing in the test suite is evidence of a live Atlassian integration.
 *
 * Bitbucket-only enforcement: Jira/Confluence are NOT read inside the Forge runtime. The signed
 * attestation (produced locally by scripts/signer.ts from Jira/Confluence evidence) carries the
 * complete validated contract, rules and source binding. Forge verifies the Ed25519 signature
 * against a KVS-stored public key, then compiles the embedded policy directly — no requestJira,
 * no requestConfluence, no read:jira-work, no read:page:confluence scopes required.
 */
import { fetchFacts, type CheckAddress, type Facts } from './bitbucket';
import { validateCheckEvent } from './payload';
import { forgeSnapshotStore, publish, type Publication, type SnapshotStore } from './snapshotStore';
import { verifyEvidence, type Transport } from './evidenceVerifier';
import type { PolicySource } from './policySource';
import { validateChangeContract, contractBlocker, type JiraChangeContract } from '../core/contract/changeContract';
import { COMPILER_VERSION, compile, type CompiledPolicy, type ContractRecord } from '../core/policy/compile';
import { ANALYZER_VERSION, cacheKey, type EvidenceSnapshot } from '../core/evidence/snapshot';
import { verdictStats } from '../core/evidence/manifest';
import { decideMerge, type MergeDecision } from '../core/decide';
import { analyze } from '../core/pipeline';
import { describeFindings, type FindingsReport } from '../core/findings';
import { requestBitbucket } from '@forge/api';
import { kvs } from '@forge/kvs';

export const INVALID_PAYLOAD_MESSAGE =
  'SCOPE-SENTINEL: the merge check received a payload it could not interpret. Contact the repository administrator.';

export const FAILED_MESSAGE =
  'SCOPE-SENTINEL: the governance check failed to run. Contact the repository administrator.';

const NO_USABLE_POLICY = 'no usable governance policy applies to this repository.';
const FACTS_READ_FAILED = 'the pull request could not be read.';

export interface MergeCheckResponse {
  success: boolean;
  message?: string;
}

export interface Deps {
  facts(address: CheckAddress): Promise<Facts>;
  policies?: PolicySource;
  store: SnapshotStore;
  now: () => Date;
  transport: Transport;
  kvsGet(key: string): Promise<string | undefined>;
}

export const defaultDeps: Deps = {
  facts: fetchFacts,
  store: forgeSnapshotStore,
  now: () => new Date(),
  transport: requestBitbucket,
  kvsGet: (key: string) => kvs.get(key) as Promise<string | undefined>,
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
function compileRecord(record: ContractRecord): { policies: CompiledPolicy[] } | { error: string } {
  if (record.rules.length === 0) {
    return { error: 'no usable governance policies were found for this repository' };
  }
  try {
    const policies = [compile(record)];
    return { policies };
  } catch (error) {
    return { error: `a governance policy could not be compiled: ${error instanceof Error ? error.message : 'unknown'}` };
  }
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
    console.log(JSON.stringify({ ...base, outcome: 'facts_error', errorCode: 'facts-read-error', requests: facts.requests }));
    return block('NO_SNAPSHOT', FACTS_READ_FAILED);
  }

  // Identity comes from the invocation's UUIDs: they are authoritative for this check.
  const pr = {
    id: checkEvent.pullRequestId,
    repoFullName: checkEvent.repositoryUuid,
    workspace: checkEvent.workspaceUuid,
  };
  const subject = { pr, sourceSha: facts.pr.sourceSha };

  // Bitbucket-only enforcement gate: verify signed attestation before touching any policy data.
  // Jira/Confluence are NOT read inside Forge. The attestation carries the complete validated
  // contract, rules and source binding produced by the local signer.
  const evidenceStart = Date.now();
  const evidence = await verifyEvidence(
    deps.transport,
    deps.kvsGet,
    checkEvent.workspaceUuid,
    checkEvent.repositoryUuid,
    checkEvent.pullRequestId,
    facts.pr.sourceSha,
    deps.now(),
  );
  const evidenceMs = Date.now() - evidenceStart;
  if (!evidence.ok) {
  const reasonMap: Record<string, MergeDecision['reason']> = {
    MISSING_EVIDENCE: 'NO_SNAPSHOT',
    INVALID_SIGNATURE: 'INVALID_SIGNATURE',
    WRONG_SUBJECT: 'WRONG_SUBJECT',
    EXPIRED: 'EXPIRED',
    REVOKED: 'REVOKED',
    UNKNOWN_KEY: 'UNKNOWN_KEY',
    CORRUPTED: 'MALFORMED',
    TRANSPORT_ERROR: 'STORAGE_ERROR',
  };
    console.log(
      JSON.stringify({
        ...base,
        outcome: 'evidence_error',
        errorCode: evidence.reason,
        stage: 'evidence',
        evidenceMs,
      }),
    );
    return block(
      reasonMap[evidence.reason] ?? 'STORAGE_ERROR',
      `signed evidence check failed: ${evidence.detail}`,
    );
  }

  const attestation = evidence.attestation!;

  // Build the ContractRecord from the verified signed attestation. No Jira/Confluence read is
  // needed: the local signer already validated the contract against Jira/Confluence and signed
  // over the canonical payload.
  const record: ContractRecord = {
    contractId: attestation.jiraIssueKey,
    source: attestation.source,
    approval: attestation.contract === null
      ? null
      : { approvedBy: attestation.contract.authorizedBy.accountId, approvedAt: attestation.contract.authorizedBy.at, transitionId: attestation.contract.authorizedBy.transitionId },
    rules: attestation.rules,
    ...(attestation.contractIdentity !== undefined ? { contractIdentity: attestation.contractIdentity } : {}),
  };

  const compiled = compileRecord(record);
  const policyError = compiled !== null && 'error' in compiled ? compiled.error : undefined;
  const policies = compiled !== null && 'policies' in compiled ? compiled.policies : [];

  let contract: JiraChangeContract | null = null;
  let blocker: string | null = null;
  if (attestation.contract !== null) {
    try {
      contract = validateChangeContract(attestation.contract);
      blocker ??= contractBlocker(contract, deps.now());
    } catch (error) {
      blocker = `change contract is unusable: ${error instanceof Error ? error.message : 'unknown'}`;
    }
  }

  const supported = { analyzerVersion: ANALYZER_VERSION, compilerVersion: COMPILER_VERSION };

  if (policyError !== undefined) {
    console.log(
      JSON.stringify({
        ...base,
        outcome: 'policy_error',
        errorCode: 'policy-compile-error',
        stage: 'policy',
        policyMs: evidenceMs,
      }),
    );
    return block('STORAGE_ERROR', NO_USABLE_POLICY);
  }

  const analysis = analyze({
    pr,
    sourceSha: facts.pr.sourceSha,
    targetSha: facts.pr.destinationSha,
    changed: facts.changes.flatMap((change) => {
      const next = {
        path: change.path,
        change: change.status === 'removed' ? ('deleted' as const) : change.status === 'renamed' ? ('modified' as const) : change.status,
      };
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

  const storageStart = Date.now();
  let stored: EvidenceSnapshot | null = null;
  let storageError: string | undefined;
  let publication: Publication | undefined;
  try {
    publication = await publish(deps.store, subject, snapshot);
    stored = publication.snapshot;
  } catch (error) {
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
        network: facts.timings,
        policy: evidenceMs,
        parse: analysis.parseMs,
        storage: storageMs,
        total: Date.now() - started,
      },
    }),
  );

  return { ...decision, findings, snapshotId: snapshot.snapshotId };
}

/** Forge function entrypoint: bitbucket:mergeCheck -> src/forge/mergeCheck.handler */
export async function handler(event: unknown, deps: Deps = defaultDeps): Promise<MergeCheckResponse> {
  try {
    const result = await check(event, deps);
    return result.message === undefined
      ? { success: result.success }
      : { success: result.success, message: result.message };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'scope-sentinel.mergeCheck.error',
        errorName: error instanceof Error ? error.name : typeof error,
      }),
    );
    return { success: false, message: FAILED_MESSAGE };
  }
}
