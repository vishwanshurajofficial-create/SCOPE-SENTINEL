/**
 * Initial setup — bounded bootstrap for governance mapping and first approver.
 *
 * Scope:
 *  - Renders only when the pure gate in governanceModel.setupPhase says so
 *    (FORGE_HOSTED, fully loaded, no read error, setup still incomplete).
 *  - Step "mapping": only when no mapping exists. Validate then Save through
 *    the existing wrappers; Save is enabled only for the exact validated
 *    inputs and readiness.source.state === 'READY'.
 *  - Step "finish": a mapping exists and approval is INCOMPLETE. The mapping is
 *    read-only here; the allowlist step can add an approver or, only after
 *    addApprover reports INCOMPLETE at stage "approvers", offer a separately
 *    confirmed initializeApprovers call with the probed account.
 *
 * This panel never approves or revokes a policy. The backend authorizes every
 * write and remains the enforcement authority. The backend exposes no allowlist
 * read, so this panel cannot show current approvers or enforce quorum.
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { forge, getForgeContext } from '../bridge';
import type { AppMode } from '../bridge';
import { hashFor } from '../routing';
import {
  TONE_BADGE_CLASSES,
  TONE_DOT_CLASSES,
  allowlistWriteConfirmed,
  approvalSignal,
  approverProbeVerdict,
  describeError,
  mappingFrom,
  mappingSaveBlockReason,
  normalizeMappingDraft,
  saveConfirmed,
  setupPhase,
  toneForState,
  type Mapping,
  type MappingValidationSnapshot,
  type ReadinessSnapshot,
} from '../governanceModel';
import type { GovernanceData } from '../useGovernanceData';
import { ConfirmDialog } from './ConfirmDialog';

const INPUT_CLASS =
  'w-full bg-canvas border border-outline-bright rounded-sm px-gutter-md py-gutter-sm font-mono text-mono-sm text-text-primary transition-colors duration-state-change ease-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan disabled:opacity-50 disabled:cursor-not-allowed';

const BUTTON_SECONDARY_CLASS =
  'inline-flex items-center justify-center gap-gutter-sm px-gutter-lg py-gutter-sm rounded-sm bg-surface-elevated text-text-primary border border-outline-bright font-label text-label-lg transition-colors duration-state-change ease-state-change hover:border-signal-cyan focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan disabled:opacity-50 disabled:cursor-not-allowed';

const BUTTON_PRIMARY_CLASS =
  'inline-flex items-center justify-center gap-gutter-sm px-gutter-lg py-gutter-sm rounded-sm bg-primary text-on-primary font-label text-label-lg transition-colors duration-state-change ease-state-change hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan disabled:opacity-50 disabled:cursor-not-allowed';

const LINK_CLASS =
  'inline-flex items-center gap-gutter-xs font-label text-label-lg text-signal-cyan underline underline-offset-4 rounded-xs transition-colors duration-state-change ease-state-change hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan';

type SetupBusy = 'validating' | 'saving' | 'adding' | 'initializing';

interface MappingOutcome {
  target: Mapping;
  saved: boolean;
  readiness: ReadinessSnapshot;
}

interface ApproverOutcome {
  action: 'add' | 'initialize';
  accountId: string;
  readiness: ReadinessSnapshot;
  /** data.lastSyncAt at the time the add request was sent; a re-read makes it stale. */
  syncAt: string | null;
}

interface RequestFailure {
  label: string;
  message: string;
}

interface Announcement {
  tone: 'status' | 'error';
  text: string;
}

interface ApproverOutcomeCardProps {
  outcome: ApproverOutcome;
  initializeOffered: boolean;
  staleInitializeProbe: boolean;
  busy: boolean;
  onOpenInitialize: () => void;
}

function StateBadge({ state }: { state: string }): JSX.Element {
  const tone = toneForState(state);
  return (
    <span
      className={`inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded-xs border font-mono text-mono-xs uppercase tracking-wider ${TONE_BADGE_CLASSES[tone]}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${TONE_DOT_CLASSES[tone]}`} aria-hidden="true" />
      {state}
    </span>
  );
}

