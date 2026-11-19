/**
 * M0 merge check: deterministically blocking.
 *
 * Purpose is to prove wiring, not to decide. Every invocation returns success:false so that
 * the required-check path can be observed end to end. Analysis lands in M3.
 *
 * Verified contract (2026-11-19,
 * https://developer.atlassian.com/platform/forge/manifest-reference/modules/bitbucket-merge-check/):
 *   payload  = { workspace:{uuid}, repository:{uuid}, pullrequest:{id}, trigger:{type},
 *                mergeProperties? }
 *   response = { success: boolean; message?: string }
 *   a thrown exception is treated as a failure by Bitbucket
 *
 * Note: the payload carries NO commit SHAs — the check must fetch them. See docs/gate-log.md (U16).
 * No @forge/api import here: the payload is sufficient for M0, which keeps this file unit-testable
 * without the Forge runtime.
 */

export interface PRCheckEvent {
  workspace: { uuid: string };
  repository: { uuid: string };
  pullrequest: { id: number };
  trigger: { type: string };
  mergeProperties?: {
    commitMessage: string;
    commitMessageTruncated: boolean;
    mergeStrategy: string;
    closeSourceBranch: boolean;
  };
}

export interface MergeCheckResponse {
  success: boolean;
  message?: string;
}

export const M0_MESSAGE =
  'SCOPE-SENTINEL: no governance evidence exists for this revision. ' +
  'This build always blocks (M0 feasibility check).';

/** Pure, total: the M0 decision. Never throws, so it can be asserted directly. */
export function decide(_event: PRCheckEvent): MergeCheckResponse {
  return { success: false, message: M0_MESSAGE };
}

/** Forge function entrypoint: bitbucket:mergeCheck -> src/forge/mergeCheck.handler */
export async function handler(event: PRCheckEvent): Promise<MergeCheckResponse> {
  // Fail-closed: a throw is a failure anyway, but an explicit result is what Bitbucket renders.
  // The log is inside the try because JSON.stringify throws on a circular payload.
  try {
    // Structured, single-line: this is the U16 observation the plan depends on.
    console.log(
      JSON.stringify({
        event: 'scope-sentinel.mergeCheck.invoked',
        workspaceUuid: event?.workspace?.uuid,
        repositoryUuid: event?.repository?.uuid,
        pullRequestId: event?.pullrequest?.id,
        triggerType: event?.trigger?.type,
        // Full payload once, so the recorded shape can be trusted rather than guessed.
        payload: event,
      }),
    );

    return decide(event);
  } catch (error) {
    // The message is user-visible in Bitbucket. Echoing error.message leaks internal detail, so the
    // full error is logged once and the user gets a fixed string.
    console.error(
      JSON.stringify({
        event: 'scope-sentinel.mergeCheck.error',
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      }),
    );
    return { success: false, message: 'SCOPE-SENTINEL: the governance check failed to run. Contact the repository administrator.' };
  }
}
