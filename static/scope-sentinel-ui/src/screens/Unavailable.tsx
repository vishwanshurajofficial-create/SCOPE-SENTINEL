/**
 * Unavailable section screen — SCOPE-SENTINEL.
 *
 * Honest empty state for navigation destinations that are reachable but have no
 * screen or resolver surface in this Custom UI yet. It never invokes the
 * backend, never shows sample records, and never invents a fact: each section
 * states what is missing and what the backend actually exposes.
 *
 * TopBar owns the page <h1> (id="page-title"); this screen's content heading is
 * an <h2> so the page keeps a single top-level heading.
 */
import { Shell } from '../components/Shell';
import { TopBar } from '../components/TopBar';
import type { RuntimeMode } from '../modeMeta';
import {
  SECTION_LABELS,
  hashFor,
  type UnavailableSection,
} from '../routing';

interface UnavailableProps {
  mode: RuntimeMode;
  section: UnavailableSection;
}

interface UnavailableCopy {
  /** One-line statement of what is missing. */
  summary: string;
  /** Missing screen and/or workflow. */
  missing: string;
  /** What the backend exposes and what this section does with it. */
  backend: string;
  /** What is (not) displayed. */
  shown: string;
}

const UNAVAILABLE_COPY: Record<UnavailableSection, UnavailableCopy> = {
  'repository-governance': {
    summary:
      'Repository governance has no ongoing mapping-management screen in this Custom UI. Initial mapping setup is available in Overview; this section cannot view or change a saved mapping.',
    missing:
      'No management screen, mapping editor, or reconfiguration workflow exists here. This section cannot display or change a saved repository mapping.',
    backend:
      "The resolvers getConfiguration, validateConfiguration, and saveConfiguration exist on the backend. Overview's Initial setup panel calls validate and save for initial setup; this section exposes none of them.",
    shown: 'No repository mapping, configuration value, or sample record is shown here.',
  },
  'policies-adrs': {
    summary:
      'Policies & ADRs has no policy-review screen in this build, and no resolver exposes policy documents or ADR content to this surface.',
    missing:
      'No policy-review screen is available. This section cannot display policy documents, policy rules, or ADR content.',
    backend:
      'No resolver operation exposes policy documents or ADR content to the settings surface.',
    shown: 'No policy text, rule list, ADR content, or sample record is shown here.',
  },
  approvers: {
    summary:
      'Approvers has no approver-management screen in this build, and this UI cannot read the current allowlist. Initial approver bootstrap is available in Overview.',
    missing:
      'No approver-management screen exists, and no resolver returns the current allowlist to this UI. This section cannot list, add, or remove approvers. Initial approver setup in Overview can add an account, or initialize an absent list, but cannot show who is on the list.',
    backend:
      "The backend has initializeApprovers, addApprover, and removeApprover mutations, but no resolver returns the current allowlist. Overview's Initial setup panel calls addApprover, and initializeApprovers only after addApprover reports that no list exists; removeApprover remains unused.",
    shown: 'No approver accounts or sample allowlist entries are shown here.',
  },
  'pull-requests': {
    summary:
      'Pull Requests has no merge-check view in this build. Merge-check decisions are not exposed to this settings surface.',
    missing:
      'There is no pull-request list, detail, or decision view. This section cannot show PR data or merge-check outcomes.',
    backend:
      'The backend remains the enforcement authority for merge checks. This UI cannot read or display pull-request data or merge decisions.',
    shown: 'No pull-request data, merge-check decisions, or sample records are shown here.',
  },
  'evidence-audit': {
    summary:
      'Evidence & Audit has no audit-log screen in this build. Only current approval status is exposed, and no event-history or audit-log operation exists.',
    missing:
      'Only current approval status is exposed, via getApprovalStatus. There is no event-history or audit-log operation, so this section cannot list historical approval events or evidence.',
    backend:
      'In FORGE_HOSTED, the Approval Ledger Evidence Inspector shows only the current backend-attested approval record. That record is not an event history or an audit log.',
    shown: 'No event history, audit log, or sample records are shown here.',
  },
};

const LINK_CLASS =
  'inline-flex items-center justify-center gap-gutter-sm px-gutter-md py-gutter-sm rounded-sm bg-surface-elevated text-text-primary border border-outline-bright font-label text-label-lg transition-colors duration-state-change ease-state-change hover:border-signal-cyan focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan';

const CARD_CLASS =
  'bg-surface border border-outline rounded p-gutter-lg flex flex-col gap-gutter-sm surface-machined';