function RawRow({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="flex flex-col sm:flex-row sm:items-baseline sm:justify-between gap-gutter-xs sm:gap-gutter-md border-b border-outline py-gutter-xs">
      <dt className="font-label text-label-sm text-text-secondary">{label}</dt>
      <dd className="font-mono text-mono-xs text-text-primary break-all sm:text-right">{value}</dd>
    </div>
  );
}

function BackendDetail({ detail }: { detail?: string | undefined }): JSX.Element {
  return (
    <div className="flex flex-col gap-gutter-xs">
      <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
        Backend detail
      </span>
      <p className="font-body text-body-sm text-text-primary break-words">
        {detail?.trim() || 'The backend did not include a detail message.'}
      </p>
    </div>
  );
}

function ResultCard({
  label,
  state,
  title,
  children,
}: {
  label: string;
  state: string;
  title: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <div
      role="group"
      aria-label={label}
      className="border border-outline rounded-sm bg-surface-elevated/40 p-gutter-md flex flex-col gap-gutter-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
        <span className="font-mono text-mono-xs text-text-secondary">{label}</span>
        <StateBadge state={state} />
      </div>
      <h4 className="font-headline text-headline-sm text-text-primary">{title}</h4>
      {children}
    </div>
  );
}

function validationTitle(readiness: ReadinessSnapshot): string {
  if (readiness.source?.state !== 'READY') return 'Source not ready';
  return readiness.state === 'INCOMPLETE' ? 'Source valid; approval pending' : 'Source valid';
}

function ValidationCard({
  validation,
  inputsChanged,
}: {
  validation: MappingValidationSnapshot;
  inputsChanged: boolean;
}): JSX.Element {
  const sourceState = validation.readiness.source?.state ?? 'not reported';
  return (
    <ResultCard
      label="validateConfiguration response"
      state={validation.readiness.state}
      title={validationTitle(validation.readiness)}
    >
      <dl>
        <RawRow label="readiness.state" value={validation.readiness.state} />
        <RawRow label="readiness.source.state" value={sourceState} />
        <RawRow
          label="Validated inputs"
          value={`issue ${validation.target.issueKey} · page ${validation.target.pageId}`}
        />
        {validation.readiness.stage ? (
          <RawRow label="Stage" value={validation.readiness.stage} />
        ) : null}
      </dl>
      <BackendDetail detail={validation.readiness.detail} />
      <p className="font-body text-body-sm text-text-secondary">
        {sourceState === 'READY'
          ? 'Source valid; approval pending. The top-level state may remain INCOMPLETE while approval is pending — Save stores the mapping only and does not approve the policy.'
          : 'The backend did not report readiness.source.state = READY, so Save remains disabled for this validation.'}
      </p>
      {inputsChanged && (
        <p className="font-body text-body-sm text-pending">
          The fields no longer match the validated inputs. Validate again to re-enable Save.
        </p>
      )}
    </ResultCard>
  );
}

function MappingOutcomeCard({ outcome }: { outcome: MappingOutcome }): JSX.Element {
  const sourceState = outcome.readiness.source?.state ?? 'not reported';
  return (
    <ResultCard
      label="saveConfiguration response"
      state={outcome.readiness.state}
      title={
        outcome.saved ? 'Mapping saved; approval is still required' : 'Mapping was not saved'
      }
    >
      <dl>
        <RawRow label="saved (backend flag)" value={String(outcome.saved)} />
        <RawRow label="readiness.state" value={outcome.readiness.state} />
        <RawRow label="readiness.source.state" value={sourceState} />
        <RawRow
          label="Submitted inputs"
          value={`issue ${outcome.target.issueKey} · page ${outcome.target.pageId}`}
        />
        {outcome.readiness.stage ? (
          <RawRow label="Stage" value={outcome.readiness.stage} />
        ) : null}
      </dl>
      <BackendDetail detail={outcome.readiness.detail} />
      <p className="font-body text-body-sm text-text-secondary">
        {outcome.saved
          ? 'The backend returned saved: true. This is not approval and not an enforcement decision; approval is requested on the Approval Ledger.'
          : 'The backend did not return saved: true, so no success is assumed. The raw state, stage and detail above are what the resolver returned.'}
      </p>
    </ResultCard>
  );
}

