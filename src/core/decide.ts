/**
 * The merge check decision. One function, one test file, every path fail-closed.
 *
 * Two properties are structural rather than conventional:
 *  - BINDING. The snapshot must belong to the PR and source revision being merged. Without this
 *    check a snapshot from another repository, or from an older commit of the same PR, is a valid
 *    snapshot and would be read as an allow. That is the race the mission forbids.
 *  - FRESHNESS. `inputsHash` is recomputed from the live policies, so an ADR edited after analysis
 *    invalidates the snapshot with no flag to forget to set.
 *
 * It performs no I/O and takes no clock. Callers fetch; this decides.
 */
import { inputsHash, type CompiledPolicy } from './policy/compile';
import { blockingFindings, isComplete, type Verdict } from './policy/evaluate';
import type { Decision, EvidenceSnapshot, RevisionIdentity } from './evidence/snapshot';
import { verifySnapshot, validateSnapshot } from './evidence/snapshot';

export type BlockReason =
  | 'NO_SNAPSHOT'
  | 'STORAGE_ERROR'
  | 'MALFORMED'
  | 'WRONG_SUBJECT'
  | 'STALE_REVISION'
  | 'TAMPERED'
  | 'POLICY_CHANGED'
  | 'VERSION_CHANGED'
  | 'INCOMPLETE'
  | 'NOT_PASS'
  | 'INTERNAL_ERROR'
  | 'INVALID_SIGNATURE'
  | 'EXPIRED'
  | 'REVOKED'
  | 'UNKNOWN_KEY';

export interface DecisionInput {
  /** null = nothing analysed for this revision yet. */
  snapshot: EvidenceSnapshot | null;
  /** What is actually being merged. The snapshot must match this. */
  subject: RevisionIdentity;
  /** The policies currently in force, as read now. */
  livePolicies: readonly CompiledPolicy[];
  /** Where the decision engine is run: the versions it can interpret. */
  supported: { analyzerVersion: string; compilerVersion: string };
  /** Set when the storage read itself failed. A read failure must block, not throw. */
  storageError?: string;
  /**
   * Set when the live policy read failed. Without it, an empty `livePolicies` is indistinguishable
   * from a failed read, and `inputsHash([])` would match a snapshot analysed against no contracts —
   * a pass by accident. Kept separate from `storageError` so the message names the real cause.
   */
  policyError?: string;
}

export interface MergeDecision {
  success: boolean;
  message: string;
  /** Internal reason, for logs and the admin view. */
  reason: BlockReason | 'PASS';
}

function block(reason: BlockReason, message: string): MergeDecision {
  return { success: false, message: `SCOPE-SENTINEL: ${message}`, reason };
}

/** The snapshot must be about this PR, in this repo, in this workspace, at this commit. */
function identityBlocker(snapshot: EvidenceSnapshot, subject: RevisionIdentity): BlockReason | null {
  const samePr =
    snapshot.pr.id === subject.pr.id &&
    snapshot.pr.repoFullName === subject.pr.repoFullName &&
    snapshot.pr.workspace === subject.pr.workspace;
  if (!samePr) return 'WRONG_SUBJECT';
  // A different source commit means this analysis is about different code. Blocks, never allows.
  if (snapshot.sourceSha !== subject.sourceSha) return 'STALE_REVISION';
  return null;
}

const BLOCK_MESSAGE: Partial<Record<BlockReason, string>> = {
  WRONG_SUBJECT: 'the evidence for this revision belongs to a different pull request or repository.',
  STALE_REVISION: 'the analysis is for a different commit than the one being merged. Push again.',
  NO_SNAPSHOT: 'no analysis exists for this revision yet. Push again, or re-run the check.',
  MALFORMED: 'the evidence row is malformed.',
  TAMPERED: 'evidence for this revision failed its integrity check.',
  POLICY_CHANGED: 'the governance policy changed after this revision was analysed. Re-analysis is required.',
  VERSION_CHANGED: 'the analyser changed since this revision was analysed. Re-analysis is required.',
  INVALID_SIGNATURE: 'the signed evidence signature does not verify.',
  EXPIRED: 'the signed evidence has expired.',
  REVOKED: 'the signed evidence has been revoked.',
  UNKNOWN_KEY: 'the signing key is not recognised.',
};

