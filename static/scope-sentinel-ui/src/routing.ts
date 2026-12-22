/**
 * Hash routing for the SCOPE-SENTINEL Custom UI.
 *
 * Pure module: no imports, no React, no DOM. It can be type-stripped and loaded
 * directly by Node (see test/frontendRouting.test.ts).
 *
 * Two kinds of destination exist:
 *   Supported sections   — have a real screen backed by existing resolver calls.
 *   Unavailable sections — are reachable, but only as an honest "not available
 *                          yet" state. They never render invented or sample data.
 *
 * Canonical hash forms:
 *   #/command-center
 *   #/approval-ledger
 *   #/unavailable/<unavailable-section>
 *
 * Legacy forms without the slash ('#command-center', '#approval-ledger') are
 * still accepted. Anything unrecognized falls back to the Overview screen.
 */

export type SupportedSection = 'command-center' | 'approval-ledger';

export type UnavailableSection =
  | 'repository-governance'
  | 'policies-adrs'
  | 'approvers'
  | 'pull-requests'
  | 'evidence-audit';

export type NavSection = SupportedSection | UnavailableSection;

export type Route =
  | { name: SupportedSection }
  | { name: 'unavailable'; section: UnavailableSection };

export interface NavItem {
  key: NavSection;
  label: string;
  icon: string;
}

const SUPPORTED_SECTIONS: readonly SupportedSection[] = ['command-center', 'approval-ledger'];

const UNAVAILABLE_SECTIONS: readonly UnavailableSection[] = [
  'repository-governance',
  'policies-adrs',
  'approvers',
  'pull-requests',
  'evidence-audit',
];

/**
 * Display labels for every navigation destination. Kept next to the routes so
 * the shell, the unavailable screen, and the TopBar title cannot drift apart.
 */
export const SECTION_LABELS: Record<NavSection, string> = {
  'command-center': 'Overview',
  'repository-governance': 'Repository Governance',
  'policies-adrs': 'Policies & ADRs',
  approvers: 'Approvers',
  'approval-ledger': 'Approval Ledger',
  'pull-requests': 'Pull Requests',
  'evidence-audit': 'Evidence & Audit',
};

/**
 * Navigation order and iconography for the OBSIDIAN SIGNAL left rail.
 * Icons are Material Symbols names; labels and order are part of the contract.
 */
export const NAV_ITEMS: NavItem[] = [
  { key: 'command-center', label: SECTION_LABELS['command-center'], icon: 'radar' },
  {
    key: 'repository-governance',
    label: SECTION_LABELS['repository-governance'],
    icon: 'account_tree',
  },
  { key: 'policies-adrs', label: SECTION_LABELS['policies-adrs'], icon: 'policy' },
  { key: 'approvers', label: SECTION_LABELS.approvers, icon: 'how_to_reg' },
  { key: 'approval-ledger', label: SECTION_LABELS['approval-ledger'], icon: 'receipt_long' },
  { key: 'pull-requests', label: SECTION_LABELS['pull-requests'], icon: 'merge_type' },
  { key: 'evidence-audit', label: SECTION_LABELS['evidence-audit'], icon: 'fact_check' },
];

export function isSupportedSection(section: NavSection): section is SupportedSection {
  return (SUPPORTED_SECTIONS as readonly string[]).includes(section);
}

/** Canonical hash for a navigation destination. */
export function hashFor(section: NavSection): string {
  return isSupportedSection(section) ? `#/${section}` : `#/unavailable/${section}`;
}

interface ParsedHash {
  /** The input actually was a hash ('#…'), not a bare path. */
  hasHashPrefix: boolean;
  /** Canonical form: a slash immediately follows the '#'. */
  canonical: boolean;
  /** Trimmed, non-empty path segments. */
  segments: string[];
}

/**
 * Split a hash into trimmed, non-empty path segments.
 * Whitespace, repeated slashes, and trailing slashes are tolerated so old
 * bookmarks and hand-typed hashes keep working.
 */
function parseHash(hash: string): ParsedHash {
  let value = hash.trim();
  const hasHashPrefix = value.startsWith('#');
  if (hasHashPrefix) value = value.slice(1).trim();
  const canonical = value.startsWith('/');
  value = value.replace(/^\/+/, '').replace(/\/+$/, '').trim();

  const segments =
    value === ''
      ? []
      : value
          .split('/')
          .map((segment) => segment.trim())
          .filter((segment) => segment.length > 0);

  return { hasHashPrefix, canonical, segments };
}

function unavailableSectionFor(value: string): UnavailableSection | null {
  return (UNAVAILABLE_SECTIONS as readonly string[]).includes(value)
    ? (value as UnavailableSection)
    : null;
}

/**
 * Resolve a window.location.hash (or any hash-shaped string) to a route.
 * Every unrecognized, empty, or malformed hash resolves to Overview, so the UI
 * is never left on a blank screen.
 */
export function routeForHash(hash: string): Route {
  const { hasHashPrefix, canonical, segments } = parseHash(hash);
  const [first, second] = segments;

  // Supported screens: canonical '#/x' or the legacy '#x' form.
  if (
    hasHashPrefix &&
    segments.length === 1 &&
    (first === 'command-center' || first === 'approval-ledger')
  ) {
    return { name: first };
  }

  // Unavailable sections exist only in the canonical '#/unavailable/<section>'
  // form; unknown or non-canonical variants fall back to Overview.
  if (
    canonical &&
    segments.length === 2 &&
    first === 'unavailable' &&
    second !== undefined
  ) {
    const section = unavailableSectionFor(second);
    if (section !== null) return { name: 'unavailable', section };
  }

  return { name: 'command-center' };
}

/** The navigation item that should be highlighted for a route. */
export function activeSectionForRoute(route: Route): NavSection {
  return route.name === 'unavailable' ? route.section : route.name;
}
