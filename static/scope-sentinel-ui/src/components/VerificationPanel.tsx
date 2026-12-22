/**
 * Shared rendering of the Run Verification outcome.
 *
 * The panel shows exactly what validateConfiguration returned (or the error /
 * skip reason). It never upgrades a state to an enforcement or merge decision.
 */
import {
  TONE_BADGE_CLASSES,
  TONE_DOT_CLASSES,
  toneForState,
} from '../governanceModel';
import type { Verification } from '../useGovernanceData';

export interface VerificationPanelProps {
  verification: Verification;
}

function formatRunTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function VerificationPanel({ verification }: VerificationPanelProps): JSX.Element {
  // The live regions are always mounted so the first result is announced too:
  // inserting a brand-new role=status node is unreliable in Safari/VoiceOver.
  const errorAnnouncement =
    verification.phase === 'error'
      ? `Verification request failed. ${verification.message} No verification result was produced.`
      : '';
  const statusAnnouncement =
    verification.phase === 'running'
      ? 'Running verification. Re-reading the saved configuration, then invoking validateConfiguration. No result is shown until it returns.'
      : verification.phase === 'skipped'
        ? `Verification not run. ${verification.message}`
        : verification.phase === 'result'
          ? `Verification result: ${verification.readiness.state}. ${
              verification.readiness.detail ||
              'The backend returned this state without an additional detail message.'
            }`
          : '';
  const liveRegions = (
    <>
      <div className="sr-only" role="alert" aria-atomic="true">
        {errorAnnouncement}
      </div>
      <div className="sr-only" role="status" aria-atomic="true">
        {statusAnnouncement}
      </div>
    </>
  );

  if (verification.phase === 'idle') return liveRegions;

  if (verification.phase === 'running') {
    return (
      <>
        {liveRegions}
      <section
        aria-label="Verification result"
        className="bg-surface border border-outline rounded surface-machined px-gutter-lg py-gutter-md flex items-center gap-gutter-md"
      >
        <span
          className="material-symbols-outlined text-[20px] text-signal-cyan animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        >
          progress_activity
        </span>
        <div className="min-w-0">
          <h2 className="font-headline text-headline-sm text-text-primary">Running verification…</h2>
          <p className="font-body text-body-sm text-text-secondary mt-1">
            Re-reading the saved configuration, then invoking the non-mutating
            validateConfiguration resolver. No result is shown until it returns.
          </p>
        </div>
      </section>
      </>
    );
  }

  if (verification.phase === 'error') {
    return (
      <>
        {liveRegions}
      <section
        aria-label="Verification result"
        className="bg-blocked-container border border-blocked rounded surface-machined px-gutter-lg py-gutter-md flex flex-col gap-gutter-xs"
      >
        <h2 className="font-headline text-headline-sm text-on-blocked-container">
          Verification request failed
        </h2>
        <p className="font-body text-body-sm text-text-primary break-words">
          {verification.message}
        </p>
        <p className="font-body text-body-sm text-text-secondary">
          No verification result was produced. The policy is not assumed to have passed.
        </p>
      </section>
      </>
    );
  }

  if (verification.phase === 'skipped') {
    return (
      <>
        {liveRegions}
      <section
        aria-label="Verification result"
        className="bg-incomplete-container border border-incomplete rounded surface-machined px-gutter-lg py-gutter-md flex flex-col gap-gutter-xs"
      >
        <h2 className="font-headline text-headline-sm text-on-incomplete-container">
          Verification not run
        </h2>
        <p className="font-body text-body-sm text-text-primary">{verification.message}</p>
      </section>
      </>
    );
  }

  const { readiness, target, at } = verification;
  const tone = toneForState(readiness.state);
  const policy = readiness.policy;

  return (
    <>
      {liveRegions}
    <section
      aria-label="Verification result"
      className="bg-surface border border-outline rounded surface-machined overflow-hidden"
    >
      <div className="px-gutter-lg py-gutter-md bg-surface-elevated border-b border-outline flex flex-wrap items-center justify-between gap-gutter-sm">
        <div className="flex items-center gap-gutter-sm">
          <span className="font-label text-label-sm text-signal-cyan uppercase tracking-widest">
            Verification Result
          </span>
          <span className="font-mono text-mono-xs text-text-secondary">
            validateConfiguration
          </span>
        </div>
        <span
          className={`inline-flex items-center gap-gutter-xs px-gutter-sm py-0.5 rounded-xs border font-mono text-mono-xs uppercase tracking-wider ${TONE_BADGE_CLASSES[tone]}`}
        >
          <span className={`w-1.5 h-1.5 rounded-full ${TONE_DOT_CLASSES[tone]}`} aria-hidden="true" />
          {readiness.state}
        </span>
      </div>

      <div className="p-gutter-lg flex flex-col gap-gutter-md">
        <p className="font-body text-body-md text-text-primary">
          {readiness.detail || 'The backend returned this state without an additional detail message.'}
        </p>

        <dl className="grid grid-cols-1 md:grid-cols-2 gap-x-gutter-xl gap-y-gutter-sm font-body text-body-sm">
          <div className="flex items-baseline justify-between gap-gutter-md border-b border-outline py-gutter-xs">
            <dt className="text-text-secondary">Verification target</dt>
            <dd className="font-mono text-mono-sm text-text-primary text-right break-all">
              issue {target.issueKey} · page {target.pageId}
            </dd>
          </div>
          {readiness.stage && (
            <div className="flex items-baseline justify-between gap-gutter-md border-b border-outline py-gutter-xs">
              <dt className="text-text-secondary">Backend stage</dt>
              <dd className="font-mono text-mono-sm text-text-primary text-right">
                {readiness.stage}
              </dd>
            </div>
          )}
          {policy?.contractId && (
            <div className="flex items-baseline justify-between gap-gutter-md border-b border-outline py-gutter-xs">
              <dt className="text-text-secondary">Policy contract</dt>
              <dd className="font-mono text-mono-sm text-text-primary text-right break-all">
                {policy.contractId}
              </dd>
            </div>
          )}
          {typeof policy?.pageVersion === 'number' && (
            <div className="flex items-baseline justify-between gap-gutter-md border-b border-outline py-gutter-xs">
              <dt className="text-text-secondary">Confluence page version</dt>
              <dd className="font-mono text-mono-sm text-text-primary text-right">
                {policy.pageVersion}
              </dd>
            </div>
          )}
          {typeof policy?.ruleCount === 'number' && (
            <div className="flex items-baseline justify-between gap-gutter-md border-b border-outline py-gutter-xs">
              <dt className="text-text-secondary">Rule count</dt>
              <dd className="font-mono text-mono-sm text-text-primary text-right">
                {policy.ruleCount}
                {typeof policy.tierACount === 'number' || typeof policy.tierBCount === 'number' ? (
                  <span className="text-text-secondary">
                    {' '}
                    (Tier A {policy.tierACount ?? '—'} · Tier B {policy.tierBCount ?? '—'})
                  </span>
                ) : null}
              </dd>
            </div>
          )}
          {policy?.expiresAt && (
            <div className="flex items-baseline justify-between gap-gutter-md border-b border-outline py-gutter-xs">
              <dt className="text-text-secondary">Policy expiry (backend)</dt>
              <dd className="font-mono text-mono-sm text-text-primary text-right break-all">
                {policy.expiresAt}
              </dd>
            </div>
          )}
          {policy?.approvalStatus && (
            <div className="flex items-baseline justify-between gap-gutter-md border-b border-outline py-gutter-xs">
              <dt className="text-text-secondary">Approval status (backend)</dt>
              <dd className="font-mono text-mono-sm text-text-primary text-right">
                {policy.approvalStatus.status}
              </dd>
            </div>
          )}
        </dl>

        <div className="flex flex-col gap-gutter-xs border-t border-outline pt-gutter-md">
          <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
            Verification boundary
          </span>
          <p className="font-body text-body-sm text-text-secondary">
            This is the backend&apos;s non-mutating validation result. It is not an
            enforcement or merge decision, and it does not change approval state.
            {at ? ` Result received at ${formatRunTime(at)}.` : ''}
          </p>
        </div>
      </div>
    </section>
    </>
  );
}
