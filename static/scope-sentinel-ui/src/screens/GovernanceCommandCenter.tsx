/**
 * Governance Command Center — SCOPE-SENTINEL.
 *
 * Only `FORGE_HOSTED` calls resolvers (through useGovernanceData). Every value
 * shown for the hosted mode is read from a resolver response; sample rows are
 * rendered only in LOCAL_DEMO and are labelled as sample. Policy readiness and
 * approval status are separate signals, and enforcement decisions are never
 * inferred because the backend does not expose them.
 */
import { InitialSetupPanel } from '../components/InitialSetupPanel';
import { SentinelCoreWrapper } from '../components/SentinelCoreWrapper';
import { Shell } from '../components/Shell';
import { ModeNotice } from '../components/ModeNotice';
import { TopBar } from '../components/TopBar';
import { VerificationPanel } from '../components/VerificationPanel';
import type { AppMode } from '../bridge';
import {
  TONE_BADGE_CLASSES,
  TONE_DOT_CLASSES,
  approvalSignal,
  mappingFrom,
  policyReadinessLabel,
  repositoryLabel,
  repositoryTitle,
  toneForState,
  type Tone,
} from '../governanceModel';
import { useGovernanceData } from '../useGovernanceData';

type DemoTone = 'approved' | 'blocked' | 'incomplete';

// LOCAL DEMO ONLY — never rendered in FORGE_HOSTED, HOST_UNAVAILABLE or UNKNOWN.
const DEMO_ENFORCEMENT_ROWS: Array<{
  pr: string;
  branch: string;
  jira: string;
  policy: string;
  decision: string;
  tone: DemoTone;
  time: string;
}> = [
  { pr: '#418', branch: 'feat/ledger-idempotency', jira: 'CHG-1847', policy: 'ADR-042', decision: 'PASS', tone: 'approved', time: '14:22 UTC' },
  { pr: '#417', branch: 'fix/retry-backoff', jira: 'CHG-1842', policy: 'ADR-038', decision: 'PASS', tone: 'approved', time: '11:08 UTC' },
  { pr: '#415', branch: 'chore/schema-index', jira: 'CHG-1839', policy: 'ADR-042', decision: 'NOT_PASS', tone: 'blocked', time: 'Dec 15' },
  { pr: '#412', branch: 'feat/wire-clearing', jira: 'CHG-1831', policy: 'ADR-019', decision: 'PASS', tone: 'approved', time: 'Dec 14' },
  { pr: '#409', branch: 'refactor/auth-token', jira: 'CHG-1824', policy: 'ADR-031', decision: 'INCOMPLETE', tone: 'incomplete', time: 'Dec 13' },
];

// LOCAL DEMO ONLY — never rendered in FORGE_HOSTED, HOST_UNAVAILABLE or UNKNOWN.
const DEMO_TRUSTED_APPROVERS = [
  { id: 'approver-role-arch-01', role: 'Architecture Lead' },
  { id: 'approver-role-sec-02', role: 'Security Reviewer' },
];

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

