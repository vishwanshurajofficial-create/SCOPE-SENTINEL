/**
 * The merge check decision. One function, one test file, every path fail-closed.
 *
 * This is the only place a merge is allowed or blocked, and it takes the *live* policy inputs so
 * the anti-staleness property is structural: an ADR edited after analysis changes `liveInputsHash`
 * and the snapshot stops matching. There is no flag to forget to set.
 *
 * It performs no I/O. Callers fetch; this decides.
 */
import { inputsHash, type CompiledPolicy } from './policy/compile.ts';
import { blockingFindings, isComplete, type Verdict } from './policy/evaluate.ts';
import type { Decision, EvidenceSnapshot } from './evidence/snapshot.ts';
import { verifySnapshot } from './evidence/snapshot.ts';

export interface DecisionInput {
  /** null = nothing analysed for this revision yet. */
  snapshot: EvidenceSnapshot | null;
  /** The policies currently in force, as read now. */
  livePolicies: readonly CompiledPolicy[];
  analyzerVersion: string;
  compilerVersion: string;
}

export interface MergeDecision {
  success: boolean;
  message: string;
  /** The internal reason, for logs and the admin view. Never shown to the merging user verbatim. */
  reason:
    | 'PASS'
    | 'NO_SNAPSHOT'
    | 'TAMPERED'
    | 'POLICY_CHANGED'
    | 'INCOMPLETE'
    | 'NOT_PASS'
    | 'VERSION_CHANGED'
    | 'INTERNAL_ERROR';
}

function block(reason: MergeDecision['reason'], message: string): MergeDecision {
  return { success: false, message: `SCOPE-SENTINEL: ${message}`, reason };
}

/**
 * Ordered checks. The order is deliberate: cheap identity checks first, so a policy change is
 * reported as a policy change rather than as a generic failure.
 */
export function decideMerge(input: DecisionInput): MergeDecision {
  const { snapshot } = input;

  if (snapshot === null) {
    return block('NO_SNAPSHOT', 'no analysis exists for this revision yet. Push again, or re-run the check.');
  }

  // A row that does not reproduce its own id was edited outside the analysis path.
  if (!verifySnapshot(snapshot)) {
    return block('TAMPERED', 'evidence for this revision failed its integrity check.');
  }

  const live = inputsHash(input.livePolicies);
  if (snapshot.inputsHash !== live) {
    return block(
      'POLICY_CHANGED',
      'the governance policy changed after this revision was analysed. Re-analysis is required.',
    );
  }

  if (snapshot.analyzerVersion !== input.analyzerVersion || snapshot.compilerVersion !== input.compilerVersion) {
    return block('VERSION_CHANGED', 'the analyser changed since this revision was analysed. Re-analysis is required.');
  }

  if (snapshot.completeness !== 'COMPLETE' || !isComplete(snapshot.verdicts)) {
    const gap = snapshot.verdicts.find((v) => v.status === 'INCOMPLETE' || v.status === 'UNRESOLVED');
    return block('INCOMPLETE', `analysis is incomplete${gap ? `: ${gap.detail}` : ''}.`);
  }

  if (snapshot.decision !== 'PASS') {
    return block('NOT_PASS', `decision for this revision is ${snapshot.decision}.`);
  }

  // Belt and braces: a snapshot claiming PASS while carrying blocking findings is inconsistent.
  // Trusting `decision` alone would let a bug in the analyser become a merge.
  const blocking = blockingFindings(snapshot.verdicts);
  if (blocking.length > 0) {
    const first = blocking[0]!;
    return block('NOT_PASS', `${blocking.length} blocking finding(s); first: ${first.detail} (${first.path ?? 'no path'}).`);
  }

  return { success: true, message: 'SCOPE-SENTINEL: governance evidence present and current.', reason: 'PASS' };
}

/**
 * Derive the internal decision from verdicts, so `decision` and `verdicts` cannot drift apart at
 * write time. `NEEDS_REVIEW` is never reachable here — nothing in Tier A produces it yet — so it is
 * not invented.
 */
export function deriveDecision(verdicts: readonly Verdict[], scopeComplete: boolean): Decision {
  if (!scopeComplete || !isComplete(verdicts)) {
    const unresolved = verdicts.some((v) => v.status === 'UNRESOLVED');
    return unresolved ? 'UNRESOLVED' : 'INCOMPLETE';
  }
  return blockingFindings(verdicts).length > 0 ? 'FAIL' : 'PASS';
}
