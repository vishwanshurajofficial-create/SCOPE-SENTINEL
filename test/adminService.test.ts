/**
 * The admin service: authorisation, isolation, and truthful readiness.
 *
 * FIXTURES. No Forge, no Jira, no Confluence. The transport and the store are local fakes, exactly as
 * in test/policySource.test.ts, so these tests prove the decision logic and nothing about a live
 * installation.
 *
 * The two properties worth more than all the rest:
 *   - a caller cannot address a repository they did not open the page on (the key is hashed from
 *     context, and `save` never accepts a repository);
 *   - a mapping that is saved is not READY until the contract, its changelog provenance, the page
 *     property and the compile all pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describe,
  parseAdminContext,
  readinessOf,
  save,
  validate,
  type AdminContext,
  type AdminDeps,
  type Authorization,
} from '../src/forge/adminService';
import { approvalKey, activeKey, mappingKey, type ConfigStore } from '../src/forge/configRegistry';
import {
  buildApprovalEvent,
  buildApprovedPointer,
  computePolicyDigests,
  ledgerIdentity,
} from '../src/forge/approvalLedger';
import { validateChangeContract } from '../src/core/contract/changeContract';
import type { PolicyTransport } from '../src/forge/policySource';

const WORKSPACE = '{11111111-1111-4111-8111-111111111111}';
const REPOSITORY = '{22222222-2222-4222-8222-222222222222}';
const OTHER_REPOSITORY = '{33333333-3333-4333-8333-333333333333}';
const ACCOUNT = '5b10ac8d82e05b22cc7d4ef5';
const AT = '2026-11-01T09:15:00.000+0000';
const ISSUE = 'GOV-7';
const PAGE = '524291';

const context: AdminContext = { workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY, accountId: ACCOUNT };
const address = { workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY };

/** An in-memory ConfigStore. Keys are what `mappingKey` produces, so isolation is really exercised. */
function store(seed: Record<string, unknown> = {}): ConfigStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>(Object.entries(seed));
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value);
    },
  };
}

const contract = {
  issueKey: ISSUE,
  version: 3,
  authorizedPaths: ['src/**'],
  protectedPaths: [],
  approvedCategories: ['refactor'],
  requiredApprovers: [ACCOUNT],
  expiresAt: '2099-01-01T00:00:00.000Z',
  state: 'ACTIVE',
  // Where the rules page is. The contract names it, and the reader follows it (see readContract).
  policy: { pageId: PAGE },
  authorizedBy: { accountId: ACCOUNT, at: AT, transitionId: '31', status: 'Approved', approvalContractVersion: 3 },
};

const rulesProperty = {
  results: [
    {
      id: 'prop-1',
      key: 'scope-sentinel-rules',
      value: {
        rules: [{ kind: 'PROTECTED_PATH', id: 'no-deep-imports', severity: 'BLOCKING', path: 'src/**' }],
        approval: { approvedBy: ACCOUNT, transitionId: '31', approvedAt: AT, approvalPropertyVersion: 7 },
        approvedStatus: 'Approved',
      },
      version: { number: 7 },
    },
  ],
};

const changelog = {
  isLast: true,
  values: [
    {
      id: '10101',
      author: { accountId: ACCOUNT },
      created: AT,
      items: [{ field: 'status', fieldId: 'status', toString: 'Approved', to: '10001' }],
    },
  ],
};

