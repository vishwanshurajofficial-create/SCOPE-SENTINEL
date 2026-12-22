/**
 * Forge bridge wrapper — single source of truth for resolver invocations.
 *
 * Only methods actually exposed by the existing resolver are used:
 *   getConfiguration, validateConfiguration, saveConfiguration,
 *   getApprovalStatus, initializeApprovers, addApprover, removeApprover,
 *   approveCurrentPolicy, revokeCurrentApproval
 *
 * The backend remains authoritative for identity, context, authorization,
 * provenance, and merge decisions. This layer never fabricates data.
 *
 * Runtime trust boundary:
 *   The mode is determined by an explicit build-target signal (VITE_BUILD_TARGET)
 *   combined with `view.getContext()` from `@forge/bridge`. Invoke() success is
 *   never used as proof of runtime environment (per Atlassian guidance,
 *   browser-side context is not a trusted authorization boundary; backend
 *   resolver context remains authoritative).
 *
 *   LOCAL_DEMO:     Build target 'local' — Vite dev/preview only. Sample data
 *                   permitted. No privileged resolver calls. Never imports
 *                   @forge/bridge.
 *   FORGE_HOSTED:   Build target 'forge' AND view.getContext() succeeds AND
 *                   moduleKey === 'scope-sentinel-settings'. Live backend data
 *                   only.
 *   HOST_UNAVAILABLE: Build target 'forge' but view.getContext() fails,
 *                     throws, is malformed, or has wrong moduleKey. No sample data.
 *                     Privileged operations disabled.
 *   UNKNOWN:        No explicit build target. Fail-closed. No sample data.
 *                   No privileged operations.
 */
import type { FullContext } from '@forge/bridge';

export type AppMode = 'LOCAL_DEMO' | 'FORGE_HOSTED' | 'HOST_UNAVAILABLE' | 'UNKNOWN';

export const EXPECTED_MODULE_KEY = 'scope-sentinel-settings';

export interface Readiness {
  state: string;
  detail?: string;
  mapping?: { issueKey: string; pageId: string } | null;
  repository?: { workspaceUuid: string; repositoryUuid: string };
  policy?: {
    contractId: string;
    ruleCount: number;
    tierACount: number;
    tierBCount: number;
    pageVersion: number;
    expiresAt: string;
    approvalStatus?: {
      status: 'ABSENT' | 'APPROVED' | 'REVOKED' | 'POLICY_CHANGED';
      approvalId?: string;
      approvalReference?: string;
      approvedAt?: string;
      revokedAt?: string;
      revokedBy?: string;
      policyDigest?: string;
    };
  };
  stage?: string;
}

export interface SaveResult {
  saved: boolean;
  readiness: Readiness;
}

function unwrap<T>(response: { body?: T } | T): T {
  return response && typeof response === 'object' && 'body' in response
    ? (response as { body: T }).body
    : (response as T);
}

let _appMode: AppMode | null = null;
let _forgeContext: FullContext | null = null;

export const getAppMode = async (): Promise<AppMode> => {
  if (_appMode !== null) return _appMode;

  const buildTarget: 'local' | 'forge' | undefined =
    import.meta.env.VITE_BUILD_TARGET === 'forge' ? 'forge'
    : import.meta.env.VITE_BUILD_TARGET === 'local' ? 'local'
    : undefined;

  // Local development → LOCAL_DEMO without ever touching @forge/bridge.
  if (import.meta.env.DEV || buildTarget === 'local') {
    _appMode = 'LOCAL_DEMO';
    return _appMode;
  }

  // No explicit build target → fail-closed, never assume LOCAL_DEMO.
  if (buildTarget === undefined) {
    _appMode = 'UNKNOWN';
    return _appMode;
  }

  // Explicit forge build target → attempt context resolution via dynamic import.
  try {
    const { view } = await import('@forge/bridge');
    const context = await view.getContext();
    _forgeContext = context;

    if (!context.moduleKey || context.moduleKey !== EXPECTED_MODULE_KEY) {
      _appMode = 'HOST_UNAVAILABLE';
      return _appMode;
    }

    _appMode = 'FORGE_HOSTED';
    return _appMode;
  } catch {
    // view.getContext() threw — not running inside a valid Forge iframe,
    // or context resolution failed. HOST_UNAVAILABLE for a forge build.
    _appMode = 'HOST_UNAVAILABLE';
    return _appMode;
  }
};

export const isForgeHosted = async (): Promise<boolean> => {
  return (await getAppMode()) === 'FORGE_HOSTED';
};

export const getForgeContext = (): FullContext | null => _forgeContext;

const notAvailableReadiness: Readiness = {
  state: 'INCOMPLETE',
  detail: 'Forge hosting context could not be established',
  mapping: null,
};

const notAvailableSaveResult: SaveResult = {
  saved: false,
  readiness: notAvailableReadiness,
};

const simulatedReadiness: Readiness = {
  state: 'SIMULATED',
  detail: 'Local demo mode — no backend invocation',
  mapping: null,
};

const demoSaveResult: SaveResult = {
  saved: false,
  readiness: simulatedReadiness,
};

/**
 * Invoke a Forge resolver and unwrap the response body.
 *
 * Dynamically imports @forge/bridge only when called from FORGE_HOSTED mode.
 * LOCAL_DEMO and HOST_UNAVAILABLE never reach this function.
 */
