/**
 * Top utility bar — shared across supported and unavailable screens.
 *
 * Refresh and Run Verification are wired only when the screen passes handlers
 * (FORGE_HOSTED only). Otherwise they are disabled with a stated reason; they
 * never render as if they could act.
 */
import { useEffect, useRef } from 'react';
import { MODE_META, type RuntimeMode } from '../modeMeta';

export interface TopBarProps {
  title: string;
  repoLabel?: string | null;
  repoTitle?: string;
  mode: RuntimeMode;
  onRefresh?: () => void;
  onVerify?: () => void;
  /** True while the initial Forge read is loading (Refresh acts as loading too). */
  loading?: boolean;
  refreshing?: boolean;
  verifying?: boolean;
  /** Any request in flight, including privileged actions; disables both tools. */
  busy?: boolean;
  /** Why both tools are unavailable (e.g. non-hosted mode or unavailable section). */
  disabledReason?: string;
}

export function TopBar({
  title,
  repoLabel,
  repoTitle,
  mode,
  onRefresh,
  onVerify,
  loading = false,
  refreshing = false,
  verifying = false,
  busy = false,
  disabledReason,
}: TopBarProps): JSX.Element {
  const meta = MODE_META[mode];
  const actionsBusy = busy || loading || refreshing || verifying;
  // shortcut: buttons stay natively disabled (skipped by Tab); the reason is in sr-only text/title, not reachable by focused keyboard users.
  const refreshDisabled = !onRefresh || actionsBusy;
  const verifyDisabled = !onVerify || actionsBusy;
  const busyReason = actionsBusy ? 'A backend request is in progress.' : undefined;
  const actionNote = disabledReason ?? busyReason;
  const noteId = 'topbar-action-note';
  const showNote = actionNote && (refreshDisabled || verifyDisabled);

  // Native disabled buttons drop focus. Remember which toolbar action the user
  // invoked and restore focus to it once the shared request lock clears.
  const refreshButtonRef = useRef<HTMLButtonElement>(null);
  const verifyButtonRef = useRef<HTMLButtonElement>(null);
  const invokedActionRef = useRef<'refresh' | 'verify' | null>(null);

  useEffect(() => {
    if (actionsBusy || invokedActionRef.current === null) return;
    const target =
      invokedActionRef.current === 'refresh' ? refreshButtonRef.current : verifyButtonRef.current;
    invokedActionRef.current = null;
    if (!target || target.disabled) return;
    // Only recover focus the native disable dropped. If the user deliberately
    // moved on to another control while the request ran, leave them there.
    const active = document.activeElement;
    const focusLost = active === null || active === document.body || active === document.documentElement;
    if (active !== target && !focusLost) return;
    target.focus();
  }, [actionsBusy]);

  const handleRefresh = (): void => {
    invokedActionRef.current = 'refresh';
    onRefresh?.();
  };

  const handleVerify = (): void => {
    invokedActionRef.current = 'verify';
    onVerify?.();
  };

  return (
    <header className="bg-sidebar border-b border-outline px-gutter-xl py-gutter-md flex flex-wrap lg:flex-nowrap items-center justify-between gap-gutter-md">
      <div className="flex flex-wrap items-center gap-gutter-md min-w-0">
        <div className="flex items-center gap-gutter-sm">
          <h1
            id="page-title"
            tabIndex={-1}
            className="font-headline text-headline-md text-text-primary whitespace-nowrap focus:outline-none"
          >
            {title}
          </h1>
        </div>
        <span className="hidden sm:inline-block h-4 w-px bg-outline-bright" aria-hidden="true" />
        <div className="flex flex-wrap items-center gap-gutter-sm">
          {repoLabel && (
            <div
              className="flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded-xs bg-surface border border-outline"
              title={repoTitle}
            >
              <span className="material-symbols-outlined text-[14px] text-text-secondary" aria-hidden="true">
                folder_managed
              </span>
              <span className="font-mono text-mono-sm text-text-primary whitespace-nowrap">
                {repoLabel}
              </span>
            </div>
          )}
          <div className="flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded-xs bg-surface border border-outline">
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                mode === 'FORGE_HOSTED'
                  ? 'bg-signal-cyan'
                  : mode === 'LOCAL_DEMO'
                    ? 'bg-pending'
                    : 'bg-blocked'
              }`}
              aria-hidden="true"
            />
            <span className="font-mono text-mono-xs text-text-secondary uppercase whitespace-nowrap">
              {meta.envLabel}
            </span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-gutter-sm shrink-0">
        <span className="hidden lg:inline-block font-mono text-mono-xs text-text-secondary">
          {meta.sessionLabel}
        </span>
        {showNote && (
          <span id={noteId} className="sr-only">
            {actionNote}
          </span>
        )}
        <button
          ref={refreshButtonRef}
          type="button"
          id="refresh-state"
          aria-label={refreshing || loading ? 'Refreshing governance state' : 'Refresh governance state'}
          aria-busy={refreshing || loading}
          aria-describedby={refreshDisabled && actionNote ? noteId : undefined}
          title={refreshDisabled ? actionNote : 'Re-read configuration and approval status from the backend'}
          onClick={handleRefresh}
          disabled={refreshDisabled}
          className="inline-flex items-center justify-center w-9 h-9 rounded-sm bg-surface-elevated text-text-secondary border border-outline transition-colors duration-state-change ease-state-change hover:text-text-primary hover:border-outline-bright focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:text-text-secondary disabled:hover:border-outline"
        >
          <span
            className={`material-symbols-outlined text-[18px] ${refreshing || loading ? 'animate-spin motion-reduce:animate-none' : ''}`}
            aria-hidden="true"
          >
            refresh
          </span>
        </button>
        <button
          ref={verifyButtonRef}
          type="button"
          id="run-verification"
          aria-busy={verifying}
          aria-describedby={verifyDisabled && actionNote ? noteId : undefined}
          title={
            verifyDisabled
              ? actionNote
              : 'Run non-mutating policy validation through the existing validateConfiguration resolver'
          }
          onClick={handleVerify}
          disabled={verifyDisabled}
          className="inline-flex items-center justify-center gap-gutter-sm px-gutter-md py-gutter-sm rounded-sm bg-surface-elevated text-text-primary border border-outline-bright font-label text-label-lg transition-colors duration-state-change ease-state-change hover:border-signal-cyan focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:border-outline-bright"
        >
          <span
            className={`material-symbols-outlined text-[16px] text-signal-cyan ${verifying ? 'animate-pulse motion-reduce:animate-none' : ''}`}
            aria-hidden="true"
          >
            verified_user
          </span>
          <span className="font-label text-label-lg">{verifying ? 'Verifying…' : 'Run Verification'}</span>
        </button>
      </div>
    </header>
  );
}