function approverOutcomeTitle(outcome: ApproverOutcome): string {
  const { action, readiness } = outcome;
  if (action === 'initialize') {
    if (readiness.state === 'READY') return 'Approver list initialized';
    if (readiness.state === 'AUTHORIZATION_DENIED') {
      return 'Initializing approvers was not authorized';
    }
    if (readiness.state === 'INVALID') return 'Initializing approvers was rejected by the backend';
    if (readiness.state === 'CONFLICT') {
      return 'Initializing approvers conflicted with the current state';
    }
    return 'Initialize approvers was not confirmed';
  }
  if (readiness.state === 'READY') {
    return 'Backend confirms this account is on the approver allowlist';
  }
  if (readiness.state === 'INCOMPLETE' && readiness.stage === 'approvers') {
    return 'Approver list is not initialized';
  }
  if (readiness.state === 'AUTHORIZATION_DENIED') return 'Add approver was not authorized';
  if (readiness.state === 'INVALID') return 'Add approver was rejected by the backend';
  if (readiness.state === 'CONFLICT') return 'Add approver conflicted with the current state';
  return 'Add approver was not confirmed';
}

function ApproverOutcomeCard({
  outcome,
  initializeOffered,
  staleInitializeProbe,
  busy,
  onOpenInitialize,
}: ApproverOutcomeCardProps): JSX.Element {
  const { action, readiness } = outcome;
  const sourceState = readiness.source?.state;
  const addReady = action === 'add' && readiness.state === 'READY';
  const initReady = action === 'initialize' && readiness.state === 'READY';
  const listAbsent = readiness.state === 'INCOMPLETE' && readiness.stage === 'approvers';

  let note: string;
  if (addReady) {
    note =
      'The backend confirms this account is on the approver allowlist. This page cannot show the rest of the list or whether quorum is met, and this is not an approval.';
  } else if (initReady) {
    note =
      'The backend reports the allowlist initialized. This page cannot read the list back; initialization is not an approval, and approval is still requested on the Approval Ledger.';
  } else if (listAbsent && staleInitializeProbe) {
    note =
      'The backend was re-read after this add result, so the initialize action is hidden. Add the approver again to re-check the allowlist before initializing.';
  } else if (listAbsent) {
    note =
      'No success is assumed: addApprover reported INCOMPLETE at stage approvers, so the allowlist is not initialized and this account was not confirmed as allowed.';
  } else {
    note =
      'No success is assumed. The raw backend state, stage and detail above are what the resolver returned.';
  }

  return (
    <ResultCard
      label={action === 'add' ? 'addApprover response' : 'initializeApprovers response'}
      state={readiness.state}
      title={approverOutcomeTitle(outcome)}
    >
      <dl>
        <RawRow
          label="Resolver"
          value={action === 'add' ? 'addApprover' : 'initializeApprovers'}
        />
        <RawRow label="Account submitted" value={outcome.accountId} />
        <RawRow label="readiness.state" value={readiness.state} />
        {readiness.stage ? <RawRow label="Stage" value={readiness.stage} /> : null}
        {sourceState ? <RawRow label="readiness.source.state" value={sourceState} /> : null}
      </dl>
      <BackendDetail detail={readiness.detail} />
      <p className="font-body text-body-sm text-text-secondary">{note}</p>
      {initializeOffered && (
        <div className="border border-pending bg-pending-container/40 rounded-sm p-gutter-md flex flex-col gap-gutter-sm">
          <p className="font-body text-body-sm text-on-pending-container">
            The resolver returned INCOMPLETE at stage approvers for account{' '}
            <span className="font-mono text-mono-xs break-all">{outcome.accountId}</span>: no
            approver list exists yet. Initializing the list is a separate write with its own
            confirmation. Nothing has been initialized automatically.
          </p>
          <div>
            <button
              id="setup-initialize-button"
              type="button"
              onClick={onOpenInitialize}
              disabled={busy}
              aria-haspopup="dialog"
              className={BUTTON_SECONDARY_CLASS}
            >
              <span
                className="material-symbols-outlined text-[16px] text-pending"
                aria-hidden="true"
              >
                playlist_add
              </span>
              <span>Initialize first approver…</span>
            </button>
          </div>
        </div>
      )}
    </ResultCard>
  );
}

