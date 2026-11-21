/**
 * Revision-bound evidence: what was analysed, against which inputs, by which code.
 *
 * Which fields participate in the hash is a security property, so it is stated explicitly rather
 * than left implicit in the code:
 *
 *   HASHED (decision-bearing — editing any of these breaks the id):
 *     pr, sourceSha, targetSha, inputsHash, policies[{contractId,contentHash}],
 *     verdicts, decision, completeness, analyzerVersion, compilerVersion, snapshotVersion
 *
 *   NOT HASHED (provenance only, not authenticated):
 *     analyzedAt, trigger  — the clock and the webhook id do not change whether a merge is safe.
 *
 * Consequences, stated honestly:
 *  - Two analyses of the same revision with the same inputs produce the same id, so a duplicate
 *    webhook is an idempotent write rather than a second row. (Hashing `analyzedAt` would have
 *    broken this; the first version of this file did exactly that.)
 *  - Hashing does NOT make storage immutable. Anyone who can write our storage can write a
 *    consistent forgery. The id only makes an *inconsistent* edit detectable. Real protection is
 *    the merge check recomputing `inputsHash` from live policy, which a forger cannot predict.
 */
import { type CompiledPolicy, canonicalJson, inputsHash, sha256 } from '../policy/compile.ts';
import type { Verdict } from '../policy/evaluate.ts';

export const ANALYZER_VERSION = '1.0.0';
/** Bumped when the hashed field set changes: old snapshots must not verify under a new scheme. */
export const SNAPSHOT_VERSION = '1.0.0';

export type Decision = 'PASS' | 'FAIL' | 'NEEDS_REVIEW' | 'INCOMPLETE' | 'UNRESOLVED';
export type Completeness = 'COMPLETE' | 'INCOMPLETE';

export interface PrIdentity {
  id: number;
  repoFullName: string;
  workspace: string;
}

/** Merge-check inputs that may change between analysis and merge. The merge check supplies this. */
export interface RevisionIdentity {
  pr: PrIdentity;
  sourceSha: string;
}

export interface SnapshotInput {
  pr: PrIdentity;
  sourceSha: string;
  targetSha: string;
  policies: readonly CompiledPolicy[];
  verdicts: readonly Verdict[];
  decision: Decision;
  completeness: Completeness;
  trigger: { event: 'push' | 'reviewer' | 'manual'; eventId: string };
  analyzedAt: string;
}

export interface EvidenceSnapshot extends SnapshotInput {
  snapshotId: string;
  inputsHash: string;
  analyzerVersion: string;
  compilerVersion: string;
  snapshotVersion: string;
}

/**
 * Cache identity: (prId, sourceSha).
 * `targetSha` is deliberately excluded: the destination branch advancing does not invalidate
 * analysis of a source revision. It is carried as provenance and compared by the caller if needed.
 */
export function cacheKey(identity: RevisionIdentity): string {
  return `${identity.pr.workspace}|${identity.pr.repoFullName}#${identity.pr.id}@${identity.sourceSha}`;
}

