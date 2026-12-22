/**
 * Pure governance helpers shared by the Custom UI and root Node tests.
 *
 * No React, no DOM, no bridge import: root `node --test` imports this module
 * directly. Values are interpreted from resolver responses only; nothing here
 * invents backend data, and the backend remains the authorization boundary.
 */

export type RuntimeMode = 'LOCAL_DEMO' | 'FORGE_HOSTED' | 'HOST_UNAVAILABLE' | 'UNKNOWN';

export type Tone = 'approved' | 'blocked' | 'incomplete' | 'pending';

/** Shared Tailwind classes so every state badge uses the same visual language. */
export const TONE_BADGE_CLASSES: Record<Tone, string> = {
  approved: 'bg-approved-container text-on-approved-container border-approved',
  blocked: 'bg-blocked-container text-on-blocked-container border-blocked',
  incomplete: 'bg-incomplete-container text-on-incomplete-container border-incomplete',
  pending: 'bg-pending-container text-on-pending-container border-pending',
};

export const TONE_DOT_CLASSES: Record<Tone, string> = {
  approved: 'bg-approved',
  blocked: 'bg-blocked',
  incomplete: 'bg-incomplete',
  pending: 'bg-pending',
};

export interface Mapping {
  issueKey: string;
  pageId: string;
}

export interface RepositoryIdentity {
  workspaceUuid: string;
  repositoryUuid: string;
}

export interface ApprovalRecord {
  status: string;
  approvalId?: string;
  approvalReference?: string;
  approvedAt?: string;
  revokedAt?: string;
  revokedBy?: string;
  policyDigest?: string;
}

export interface PolicySnapshot {
  contractId?: string;
  ruleCount?: number;
  tierACount?: number;
  tierBCount?: number;
  pageVersion?: number;
  expiresAt?: string;
  approvalStatus?: ApprovalRecord;
}

/**
 * Source-readiness detail from the backend. `bridge.ts`'s `Readiness` type does
 * not declare these fields, so they are modelled here as optional and read
 * only through the pure helpers below. The resolver payload already carries
 * them at runtime; nothing is fabricated when they are absent.
 */
export interface ReadinessSourceSnapshot {
  state: 'READY' | 'INCOMPLETE' | 'INVALID';
  detail?: string;
}

export interface ReadinessLedgerSnapshot {
  state: string;
  checked?: boolean;
  detail?: string;
}

/** Structural subset of `Readiness` from bridge.ts (no bridge import here). */
export interface ReadinessSnapshot {
  state: string;
  detail?: string;
  stage?: string;
  mapping?: Mapping | null;
  repository?: RepositoryIdentity;
  policy?: PolicySnapshot;
  source?: ReadinessSourceSnapshot;
  ledger?: ReadinessLedgerSnapshot;
}

// ---------------------------------------------------------------------------
// Context labels
// ---------------------------------------------------------------------------

const SHORT_ID_LENGTH = 8;

export function shortenId(value: string, length = SHORT_ID_LENGTH): string {
  return value.length > length ? `${value.slice(0, length)}…` : value;
}

/**
 * Repository identity comes from the resolver echo of the Forge context.
 * Never falls back to invented repository names.
 */
export function repositoryLabel(readiness?: ReadinessSnapshot | null): string | null {
  const identity = readiness?.repository;
  if (!identity?.workspaceUuid || !identity?.repositoryUuid) return null;
  return `workspace ${shortenId(identity.workspaceUuid)} / repository ${shortenId(identity.repositoryUuid)}`;
}

export function repositoryTitle(readiness?: ReadinessSnapshot | null): string | undefined {
  const identity = readiness?.repository;
  if (!identity?.workspaceUuid || !identity?.repositoryUuid) return undefined;
  return `Workspace UUID: ${identity.workspaceUuid} · Repository UUID: ${identity.repositoryUuid}`;
}

export function mappingFrom(
  config?: ReadinessSnapshot | null,
  approval?: ReadinessSnapshot | null,
): Mapping | null {
  const mapping = config?.mapping ?? approval?.mapping ?? null;
  if (!mapping?.issueKey || !mapping?.pageId) return null;
  return mapping;
}

// ---------------------------------------------------------------------------
// Approval / policy interpretation — readiness and approval stay separate
// ---------------------------------------------------------------------------

/**
 * Current approval signal: the approval record status when the backend
 * provides it, otherwise the resolver's own state. `getApprovalStatus`
 * re-reads and re-verifies the current source and ledger on every call; this
 * helper only labels the returned status and must not turn it into an
 * enforcement or merge-decision claim.
 */
export function approvalSignal(approval?: ReadinessSnapshot | null): string {
  return approval?.policy?.approvalStatus?.status ?? approval?.state ?? '—';
}

