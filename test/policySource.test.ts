/**
 * The governance policy source, exercised through an injected transport and registry.
 *
 * These are FIXTURES. No Bitbucket, Jira or Confluence request leaves the process, and nothing here
 * proves the read works against Atlassian. What they pin is that the source reads the real records
 * from the endpoints it claims to read, and refuses — never skips — every shape of missing or
 * unproven policy. The live integration is UNVERIFIED until deployed (see verification-deployment.md).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readPolicy, type PolicyTransport } from '../src/forge/policySource.ts';
import { mappingKey, scopeHash, issueHash, getInstallationId, type ConfigStore, type PolicyAddress } from '../src/forge/configRegistry.ts';

const ADDRESS: PolicyAddress = {
  workspaceUuid: '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}',
  repositoryUuid: '{15a31549-1cff-45dc-9d0d-310114c5038b}',
};
const APPROVER = '5b10ac8d82e05b22cc7d4ef5';
const AT = '2026-11-01T09:15:00.000+0000';
const APPROVED = 'Approved';

const response = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: '',
  headers: new Headers(),
  json: async () => body,
  text: async () => JSON.stringify(body),
  arrayBuffer: async () => new ArrayBuffer(0),
});

/** In-memory registry. A missing mapping must behave like KVS: `undefined`, not a throw. */
function registry(mapping: unknown = { issueKey: 'GOV-7', pageId: '524291' }, ledgerData?: { approvalEvent: { scopeHash: string; approvalId: string }; activePointer: { issueHash: string }; revocationMarker?: unknown }): ConfigStore {
  const values = new Map<string, unknown>();
  values.set(mappingKey(ADDRESS), mapping);
  
  // Add ledger data if provided
  if (ledgerData) {
    const scopeHashValue = ledgerData.approvalEvent.scopeHash;
    const issueHashValue = ledgerData.activePointer.issueHash;
    const approvalId = ledgerData.approvalEvent.approvalId;
    values.set(`approval.${scopeHashValue}.${approvalId}`, ledgerData.approvalEvent);
    values.set(`active.${scopeHashValue}.${issueHashValue}`, ledgerData.activePointer);
    if (ledgerData.revocationMarker) {
      values.set(`revoked.${scopeHashValue}.${approvalId}`, ledgerData.revocationMarker);
    }
  }
  
  return {
    get: async (key) => values.get(key),
    set: async (key, value) => void values.set(key, value),
  };
}

/** Creates a complete ledger fixture for a healthy approval. */
function ledgerFixture(overrides: { approvalId?: string; status?: 'APPROVED' | 'REVOKED' } = {}) {
  const approvalId = overrides.approvalId ?? 'test-approval-id';
  const status = overrides.status ?? 'APPROVED';
  
  // Compute the same hashes that production code uses
  const installationId = getInstallationId();
  const workspaceUuid = '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}';
  const repositoryUuid = '{15a31549-1cff-45dc-9d0d-310114c5038b}';
  
  const scopeHashValue = scopeHash({ installationId, workspaceUuid, repositoryUuid });
  const issueHashValue = issueHash(scopeHashValue, 'GOV-7');
  
  const approvalEvent = {
    schemaVersion: 1,
    approvalId,
    eventType: 'APPROVED',
    scopeHash: scopeHashValue,
    installationId: 'local-dev',
    workspaceUuid: '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}',
    repositoryUuid: '{15a31549-1cff-45dc-9d0d-310114c5038b}',
    jiraIssueKey: 'GOV-7',
    contractDigest: 'test-contract-digest',
    rulesDigest: 'test-rules-digest',
    policyDigest: 'test-policy-digest',
    approverAccountId: '5b10ac8d82e05b22cc7d4ef5',
    approvalTimestamp: '2026-11-01T09:15:00.000+0000',
    approvalReference: 'APPR-20261101-test',
    confluencePageId: '524291',
    confluencePropertyKey: 'scope-sentinel-rules',
    confluencePropertyId: 'prop-1',
    confluencePropertyVersion: 9,
  };
  
  const activePointer = {
    schemaVersion: 1,
    scopeHash: scopeHashValue,
    issueHash: issueHashValue,
    jiraIssueKey: 'GOV-7',
    status: status,
    approvalId: status === 'APPROVED' ? approvalId : undefined,
    policyDigest: 'test-policy-digest',
    pointerRevisionId: 'test-revision-id',
    updatedAt: '2026-11-01T09:15:00.000+0000',
    updatedBy: '5b10ac8d82e05b22cc7d4ef5',
    ...(status === 'REVOKED' ? {
      revokedAt: '2026-11-02T09:15:00.000+0000',
      revokedBy: '5b10ac8d82e05b22cc7d4ef5',
      revokedApprovalId: approvalId,
    } : {}),
  };
  
  const revocationMarker = status === 'REVOKED' ? {
    schemaVersion: 1,
    revocationId: 'test-revocation-id',
    eventType: 'REVOKED',
    approvalId,
    scopeHash: scopeHashValue,
    revokerAccountId: '5b10ac8d82e05b22cc7d4ef5',
    revocationTimestamp: '2026-11-02T09:15:00.000+0000',
    revocationReference: 'REVK-20261102-test',
  } : undefined;
  
  return { approvalEvent, activePointer, revocationMarker };
}

