/**
 * Evaluation: compiled policy + facts about the changed files -> verdicts.
 *
 * Only Tier A rules produce verdicts. Tier B rules are declarations: absence of evidence in the
 * changed files does not prove them satisfied, so evaluating them would be a false negative
 * dressed as a pass. They are excluded by construction rather than by a flag someone can flip.
 *
 * This file knows nothing about git, Confluence or Forge. Facts come in, verdicts go out.
 */
import { matchesGlob } from 'node:path';
import { type Rule, type RuleKind, type Severity, tierOf } from './schema.ts';
import type { CompiledPolicy } from './compile.ts';

export type Status = 'VERIFIED' | 'VIOLATION' | 'INCOMPLETE' | 'UNRESOLVED';

export interface ImportRef {
  specifier: string;
  line: number;
}

export interface ChangedFile {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  /** null = imports unresolved (dynamic import with a computed argument, parse error). */
  imports: readonly ImportRef[] | null;
  /** Content hash, needed by API_CONTRACT_LOCK. Absent = rule cannot be checked. */
  contentHash?: string;
}

export interface Verdict {
  ruleId: string;
  kind: RuleKind;
  tier: 'A' | 'B';
  severity: Severity;
  status: Status;
  /** Always 'changed-files': no claim is made about code outside this pull request. */
  scope: 'changed-files';
  detail: string;
  path?: string;
  line?: number;
}

function verdict(rule: Rule, status: Status, detail: string, extra?: { path?: string; line?: number }): Verdict {
  const base = {
    ruleId: rule.id,
    kind: rule.kind,
    tier: tierOf(rule.kind),
    severity: rule.severity,
    status,
    scope: 'changed-files' as const,
    detail,
  };
  if (!extra) return base;
  return { ...base, ...(extra.path === undefined ? {} : { path: extra.path }), ...(extra.line === undefined ? {} : { line: extra.line }) };
}

function matches(path: string, glob: string): boolean {
  if (matchesGlob(path, glob)) return true;
  // "src/billing/**" must also protect a file that replaces the directory itself, or deleting the
  // directory and adding a file of the same name bypasses the protection silently.
  return glob.endsWith('/**') && path === glob.slice(0, -3);
}

/** The files a rule is about. Getting this wrong makes a rule INCOMPLETE on unrelated changes. */
function appliesTo(rule: Rule, files: readonly ChangedFile[]): readonly ChangedFile[] {
  const live = files.filter((file) => file.change !== 'deleted');
  switch (rule.kind) {
    case 'FORBID_IMPORT':
    case 'REQUIRE_IMPORT':
    case 'REQUIRED_AUDIT_CALL':
      return live.filter((file) => matches(file.path, rule.from));
    case 'DEPENDENCY_RESTRICTION':
      return live;
    case 'PROTECTED_PATH':
    case 'API_CONTRACT_LOCK':
      // Deletions matter here: a removed protected file is exactly what the rule must catch.
      return files.filter((file) => matches(file.path, rule.path));
    case 'ALLOWED_PATH':
      return files;
    case 'APPROVAL_REQUIRED':
      // Tier B, never evaluated; reachable only if that invariant is ever weakened.
      return [];
  }
}

/** Reasons a rule cannot be decided from these facts. Null when it can. */
function undecidable(rule: Rule, files: readonly ChangedFile[]): string | null {
  const scope = appliesTo(rule, files);
  if (scope.length === 0) return null;
  if (rule.kind === 'FORBID_IMPORT' || rule.kind === 'DEPENDENCY_RESTRICTION') {
    const unresolved = scope.filter((file) => file.imports === null);
    if (unresolved.length > 0) {
      return `imports unresolved in ${unresolved.map((file) => file.path).join(', ')}`;
    }
  }
  if (rule.kind === 'API_CONTRACT_LOCK' && scope.some((file) => file.contentHash === undefined)) {
    return 'content hash unavailable for a matching file';
  }
  return null;
}