/**
 * Policy readiness: a completed non-mutating verification result overrides
 * the initial configuration read; otherwise the configuration state is shown.
 */
export function policyReadinessLabel(
  config?: ReadinessSnapshot | null,
  verification?: { phase: string; readiness?: ReadinessSnapshot } | null,
): string {
  if (verification?.phase === 'result' && verification.readiness?.state) {
    return verification.readiness.state;
  }
  return config?.state ?? '—';
}

export function toneForState(value?: string | null): Tone {
  switch (value) {
    case 'READY':
    case 'APPROVED':
      return 'approved';
    case 'INVALID':
    case 'REVOKED':
    case 'POLICY_CHANGED':
    case 'AUTHORIZATION_DENIED':
    case 'CONFLICT':
      return 'blocked';
    case 'CONFIGURED':
      return 'pending';
    case 'NOT_CONFIGURED':
    case 'INCOMPLETE':
    case 'ABSENT':
    case 'UNAVAILABLE':
    default:
      return 'incomplete';
  }
}

/**
 * Honest subtext for the ledger-verification card. getApprovalStatus reads the
 * stored pointer; do not describe this as re-verification against Confluence.
 */
export function approvalVerificationCopy(approval?: ReadinessSnapshot | null): string {
  if (!approval) return 'No approval status has been loaded.';
  const status = approval.policy?.approvalStatus?.status;
  if (status === 'APPROVED') return 'Backend reports an active approval record.';
  if (status === 'REVOKED') return 'Backend reports the approval was revoked.';
  if (status === 'POLICY_CHANGED') return 'Backend reports the policy changed since approval.';
  if (status === 'ABSENT') return 'Backend reports no approval record.';
  if (approval.state === 'NOT_CONFIGURED') {
    return 'No active approval record is stored for this repository.';
  }
  return approval.detail || 'Backend has not reported an approval verification status.';
}

/**
 * Current backend-attested approval fields only. Fields the approval read does
 * not populate (for example pageVersion, ruleCount, tier counts, expiresAt)
 * are deliberately omitted — never shown as real values.
 */
export function backendApprovalEvidence(approval?: ReadinessSnapshot | null): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [];
  if (!approval) return rows;
  const push = (label: string, value: string | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed) rows.push({ label, value: trimmed });
  };

  push('Resolver state', approval.state);
  push('Backend detail', approval.detail);
  push('Resolver stage', approval.stage);
  push('Approval record status', approval.policy?.approvalStatus?.status);
  push('Approval ID', approval.policy?.approvalStatus?.approvalId);
  push('Approval reference', approval.policy?.approvalStatus?.approvalReference);
  push('Approved at (backend)', approval.policy?.approvalStatus?.approvedAt);
  push('Revoked at (backend)', approval.policy?.approvalStatus?.revokedAt);
  push('Revoked by (backend)', approval.policy?.approvalStatus?.revokedBy);
  push('Policy digest (backend-reported)', approval.policy?.approvalStatus?.policyDigest);
  push('Policy identifier', approval.policy?.contractId);
  push('Issue key (mapping)', approval.mapping?.issueKey);
  push('Confluence page ID (mapping)', approval.mapping?.pageId);
  push('Workspace UUID', approval.repository?.workspaceUuid);
  push('Repository UUID', approval.repository?.repositoryUuid);
  return rows;
}

// ---------------------------------------------------------------------------
// Privileged action gating and result interpretation
// ---------------------------------------------------------------------------

export type PrivilegedAction = 'approve' | 'revoke';

export interface PrivilegedGateInput {
  mode: RuntimeMode;
  config: ReadinessSnapshot | null;
  approval: ReadinessSnapshot | null;
  error: string | null;
  loading: boolean;
  refreshing?: boolean;
}

/**
 * Why a privileged action is disabled, or null when the UI may ask the backend.
 * LOCAL_DEMO returns null because its actions open the simulated dialog and
 * never call the resolver; callers must handle that simulation path themselves.
 * This gate is UX only — the resolver still enforces authorization/validation.
 */
export function privilegedBlockReason(input: PrivilegedGateInput): string | null {
  if (input.mode === 'LOCAL_DEMO') return null;
  if (input.mode === 'HOST_UNAVAILABLE') {
    return 'Forge hosting context is unavailable. Privileged actions are disabled.';
  }
  if (input.mode === 'UNKNOWN') {
    return 'Runtime mode is unknown. Privileged actions fail closed.';
  }
  if (input.loading || input.refreshing) {
    return 'Backend state is still loading. Privileged actions are disabled until it is available.';
  }
  if (input.error) {
    return 'Backend state could not be fully loaded. Refresh and resolve the error before taking a privileged action.';
  }
  if (!input.config || !input.approval) {
    return 'Backend state is not fully loaded. Configuration and approval status must both be available before taking a privileged action.';
  }
  if (!mappingFrom(input.config, input.approval)) {
    return 'No policy mapping is configured. There is no approval target.';
  }
  return null;
}