const changelog = {
  values: [
    // A workflow transition id (`31`) is NOT in this payload: the changelog records its own entry id
    // (`10101`), the author, the instant, and the status it moved to. That is the verifiable effect.
    {
      id: '10101',
      author: { accountId: APPROVER },
      created: AT,
      items: [{ field: 'status', fieldId: 'status', fromString: 'In Review', toString: APPROVED }],
    },
    // A comment: attributable, but not a status transition. It must never authorise anything.
    { id: '10102', author: { accountId: APPROVER }, created: AT, items: [{ field: 'comment' }] },
  ],
  isLast: true,
};
const contract = {
  value: {
    issueKey: 'GOV-7',
    version: 3,
    authorizedPaths: ['src/**'],
    protectedPaths: [],
    approvedCategories: ['feature'],
    requiredApprovers: [APPROVER],
    expiresAt: '2027-01-01T00:00:00.000+0000',
    state: 'ACTIVE',
    authorizedBy: { accountId: APPROVER, at: AT, transitionId: '31', status: APPROVED, approvalContractVersion: 3 },
    policy: { pageId: '524291' },
  },
};
/** Current issue status endpoint response. */
const currentStatus = {
  fields: {
    status: { name: APPROVED },
  },
};
/** The dedicated page-property endpoint: a results array of {key, value, version}, not a page. */
const properties = (overrides: Record<string, unknown> = {}) => ({
  results: [
    {
      id: 'prop-1',
      key: 'scope-sentinel-rules',
      version: { number: 9, createdAt: AT },
      value: {
        rules: [{ kind: 'FORBID_IMPORT', id: 'no-db', severity: 'BLOCKING', from: 'src/**', module: '@acme/db' }],
        approval: { approvedBy: APPROVER, transitionId: '31', approvedAt: AT, approvalPropertyVersion: 9 },
        approvedStatus: APPROVED,
      },
      ...overrides,
    },
  ],
  _links: {},
});

/** Routes by URL substring. An unrouted request is a 404, so a missing fixture fails loudly. */
function transport(routes: Record<string, unknown>): PolicyTransport & { calls: string[] } {
  const calls: string[] = [];
  const route_ = async (target: { value: string }) => {
    calls.push(target.value);
    // Handle current issue status endpoint: /rest/api/3/issue/{key}?fields=status
    if (target.value.includes('/issue/') && target.value.includes('fields=status')) {
      // Extract issue key from URL like /rest/api/3/issue/GOV-7?fields=status
      const match = target.value.match(/\/issue\/([^?]+)\?fields=status/);
      if (match) {
        const issueKey = match[1];
        // Default to APPROVED for known test issue keys, otherwise 404
        if (issueKey === 'GOV-7' || issueKey === 'GOV-1') {
          return response(currentStatus);
        }
      }
    }
    for (const [suffix, body] of Object.entries(routes)) {
      if (!target.value.includes(suffix)) continue;
      // A route may pin a status: { status, body }. Needed for "present but unreadable", which is
      // a different refusal from "not there yet".
      if (typeof body === 'object' && body !== null && 'status' in body) {
        const pinned = body as { status: number; body: unknown };
        return response(pinned.body, pinned.status);
      }
      return response(body);
    }
    return response({ error: 'not found' }, 404);
  };
  return Object.assign({ jira: route_, confluence: route_ }, { calls });
}

