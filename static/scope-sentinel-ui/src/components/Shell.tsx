/**
 * Shared application shell — left navigation rail + top utility bar.
 * Matches OBSIDIAN SIGNAL design system exactly.
 *
 * Navigation is hash-based: every item is a real <a href> to its canonical
 * hash, so links work without JavaScript callbacks. Sections that are not yet
 * available still navigate to their own honest unavailable route; they carry a
 * screen-reader-only "(not yet available)" note and a matching title hint.
 *
 * The bottom Data Mode readout is derived from the resolved runtime mode and
 * never claims sample data in a mode that does not provide it.
 */
import React, { useEffect, useRef, useState } from 'react';
import { MODE_META, type RuntimeMode } from '../modeMeta';
import {
  NAV_ITEMS,
  hashFor,
  isSupportedSection,
  type NavSection,
} from '../routing';

interface ShellProps {
  children: React.ReactNode;
  activeSection: NavSection;
  mode: RuntimeMode;
}

/**
 * Static tone classes per mode. Kept as complete literal class strings so
 * Tailwind's content scanner emits them.
 */
const MODE_TONE: Record<RuntimeMode, { badge: string }> = {
  LOCAL_DEMO: {
    badge: 'text-pending bg-pending-container border-pending',
  },
  FORGE_HOSTED: {
    badge: 'text-approved bg-approved-container border-approved',
  },
  HOST_UNAVAILABLE: {
    badge: 'text-blocked bg-blocked-container border-blocked',
  },
  UNKNOWN: {
    badge: 'text-blocked bg-blocked-container border-blocked',
  },
};

