/**
 * Accessible confirmation dialog for privileged actions.
 *
 * - initial focus goes to Cancel; Tab/Shift+Tab are trapped inside the dialog
 * - Escape closes only when no action is pending
 * - focus returns to the element that opened the dialog
 * - body content is linked through aria-describedby
 * - pending disables both buttons and blocks closing (no duplicate submits)
 */
import { useEffect, useId, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  eyebrow?: string;
  confirmLabel: string;
  pendingLabel?: string;
  cancelLabel?: string;
  tone?: 'approve' | 'revoke' | 'simulate';
  pending?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'a[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function focusableWithin(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => element.getAttribute('aria-hidden') !== 'true',
  );
}

export function ConfirmDialog({
  open,
  title,
  eyebrow = 'Confirm privileged action',
  confirmLabel,
  pendingLabel,
  cancelLabel = 'Cancel',
  tone = 'approve',
  pending = false,
  onConfirm,
  onCancel,
  children,
}: ConfirmDialogProps): JSX.Element | null {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  // Focus management: remember the opener, focus Cancel, restore on close.
  useEffect(() => {
    if (!open) return;
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement ? active : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusTimer = window.setTimeout(() => cancelRef.current?.focus(), 0);

    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = previousOverflow;
      openerRef.current?.focus?.();
    };
  }, [open]);

  // While pending the buttons are disabled; keep focus inside the dialog.
  useEffect(() => {
    if (open && pending) dialogRef.current?.focus();
  }, [open, pending]);

  if (!open) return null;

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (!pending) onCancel();
      return;
    }
    if (event.key !== 'Tab') return;
    const container = dialogRef.current;
    if (!container) return;
    const focusable = focusableWithin(container);
    if (focusable.length === 0) {
      event.preventDefault();
      container.focus();
      return;
    }
    const first = focusable[0] as HTMLElement;
    const last = focusable[focusable.length - 1] as HTMLElement;
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || active === container) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const confirmClasses =
    tone === 'revoke'
      ? 'bg-blocked text-on-blocked hover:bg-blocked/90'
      : tone === 'simulate'
        ? 'bg-primary text-on-primary hover:bg-primary/90'
        : 'bg-approved text-on-approved hover:bg-approved/90';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-gutter-lg bg-canvas/80 backdrop-blur-sm"
      onKeyDown={handleKeyDown}
    >
      {/* shortcut: aria-modal + focus trap only; the page behind the dialog is not marked inert. */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        aria-busy={pending}
        tabIndex={-1}
        data-testid="confirm-dialog"
        className="w-full max-w-lg bg-surface border border-outline-bright rounded surface-machined shadow-2xl p-gutter-xl flex flex-col gap-gutter-lg focus:outline-none"
      >
        <div className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
            {eyebrow}
          </span>
          <h2 id={titleId} className="font-headline text-headline-md text-text-primary">
            {title}
          </h2>
        </div>

        <div id={descriptionId} className="flex flex-col gap-gutter-md">
          {children}
        </div>

        <div className="sr-only" role="status" aria-atomic="true">
          {pending ? `${pendingLabel ?? 'Processing…'} Waiting for the backend response.` : ''}
        </div>

        <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-gutter-sm pt-gutter-md border-t border-outline">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            disabled={pending}
            className="inline-flex items-center justify-center px-gutter-md py-gutter-sm rounded-sm bg-surface-elevated text-text-primary border border-outline-bright font-label text-label-lg transition-colors duration-state-change ease-state-change hover:border-signal-cyan focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={pending}
            aria-busy={pending}
            className={`inline-flex items-center justify-center gap-gutter-sm px-gutter-md py-gutter-sm rounded-sm font-label text-label-lg transition-colors duration-state-change ease-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan disabled:opacity-60 disabled:cursor-not-allowed ${confirmClasses}`}
          >
            {pending && (
              <span className="material-symbols-outlined text-[16px] animate-spin motion-reduce:animate-none" aria-hidden="true">
                progress_activity
              </span>
            )}
            {pending ? pendingLabel ?? 'Processing…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