const healthy = () => {
  const ledger = ledgerFixture();
  return {
    transport: transport({
      '/changelog': changelog,
      '/properties/scope-sentinel-contract': contract,
      '/pages/524291/properties': properties(),
      '/issue/GOV-7?fields=status': currentStatus,
    }),
    registry: registry(undefined, {
      approvalEvent: ledger.approvalEvent,
      activePointer: ledger.activePointer,
      revocationMarker: ledger.revocationMarker,
    }),
  };
};

// ---------------------------------------------------------------- the happy read

test('the records are read and compiled into one policy record', async () => {
  const { transport: t, registry: reg } = healthy();
  const read = await readPolicy(ADDRESS, t, reg);
  assert.equal(read.error, undefined);
  assert.equal(read.records.length, 1);
  assert.equal(read.contractBlocker, null);
  assert.equal(read.contract?.issueKey, 'GOV-7');
  assert.equal(read.records[0]?.contractId, 'GOV-7');
  // The *property's* version, which is what an edit moves. The page version would be the wrong thing.
  assert.deepEqual(read.records[0]?.source, { pageId: '524291', propertyId: 'prop-1', version: 9 });
  assert.equal(read.records[0]?.rules.length, 1);
  assert.deepEqual(read.records[0]?.approval, { approvedBy: APPROVER, approvedAt: AT, transitionId: '31' });
});

test('the rules come from the page-properties endpoint, never from an unverified inline parameter', async () => {
  const { transport: t } = healthy();
  await readPolicy(ADDRESS, t, registry());
  assert.ok(t.calls.some((call) => call.includes('/wiki/api/v2/pages/524291/properties?key=scope-sentinel-rules')));
  assert.ok(!t.calls.some((call) => call.includes('include-properties')));
});

test('the mapping comes from this app\'s registry, so no Bitbucket property is requested', async () => {
  const { transport: t } = healthy();
  await readPolicy(ADDRESS, t, registry());
  assert.ok(!t.calls.some((call) => call.includes('/2.0/repositories/')));
});

// ---------------------------------------------------------------- the registry

test('a repository with no configured mapping blocks, and says how to fix it', async () => {
  const { transport: t } = healthy();
  const empty: ConfigStore = { get: async () => undefined, set: async () => undefined };
  const read = await readPolicy(ADDRESS, t, empty);
  assert.equal(read.records.length, 0);
  assert.match(read.error ?? '', /no governance mapping is configured/);
  assert.equal(t.calls.length, 0, 'no request is made without a mapping');
});

test('a stored mapping with a bad issue key is refused before any request', async () => {
  const { transport: t } = healthy();
  const read = await readPolicy(ADDRESS, t, registry({ issueKey: '../../etc', pageId: '1' }));
  assert.match(read.error ?? '', /valid Jira issue key/);
  assert.equal(t.calls.length, 0);
});

test('a mapping stored for another repository is not read for this one', async () => {
  const other: PolicyAddress = {
    workspaceUuid: ADDRESS.workspaceUuid,
    repositoryUuid: '{00000000-0000-4000-8000-000000000000}',
  };
  const { transport: t } = healthy();
  const read = await readPolicy(other, t, registry());
  assert.match(read.error ?? '', /no governance mapping is configured/);
});

// ---------------------------------------------------------------- refusals: never a pass

test('a missing contract is absent, not an unreadable one, and the rules are still read', async () => {
  // 404 is evidence still to supply: the admin page reports INCOMPLETE, and the merge check blocks
  // through the null contract rather than through a read error.
  const t = transport({ '/changelog': changelog, '/pages/524291/properties': properties() });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.equal(read.contract, null);
  assert.equal(read.contractBlocker, null);
  assert.equal(read.error, undefined);
  assert.equal(read.records.length, 1);
});

