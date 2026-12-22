/**
 * Runtime mode metadata — the single source of truth for how each mode is
 * labelled and described in the UI.
 *
 * Pure module: no imports, no React, no DOM. It can be type-stripped and loaded
 * directly by Node (see test/frontendRouting.test.ts).
 *
 * The mode itself is resolved once by bridge.getAppMode(); this module only
 * describes it. Copy must never imply a backend or sample context that the
 * mode does not provide.
 */

export type RuntimeMode = 'LOCAL_DEMO' | 'FORGE_HOSTED' | 'HOST_UNAVAILABLE' | 'UNKNOWN';

export interface ModeMeta {
  /** Short mode name used as the Data Mode badge. */
  label: string;
  /** Environment badge shown in the TopBar. */
  envLabel: string;
  /** Plain-language statement of what data this mode can show. */
  description: string;
  /** Session-context line shown in the TopBar. */
  sessionLabel: string;
}

export const MODE_META: Record<RuntimeMode, ModeMeta> = {
  LOCAL_DEMO: {
    label: 'LOCAL_DEMO',
    envLabel: 'LOCAL_DEMO · SAMPLE',
    description:
      'Local demo build. Sample governance data only; no backend calls are made.',
    sessionLabel: 'Local preview · no backend session',
  },
  FORGE_HOSTED: {
    label: 'FORGE_HOSTED',
    envLabel: 'FORGE_HOSTED · LIVE',
    description:
      'Forge-hosted. Values come from existing resolver responses. Facts the backend does not expose are labelled unavailable.',
    sessionLabel: 'Forge context · authorization checked by backend',
  },
  HOST_UNAVAILABLE: {
    label: 'HOST_UNAVAILABLE',
    envLabel: 'HOST_UNAVAILABLE',
    description:
      'Forge build without a valid hosting context. No backend data and no sample data are loaded.',
    sessionLabel: 'No Forge context',
  },
  UNKNOWN: {
    label: 'UNKNOWN',
    envLabel: 'UNKNOWN · FAIL-CLOSED',
    description:
      'Unrecognized runtime. No backend calls and no sample data are shown.',
    sessionLabel: 'Runtime unknown · fail closed',
  },
};
