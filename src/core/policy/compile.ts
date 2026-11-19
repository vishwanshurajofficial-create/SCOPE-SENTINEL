/**
 * Deterministic compiler: approved contract record -> executable policy.
 *
 * The hash is over the *compiled* rules, not the prose, so a whitespace edit cannot change
 * semantics and a semantic edit cannot hide behind an unchanged page version.
 */
import { createHash } from 'node:crypto';
import { type Rule, tierOf, validateRule } from './schema.ts';

export const COMPILER_VERSION = '1.0.0';

export interface Approval {
  approvedBy: string;
  approvedAt: string;
  /** The transition that authorised it. Without this, approval is an unverifiable claim. */
  transitionId: string;
}

export interface ContractSource {
  /** Confluence page id, or the Jira issue key. Re-read at analysis time to detect edits. */
  pageId: string;
  version: number;
}

export interface ContractRecord {
  contractId: string;
  source: ContractSource;
  approval: Approval | null;
  rules: unknown[];
}

export interface CompiledPolicy {
  contractId: string;
  source: ContractSource;
  compilerVersion: string;
  rules: Rule[];
  ruleCount: number;
  tierACount: number;
  tierBCount: number;
  /** sha256 over the canonical form of `rules`. Order-independent (rules are sorted). */
  contentHash: string;
}

/**
 * JSON with recursively sorted keys. Two records that mean the same thing must hash the same,
 * so the object is rebuilt in key order rather than relying on insertion order.
 */
export function canonicalJson(value: unknown): string {
  // JSON.stringify maps NaN/Infinity to `null` and `undefined` to nothing, so different values
  // would hash identically — a Second Preimage on a hash that decides merges. Refuse them instead.
  if (value === undefined) throw new Error('canonicalJson: undefined is not serialisable');
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error(`canonicalJson: ${value} is not serialisable`);
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Sort key: rule id, then kind, then canonical body. Ids are what authors use to waive a finding,
 * so a duplicate id would make a waiver ambiguous — that is rejected rather than sorted away.
 */
function sortRules(rules: Rule[]): Rule[] {
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.id)) throw new Error(`duplicate rule id "${rule.id}"`);
    seen.add(rule.id);
  }
  return [...rules].sort((a, b) => {
    const byId = a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    if (byId !== 0) return byId;
    return canonicalJson(a) < canonicalJson(b) ? -1 : 1;
  });
}

/**
 * Compile. Throws rather than returning a partial policy: a contract that cannot be compiled must
 * never reach the enforcement path, because the failure would read as "no rules apply".
 */
export function compile(record: ContractRecord): CompiledPolicy {
  // AC1.3: no approval metadata, no executable policy. This is the load-bearing control — a
  // contract anyone could compile would make approval decorative.
  if (!record.approval) {
    throw new Error(
      `contract "${record.contractId}": cannot compile without approval metadata ` +
        `(approvedBy, approvedAt, transitionId)`,
    );
  }
  if (!record.approval.transitionId) {
    throw new Error(
      `contract "${record.contractId}": approval.transitionId is required — an approval with no ` +
        `attributable transition cannot be verified`,
    );
  }
  if (!Number.isInteger(record.source.version) || record.source.version < 1) {
    throw new Error(`contract "${record.contractId}": source.version must be a positive integer`);
  }
  if (!Array.isArray(record.rules)) {
    throw new Error(`contract "${record.contractId}": rules must be an array`);
  }

  const rules = sortRules(record.rules.map(validateRule));
  const byTier = (tier: 'A' | 'B') => rules.filter((rule) => tierOf(rule.kind) === tier).length;

  return {
    contractId: record.contractId,
    source: { pageId: record.source.pageId, version: record.source.version },
    compilerVersion: COMPILER_VERSION,
    rules,
    ruleCount: rules.length,
    tierACount: byTier('A'),
    tierBCount: byTier('B'),
    contentHash: sha256(canonicalJson(rules)),
  };
}

/** Ordered inputs hash: what the analysis was computed against, recomputed live in the merge check. */
export function inputsHash(policies: readonly CompiledPolicy[]): string {
  const ordered = [...policies]
    .map((policy) => ({ contractId: policy.contractId, contentHash: policy.contentHash }))
    .sort((a, b) => (a.contractId < b.contractId ? -1 : a.contractId > b.contractId ? 1 : 0));
  return sha256(canonicalJson(ordered));
}