/** One transport for the whole chain. `overrides` lets a test remove or corrupt one record. */
function transport(
  overrides: { contract?: unknown; changelog?: unknown; rules?: unknown; status?: number; contractStatus?: number } = {},
): PolicyTransport & { calls: string[] } {
  const calls: string[] = [];
  const respond = async (target: { value: string }) => {
    calls.push(target.value);
    // Handle current issue status endpoint: /rest/api/3/issue/{key}?fields=status
    if (target.value.includes('/issue/') && target.value.includes('fields=status')) {
      const match = target.value.match(/\/issue\/([^?]+)\?fields=status/);
      if (match) {
        // Return Approved for any issue key in tests
        return { ok: true, status: 200, json: async () => ({ fields: { status: { name: 'Approved' } } }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    }
    const status = target.value.includes('scope-sentinel-contract')
      ? (overrides.contractStatus ?? overrides.status ?? 200)
      : (overrides.status ?? 200);
    const body = (value: unknown) => ({
      ok: status < 400,
      status,
      json: async () => value,
    });
    if (target.value.includes('/changelog')) return body(overrides.changelog ?? changelog);
    if (target.value.includes('scope-sentinel-contract')) {
      const value = target.value.includes('GOV-8')
        ? {
            ...(overrides.contract as Record<string, unknown> | undefined ?? contract),
            issueKey: 'GOV-8',
            policy: { pageId: '9' },
          }
        : overrides.contract ?? contract;
      return body({ value });
    }
    return body(overrides.rules ?? rulesProperty);
  };
  return { jira: respond, confluence: respond, calls } as PolicyTransport & { calls: string[] };
}

const allow: Authorization = { ok: true };

/** The healthy baseline ledger, built from exactly the source the default transport serves. */
function healthySeed(): Record<string, unknown> {
  const mapping = { issueKey: ISSUE, pageId: PAGE } as const;
  const identity = ledgerIdentity(address, mapping);
  const validated = validateChangeContract(contract);
  const claim = { accountId: ACCOUNT, transitionId: '31', at: AT, approvalPropertyVersion: 7 };
  const source = { pageId: PAGE, propertyKey: 'scope-sentinel-rules', propertyId: 'prop-1', propertyVersion: 7 };
  const rules = rulesProperty.results[0]!.value.rules;
  const digests = computePolicyDigests({
    identity,
    mapping,
    contract: validated,
    approvedStatus: 'Approved',
    approval: claim,
    source,
    rules,
    approvalPropertyVersion: 7,
  });
  const event = buildApprovalEvent({
    identity,
    mapping,
    contract: validated,
    source,
    digests,
    approverAccountId: ACCOUNT,
    at: new Date(AT),
  });
  const pointer = buildApprovedPointer({ identity, approval: event, actorAccountId: ACCOUNT, at: new Date(AT) });
  return {
    [approvalKey(identity.scopeHash, event.approvalId)]: event,
    [activeKey(identity.scopeHash, identity.issueHash)]: pointer,
  };
}

function deps(overrides: Partial<AdminDeps> = {}): AdminDeps & { written: string[] } {
  const written: string[] = [];
  return {
    store: store(healthySeed()),
    transport: transport(),
    authorize: async () => allow,
    now: () => new Date('2026-11-23T00:00:00.000Z'),
    written,
    ...overrides,
  };
}

// ---------------------------------------------------------------- context

test('a context without a repository is refused rather than defaulted', () => {
  assert.equal(parseAdminContext({ workspaceId: WORKSPACE, accountId: ACCOUNT }), null);
  assert.equal(parseAdminContext({ extension: { repository: { uuid: REPOSITORY } }, accountId: ACCOUNT }), null);
  assert.equal(parseAdminContext(undefined), null);
});

test('a malformed repository or workspace UUID is refused, not hashed into a key', () => {
  // "not-a-uuid" would otherwise be a perfectly valid KVS key and a different repository per typo.
  for (const bad of [
    { workspaceId: 'not-a-uuid', extension: { repository: { uuid: REPOSITORY } } },
    { workspaceId: WORKSPACE, extension: { repository: { uuid: '1234' } } },
    { workspaceId: WORKSPACE, extension: { repository: { uuid: '{../../etc}' } } },
  ]) {
    assert.equal(parseAdminContext({ ...bad, accountId: ACCOUNT }), null);
  }
});

test('a valid resolver context yields both UUIDs and the account', () => {
  // The resolver context documented for forge-resolver.md: workspaceId at the top level and the
  // module context under `extension`. This is the shape a repo settings page actually receives.
  assert.deepEqual(
    parseAdminContext({ workspaceId: WORKSPACE, extension: { repository: { uuid: REPOSITORY } }, accountId: ACCOUNT }),
    context,
  );
});

test('a bare UUID is canonicalised, so the same repository cannot have two storage keys', () => {
  const bare = parseAdminContext({
    workspaceId: WORKSPACE.slice(1, -1),
    extension: { repository: { uuid: REPOSITORY } },
    accountId: ACCOUNT,
  });
  assert.deepEqual(bare, context);
});

test('principal.accountId is not the resolver contract and is not actor identity', () => {
  // @forge/resolver adds the top-level accountId from the backend principal. A nested principal in
  // the raw context is not that field; accepting it would be inventing a second identity source.
  const parsed = parseAdminContext({
    workspaceId: WORKSPACE,
    extension: { repository: { uuid: REPOSITORY } },
    principal: { accountId: ACCOUNT },
  });
  assert.equal(parsed?.accountId, undefined);
});

test('a merge-check-shaped context is not accepted as a resolver context', () => {
  assert.equal(
    parseAdminContext({ workspace: { uuid: WORKSPACE }, repository: { uuid: REPOSITORY }, accountId: ACCOUNT }),
    null,
  );
  assert.equal(parseAdminContext({ workspaceId: WORKSPACE, repositoryUuid: REPOSITORY, accountId: ACCOUNT }), null);
});

// ---------------------------------------------------------------- read

test('an unauthenticated caller cannot read or write, and is told why', async () => {
  const anonymous: AdminContext = { workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY };
  assert.equal((await describe(anonymous, deps())).state, 'AUTHORIZATION_DENIED');
  const result = await save(anonymous, { issueKey: ISSUE, pageId: PAGE }, deps());
  assert.equal(result.saved, false);
  assert.equal(result.readiness.state, 'AUTHORIZATION_DENIED');
});

test('the saved mapping is shown as CONFIGURED, and not as ready', async () => {
  const d = deps({ store: store({ [mappingKey(address)]: { issueKey: ISSUE, pageId: PAGE } }) });
  const readiness = await describe(context, d);
  assert.equal(readiness.state, 'CONFIGURED');
  assert.deepEqual(readiness.mapping, { issueKey: ISSUE, pageId: PAGE });
  // The distinction the page exists for: saved is not verified, and opening the page proves nothing.
  assert.match(readiness.detail, /not been verified/);
});

test('nothing stored is NOT_CONFIGURED, and says merges are blocked', async () => {
  const readiness = await describe(context, deps());
  assert.equal(readiness.state, 'NOT_CONFIGURED');
  assert.match(readiness.detail, /blocked/);
});

test('corrupt stored data is NOT_CONFIGURED, and the stored bytes are not echoed back', async () => {
  const d = deps({ store: store({ [mappingKey(address)]: { issueKey: '../../etc/passwd', pageId: PAGE } }) });
  const readiness = await describe(context, d);
  assert.equal(readiness.state, 'NOT_CONFIGURED');
  assert.equal(JSON.stringify(readiness).includes('passwd'), false);
});

test('opening the page performs no product read', async () => {
  // A settings view must not cost four product requests, and must not imply verification it did not do.
  const t = transport();
  await describe(context, deps({ store: store({ [mappingKey(address)]: { issueKey: ISSUE, pageId: PAGE } }), transport: t }));
  assert.deepEqual(t.calls, []);
});

test('readiness is repository-scoped: another repository\'s saved mapping is invisible', async () => {
  const d = deps({ store: store({ [mappingKey({ workspaceUuid: WORKSPACE, repositoryUuid: OTHER_REPOSITORY })]: { issueKey: ISSUE, pageId: PAGE } }) });
  assert.equal((await describe(context, d)).state, 'NOT_CONFIGURED');
});

// ---------------------------------------------------------------- validate

test('a healthy mapping is READY, with what the policy actually contains', async () => {
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, deps());
  assert.equal(readiness.state, 'READY', readiness.detail);
  assert.equal(readiness.policy?.contractId, ISSUE);
  assert.equal(readiness.policy?.ruleCount, 1);
  assert.equal(readiness.policy?.pageVersion, 7, 'the property version, not the page version');
});

test('an invalid issue key or page id is INVALID before any request is made', async () => {
  const t = transport();
  const d = deps({ transport: t });
  for (const proposed of [
    { issueKey: '../../etc', pageId: PAGE },
    { issueKey: ISSUE, pageId: 'not-a-page' },
    { issueKey: ISSUE },
    null,
  ]) {
    const readiness = await validate(context, proposed, d);
    assert.equal(readiness.state, 'INVALID');
  }
  assert.deepEqual(t.calls, [], 'a malformed mapping costs no network');
});

test('a missing Jira issue is INCOMPLETE, not READY and not INVALID', async () => {
  // 404 on the contract property only: the changelog and rules may exist, but the evidence that names
  // the policy has not been provided yet.
  const d = deps({ transport: transport({ contractStatus: 404 }) });
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(readiness.state, 'INCOMPLETE');
  assert.equal(readiness.stage, 'contract-absent');
});

test('a contract that is present but unreadable is INVALID, not INCOMPLETE', async () => {
  const d = deps({ transport: transport({ contractStatus: 500 }) });
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(readiness.state, 'INVALID');
  assert.equal(readiness.stage, 'contract');
});

test('a missing Confluence page property is INCOMPLETE', async () => {
  const d = deps({ transport: transport({ rules: { results: [] } }) });
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(readiness.state, 'INCOMPLETE');
  assert.match(readiness.detail, /no "scope-sentinel-rules" property/);
});

test('a contract with no approved status is INVALID, because the claim cannot be checked', async () => {
  const d = deps({ transport: transport({ contract: { ...contract, authorizedBy: { ...contract.authorizedBy, status: undefined } } }) });
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(readiness.state, 'INVALID');
});

test('an expired contract is INVALID, decided by the injected clock', async () => {
  const d = deps({
    transport: transport({ contract: { ...contract, expiresAt: '2026-11-01T00:00:00.000Z' } }),
    now: () => new Date('2026-11-23T00:00:00.000Z'),
  });
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(readiness.state, 'INVALID');
  assert.match(readiness.detail, /expired/);
});

test('a revoked contract is INVALID', async () => {
  const d = deps({ transport: transport({ contract: { ...contract, state: 'REVOKED' } }) });
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(readiness.state, 'INVALID');
  assert.match(readiness.detail, /REVOKED/);
});

test('an approval that moved the issue to the wrong status is INVALID', async () => {
  // The regression M5 inherited: "a status change" was enough. Here the page must not call it ready.
  const d = deps({
    transport: transport({ rules: { results: [{ ...rulesProperty.results[0], value: { ...rulesProperty.results[0]!.value, approvedStatus: 'Rejected' } }] } }),
  });
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(readiness.state, 'INVALID');
  assert.match(readiness.detail, /moved the issue to the approved status/);
});

test('an approval by an account that never moved the issue is INVALID', async () => {
  const d = deps({ transport: transport({ changelog: { isLast: true, values: [] } }) });
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(readiness.state, 'INVALID');
  assert.match(readiness.detail, /no status change by/);
});

test('a changelog id submitted as a transition id is INVALID', async () => {
  const d = deps({
    transport: transport({
      rules: { results: [{ ...rulesProperty.results[0], value: { ...rulesProperty.results[0]!.value, approval: { approvedBy: ACCOUNT, transitionId: '10101', approvedAt: AT } } }] },
    }),
  });
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(readiness.state, 'INVALID');
  assert.match(readiness.detail, /changelog history id/);
});

test('a page property declaring no rules is INCOMPLETE, never READY', async () => {
  const d = deps({
    transport: transport({ rules: { results: [{ ...rulesProperty.results[0], value: { ...rulesProperty.results[0]!.value, rules: [] } }] } }),
  });
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(readiness.state, 'INCOMPLETE');
});

test('a rule that does not compile is INVALID even with a proven approval', async () => {
  const d = deps({
    transport: transport({
      rules: { results: [{ ...rulesProperty.results[0], value: { ...rulesProperty.results[0]!.value, rules: [{ kind: 'PROTECTED_PATH', id: 'x', severity: 'nonsense', path: 'src/**' }] } }] },
    }),
  });
  const readiness = await validate(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(readiness.state, 'INVALID');
  assert.match(readiness.detail, /does not compile/);
});

test('readiness of a mapping is independent of where it was stored', async () => {
  const readiness = await readinessOf({ issueKey: ISSUE, pageId: PAGE }, deps(), address);
  assert.equal(readiness.state, 'READY');
});

// ---------------------------------------------------------------- save

test('an authorised save persists, and reports what storage actually holds', async () => {
  const d = deps();
  const result = await save(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(result.saved, true);
  assert.deepEqual(await d.store.get(mappingKey(address)), { issueKey: ISSUE, pageId: PAGE });
});

test('a denied caller cannot write, and cannot tell whether the write would have been valid', async () => {
  const d = deps({ authorize: async () => ({ ok: false, reason: 'denied', detail: 'not an administrator' }) });
  const result = await save(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(result.saved, false);
  assert.equal(result.readiness.state, 'AUTHORIZATION_DENIED');
  assert.equal(await d.store.get(mappingKey(address)), undefined);
});

test('an unverifiable authorisation check is reported as such, not as a denial', async () => {
  const d = deps({ authorize: async () => ({ ok: false, reason: 'unverifiable', detail: 'cannot check' }) });
  const result = await save(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(result.saved, false);
  assert.equal(result.readiness.stage, 'unverifiable');
});

test('a mapping that is not READY is not saved, so storage never holds something proven unusable', async () => {
  const d = deps({ transport: transport({ changelog: { isLast: true, values: [] } }) });
  const result = await save(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(result.saved, false);
  assert.equal(result.readiness.state, 'INVALID');
  assert.equal(await d.store.get(mappingKey(address)), undefined);
});

test('an authorised save cannot name another repository, whatever the payload says', async () => {
  const d = deps();
  // Extra fields are how an attacker would try: they are dropped, and the key comes from context.
  const result = await save(
    context,
    { issueKey: ISSUE, pageId: PAGE, workspaceUuid: WORKSPACE, repositoryUuid: OTHER_REPOSITORY },
    d,
  );
  assert.equal(result.saved, true);
  assert.equal(await d.store.get(mappingKey({ workspaceUuid: WORKSPACE, repositoryUuid: OTHER_REPOSITORY })), undefined);
  assert.deepEqual(await d.store.get(mappingKey(address)), { issueKey: ISSUE, pageId: PAGE });
});

test('saving twice is idempotent for the same mapping', async () => {
  const d = deps();
  await save(context, { issueKey: ISSUE, pageId: PAGE }, d);
  const second = await save(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(second.saved, true);
  assert.deepEqual(await d.store.get(mappingKey(address)), { issueKey: ISSUE, pageId: PAGE });
});

test('a later save replaces an earlier one, and the newest mapping is what is read', async () => {
  const d = deps();
  await save(context, { issueKey: ISSUE, pageId: PAGE }, d);
  const second = await save(context, { issueKey: 'GOV-8', pageId: '9' }, d);
  assert.equal(second.saved, true);
  const readiness = await describe(context, d);
  assert.equal(readiness.mapping?.issueKey, 'GOV-8');
});

test('when storage does not return what was written, the save is not reported as configured', async () => {
  // A store that silently drops the value is the shape of a quota or partition fault.
  const d = deps({ store: { get: async () => undefined, set: async () => {} } });
  const result = await save(context, { issueKey: ISSUE, pageId: PAGE }, d);
  assert.equal(result.saved, false);
  assert.match(result.readiness.detail, /could not be read back/);
});

test('a configuration change after a previous validation is detectable: the mapping read back differs', async () => {
  const d = deps();
  await save(context, { issueKey: ISSUE, pageId: PAGE }, d);
  const before = await describe(context, d);
  await save(context, { issueKey: 'GOV-8', pageId: '9' }, d);
  const after = await describe(context, d);
  assert.equal(before.mapping?.issueKey, ISSUE);
  assert.equal(after.mapping?.issueKey, 'GOV-8');
  assert.notEqual(after.mapping?.pageId, before.mapping?.pageId);
});

// ---------------------------------------------------------------- isolation

test('two workspaces reusing one repository UUID get different keys', () => {
  const a = mappingKey({ workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY });
  const b = mappingKey({ workspaceUuid: '{99999999-9999-4999-8999-999999999999}', repositoryUuid: REPOSITORY });
  assert.notEqual(a, b);
});