/** Evaluate one Tier A rule. Returns [] when the rule does not apply to any changed file. */
function evaluateRule(rule: Rule, files: readonly ChangedFile[]): Verdict[] {
  const out: Verdict[] = [];

  switch (rule.kind) {
    case 'PROTECTED_PATH': {
      for (const file of appliesTo(rule, files)) {
        if (file.change === 'deleted') {
          // A deleted protected file cannot be inspected at its new revision: say so, don't guess.
          out.push(verdict(rule, 'UNRESOLVED', 'protected file deleted; cannot verify its replacement', { path: file.path }));
        } else {
          out.push(verdict(rule, 'VIOLATION', 'protected path was changed', { path: file.path }));
        }
      }
      return out;
    }

    case 'ALLOWED_PATH': {
      for (const file of files.filter((f) => !matches(f.path, rule.path))) {
        out.push(verdict(rule, 'VIOLATION', `path outside the allowed set (${rule.path})`, { path: file.path }));
      }
      return out;
    }

    case 'FORBID_IMPORT': {
      const gap = undecidable(rule, files);
      if (gap) return [verdict(rule, 'INCOMPLETE', gap)];
      for (const file of appliesTo(rule, files)) {
        for (const imported of file.imports ?? []) {
          if (imported.specifier === rule.module) {
            out.push(verdict(rule, 'VIOLATION', `imports "${rule.module}"`, { path: file.path, line: imported.line }));
          }
        }
      }
      return out;
    }

    case 'DEPENDENCY_RESTRICTION': {
      const gap = undecidable(rule, files);
      if (gap) return [verdict(rule, 'INCOMPLETE', gap)];
      for (const file of appliesTo(rule, files)) {
        if (rule.allowedInto.some((glob) => matches(file.path, glob))) continue;
        for (const imported of file.imports ?? []) {
          if (imported.specifier === rule.package) {
            out.push(
              verdict(rule, 'VIOLATION', `"${rule.package}" used outside its allowed locations`, {
                path: file.path,
                line: imported.line,
              }),
            );
          }
        }
      }
      return out;
    }

    case 'API_CONTRACT_LOCK': {
      const gap = undecidable(rule, files);
      if (gap) return [verdict(rule, 'INCOMPLETE', gap)];
      for (const file of appliesTo(rule, files)) {
        if (file.change === 'deleted') {
          out.push(verdict(rule, 'UNRESOLVED', 'locked contract deleted', { path: file.path }));
        } else if (file.contentHash !== rule.contractHash) {
          out.push(
            verdict(rule, 'VIOLATION', `locked contract changed (expected ${rule.contractHash})`, {
              path: file.path,
            }),
          );
        } else {
          out.push(verdict(rule, 'VERIFIED', 'locked contract unchanged', { path: file.path }));
        }
      }
      return out;
    }

    // Tier B kinds are filtered out before this switch runs; listing them keeps the switch exhaustive.
    case 'REQUIRE_IMPORT':
    case 'REQUIRED_AUDIT_CALL':
    case 'APPROVAL_REQUIRED':
      return out;
  }
}

export function evaluatePolicy(policy: CompiledPolicy, files: readonly ChangedFile[]): Verdict[] {
  return policy.rules
    .filter((rule) => tierOf(rule.kind) === 'A')
    .flatMap((rule) => evaluateRule(rule, files));
}

/**
 * The only thing an enforcement layer may act on. Tier B and ADVISORY findings never appear here,
 * so a declaration can never become a block.
 */
export function blockingFindings(verdicts: readonly Verdict[]): Verdict[] {
  return verdicts.filter(
    (v) => v.tier === 'A' && v.severity === 'BLOCKING' && (v.status === 'VIOLATION' || v.status === 'UNRESOLVED'),
  );
}

/** Any INCOMPLETE/UNRESOLVED verdict makes the whole analysis incomplete, whatever else passed. */
export function isComplete(verdicts: readonly Verdict[]): boolean {
  return verdicts.every((v) => v.status !== 'INCOMPLETE' && v.status !== 'UNRESOLVED');
}