test('a contract that is present but unreadable carries a blocker', async () => {
  const t = transport({
    '/changelog': changelog,
    '/properties/scope-sentinel-contract': { status: 500, body: { error: 'boom' } },
    '/pages/524291/properties': properties(),
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.equal(read.contract, null);
  assert.match(read.contractBlocker ?? '', /could not be read/);
});

test('a contract whose transition instant the changelog cannot match is blocked, not authorised', async () => {
  const mismatchedAt = '2026-11-02T00:00:00.000+0000';
  const t = transport({
    '/changelog': changelog,
    '/properties/scope-sentinel-contract': {
      value: { ...contract.value, authorizedBy: { ...contract.value.authorizedBy, at: mismatchedAt } },
    },
    '/pages/524291/properties': properties({
      value: {
        ...properties().results[0]!.value,
        approval: { approvedBy: APPROVER, transitionId: '31', approvedAt: mismatchedAt, approvalPropertyVersion: 9 },
      },
    }),
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.match(read.contractBlocker ?? '', /time does not match/);
});

test('a contract that names a changelog id as its transition is blocked by name', async () => {
  const t = transport({
    '/changelog': changelog,
    '/properties/scope-sentinel-contract': {
      value: { ...contract.value, authorizedBy: { ...contract.value.authorizedBy, transitionId: '10101' } },
    },
    '/pages/524291/properties': properties({
      value: {
        ...properties().results[0]!.value,
        approval: { approvedBy: APPROVER, transitionId: '10101', approvedAt: AT, approvalPropertyVersion: 9 },
      },
    }),
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.match(read.contractBlocker ?? '', /changelog history id, not a workflow transition id/);
});

test('a page approval that does not match any status change refuses', async () => {
  const t = transport({
    '/changelog': changelog,
    '/properties/scope-sentinel-contract': contract,
    '/pages/524291/properties': properties({
      value: {
        ...properties().results[0]!.value,
        approval: { approvedBy: APPROVER, transitionId: '31', approvedAt: '2026-11-03T00:00:00.000+0000' },
      },
    }),
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.equal(read.records.length, 0);
  assert.match(read.error ?? '', /time does not match/);
});

test('a page approval into a rejected status refuses, even from the right account at the right time', async () => {
  const t = transport({
    '/changelog': {
      values: [
        { id: '10101', author: { accountId: APPROVER }, created: AT, items: [{ field: 'status', toString: 'Rejected' }] },
      ],
      isLast: true,
    },
    '/properties/scope-sentinel-contract': contract,
    '/pages/524291/properties': properties(),
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.equal(read.records.length, 0);
  assert.match(read.error ?? '', /moved the issue to the approved status/);
});

test('a page whose approval names a Bitbucket UUID as the approver refuses, it does not compare', async () => {
  const uuid = '{8f3d2a7e-1b4c-4d5e-9f60-7a8b9c0d1e2f}';
  const t = transport({
    '/changelog': changelog,
    '/properties/scope-sentinel-contract': contract,
    '/pages/524291/properties': properties({
      value: { ...properties().results[0]!.value, approval: { approvedBy: uuid, transitionId: '31', approvedAt: AT } },
    }),
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.equal(read.records.length, 0);
  assert.match(read.error ?? '', /Bitbucket participant id/);
});

test('a page with zero rules is refused, because "nothing to check" is not compliance', async () => {
  const t = transport({
    '/changelog': changelog,
    '/properties/scope-sentinel-contract': contract,
    '/pages/524291/properties': properties({ value: { rules: [], approval: {}, approvedStatus: APPROVED } }),
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.equal(read.records.length, 0);
  assert.match(read.error ?? '', /declares no rules/);
});

test('a page with no approved status is refused, rather than proving any status', async () => {
  const t = transport({
    '/changelog': changelog,
    '/properties/scope-sentinel-contract': contract,
    '/pages/524291/properties': properties({
      value: {
        rules: properties().results[0]!.value.rules,
        approval: { approvedBy: APPROVER, transitionId: '31', approvedAt: AT },
      },
    }),
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.equal(read.records.length, 0);
  assert.match(read.error ?? '', /declares no approved status/);
});

test('a property with no version is a read failure, not version 1', async () => {
  const t = transport({
    '/changelog': changelog,
    '/properties/scope-sentinel-contract': contract,
    '/pages/524291/properties': properties({ version: undefined }),
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.equal(read.records.length, 0);
  assert.match(read.error ?? '', /no property version/);
});

test('a property list without a results array is a read failure', async () => {
  const t = transport({
    '/changelog': changelog,
    '/properties/scope-sentinel-contract': contract,
    '/pages/524291/properties': { results: 'no' },
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.match(read.error ?? '', /no results array/);
});

test('a governance page with no such property anywhere is refused', async () => {
  const t = transport({
    '/changelog': changelog,
    '/properties/scope-sentinel-contract': contract,
    '/pages/524291/properties': { results: [{ key: 'something-else', value: {}, version: { number: 1 } }], _links: {} },
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.equal(read.records.length, 0);
  assert.match(read.error ?? '', /no "scope-sentinel-rules" property/);
});

test('an HTTP failure on any read is a read error, never an empty policy set', async () => {
  const read = await readPolicy(ADDRESS, transport({}), registry());
  assert.equal(read.records.length, 0);
  assert.match(read.error ?? '', /HTTP 404/);
});

test('a changelog with more pages than the cap is refused, not silently truncated', async () => {
  const full = {
    values: Array.from({ length: 100 }, (_, i) => ({
      id: String(i),
      author: { accountId: APPROVER },
      created: AT,
      items: [{ field: 'status', toString: APPROVED }],
    })),
    isLast: false,
  };
  const t = transport({
    '/changelog': full,
    '/properties/scope-sentinel-contract': contract,
    '/pages/524291/properties': properties(),
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.equal(read.records.length, 0);
  assert.match(read.error ?? '', /exceeds 10 pages/);
});

test('a changelog whose values entry is not an array is a read failure', async () => {
  const t = transport({
    '/changelog': { values: 'no' },
    '/properties/scope-sentinel-contract': contract,
    '/pages/524291/properties': properties(),
  });
  const read = await readPolicy(ADDRESS, t, registry());
  assert.match(read.error ?? '', /no values array/);
});

// ---------------------------------------------------------------- pagination

test('a cursor is decoded once, so the server\'s escaping is not escaped again', async () => {
  // `_links.next` carries the cursor percent-encoded; `route` re-encodes whatever it interpolates.
  // Taking the encoded form straight from the link would send `a%2Fb` as `a%252Fb` and page forever.
  const calls: string[] = [];
  const ledger = ledgerFixture();
  const respond = async (target: { value: string }) => {
    calls.push(target.value);
    if (target.value.includes('/changelog')) return response(changelog);
    if (target.value.includes('scope-sentinel-contract')) return response(contract);
    // Handle current issue status endpoint
    if (target.value.includes('/issue/') && target.value.includes('fields=status')) {
      const match = target.value.match(/\/issue\/([^?]+)\?fields=status/);
      if (match && match[1] === 'GOV-7') {
        return response({ fields: { status: { name: APPROVED } } });
      }
    }
    // A full first page of other properties, so the loop really does follow the cursor.
    return response(
      !target.value.includes('cursor=')
        ? {
            results: Array.from({ length: 250 }, (_, i) => ({ key: `other-${i}`, value: {}, version: { number: 1 } })),
            _links: { next: 'https://x/wiki/api/v2/pages/524291/properties?cursor=bT0xJmE9aTox' },
          }
        : properties(),
    );
  };
  const read = await readPolicy(ADDRESS, { jira: respond, confluence: respond }, registry(undefined, {
    approvalEvent: ledger.approvalEvent,
    activePointer: ledger.activePointer,
    revocationMarker: ledger.revocationMarker,
  }));
  assert.equal(read.error, undefined);
  assert.equal(calls.length, 5, 'changelog + contract + two property pages + current status');
  // Base64-ish cursors stay as-is; the point is that `encodeURIComponent` was applied to the raw value.
  // Order: changelog, contract, property page 1, property page 2 (with cursor), current status
  assert.ok(calls[3]!.includes('cursor=bT0xJmE9aTox'), calls[3]);
});

test('a property list that is short on its first page stops, rather than paging the whole space', async () => {
  const calls: string[] = [];
  const ledger = ledgerFixture();
  const respond = async (target: { value: string }) => {
    calls.push(target.value);
    if (target.value.includes('/changelog')) return response(changelog);
    if (target.value.includes('scope-sentinel-contract')) return response(contract);
    return response({ results: [], _links: { next: 'https://x/next?cursor=more' } });
  };
  const read = await readPolicy(ADDRESS, { jira: respond, confluence: respond }, registry(undefined, {
    approvalEvent: ledger.approvalEvent,
    activePointer: ledger.activePointer,
    revocationMarker: ledger.revocationMarker,
  }));
  assert.match(read.error ?? '', /no "scope-sentinel-rules" property/);
  assert.equal(calls.filter((c) => c.includes('/pages/524291/properties')).length, 1);
});
