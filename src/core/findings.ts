/**
 * Findings: the minimum a reviewer or an API consumer needs, derived from verdicts.
 *
 * The decision, completeness and revision are properties of the *analysis*, so they live on the
 * report rather than being copied onto every finding. A finding says what is wrong and where.
 *
 * Remediation is generated from the verdict status rather than from free text, so it can never
 * promise something the check did not establish.
 */
import type { CompiledPolicy } from './policy/compile.ts';
import type { Status, Verdict } from './policy/evaluate.ts';
import type { Severity } from './policy/schema.ts';
import type { Completeness, Decision } from './evidence/snapshot.ts';

export interface Finding {
  /** Stable within one analysis: rule, path and line. */
  id: string;
  status: Status;
  severity: Severity;
  ruleId: string;
  /** The contracts that declare this rule id. Empty means no policy declared it (scope findings). */
  policyRefs: string[];
  path?: string;
  line?: number;
  detail: string;
  remediation: string;
}

export interface FindingsReport {
  decision: Decision;
  completeness: Completeness;
  sourceSha: string;
  findings: Finding[];
  /** One line for the Bitbucket check panel. Carries no source code and no infrastructure detail. */
  summary: string;
}

const REMEDIATION: { [K in Status]: string } = {
  VERIFIED: '',
  VIOLATION: 'change the offending code so the rule is satisfied, or amend the contract through its approval process',
  INCOMPLETE: 'the check could not decide this; the stated evidence gap must be closed before merging',
  UNRESOLVED: 'the check could not resolve this target; restore it or amend the contract through its approval process',
};

function findingId(verdict: Verdict): string {
  return `${verdict.ruleId}@${verdict.path ?? '-'}:${verdict.line ?? 0}:${verdict.status}`;
}

/** Rule ids are unique within a policy but not across policies, so a rule may cite several. */
function refsOf(ruleId: string, policies: readonly CompiledPolicy[]): string[] {
  return policies.filter((policy) => policy.rules.some((rule) => rule.id === ruleId)).map((p) => p.contractId);
}

export function describeFindings(
  verdicts: readonly Verdict[],
  policies: readonly CompiledPolicy[],
  decision: Decision,
  completeness: Completeness,
  sourceSha: string,
): FindingsReport {
  // VERIFIED verdicts are not findings; they are the absence of one. Reporting them would bury the
  // real ones in a clean PR.
  const findings = verdicts
    .filter((verdict) => verdict.status !== 'VERIFIED')
    .map((verdict) => ({
      id: findingId(verdict),
      status: verdict.status,
      severity: verdict.severity,
      ruleId: verdict.ruleId,
      policyRefs: refsOf(verdict.ruleId, policies),
      ...(verdict.path === undefined ? {} : { path: verdict.path }),
      ...(verdict.line === undefined ? {} : { line: verdict.line }),
      detail: verdict.detail,
      remediation: REMEDIATION[verdict.status],
    }));

  const count = (status: Status) => findings.filter((f) => f.status === status).length;
  const blocking = count('VIOLATION');
  const gaps = count('INCOMPLETE') + count('UNRESOLVED');
  const summary =
    decision === 'PASS'
      ? 'no blocking findings'
      : `${blocking} violation(s), ${gaps} undecided finding(s).`;

  return { decision, completeness, sourceSha, findings, summary };
}
