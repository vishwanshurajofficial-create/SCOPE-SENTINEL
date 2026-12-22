/**
 * Mode/loading/error notice shared by the supported screens.
 * Purely presentational: callers supply the exact backend state or failure.
 */
import type { ReactNode } from 'react';

interface ModeNoticeProps {
  tone: 'pending' | 'blocked';
  title: string;
  role?: 'status' | 'alert';
  children: ReactNode;
}

export function ModeNotice({ tone, title, role = 'status', children }: ModeNoticeProps): JSX.Element {
  return (
    <div
      role={role}
      className={`border rounded surface-machined p-gutter-lg ${
        tone === 'pending' ? 'bg-pending-container border-pending' : 'bg-blocked-container border-blocked'
      }`}
    >
      <p
        className={`font-mono text-mono-xs uppercase tracking-wider ${
          tone === 'pending' ? 'text-pending' : 'text-blocked'
        }`}
      >
        {title}
      </p>
      <div className="font-body text-body-sm text-text-secondary mt-gutter-sm">{children}</div>
    </div>
  );
}
