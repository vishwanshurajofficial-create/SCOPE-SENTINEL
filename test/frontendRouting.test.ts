/**
 * Frontend routing and mode-metadata contract.
 *
 * routing.ts and modeMeta.ts are pure modules (no React, no DOM, no imports), so
 * the navigation contract can be pinned here with Node's built-in test runner:
 *     node --test test/frontendRouting.test.ts
 *
 * What this protects:
 *   - every hash the shell emits resolves to the screen or unavailable state
 *     it claims to, including legacy and malformed hashes;
 *   - unsupported navigation items never silently land on Overview;
 *   - the runtime-mode labels and descriptions the UI displays are the agreed
 *     copy, with no mode missing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NAV_ITEMS,
  SECTION_LABELS,
  activeSectionForRoute,
  hashFor,
  isSupportedSection,
  routeForHash,
  type UnavailableSection,
} from '../static/scope-sentinel-ui/src/routing';
import { MODE_META, type RuntimeMode } from '../static/scope-sentinel-ui/src/modeMeta';

const UNAVAILABLE_SECTIONS: readonly UnavailableSection[] = [
  'repository-governance',
  'policies-adrs',
  'approvers',
  'pull-requests',
  'evidence-audit',
];

const FALLBACK_ROUTE = { name: 'command-center' } as const;

test('canonical supported hashes resolve to their screens', () => {
  assert.deepEqual(routeForHash('#/command-center'), { name: 'command-center' });
  assert.deepEqual(routeForHash('#/approval-ledger'), { name: 'approval-ledger' });
});

test('canonical unavailable hashes resolve to the matching unavailable section', () => {
  for (const section of UNAVAILABLE_SECTIONS) {
    assert.deepEqual(
      routeForHash(`#/unavailable/${section}`),
      { name: 'unavailable', section },
      `#/unavailable/${section} must not be collapsed to Overview`,
    );
  }
});

test('legacy hashes without the slash still resolve', () => {
  assert.deepEqual(routeForHash('#command-center'), { name: 'command-center' });
  assert.deepEqual(routeForHash('#approval-ledger'), { name: 'approval-ledger' });
});

test('empty, root, and unknown hashes fall back to Overview', () => {
  const hashes = [
    '',
    '   ',
    '#',
    '# ',
    '#/',
    '#/   ',
    '#/unknown',
    '#/unknown/section',
    '#/command-center/extra',
    '#/approval-ledger/extra',
    '#command-centerx',
    '#/approval-ledgerx',
    'command-center',
    'approval-ledger',
    'not-a-hash',
    '#unavailable/approvers',
    '#/unavailable',
    '#/unavailable/',
    '#/unavailable/unknown-section',
    '#/unavailable/command-center',
    '#/unavailable/approval-ledger',
    '#/unavailable/evidence-audit/extra',
    '#/unavailable/approvers%20',
  ];

  for (const hash of hashes) {
    assert.deepEqual(
      routeForHash(hash),
      FALLBACK_ROUTE,
      `expected Overview fallback for ${JSON.stringify(hash)}`,
    );
  }
});

test('parsing tolerates surrounding whitespace and trailing slashes', () => {
  assert.deepEqual(routeForHash('  #/command-center/  '), { name: 'command-center' });
  assert.deepEqual(routeForHash('#/approval-ledger/'), { name: 'approval-ledger' });
  assert.deepEqual(routeForHash(' #command-center '), { name: 'command-center' });
  assert.deepEqual(routeForHash(' #approval-ledger/ '), { name: 'approval-ledger' });
  assert.deepEqual(routeForHash('#/unavailable/approvers/'), {
    name: 'unavailable',
    section: 'approvers',
  });
  assert.deepEqual(routeForHash('  #/unavailable/pull-requests/  '), {
    name: 'unavailable',
    section: 'pull-requests',
  });
});

test('hashFor emits the canonical hash for supported sections', () => {
  assert.equal(hashFor('command-center'), '#/command-center');
  assert.equal(hashFor('approval-ledger'), '#/approval-ledger');
});

test('hashFor emits the canonical unavailable hash for every unavailable section', () => {
  for (const section of UNAVAILABLE_SECTIONS) {
    assert.equal(hashFor(section), `#/unavailable/${section}`);
  }
});

test('hashFor → routeForHash round-trips all seven nav sections', () => {
  assert.equal(NAV_ITEMS.length, 7, 'round-trip test must cover every nav item');

  for (const item of NAV_ITEMS) {
    const hash = hashFor(item.key);
    const route = routeForHash(hash);

    assert.equal(
      activeSectionForRoute(route),
      item.key,
      `${hash} must highlight ${item.key}`,
    );

    if (isSupportedSection(item.key)) {
      assert.deepEqual(route, { name: item.key }, `${hash} must resolve to its screen`);
    } else {
      assert.deepEqual(
        route,
        { name: 'unavailable', section: item.key },
        `${hash} must resolve to its unavailable state, never Overview`,
      );
    }
  }
});

test('activeSectionForRoute returns the screen name or the unavailable section', () => {
  assert.equal(activeSectionForRoute({ name: 'command-center' }), 'command-center');
  assert.equal(activeSectionForRoute({ name: 'approval-ledger' }), 'approval-ledger');

  for (const section of UNAVAILABLE_SECTIONS) {
    assert.equal(activeSectionForRoute({ name: 'unavailable', section }), section);
  }
});

test('isSupportedSection is true exactly for the two implemented screens', () => {
  for (const item of NAV_ITEMS) {
    const expected = item.key === 'command-center' || item.key === 'approval-ledger';
    assert.equal(isSupportedSection(item.key), expected, `isSupportedSection(${item.key})`);
  }
});

test('NAV_ITEMS lists the seven sections in the agreed order, labels, and icons', () => {
  assert.deepEqual(
    NAV_ITEMS.map((item) => item.key),
    [
      'command-center',
      'repository-governance',
      'policies-adrs',
      'approvers',
      'approval-ledger',
      'pull-requests',
      'evidence-audit',
    ],
  );
  assert.deepEqual(
    NAV_ITEMS.map((item) => item.label),
    [
      'Overview',
      'Repository Governance',
      'Policies & ADRs',
      'Approvers',
      'Approval Ledger',
      'Pull Requests',
      'Evidence & Audit',
    ],
  );
  assert.deepEqual(
    NAV_ITEMS.map((item) => item.icon),
    ['radar', 'account_tree', 'policy', 'how_to_reg', 'receipt_long', 'merge_type', 'fact_check'],
  );
});

test('every nav item has a unique hash that maps to a route, and labels agree with the route table', () => {
  const seenHashes = new Set<string>();

  for (const item of NAV_ITEMS) {
    assert.equal(SECTION_LABELS[item.key], item.label, `label drift for ${item.key}`);

    const hash = hashFor(item.key);
    assert.ok(hash.startsWith('#/'), `${hash} must be a canonical hash`);
    assert.equal(seenHashes.has(hash), false, `duplicate hash ${hash} for ${item.key}`);
    seenHashes.add(hash);

    const route = routeForHash(hash);
    assert.ok(route, `${hash} must map to a route`);
    assert.equal(activeSectionForRoute(route), item.key, `${hash} must highlight ${item.key}`);
  }

  assert.equal(seenHashes.size, NAV_ITEMS.length);
  assert.deepEqual(
    Object.keys(SECTION_LABELS).sort(),
    NAV_ITEMS.map((item) => item.key).sort(),
    'SECTION_LABELS must cover exactly the nav sections',
  );
});

test('malformed input never throws and always yields a usable route', () => {
  const inputs: unknown[] = [
    '#/unavailable/../../etc/passwd',
    '#/unavailable/APPROVERS',
    '#/command-center#fragment',
    '##/command-center',
    '#/unavailable/approvers?x=1',
    '\u0000',
    '🚀',
  ];

  for (const input of inputs) {
    const route = routeForHash(String(input));
    assert.equal(route.name, 'command-center', `${JSON.stringify(String(input))} must fall back`);
  }
});

// ---------------------------------------------------------------------------
// modeMeta.ts
// ---------------------------------------------------------------------------

const EXPECTED_MODES: readonly RuntimeMode[] = [
  'LOCAL_DEMO',
  'FORGE_HOSTED',
  'HOST_UNAVAILABLE',
  'UNKNOWN',
];

const EXPECTED_MODE_META: Record<RuntimeMode, (typeof MODE_META)[RuntimeMode]> = {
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

test('MODE_META contains exactly the four runtime modes', () => {
  assert.deepEqual(Object.keys(MODE_META).sort(), [...EXPECTED_MODES].sort());
  assert.equal(Object.keys(MODE_META).length, 4);
});

test('MODE_META labels are exact for every mode', () => {
  assert.equal(MODE_META.LOCAL_DEMO.label, 'LOCAL_DEMO');
  assert.equal(MODE_META.FORGE_HOSTED.label, 'FORGE_HOSTED');
  assert.equal(MODE_META.HOST_UNAVAILABLE.label, 'HOST_UNAVAILABLE');
  assert.equal(MODE_META.UNKNOWN.label, 'UNKNOWN');
});

test('MODE_META is complete: exact copy for all four fields of every mode', () => {
  for (const mode of EXPECTED_MODES) {
    assert.deepEqual(MODE_META[mode], EXPECTED_MODE_META[mode], `metadata drift for ${mode}`);
  }
});

test('MODE_META strings are non-empty and fail-closed modes advertise no data', () => {
  for (const mode of EXPECTED_MODES) {
    const meta = MODE_META[mode];
    for (const field of ['label', 'envLabel', 'description', 'sessionLabel'] as const) {
      assert.equal(typeof meta[field], 'string', `${mode}.${field} must be a string`);
      assert.ok(meta[field].trim().length > 0, `${mode}.${field} must not be empty`);
    }
  }

  // Fail-closed modes must never promise sample or backend data.
  for (const mode of ['HOST_UNAVAILABLE', 'UNKNOWN'] as const) {
    const description = MODE_META[mode].description.toLowerCase();
    assert.ok(description.includes('no backend'), `${mode} must state that no backend data is used`);
    assert.ok(description.includes('no sample'), `${mode} must state that no sample data is shown`);
  }

  // Only LOCAL_DEMO may say sample data is shown, and only it may say no backend calls.
  assert.ok(MODE_META.LOCAL_DEMO.description.includes('Sample governance data only'));
  assert.ok(MODE_META.LOCAL_DEMO.description.includes('no backend calls'));
});
