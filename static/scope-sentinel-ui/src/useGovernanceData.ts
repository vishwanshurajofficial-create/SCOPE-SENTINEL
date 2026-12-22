/**
 * Live governance data for the two supported screens.
 *
 * Only FORGE_HOSTED talks to the existing resolvers. LOCAL_DEMO, HOST_UNAVAILABLE
 * and UNKNOWN never fetch, and failures are surfaced as errors — never replaced
 * with sample data. The backend remains the source of truth for identity,
 * authorization and every state returned here.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { forge, type AppMode, type Readiness } from './bridge';
import { describeError } from './governanceModel';

export interface VerificationTarget {
  issueKey: string;
  pageId: string;
}

export type Verification =
  | { phase: 'idle' }
  | { phase: 'running' }
  | { phase: 'result'; target: VerificationTarget; readiness: Readiness; at: string }
  | { phase: 'skipped'; message: string }
  | { phase: 'error'; message: string };

export interface GovernanceData {
  config: Readiness | null;
  approval: Readiness | null;
  verification: Verification;
  loading: boolean;
  refreshing: boolean;
  verifying: boolean;
  error: string | null;
  /** Time of the most recent completed backend read attempt, for subtle sync copy. */
  lastSyncAt: string | null;
  refresh: () => Promise<void>;
  verify: () => Promise<void>;
}

export function useGovernanceData(mode: AppMode): GovernanceData {
  const [config, setConfig] = useState<Readiness | null>(null);
  const [approval, setApproval] = useState<Readiness | null>(null);
  const [verification, setVerification] = useState<Verification>({ phase: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);

  const mounted = useRef(true);
  const busy = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadBackend = useCallback(async (): Promise<void> => {
    const results = await Promise.allSettled([forge.getConfiguration(), forge.getApprovalStatus()]);
    if (!mounted.current) return;
    const [configResult, approvalResult] = results;
    const messages: string[] = [];
    if (configResult.status === 'fulfilled') {
      setConfig(configResult.value);
    } else {
      messages.push(`Configuration: ${describeError(configResult.reason)}`);
    }
    if (approvalResult.status === 'fulfilled') {
      setApproval(approvalResult.value);
    } else {
      messages.push(`Approval status: ${describeError(approvalResult.reason)}`);
    }
    setError(messages.length > 0 ? messages.join(' · ') : null);
    setLastSyncAt(new Date().toISOString());
  }, []);

  // Initial load for FORGE_HOSTED only. In every other mode there is no data.
  useEffect(() => {
    if (mode !== 'FORGE_HOSTED') {
      busy.current = false;
      setConfig(null);
      setApproval(null);
      setVerification({ phase: 'idle' });
      setError(null);
      setLastSyncAt(null);
      setLoading(false);
      setRefreshing(false);
      setVerifying(false);
      return;
    }
    // Guard against duplicate concurrent loads (e.g. StrictMode re-running effects).
    if (busy.current) return;

    busy.current = true;
    setLoading(true);
    setError(null);
    setVerification({ phase: 'idle' });
    void loadBackend()
      .catch((caught: unknown) => {
        if (mounted.current) setError(describeError(caught));
      })
      .finally(() => {
        if (mounted.current) setLoading(false);
        busy.current = false;
      });
  }, [mode, loadBackend]);

  const refresh = useCallback(async (): Promise<void> => {
    if (mode !== 'FORGE_HOSTED' || busy.current) return;
    busy.current = true;
    setRefreshing(true);
    setError(null);
    setVerification({ phase: 'idle' });
    try {
      await loadBackend();
    } catch (caught) {
      if (mounted.current) setError(describeError(caught));
    } finally {
      if (mounted.current) setRefreshing(false);
      busy.current = false;
    }
  }, [mode, loadBackend]);

  const verify = useCallback(async (): Promise<void> => {
    if (mode !== 'FORGE_HOSTED' || busy.current) return;
    busy.current = true;
    setVerifying(true);
    setVerification({ phase: 'running' });
    try {
      const freshConfig = await forge.getConfiguration();
      if (!mounted.current) return;
      setConfig(freshConfig);

      const target = freshConfig.mapping ?? null;
      if (!target?.issueKey || !target?.pageId) {
        const reason =
          freshConfig.state === 'NOT_CONFIGURED'
            ? 'no policy mapping is saved for this repository'
            : `${freshConfig.state} was returned with no mapping target`;
        setVerification({ phase: 'skipped', message: `Verification was not run: ${reason}.` });
        return;
      }

      // Non-mutating validation of the saved mapping; no approval mutation here.
      const result = await forge.validateConfiguration({
        issueKey: target.issueKey,
        pageId: target.pageId,
      });
      if (!mounted.current) return;
      setVerification({
        phase: 'result',
        target: { issueKey: target.issueKey, pageId: target.pageId },
        readiness: result,
        at: new Date().toISOString(),
      });
    } catch (caught) {
      if (mounted.current) {
        setVerification({ phase: 'error', message: describeError(caught) });
      }
    } finally {
      if (mounted.current) setVerifying(false);
      busy.current = false;
    }
  }, [mode]);

  return {
    config,
    approval,
    verification,
    loading,
    refreshing,
    verifying,
    error,
    lastSyncAt,
    refresh,
    verify,
  };
}