export function InitialSetupPanel({
  mode,
  data,
}: {
  mode: AppMode;
  data: GovernanceData;
}): JSX.Element | null {
  const [issueKey, setIssueKey] = useState('');
  const [pageId, setPageId] = useState('');
  const [validation, setValidation] = useState<MappingValidationSnapshot | null>(null);
  const [mappingOutcome, setMappingOutcome] = useState<MappingOutcome | null>(null);
  const [accountId, setAccountId] = useState<string>(() => getForgeContext()?.accountId ?? '');
  const [approverOutcome, setApproverOutcome] = useState<ApproverOutcome | null>(null);
  const [initDialogOpen, setInitDialogOpen] = useState(false);
  const [busy, setBusy] = useState<SetupBusy | null>(null);
  const [requestError, setRequestError] = useState<RequestFailure | null>(null);
  const [announcement, setAnnouncement] = useState<Announcement>({ tone: 'status', text: '' });
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const lastSyncRef = useRef<string | null>(data.lastSyncAt);
  const restoreFocusAfterInitialize = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  lastSyncRef.current = data.lastSyncAt;

  const phase = setupPhase({
    mode,
    config: data.config,
    approval: data.approval,
    error: data.error,
    loading: data.loading,
    refreshing: data.refreshing,
  });

  // Confirming the initialize dialog removes its trigger (the offer disappears
  // once the write returns), so ConfirmDialog's own focus restore points at a
  // detached node. Once the backend response and any follow-up refresh have
  // settled, put focus on the still-present Add approver trigger instead.
  useEffect(() => {
    if (!restoreFocusAfterInitialize.current) return;
    if (phase === 'none' || busy !== null) return;
    restoreFocusAfterInitialize.current = false;
    document.getElementById('setup-add-approver-button')?.focus();
  }, [phase, busy]);

  if (phase === 'none') return null;

  const draft = normalizeMappingDraft(issueKey, pageId);
  const saveBlockReason = mappingSaveBlockReason({
    mode,
    draft,
    validation,
    busy: busy !== null,
  });
  const validateDisabled = busy !== null || draft.issueKey === '' || draft.pageId === '';

  const currentAccount = accountId.trim();
  const probe =
    approverOutcome?.action === 'add' && approverOutcome.syncAt === data.lastSyncAt
      ? { accountId: approverOutcome.accountId, result: approverOutcome.readiness }
      : null;
  const verdict = approverProbeVerdict(probe, currentAccount);
  const initializeOffered = verdict === 'offer-initialize';
  const initializeAccount =
    initializeOffered && approverOutcome?.action === 'add' ? approverOutcome.accountId : null;
  const staleInitializeProbe =
    approverOutcome?.action === 'add' &&
    approverOutcome.readiness.state === 'INCOMPLETE' &&
    approverOutcome.readiness.stage === 'approvers' &&
    approverOutcome.syncAt !== data.lastSyncAt;

  const savedMapping = mappingFrom(data.config, data.approval);
  const approvalState = data.approval?.state ?? '—';
  const approvalRecord = approvalSignal(data.approval);
  const validationInputsChanged =
    validation !== null &&
    (validation.target.issueKey !== draft.issueKey || validation.target.pageId !== draft.pageId);
  const addBlockReason =
    busy !== null
      ? 'A request is in progress.'
      : currentAccount === ''
        ? 'Enter an approver account ID to enable Add approver.'
        : null;

  const announce = (tone: Announcement['tone'], text: string): void => {
    setAnnouncement({ tone, text });
  };

  const runAction = async (
    action: SetupBusy,
    label: string,
    work: () => Promise<void>,
  ): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(action);
    setRequestError(null);
    try {
      await work();
    } catch (caught) {
      if (mounted.current) {
        const message = describeError(caught);
        setRequestError({ label, message });
        announce('error', `${label} failed: ${message}`);
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(null);
    }
  };

  const handleIssueKeyChange = (value: string): void => {
    setIssueKey(value);
    setMappingOutcome(null);
    setRequestError(null);
  };

  const handlePageIdChange = (value: string): void => {
    setPageId(value);
    setMappingOutcome(null);
    setRequestError(null);
  };

  const handleAccountChange = (value: string): void => {
    setAccountId(value);
    setApproverOutcome(null);
    setInitDialogOpen(false);
    setRequestError(null);
  };

  const handleValidate = (): void => {
    if (inFlight.current) return;
    const target = normalizeMappingDraft(issueKey, pageId);
    if (!target.issueKey || !target.pageId) {
      announce('status', 'Enter both an issue key and a Confluence page ID before validating.');
      return;
    }
    void runAction('validating', 'validateConfiguration', async () => {
      setMappingOutcome(null);
      setValidation(null);
      const readiness: ReadinessSnapshot = await forge.validateConfiguration({
        issueKey: target.issueKey,
        pageId: target.pageId,
      });
      if (!mounted.current) return;
      setValidation({ target, readiness });
      announce(
        'status',
        `validateConfiguration returned state ${readiness.state} with readiness.source.state ${readiness.source?.state ?? 'not reported'}.`,
      );
    });
  };

  const handleSave = (): void => {
    if (inFlight.current) return;
    const target = normalizeMappingDraft(issueKey, pageId);
    const block = mappingSaveBlockReason({
      mode,
      draft: target,
      validation,
      busy: busy !== null,
    });
    if (block !== null) {
      announce('status', `saveConfiguration was not sent: ${block}`);
      return;
    }
    void runAction('saving', 'saveConfiguration', async () => {
      setMappingOutcome(null);
      const result = await forge.saveConfiguration({
        issueKey: target.issueKey,
        pageId: target.pageId,
      });
      if (!mounted.current) return;
      const readiness: ReadinessSnapshot = result.readiness;
      const saved = saveConfirmed(result);
      setMappingOutcome({ target, saved, readiness });
      if (saved) {
        announce(
          'status',
          'saveConfiguration returned saved: true. Mapping saved; approval is still required.',
        );
        try {
          await data.refresh();
        } catch {
          // refresh() reports read errors through data.error; the save feedback stays visible.
        }
      } else {
        announce(
          'error',
          `saveConfiguration returned saved: false. Mapping was not saved. Backend state: ${readiness.state}.`,
        );
      }
    });
  };

  const handleAddApprover = (): void => {
    if (inFlight.current) return;
    const account = accountId.trim();
    if (!account) {
      announce('status', 'Enter an approver account ID before adding.');
      return;
    }
    const syncAt = lastSyncRef.current;
    void runAction('adding', 'addApprover', async () => {
      setApproverOutcome(null);
      const readiness: ReadinessSnapshot = await forge.addApprover({ accountId: account });
      if (!mounted.current) return;
      setApproverOutcome({ action: 'add', accountId: account, readiness, syncAt });
      if (allowlistWriteConfirmed(readiness)) {
        announce(
          'status',
          'addApprover returned READY. The backend confirms this account is on the approver allowlist.',
        );
        try {
          await data.refresh();
        } catch {
          // refresh() reports read errors through data.error; the add feedback stays visible.
        }
      } else if (readiness.state === 'INCOMPLETE' && readiness.stage === 'approvers') {
        announce(
          'status',
          'addApprover returned INCOMPLETE at stage approvers. The allowlist is not initialized; initializeApprovers has not been called.',
        );
      } else {
        announce('error', `addApprover returned state ${readiness.state}. No success is assumed.`);
      }
    });
  };

  const handleOpenInitialize = (): void => {
    if (inFlight.current || !initializeOffered) return;
    setInitDialogOpen(true);
  };

  const handleCancelInitialize = (): void => {
    if (busy === 'initializing') return;
    setInitDialogOpen(false);
  };

  const handleConfirmInitialize = (): void => {
    if (inFlight.current || !initializeOffered || initializeAccount === null) return;
    const account = initializeAccount;
    restoreFocusAfterInitialize.current = true;
    void runAction('initializing', 'initializeApprovers', async () => {
      const readiness: ReadinessSnapshot = await forge.initializeApprovers({
        accounts: [account],
      });
      if (!mounted.current) return;
      setApproverOutcome({
        action: 'initialize',
        accountId: account,
        readiness,
        syncAt: lastSyncRef.current,
      });
      if (allowlistWriteConfirmed(readiness)) {
        announce(
          'status',
          'initializeApprovers returned READY. The approver list is initialized; approval is still required on the Approval Ledger.',
        );
        try {
          await data.refresh();
        } catch {
          // refresh() reports read errors through data.error; the initialize feedback stays visible.
        }
      } else {
        announce(
          'error',
          `initializeApprovers returned state ${readiness.state}. No success is assumed.`,
        );
      }
    }).finally(() => {
      if (mounted.current) setInitDialogOpen(false);
    });
  };

  return (
    <>
      <section
        aria-labelledby="initial-setup-heading"
        className="bg-surface border border-outline rounded surface-machined overflow-hidden"
      >
        <div className="px-gutter-lg py-gutter-md bg-surface-elevated border-b border-outline flex flex-wrap items-center justify-between gap-gutter-sm">
          <div className="flex items-center gap-gutter-md">
            <span className="font-label text-label-sm text-signal-cyan uppercase tracking-widest">
              INITIAL SETUP
            </span>
            <span className="font-mono text-mono-xs text-text-secondary">
              {phase === 'mapping' ? 'MAPPING NOT SAVED' : 'APPROVAL PENDING'}
            </span>
          </div>
          <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
            {phase === 'mapping' ? 'STEP 1 OF 2' : 'STEP 2 OF 2'}
          </span>
        </div>

        <div className="p-gutter-lg flex flex-col gap-gutter-lg">
          <div className="flex flex-col gap-gutter-xs">
            <h2
              id="initial-setup-heading"
              className="font-headline text-headline-md text-text-primary"
            >
              Initial setup
            </h2>
            <p className="font-body text-body-sm text-text-secondary">
              {phase === 'mapping'
                ? 'No governance mapping is saved for this repository yet. Save one first so approval can be recorded against it later. This panel never approves a policy and never decides enforcement.'
                : 'A governance mapping is saved, but the approval resolver reports INCOMPLETE. You can add an approver, or initialize the allowlist with one account when the backend says it is absent. Approval is handled on the Approval Ledger.'}
            </p>
          </div>

          <div className="sr-only" role="status" aria-atomic="true">
            {announcement.tone === 'status' ? announcement.text : ''}
          </div>
          <div className="sr-only" role="alert" aria-atomic="true">
            {announcement.tone === 'error' ? announcement.text : ''}
          </div>

          {requestError && (
            <div className="bg-blocked-container border border-blocked rounded-sm p-gutter-md flex flex-col gap-gutter-xs">
              <span className="font-label text-label-sm text-on-blocked-container uppercase tracking-wider">
                Request failed · {requestError.label}
              </span>
              <p className="font-body text-body-sm text-text-primary">
                No success is assumed. {requestError.message}
              </p>
            </div>
          )}

          {phase === 'mapping' && (
            <section aria-labelledby="setup-mapping-heading" className="flex flex-col gap-gutter-md">
              <div className="flex flex-col gap-gutter-xs">
                <h3
                  id="setup-mapping-heading"
                  className="font-headline text-headline-sm text-text-primary"
                >
                  Save the policy mapping
                </h3>
                <p className="font-body text-body-sm text-text-secondary">
                  Enter the Jira issue key and Confluence page ID to map. Validate the current
                  inputs first; Save unlocks only when the validated inputs still match and the
                  backend reports the source as READY.
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-gutter-md">
                <div className="flex flex-col gap-gutter-xs">
                  <label
                    htmlFor="setup-issue-key"
                    className="font-label text-label-sm text-text-primary"
                  >
                    Issue key
                  </label>
                  <input
                    id="setup-issue-key"
                    name="issueKey"
                    type="text"
                    value={issueKey}
                    onChange={(event) => handleIssueKeyChange(event.target.value)}
                    disabled={busy !== null}
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby="setup-mapping-hint"
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <label
                    htmlFor="setup-page-id"
                    className="font-label text-label-sm text-text-primary"
                  >
                    Confluence page ID
                  </label>
                  <input
                    id="setup-page-id"
                    name="pageId"
                    type="text"
                    value={pageId}
                    onChange={(event) => handlePageIdChange(event.target.value)}
                    disabled={busy !== null}
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby="setup-mapping-hint"
                    className={INPUT_CLASS}
                  />
                </div>
              </div>

              <p id="setup-mapping-hint" className="font-body text-body-sm text-text-secondary">
                Values are trimmed before they are sent; the backend validates their format and
                decides whether they are accepted. This page does not prefill or invent a mapping.
              </p>

              <div className="flex flex-wrap items-center gap-gutter-md">
                <button
                  type="button"
                  onClick={handleValidate}
                  disabled={validateDisabled}
                  aria-busy={busy === 'validating'}
                  className={BUTTON_SECONDARY_CLASS}
                >
                  {busy === 'validating' ? (
                    <span
                      className="material-symbols-outlined text-[16px] animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    >
                      progress_activity
                    </span>
                  ) : (
                    <span
                      className="material-symbols-outlined text-[16px] text-signal-cyan"
                      aria-hidden="true"
                    >
                      fact_check
                    </span>
                  )}
                  <span>{busy === 'validating' ? 'Validating mapping…' : 'Validate mapping'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleSave}
                  disabled={saveBlockReason !== null}
                  aria-busy={busy === 'saving'}
                  aria-describedby="setup-save-note"
                  className={BUTTON_PRIMARY_CLASS}
                >
                  {busy === 'saving' ? (
                    <span
                      className="material-symbols-outlined text-[16px] animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    >
                      progress_activity
                    </span>
                  ) : (
                    <span
                      className="material-symbols-outlined text-[16px]"
                      aria-hidden="true"
                    >
                      save
                    </span>
                  )}
                  <span>{busy === 'saving' ? 'Saving mapping…' : 'Save mapping'}</span>
                </button>
              </div>

              <p id="setup-save-note" className="font-body text-body-sm text-text-secondary">
                {saveBlockReason ??
                  'Save is enabled: the validated inputs still match and the backend reported readiness.source.state = READY for them. Saving stores the mapping; it does not approve the policy.'}
              </p>

              {validation && (
                <ValidationCard
                  validation={validation}
                  inputsChanged={validationInputsChanged}
                />
              )}
            </section>
          )}

          {phase === 'finish' && savedMapping && (
            <>
              <section
                aria-labelledby="setup-saved-mapping-heading"
                className="flex flex-col gap-gutter-md"
              >
                <div className="flex flex-col gap-gutter-xs">
                  <h3
                    id="setup-saved-mapping-heading"
                    className="font-headline text-headline-sm text-text-primary"
                  >
                    Saved mapping
                  </h3>
                  <p className="font-body text-body-sm text-text-secondary">
                    Shown read-only from the configuration read. This panel does not re-point or
                    re-save a saved mapping.
                  </p>
                </div>
                <dl>
                  <RawRow label="Issue key" value={savedMapping.issueKey} />
                  <RawRow label="Confluence page ID" value={savedMapping.pageId} />
                </dl>
              </section>

              <section
                aria-labelledby="setup-approval-heading"
                className="flex flex-col gap-gutter-md border-t border-outline pt-gutter-lg"
              >
                <div className="flex flex-col gap-gutter-xs">
                  <h3
                    id="setup-approval-heading"
                    className="font-headline text-headline-sm text-text-primary"
                  >
                    Approval status
                  </h3>
                  <p className="font-body text-body-sm text-text-secondary">
                    The approval resolver still reports that approval is incomplete. Approval is
                    not performed in this panel: the existing gate on the Approval Ledger requests
                    it, and this panel never calls approve or revoke.
                  </p>
                </div>
                <dl>
                  <RawRow label="Approval resolver state" value={approvalState} />
                  {approvalRecord !== approvalState ? (
                    <RawRow label="Approval record status" value={approvalRecord} />
                  ) : null}
                  {data.approval?.stage ? (
                    <RawRow label="Backend stage" value={data.approval.stage} />
                  ) : null}
                </dl>
                {data.approval?.detail ? (
                  <p className="font-body text-body-sm text-text-primary break-words">
                    Backend detail: {data.approval.detail}
                  </p>
                ) : null}
                <div>
                  <a href={hashFor('approval-ledger')} className={LINK_CLASS}>
                    <span>Continue to Approval Ledger</span>
                    <span
                      className="material-symbols-outlined text-[16px]"
                      aria-hidden="true"
                    >
                      arrow_forward
                    </span>
                  </a>
                </div>
              </section>

              <section
                aria-labelledby="setup-approver-heading"
                className="flex flex-col gap-gutter-md border-t border-outline pt-gutter-lg"
              >
                <div className="flex flex-col gap-gutter-xs">
                  <h3
                    id="setup-approver-heading"
                    className="font-headline text-headline-sm text-text-primary"
                  >
                    Set up the first approver
                  </h3>
                  <p className="font-body text-body-sm text-text-secondary">
                    The backend exposes no read of the approver allowlist. This panel cannot show
                    who is currently allowed to approve, how many accounts are on the list, or
                    whether quorum is met. It can submit addApprover for one account at a time,
                    and the backend decides whether the write is authorized.
                  </p>
                </div>

                <div className="flex flex-col gap-gutter-xs">
                  <label
                    htmlFor="setup-account-id"
                    className="font-label text-label-sm text-text-primary"
                  >
                    Approver account ID
                  </label>
                  <input
                    id="setup-account-id"
                    name="accountId"
                    type="text"
                    value={accountId}
                    onChange={(event) => handleAccountChange(event.target.value)}
                    disabled={busy !== null}
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby="setup-account-hint"
                    className={`${INPUT_CLASS} max-w-xl`}
                  />
                  <p id="setup-account-hint" className="font-body text-body-sm text-text-secondary">
                    Prefilled from the Forge context when available; editable. The account ID is an
                    input to the backend, not proof of identity or permission. Requires repository
                    administrator permission; the backend decides.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-gutter-md">
                  <button
                    id="setup-add-approver-button"
                    type="button"
                    onClick={handleAddApprover}
                    disabled={busy !== null || currentAccount === ''}
                    aria-busy={busy === 'adding'}
                    {...(addBlockReason ? { 'aria-describedby': 'setup-add-block-reason' } : {})}
                    className={BUTTON_PRIMARY_CLASS}
                  >
                    {busy === 'adding' ? (
                      <span
                        className="material-symbols-outlined text-[16px] animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      >
                        progress_activity
                      </span>
                    ) : (
                      <span
                        className="material-symbols-outlined text-[16px]"
                        aria-hidden="true"
                      >
                        person_add
                      </span>
                    )}
                    <span>{busy === 'adding' ? 'Adding approver…' : 'Add approver'}</span>
                  </button>
                </div>
                {addBlockReason && (
                  <p id="setup-add-block-reason" className="font-body text-body-sm text-text-secondary">
                    {addBlockReason}
                  </p>
                )}

                {approverOutcome && (
                  <ApproverOutcomeCard
                    outcome={approverOutcome}
                    initializeOffered={initializeOffered}
                    staleInitializeProbe={staleInitializeProbe}
                    busy={busy !== null}
                    onOpenInitialize={handleOpenInitialize}
                  />
                )}
              </section>
            </>
          )}

          {phase === 'mapping' && mappingOutcome && (
            <MappingOutcomeCard outcome={mappingOutcome} />
          )}
          {phase === 'finish' && mappingOutcome && (
            <MappingOutcomeCard outcome={mappingOutcome} />
          )}

          <p className="font-body text-body-sm text-text-secondary border-t border-outline pt-gutter-md">
            Requires a repository administrator; the backend decides whether every write is
            allowed. This panel only bootstraps a mapping and the first approver. It never approves
            or revokes a policy, never asserts an enforcement outcome, and cannot read the
            approver allowlist.
          </p>
        </div>
      </section>

      {initializeAccount !== null && (
        <ConfirmDialog
          open={initDialogOpen && initializeOffered}
          eyebrow="Confirm allowlist initialization"
          title="Initialize the approver list with one account?"
          confirmLabel="Initialize first approver"
          pendingLabel="Initializing approver list…"
          cancelLabel="Cancel"
          tone="simulate"
          pending={busy === 'initializing'}
          onConfirm={handleConfirmInitialize}
          onCancel={handleCancelInitialize}
        >
          <p className="font-body text-body-md text-text-primary">
            addApprover reported <span className="font-mono text-mono-sm">INCOMPLETE</span> at stage{' '}
            <span className="font-mono text-mono-sm">approvers</span>: the approver allowlist is not
            initialized.
          </p>
          <p className="font-body text-body-md text-text-primary">
            Confirming sends initializeApprovers with exactly this one account:{' '}
            <span className="font-mono text-mono-sm break-all">{initializeAccount}</span>.
          </p>
          <p className="font-body text-body-md text-text-primary">
            If another administrator initialized the list after the add attempt, the backend
            replaces the list with this single account. This page cannot read the allowlist to
            check current members.
          </p>
          <p className="font-body text-body-md text-text-secondary">
            The backend remains the authorization boundary. Initializing the allowlist does not
            approve a policy; approval is requested on the Approval Ledger.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
