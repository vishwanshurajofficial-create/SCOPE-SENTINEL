/**
 * The analysis pipeline: facts + policy in, validated snapshot out.
 *
 * A→P of the mission lives here, minus the I/O: fetching facts, reading contracts and persisting
 * evidence belong to the adapter layer, which owns no decision logic. This module owns no I/O and
 * takes the instant as an argument, so every branch is testable with fixtures.
 *
 * Three "nothing to check" shapes are made explicit rather than allowed to read as compliance:
 *   - no changed files        → INCOMPLETE, because an empty diff is not a clean diff
 *   - no applicable policies  → INCOMPLETE, because an empty policy set is not proof of compliance
 *   - no usable contract      → INCOMPLETE from `checkScope`, which is OPEN-2's block
 */
import { analyzeSource } from './analyze/imports.ts';
import { checkScope, scopeIsComplete, toVerdicts, type ScopeFinding } from './contract/scope.ts';
import type { JiraChangeContract } from './contract/changeContract.ts';
import { type CompiledPolicy, sha256 } from './policy/compile.ts';
import {
  type ChangedFile,
  type Verdict,
  evaluatePolicy,
  isComplete,
} from './policy/evaluate.ts';
import {
  type Completeness,
  type EvidenceSnapshot,
  type PrIdentity,
  type SnapshotInput,
  buildSnapshot,
} from './evidence/snapshot.ts';
import { deriveDecision } from './decide.ts';

/** The facts the analysis needs. Fetching them is the adapter's job; this module never does I/O. */
export interface AnalysisInput {
  pr: PrIdentity;
  sourceSha: string;
  targetSha: string;
  /** Every path in the change set, as the diff reported it. */
  changed: readonly { path: string; change: 'added' | 'modified' | 'deleted' }[];
  /** Text of the analysable files at exactly `sourceSha`. A missing entry is a gap, not an empty file. */
  sources: readonly { path: string; text: string }[];
  /**
   * Paths the adapter deliberately skipped (binary, not a source file). They are not gaps: the
   * adapter stated why, and no rule can read a file that has no analysable text. Optional because
   * an adapter that skips nothing has nothing to declare.
   */
  notAnalysed?: readonly string[];
  policies: readonly CompiledPolicy[];
  contract: JiraChangeContract | null;
  /** Why the contract cannot authorise anything (expired, revoked, unreadable). */
  contractBlocker: string | null;
  trigger: SnapshotInput['trigger'];
  now: Date;
}

export interface Analysis {
  snapshot: EvidenceSnapshot;
  findings: ScopeFinding[];
  /** Parsing only. Network and storage time are the caller's, and are logged separately. */
  parseMs: number;
}

/** A whole-analysis gap, in the same shape as any other verdict, so it is hashed like one. */
function gapVerdict(ruleId: string, detail: string, path?: string): Verdict {
  return {
    ruleId,
    kind: 'ALLOWED_PATH',
    tier: 'A',
    severity: 'BLOCKING',
    status: 'INCOMPLETE',
    scope: 'changed-files',
    detail,
    ...(path === undefined ? {} : { path }),
  };
}

/**
 * A file with no text was never fetched, which is a gap rather than an empty file: analysing `''`
 * would report no imports and read as clean. Deletions carry `imports: []` because no text exists at
 * the source revision, and the rules that care about them read `change`, not `imports`.
 */
function toChangedFiles(input: AnalysisInput): { files: ChangedFile[]; gaps: Verdict[] } {
  const text = new Map(input.sources.map((source) => [source.path, source.text]));
  const notAnalysed = new Set(input.notAnalysed ?? []);
  const files: ChangedFile[] = [];
  const gaps: Verdict[] = [];
  for (const file of input.changed) {
    if (file.change === 'deleted') {
      files.push({ path: file.path, change: 'deleted', imports: [] });
      continue;
    }
    const content = text.get(file.path);
    if (content === undefined) {
      // A path the adapter stated a reason for (binary, not a source file) genuinely has no
      // imports: that is a fact, not an unknown, so it is [] and the path rules still see the file.
      if (notAnalysed.has(file.path)) {
        files.push({ path: file.path, change: file.change, imports: [] });
        continue;
      }
      // Otherwise the text went missing between the diff and here. null, not []: a rule that needs
      // imports must go INCOMPLETE, not "imports nothing".
      files.push({ path: file.path, change: file.change, imports: null });
      gaps.push(gapVerdict('source-available', `no source text was retrieved for ${file.path}`, file.path));
      continue;
    }
    files.push({
      path: file.path,
      change: file.change,
      imports: analyzeSource(file.path, content).imports,
      contentHash: sha256(content),
    });
  }
  return { files, gaps };
}

/**
 * Deterministic: the same input and the same `now` give the same snapshot id, which is what makes a
 * duplicate invocation an idempotent write rather than a second row.
 */
export function analyze(input: AnalysisInput): Analysis {
  const started = Date.now();
  const { files, gaps } = toChangedFiles(input);

  const verdicts: Verdict[] = [];
  if (input.changed.length === 0) {
    verdicts.push(gapVerdict('change-set', 'the diff contained no changed files'));
  }
  if (input.policies.length === 0) {
    verdicts.push(gapVerdict('policy-bundle', 'no applicable policies were found for this repository'));
  }
  for (const policy of input.policies) verdicts.push(...evaluatePolicy(policy, files));

  const scope = checkScope({
    contract: input.contract,
    contractBlocker: input.contractBlocker,
    changedPaths: input.changed,
  });
  verdicts.push(...toVerdicts(scope));
  verdicts.push(...gaps);

  const decision = deriveDecision(verdicts, scopeIsComplete(scope) && input.changed.length > 0);
  const completeness: Completeness = isComplete(verdicts) ? 'COMPLETE' : 'INCOMPLETE';

  const snapshot = buildSnapshot({
    pr: input.pr,
    sourceSha: input.sourceSha,
    targetSha: input.targetSha,
    policies: input.policies,
    verdicts,
    decision,
    completeness,
    trigger: input.trigger,
    analyzedAt: input.now.toISOString(),
  });

  return { snapshot, findings: scope, parseMs: Date.now() - started };
}
