/**
 * The policy and change-contract source, behind one boundary.
 *
 * This is the seam the enforcement path reads through, and nothing else. It returns raw contract
 * records; compiling them is the pipeline's job so that a record without a verifiable approval
 * blocks instead of being skipped.
 *
 * **The production adapter is deliberately not implemented.** There is no authoritative Jira
 * transition lookup and no actor verification in this app, and a `transitionId` alone is a claim,
 * not proof. Rather than invent an integration and label it live, `blockedPolicySource` returns an
 * error and the merge check blocks. `test/pipeline.test.ts` supplies deterministic test adapters for
 * the analysis path; those are fixtures, never evidence of an Atlassian integration.
 */
import type { JiraChangeContract } from '../core/contract/changeContract.ts';
import type { ContractRecord } from '../core/policy/compile.ts';

export interface PolicyAddress {
  workspace: string;
  repoFullName: string;
}

export interface PolicyRead {
  /** Raw. `compile()` validates each rule and rejects a missing approval. */
  records: readonly ContractRecord[];
  contract: JiraChangeContract | null;
  /** Reason the contract cannot authorise this change. Null when there is no contract at all. */
  contractBlocker: string | null;
  /** Set when the policies could not be read. Never tolerated as "no policies apply". */
  error?: string;
}

export interface PolicySource {
  load(address: PolicyAddress): Promise<PolicyRead>;
}

export const POLICY_UNAVAILABLE = 'authoritative Jira or Confluence change-contract retrieval is not implemented in this build';

export const blockedPolicySource: PolicySource = {
  async load(): Promise<PolicyRead> {
    // Fail closed and say so. An empty `records` array here would compile to zero policies, which
    // the pipeline refuses separately — two independent guards against a silent pass.
    return { records: [], contract: null, contractBlocker: null, error: POLICY_UNAVAILABLE };
  },
};