function requireNonEmptyString(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${where}: must be a non-empty string`);
  return value;
}

/** Git SHAs are hex. Accepting arbitrary strings would let `''` or `'HEAD'` act as a revision. */
function requireSha(value: unknown, where: string): string {
  const sha = requireNonEmptyString(value, where);
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) throw new Error(`${where}: must be a hex commit SHA, got "${sha}"`);
  return sha;
}

/** The trust boundary. Everything arriving from storage passes through here before it is used. */
export function validateSnapshot(raw: unknown): EvidenceSnapshot {
  if (typeof raw !== 'object' || raw === null) throw new Error('snapshot: must be an object');
  const s = raw as Record<string, unknown>;
  const pr = s.pr as Record<string, unknown> | undefined;
  if (typeof pr !== 'object' || pr === null) throw new Error('snapshot: pr is required');
  if (!Number.isInteger(pr.id)) throw new Error('snapshot: pr.id must be an integer');
  const verdicts = s.verdicts;
  if (!Array.isArray(verdicts)) throw new Error('snapshot: verdicts must be an array');
  // The elements are dereferenced by verifySnapshot and by the decision itself, so an array of the
  // right type with the wrong contents throws downstream. C7 fixed the top-level fields and left
  // this; a corrupt row must block, never throw.
  verdicts.forEach((verdict, i) => {
    if (typeof verdict !== 'object' || verdict === null) throw new Error(`snapshot: verdicts[${i}] must be an object`);
    const v = verdict as Record<string, unknown>;
    if (typeof v.ruleId !== 'string' || v.ruleId.length === 0) throw new Error(`snapshot: verdicts[${i}].ruleId is required`);
    if (typeof v.status !== 'string') throw new Error(`snapshot: verdicts[${i}].status is required`);
  });
  if (s.completeness !== 'COMPLETE' && s.completeness !== 'INCOMPLETE') {
    throw new Error('snapshot: completeness must be COMPLETE or INCOMPLETE');
  }
  if (s.decision !== 'PASS' && s.decision !== 'FAIL' && s.decision !== 'NEEDS_REVIEW' && s.decision !== 'INCOMPLETE' && s.decision !== 'UNRESOLVED') {
    throw new Error(`snapshot: unknown decision ${JSON.stringify(s.decision)}`);
  }
  if (!Array.isArray(s.policies)) throw new Error('snapshot: policies must be an array');
  (s.policies as unknown[]).forEach((policy, i) => {
    if (typeof policy !== 'object' || policy === null) throw new Error(`snapshot: policies[${i}] must be an object`);
    const p = policy as Record<string, unknown>;
    for (const field of ['contractId', 'contentHash', 'compilerVersion']) {
      if (typeof p[field] !== 'string' || (p[field] as string).length === 0) {
        throw new Error(`snapshot: policies[${i}].${field} is required`);
      }
    }
  });

  return {
    ...(s as unknown as EvidenceSnapshot),
    pr: {
      id: pr.id as number,
      repoFullName: requireNonEmptyString(pr.repoFullName, 'snapshot: pr.repoFullName'),
      workspace: requireNonEmptyString(pr.workspace, 'snapshot: pr.workspace'),
    },
    sourceSha: requireSha(s.sourceSha, 'snapshot: sourceSha'),
    targetSha: requireSha(s.targetSha, 'snapshot: targetSha'),
    snapshotId: requireNonEmptyString(s.snapshotId, 'snapshot: snapshotId'),
    inputsHash: requireNonEmptyString(s.inputsHash, 'snapshot: inputsHash'),
    analyzerVersion: requireNonEmptyString(s.analyzerVersion, 'snapshot: analyzerVersion'),
    compilerVersion: requireNonEmptyString(s.compilerVersion, 'snapshot: compilerVersion'),
    snapshotVersion: requireNonEmptyString(s.snapshotVersion, 'snapshot: snapshotVersion'),
  };
}

/**
 * The hashed subset. `inputsHash` is hashed as *stored*, not recomputed, so editing the field is
 * detected. `buildSnapshot` computes it from the policies first, so the two agree by construction.
 * Verdicts are sorted because findings are a set: two analyses that found the same things in a
 * different order are the same evidence.
 */
function identityOf(
  s: SnapshotInput & { inputsHash: string } & Partial<Pick<EvidenceSnapshot, 'analyzerVersion' | 'compilerVersion'>>,
): unknown {
  return {
    snapshotVersion: SNAPSHOT_VERSION,
    pr: { id: s.pr.id, repoFullName: s.pr.repoFullName, workspace: s.pr.workspace },
    sourceSha: s.sourceSha,
    targetSha: s.targetSha,
    inputsHash: s.inputsHash,
    policies: s.policies.map((p) => ({ contractId: p.contractId, contentHash: p.contentHash })),
    verdicts: [...s.verdicts].sort((a, b) => {
      // A total order over every field, not just the identifying ones. Two policies may declare the
      // same rule id (findings.ts anticipates it), and two verdicts that tie on a partial key kept
      // their input order — so the same evidence set in a different policy order produced a
      // different id. Ties are now only field-identical verdicts, where order cannot matter.
      const key = (v: Verdict) =>
        [v.ruleId, v.kind, v.tier, v.severity, v.status, v.scope, v.path ?? '', v.line ?? 0, v.detail].join('\u0000');
      return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
    }),
    decision: s.decision,
    completeness: s.completeness,
    analyzerVersion: s.analyzerVersion ?? ANALYZER_VERSION,
    compilerVersion: s.compilerVersion ?? s.policies[0]?.compilerVersion ?? 'none',
  };
}

export function buildSnapshot(input: SnapshotInput): EvidenceSnapshot {
  const compilerVersions = new Set(input.policies.map((p) => p.compilerVersion));
  if (compilerVersions.size > 1) {
    throw new Error(`policies compiled by different compiler versions: ${[...compilerVersions].join(', ')}`);
  }
  const compilerVersion = input.policies[0]?.compilerVersion ?? 'none';
  const withVersions = {
    ...input,
    inputsHash: inputsHash(input.policies),
    analyzerVersion: ANALYZER_VERSION,
    compilerVersion,
  };
  return {
    ...withVersions,
    snapshotId: sha256(canonicalJson(identityOf(withVersions))),
    snapshotVersion: SNAPSHOT_VERSION,
  };
}

/**
 * Recompute the id and check it matches. `analyzerVersion` and `compilerVersion` are inside the
 * hash, so downgrading a snapshot's claimed version is detected rather than trusted.
 */
export function verifySnapshot(snapshot: EvidenceSnapshot): boolean {
  if (snapshot.snapshotVersion !== SNAPSHOT_VERSION) return false;
  return sha256(canonicalJson(identityOf(snapshot))) === snapshot.snapshotId;
}