export function Shell({ children, activeSection, mode }: ShellProps): JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);

  // Close the mobile menu whenever navigation changes the active section
  // (including back/forward navigation through hash history).
  useEffect(() => {
    setMenuOpen(false);
  }, [activeSection]);

  // Escape closes the mobile menu and returns focus to its toggle.
  useEffect(() => {
    if (!menuOpen) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setMenuOpen(false);
      toggleRef.current?.focus();
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [menuOpen]);

  // Closes the mobile menu only. The anchor's default hash navigation is never
  // prevented or reimplemented in JavaScript.
  const closeMenu = () => setMenuOpen(false);

  // Skip link: moves focus straight to the screen's <main id="main-content">
  // (each screen renders one, with tabIndex={-1}). Preventing the default
  // '#main-content' hash navigation keeps the router's hash untouched; without
  // this, following the link would look like a route change to an unknown path
  // and fall back to Overview.
  const skipToMain = (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    document.getElementById('main-content')?.focus();
  };

  const modeMeta = MODE_META[mode];
  const modeTone = MODE_TONE[mode];

  return (
    <div className="min-h-[1024px] flex flex-col md:flex-row bg-canvas">
      {/* First focusable element on every screen; becomes visible on focus. */}
      <a
        href="#main-content"
        onClick={skipToMain}
        className="sr-only focus:not-sr-only focus:fixed focus:top-gutter-md focus:left-gutter-md focus:z-50 focus:inline-flex focus:items-center focus:gap-gutter-sm focus:rounded-sm focus:border focus:border-signal-cyan focus:bg-surface-elevated focus:px-gutter-md focus:py-gutter-sm focus:font-label focus:text-label-lg focus:text-text-primary focus:outline-none focus:ring-2 focus:ring-signal-cyan"
      >
        Skip to main content
      </a>
      <aside
        aria-label="SCOPE-SENTINEL Navigation"
        className="w-full md:w-56 md:shrink-0 bg-sidebar border-b md:border-b-0 md:border-r border-outline flex flex-col justify-between md:min-h-[1024px]"
      >
        <div className="flex flex-col">
          {/* Brand header */}
          <div className="px-gutter-lg py-gutter-lg border-b border-outline flex items-center justify-between">
            <div className="flex items-center gap-gutter-md">
              <svg
                width="28"
                height="28"
                viewBox="0 0 28 28"
                fill="none"
                aria-hidden="true"
                className="shrink-0"
              >
                <path
                  d="M14 2.5L24.5 8.5L14 14.5L3.5 8.5L14 2.5Z"
                  stroke="#9B8CFF"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                  fill="rgba(155,140,255,0.08)"
                />
                <path
                  d="M3.5 11.5L14 17.5V25.5L3.5 19.5V11.5Z"
                  stroke="#72E4F3"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                  fill="rgba(114,228,243,0.06)"
                />
                <path
                  d="M24.5 11.5L14 17.5V25.5L24.5 19.5V11.5Z"
                  stroke="#EDF1F7"
                  strokeOpacity={0.55}
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                  fill="rgba(23,30,43,0.6)"
                />
                <circle cx="14" cy="14.5" r="2" fill="#72E4F3" />
              </svg>
              <div className="flex flex-col">
                <span className="font-headline text-headline-sm text-text-primary tracking-wide leading-none">
                  SCOPE-SENTINEL
                </span>
                <span className="font-mono text-mono-xs text-text-secondary mt-1">
                  FORGE APP · v1.0
                </span>
              </div>
            </div>
            <button
              ref={toggleRef}
              type="button"
              id="mobile-nav-toggle"
              aria-label={menuOpen ? 'Close navigation' : 'Open navigation'}
              aria-expanded={menuOpen}
              aria-controls="primary-nav"
              onClick={() => setMenuOpen((open) => !open)}
              className="md:hidden inline-flex items-center justify-center w-8 h-8 rounded-sm bg-surface text-text-secondary border border-outline transition-colors duration-state-change ease-state-change hover:text-text-primary hover:border-outline-bright focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan"
            >
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                {menuOpen ? 'close' : 'menu'}
              </span>
            </button>
          </div>

          {/* Navigation links — hidden below md unless the mobile menu is open */}
          <nav
            id="primary-nav"
            aria-label="Primary"
            className={`${menuOpen ? 'flex' : 'hidden'} md:flex flex-col gap-gutter-xs p-gutter-md`}
          >
            {NAV_ITEMS.map((item) => {
              const isActive = item.key === activeSection;
              const isSupported = isSupportedSection(item.key);
              return (
                <a
                  key={item.key}
                  href={hashFor(item.key)}
                  aria-current={isActive ? 'page' : undefined}
                  title={isSupported ? undefined : 'Not yet available in this build'}
                  onClick={() => {
                    // The active link's hash does not change, so the route effect
                    // will not close the menu; close it explicitly and keep focus
                    // on a control that is still rendered (the toggle).
                    if (isActive && menuOpen) {
                      setMenuOpen(false);
                      toggleRef.current?.focus();
                      return;
                    }
                    closeMenu();
                  }}
                  className={`flex items-center gap-gutter-md px-gutter-md py-gutter-sm rounded-sm transition-colors duration-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal-cyan ${
                    isActive
                      ? 'bg-surface-elevated text-text-primary border border-outline-bright surface-machined'
                      : 'text-text-secondary hover:text-text-primary hover:bg-surface'
                  }`}
                >
                  <span
                    className={`material-symbols-outlined text-[18px] ${isActive ? 'text-signal-cyan' : ''}`}
                    aria-hidden="true"
                  >
                    {item.icon}
                  </span>
                  <span className="font-label text-label-lg">
                    {item.label}
                    {!isSupported && <span className="sr-only"> (not yet available)</span>}
                  </span>
                </a>
              );
            })}
          </nav>
        </div>

        {/* Bottom context indicator — label and description come from MODE_META */}
        <div className="hidden md:flex flex-col gap-gutter-sm p-gutter-lg border-t border-outline">
          <div className="flex items-center justify-between gap-gutter-sm">
            <span className="font-label text-label-sm text-text-secondary uppercase tracking-wider">
              Data Mode
            </span>
            <span
              className={`font-mono text-mono-xs px-gutter-xs py-0.5 rounded-xs border ${modeTone.badge}`}
              title={modeMeta.description}
            >
              {modeMeta.label}
            </span>
          </div>
          <p className="font-body text-body-sm text-text-secondary">{modeMeta.description}</p>
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        {children}
      </div>
    </div>
  );
}
