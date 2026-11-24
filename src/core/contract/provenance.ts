/**
 * Approval provenance: checking a claimed approval against the Jira changelog.
 *
 * The changelog is the only part of the authorization story this app can verify independently. A
 * contract artifact (an issue property, a page property) states *which* transition approved it and
 * *who* approved; the changelog states who performed which change, when, and which status it moved
 * the issue to. So the artifact is a claim and the changelog is the evidence: if they disagree, the
 * approval is refused rather than reconciled.
 *
 * Two identifiers that must not be confused, because they are different namespaces:
 *   - the changelog entry `id` is a **changelog history id**. Every entry has one.
 *   - a **workflow transition id** comes from `GET /issue/{key}/transitions`, names an edge in the
 *     workflow, and is only listed for the transitions currently available on the issue.
 * The changelog never carries a workflow transition id. So it cannot prove one, and an approval that
 * names a changelog id "verifies" only if this compares the two — which would be verifying a claim
 * against itself. Such a claim is refused by name instead.
 *
 * What the changelog *can* prove is the effect: this account moved this issue to this status at this
 * instant. That is what an approval is checked against, and it is strictly stronger than a transition
 * id, which a whole workflow can share.
 *
 * Pure: no I/O, no clock. The adapter fetches the changelog; this decides what it proves.
 */

export interface StatusChange {
  /** `author.accountId` — a Jira account id, never a Bitbucket participant uuid. */
  accountId: string;
  /** `created`, as the API returned it. */
  at: string;
  /** The status the entry moved the issue to, from the status item's `toString`/`to`. Empty when the entry does not say. */
  toStatus: string;
}

export interface ApprovalClaim {
  accountId: string;
  /** The workflow transition id the artifact names. A label: the effect is what is verified. */
  transitionId: string;
  /** The instant the artifact says the approval happened. */
  at: string;
}

/**
 * Bitbucket participant identities are UUIDs in braces. A Jira account id never is, so this shape is
 * how a substituted identity is caught rather than quietly compared against a changelog that will
 * never contain it — or, worse, accepted because the comparison was skipped.
 */
const BITBUCKET_UUID = /^\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}$/;

function sameInstant(a: string, b: string): boolean {
  const left = Date.parse(a);
  const right = Date.parse(b);
  return !Number.isNaN(left) && !Number.isNaN(right) && left === right;
}

/**
 * Null when the changelog proves the claim, otherwise the reason it does not. Every failure is a
 * refusal: an approval that cannot be traced to an attributable move into the approved status
 * authorises nothing.
 *
 * `changelogIds` is every changelog entry id on the issue. It exists so a claim that names a
 * changelog id is refused *by name* rather than reported as "not found", which would read like bad
 * data instead of the wrong kind of identifier.
 */
export function transitionBlocker(
  claim: ApprovalClaim,
  statusChanges: readonly StatusChange[],
  changelogIds: ReadonlySet<string>,
  approvedStatus: string,
): string | null {
  if (claim.accountId.length === 0) return 'the approval names no approver account';
  if (BITBUCKET_UUID.test(claim.accountId)) {
    return 'the approver identity is a Bitbucket participant id, not a Jira account id';
  }
  if (claim.transitionId.length === 0) return 'the approval names no transition';
  if (changelogIds.has(claim.transitionId)) {
    return (
      `the approval names changelog entry ${claim.transitionId}, which is a changelog history id, ` +
      'not a workflow transition id — they are different namespaces and one cannot stand for the other'
    );
  }
  if (approvedStatus.length === 0) {
    return 'no approved status is configured, so no approval can be proven';
  }

  const byAccount = statusChanges.filter((change) => change.accountId === claim.accountId);
  if (byAccount.length === 0) {
    // Names the real problem: nothing this account did is a status change, so "no transition" and
    // "a comment by the right person" are the same refusal here rather than two different stories.
    return `the issue changelog records no status change by ${claim.accountId}`;
  }
  const onTarget = byAccount.filter((change) => change.toStatus === approvedStatus);
  if (onTarget.length === 0) {
    // Load-bearing: a transition into any other status — including a rejection — is not an approval,
    // however attributable it is. An entry with no recorded target status lands here too, which is the
    // refusal that stops "unknown" from being read as "the status the claim wants".
    return `no status change by ${claim.accountId} moved the issue to the approved status "${approvedStatus}"`;
  }
  if (!onTarget.some((change) => sameInstant(change.at, claim.at))) {
    return 'the recorded authorisation time does not match any status change by that account into the approved status';
  }
  return null;
}
