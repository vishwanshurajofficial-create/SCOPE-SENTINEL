/**
 * Merge-check payload validation, at the trust boundary.
 *
 * The documented `on-merge` example payload is self-contradictory: it shows
 * `"type": "on-code-pushed"` while carrying `mergeProperties` — a field the docs say exists only for
 * `on-merge`. So `trigger.type` is recorded, not trusted. Whether this is a merge attempt is decided
 * by the presence of `mergeProperties`, and a disagreement is surfaced rather than silently resolved.
 *
 * Pure: no I/O, no clock, so it is asserted directly under `node --test`.
 */

export const TRIGGER_TYPES = ['on-code-pushed', 'on-reviewer-status-changed', 'on-merge'] as const;

export interface ValidatedCheck {
  workspaceUuid: string;
  repositoryUuid: string;
  pullRequestId: number;
  /** Exactly what the platform sent, unvalidated. Kept for the log line. */
  declaredTrigger: string;
  /** True when `trigger.type` is one of the three documented values. */
  triggerRecognised: boolean;
  /** Presence of `mergeProperties` — the documented marker of an `on-merge` invocation. */
  mergeAttempt: boolean;
  /** `mergeProperties` present but `trigger.type` says otherwise: the documented example's shape. */
  disagreement: boolean;
}

export type Validation =
  | { ok: true; value: ValidatedCheck }
  | { ok: false; problem: string };

interface Shape {
  workspace?: unknown;
  repository?: unknown;
  pullrequest?: unknown;
  trigger?: unknown;
  mergeProperties?: unknown;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function uuidOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  return nonEmptyString((value as { uuid?: unknown }).uuid);
}

export function validateCheckEvent(raw: unknown): Validation {
  if (typeof raw !== 'object' || raw === null) return { ok: false, problem: 'payload is not an object' };
  const event = raw as Shape;

  const workspaceUuid = uuidOf(event.workspace);
  if (workspaceUuid === null) return { ok: false, problem: 'workspace.uuid is missing or empty' };

  const repositoryUuid = uuidOf(event.repository);
  if (repositoryUuid === null) return { ok: false, problem: 'repository.uuid is missing or empty' };

  const pullrequest = event.pullrequest;
  const id = typeof pullrequest === 'object' && pullrequest !== null
    ? (pullrequest as { id?: unknown }).id
    : undefined;
  // PR ids are integers unique only within a repository; 0 and negatives are not ids.
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    return { ok: false, problem: 'pullrequest.id is not a positive integer' };
  }

  const declaredTrigger = nonEmptyString(
    typeof event.trigger === 'object' && event.trigger !== null
      ? (event.trigger as { type?: unknown }).type
      : undefined,
  );
  if (declaredTrigger === null) return { ok: false, problem: 'trigger.type is missing or empty' };

  const mergeAttempt = event.mergeProperties !== undefined && event.mergeProperties !== null;

  return {
    ok: true,
    value: {
      workspaceUuid,
      repositoryUuid,
      pullRequestId: id,
      declaredTrigger,
      triggerRecognised: (TRIGGER_TYPES as readonly string[]).includes(declaredTrigger),
      mergeAttempt,
      disagreement: mergeAttempt && declaredTrigger !== 'on-merge',
    },
  };
}
