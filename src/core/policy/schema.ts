/**
 * ADR Policy Contract: the typed artifact an approved ADR compiles to.
 *
 * Prose cannot be enforced and an LLM in the enforcement path cannot be audited, so a contract is
 * a human-approved list of rules with precise selectors. This file holds the types and the runtime
 * checks; it imports nothing (no @forge/*, no node:*) so it stays testable under plain node --test.
 */

export type PathGlob = string;
export type Severity = 'BLOCKING' | 'ADVISORY';

export type Rule =
  | { kind: 'FORBID_IMPORT'; id: string; severity: Severity; from: PathGlob; module: string }
  | { kind: 'REQUIRE_IMPORT'; id: string; severity: Severity; from: PathGlob; module: string }
  | { kind: 'PROTECTED_PATH'; id: string; severity: Severity; path: PathGlob }
  | { kind: 'ALLOWED_PATH'; id: string; severity: Severity; path: PathGlob }
  | { kind: 'REQUIRED_AUDIT_CALL'; id: string; severity: Severity; from: PathGlob; callee: string }
  | {
      kind: 'DEPENDENCY_RESTRICTION';
      id: string;
      severity: Severity;
      package: string;
      allowedInto: PathGlob[];
    }
  | { kind: 'API_CONTRACT_LOCK'; id: string; severity: Severity; path: PathGlob; contractHash: string }
  | { kind: 'APPROVAL_REQUIRED'; id: string; severity: Severity; path: PathGlob; approverGroup: string };

export type RuleKind = Rule['kind'];

export const RULE_KINDS: readonly RuleKind[] = [
  'FORBID_IMPORT',
  'REQUIRE_IMPORT',
  'PROTECTED_PATH',
  'ALLOWED_PATH',
  'REQUIRED_AUDIT_CALL',
  'DEPENDENCY_RESTRICTION',
  'API_CONTRACT_LOCK',
  'APPROVAL_REQUIRED',
];

/**
 * Tier B: absence of evidence in changed files does not prove the rule is satisfied (a required
 * import may arrive through a barrel file; an audit call may sit behind a conditional; approval
 * needs an authenticated reviewer read). So Tier B may be declared but never blocks (D12).
 */
const TIER_B: ReadonlySet<RuleKind> = new Set<RuleKind>([
  'REQUIRE_IMPORT',
  'REQUIRED_AUDIT_CALL',
  'APPROVAL_REQUIRED',
]);

export function tierOf(kind: RuleKind): 'A' | 'B' {
  return TIER_B.has(kind) ? 'B' : 'A';
}

/**
 * A malformed glob must be rejected here, not left to match nothing later: `path.matchesGlob`
 * returns false (never throws) for a broken pattern, so a typo would silently disable a rule and
 * the check would report PASS. That silent pass is the failure mode this validator exists to stop.
 */
export function validateGlob(glob: unknown, where: string): PathGlob {
  if (typeof glob !== 'string' || glob.length === 0) {
    throw new Error(`${where}: glob must be a non-empty string`);
  }
  if (glob.startsWith('/')) {
    throw new Error(`${where}: glob must be repo-relative, got "${glob}"`);
  }
  // A backslash is a path separator on Windows and an escape elsewhere; either reading is a
  // different glob than the author wrote, so it is refused rather than guessed at.
  if (glob.includes('\\')) {
    throw new Error(`${where}: glob must use forward slashes only, got "${glob}"`);
  }
  if (glob.split('/').includes('..')) {
    throw new Error(`${where}: glob must not escape the repo, got "${glob}"`);
  }
  const closer: Record<string, string> = { '[': ']', '{': '}' };
  const open: string[] = [];
  for (const ch of glob) {
    if (closer[ch]) open.push(closer[ch] as string);
    else if (ch === ']' || ch === '}') {
      if (open.pop() !== ch) throw new Error(`${where}: unbalanced "${ch}" in glob "${glob}"`);
    }
  }
  if (open.length > 0) throw new Error(`${where}: unclosed "${open[0]}" in glob "${glob}"`);

  // A glob that cannot match anything is a rule that silently never fires, and Node's matchesGlob
  // returns false for these instead of throwing. Refuse them here, where the author still sees it.
  if (glob.endsWith('/')) {
    throw new Error(`${where}: glob must not end with "/", got "${glob}"`);
  }
  for (const group of glob.matchAll(/\[([^\]]*)\]|\{([^}]*)\}/g)) {
    const characterClass = group[1];
    const inner = characterClass ?? group[2] ?? '';
    if (inner.length === 0) {
      throw new Error(`${where}: empty class "${group[0]}" in glob "${glob}" matches nothing`);
    }
    if (characterClass !== undefined) {
      for (const range of characterClass.matchAll(/(.)-(.)/g)) {
        if (range[1]!.codePointAt(0)! > range[2]!.codePointAt(0)!) {
          throw new Error(`${where}: reversed range "${range[0]}" in glob "${glob}" matches nothing`);
        }
      }
    }
  }
  return glob;
}