const invokeResolver = async <T>(
  name: string,
  payload?: unknown,
): Promise<T> => {
  const { invoke } = await import('@forge/bridge');
  const response = await (payload === undefined || payload === null
    ? invoke(name)
    : invoke(name, payload as Record<string, any>));
  return unwrap<T>(response as { body?: T } | T);
};

/**
 * Gate privileged actions behind the resolved mode.
 *
 * FRONTEND GATING IS NOT AN AUTHORIZATION BOUNDARY. The backend resolver
 * remains responsible for identity, approver authorization, and
 * approval/revocation validation. This gate only prevents the frontend from
 * making unauthorized-looking calls in non-hosted modes.
 *
 * LOCAL_DEMO:      Returns simulated result, no invoke().
 * HOST_UNAVAILABLE: Returns not-available result, no invoke().
 * FORGE_HOSTED:    Invokes the existing resolver operation only.
 * UNKNOWN:         Fail-closed, no invoke().
 */
const gatePrivileged = async <T>(
  mode: AppMode,
  invokeFn: () => Promise<T>,
  simulatedResult: T,
): Promise<T> => {
  switch (mode) {
    case 'LOCAL_DEMO':
      return simulatedResult;
    case 'HOST_UNAVAILABLE':
      return notAvailableSaveResult as unknown as T;
    case 'FORGE_HOSTED':
      return invokeFn();
    case 'UNKNOWN':
    default:
      return notAvailableSaveResult as unknown as T;
  }
};

export const forge = {
  getConfiguration: async (): Promise<Readiness> => {
    const mode = await getAppMode();
    if (mode === 'LOCAL_DEMO') return { ...simulatedReadiness };
    if (mode === 'HOST_UNAVAILABLE') return { ...notAvailableReadiness };
    if (mode === 'UNKNOWN') return { ...notAvailableReadiness };
    return invokeResolver<Readiness>('getConfiguration');
  },
  validateConfiguration: async (payload: { issueKey?: string; pageId?: string }): Promise<Readiness> => {
    const mode = await getAppMode();
    if (mode === 'LOCAL_DEMO') return { ...simulatedReadiness };
    if (mode === 'HOST_UNAVAILABLE') return { ...notAvailableReadiness };
    if (mode === 'UNKNOWN') return { ...notAvailableReadiness };
    return invokeResolver<Readiness>('validateConfiguration', payload);
  },
  saveConfiguration: async (payload: { issueKey?: string; pageId?: string }): Promise<SaveResult> => {
    const mode = await getAppMode();
    if (mode === 'LOCAL_DEMO') return { ...demoSaveResult };
    if (mode === 'HOST_UNAVAILABLE') return { ...notAvailableSaveResult };
    if (mode === 'UNKNOWN') return { ...notAvailableSaveResult };
    return invokeResolver<SaveResult>('saveConfiguration', payload);
  },
  getApprovalStatus: async (): Promise<Readiness> => {
    const mode = await getAppMode();
    if (mode === 'LOCAL_DEMO') return { ...simulatedReadiness };
    if (mode === 'HOST_UNAVAILABLE') return { ...notAvailableReadiness };
    if (mode === 'UNKNOWN') return { ...notAvailableReadiness };
    return invokeResolver<Readiness>('getApprovalStatus');
  },
  approveCurrentPolicy: async (): Promise<Readiness> => {
    const mode = await getAppMode();
    return gatePrivileged(
      mode,
      () => invokeResolver<Readiness>('approveCurrentPolicy'),
      { ...simulatedReadiness },
    );
  },
  revokeCurrentApproval: async (): Promise<Readiness> => {
    const mode = await getAppMode();
    return gatePrivileged(
      mode,
      () => invokeResolver<Readiness>('revokeCurrentApproval'),
      { ...simulatedReadiness },
    );
  },
  initializeApprovers: async (payload: { accounts?: string[] }): Promise<Readiness> => {
    const mode = await getAppMode();
    if (mode === 'LOCAL_DEMO') return { ...simulatedReadiness };
    if (mode === 'HOST_UNAVAILABLE') return { ...notAvailableReadiness };
    if (mode === 'UNKNOWN') return { ...notAvailableReadiness };
    return invokeResolver<Readiness>('initializeApprovers', payload);
  },
  addApprover: async (payload: { accountId?: string }): Promise<Readiness> => {
    const mode = await getAppMode();
    if (mode === 'LOCAL_DEMO') return { ...simulatedReadiness };
    if (mode === 'HOST_UNAVAILABLE') return { ...notAvailableReadiness };
    if (mode === 'UNKNOWN') return { ...notAvailableReadiness };
    return invokeResolver<Readiness>('addApprover', payload);
  },
  removeApprover: async (payload: { accountId?: string }): Promise<Readiness> => {
    const mode = await getAppMode();
    if (mode === 'LOCAL_DEMO') return { ...simulatedReadiness };
    if (mode === 'HOST_UNAVAILABLE') return { ...notAvailableReadiness };
    if (mode === 'UNKNOWN') return { ...notAvailableReadiness };
    return invokeResolver<Readiness>('removeApprover', payload);
  },
};