export function GovernanceCommandCenter({ mode }: { mode: AppMode }): JSX.Element {
  const data = useGovernanceData(mode);
  const demo = mode === 'LOCAL_DEMO';
  const hosted = mode === 'FORGE_HOSTED';
  const modeUnavailable = mode === 'HOST_UNAVAILABLE' || mode === 'UNKNOWN';
  const modeValue = mode === 'HOST_UNAVAILABLE' ? 'UNAVAILABLE' : 'FAIL-CLOSED';

  const mapping = mappingFrom(data.config, data.approval);
  const repoSource = data.config ?? data.approval;
  const repoLabel = demo
    ? 'sample-workspace / sample-repository'
    : hosted
      ? repositoryLabel(repoSource)
      : null;
  const repoTitle = demo
    ? 'Sample context — not a real repository'
    : hosted
      ? repositoryTitle(repoSource)
      : undefined;

  const backendInitialLoading = hosted && data.loading && !data.config && !data.approval;
  const backendReadErrorNoData =
    hosted && !data.loading && !data.config && !data.approval && data.error !== null;

  const readinessState = demo
    ? 'READY'
    : hosted
      ? backendInitialLoading
        ? 'LOADING'
        : backendReadErrorNoData
          ? 'ERROR'
          : policyReadinessLabel(data.config, data.verification)
      : modeValue;
  const approvalState = demo
    ? 'APPROVED'
    : hosted
      ? backendInitialLoading
        ? 'LOADING'
        : backendReadErrorNoData
          ? 'ERROR'
          : approvalSignal(data.approval)
      : modeValue;

  const readinessDisplay = demo ? 'READY (SAMPLE)' : readinessState;
  const approvalDisplay = demo ? 'APPROVED (SAMPLE)' : approvalState;
  const readinessTone: Tone = demo
    ? 'approved'
    : modeUnavailable
      ? 'blocked'
      : backendInitialLoading
        ? 'pending'
        : backendReadErrorNoData
          ? 'blocked'
          : toneForState(readinessState);
  const approvalTone: Tone = demo
    ? 'approved'
    : modeUnavailable
      ? 'blocked'
      : backendInitialLoading
        ? 'pending'
        : backendReadErrorNoData
          ? 'blocked'
          : toneForState(approvalState);
  const postureTone: Tone = demo
    ? 'approved'
    : modeUnavailable
      ? 'blocked'
      : backendInitialLoading
        ? 'pending'
        : backendReadErrorNoData
          ? 'blocked'
          : readinessTone === 'blocked' || approvalTone === 'blocked'
            ? 'blocked'
            : readinessTone === 'pending' || approvalTone === 'pending'
              ? 'pending'
              : readinessTone === 'approved' && approvalTone === 'approved'
                ? 'approved'
                : 'incomplete';

  const postureChip = demo
    ? 'READY / APPROVED (SAMPLE)'
    : modeUnavailable
      ? modeValue
      : backendInitialLoading
        ? 'LOADING'
        : backendReadErrorNoData
          ? 'ERROR'
          : `${readinessState} / ${approvalState}`;

  const sourceBadge = demo
    ? 'SAMPLE / SIMULATED'
    : modeUnavailable
      ? mode === 'HOST_UNAVAILABLE'
        ? 'HOST UNAVAILABLE'
        : 'FAIL-CLOSED'
      : backendInitialLoading
        ? 'LOADING'
        : backendReadErrorNoData
          ? 'ERROR'
          : 'LIVE';
  const sourceTone: Tone = demo
    ? 'pending'
    : modeUnavailable
      ? 'blocked'
      : backendInitialLoading
        ? 'pending'
        : backendReadErrorNoData
          ? 'blocked'
          : 'incomplete';

  const hostedContractId =
    data.approval?.policy?.contractId ?? data.config?.policy?.contractId ?? null;
  const contractLabel = demo
    ? 'ADR-042 · rev 4.2 (SAMPLE)'
    : hosted && mapping
      ? hostedContractId ?? mapping.issueKey
      : '—';
  const pageLabel = demo ? 'CONF-884129 (SAMPLE)' : hosted ? mapping?.pageId ?? '—' : '—';
  const issueLabel = demo ? 'CHG-1847 (SAMPLE)' : hosted ? mapping?.issueKey ?? '—' : '—';

  const syncBadge = demo
    ? 'SIMULATED'
    : hosted
      ? data.loading
        ? 'LOADING'
        : data.error
          ? 'ERROR'
          : data.lastSyncAt
            ? 'LIVE'
            : 'UNAVAILABLE'
      : modeUnavailable
        ? modeValue
        : '—';
  const syncTone: Tone = demo
    ? 'pending'
    : hosted
      ? data.loading
        ? 'pending'
        : data.error
          ? 'blocked'
          : 'incomplete'
      : 'blocked';
  const lastSyncText = demo
    ? '2026-12-16 14:22 UTC (sample)'
    : hosted
      ? data.loading && !data.lastSyncAt
        ? 'Reading backend state…'
        : data.lastSyncAt
          ? `${formatTimestamp(data.lastSyncAt)}${data.error ? ' (last attempt)' : ''}`
          : data.error
            ? 'No successful read'
            : '—'
      : '—';

  const toolsDisabledReason = demo
    ? 'Refresh and Run Verification require a Forge-hosted backend session; LOCAL_DEMO uses sample data only.'
    : mode === 'HOST_UNAVAILABLE'
      ? 'Forge hosting context is unavailable; backend tools are disabled.'
      : 'Runtime mode is unknown; backend tools fail closed.';

  const liveMessage = hosted
    ? data.loading
      ? 'Loading backend governance state.'
      : data.refreshing
        ? 'Refreshing backend governance state.'
        : data.error
          ? `Backend read issue: ${data.error}`
          : data.lastSyncAt
            ? `Backend governance state updated at ${formatTimestamp(data.lastSyncAt)}.`
            : ''
    : '';

  const handleRefresh = (): void => {
    void data.refresh();
  };
  const handleVerify = (): void => {
    void data.verify();
  };

  const reapprovalBadge = demo
    ? 'SAMPLE'
    : hosted
      ? 'NOT EXPOSED'
      : mode === 'HOST_UNAVAILABLE'
        ? 'UNAVAILABLE'
        : 'FAIL-CLOSED';
  const trustedBadge = demo
    ? 'SAMPLE ROLES'
    : hosted
      ? 'NOT EXPOSED'
      : mode === 'HOST_UNAVAILABLE'
        ? 'UNAVAILABLE'
        : 'FAIL-CLOSED';
  const sideBadgeToneClass = demo
    ? 'text-pending'
    : hosted
      ? 'text-text-secondary'
      : 'text-blocked';

  return (
    <Shell activeSection="command-center" mode={mode}>
      <TopBar
        title="Governance Command Center"
        mode={mode}
        loading={data.loading}
        refreshing={data.refreshing}
        verifying={data.verifying}
        busy={data.loading || data.refreshing || data.verifying}
        {...(repoLabel !== null ? { repoLabel } : {})}
        {...(repoTitle ? { repoTitle } : {})}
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
            This preview uses sample governance values and never calls the backend resolver. Enforcement
            activity, approvers and timestamps shown below are illustrative, not live.
          </ModeNotice>
        )}
        {mode === 'HOST_UNAVAILABLE' && (
          <ModeNotice tone="blocked" role="alert" title="HOSTING CONTEXT UNAVAILABLE">
            Forge hosting context could not be established. No configuration, approval status or
            enforcement data is loaded; sample data is not substituted and backend tools are disabled.
          </ModeNotice>
        )}
        {mode === 'UNKNOWN' && (
          <ModeNotice tone="blocked" role="alert" title="RUNTIME MODE UNKNOWN · FAIL-CLOSED">
            The runtime mode could not be determined. No backend reads are attempted and no sample data
            is shown; privileged UI actions fail closed.
          </ModeNotice>
        )}
        {backendInitialLoading && (
          <ModeNotice tone="pending" title="LOADING BACKEND STATE">
            Reading configuration and approval status from the existing resolvers…
          </ModeNotice>
        )}
        {backendReadErrorNoData && (
          <ModeNotice tone="blocked" role="alert" title="BACKEND READ FAILED">
            {data.error} No sample values are substituted.
          </ModeNotice>
        )}
        {hosted && data.error && !backendReadErrorNoData && (
          <ModeNotice tone="blocked" role="alert" title="BACKEND READ FAILED">
            {data.error} Values shown below are from the last successful read and may be stale; use
            Refresh to try again.
          </ModeNotice>
        )}

        <VerificationPanel verification={data.verification} />

        <InitialSetupPanel mode={mode} data={data} />

        {/* HERO: Sentinel Governance Engine + Compact Info Panel */}
        <section
          aria-label="Sentinel Governance Engine and Active Posture"
          className="grid grid-cols-1 xl:grid-cols-12 gap-gutter-lg items-stretch"
        >
          {/* Left: 3D Sentinel Core (8 cols on xl) */}
          <div className="xl:col-span-8 bg-surface border border-outline rounded surface-machined overflow-hidden flex flex-col">
            <div className="px-gutter-lg py-gutter-md border-b border-outline flex flex-wrap items-center justify-between gap-gutter-sm bg-surface-elevated">
              <div className="flex items-center gap-gutter-md">
                <span className="font-label text-label-sm text-signal-cyan uppercase tracking-widest">
                  THE SENTINEL GOVERNANCE ENGINE
                </span>
                <span className="font-mono text-mono-xs text-text-secondary">DETERMINISTIC TOPOLOGY</span>
              </div>
              <div className="flex items-center gap-gutter-sm">
                <span
                  className={`font-mono text-mono-xs px-gutter-xs py-0.5 rounded-xs border ${TONE_BADGE_CLASSES[sourceTone]}`}
                >
                  {sourceBadge}
                </span>
                <span
                  className={`inline-flex items-center gap-gutter-sm px-gutter-sm py-gutter-xs rounded-xs border ${TONE_BADGE_CLASSES[postureTone]}`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${TONE_DOT_CLASSES[postureTone]}`} aria-hidden="true" />
                  <span className="font-mono text-mono-xs uppercase tracking-wider">{postureChip}</span>
                </span>
              </div>
            </div>

            <SentinelCoreWrapper />
          </div>

          {/* Right: Compact governance information panel (4 cols on xl) */}
          <div className="xl:col-span-4 bg-surface border border-outline rounded surface-machined flex flex-col justify-between">
            <div className="p-gutter-xl flex flex-col gap-gutter-lg">
              <div className="flex items-start justify-between border-b border-outline pb-gutter-md gap-gutter-sm">
                <div>
                  <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
                    Governance Posture
                  </span>
                  <h2 className="font-headline text-headline-md text-text-primary mt-1">
                    Active Verification State
                  </h2>
                </div>
                <span
                  className={`font-mono text-mono-xs px-gutter-xs py-0.5 rounded-xs border shrink-0 ${TONE_BADGE_CLASSES[sourceTone]}`}
                >
                  {demo
                    ? 'SAMPLE'
                    : modeUnavailable
                      ? modeValue
                      : backendInitialLoading
                        ? 'LOADING'
                        : backendReadErrorNoData
                          ? 'ERROR'
                          : 'LIVE'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-gutter-md">
                <div className="bg-surface-elevated border border-outline rounded-sm p-gutter-md flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
                    Policy Readiness
                  </span>
                  <div className="flex items-center gap-gutter-sm mt-1">
                    <span
                      className={`w-2 h-2 rounded-full ${TONE_DOT_CLASSES[readinessTone]}`}
                      aria-hidden="true"
                    />
                    <span className="font-mono text-mono-md break-words">{readinessDisplay}</span>
                  </div>
                </div>
                <div className="bg-surface-elevated border border-outline rounded-sm p-gutter-md flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
                    Approval Verification
                  </span>
                  <div className="flex items-center gap-gutter-sm mt-1">
                    <span
                      className={`w-2 h-2 rounded-full ${TONE_DOT_CLASSES[approvalTone]}`}
                      aria-hidden="true"
                    />
                    <span className="font-mono text-mono-md break-words">{approvalDisplay}</span>
                  </div>
                </div>
              </div>
              <p className="font-body text-body-sm text-text-secondary -mt-gutter-sm">
                Policy readiness comes from getConfiguration / validateConfiguration. Approval status is
                re-verified by getApprovalStatus on every call. Neither is an enforcement or merge
                decision.
              </p>

              <dl className="divide-y divide-outline border-t border-b border-outline">
                <div className="py-gutter-md flex items-baseline justify-between gap-gutter-lg">
                  <dt className="font-label text-label-md text-text-secondary">Active Policy</dt>
                  <dd className="font-mono text-mono-sm text-text-primary text-right break-all">
                    {contractLabel}
                  </dd>
                </div>
                <div className="py-gutter-md flex items-baseline justify-between gap-gutter-lg">
                  <dt className="font-label text-label-md text-text-secondary">Confluence Identity</dt>
                  <dd className="font-mono text-mono-sm text-primary text-right break-all">{pageLabel}</dd>
                </div>
                <div className="py-gutter-md flex items-baseline justify-between gap-gutter-lg">
                  <dt className="font-label text-label-md text-text-secondary">Jira Contract</dt>
                  <dd className="font-mono text-mono-sm text-signal-cyan text-right break-all">
                    {issueLabel}
                  </dd>
                </div>
                <div className="py-gutter-md flex items-baseline justify-between gap-gutter-lg">
                  <dt className="font-label text-label-md text-text-secondary">Approval Status</dt>
                  <dd className="font-body text-body-sm text-text-primary text-right">
                    {demo ? 'Simulated in Ledger (SAMPLE)' : approvalDisplay}
                  </dd>
                </div>
                <div className="py-gutter-md flex items-baseline justify-between gap-gutter-lg">
                  <dt className="font-label text-label-md text-text-secondary">Enforcement Decision</dt>
                  <dd className="font-mono text-mono-sm text-text-secondary text-right">
                    Unavailable — not exposed by backend resolver
                  </dd>
                </div>
              </dl>
            </div>

            <div className="px-gutter-xl py-gutter-md bg-surface-elevated border-t border-outline flex items-center justify-between gap-gutter-sm">
              <span className="font-body text-body-sm text-text-secondary">
                {demo
                  ? 'Simulated prototype evaluation — no backend calls.'
                  : modeUnavailable
                    ? mode === 'HOST_UNAVAILABLE'
                      ? 'Hosting context unavailable.'
                      : 'Runtime unknown — fail-closed.'
                    : backendInitialLoading
                      ? 'Loading backend state…'
                      : data.error
                        ? 'Backend read failed — values may be stale.'
                        : 'Values shown are from existing resolver responses.'}
              </span>
              <a
                href="#/approval-ledger"
                className="font-label text-label-md text-signal-cyan hover:underline whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan rounded-xs"
              >
                Open Approval Ledger →
              </a>
            </div>
          </div>
        </section>

        {/* LOWER: Enforcement Activity + Governance Ledger */}
        <section
          aria-label="Enforcement Activity and Governance Ledger"
          className="grid grid-cols-1 xl:grid-cols-12 gap-gutter-lg items-start"
        >
          {/* Left: Enforcement Activity */}
          {demo ? (
            <div className="xl:col-span-8 bg-surface border border-outline rounded surface-machined overflow-hidden">
              <div className="px-gutter-lg py-gutter-md border-b border-outline flex flex-wrap items-center justify-between gap-gutter-sm bg-surface-elevated">
                <div className="flex items-center gap-gutter-md">
                  <h2 className="font-headline text-headline-md text-text-primary">
                    Recent Enforcement Activity
                  </h2>
                  <span
                    className={`font-mono text-mono-xs px-gutter-xs py-0.5 rounded-xs border ${TONE_BADGE_CLASSES.pending}`}
                  >
                    SAMPLE / SIMULATED
                  </span>
                </div>
                <span className="font-mono text-mono-xs text-text-secondary">
                  Illustrative rows — not backend records
                </span>
              </div>

              <div className="w-full overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <caption className="sr-only">
                    Sample enforcement activity. Illustrative rows, not backend records.
                  </caption>
                  <thead>
                    <tr className="border-b border-outline bg-surface-elevated">
                      <th scope="col" className="px-gutter-lg py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider whitespace-nowrap">
                        Pull Request
                      </th>
                      <th scope="col" className="px-gutter-md py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider whitespace-nowrap">
                        Jira Contract
                      </th>
                      <th scope="col" className="px-gutter-md py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider whitespace-nowrap">
                        Policy
                      </th>
                      <th scope="col" className="px-gutter-md py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider whitespace-nowrap">
                        Simulated Decision
                      </th>
                      <th scope="col" className="px-gutter-lg py-gutter-md font-label text-label-sm text-text-secondary uppercase tracking-wider text-right whitespace-nowrap">
                        Time
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-outline">
                    {DEMO_ENFORCEMENT_ROWS.map((row) => (
                      <tr key={row.pr}>
                        <td className="px-gutter-lg py-gutter-md whitespace-nowrap">
                          <div className="flex flex-col gap-0.5">
                            <span className="font-mono text-mono-md text-text-primary tabular-nums">
                              {row.pr}
                            </span>
                            <span className="font-mono text-mono-xs text-text-secondary">{row.branch}</span>
                          </div>
                        </td>
                        <td className="px-gutter-md py-gutter-md whitespace-nowrap">
                          <span className="font-mono text-mono-sm text-signal-cyan">{row.jira}</span>
                        </td>
                        <td className="px-gutter-md py-gutter-md whitespace-nowrap">
                          <span className="font-mono text-mono-sm text-primary">{row.policy}</span>
                        </td>
                        <td className="px-gutter-md py-gutter-md whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-gutter-xs px-gutter-sm py-0.5 rounded-xs border ${TONE_BADGE_CLASSES[row.tone]}`}
                          >
                            <span
                              className={`w-1.5 h-1.5 rounded-full ${TONE_DOT_CLASSES[row.tone]}`}
                              aria-hidden="true"
                            />
                            <span className="font-mono text-mono-xs">{row.decision}</span>
                          </span>
                        </td>
                        <td className="px-gutter-lg py-gutter-md text-right whitespace-nowrap">
                          <span className="font-mono text-mono-xs text-text-secondary tabular-nums">
                            {row.time}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="xl:col-span-8 bg-surface border border-outline rounded surface-machined p-gutter-lg flex flex-col gap-gutter-sm">
              <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
                <h2 className="font-headline text-headline-md text-text-primary">
                  Recent Enforcement Activity
                </h2>
                <span
                  className={`font-mono text-mono-xs px-gutter-xs py-0.5 rounded-xs border ${
                    mode === 'FORGE_HOSTED'
                      ? 'text-text-secondary bg-surface border-outline'
                      : TONE_BADGE_CLASSES.blocked
                  }`}
                >
                  {mode === 'FORGE_HOSTED' ? 'NOT EXPOSED' : modeValue}
                </span>
              </div>
              <p className="font-body text-body-sm text-text-secondary">
                {mode === 'FORGE_HOSTED'
                  ? 'Enforcement activity is not exposed by the current backend resolver. No live or sample enforcement events are shown, and no merge decision is inferred from approval state.'
                  : mode === 'HOST_UNAVAILABLE'
                    ? 'Enforcement activity is unavailable — Forge hosting context is missing.'
                    : 'Enforcement activity is unavailable — runtime mode unknown (fail-closed).'}
              </p>
              <p className="font-mono text-mono-xs text-text-secondary">
                Enforcement decision: Unavailable — not exposed by backend resolver.
              </p>
            </div>
          )}

          {/* Right: Policy Reapproval, Trusted Approvers, Ledger State, Actions */}
          <div className="xl:col-span-4 bg-surface border border-outline rounded surface-machined divide-y divide-outline">
            <div className="p-gutter-lg flex flex-col gap-gutter-sm">
              <div className="flex items-center justify-between gap-gutter-sm">
                <h3 className="font-headline text-headline-sm text-text-primary">
                  Policy Changes Requiring Reapproval
                </h3>
                <span className={`font-mono text-mono-xs ${sideBadgeToneClass} shrink-0`}>
                  {reapprovalBadge}
                </span>
              </div>
              <p className="font-body text-body-sm text-text-secondary">
                {demo
                  ? 'No sample ADR modifications are pending in this demo.'
                  : hosted
                    ? 'Policy reapproval data is not exposed by the current backend resolver.'
                    : mode === 'HOST_UNAVAILABLE'
                      ? 'Policy reapproval data is unavailable — Forge hosting context is missing.'
                      : 'Policy reapproval data is unavailable — runtime mode unknown (fail-closed).'}
              </p>
            </div>

            <div className="p-gutter-lg flex flex-col gap-gutter-md">
              <div className="flex items-center justify-between gap-gutter-sm">
                <h3 className="font-headline text-headline-sm text-text-primary">Trusted Approvers</h3>
                <span className={`font-mono text-mono-xs ${sideBadgeToneClass} shrink-0`}>
                  {trustedBadge}
                </span>
              </div>
              {demo ? (
                <ul className="flex flex-col gap-gutter-sm">
                  {DEMO_TRUSTED_APPROVERS.map((approver) => (
                    <li
                      key={approver.id}
                      className="flex items-center justify-between py-gutter-xs border-b border-outline"
                    >
                      <span className="font-mono text-mono-sm text-text-primary">{approver.id}</span>
                      <span className="font-mono text-mono-xs text-text-secondary">
                        {approver.role} · SAMPLE
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="font-mono text-mono-xs text-text-secondary p-gutter-lg">
                  {hosted
                    ? 'Trusted approvers are not exposed by the current backend resolver. Authorization is enforced server-side on privileged actions.'
                    : mode === 'HOST_UNAVAILABLE'
                      ? 'Trusted approvers are unavailable — Forge hosting context is missing.'
                      : 'Trusted approvers are unavailable — runtime mode unknown (fail-closed).'}
                </p>
              )}
            </div>

            <div className="p-gutter-lg flex flex-col gap-gutter-sm">
              <div className="flex items-center justify-between gap-gutter-sm">
                <h3 className="font-headline text-headline-sm text-text-primary">Current Ledger State</h3>
                <span
                  className={`font-mono text-mono-xs px-gutter-xs py-0.5 rounded-xs border shrink-0 ${TONE_BADGE_CLASSES[syncTone]}`}
                >
                  {syncBadge}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="font-body text-body-sm text-text-secondary">
                  {demo ? 'Sample timestamp' : 'Last backend read'}
                </span>
                <span className="font-mono text-mono-xs text-text-primary tabular-nums text-right break-all">
                  {lastSyncText}
                </span>
              </div>
              <p className="font-body text-body-sm text-text-secondary">
                {modeUnavailable
                  ? 'No backend read occurs in this mode.'
                  : demo
                    ? 'Sample timestamp only; no backend read occurred.'
                    : data.error
                      ? 'The latest read failed; use Refresh to try again.'
                      : 'Timestamp of the most recent completed backend read attempt.'}
              </p>
            </div>

            <div className="p-gutter-lg flex flex-wrap items-center gap-gutter-sm bg-surface-elevated">
              <a
                href="#/approval-ledger"
                className="flex-1 inline-flex items-center justify-center gap-gutter-sm px-gutter-md py-gutter-sm rounded-sm bg-primary text-on-primary font-label text-label-lg transition-colors duration-state-change ease-state-change hover:bg-on-primary-container focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan"
              >
                Open Approval Ledger
              </a>
              <a
                href="#/unavailable/policies-adrs"
                className="flex-1 inline-flex items-center justify-center gap-gutter-sm px-gutter-md py-gutter-sm rounded-sm bg-surface text-text-primary border border-outline-bright font-label text-label-lg transition-colors duration-state-change ease-state-change hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan"
              >
                Review Policies (not yet available)
              </a>
            </div>
          </div>
        </section>
      </main>
    </Shell>
  );
}