function requireString(rule: Record<string, unknown>, field: string, where: string): string {
  const value = rule[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${where}: "${field}" must be a non-empty string`);
  }
  return value;
}

function requireSeverity(rule: Record<string, unknown>, where: string): Severity {
  const value = rule.severity;
  if (value !== 'BLOCKING' && value !== 'ADVISORY') {
    throw new Error(`${where}: "severity" must be BLOCKING or ADVISORY`);
  }
  return value;
}

/**
 * Runtime validation at the trust boundary: contracts arrive from storage or an external page, so
 * the compile path must not trust the declared TypeScript type.
 */
export function validateRule(input: unknown, index: number): Rule {
  if (typeof input !== 'object' || input === null) {
    throw new Error(`rule[${index}]: must be an object`);
  }
  const rule = input as Record<string, unknown>;
  const id = requireString(rule, 'id', `rule[${index}]`);
  const where = `rule "${id}"`;
  const severity = requireSeverity(rule, where);
  const kind = rule.kind;
  if (typeof kind !== 'string' || !(RULE_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`${where}: unknown kind ${JSON.stringify(kind)}`);
  }
  const ruleKind = kind as RuleKind;

  if (tierOf(ruleKind) === 'B' && severity === 'BLOCKING') {
    throw new Error(
      `${where}: ${ruleKind} is Tier B — it cannot be decided soundly from changed files, so it ` +
        `may be ADVISORY but never BLOCKING`,
    );
  }

  const glob = (field: string): PathGlob => validateGlob(rule[field], `${where}.${field}`);

  switch (ruleKind) {
    case 'FORBID_IMPORT':
    case 'REQUIRE_IMPORT':
      return { kind: ruleKind, id, severity, from: glob('from'), module: requireString(rule, 'module', where) };
    case 'PROTECTED_PATH':
    case 'ALLOWED_PATH':
      return { kind: ruleKind, id, severity, path: glob('path') };
    case 'REQUIRED_AUDIT_CALL':
      return {
        kind: ruleKind,
        id,
        severity,
        from: glob('from'),
        callee: requireString(rule, 'callee', where),
      };
    case 'DEPENDENCY_RESTRICTION': {
      const allowedInto = rule.allowedInto;
      if (!Array.isArray(allowedInto) || allowedInto.length === 0) {
        throw new Error(`${where}: "allowedInto" must be a non-empty array of globs`);
      }
      return {
        kind: ruleKind,
        id,
        severity,
        package: requireString(rule, 'package', where),
        allowedInto: allowedInto.map((globValue, i) =>
          validateGlob(globValue, `${where}.allowedInto[${i}]`),
        ),
      };
    }
    case 'API_CONTRACT_LOCK':
      return {
        kind: ruleKind,
        id,
        severity,
        path: glob('path'),
        contractHash: requireString(rule, 'contractHash', where),
      };
    case 'APPROVAL_REQUIRED':
      return {
        kind: ruleKind,
        id,
        severity,
        path: glob('path'),
        approverGroup: requireString(rule, 'approverGroup', where),
      };
  }
}
