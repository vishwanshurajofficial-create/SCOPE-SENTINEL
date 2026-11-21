/**
 * Scope check: does this PR touch anything the change contract did not authorise?
 *
 * Only the changed-file set is examined — files outside the PR are never fetched (M2 §8.2).
 * A path that matches an authorized glob passes; a path matching a protected glob fails even if
 * it is also authorised, because protection is the narrower promise and must win (M1 precedence).
 */
import { matchesGlob } from 'node:path';
import type { JiraChangeContract } from '../contract/changeContract.ts';
import type { Verdict } from '../policy/evaluate.ts';

export type ScopeStatus = 'VERIFIED' | 'VIOLATION' | 'INCOMPLETE' | 'UNRESOLVED';

export interface ScopeFinding {
  path: string;
  status: ScopeStatus;
  detail: string;
  ruleId: string;
  scope: 'changed-files';
}

function matches(path: string, glob: string): boolean {
  if (matchesGlob(path, glob)) return true;
  return glob.endsWith('/**') && path === glob.slice(0, -3);
}

const ALLOWED = 'change-contract:allowed';

export interface ScopeInput {
  contract: JiraChangeContract | null;
  /** Reason the contract could not be used (expired, revoked, unparseable). */
  contractBlocker: string | null;
  changedPaths: readonly { path: string; change: 'added' | 'modified' | 'deleted' }[];
}

export function checkScope(input: ScopeInput): ScopeFinding[] {
  // No usable contract means no authorization to compare against: incomplete, not a violation.
  // The decision layer blocks on incompleteness, so this still fails closed.
  if (input.contract === null || input.contractBlocker !== null) {
    const reason = input.contractBlocker ?? 'no change contract';
    return input.changedPaths.map((file) => ({
      path: file.path,
      status: 'INCOMPLETE' as const,
      detail: reason,
      ruleId: ALLOWED,
      scope: 'changed-files' as const,
    }));
  }

  const { contract } = input;
  return input.changedPaths.map((file) => {
    const protectedMatch = contract.protectedPaths.find((glob) => matches(file.path, glob));
    if (protectedMatch) {
      return {
        path: file.path,
        status: 'VIOLATION' as const,
        detail: `protected by ${protectedMatch}; protection outranks authorization`,
        ruleId: ALLOWED,
        scope: 'changed-files' as const,
      };
    }
    const authorized = contract.authorizedPaths.some((glob) => matches(file.path, glob));
    if (!authorized) {
      return {
        path: file.path,
        status: 'VIOLATION' as const,
        detail: `not covered by change contract ${contract.issueKey} v${contract.version}`,
        ruleId: ALLOWED,
        scope: 'changed-files' as const,
      };
    }
    return {
      path: file.path,
      status: 'VERIFIED' as const,
      detail: 'authorised by change contract',
      ruleId: ALLOWED,
      scope: 'changed-files' as const,
    };
  });
}

/** A violation is decided, not undecided: only INCOMPLETE/UNRESOLVED mean "could not tell". */
export function scopeIsComplete(findings: readonly ScopeFinding[]): boolean {
  return findings.every((f) => f.status !== 'INCOMPLETE' && f.status !== 'UNRESOLVED');
}

/**
 * Scope findings as verdicts, so one decision path covers both rule evaluation and authorisation.
 *
 * Without this, a path the change contract does not authorise would be a `VIOLATION` that
 * `deriveDecision` never sees — the verdict list would be clean and the merge would pass. `kind` is
 * `ALLOWED_PATH` because that is exactly what a change contract is: an allowed set of paths.
 */
export function toVerdicts(findings: readonly ScopeFinding[]): Verdict[] {
  return findings.map((finding) => ({
    ruleId: finding.ruleId,
    kind: 'ALLOWED_PATH' as const,
    tier: 'A' as const,
    severity: 'BLOCKING' as const,
    status: finding.status,
    scope: 'changed-files' as const,
    detail: finding.detail,
    path: finding.path,
  }));
}

export function scopeViolations(findings: readonly ScopeFinding[]): ScopeFinding[] {
  return findings.filter((f) => f.status === 'VIOLATION');
}
