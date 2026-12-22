/**
 * Approval Ledger screen — SCOPE-SENTINEL.
 *
 * Mode-aware rendering:
 *   LOCAL_DEMO:       Sample events, sample evidence and simulated privileged
 *                     actions. No backend resolver is invoked.
 *   FORGE_HOSTED:     Live data from the existing resolvers only. No sample
 *                     history is substituted, and no client-side verification
 *                     or authorization is claimed.
 *   HOST_UNAVAILABLE: Explicit hosting-context error; privileged actions are
 *                     disabled and sample data is not substituted.
 *   UNKNOWN:          Fail-closed; no reads or privileged invocations.
 *
 * Semantic boundaries:
 *   - Policy readiness (getConfiguration / validateConfiguration) is distinct
 *     from the approval record read through getApprovalStatus.
 *   - getApprovalStatus re-reads and re-verifies the current source and
 *     ledger on every call; the UI never recomputes a digest.
 *   - A merge or enforcement decision is not exposed by the backend, so no
 *     state is translated into one (for example APPROVED never becomes an
 *     enforcement or merge-allowed verdict).
 *   - Where the backend does not expose a fact, an explicit unavailable /
 *     not-read state is shown instead of a placeholder value.
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Shell } from '../components/Shell';
import { TopBar } from '../components/TopBar';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ModeNotice } from '../components/ModeNotice';
import { VerificationPanel } from '../components/VerificationPanel';
import { forge, type AppMode } from '../bridge';
import {
  TONE_BADGE_CLASSES,
  TONE_DOT_CLASSES,
  approvalSignal,
  approvalVerificationCopy,
  backendApprovalEvidence,
  classifyPrivilegedOutcome,
  describeError,
  mappingFrom,
  policyReadinessLabel,
  privilegedBlockReason,
  repositoryLabel,
  repositoryTitle,
  toneForState,
  type OutcomeKind,
  type PrivilegedAction,
  type PrivilegedOutcome,
  type Tone,
} from '../governanceModel';
import { useGovernanceData } from '../useGovernanceData';

type EventId = 'EVT-2026-0418' | 'EVT-2026-0394' | 'EVT-2026-0381' | 'EVT-2026-0360';

interface LedgerEvent {
  id: EventId;
  action: string;
  actor: string;
  policy: string;
  revision: string;
  eventRef: string;
  timestamp: string;
  status: 'ACTIVE' | 'REVOKED' | 'VERIFIED' | 'SUPERSEDED';
  statusColor: Tone;
}

// LOCAL DEMO ONLY — never rendered in FORGE_HOSTED, HOST_UNAVAILABLE or UNKNOWN.
const DEMO_EVENTS: LedgerEvent[] = [
  {
    id: 'EVT-2026-0418',
    action: 'New approval recorded',
    actor: 'approver-role-arch-01',
    policy: 'ADR-042',
    revision: 'rev 4.2',
    eventRef: 'EVT-2026-0418',
    timestamp: '14:20 UTC',
    status: 'ACTIVE',
    statusColor: 'approved',
  },
  {
    id: 'EVT-2026-0394',
    action: 'Policy approval revoked',
    actor: 'approver-role-sec-02',
    policy: 'ADR-042',
    revision: 'rev 4.1',
    eventRef: 'EVT-2026-0394',
    timestamp: 'Dec 15, 19:04',
    status: 'REVOKED',
    statusColor: 'blocked',
  },
  {
    id: 'EVT-2026-0381',
    action: 'Approval checked',
    actor: 'forge-resolver-sim',
    policy: 'ADR-042',
    revision: 'rev 4.1',
    eventRef: 'EVT-2026-0381',
    timestamp: 'Dec 14, 16:45',
    status: 'VERIFIED',
    statusColor: 'approved',
  },
  {
    id: 'EVT-2026-0360',
    action: 'Approval recorded',
    actor: 'approver-role-arch-01',
    policy: 'ADR-042',
    revision: 'rev 4.1',
    eventRef: 'EVT-2026-0360',
    timestamp: 'Dec 14, 09:12',
    status: 'SUPERSEDED',
    statusColor: 'incomplete',
  },
];

// LOCAL DEMO ONLY — never rendered in FORGE_HOSTED, HOST_UNAVAILABLE or UNKNOWN.
const DEMO_EVIDENCE: Record<EventId, {
  action: string;
  actor: string;
  policy: string;
  revision: string;
  pageId: string;
  propKey: string;
  propId: string;
  propVer: string;
  digest: string;
  result: string;
  resultClass: string;
}> = {
  'EVT-2026-0418': {
    action: 'NEW_APPROVAL_RECORDED',
    actor: 'approver-role-arch-01',
    policy: 'ADR-042',
    revision: 'rev 4.2',
    pageId: 'CONF-884129',
    propKey: 'scope-sentinel.approval',
    propId: 'prop-99204-sim',
    propVer: 'v7 (sample)',
    digest: 'sha256:9f4a...c81e (demo)',
    result: 'MATCHED_ACTIVE (SAMPLE)',
    resultClass: 'text-approved',
  },
  'EVT-2026-0394': {
    action: 'POLICY_APPROVAL_REVOKED',
    actor: 'approver-role-sec-02',
    policy: 'ADR-042',
    revision: 'rev 4.1',
    pageId: 'CONF-884129',
    propKey: 'scope-sentinel.approval',
    propId: 'prop-99188-sim',
    propVer: 'v6 (sample)',
    digest: 'sha256:2c17...b904 (demo)',
    result: 'REVOKED (SAMPLE)',
    resultClass: 'text-blocked',
  },
  'EVT-2026-0381': {
    action: 'APPROVAL_CHECK_RECORDED',
    actor: 'forge-resolver-sim',
    policy: 'ADR-042',
    revision: 'rev 4.1',
    pageId: 'CONF-884129',
    propKey: 'scope-sentinel.approval',
    propId: 'prop-99188-sim',
    propVer: 'v6 (sample)',
    digest: 'sha256:2c17...b904 (demo)',
    result: 'MATCHED_HISTORICAL (SAMPLE)',
    resultClass: 'text-approved',
  },
  'EVT-2026-0360': {
    action: 'APPROVAL_RECORDED',
    actor: 'approver-role-arch-01',
    policy: 'ADR-042',
    revision: 'rev 4.1',
    pageId: 'CONF-884129',
    propKey: 'scope-sentinel.approval',
    propId: 'prop-99188-sim',
    propVer: 'v6 (sample)',
    digest: 'sha256:2c17...b904 (demo)',
    result: 'SUPERSEDED (SAMPLE)',
    resultClass: 'text-text-secondary',
  },
};

// Reference labels for backend states, not a claim about current posture.
const LEGEND_ITEMS: Array<{ tone: Tone; label: string; desc: string }> = [
  { tone: 'approved', label: 'ACTIVE', desc: 'Approval status reported as APPROVED.' },
  { tone: 'blocked', label: 'REVOKED', desc: 'Approval status reported as REVOKED.' },
  { tone: 'incomplete', label: 'NO ACTIVE APPROVAL', desc: 'No active approval record is stored.' },
  { tone: 'pending', label: 'POLICY CHANGED', desc: 'Stored policy no longer matches the approval.' },
];

const TONE_TEXT_CLASSES: Record<Tone, string> = {
  approved: 'text-approved',
  blocked: 'text-blocked',
  pending: 'text-pending',
  incomplete: 'text-text-secondary',
};

const OUTCOME_LABELS: Record<OutcomeKind, string> = {
  success: 'BACKEND CONFIRMED',
  'authorization-denied': 'AUTHORIZATION DENIED',
  conflict: 'CONFLICT',
  invalid: 'BACKEND VALIDATION FAILED',
  incomplete: 'INCOMPLETE',
  unconfigured: 'NOT CONFIGURED',
  unexpected: 'UNEXPECTED RESPONSE',
};

type ActionFeedback =
  | {
      kind: 'result';
      action: PrivilegedAction;
      outcome: PrivilegedOutcome;
      simulated: boolean;
    }
  | { kind: 'request-error'; action: PrivilegedAction; message: string };

function Badge({ tone, children }: { tone: Tone; children: ReactNode }): JSX.Element {
  return (
    <span
      className={`inline-flex items-center px-gutter-xs py-0.5 rounded-xs border whitespace-nowrap font-mono text-mono-xs ${TONE_BADGE_CLASSES[tone]}`}
    >
      {children}
    </span>
  );
}

function DetailRow({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="py-gutter-sm flex items-baseline justify-between gap-gutter-md">
      <dt className="font-label text-label-md text-text-secondary">{label}</dt>
      <dd className="font-mono text-mono-sm text-text-primary text-right break-all">{value}</dd>
    </div>
  );
}

function actionWord(action: PrivilegedAction): 'Approval' | 'Revocation' {
  return action === 'approve' ? 'Approval' : 'Revocation';
}

export function ApprovalLedger({ mode }: { mode: AppMode }): JSX.Element {
  const data = useGovernanceData(mode);
  const demo = mode === 'LOCAL_DEMO';
  const hosted = mode === 'FORGE_HOSTED';
  const modeUnavailable = mode === 'HOST_UNAVAILABLE' || mode === 'UNKNOWN';
  const modeValue = mode === 'HOST_UNAVAILABLE' ? 'UNAVAILABLE' : 'FAIL-CLOSED';

  const [selectedEventId, setSelectedEventId] = useState<EventId | null>(() =>
    mode === 'LOCAL_DEMO' ? 'EVT-2026-0418' : null,
  );
  const [modalAction, setModalAction] = useState<PrivilegedAction | null>(null);
  const [actionPending, setActionPending] = useState<PrivilegedAction | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  // An action already announces its outcome (and parks focus on it); the
  // post-action state refresh must not add a second "state updated" message.
  // A later manual Refresh resets this so its completion is announced.
  const [skipNextSyncAnnouncement, setSkipNextSyncAnnouncement] = useState(false);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const approveButtonRef = useRef<HTMLButtonElement>(null);
  const revokeButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusActionRef = useRef<PrivilegedAction | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const mapping = mappingFrom(data.config, data.approval);
  const repoSource = data.config ?? data.approval;
  const repoLabel = repositoryLabel(repoSource);
  const repoTitle = repositoryTitle(repoSource);

  const backendInitialLoading = hosted && data.loading && !data.config && !data.approval;
  const backendReadErrorNoData =
    hosted && !data.loading && !data.config && !data.approval && data.error !== null;
  const backendReading = hosted && (data.loading || data.refreshing);
  const verificationRunning = hosted && data.verifying;

  const verificationPageVersion =
    data.verification.phase === 'result' &&
    typeof data.verification.readiness.policy?.pageVersion === 'number'
      ? data.verification.readiness.policy.pageVersion
      : null;

  const approvalContractId =
    data.approval?.policy?.contractId ?? data.approval?.mapping?.issueKey ?? null;

  const evidence = demo && selectedEventId ? DEMO_EVIDENCE[selectedEventId] : null;
  const backendEvidence = backendApprovalEvidence(data.approval);

  // -------------------------------------------------------------------------
  // Summary card values / badges
  // -------------------------------------------------------------------------
  const activeApprovalBadge = demo
    ? 'APPROVED (SAMPLE)'
    : modeUnavailable
      ? modeValue
      : data.approval
        ? approvalSignal(data.approval)
        : backendReading
          ? 'LOADING'
          : data.error
            ? 'ERROR'
            : 'UNAVAILABLE';
  const activeApprovalTone: Tone = demo
    ? 'approved'
    : modeUnavailable
      ? 'blocked'
      : data.approval
        ? toneForState(approvalSignal(data.approval))
        : backendReading
          ? 'pending'
          : data.error
            ? 'blocked'
            : 'incomplete';
  const activeApprovalValue = demo
    ? 'ADR-042'
    : modeUnavailable
      ? '—'
      : approvalContractId ?? '—';
  const activeApprovalSub = demo
    ? 'EVT-2026-0418 · SAMPLE'
    : modeUnavailable
      ? 'No backend data'
      : data.approval?.mapping?.pageId
        ? `Page ${data.approval.mapping.pageId}`
        : backendReading
          ? 'Reading approval record…'
          : data.error
            ? 'Approval read failed'
            : '—';

  const revisionValue = demo
    ? 'rev 4.2'
    : modeUnavailable
      ? '—'
      : verificationRunning
        ? 'VERIFYING'
        : backendReading
          ? 'LOADING'
          : data.config
            ? verificationPageVersion !== null
              ? `v${verificationPageVersion}`
              : 'UNVERIFIED'
            : data.error
              ? 'ERROR'
              : '—';
  const revisionTag = demo
    ? 'CONFLUENCE'
    : modeUnavailable
      ? modeValue
      : verificationRunning
        ? 'VERIFYING'
        : backendReading
          ? 'LOADING'
          : data.config
            ? verificationPageVersion !== null
              ? 'VERIFY RESULT'
              : data.verification.phase === 'result'
                ? 'NOT RETURNED'
                : data.verification.phase === 'skipped'
                  ? 'SKIPPED'
                  : 'NOT READ'
            : data.error
              ? 'ERROR'
              : 'NOT LOADED';
  const revisionSub = demo
    ? 'CONF-884129 · SAMPLE'
    : modeUnavailable
      ? 'No backend data'
      : verificationRunning
        ? 'Reading policy page version…'
        : backendReading
          ? 'Reading backend state…'
          : !data.config
            ? data.error
              ? 'Backend read failed'
              : 'No configuration loaded'
            : verificationPageVersion !== null
              ? `Page ${mapping?.pageId ?? '—'}`
              : data.verification.phase === 'result'
                ? 'Not returned by validation'
                : data.verification.phase === 'error'
                  ? 'Verification failed'
                  : data.verification.phase === 'skipped'
                    ? 'No verification target'
                    : 'Run Verification to read';

  const readinessState = demo
    ? 'READY'
    : modeUnavailable
      ? modeValue
      : data.config
        ? policyReadinessLabel(data.config, data.verification)
        : backendReading
          ? 'LOADING'
          : data.error
            ? 'ERROR'
            : '—';
  const readinessTone: Tone = demo
    ? 'approved'
    : modeUnavailable
      ? 'blocked'
      : data.config
        ? toneForState(readinessState)
        : backendReading
          ? 'pending'
          : data.error
            ? 'blocked'
            : 'incomplete';
  const readinessTag = demo
    ? 'SIMULATED'
    : modeUnavailable
      ? modeValue
      : verificationRunning
        ? 'VERIFYING'
        : backendReading
          ? 'LOADING'
          : data.config
            ? data.error
              ? 'STALE'
              : data.verification.phase === 'result'
                ? 'VERIFY RESULT'
                : 'LIVE'
            : data.error
              ? 'ERROR'
              : 'NOT LOADED';
  const readinessTagTone: Tone = demo
    ? 'pending'
    : modeUnavailable
      ? 'blocked'
      : verificationRunning || backendReading
        ? 'pending'
        : data.error && !data.config
          ? 'blocked'
          : 'incomplete';
  const readinessSub = demo
    ? 'Mapping exists'
    : modeUnavailable
      ? 'No backend data'
      : backendReading && !data.config
        ? 'Reading configuration…'
        : !data.config
          ? data.error
            ? 'Backend read failed'
            : 'No configuration loaded'
          : mapping
            ? data.error
              ? 'Mapping (last read)'
              : 'Mapping exists'
            : 'No mapping';

  const approvalValue = demo
    ? 'APPROVED (SIMULATED)'
    : modeUnavailable
      ? modeValue
      : data.approval
        ? approvalSignal(data.approval)
        : backendReading
          ? 'LOADING'
          : data.error
            ? 'ERROR'
            : '—';
  const approvalTag = demo
    ? 'SAMPLE'
    : modeUnavailable
      ? modeValue
      : backendReading
        ? 'LOADING'
        : data.error
          ? data.approval
            ? 'STALE'
            : 'ERROR'
          : data.approval
            ? 'BACKEND READ'
            : 'NOT LOADED';
  const approvalTone: Tone = demo
    ? 'approved'
    : modeUnavailable
      ? 'blocked'
      : backendReading && !data.approval
        ? 'pending'
        : data.approval
          ? toneForState(approvalSignal(data.approval))
          : data.error
            ? 'blocked'
            : 'incomplete';
  const approvalSub = demo
    ? 'Sample approval status — no backend attestation.'
    : modeUnavailable
      ? mode === 'HOST_UNAVAILABLE'
        ? 'Hosting context unavailable.'
        : 'Runtime mode unknown — fail-closed.'
      : backendReading && !data.approval
        ? 'Reading approval status…'
        : !data.approval && data.error
          ? 'Approval status could not be loaded.'
          : data.approval
            ? approvalVerificationCopy(data.approval)
            : 'No approval status has been loaded.';

  // -------------------------------------------------------------------------
  // Header / actions gating
  // -------------------------------------------------------------------------
  const headerBadge = demo
    ? 'SAMPLE DATA / SIMULATED'
    : modeUnavailable
      ? modeValue
      : backendReading
        ? 'LOADING'
        : data.error
          ? 'ERROR'
          : 'LIVE';
  const headerTone: Tone = demo
    ? 'pending'
    : modeUnavailable
      ? 'blocked'
      : backendReading
        ? 'pending'
        : data.error
          ? 'blocked'
          : 'incomplete';

  const inspectorBadge = demo
    ? 'SAMPLE'
    : modeUnavailable
      ? modeValue
      : data.approval
        ? 'BACKEND-ATTESTED'
        : backendReading
          ? 'LOADING'
          : data.error
            ? 'ERROR'
            : 'UNAVAILABLE';
  const inspectorTone: Tone = demo
    ? 'pending'
    : modeUnavailable
      ? 'blocked'
      : data.approval
        ? 'incomplete'
        : backendReading
          ? 'pending'
          : 'blocked';

  const eventHistoryBadge = demo
    ? 'SAMPLE / SIMULATED'
    : modeUnavailable
      ? modeValue
      : 'NOT EXPOSED';
  const eventHistoryTone: Tone = demo
    ? 'pending'
    : modeUnavailable
      ? 'blocked'
      : 'incomplete';

  const gateReason = privilegedBlockReason({
    mode,
    config: data.config,
    approval: data.approval,
    error: data.error,
    loading: data.loading,
    refreshing: data.refreshing,
  });
  const verifyInFlight = hosted && data.verifying;
  const actionDisabled =
    mode !== 'LOCAL_DEMO' && (actionPending !== null || verifyInFlight || gateReason !== null);
  const actionReason =
    actionPending !== null
      ? 'A privileged action is already in progress.'
      : verifyInFlight
        ? 'Verification is in progress. Wait for it to finish before taking a privileged action.'
        : gateReason;

  const inspectDisabled = hosted && data.approval === null;
  const inspectReason = inspectDisabled
    ? backendReading
      ? 'Approval evidence is still loading.'
      : data.error
        ? 'Approval evidence could not be loaded.'
        : 'No approval record is available to inspect.'
    : null;

  const actionsBadge = demo
    ? 'SIMULATED'
    : actionPending !== null
      ? 'PENDING'
      : modeUnavailable || actionDisabled
        ? 'DISABLED'
        : 'PRIVILEGED';
  const actionsBadgeTone: Tone = demo
    ? 'pending'
    : actionPending !== null
      ? 'pending'
      : modeUnavailable
        ? 'blocked'
        : actionDisabled
          ? 'incomplete'
          : 'approved';

  const toolsDisabledReason = demo
    ? 'Refresh and Run Verification require a Forge-hosted backend session; LOCAL_DEMO uses sample data only.'
    : mode === 'HOST_UNAVAILABLE'
      ? 'Forge hosting context is unavailable; backend tools are disabled.'
      : 'Runtime mode is unknown; backend tools fail closed.';

  const topRepoLabel = demo
    ? 'sample-workspace / sample-repository'
    : hosted
      ? repoLabel
      : null;
  const topRepoTitle = demo
    ? 'Sample context — not a real repository'
    : hosted
      ? repoTitle
      : undefined;

  const liveMessage = hosted
    ? data.loading
      ? 'Loading backend approval state.'
      : actionPending !== null
        ? // The action feedback region announces the outcome and the dialog refresh
          // is not a user-initiated refresh; don't pre-empt it with "Refreshing…".
          ''
        : data.refreshing
          ? 'Refreshing backend approval state.'
          : data.error
            ? `Backend read issue: ${data.error}`
            : skipNextSyncAnnouncement
              ? ''
              : data.lastSyncAt
                ? `Backend approval state updated at ${new Date(data.lastSyncAt).toISOString().replace('T', ' ').slice(0, 19)} UTC.`
                : ''
    : '';

  const handleRefresh = (): void => {
    setSkipNextSyncAnnouncement(false);
    void data.refresh();
  };
  const handleVerify = (): void => {
    void data.verify();
  };

  const handleEventSelect = (id: EventId): void => {
    setSelectedEventId(id);
  };

  const focusInspector = (): void => {
    document.getElementById('evidence-inspector')?.focus();
  };

  const handleInspect = (): void => {
    if (demo) {
      setSelectedEventId('EVT-2026-0418');
      window.requestAnimationFrame(focusInspector);
      return;
    }
    if (hosted && !inspectDisabled) focusInspector();
  };

  const openAction = (action: PrivilegedAction): void => {
    if (actionPending !== null || actionDisabled) return;
    setModalAction(action);
  };

  const handleCancel = (): void => {
    if (actionPending === null) setModalAction(null);
  };

  const handleConfirm = (): void => {
    const action = modalAction;
    if (action === null || actionPending !== null || submittingRef.current) return;

    // LOCAL_DEMO: simulated outcome only. The real resolver is never called.
    if (mode === 'LOCAL_DEMO') {
      setFeedback({
        kind: 'result',
        action,
        simulated: true,
        outcome: {
          action,
          kind: 'success',
          tone: 'pending',
          heading:
            action === 'approve' ? 'Simulated approval recorded' : 'Simulated revocation recorded',
          message:
            'LOCAL_DEMO only. No backend resolver was invoked and no governance state was changed.',
          state: 'SIMULATED',
        },
      });
      setModalAction(null);
      return;
    }

    if (mode !== 'FORGE_HOSTED' || actionDisabled) {
      setModalAction(null);
      return;
    }

    // Duplicate-submit guard: state renders are asynchronous, a ref is not.
    submittingRef.current = true;
    // The dialog's own focus restore runs while the opener is still disabled
    // (request in flight + refresh), so it is a no-op. Restore focus after the
    // action settles instead: to the opener when usable, else to feedback.
    restoreFocusActionRef.current = action;
    setFeedback(null);
    setActionPending(action);

    void (async () => {
      try {
        const result =
          action === 'approve'
            ? await forge.approveCurrentPolicy()
            : await forge.revokeCurrentApproval();
        if (mountedRef.current) {
          // Only the backend response is shown; no optimistic success state.
          setFeedback({
            kind: 'result',
            action,
            simulated: false,
            outcome: classifyPrivilegedOutcome(action, result),
          });
          setModalAction(null);
        }
      } catch (error) {
        if (mountedRef.current) {
          setFeedback({
            kind: 'request-error',
            action,
            message: describeError(error),
          });
          setModalAction(null);
        }
      } finally {
        // Refresh even after a rejection so the UI reflects whatever the
        // backend now holds; pending stays set until the refresh settles.
        if (mountedRef.current) await data.refresh();
        submittingRef.current = false;
        if (mountedRef.current) {
          setActionPending(null);
          setSkipNextSyncAnnouncement(true);
        }
      }
    })();
  };

  // Follow-up focus restore for hosted privileged actions. While pending, the
  // Approve/Revoke trigger is disabled, so ConfirmDialog's cleanup cannot focus
  // it. Keep focus on the feedback region until the request and refresh settle;
  // then return to the opener when it is enabled, otherwise leave focus on the
  // feedback rather than letting it fall to <body>.
  useEffect(() => {
    const action = restoreFocusActionRef.current;
    if (action === null || modalAction !== null) return;
    const feedback = document.getElementById('ledger-action-feedback');
    const active = document.activeElement;
    // Never yank focus back if the user has deliberately moved it elsewhere
    // (for example, Tabbing away while a slow refresh is still running).
    const userMovedAway =
      active !== null && active !== document.body && active !== feedback;
    if (actionPending !== null || data.refreshing) {
      if (!userMovedAway) feedback?.focus();
      return;
    }
    restoreFocusActionRef.current = null;
    if (userMovedAway) return;
    const opener = action === 'approve' ? approveButtonRef.current : revokeButtonRef.current;
    if (opener !== null && !opener.disabled) {
      opener.focus();
    } else {
      feedback?.focus();
    }
  }, [actionPending, modalAction, data.refreshing]);

  const demoHeaderButtonLabel = demo
    ? modalAction === 'approve'
      ? 'Run Simulated Approval'
      : 'Run Simulated Revocation'
    : modalAction === 'approve'
      ? 'Confirm Approval'
      : 'Confirm Revocation';
  const demoDialogTitle = demo
    ? modalAction === 'approve'
      ? 'Simulate Approval'
      : 'Simulate Revocation'
    : modalAction === 'approve'
      ? 'Approve Current Policy'
      : 'Revoke Current Approval';
  const dialogTargetPolicy = modeUnavailable
    ? '—'
    : approvalContractId ?? mapping?.issueKey ?? '—';
  const dialogTargetIssue = mapping?.issueKey ?? '—';
  const dialogTargetPage = mapping?.pageId ?? '—';
  const dialogRepo = repoLabel ?? 'Not returned by the backend';

  const feedbackIsAlert =
    feedback !== null &&
    (feedback.kind === 'request-error' || feedback.outcome.tone === 'blocked');
  const feedbackTone: Tone =
    feedback === null ? 'incomplete' : feedback.kind === 'result' ? feedback.outcome.tone : 'blocked';
  const feedbackBadge =
    feedback === null
      ? ''
      : feedback.kind === 'request-error'
        ? 'REQUEST FAILED'
        : feedback.simulated
          ? 'SIMULATED · LOCAL_DEMO'
          : OUTCOME_LABELS[feedback.outcome.kind];
  const feedbackHeading =
    feedback === null
      ? ''
      : feedback.kind === 'request-error'
        ? `${actionWord(feedback.action)} request failed`
        : feedback.outcome.heading;
  const feedbackMessage =
    feedback === null ? '' : feedback.kind === 'request-error' ? feedback.message : feedback.outcome.message;

  return (
    <Shell activeSection="approval-ledger" mode={mode}>
      <TopBar
        title="Approval Ledger"
        mode={mode}
        loading={data.loading}
        refreshing={data.refreshing}
        verifying={data.verifying}
        busy={data.loading || data.refreshing || data.verifying || actionPending !== null}
        {...(topRepoLabel !== null ? { repoLabel: topRepoLabel } : {})}
        {...(topRepoTitle !== undefined ? { repoTitle: topRepoTitle } : {})}
        {...(hosted
          ? { onRefresh: handleRefresh, onVerify: handleVerify }
          : { disabledReason: toolsDisabledReason })}
      />

      <main
        id="main-content"
        tabIndex={-1}
        className="flex-1 p-gutter-xl flex flex-col gap-gutter-xl max-w-[1440px] w-full focus:outline-none"
      >
        <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {liveMessage}
        </div>

        {demo && (
          <ModeNotice tone="pending" title="LOCAL_DEMO · SAMPLE DATA">
            This preview uses sample approval events, sample evidence and simulated privileged
            actions. No backend resolver is invoked; nothing shown here reflects a live repository.
          </ModeNotice>
        )}
        {mode === 'HOST_UNAVAILABLE' && (
          <ModeNotice tone="blocked" role="alert" title="HOSTING CONTEXT UNAVAILABLE">
            Forge hosting context could not be established. No approval record, event history or
            evidence is loaded; sample data is not substituted and privileged actions are disabled.
          </ModeNotice>
        )}
        {mode === 'UNKNOWN' && (
          <ModeNotice tone="blocked" role="alert" title="RUNTIME MODE UNKNOWN · FAIL-CLOSED">
            The runtime mode could not be determined. No backend reads are attempted, no sample data
            is shown and privileged actions fail closed.
          </ModeNotice>
        )}
        {backendInitialLoading && (
          <ModeNotice tone="pending" title="LOADING BACKEND STATE">
            Reading the current approval record from the existing resolvers…
          </ModeNotice>
        )}
        {backendReadErrorNoData && (
          <ModeNotice tone="blocked" role="alert" title="BACKEND READ FAILED">
            {data.error} No sample values are substituted.
          </ModeNotice>
        )}
        {hosted && data.error && !backendReadErrorNoData && (
          <ModeNotice tone="blocked" role="alert" title="BACKEND READ FAILED">
            {data.error} Some values may be from the last successful read and could be stale; use
            Refresh to try again.
          </ModeNotice>
        )}

        <VerificationPanel verification={data.verification} />

        {/* Page subheader */}
        <section
          aria-label="Approval Ledger Header"
          className="flex flex-wrap items-center justify-between gap-gutter-md border-b border-outline pb-gutter-lg"
        >
          <div className="flex flex-col gap-gutter-xs">
            <div className="flex flex-wrap items-center gap-gutter-md">
              <span className="font-label text-label-sm text-signal-cyan uppercase tracking-widest">
                APPROVAL LEDGER
              </span>
              <Badge tone={headerTone}>{headerBadge}</Badge>
            </div>
            <p className="font-body text-body-md text-text-secondary">
              {demo
                ? 'Approval provenance · Policy authorization · Verification history (sample)'
                : mode === 'HOST_UNAVAILABLE'
                  ? 'Approval provenance is unavailable — Forge hosting context is missing.'
                  : mode === 'UNKNOWN'
                    ? 'Approval provenance is unavailable — runtime mode unknown (fail-closed).'
                    : 'Approval provenance · Policy authorization · Current approval record'}
            </p>
          </div>
          <div className="flex items-center gap-gutter-sm">
            <span className="font-mono text-mono-xs text-text-secondary">
              {demo
                ? 'Prototype display · No live backend attestation'
                : mode === 'HOST_UNAVAILABLE'
                  ? 'No backend session'
                  : mode === 'UNKNOWN'
                    ? 'Runtime unknown · fail-closed'
                    : backendReading
                      ? 'Reading backend state…'
                      : data.error
                        ? 'Backend read error — see notice above'
                        : 'Values from existing resolvers · no client-side verification'}
            </span>
          </div>
        </section>

        {/* LEDGER POSTURE — 4 Summary Cards */}
        <section aria-label="Ledger Posture Summary" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-gutter-lg">
          {/* Card 1: current approval record */}
          <article className="bg-surface-elevated border border-outline-bright rounded p-gutter-lg flex flex-col justify-between gap-gutter-md surface-machined surface-active-highlight">
            <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
              <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
                ACTIVE APPROVAL
              </span>
              <Badge tone={activeApprovalTone}>{activeApprovalBadge}</Badge>
            </div>
            <div className="flex flex-col gap-gutter-xs">
              <span className="font-headline text-headline-lg text-text-primary break-all">
                {activeApprovalValue}
              </span>
              <span className="font-mono text-mono-xs text-text-secondary tabular-nums break-all">
                {activeApprovalSub}
              </span>
            </div>
          </article>

          {/* Card 2: page version only from a real validation result */}
          <article className="bg-surface border border-outline rounded p-gutter-lg flex flex-col justify-between gap-gutter-md surface-machined">
            <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
              <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
                CURRENT POLICY REVISION
              </span>
              <span className="font-mono text-mono-xs text-text-secondary">{revisionTag}</span>
            </div>
            <div className="flex flex-col gap-gutter-xs">
              <span
                className={`font-headline text-headline-lg tabular-nums ${
                  revisionValue === 'UNVERIFIED' || revisionValue === '—'
                    ? 'text-text-secondary'
                    : 'text-text-primary'
                }`}
              >
                {revisionValue}
              </span>
              <span className="font-mono text-mono-xs text-text-secondary tabular-nums break-all">
                {revisionSub}
              </span>
            </div>
          </article>

          {/* Card 3: policy readiness — independent from approval status */}
          <article className="bg-surface border border-outline rounded p-gutter-lg flex flex-col justify-between gap-gutter-md surface-machined">
            <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
              <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
                POLICY READINESS
              </span>
              <Badge tone={readinessTagTone}>{readinessTag}</Badge>
            </div>
            <div className="flex flex-col gap-gutter-xs">
              <span className={`font-headline text-headline-md ${TONE_TEXT_CLASSES[readinessTone]}`}>
                {readinessState}
              </span>
              <span className="font-mono text-mono-xs text-text-secondary tabular-nums break-all">
                {readinessSub}
              </span>
            </div>
          </article>

          {/* Card 4: approval record status, not a client-side verification */}
          <article className="bg-surface border border-outline rounded p-gutter-lg flex flex-col justify-between gap-gutter-md surface-machined">
            <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
              <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
                APPROVAL RECORD STATUS
              </span>
              <Badge tone={approvalTone}>{approvalTag}</Badge>
            </div>
            <div className="flex flex-col gap-gutter-xs">
              <span className={`font-headline text-headline-md ${TONE_TEXT_CLASSES[approvalTone]}`}>
                {approvalValue}
              </span>
              <span className="font-body text-body-sm text-text-secondary">{approvalSub}</span>
            </div>
          </article>
        </section>

        <p className="font-body text-body-sm text-text-secondary">
          Approval status is re-verified by getApprovalStatus on every call, including the current
          Confluence property version and the approval ledger. Policy readiness and approval status
          are separate backend signals, and neither is an enforcement or merge decision.
        </p>

        {/* MAIN: Event History (left 8) + Evidence Inspector (right 4) */}
        <section
          aria-label="Approval Event History and Evidence Inspector"
          className="grid grid-cols-1 xl:grid-cols-12 gap-gutter-lg items-start"
        >
          {/* Left: sample history (LOCAL_DEMO only) */}
          {demo && (
            <div className="xl:col-span-8 bg-surface border border-outline rounded surface-machined overflow-hidden">
              <div className="px-gutter-lg py-gutter-md border-b border-outline flex flex-wrap items-center justify-between gap-gutter-sm bg-surface-elevated">
                <div className="flex flex-wrap items-center gap-gutter-md">
                  <h2 className="font-headline text-headline-md text-text-primary">
                    Approval Event History
                  </h2>
                  <Badge tone={eventHistoryTone}>{eventHistoryBadge}</Badge>
                </div>
                <span className="font-mono text-mono-xs text-text-secondary">
                  Select an event to inspect sample evidence
                </span>
              </div>

              <div className="w-full overflow-x-auto">
                <table className="w-full text-left border-collapse" id="ledger-events-table">
                  <caption className="sr-only">
                    Sample approval events for LOCAL_DEMO. These are illustrative rows, not backend
                    records. Use the event button in each row to show its sample evidence.
                  </caption>
                  <thead>
                    <tr className="border-b border-outline bg-surface-elevated">
                      <th scope="col" className="px-gutter-md py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider whitespace-nowrap">
                        Event
                      </th>
                      <th scope="col" className="px-gutter-sm py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider whitespace-nowrap">
                        Policy
                      </th>
                      <th scope="col" className="px-gutter-sm py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider whitespace-nowrap">
                        Actor
                      </th>
                      <th scope="col" className="px-gutter-sm py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider whitespace-nowrap">
                        Source Rev
                      </th>
                      <th scope="col" className="px-gutter-sm py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider whitespace-nowrap">
                        Event Ref
                      </th>
                      <th scope="col" className="px-gutter-sm py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider whitespace-nowrap">
                        Timestamp
                      </th>
                      <th scope="col" className="px-gutter-md py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider text-right whitespace-nowrap">
                        Status
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-outline">
                    {DEMO_EVENTS.map((event) => {
                      const isSelected = selectedEventId === event.id;
                      return (
                        <tr
                          key={event.id}
                          data-event-id={event.id}
                          className={`transition-colors duration-state-change ${
                            isSelected ? 'bg-surface-elevated' : 'hover:bg-surface-elevated'
                          }`}
                        >
                          <td className="px-gutter-md py-gutter-md whitespace-nowrap">
                            <button
                              type="button"
                              aria-pressed={isSelected}
                              aria-controls="evidence-inspector"
                              onClick={() => handleEventSelect(event.id)}
                              className={`text-left font-body text-body-sm font-medium rounded-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan ${
                                event.statusColor === 'blocked'
                                  ? 'text-blocked'
                                  : event.statusColor === 'incomplete'
                                    ? 'text-text-secondary'
                                    : 'text-text-primary'
                              } ${isSelected ? 'underline decoration-signal-cyan underline-offset-4' : 'hover:underline'}`}
                            >
                              <span className="sr-only">Inspect sample event: </span>
                              {event.action}
                            </button>
                          </td>
                          <td className="px-gutter-sm py-gutter-md whitespace-nowrap">
                            <span className="font-mono text-mono-sm text-primary">{event.policy}</span>
                          </td>
                          <td className="px-gutter-sm py-gutter-md whitespace-nowrap">
                            <span className="font-mono text-mono-xs text-text-secondary">
                              {event.actor}
                            </span>
                          </td>
                          <td className="px-gutter-sm py-gutter-md whitespace-nowrap">
                            <span className="font-mono text-mono-xs text-text-primary tabular-nums">
                              {event.revision}
                            </span>
                          </td>
                          <td className="px-gutter-sm py-gutter-md whitespace-nowrap">
                            <span className="font-mono text-mono-xs text-signal-cyan tabular-nums">
                              {event.eventRef}
                            </span>
                          </td>
                          <td className="px-gutter-sm py-gutter-md whitespace-nowrap">
                            <span className="font-mono text-mono-xs text-text-secondary tabular-nums">
                              {event.timestamp}
                            </span>
                          </td>
                          <td className="px-gutter-md py-gutter-md text-right whitespace-nowrap">
                            <span
                              className={`inline-flex items-center gap-gutter-xs px-gutter-sm py-0.5 rounded-xs border ${TONE_BADGE_CLASSES[event.statusColor]}`}
                            >
                              <span
                                className={`w-1.5 h-1.5 rounded-full ${TONE_DOT_CLASSES[event.statusColor]}`}
                                aria-hidden="true"
                              />
                              <span className="font-mono text-mono-xs">{event.status}</span>
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="px-gutter-lg py-gutter-md bg-surface-elevated border-t border-outline flex flex-wrap items-center justify-between gap-gutter-sm">
                <span className="font-body text-body-sm text-text-secondary">
                  Sample sequence for prototype review. Records are not presented as cryptographically
                  immutable or globally ordered.
                </span>
              </div>
            </div>
          )}

          {!demo && (
            <div className="xl:col-span-8 bg-surface border border-outline rounded surface-machined p-gutter-lg flex flex-col gap-gutter-sm">
              <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
                <h2 className="font-headline text-headline-md text-text-primary">
                  Approval Event History
                </h2>
                <Badge tone={eventHistoryTone}>{eventHistoryBadge}</Badge>
              </div>
              <p className="font-body text-body-sm text-text-secondary">
                {mode === 'HOST_UNAVAILABLE'
                  ? 'Event history is unavailable — Forge hosting context is missing.'
                  : mode === 'UNKNOWN'
                    ? 'Event history is unavailable — runtime mode unknown (fail-closed).'
                    : 'Event history is not exposed by the current backend resolver. Only the current approval record is shown in the Evidence Inspector; sample events are not reused.'}
              </p>
            </div>
          )}

          {/* Right: evidence inspector */}
          {demo && (
            <div
              id="evidence-inspector"
              tabIndex={-1}
              role="region"
              aria-labelledby="evidence-inspector-title-demo"
              className="xl:col-span-4 bg-surface border border-outline rounded surface-machined flex flex-col focus:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan"
            >
              <span className="sr-only" role="status" aria-live="polite">
                {selectedEventId ? `Selected sample event ${selectedEventId}.` : ''}
              </span>
              <div className="px-gutter-lg py-gutter-md border-b border-outline flex flex-wrap items-center justify-between gap-gutter-sm bg-surface-elevated">
                <div className="flex items-center gap-gutter-sm">
                  <span className="material-symbols-outlined text-[18px] text-signal-cyan" aria-hidden="true">
                    troubleshoot
                  </span>
                  <h2
                    id="evidence-inspector-title-demo"
                    className="font-headline text-headline-md text-text-primary"
                  >
                    Selected Event · Evidence Inspector
                  </h2>
                </div>
                <Badge tone={inspectorTone}>{inspectorBadge}</Badge>
              </div>

              {evidence ? (
                <>
                  <div className="px-gutter-lg py-gutter-md border-b border-outline bg-sidebar flex flex-wrap items-center justify-between gap-gutter-md">
                    <div className="flex items-center gap-gutter-sm">
                      <span className="w-2 h-2 rounded-full bg-signal-cyan" aria-hidden="true" />
                      <span className="font-mono text-mono-xs text-signal-cyan">
                        CONFLUENCE PROPERTY LINK (SIMULATED)
                      </span>
                    </div>
                    <span className="font-mono text-mono-xs text-text-primary tabular-nums">
                      {selectedEventId ?? '—'}
                    </span>
                  </div>

                  <dl className="px-gutter-lg divide-y divide-outline">
                    <DetailRow label="Event reference" value={selectedEventId ?? '—'} />
                    <DetailRow label="Event action" value={evidence.action} />
                    <DetailRow label="Approver identity" value={evidence.actor} />
                    <DetailRow label="Policy identifier" value={evidence.policy} />
                    <DetailRow label="Policy revision" value={evidence.revision} />
                    <DetailRow label="Confluence page identifier" value={evidence.pageId} />
                    <DetailRow label="Confluence property key" value={evidence.propKey} />
                    <DetailRow label="Confluence property identifier" value={evidence.propId} />
                    <DetailRow label="Platform property version" value={evidence.propVer} />
                    <DetailRow label="Associated policy digest" value={evidence.digest} />
                    <DetailRow label="Verification result" value={evidence.result} />
                  </dl>
                  <div className="px-gutter-lg py-gutter-md border-t border-outline">
                    <span className="font-mono text-mono-xs text-pending">
                      SAMPLE EVIDENCE · NOT BACKEND-ATTESTED
                    </span>
                  </div>
                </>
              ) : (
                <p className="p-gutter-lg font-body text-body-sm text-text-secondary">
                  No sample event is selected. Choose an event above to inspect its sample evidence.
                </p>
              )}
            </div>
          )}

          {!demo && (
            <div
              id="evidence-inspector"
              tabIndex={-1}
              role="region"
              aria-labelledby="evidence-inspector-title-hosted"
              className="xl:col-span-4 bg-surface border border-outline rounded surface-machined flex flex-col focus:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan"
            >
              <div className="px-gutter-lg py-gutter-md border-b border-outline flex flex-wrap items-center justify-between gap-gutter-sm bg-surface-elevated">
                <div className="flex items-center gap-gutter-sm">
                  <span className="material-symbols-outlined text-[18px] text-signal-cyan" aria-hidden="true">
                    troubleshoot
                  </span>
                  <h2
                    id="evidence-inspector-title-hosted"
                    className="font-headline text-headline-md text-text-primary"
                  >
                    Evidence Inspector
                  </h2>
                </div>
                <Badge tone={inspectorTone}>{inspectorBadge}</Badge>
              </div>

              {mode === 'HOST_UNAVAILABLE' ? (
                <p className="p-gutter-lg font-body text-body-sm text-text-secondary">
                  Evidence inspector is unavailable — Forge hosting context is missing.
                </p>
              ) : mode === 'UNKNOWN' ? (
                <p className="p-gutter-lg font-body text-body-sm text-text-secondary">
                  Evidence inspector is unavailable — runtime mode unknown (fail-closed).
                </p>
              ) : data.approval ? (
                <>
                  <div className="px-gutter-lg py-gutter-md border-b border-outline bg-sidebar flex flex-wrap items-center justify-between gap-gutter-md">
                    <div className="flex items-center gap-gutter-sm">
                      <span className="w-2 h-2 rounded-full bg-signal-cyan" aria-hidden="true" />
                      <span className="font-mono text-mono-xs text-signal-cyan">
                        APPROVAL RECORD · BACKEND-REPORTED
                      </span>
                    </div>
                    <span className="font-mono text-mono-xs text-text-primary tabular-nums">
                      {approvalSignal(data.approval)}
                    </span>
                  </div>

                  {backendEvidence.length > 0 ? (
                    <dl className="px-gutter-lg divide-y divide-outline">
                      {backendEvidence.map((row) => (
                        <DetailRow key={row.label} label={row.label} value={row.value} />
                      ))}
                    </dl>
                  ) : (
                    <p className="p-gutter-lg font-body text-body-sm text-text-secondary">
                      The backend approval response contained no evidence fields.
                    </p>
                  )}

                  <div className="px-gutter-lg py-gutter-md border-t border-outline flex flex-col gap-gutter-sm">
                    <span className="font-mono text-mono-xs text-text-secondary">
                      BACKEND-REPORTED FIELDS · NO CLIENT-SIDE RECOMPUTATION
                    </span>
                    <p className="font-body text-body-sm text-text-secondary">
                      Values are reported by the existing getApprovalStatus resolver. This UI does
                      not recompute a digest or re-check Confluence, and fields absent from the
                      response are not inferred.
                    </p>
                  </div>
                </>
              ) : (
                <p className="p-gutter-lg font-body text-body-sm text-text-secondary">
                  {backendReading
                    ? 'Reading the current approval record…'
                    : data.error
                      ? 'The approval record could not be read from the backend. No evidence is shown.'
                      : 'No approval record has been loaded.'}
                </p>
              )}
            </div>
          )}
        </section>

        {/* LOWER: Ledger Actions + Reference States */}
        <section
          aria-label="Ledger Actions and Reference States"
          className="grid grid-cols-1 xl:grid-cols-12 gap-gutter-lg items-stretch"
        >
          {/* Left: Ledger Actions */}
          <div className="xl:col-span-7 bg-surface border border-outline rounded surface-machined p-gutter-lg flex flex-col justify-between gap-gutter-lg">
            <div className="flex flex-wrap items-start justify-between gap-gutter-md border-b border-outline pb-gutter-md">
              <div className="flex flex-col gap-gutter-xs">
                <div className="flex flex-wrap items-center gap-gutter-sm">
                  <h2 className="font-headline text-headline-md text-text-primary">
                    Ledger Actions
                  </h2>
                  <Badge tone={actionsBadgeTone}>{actionsBadge}</Badge>
                </div>
                <p className="font-body text-body-sm text-text-secondary">
                  {demo
                    ? 'Local demo mode — no backend invocation. Privileged actions are simulated.'
                    : mode === 'HOST_UNAVAILABLE'
                      ? 'Hosting context unavailable. Privileged actions are disabled.'
                      : mode === 'UNKNOWN'
                        ? 'Runtime mode unknown. Privileged actions fail closed.'
                        : 'Backend authorization and validation decide the outcome; the UI never bypasses them.'}
                </p>
              </div>
              <span
                className={`font-mono text-mono-xs ${
                  demo
                    ? 'text-pending'
                    : modeUnavailable
                      ? 'text-blocked'
                      : actionDisabled
                        ? 'text-text-secondary'
                        : 'text-text-primary'
                }`}
              >
                {demo
                  ? 'SIMULATED CONTROLS'
                  : actionPending !== null
                    ? 'REQUEST IN FLIGHT'
                    : modeUnavailable
                      ? 'PRIVILEGED ACTIONS DISABLED'
                      : actionDisabled
                        ? 'PRIVILEGED ACTIONS DISABLED'
                        : 'LIVE CONTROLS'}
              </span>
            </div>

            <div className="flex flex-col gap-gutter-md">
              <div className="flex flex-wrap items-center gap-gutter-md">
                {(demo || hosted) && (
                  <button
                    type="button"
                    id="btn-inspect-active"
                    className="inline-flex items-center justify-center gap-gutter-sm px-gutter-lg py-gutter-sm rounded-sm bg-surface-elevated text-text-primary border border-outline-bright font-label text-label-lg transition-colors duration-state-change ease-state-change hover:border-signal-cyan focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan disabled:opacity-50 disabled:cursor-not-allowed"
                    onClick={handleInspect}
                    disabled={!demo && inspectDisabled}
                    {...(inspectDisabled && inspectReason
                      ? { 'aria-describedby': 'ledger-inspect-note' }
                      : {})}
                  >
                    <span className="material-symbols-outlined text-[16px] text-signal-cyan" aria-hidden="true">
                      manage_search
                    </span>
                    <span className="font-label text-label-lg">
                      {demo ? 'Inspect Active Approval' : 'Inspect Current Approval'}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  ref={approveButtonRef}
                  id="btn-open-approve"
                  className={`inline-flex items-center justify-center gap-gutter-sm px-gutter-lg py-gutter-sm rounded-sm border font-label text-label-lg transition-colors duration-state-change ease-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan disabled:opacity-50 disabled:cursor-not-allowed ${
                    actionDisabled
                      ? 'bg-surface text-text-secondary border-outline'
                      : 'bg-primary text-on-primary border-transparent hover:bg-on-primary-container'
                  }`}
                  onClick={() => openAction('approve')}
                  disabled={actionDisabled}
                  {...(actionDisabled && actionReason
                    ? { 'aria-describedby': 'ledger-action-note' }
                    : {})}
                >
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    check_circle
                  </span>
                  <span className="font-label text-label-lg">
                    {demo ? 'Simulate Approval' : 'Approve Current Policy'}
                  </span>
                </button>

                <button
                  type="button"
                  ref={revokeButtonRef}
                  id="btn-open-revoke"
                  className={`inline-flex items-center justify-center gap-gutter-sm px-gutter-lg py-gutter-sm rounded-sm border font-label text-label-lg transition-colors duration-state-change ease-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blocked disabled:opacity-50 disabled:cursor-not-allowed ${
                    actionDisabled
                      ? 'bg-surface text-text-secondary border-outline'
                      : 'bg-blocked-container text-on-blocked-container border-outline-bright hover:border-blocked'
                  }`}
                  onClick={() => openAction('revoke')}
                  disabled={actionDisabled}
                  {...(actionDisabled && actionReason
                    ? { 'aria-describedby': 'ledger-action-note' }
                    : {})}
                >
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    gpp_bad
                  </span>
                  <span className="font-label text-label-lg">
                    {demo ? 'Simulate Revocation' : 'Revoke Current Approval'}
                  </span>
                </button>
              </div>

              {actionReason !== null && (
                <p id="ledger-action-note" className="font-mono text-mono-xs text-text-secondary">
                  {actionReason}
                </p>
              )}
              {inspectReason !== null && (
                <p id="ledger-inspect-note" className="font-mono text-mono-xs text-text-secondary">
                  {inspectReason}
                </p>
              )}

              {/* shortcut: role switches status/alert with feedback; focus parks here so outcomes are still surfaced if a screen reader ignores the role change. */}
              <div
                id="ledger-action-feedback"
                tabIndex={-1}
                role={feedback !== null && feedbackIsAlert ? 'alert' : 'status'}
                aria-live={feedback !== null && feedbackIsAlert ? 'assertive' : 'polite'}
                aria-atomic="true"
                className="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan"
              >
                {feedback !== null && (
                  <div
                    className={`border rounded-sm p-gutter-md flex flex-col gap-gutter-sm ${TONE_BADGE_CLASSES[feedbackTone]}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
                      <span className="font-mono text-mono-xs uppercase tracking-wider">
                        {feedbackBadge}
                      </span>
                      <span className="font-mono text-mono-xs">
                        {feedback.kind === 'result'
                          ? `${actionWord(feedback.action)} · ${feedback.simulated ? 'simulated' : 'backend response'}`
                          : actionWord(feedback.action)}
                      </span>
                    </div>
                    <h3 className="font-headline text-headline-sm">{feedbackHeading}</h3>
                    <p className="font-body text-body-sm">{feedbackMessage}</p>
                    {feedback.kind === 'result' && (
                      <p className="font-mono text-mono-xs">
                        {feedback.simulated ? 'Simulated state: ' : 'Backend state: '}
                        {feedback.outcome.state}
                        {feedback.outcome.stage ? ` · Stage: ${feedback.outcome.stage}` : ''}
                      </p>
                    )}
                    <p className="font-body text-body-sm">
                      {feedback.kind === 'request-error'
                        ? 'The request did not complete. Backend state was refreshed; review it before retrying.'
                        : feedback.simulated
                          ? 'Local demo only — no backend resolver was invoked and no state changed.'
                          : 'Backend state was refreshed after this action. This is the last action result, not an enforcement decision.'}
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Right: reference labels, not current state */}
          <div className="xl:col-span-5 bg-surface border border-outline rounded surface-machined p-gutter-lg flex flex-col gap-gutter-md">
            <div className="flex flex-wrap items-center justify-between gap-gutter-sm border-b border-outline pb-gutter-sm">
              <h2 className="font-headline text-headline-sm text-text-primary">
                Ledger Integrity &amp; Trust States
              </h2>
              <Badge tone={demo ? 'pending' : 'incomplete'}>
                {demo ? 'DESIGN EXAMPLES' : 'REFERENCE ONLY'}
              </Badge>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-sm">
              {LEGEND_ITEMS.map((item) => (
                <div
                  key={item.label}
                  className="bg-surface-elevated border border-outline rounded-sm p-gutter-sm flex flex-col gap-1"
                >
                  <div className="flex items-center gap-gutter-xs">
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${TONE_DOT_CLASSES[item.tone]}`}
                      aria-hidden="true"
                    />
                    <span className={`font-mono text-mono-xs ${TONE_TEXT_CLASSES[item.tone]}`}>
                      {item.label}
                    </span>
                  </div>
                  <span className="font-body text-body-sm text-text-secondary">{item.desc}</span>
                </div>
              ))}
            </div>

            <p className="font-body text-body-sm text-text-secondary">
              {demo
                ? 'Design examples only — not a statement of the current approval or enforcement state.'
                : 'Reference labels for backend states only — not a statement of the current approval or enforcement state.'}
            </p>
          </div>
        </section>
      </main>

      <ConfirmDialog
        open={modalAction !== null}
        title={demoDialogTitle}
        eyebrow={demo ? 'LOCAL_DEMO · Simulated action' : 'Confirm privileged action'}
        confirmLabel={demoHeaderButtonLabel}
        pendingLabel={modalAction === 'approve' ? 'Approving…' : 'Revoking…'}
        tone={demo ? 'simulate' : modalAction === 'revoke' ? 'revoke' : 'approve'}
        pending={actionPending !== null}
        onConfirm={handleConfirm}
        onCancel={handleCancel}
      >
        {demo ? (
          <>
            <p className="font-body text-body-sm text-text-secondary">
              LOCAL_DEMO: this dialog only produces a simulated outcome. It does not call any backend
              resolver and does not change governance state.
            </p>
            <dl className="bg-surface-elevated border border-outline rounded-sm px-gutter-md divide-y divide-outline">
              <DetailRow label="Policy" value="ADR-042" />
              <DetailRow label="Revision" value="rev 4.2" />
              <DetailRow
                label="Approval record"
                value={modalAction === 'approve' ? 'EVT-2026-0418 (sample)' : 'EVT-2026-0418 (sample)'}
              />
              <DetailRow label="Target context" value="Sample workspace / sample repository" />
            </dl>
            <p className="font-body text-body-sm text-text-secondary">
              No request is made. Confirming only displays a simulated result marked SIMULATED.
            </p>
          </>
        ) : (
          <>
            <p className="font-body text-body-sm text-text-secondary">
              {modalAction === 'approve'
                ? "This requests approval of the current policy. The backend authorizes approval through the repository's approver allowlist, which this page cannot read or edit. Approval is only shown after the resolver returns APPROVED."
                : "This requests revocation of the current approval. The backend authorizes revocation through the repository's approver allowlist, which this page cannot read or edit. Revocation is only shown after the resolver returns REVOKED."}
            </p>
            <dl className="bg-surface-elevated border border-outline rounded-sm px-gutter-md divide-y divide-outline">
              <DetailRow label="Target policy" value={dialogTargetPolicy} />
              <DetailRow label="Issue key" value={dialogTargetIssue} />
              <DetailRow label="Confluence page" value={dialogTargetPage} />
              <DetailRow label="Repository context" value={dialogRepo} />
              <DetailRow label="Current approval status" value={approvalSignal(data.approval)} />
              <DetailRow label="Authorization" value="Backend approver allowlist (not shown in this UI)" />
            </dl>
            <p className="font-body text-body-sm text-text-secondary">
              No backend request has been made yet. The action is submitted only when you confirm; a
              rejection, conflict or validation failure is shown as returned, not treated as success.
            </p>
          </>
        )}
      </ConfirmDialog>
    </Shell>
  );
}
