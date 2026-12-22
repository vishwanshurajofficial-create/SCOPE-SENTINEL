/**
 * SCOPE-SENTINEL Custom UI App
 *
 * Hash-routed, dependency-free navigation across the OBSIDIAN SIGNAL sections:
 *   #/command-center          — Governance Command Center with 3D Sentinel Core
 *   #/approval-ledger         — Approval Ledger with the Evidence Inspector
 *   #/unavailable/<section>   — honest unavailable state for sections that have
 *                               no screen or resolver surface yet
 * Legacy hashes without the slash (#command-center, #approval-ledger) are still
 * accepted; empty and unknown hashes fall back to Overview.
 *
 * Runtime mode is resolved once from the Forge bridge (`getAppMode()`) and
 * passed to every screen. It is never inferred from the URL or browser state:
 *   LOCAL_DEMO       — sample data only; no backend calls
 *   FORGE_HOSTED     — live resolver responses only
 *   HOST_UNAVAILABLE — forge build without a valid hosting context
 *   UNKNOWN          — fail-closed; no backend calls, no sample data
 *
 * No client-side routing library is used.
 */
import React, { useState, useEffect, Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { GovernanceCommandCenter } from './screens/GovernanceCommandCenter';
import { ApprovalLedger } from './screens/ApprovalLedger';
import { Unavailable } from './screens/Unavailable';
import { getAppMode } from './bridge';
import { MODE_META, type RuntimeMode } from './modeMeta';
import { routeForHash, type Route } from './routing';
import './index.css';

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  errorInfo: React.ErrorInfo | null;
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false, error: null, errorInfo: null };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, error };
  }

  override componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    this.setState({ error, errorInfo });
    console.error('ErrorBoundary caught:', error, errorInfo);
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="bg-canvas text-text-primary min-h-screen p-gutter-xl">
          <div className="max-w-2xl mx-auto p-gutter-xl bg-surface-elevated border border-blocked rounded surface-machined">
            <h1 className="font-headline text-headline-lg text-blocked mb-gutter-md">Application Error</h1>
            <pre className="font-mono text-mono-xs text-text-secondary bg-surface p-gutter-md rounded overflow-auto whitespace-pre-wrap">
              {this.state.error?.message ?? 'Unknown error'}
              {this.state.errorInfo?.componentStack && (
                <>
                  {'\n\nStack:\n'}
                  {this.state.errorInfo.componentStack}
                </>
              )}
            </pre>
            <button
              onClick={() => window.location.reload()}
              className="mt-gutter-lg px-gutter-lg py-gutter-sm rounded-sm bg-primary text-on-primary font-label text-label-lg"
            >
              Reload Application
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

function App(): JSX.Element {
  const [mode, setMode] = useState<RuntimeMode | null>(null);
  const [route, setRoute] = useState<Route>(() => routeForHash(window.location.hash));

  // Resolve the runtime mode exactly once on mount. Any failure or rejection
  // fails closed: UNKNOWN shows no backend data and no sample data.
  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const resolved = await getAppMode();
        // Fail closed if the bridge ever resolves a value outside the four
        // known modes; an unrecognized runtime shows no data.
        const resolvedMode: RuntimeMode = resolved in MODE_META ? resolved : 'UNKNOWN';
        if (!cancelled) setMode(resolvedMode);
      } catch {
        if (!cancelled) setMode('UNKNOWN');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Hash is the single source of truth for navigation: initialize from the
  // current hash (see useState above), follow hashchange, and clean up.
  useEffect(() => {
    const onHashChange = () => {
      setRoute(routeForHash(window.location.hash));
    };

    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Move keyboard/screen-reader focus to the page heading after every route
  // change, including the initial render once the mode has resolved and the
  // screen (whose TopBar owns h1#page-title) is mounted.
  useEffect(() => {
    if (mode === null) return;
    document.getElementById('page-title')?.focus({ preventScroll: true });
  }, [mode, route]);

  // Mode is not known yet: show a neutral loading state only. No screen, no
  // sample data, and no assumption about the hosting context.
  if (mode === null) {
    return (
      <div className="bg-canvas text-text-primary min-h-screen flex items-center justify-center p-gutter-xl">
        <div
          role="status"
          className="flex flex-col items-center gap-gutter-sm text-center"
        >
          <span
            className="material-symbols-outlined text-[28px] text-signal-cyan motion-safe:animate-spin"
            aria-hidden="true"
          >
            progress_activity
          </span>
          <p className="font-mono text-mono-xs text-text-secondary uppercase tracking-widest">
            Loading SCOPE-SENTINEL
          </p>
          <p className="font-body text-body-sm text-text-secondary">
            Resolving runtime mode before showing any data.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-canvas text-text-primary min-h-screen">
      {route.name === 'unavailable' ? (
        <Unavailable mode={mode} section={route.section} />
      ) : route.name === 'approval-ledger' ? (
        <ApprovalLedger mode={mode} />
      ) : (
        <GovernanceCommandCenter mode={mode} />
      )}
    </div>
  );
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  console.error('Root element #root not found in DOM');
  document.body.innerHTML = `
    <div style="padding: 2rem; font-family: monospace; background: #080A0F; color: #EDF1F7; min-height: 100vh; display: flex; align-items: center; justify-content: center;">
      <div style="max-width: 600px; padding: 2rem; background: #111722; border: 1px solid #FF687C; border-radius: 8px;">
        <h1 style="color: #FF687C; margin-bottom: 1rem;">Root Element Not Found</h1>
        <p>The application root element (#root) was not found in the DOM.</p>
        <pre style="margin-top: 1rem; padding: 1rem; background: #080A0F; overflow: auto;">
{document.documentElement.outerHTML.slice(0, 2000)}
        </pre>
      </div>
    `;
} else {
  rootElement.style.boxSizing = 'border-box';
  const bootDiagnostic = document.getElementById('boot-diagnostic');
  const root = createRoot(rootElement);
  root.render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>
  );
  // Hide boot diagnostic after React mounts
  if (bootDiagnostic) {
    requestAnimationFrame(() => {
      bootDiagnostic.classList.add('hidden');
      setTimeout(() => bootDiagnostic.remove(), 300);
    });
  }
}