export type OutcomeKind =
  | 'success'
  | 'authorization-denied'
  | 'conflict'
  | 'invalid'
  | 'incomplete'
  | 'unconfigured'
  | 'unexpected';

export interface PrivilegedOutcome {
  action: PrivilegedAction;
  kind: OutcomeKind;
  tone: Tone;
  heading: string;
  /** Backend detail when supplied, otherwise a plain fallback. */
  message: string;
  /** Raw resolver state and stage, always shown alongside the friendly heading. */
  state: string;
  stage?: string;
}

/**
 * Classify an approve/revoke resolver response. Success is only declared when
 * the backend returns the state this action is supposed to produce
 * (APPROVED for approval, REVOKED for revocation). Everything else is a
 * non-success and keeps the backend's raw state, stage and detail visible.
 */
export function classifyPrivilegedOutcome(
  action: PrivilegedAction,
  result: ReadinessSnapshot,
): PrivilegedOutcome {
  const state = result.state;
  const stage = result.stage;
  const rawDetail = result.detail?.trim();
  const detail = rawDetail || 'The backend did not include a detail message.';
  const expected = action === 'approve' ? 'APPROVED' : 'REVOKED';
  const actionLabel = action === 'approve' ? 'Approval' : 'Revocation';
  const base = { action, state, ...(stage ? { stage } : {}) };

  if (state === expected) {
    return {
      ...base,
      kind: 'success',
      tone: 'approved',
      heading: action === 'approve' ? 'Approval recorded' : 'Approval revoked',
      message: rawDetail || `The backend confirmed ${expected}.`,
    };
  }
  if (state === 'AUTHORIZATION_DENIED') {
    return {
      ...base,
      kind: 'authorization-denied',
      tone: 'blocked',
      heading: `${actionLabel} not authorized`,
      message: rawDetail || 'The backend rejected this action for the current identity.',
    };
  }
  if (state === 'CONFLICT') {
    return {
      ...base,
      kind: 'conflict',
      tone: 'blocked',
      heading: `${actionLabel} conflicted with the current state`,
      message: rawDetail || 'The backend reported a conflict; refresh and review the latest state.',
    };
  }
  if (state === 'INVALID') {
    const heading =
      stage === 'contract'
        ? `${actionLabel} rejected — policy failed backend validation`
        : stage === 'approval'
          ? `${actionLabel} rejected — approval state is not valid`
          : `${actionLabel} rejected — backend validation failed`;
    return { ...base, kind: 'invalid', tone: 'blocked', heading, message: detail };
  }
  if (state === 'INCOMPLETE') {
    return {
      ...base,
      kind: 'incomplete',
      tone: 'pending',
      heading: `${actionLabel} incomplete — backend could not verify all requirements`,
      message: detail,
    };
  }
  if (state === 'NOT_CONFIGURED') {
    return {
      ...base,
      kind: 'unconfigured',
      tone: 'incomplete',
      heading: 'No policy mapping is configured',
      message: rawDetail || 'The backend did not find a stored mapping for this repository.',
    };
  }
  return {
    ...base,
    kind: 'unexpected',
    tone: 'incomplete',
    heading: 'Unexpected backend response',
    message: rawDetail || `The backend returned "${state}". No success is assumed.`,
  };
}