export function Unavailable({ mode, section }: UnavailableProps): JSX.Element {
  const label = SECTION_LABELS[section];
  const copy = UNAVAILABLE_COPY[section];

  return (
    <Shell activeSection={section} mode={mode}>
      <TopBar
        title={label}
        mode={mode}
        repoLabel={null}
        disabledReason="This section has no backend operation to refresh or verify."
      />

      <main
        id="main-content"
        tabIndex={-1}
        className="flex-1 p-gutter-xl flex flex-col gap-gutter-xl max-w-[1440px] w-full focus:outline-none"
      >
        {/* Empty state header — TopBar already renders the only h1. */}
        <section
          aria-labelledby="unavailable-state-heading"
          className="flex flex-wrap items-start justify-between gap-gutter-lg border-b border-outline pb-gutter-lg"
        >
          <div className="flex flex-col gap-gutter-sm min-w-0 max-w-3xl">
            <div className="flex flex-wrap items-center gap-gutter-md">
              <span className="font-label text-label-sm text-signal-cyan uppercase tracking-widest">
                {label}
              </span>
              <span className="font-mono text-mono-xs px-gutter-xs py-0.5 rounded-xs border text-pending bg-pending-container border-pending">
                NOT AVAILABLE YET
              </span>
            </div>
            <h2
              id="unavailable-state-heading"
              className="font-headline text-headline-lg text-text-primary"
            >
              Not available yet
            </h2>
            <p className="font-body text-body-md text-text-secondary">{copy.summary}</p>
          </div>
          <div
            className="hidden sm:flex items-center justify-center w-12 h-12 shrink-0 rounded bg-surface border border-outline text-pending"
            aria-hidden="true"
          >
            <span className="material-symbols-outlined text-[24px]">construction</span>
          </div>
        </section>

        {/* Section-specific explanation */}
        <section
          aria-label="Why this section is unavailable"
          className="grid grid-cols-1 lg:grid-cols-3 gap-gutter-lg"
        >
          <article className={CARD_CLASS}>
            <div className="flex items-center gap-gutter-sm">
              <span
                className="material-symbols-outlined text-[18px] text-signal-cyan"
                aria-hidden="true"
              >
                layers_clear
              </span>
              <h3 className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
                Missing screen or API
              </h3>
            </div>
            <p className="font-body text-body-sm text-text-secondary">{copy.missing}</p>
          </article>

          <article className={CARD_CLASS}>
            <div className="flex items-center gap-gutter-sm">
              <span
                className="material-symbols-outlined text-[18px] text-signal-cyan"
                aria-hidden="true"
              >
                dns
              </span>
              <h3 className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
                Backend status
              </h3>
            </div>
            <p className="font-body text-body-sm text-text-secondary">{copy.backend}</p>
          </article>

          <article className={CARD_CLASS}>
            <div className="flex items-center gap-gutter-sm">
              <span
                className="material-symbols-outlined text-[18px] text-signal-cyan"
                aria-hidden="true"
              >
                visibility_off
              </span>
              <h3 className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
                What is shown here
              </h3>
            </div>
            <p className="font-body text-body-sm text-text-secondary">{copy.shown}</p>
          </article>
        </section>

        {/* Honest note + paths back to the supported screens */}
        <section
          aria-labelledby="unavailable-next-heading"
          className="bg-surface-elevated border border-outline-bright rounded p-gutter-lg surface-machined flex flex-col gap-gutter-md"
        >
          <div className="flex flex-col gap-gutter-xs">
            <h2
              id="unavailable-next-heading"
              className="font-headline text-headline-sm text-text-primary"
            >
              Where to go next
            </h2>
            <p className="font-body text-body-sm text-text-secondary max-w-3xl">
              This page makes no backend calls and shows no sample records in any mode. The
              supported sections in this build are Overview and the Approval Ledger.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-gutter-sm">
            <a href={hashFor('command-center')} className={LINK_CLASS}>
              <span
                className="material-symbols-outlined text-[16px] text-signal-cyan"
                aria-hidden="true"
              >
                radar
              </span>
              <span>Overview</span>
            </a>
            <a href={hashFor('approval-ledger')} className={LINK_CLASS}>
              <span
                className="material-symbols-outlined text-[16px] text-signal-cyan"
                aria-hidden="true"
              >
                receipt_long
              </span>
              <span>Approval Ledger</span>
            </a>
          </div>
        </section>
      </main>
    </Shell>
  );
}