const NOT_PASS_MESSAGE: Record<Decision, string> = {
  PASS: '',
  FAIL: 'this revision has blocking policy violations. See the check details.',
  NEEDS_REVIEW: 'this revision requires additional approval before it can merge.',
  INCOMPLETE: 'analysis for this revision could not be completed.',
  UNRESOLVED: 'analysis for this revision left targets unresolved.',
};

/**
 * Ordered checks. Cheap identity checks first, so the reported reason is the real one rather than
 * a generic failure, and so a wrong-subject snapshot is never even evaluated for freshness.
 */
export function decideMerge(input: DecisionInput): MergeDecision {
  // The messages are rendered in Bitbucket, so they carry no infrastructure detail. The reason code
  // is what the caller logs.
  if (input.storageError !== undefined) {
    return block('STORAGE_ERROR', 'governance evidence could not be read.');
  }
  if (input.policyError !== undefined) {
    return block('STORAGE_ERROR', 'the governance policy could not be read.');
  }

  const { snapshot } = input;
  if (snapshot === null) return block('NO_SNAPSHOT', BLOCK_MESSAGE.NO_SNAPSHOT as string);

  // Validation before any field is read: a malformed row must block, never throw. Reading
  // `snapshot.pr.id` on a corrupt row was an uncaught TypeError in the first version.
  let validated: EvidenceSnapshot;
  try {
    validated = validateSnapshot(snapshot);
  } catch {
    return block('MALFORMED', BLOCK_MESSAGE.MALFORMED as string);
  }

  const identity = identityBlocker(validated, input.subject);
  if (identity !== null) return block(identity, BLOCK_MESSAGE[identity] as string);

  // A snapshot that does not reproduce its own id was edited outside the analysis path. Checked
  // after identity so a foreign row is reported as foreign rather than as tampering.
  if (!verifySnapshot(validated)) return block('TAMPERED', BLOCK_MESSAGE.TAMPERED as string);

  if (validated.inputsHash !== inputsHash(input.livePolicies)) {
    return block('POLICY_CHANGED', BLOCK_MESSAGE.POLICY_CHANGED as string);
  }

  if (
    validated.analyzerVersion !== input.supported.analyzerVersion ||
    validated.compilerVersion !== input.supported.compilerVersion
  ) {
    return block('VERSION_CHANGED', BLOCK_MESSAGE.VERSION_CHANGED as string);
  }

  if (validated.completeness !== 'COMPLETE' || !isComplete(validated.verdicts)) {
    const gap = validated.verdicts.find((v) => v.status === 'INCOMPLETE' || v.status === 'UNRESOLVED');
    // `isComplete([])` is false, so a row claiming PASS with no verdicts lands here: zero verdicts
    // is "nothing was evaluated", never "nothing was wrong".
    return block('INCOMPLETE', `analysis is incomplete${gap ? `: ${gap.detail}` : ''}.`);
  }

  if (validated.decision !== 'PASS') return block('NOT_PASS', NOT_PASS_MESSAGE[validated.decision]);

  // Belt and braces: a snapshot claiming PASS while carrying blocking findings is inconsistent.
  // Trusting `decision` alone would let a bug in the analyser become a merge.
  const blocking = blockingFindings(validated.verdicts);
  if (blocking.length > 0) {
    const first = blocking[0]!;
    return block(
      'NOT_PASS',
      `${blocking.length} blocking finding(s); first: ${first.detail} (${first.path ?? 'no path'}).`,
    );
  }

  return { success: true, message: 'SCOPE-SENTINEL: governance evidence present and current.', reason: 'PASS' };
}

/**
 * Derive the internal decision from verdicts, so `decision` and `verdicts` cannot drift apart at
 * write time. `NEEDS_REVIEW` is reachable only when approvals are modelled; until then it is not
 * invented here.
 */
export function deriveDecision(verdicts: readonly Verdict[], scopeComplete: boolean): Decision {
  // An unresolved target is worse than a plain gap: say which one it is.
  if (verdicts.some((v) => v.status === 'UNRESOLVED')) return 'UNRESOLVED';
  if (!scopeComplete || !isComplete(verdicts)) return 'INCOMPLETE';
  return blockingFindings(verdicts).length > 0 ? 'FAIL' : 'PASS';
}