/** Render an unknown thrown/rejected value as a short, non-empty string. */
export function describeError(error: unknown): string {
  const fallback = 'Unknown error (no detail was provided).';
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  // Empty strings carry no detail; do not turn them into the literal `""`.
  if (typeof error === 'string') return error.trim() || fallback;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  if (error === null || error === undefined) return fallback;
  try {
    const serialized = JSON.stringify(error);
    if (serialized && serialized !== '{}') return serialized;
  } catch {
    // Fall through to a generic, honest message.
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Initial setup (bounded bootstrap): mapping first, then the first approver.
//
// This is UX gating only. The resolver still authorizes every write. Approval
// and revocation stay on the Approval Ledger; nothing here approves a policy,
// and the UI cannot read the approver allowlist.
// ---------------------------------------------------------------------------

export type SetupPhase = 'none' | 'mapping' | 'finish';

export interface SetupGateInput {
  mode: RuntimeMode;
  config: ReadinessSnapshot | null;
  approval: ReadinessSnapshot | null;
  error: string | null;
  loading: boolean;
  refreshing?: boolean;
}

/**
 * Which Initial setup step may render, if any.
 *  - none:    non-FORGE_HOSTED, state still loading/refreshing, read error,
 *             either read missing, or setup is not the current problem
 *             (approval is APPROVED, REVOKED, POLICY_CHANGED or INVALID).
 *  - mapping: no mapping exists yet.
 *  - finish:  a mapping exists and the approval resolver reports INCOMPLETE.
 *
 * Revoked/changed/invalid approvals are not "initial setup": adding an
 * approver would not resolve them, so those flows belong to the Approval
 * Ledger. The caller must render nothing when this returns `none`.
 */
export function setupPhase(input: SetupGateInput): SetupPhase {
  if (input.mode !== 'FORGE_HOSTED') return 'none';
  if (input.loading || input.refreshing || input.error) return 'none';
  if (!input.config || !input.approval) return 'none';
  if (!mappingFrom(input.config, input.approval)) return 'mapping';
  return input.approval.state === 'INCOMPLETE' ? 'finish' : 'none';
}

export interface MappingValidationSnapshot {
  /** Exact normalized values sent to validateConfiguration. */
  target: Mapping;
  readiness: ReadinessSnapshot;
}

export interface MappingSaveGateInput {
  mode: RuntimeMode;
  /** Normalized via normalizeMappingDraft (or built from it). */
  draft: Mapping;
  validation: MappingValidationSnapshot | null;
  /** Validating OR saving is in flight. */
  busy: boolean;
}

/** Trim only; syntax validation remains the backend's job. */
export function normalizeMappingDraft(issueKey: string, pageId: string): Mapping {
  return { issueKey: issueKey.trim(), pageId: pageId.trim() };
}

/**
 * Why Save is disabled, or null when the UI may submit saveConfiguration.
 *
 * Save is eligible only when the validated target still equals the current
 * inputs AND the backend reported `readiness.source.state === 'READY'`. The
 * top-level `readiness.state` is deliberately NOT required to be READY: during
 * bootstrap it is legitimately INCOMPLETE while approval is still pending.
 */
export function mappingSaveBlockReason(input: MappingSaveGateInput): string | null {
  if (input.mode !== 'FORGE_HOSTED') return 'Forge hosting is required to save a mapping.';
  if (input.busy) return 'A mapping request is already in progress.';
  if (!input.draft.issueKey || !input.draft.pageId) {
    return 'Enter both an issue key and a Confluence page ID, then validate the mapping.';
  }
  const validation = input.validation;
  if (!validation) return 'Validate the mapping before saving.';
  if (
    validation.target.issueKey !== input.draft.issueKey ||
    validation.target.pageId !== input.draft.pageId
  ) {
    return 'The inputs changed since the last validation. Validate the current inputs again before saving.';
  }
  if (validation.readiness.source?.state !== 'READY') {
    return 'The backend did not report readiness.source.state = READY for this mapping, so it cannot be saved.';
  }
  return null;
}

export interface ApproverProbe {
  /** Exact trimmed accountId sent to addApprover. */
  accountId: string;
  result: ReadinessSnapshot;
}

export type ApproverProbeVerdict = 'on-allowlist' | 'offer-initialize' | 'stop';

/**
 * Interpret an addApprover response against the current account input.
 *  - on-allowlist:      backend READY (added or already present; raw detail says which).
 *  - offer-initialize:  backend INCOMPLETE at stage "approvers" — the only case
 *                       in which the separate, explicitly confirmed initialize
 *                       action may be offered.
 *  - stop:              anything else, and always when the probe is stale
 *                       (empty field or account changed since the add call).
 *
 * Only `offer-initialize` may lead to initializeApprovers. Never auto-call it.
 */
export function approverProbeVerdict(
  probe: ApproverProbe | null,
  currentAccountId: string,
): ApproverProbeVerdict {
  if (probe === null) return 'stop';
  const current = currentAccountId.trim();
  if (!current || probe.accountId !== current) return 'stop';
  if (probe.result.state === 'READY') return 'on-allowlist';
  if (probe.result.state === 'INCOMPLETE' && probe.result.stage === 'approvers') return 'offer-initialize';
  return 'stop';
}

/** saveConfiguration succeeds only when the backend's explicit flag is true. */
export function saveConfirmed(result: { saved: boolean }): boolean {
  return result.saved === true;
}

/**
 * addApprover/initializeApprovers succeed only on READY. INCOMPLETE is not
 * success, and READY is not "setup complete" — approval is still required.
 */
export function allowlistWriteConfirmed(result: ReadinessSnapshot): boolean {
  return result.state === 'READY';
}
