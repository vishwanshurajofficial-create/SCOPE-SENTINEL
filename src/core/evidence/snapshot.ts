/**
 * Revision-bound evidence: what was analysed, against which inputs, by which code.
 *
 * The type makes two forgeries expensive and one mistake impossible:
 *  - `inputsHash` is recomputed from the *compiled policies* at build time, so a snapshot cannot
 *    claim inputs it was not computed from.
 *  - `analyzerVersion`/`compilerVersion` are baked in, so a snapshot produced by older code is
 *    identifiable rather than silently trusted.
 *  - `sourceSha`/`targetSha` are required fields: there is no way to construct a snapshot without
 *    binding it to a revision, which is what AC2.4 asks for.
 */
import { type CompiledPolicy, canonicalJson, inputsHash, sha256 } from '../policy/compile.ts';
import type { Verdict } from '../policy/evaluate.ts';

export const ANALYZER_VERSION = '1.0.0';

export type Decision = 'PASS' | 'FAIL' | 'NEEDS_REVIEW' | 'INCOMPLETE' | 'UNRESOLVED';

export interface SnapshotInput {
  pr: { id: number; repoFullName: string; workspace: string };
  sourceSha: string;
  targetSha: string;
  policies: readonly CompiledPolicy[];
  verdicts: readonly Verdict[];
  decision: Decision;
  completeness: 'COMPLETE' | 'INCOMPLETE';
  trigger: { event: 'push' | 'reviewer' | 'manual'; eventId: string };
  analyzedAt: string;
}

export interface EvidenceSnapshot extends SnapshotInput {
  snapshotId: string;
  inputsHash: string;
  analyzerVersion: string;
  compilerVersion: string;
}

/** Everything except the derived fields, hashed. `snapshotId` is derived from this, not the reverse. */
function identityOf(input: SnapshotInput): unknown {
  return {
    pr: input.pr,
    sourceSha: input.sourceSha,
    targetSha: input.targetSha,
    inputsHash: inputsHash(input.policies),
    policies: input.policies.map((p) => ({ contractId: p.contractId, contentHash: p.contentHash })),
    verdicts: input.verdicts,
    decision: input.decision,
    completeness: input.completeness,
    trigger: input.trigger,
    analyzedAt: input.analyzedAt,
  };
}

/**
 * Two analyses of the same revision with the same inputs and findings produce the same id, so a
 * duplicate webhook is a harmless no-op write rather than a second row (M3 hazard table).
 */
export function buildSnapshot(input: SnapshotInput): EvidenceSnapshot {
  const compilerVersions = new Set(input.policies.map((p) => p.compilerVersion));
  if (compilerVersions.size > 1) {
    throw new Error(`policies compiled by different compiler versions: ${[...compilerVersions].join(', ')}`);
  }
  const snapshotId = sha256(canonicalJson(identityOf(input)));
  return {
    ...input,
    snapshotId,
    inputsHash: inputsHash(input.policies),
    analyzerVersion: ANALYZER_VERSION,
    compilerVersion: input.policies[0]?.compilerVersion ?? 'none',
  };
}

/**
 * Recompute the id and check it matches. Called by the merge check before trusting a row: a row
 * edited in storage will not reproduce its own id, so tampering is detectable even though storage
 * is not immutable (the plan is explicit that it must not claim to be).
 */
export function verifySnapshot(snapshot: EvidenceSnapshot): boolean {
  return sha256(canonicalJson(identityOf(snapshot))) === snapshot.snapshotId;
}
