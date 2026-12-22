/**
 * Approval-flow regression tests against the PRODUCTION admin service.
 *
 * Everything here runs through `validate`, `save`, `initializeApprovers`, `addApprover`,
 * `removeApprover`, `approveCurrentPolicy`, `revokeCurrentApproval`, `getApprovalStatus` and
 * `readinessOf`. The only test doubles are:
 *   - an in-memory ConfigStore with the two documented key policies (FAIL_IF_EXISTS / OVERRIDE) and
 *     deterministic hooks so a write or readback can be made to fail at an exact boundary;
 *   - a PolicyTransport serving frozen Jira/Confluence fixtures (mutable only to simulate an edit
 *     after approval);
 *   - a `now` clock fixed at 2026-12-01T12:00:00Z;
 *   - an `authorize` callback backed by a mutable set, so administrator authority can be withdrawn
 *     between the start of an operation and its commit boundary.
 *
 * No Forge runtime, no network, no sleeps, no timers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  activeKey,
  addApprover,
  approveCurrentPolicy,
  approversKey,
  describe,
  getApprovalStatus,
  getInstallationId,
  initializeApprovers,
  issueHash,
  mappingKey,
  readinessOf,
  removeApprover,
  revokedKey,
  revokeCurrentApproval,
  save,
  scopeHash,
  validate,
  type AdminContext,
  type AdminDeps,
  type Readiness,
} from '../src/forge/adminService';
import type { ApprovalEvent, ConfigStore, Mapping, PolicyAddress } from '../src/forge/configRegistry';
import {
  buildRevocationEvent,
  buildRevokedPointer,
  ledgerIdentity,
} from '../src/forge/approvalLedger';
import { readPolicy, type PolicyTransport } from '../src/forge/policySource';
import { createAdminHandlers } from '../src/forge/resolver';

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

const WORKSPACE = '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}';
const REPOSITORY = '{15a31549-1cff-45dc-9d0d-310114c5038b}';
const OTHER_REPOSITORY = '{0451e6b9-3f52-4d17-9a5b-6c8e2f1d7a40}';

const APPROVER = '5b10ac8d82e05b22cc7d4ef5';
const SECOND_APPROVER = '5b10ac8d82e05b22cc7d4ef6';
const ADMIN = '5b10ac8d82e05b22cc7d4ef7';
const OUTSIDER = '5b10ac8d82e05b22cc7d4ef8';

const MAPPING: Mapping = { issueKey: 'GOV-7', pageId: '524291' };
const ADDRESS: PolicyAddress = { workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY };

/** The instant of the Jira authorisation and the Confluence approval claim. */
const APPROVED_AT = '2026-11-01T09:15:00.000+0000';
const EXPIRES_AT = '2027-01-01T00:00:00.000+0000';
const NOW = new Date('2026-12-01T12:00:00.000Z');
const NOW_ISO = NOW.toISOString();

const RULE: Record<string, unknown> = {
  kind: 'FORBID_IMPORT',
  id: 'no-db',
  severity: 'BLOCKING',
  from: 'src/**',
  module: '@acme/db',
};
const MODIFIED_RULE: Record<string, unknown> = { ...RULE, id: 'no-orm', module: '@acme/orm' };

const authorizedBy = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  accountId: APPROVER,
  at: APPROVED_AT,
  transitionId: '31',
  status: 'Approved',
  approvalContractVersion: 3,
  ...overrides,
});

const contractValue = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  issueKey: MAPPING.issueKey,
  version: 3,
  authorizedPaths: ['src/**'],
  protectedPaths: [],
  approvedCategories: ['feature'],
  requiredApprovers: [APPROVER],
  expiresAt: EXPIRES_AT,
  state: 'ACTIVE',
  authorizedBy: authorizedBy(),
  policy: { pageId: MAPPING.pageId },
  ...overrides,
});

const approvalValue = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  approvedBy: APPROVER,
  transitionId: '31',
  approvedAt: APPROVED_AT,
  approvalPropertyVersion: 9,
  ...overrides,
});

const rulesProperty = (
  rules: readonly unknown[] = [RULE],
  approval: Record<string, unknown> = approvalValue(),
  propertyVersion = 9,
  approvedStatus = 'Approved',
): { results: unknown[] } => ({
  results: [
    {
      id: 'prop-1',
      key: 'scope-sentinel-rules',
      version: { number: propertyVersion, createdAt: APPROVED_AT },
      value: { rules, approval, approvedStatus },
    },
  ],
});

const changelogValue = (): { values: unknown[]; isLast: boolean } => ({
  values: [
    {
      id: '10101',
      author: { accountId: APPROVER },
      created: APPROVED_AT,
      items: [{ field: 'status', toString: 'Approved' }],
    },
  ],
  isLast: true,
});

interface Fixtures {
  contract: Record<string, unknown>;
  changelog: { values: unknown[]; isLast: boolean };
  properties: { results: unknown[] };
  currentStatus: string;
}

const defaultFixtures = (): Fixtures => ({
  contract: contractValue(),
  changelog: changelogValue(),
  properties: rulesProperty(),
  currentStatus: 'Approved',
});

type TestTransport = PolicyTransport & { calls: string[] };

function createTransport(fixtures: Fixtures): TestTransport {
  const calls: string[] = [];
  const respond = async (body: unknown, status = 200): Promise<Response> =>
    ({
      ok: status >= 200 && status < 300,
      status,
      statusText: '',
      headers: new Headers(),
      json: async () => body,
      text: async () => JSON.stringify(body),
      arrayBuffer: async () => new ArrayBuffer(0),
    }) as unknown as Response;
  const handle = async (target: { value: string }): Promise<Response> => {
    const path = target.value;
    calls.push(path);
    if (path.includes('/changelog?')) return respond(fixtures.changelog);
    if (path.endsWith('/properties/scope-sentinel-contract')) return respond({ value: fixtures.contract });
    if (path.includes(`/pages/${MAPPING.pageId}/properties`)) return respond(fixtures.properties);
    if (path.includes('fields=status')) return respond({ fields: { status: { name: fixtures.currentStatus } } });
    return respond({ errorMessages: ['fixture route not found'] }, 404);
  };
  return { jira: handle, confluence: handle, calls };
}

// ---------------------------------------------------------------------------------------------
// In-memory KVS
// ---------------------------------------------------------------------------------------------

interface StoreHooks {
  beforeGet?: (key: string) => void;
  afterGet?: (key: string, value: unknown) => void;
  beforeSet?: (key: string, value: unknown, options: Record<string, unknown> | undefined) => void;
  afterSet?: (key: string, value: unknown, options: Record<string, unknown> | undefined) => void;
}

interface TestStore extends ConfigStore {
  rows: Map<string, unknown>;
  hooks: StoreHooks;
  gets: string[];
  sets: { key: string; options: Record<string, unknown> | undefined }[];
}

function clone<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

function createStore(seed: Record<string, unknown> = {}): TestStore {
  const rows = new Map<string, unknown>(Object.entries(seed).map(([key, value]) => [key, clone(value)]));
  const hooks: StoreHooks = {};
  const gets: string[] = [];
  const sets: { key: string; options: Record<string, unknown> | undefined }[] = [];
  return {
    rows,
    hooks,
    gets,
    sets,
    async get(key: string): Promise<unknown> {
      gets.push(key);
      hooks.beforeGet?.(key);
      const value = clone(rows.get(key));
      hooks.afterGet?.(key, value);
      return value;
    },
    async set<T>(key: string, value: T, options?: Record<string, unknown>): Promise<void> {
      hooks.beforeSet?.(key, value, options);
      if (options?.keyPolicy === 'FAIL_IF_EXISTS' && rows.has(key)) {
        throw new Error(`KVS write conflict: key ${key} already exists`);
      }
      rows.set(key, clone(value));
      sets.push({ key, options });
      hooks.afterSet?.(key, value, options);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------------------------

interface Env {
  store: TestStore;
  fixtures: Fixtures;
  transport: TestTransport;
  deps: AdminDeps;
  admins: Set<string>;
  authorizeCalls: string[];
  scope: string;
  eventPrefix: string;
  markerPrefix: string;
  pointerKey: string;
  allowlistKey: string;
}

function contextFor(accountId: string, repositoryUuid: string = REPOSITORY): AdminContext {
  return { workspaceUuid: WORKSPACE, repositoryUuid, accountId };
}

const ADMIN_CONTEXT = contextFor(ADMIN);

function environment(): Env {
  const store = createStore();
  const fixtures = defaultFixtures();
  const transport = createTransport(fixtures);
  const admins = new Set([ADMIN]);
  const authorizeCalls: string[] = [];
  const deps: AdminDeps = {
    store,
    transport,
    authorize: async (_address, accountId) => {
      authorizeCalls.push(accountId);
      return admins.has(accountId)
        ? { ok: true }
        : { ok: false, reason: 'denied', detail: 'the caller does not administer this repository' };
    },
    now: () => NOW,
  };
  const scope = scopeHash({ ...ADDRESS, installationId: getInstallationId() });
  const issue = issueHash(scope, MAPPING.issueKey);
  return {
    store,
    fixtures,
    transport,
    deps,
    admins,
    authorizeCalls,
    scope,
    eventPrefix: `approval.${scope}.`,
    markerPrefix: `revoked.${scope}.`,
    pointerKey: activeKey(scope, issue),
    allowlistKey: approversKey(scope),
  };
}

// ---------------------------------------------------------------------------------------------
// Store inspection helpers
// ---------------------------------------------------------------------------------------------

function keysWithPrefix(env: Env, prefix: string): string[] {
  return [...env.store.rows.keys()].filter((key) => key.startsWith(prefix));
}

function onlyKey(env: Env, prefix: string): string {
  const keys = keysWithPrefix(env, prefix);
  assert.equal(keys.length, 1, `expected exactly one record under ${prefix}, found ${keys.length}`);
  return keys[0]!;
}

const eventCount = (env: Env): number => keysWithPrefix(env, env.eventPrefix).length;
const markerCount = (env: Env): number => keysWithPrefix(env, env.markerPrefix).length;
const pointerCount = (env: Env): number => (env.store.rows.has(env.pointerKey) ? 1 : 0);

function objectAt(env: Env, key: string): Record<string, unknown> {
  const value = env.store.rows.get(key);
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), `expected an object at ${key}`);
  return value as Record<string, unknown>;
}

const eventRecord = (env: Env): Record<string, unknown> => objectAt(env, onlyKey(env, env.eventPrefix));
const markerRecord = (env: Env): Record<string, unknown> => objectAt(env, onlyKey(env, env.markerPrefix));
const pointerRecord = (env: Env): Record<string, unknown> => objectAt(env, env.pointerKey);

function mutateRecord(env: Env, key: string, mutate: (record: Record<string, unknown>) => void): void {
  const record = structuredClone(objectAt(env, key));
  mutate(record);
  env.store.rows.set(key, record);
}

const snapshotRows = (env: Env): string => JSON.stringify([...env.store.rows.entries()]);

function allowlistValue(
  accounts: readonly string[],
  revision = 1,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    accounts: [...accounts],
    revision,
    updatedAt: NOW_ISO,
    updatedBy: ADMIN,
    ...overrides,
  };
}

function assertNoApprovalSignal(readiness: Readiness, context: string): void {
  assert.notEqual(readiness.state, 'APPROVED', `${context}: state must not be APPROVED`);
  assert.notEqual(readiness.state, 'READY', `${context}: state must not be READY`);
  assert.notEqual(
    readiness.policy?.approvalStatus?.status,
    'APPROVED',
    `${context}: policy.approvalStatus must not claim APPROVED`,
  );
  // A source-invalid mapping may still expose a structural, unchecked ledger reading; it must never
  // be presented as a verified current-content approval.
  if (readiness.ledger?.state === 'APPROVED') {
    assert.equal(
      readiness.ledger.checked,
      false,
      `${context}: an unchecked APPROVED ledger must not be presented as current-content approval`,
    );
  }
}

async function blockedPolicyRead(env: Env, context: string) {
  const read = await readPolicy(ADDRESS, env.transport, env.store);
  assert.ok(read.error !== undefined && read.error.length > 0, `${context}: readPolicy must report a blocking error`);
  if (read.ledger?.state === 'APPROVED') {
    assert.equal(
      read.ledger.checkedCurrentContent,
      false,
      `${context}: readPolicy an unchecked APPROVED ledger must not be presented as current-content approval`,
    );
  }
  return read;
}

// ---------------------------------------------------------------------------------------------
// Flow helpers
// ---------------------------------------------------------------------------------------------

async function saveMapping(env: Env, mapping: Mapping = MAPPING): Promise<void> {
  const saved = await save(ADMIN_CONTEXT, mapping, env.deps);
  if (!saved.saved) assert.fail(`save was refused: ${saved.readiness.detail}`);
  assert.equal(saved.readiness.state, 'INCOMPLETE', 'saving a source-valid mapping must keep it INCOMPLETE until approved');
  assert.equal(saved.readiness.source?.state, 'READY');
  assert.equal(saved.readiness.ledger?.state, 'ABSENT');
}

async function initializeAllowlist(env: Env, accounts: readonly string[]): Promise<void> {
  const initialized = await initializeApprovers(ADMIN_CONTEXT, [...accounts], env.deps);
  assert.equal(initialized.state, 'READY', `initializeApprovers failed: ${initialized.detail}`);
}

async function approvedEnvironment(accounts: readonly string[] = [APPROVER, SECOND_APPROVER]): Promise<Env> {
  const env = environment();
  await saveMapping(env);
  await initializeAllowlist(env, accounts);
  const approved = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(approved.state, 'APPROVED', `approval failed: ${approved.detail}`);
  return env;
}

const statusOf = (env: Env, accountId: string = ADMIN, repositoryUuid: string = REPOSITORY): Promise<Readiness> =>
  getApprovalStatus(contextFor(accountId, repositoryUuid), env.deps);

const readinessAt = (env: Env, mapping: Mapping = MAPPING): Promise<Readiness> => readinessOf(mapping, env.deps, ADDRESS);

// ---------------------------------------------------------------------------------------------
// 1. Bootstrap and allowlist
// ---------------------------------------------------------------------------------------------

test('bootstrap: source-valid setup saves as INCOMPLETE, requires an allowlisted account, and approval makes it APPROVED/READY', async () => {
  const env = environment();

  const validated = await validate(ADMIN_CONTEXT, MAPPING, env.deps);
  assert.equal(validated.state, 'INCOMPLETE');
  assert.equal(validated.source?.state, 'READY');
  assert.equal(validated.ledger?.state, 'ABSENT');
  assert.equal(validated.policy?.approvalStatus?.status, 'ABSENT');
  assert.equal(env.store.rows.has(mappingKey(ADDRESS)), false, 'validate must not persist a mapping');

  const saved = await save(ADMIN_CONTEXT, MAPPING, env.deps);
  if (!saved.saved) assert.fail(`save was refused: ${saved.readiness.detail}`);
  assert.equal(saved.readiness.state, 'INCOMPLETE');
  assert.notEqual(saved.readiness.state, 'READY');
  assert.equal(saved.readiness.source?.state, 'READY');
  assert.equal(saved.readiness.ledger?.state, 'ABSENT');
  assert.deepEqual(saved.readiness.mapping, MAPPING);
  assert.deepEqual(env.store.rows.get(mappingKey(ADDRESS)), MAPPING, 'save must persist the mapping');
  assert.equal(eventCount(env), 0);
  assert.equal(pointerCount(env), 0);

  const beforeApproval = await statusOf(env);
  assert.equal(beforeApproval.state, 'INCOMPLETE');
  assertNoApprovalSignal(beforeApproval, 'status before approval');

  // An account that is not on the allowlist cannot approve, even before the list exists.
  const noList = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(noList.state, 'AUTHORIZATION_DENIED');
  assert.equal(noList.stage, 'approvers');
  assert.equal(noList.detail, 'this account is not authorized to perform that action');
  assert.equal(eventCount(env), 0);
  assert.equal(pointerCount(env), 0);

  await initializeAllowlist(env, [APPROVER, SECOND_APPROVER]);
  assert.deepEqual(
    env.store.rows.get(env.allowlistKey),
    allowlistValue([APPROVER, SECOND_APPROVER], 1),
    'the allowlist must record schemaVersion 2, revision 1, the accounts and the actor/time',
  );

  const outsider = await approveCurrentPolicy(contextFor(OUTSIDER), env.deps);
  assert.equal(outsider.state, 'AUTHORIZATION_DENIED');
  assert.equal(outsider.stage, 'approvers');
  assert.equal(outsider.detail, 'this account is not authorized to perform that action');
  assert.equal(eventCount(env), 0);
  assert.equal(pointerCount(env), 0);

  const approved = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(approved.state, 'APPROVED', `approval failed: ${approved.detail}`);
  assert.equal(approved.source?.state, 'READY');
  assert.equal(approved.ledger?.state, 'APPROVED');
  assert.equal(approved.ledger?.checked, true);
  assert.equal(approved.policy?.approvalStatus?.status, 'APPROVED');
  assert.equal(approved.policy?.approvalStatus?.approvedAt, NOW_ISO);
  // A non-admin approver's mutation response is minimized like the read handlers.
  assert.equal(approved.policy?.approvalStatus?.approvalId, undefined);
  assert.equal(approved.detail, 'the current policy is approved and verified');
  assert.equal(JSON.stringify(approved).includes(APPROVER), false, 'the mutation response must not echo account ids');

  assert.equal(eventCount(env), 1);
  assert.equal(pointerCount(env), 1);
  assert.equal(markerCount(env), 0);
  const event = eventRecord(env);
  assert.equal(event.eventType, 'APPROVED');
  assert.equal(event.approverAccountId, APPROVER);
  assert.equal(event.approvalTimestamp, NOW_ISO);
  assert.equal(event.workspaceUuid, WORKSPACE);
  assert.equal(event.repositoryUuid, REPOSITORY);
  assert.equal(event.jiraIssueKey, MAPPING.issueKey);
  assert.equal(event.confluencePageId, MAPPING.pageId);
  assert.equal(event.confluencePropertyKey, 'scope-sentinel-rules');
  assert.equal(event.confluencePropertyId, 'prop-1');
  assert.equal(event.contractVersion, 3);
  assert.equal(event.approvalContractVersion, 3);
  assert.equal(event.approvalPropertyVersion, 9);
  const pointer = pointerRecord(env);
  assert.equal(pointer.status, 'APPROVED');
  assert.equal(pointer.approvalId, event.approvalId);
  assert.equal(pointer.policyDigest, event.policyDigest);
  assert.equal(pointer.updatedAt, NOW_ISO);
  assert.equal(pointer.updatedBy, APPROVER);

  const ready = await readinessAt(env);
  assert.equal(ready.state, 'READY');
  assert.equal(ready.policy?.approvalStatus?.status, 'APPROVED');
  const status = await statusOf(env);
  assert.equal(status.state, 'APPROVED');
  assert.equal(status.ledger?.state, 'APPROVED');
  assert.equal(status.source?.state, 'READY');
  assert.equal(status.policy?.approvalStatus?.status, 'APPROVED');
  assert.equal(status.policy?.approvalStatus?.approvalReference, event.approvalReference);

  const read = await readPolicy(ADDRESS, env.transport, env.store);
  assert.equal(read.error, undefined);
  assert.equal(read.records.length, 1);
  assert.equal(read.ledger?.state, 'APPROVED');
  assert.equal(read.ledger?.checkedCurrentContent, true);
});

test('bootstrap: validate requires repository authority, and save requires administrator authority', async () => {
  const env = environment();

  // A signed-in outsider gets a generic denial and no mapping preview. The authorization check
  // runs first; validation is no longer a read-only preview open to any signed-in account.
  const validated = await validate(contextFor(OUTSIDER), MAPPING, env.deps);
  assert.equal(validated.state, 'AUTHORIZATION_DENIED');
  assert.equal(validated.mapping, null);
  assert.equal(env.store.rows.has(mappingKey(ADDRESS)), false, 'validate must not persist a mapping');
  assert.ok(env.authorizeCalls.includes(OUTSIDER), 'validate must resolve repository authority first');

  // save is the authenticated write: an account that is not an administrator is refused.
  env.admins.clear();
  const denied = await save(contextFor(ADMIN), MAPPING, env.deps);
  if (denied.saved) assert.fail('save must not succeed without administrator authority');
  assert.equal(denied.readiness.state, 'AUTHORIZATION_DENIED');
  assert.equal(denied.readiness.mapping, null);
  assert.equal(env.store.rows.has(mappingKey(ADDRESS)), false, 'a denied save must write nothing');
});

test('C45 reads: authority is resolved before sensitive reads, and non-admin approvers get a minimized view', async () => {
  const env = await approvedEnvironment();

  // Outsider: all three reads are denied after checking only the allowlist. No mapping, ledger or
  // product read is attempted.
  env.store.gets.length = 0;
  env.transport.calls.length = 0;
  const deniedDescribe = await describe(contextFor(OUTSIDER), env.deps);
  const deniedStatus = await getApprovalStatus(contextFor(OUTSIDER), env.deps);
  const deniedValidate = await validate(contextFor(OUTSIDER), { ...MAPPING, issueKey: 'GOV-8' }, env.deps);
  for (const denied of [deniedDescribe, deniedStatus, deniedValidate]) {
    assert.equal(denied.state, 'AUTHORIZATION_DENIED');
    assert.equal(denied.mapping, null);
    assert.equal(denied.detail, "this account is not authorized to read this repository's governance configuration");
  }
  assert.deepEqual(env.transport.calls, [], 'a denied read must not call Jira or Confluence');
  assert.ok(
    env.store.gets.every((key) => key === env.allowlistKey),
    `a denied read must only inspect the allowlist; read keys: ${env.store.gets.join(', ')}`,
  );

  // Allowlisted non-admin approver: sees the saved target and the real governance status, but not
  // approval ids/references, account ids, digests or raw verification errors.
  const approverConfig = await describe(contextFor(APPROVER), env.deps);
  assert.equal(approverConfig.state, 'CONFIGURED');
  assert.deepEqual(approverConfig.mapping, MAPPING);
  const approverStatus = await getApprovalStatus(contextFor(APPROVER), env.deps);
  assert.equal(approverStatus.state, 'APPROVED');
  assert.equal(approverStatus.mapping?.issueKey, MAPPING.issueKey);
  assert.equal(approverStatus.policy?.approvalStatus?.status, 'APPROVED');
  assert.equal(approverStatus.policy?.approvalStatus?.approvedAt, NOW_ISO);
  assert.equal('approvalId' in (approverStatus.policy?.approvalStatus ?? {}), false);
  assert.equal('approvalReference' in (approverStatus.policy?.approvalStatus ?? {}), false);
  assert.equal('revokedBy' in (approverStatus.policy?.approvalStatus ?? {}), false);
  assert.equal('policyDigest' in (approverStatus.policy?.approvalStatus ?? {}), false);
  assert.match(approverStatus.source?.detail ?? '', /policy source is valid/i);
  assert.doesNotMatch(approverStatus.detail, /5b10ac8d82e05b22cc7d4ef5|GOV-7|approval\.|policy approved by/i);
  assert.equal(JSON.stringify(approverStatus).includes(APPROVER), false, 'the approver response must not echo account ids');
  assert.equal(JSON.stringify(approverStatus).includes('policyDigest'), false);
  assert.equal(JSON.stringify(approverStatus).includes('approvalReference'), false);

  // The approver can validate the saved mapping.
  const approverValidate = await validate(contextFor(APPROVER), MAPPING, env.deps);
  assert.equal(approverValidate.state, 'READY');
  assert.equal(approverValidate.policy?.approvalStatus?.status, 'APPROVED');
  assert.equal(JSON.stringify(approverValidate).includes(APPROVER), false);

  // The approver cannot use validate to probe an arbitrary target.
  env.store.gets.length = 0;
  env.transport.calls.length = 0;
  const arbitrary = await validate(contextFor(APPROVER), { ...MAPPING, issueKey: 'GOV-8' }, env.deps);
  assert.equal(arbitrary.state, 'AUTHORIZATION_DENIED');
  assert.equal(arbitrary.mapping, null);
  assert.match(arbitrary.detail, /only validate the saved mapping/i);
  assert.deepEqual(env.transport.calls, [], 'an arbitrary-target validation must not call Jira or Confluence');
  assert.ok(
    env.store.gets.every((key) => key === env.allowlistKey || key === mappingKey(ADDRESS)),
    `an arbitrary-target validation must not read the ledger; read keys: ${env.store.gets.join(', ')}`,
  );

  // Repository admin keeps the full governance detail, including the approval record and raw
  // verification detail needed to operate the policy.
  const adminStatus = await getApprovalStatus(contextFor(ADMIN), env.deps);
  assert.equal(adminStatus.state, 'APPROVED');
  assert.ok(adminStatus.policy?.approvalStatus?.approvalId);
  assert.ok(adminStatus.policy?.approvalStatus?.approvalReference);
  assert.ok(adminStatus.policy?.approvalStatus?.policyDigest);
  assert.match(adminStatus.detail, /approval is verified by the application approval ledger/);
  assert.equal((await describe(contextFor(ADMIN), env.deps)).state, 'CONFIGURED');
  assert.equal((await validate(contextFor(ADMIN), { ...MAPPING, issueKey: 'GOV-8' }, env.deps)).source?.state, 'INVALID');

  // Mutation responses are minimized too, so approve/revoke cannot be used to read the approval id,
  // reference, digest, account ids or raw details that the read handlers withhold.
  const approverApprove = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(approverApprove.state, 'APPROVED');
  assert.equal(approverApprove.detail, 'the current policy is approved and verified');
  assert.equal('approvalId' in (approverApprove.policy?.approvalStatus ?? {}), false);
  assert.equal('approvalReference' in (approverApprove.policy?.approvalStatus ?? {}), false);
  assert.equal(JSON.stringify(approverApprove).includes(APPROVER), false);
  const approverRevoke = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
  assert.equal(approverRevoke.state, 'REVOKED');
  assert.equal(approverRevoke.detail, 'the approval has been revoked; merges are blocked until new content is approved');
  assert.equal('approvalId' in (approverRevoke.policy?.approvalStatus ?? {}), false);
  assert.equal('approvalReference' in (approverRevoke.policy?.approvalStatus ?? {}), false);
  assert.equal('revokedBy' in (approverRevoke.policy?.approvalStatus ?? {}), false);
  assert.equal('policyDigest' in (approverRevoke.policy?.approvalStatus ?? {}), false);
  assert.equal(JSON.stringify(approverRevoke).includes(APPROVER), false);
});

// ---------------------------------------------------------------------------------------------
// 2. Verification regressions after approval
// ---------------------------------------------------------------------------------------------

test('verification: valid unchanged content remains READY/APPROVED', async () => {
  const env = await approvedEnvironment();
  const ready = await readinessAt(env);
  assert.equal(ready.state, 'READY');
  assert.equal(ready.ledger?.state, 'APPROVED');
  assert.equal(ready.ledger?.checked, true);
  assert.equal(ready.policy?.approvalStatus?.status, 'APPROVED');
  const status = await statusOf(env);
  assert.equal(status.state, 'APPROVED');

  const read = await readPolicy(ADDRESS, env.transport, env.store);
  assert.equal(read.error, undefined, 'valid unchanged content must still verify through readPolicy');
  assert.equal(read.records.length, 1);
  assert.equal(read.ledger?.state, 'APPROVED');
  assert.equal(read.ledger?.checkedCurrentContent, true);
});

test('verification: a contract edited after approval loses its APPROVED status (content change and version bump)', async () => {
  const unchangedPath = async (env: Env, label: string): Promise<void> => {
    const ready = await readinessAt(env);
    assert.equal(ready.state, 'POLICY_CHANGED', `${label}: a valid but changed contract must not stay READY`);
    assert.equal(ready.source?.state, 'READY', `${label}: the new contract is valid source`);
    assert.notEqual(ready.ledger?.state, 'APPROVED', `${label}: the ledger must not bind the old approval`);
    assert.equal(ready.ledger?.state, 'POLICY_CHANGED');
    assert.equal(ready.policy?.approvalStatus?.status, 'POLICY_CHANGED');
    assertNoApprovalSignal(ready, label);

    const status = await statusOf(env);
    assert.equal(status.state, 'POLICY_CHANGED', `${label}: getApprovalStatus must report POLICY_CHANGED`);
    assertNoApprovalSignal(status, label);
    const read = await blockedPolicyRead(env, label);
    assert.equal(read.ledger?.state, 'POLICY_CHANGED');
    assert.match(read.error ?? '', /current policy does not match the approved record|policy content changed|differs from the approved/i);
  };

  const contentEdit = await approvedEnvironment();
  contentEdit.fixtures.contract = contractValue({ authorizedPaths: ['lib/**'] });
  await unchangedPath(contentEdit, 'contract content edit');

  const versionBump = await approvedEnvironment();
  versionBump.fixtures.contract = contractValue({
    version: 4,
    authorizedBy: authorizedBy({ approvalContractVersion: 4 }),
  });
  await unchangedPath(versionBump, 'contract version bump with matching pin');
});

test('verification: a rules edit after approval loses its APPROVED status, whether or not the property version is bumped', async () => {
  for (const [label, bump] of [
    ['rules content edit without a version bump', false],
    ['rules content edit with a matching version bump', true],
  ] as const) {
    const env = await approvedEnvironment();
    env.fixtures.properties = bump
      ? rulesProperty([MODIFIED_RULE], approvalValue({ approvalPropertyVersion: 10 }), 10)
      : rulesProperty([MODIFIED_RULE]);

    const ready = await readinessAt(env);
    assert.equal(ready.state, 'POLICY_CHANGED', `${label}: unchanged source binding but changed content must be POLICY_CHANGED`);
    assert.equal(ready.source?.state, 'READY', `${label}: the edited rules still verify as an unapproved source`);
    assert.equal(ready.ledger?.state, 'POLICY_CHANGED');
    assert.equal(ready.ledger?.checked, true);
    assert.equal(ready.policy?.approvalStatus?.status, 'POLICY_CHANGED');
    assertNoApprovalSignal(ready, label);

    const status = await statusOf(env);
    assert.equal(status.state, 'POLICY_CHANGED', label);
    assertNoApprovalSignal(status, label);
    const read = await blockedPolicyRead(env, label);
    assert.equal(read.ledger?.state, 'POLICY_CHANGED');
  }
});

test('verification: the wrong Confluence property version blocks and never reports APPROVED', async () => {
  const cases: { label: string; properties: { results: unknown[] }; pattern: RegExp }[] = [
    {
      label: 'page property version 10 while the approval claim pins 9',
      properties: rulesProperty([RULE], approvalValue(), 10),
      pattern: /approvalPropertyVersion|property version/i,
    },
    {
      label: 'approval claim pins version 10 while the page property version is 9',
      properties: rulesProperty([RULE], approvalValue({ approvalPropertyVersion: 10 }), 9),
      pattern: /approvalPropertyVersion|property version/i,
    },
  ];
  for (const entry of cases) {
    const env = await approvedEnvironment();
    env.fixtures.properties = entry.properties;

    const ready = await readinessAt(env);
    assert.equal(ready.source?.state, 'INVALID', `${entry.label}: source must be INVALID`);
    assertNoApprovalSignal(ready, entry.label);
    const status = await statusOf(env);
    assert.equal(status.state, 'INVALID', entry.label);
    assertNoApprovalSignal(status, entry.label);
    const read = await blockedPolicyRead(env, entry.label);
    assert.match(read.error ?? '', entry.pattern);
    assert.match(status.detail, entry.pattern);
  }
});

test('verification: the wrong Jira approval-contract-version binding blocks and never reports APPROVED', async () => {
  const cases: {
    label: string;
    contract: Record<string, unknown>;
    pattern: RegExp;
  }[] = [
    {
      label: 'contract.version 4 with authorization pinned to approvalContractVersion 3',
      contract: contractValue({ version: 4 }),
      pattern: /does not match approvalContractVersion/,
    },
    {
      label: 'authorization pinned to approvalContractVersion 2 while contract.version is 3',
      contract: contractValue({ authorizedBy: authorizedBy({ approvalContractVersion: 2 }) }),
      pattern: /does not match approvalContractVersion/,
    },
    {
      label: 'authorization pins approvalContractVersion 0 (not a positive integer)',
      contract: contractValue({ authorizedBy: authorizedBy({ approvalContractVersion: 0 }) }),
      pattern: /approvalContractVersion is required and must be a positive integer/,
    },
  ];
  for (const entry of cases) {
    const env = await approvedEnvironment();
    env.fixtures.contract = entry.contract;

    const ready = await readinessAt(env);
    assert.equal(ready.source?.state, 'INVALID', `${entry.label}: source must be INVALID`);
    assert.equal(ready.state, 'INVALID', entry.label);
    if (ready.ledger?.state === 'APPROVED') {
      assert.equal(ready.ledger.checked, false, `${entry.label}: a source-invalid ledger reading must be unchecked`);
    }
    assertNoApprovalSignal(ready, entry.label);
    const status = await statusOf(env);
    assert.equal(status.state, 'INVALID', entry.label);
    assertNoApprovalSignal(status, entry.label);
    const read = await blockedPolicyRead(env, entry.label);
    assert.match(read.error ?? '', entry.pattern);
  }
});

test('verification: malformed stored approval events block and never report APPROVED', async () => {
  const cases: { label: string; mutate: (record: Record<string, unknown>) => void; pattern: RegExp }[] = [
    {
      label: 'unsupported event schemaVersion',
      mutate: (record) => {
        record.schemaVersion = 1;
      },
      pattern: /schema|invalid|approval record/i,
    },
    {
      label: 'tampered policyDigest',
      mutate: (record) => {
        record.policyDigest = '0'.repeat(64);
      },
      pattern: /policyDigest|digest|invalid|approval record/i,
    },
    {
      label: 'extra unexpected field on the immutable event',
      mutate: (record) => {
        record.extraField = 'not part of the schema';
      },
      pattern: /unexpected field|invalid|approval record/i,
    },
  ];
  for (const entry of cases) {
    const env = await approvedEnvironment();
    mutateRecord(env, onlyKey(env, env.eventPrefix), entry.mutate);

    const ready = await readinessAt(env);
    assert.equal(ready.ledger?.state, 'INVALID', `${entry.label}: malformed ledger record must be INVALID`);
    assertNoApprovalSignal(ready, entry.label);
    const status = await statusOf(env);
    assert.equal(status.state, 'INVALID', entry.label);
    assertNoApprovalSignal(status, entry.label);
    const read = await blockedPolicyRead(env, entry.label);
    assert.match(read.error ?? '', entry.pattern);
  }
});

test('verification: malformed or mismatched Confluence approval claims block and never report APPROVED', async () => {
  const cases: {
    label: string;
    properties: { results: unknown[] };
    pattern: RegExp;
  }[] = [
    {
      label: 'approval claim has an empty approvedBy',
      properties: rulesProperty([RULE], approvalValue({ approvedBy: '' })),
      pattern: /approvedBy|approval|account/i,
    },
    {
      label: 'approval claim is signed by a different account than the Jira authorisation',
      properties: rulesProperty([RULE], approvalValue({ approvedBy: SECOND_APPROVER })),
      pattern: /changelog records no status change by|authorizedBy\.accountId/i,
    },
    {
      label: 'approval claim timestamp differs from the Jira authorisation instant',
      properties: rulesProperty([RULE], approvalValue({ approvedAt: '2026-11-01T09:16:00.000+0000' })),
      pattern: /authorisation time does not match|cross-system mismatch: Jira contract authorizedBy\.at/i,
    },
    {
      label: 'Confluence approvedStatus differs from the Jira authorised status',
      properties: rulesProperty([RULE], approvalValue(), 9, 'Rejected'),
      pattern: /cross-system mismatch|approved status|status/i,
    },
  ];
  for (const entry of cases) {
    const env = await approvedEnvironment();
    env.fixtures.properties = entry.properties;

    const ready = await readinessAt(env);
    assertNoApprovalSignal(ready, entry.label);
    const status = await statusOf(env);
    assert.equal(status.state, 'INVALID', entry.label);
    assertNoApprovalSignal(status, entry.label);
    const read = await blockedPolicyRead(env, entry.label);
    assert.match(read.error ?? '', entry.pattern);
  }
});

test('verification: a REVOKED active pointer without a valid revocation marker is INVALID and cannot be re-approved', async () => {
  for (const [label, corrupt] of [
    ['marker deleted', false],
    ['marker corrupted', true],
  ] as const) {
    const env = await approvedEnvironment();
    const revoked = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
    assert.equal(revoked.state, 'REVOKED', `setup revoke failed: ${revoked.detail}`);
    const markerKey = onlyKey(env, env.markerPrefix);
    if (corrupt) {
      mutateRecord(env, markerKey, (record) => {
        record.schemaVersion = 1;
      });
    } else {
      env.store.rows.delete(markerKey);
    }
    assert.equal(pointerRecord(env).status, 'REVOKED');

    const ready = await readinessAt(env);
    assert.equal(ready.state, 'INVALID', `${label}: a REVOKED pointer without a valid marker must be INVALID`);
    assertNoApprovalSignal(ready, label);
    const status = await statusOf(env);
    assert.equal(status.state, 'INVALID', label);
    assertNoApprovalSignal(status, label);
    const read = await blockedPolicyRead(env, label);
    assert.match(read.error ?? '', /REVOKED|revocation marker/i);

    const before = snapshotRows(env);
    const retry = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
    assert.equal(retry.state, 'INVALID', `${label}: approval must not repair a REVOKED pointer without a marker`);
    assert.equal(snapshotRows(env), before, `${label}: the failed approval must write nothing`);
    assert.equal(eventCount(env), 1);
  }
});

test('verification: wrong issue, page and repository bindings never carry an approval across', async () => {
  // Mapping moved to another issue (same repository/page): the contract still names GOV-7.
  {
    const env = await approvedEnvironment();
    env.store.rows.set(mappingKey(ADDRESS), { ...MAPPING, issueKey: 'GOV-8' });
    const status = await statusOf(env);
    assert.equal(status.state, 'INVALID');
    assertNoApprovalSignal(status, 'mapping moved to GOV-8');
    assert.match(status.detail, /issue|mapping/i);
    await blockedPolicyRead(env, 'mapping moved to GOV-8');
  }

  // Mapping moved to another page: the contract still names page 524291.
  {
    const env = await approvedEnvironment();
    env.store.rows.set(mappingKey(ADDRESS), { ...MAPPING, pageId: '999999' });
    const status = await statusOf(env);
    assert.equal(status.state, 'INVALID');
    assertNoApprovalSignal(status, 'mapping moved to page 999999');
    assert.match(status.detail, /page|mapping/i);
    await blockedPolicyRead(env, 'mapping moved to page 999999');
  }

  // Contract claims a different page than the mapping.
  {
    const env = await approvedEnvironment();
    env.fixtures.contract = contractValue({ policy: { pageId: '999999' } });
    const status = await statusOf(env);
    assert.equal(status.state, 'INVALID');
    assertNoApprovalSignal(status, 'contract page mismatch');
    await blockedPolicyRead(env, 'contract page mismatch');
  }

  // The event is bound to another repository.
  {
    const env = await approvedEnvironment();
    mutateRecord(env, onlyKey(env, env.eventPrefix), (record) => {
      record.repositoryUuid = OTHER_REPOSITORY;
    });
    const status = await statusOf(env);
    assert.equal(status.state, 'INVALID');
    assertNoApprovalSignal(status, 'event bound to another repository');
    assert.match(status.detail, /repositoryUuid|repository/i);
    await blockedPolicyRead(env, 'event bound to another repository');
  }

  // The event is bound to another issue.
  {
    const env = await approvedEnvironment();
    mutateRecord(env, onlyKey(env, env.eventPrefix), (record) => {
      record.jiraIssueKey = 'GOV-8';
    });
    const status = await statusOf(env);
    assert.equal(status.state, 'INVALID');
    assertNoApprovalSignal(status, 'event bound to another issue');
    assert.match(status.detail, /jiraIssueKey|issue/i);
    await blockedPolicyRead(env, 'event bound to another issue');
  }

  // The event is bound to another Confluence page.
  {
    const env = await approvedEnvironment();
    mutateRecord(env, onlyKey(env, env.eventPrefix), (record) => {
      record.confluencePageId = '999999';
    });
    const status = await statusOf(env);
    assert.equal(status.state, 'INVALID');
    assertNoApprovalSignal(status, 'event bound to another page');
    await blockedPolicyRead(env, 'event bound to another page');
  }

  // The approval in repository A must not authorize repository B.
  {
    const env = await approvedEnvironment();
    const addressB: PolicyAddress = { ...ADDRESS, repositoryUuid: OTHER_REPOSITORY };
    const savedB = await save(contextFor(ADMIN, OTHER_REPOSITORY), MAPPING, env.deps);
    if (!savedB.saved) assert.fail(`save for repository B failed: ${savedB.readiness.detail}`);
    assert.equal(savedB.readiness.state, 'INCOMPLETE');
    assert.equal(savedB.readiness.ledger?.state, 'ABSENT');

    const statusB = await statusOf(env, ADMIN, OTHER_REPOSITORY);
    assert.equal(statusB.state, 'INCOMPLETE');
    assert.equal(statusB.ledger?.state, 'ABSENT');
    assertNoApprovalSignal(statusB, 'repository B without its own approval');
    const readB = await readPolicy(addressB, env.transport, env.store);
    assert.ok(readB.error !== undefined);
    assert.notEqual(readB.ledger?.state, 'APPROVED');

    // Repository A is untouched and still approves.
    const statusA = await statusOf(env);
    assert.equal(statusA.state, 'APPROVED');
    assert.equal(eventCount(env), 1);
    assert.equal(pointerCount(env), 1, 'repository A keeps its pointer');
    const scopeB = scopeHash({ ...ADDRESS, repositoryUuid: OTHER_REPOSITORY, installationId: getInstallationId() });
    const pointerB = activeKey(scopeB, issueHash(scopeB, MAPPING.issueKey));
    assert.equal(env.store.rows.has(pointerB), false, 'repository B must not receive repository A\'s approval');
    assert.equal(env.store.rows.has(env.pointerKey), true);
  }
});

test('post-approval mapping change (same repository): the old issue approval does not approve the new issue', async () => {
  const env = await approvedEnvironment();
  const oldEventKey = onlyKey(env, env.eventPrefix);
  const oldApprovalId = eventRecord(env).approvalId;

  env.fixtures.contract = contractValue({ issueKey: 'GOV-8' });
  const changed = await save(ADMIN_CONTEXT, { ...MAPPING, issueKey: 'GOV-8' }, env.deps);
  if (!changed.saved) assert.fail(`mapping change was refused: ${changed.readiness.detail}`);
  assert.equal(changed.readiness.state, 'INCOMPLETE', 'the mapping saves at source level but is not approved');
  assert.equal(changed.readiness.source?.state, 'READY');
  assert.equal(changed.readiness.ledger?.state, 'ABSENT');
  assertNoApprovalSignal(changed.readiness, 'post-approval mapping change');

  const status = await statusOf(env);
  assert.equal(status.state, 'INCOMPLETE');
  assert.equal(status.mapping?.issueKey, 'GOV-8');
  assert.equal(status.ledger?.state, 'ABSENT');
  assertNoApprovalSignal(status, 'post-approval mapping change');

  const read = await blockedPolicyRead(env, 'post-approval mapping change');
  assert.notEqual(read.ledger?.state, 'APPROVED');

  // The historical event is still stored for the old issue, but it is not the new issue's record.
  assert.ok(env.store.rows.has(oldEventKey));
  assert.equal(eventRecord(env).jiraIssueKey, 'GOV-7');
  assert.equal(eventRecord(env).approvalId, oldApprovalId);
  assert.equal(markerCount(env), 0);
});

// ---------------------------------------------------------------------------------------------
// 3. Idempotency, revocation precedence and merge policy
// ---------------------------------------------------------------------------------------------

test('approval is idempotent: a second approver and a repeat call leave the ledger exactly as it was', async () => {
  const env = await approvedEnvironment();
  const before = snapshotRows(env);
  const approvalId = eventRecord(env).approvalId;

  const again = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(again.state, 'APPROVED');
  assert.equal(again.policy?.approvalStatus?.approvalId, undefined, 'the approver response stays minimized');
  assert.equal((await statusOf(env)).policy?.approvalStatus?.approvalId, approvalId);
  assert.equal(snapshotRows(env), before, 'repeating approval must not rewrite the event or pointer');
  assert.equal(eventCount(env), 1);
  assert.equal(pointerCount(env), 1);

  const otherApprover = await approveCurrentPolicy(contextFor(SECOND_APPROVER), env.deps);
  assert.equal(otherApprover.state, 'APPROVED');
  assert.equal(otherApprover.policy?.approvalStatus?.approvalId, undefined, 'the approver response stays minimized');
  assert.equal(snapshotRows(env), before, 'a second approver must not replace the immutable approval');
  assert.equal(eventRecord(env).approverAccountId, APPROVER, 'the original approver remains recorded');
  assert.equal(eventRecord(env).approvalId, approvalId);
  assert.equal(markerCount(env), 0);

  // No write at all should have occurred during the two idempotent calls.
  assert.equal(env.store.sets.length, 4, 'only save, allowlist write and the original event+pointer writes occurred');
});

test('revocation: the marker is authoritative even against a stale APPROVED pointer, and re-approval of the same content is REVOKED', async () => {
  const env = await approvedEnvironment();
  const approvedPointer = structuredClone(pointerRecord(env));
  const approvedEventKey = onlyKey(env, env.eventPrefix);

  const revoked = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
  assert.equal(revoked.state, 'REVOKED', `revocation failed: ${revoked.detail}`);
  assert.equal(revoked.policy?.approvalStatus?.status, 'REVOKED');
  assert.equal(revoked.policy?.approvalStatus?.revokedBy, undefined, 'the approver response omits the revoker account id');
  assert.equal(revoked.policy?.approvalStatus?.revokedAt, NOW_ISO);
  // Revocation does not re-read the source, so unknown rule/page facts are omitted from the
  // revocation response rather than reported as placeholder zeros or old values.
  for (const field of ['ruleCount', 'tierACount', 'tierBCount', 'pageVersion', 'expiresAt']) {
    assert.equal(field in (revoked.policy ?? {}), false, `revocation response must omit ${field}`);
  }
  assert.equal(revoked.policy?.contractId, MAPPING.issueKey);
  assert.equal(revoked.ledger?.checked, false);
  assert.equal(revoked.ledger?.detail, 'a revocation marker is authoritative for this content');
  assert.equal(revoked.detail, 'the approval has been revoked; merges are blocked until new content is approved');
  assert.equal(JSON.stringify(revoked).includes(APPROVER), false, 'the mutation response must not echo account ids');
  assert.equal(markerCount(env), 1);
  assert.equal(pointerRecord(env).status, 'REVOKED');
  assert.equal(markerRecord(env).revokerAccountId, APPROVER);
  assert.equal(markerRecord(env).approvalId, eventRecord(env).approvalId);
  assert.equal(markerRecord(env).approvalId, eventRecord(env).approvalId);

  const status = await statusOf(env);
  assert.equal(status.state, 'REVOKED');
  assert.equal(status.ledger?.state, 'REVOKED');
  assert.equal(status.policy?.approvalStatus?.status, 'REVOKED');
  assertNoApprovalSignal(status, 'after revocation');

  const read = await blockedPolicyRead(env, 'after revocation');
  assert.equal(read.ledger?.state, 'REVOKED');
  assert.match(read.error ?? '', /revoked/i);

  // Approving the identical content again must not resurrect it.
  const afterRevoke = snapshotRows(env);
  const retry = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(retry.state, 'REVOKED');
  assert.equal(retry.detail, 'the approval has been revoked; merges are blocked until new content is approved');
  assert.equal(snapshotRows(env), afterRevoke, 're-approval of revoked content must not write');
  assert.equal(eventCount(env), 1);
  assert.equal(pointerCount(env), 1);

  // A second revocation is idempotent and does not rewrite the marker.
  const secondRevoke = await revokeCurrentApproval(contextFor(SECOND_APPROVER), env.deps);
  assert.equal(secondRevoke.state, 'REVOKED');
  assert.equal(snapshotRows(env), afterRevoke, 'an idempotent revocation must not write');
  assert.equal(markerRecord(env).revokerAccountId, APPROVER, 'the original revocation remains recorded');

  // An attacker or a stale writer restoring the old APPROVED pointer cannot outvote the marker.
  env.store.rows.set(env.pointerKey, approvedPointer);
  const staleBefore = snapshotRows(env);
  const stale = await statusOf(env);
  assert.equal(stale.state, 'REVOKED', 'the marker must win over a stale APPROVED pointer');
  assert.equal(stale.ledger?.state, 'REVOKED');
  assert.equal(stale.policy?.approvalStatus?.status, 'REVOKED');
  assertNoApprovalSignal(stale, 'stale APPROVED pointer after revocation');
  const readStale = await blockedPolicyRead(env, 'stale APPROVED pointer after revocation');
  assert.equal(readStale.ledger?.state, 'REVOKED');

  const retryAgainstStale = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(retryAgainstStale.state, 'REVOKED');
  assert.equal(snapshotRows(env), staleBefore, 'approval must not rewrite the stale pointer; revocation owns the repair');
  assert.equal(pointerRecord(env).status, 'APPROVED', 'the stale pointer remains until revocation repairs it');

  // The revoking path repairs the pointer once the revocation is retried.
  const repaired = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
  assert.equal(repaired.state, 'REVOKED');
  assert.equal(pointerRecord(env).status, 'REVOKED');
  assert.equal(snapshotRows(env), afterRevoke);
  assert.equal(eventCount(env), 1);
  assert.ok(env.store.rows.has(approvedEventKey));
});

test('merge policy: a revoked policy read blocks with the REVOKED ledger detail; approval on changed content is a new record', async () => {
  const env = await approvedEnvironment();
  const oldEventKey = onlyKey(env, env.eventPrefix);
  const oldEventId = eventRecord(env).approvalId;
  await revokeCurrentApproval(contextFor(APPROVER), env.deps);

  const revokedRead = await blockedPolicyRead(env, 'revoked policy');
  assert.equal(revokedRead.ledger?.state, 'REVOKED');
  assert.match(revokedRead.error ?? '', /revoked/i);
  const revokedStatus = await statusOf(env);
  assert.equal(revokedStatus.state, 'REVOKED');
  assert.equal(revokedStatus.ledger?.checked, true);

  // Changing the content produces new content-addressed records; the old revocation does not
  // block approving genuinely new content, and the historical event remains untouched.
  env.fixtures.contract = contractValue({ authorizedPaths: ['lib/**'] });
  const fresh = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(fresh.state, 'APPROVED', `approval of changed content failed: ${fresh.detail}`);
  assert.equal(fresh.policy?.approvalStatus?.approvalId, undefined, 'the approver response stays minimized');
  const status = await statusOf(env);
  const freshId = status.policy?.approvalStatus?.approvalId;
  assert.ok(freshId !== undefined, 'fresh content must receive a new approval id');
  assert.notEqual(freshId, oldEventId, 'changed content must be content-addressed as a new approval');
  const freshEvent = objectAt(env, `approval.${env.scope}.${freshId}`);
  assert.equal(freshEvent.approvalId, freshId);
  assert.equal(eventCount(env), 2);
  assert.equal(markerCount(env), 1);
  assert.equal(env.store.rows.has(oldEventKey), true, 'the old immutable event and its marker are retained');
  assert.equal(status.state, 'APPROVED');
  assert.equal(status.ledger?.state, 'APPROVED');
  assert.equal(status.ledger?.checked, true);
  assert.equal(status.policy?.approvalStatus?.status, 'APPROVED');
});

// ---------------------------------------------------------------------------------------------
// 4. Partial KVS failures at the approval write boundaries
// ---------------------------------------------------------------------------------------------

test('partial write: an approval-event write failure reports CONFLICT, writes no pointer, and a retry repairs it', async () => {
  const env = environment();
  await saveMapping(env);
  await initializeAllowlist(env, [APPROVER]);

  let failed = false;
  env.store.hooks.beforeSet = (key) => {
    if (!failed && key.startsWith(env.eventPrefix)) {
      failed = true;
      throw new Error('KVS unavailable while writing the approval record');
    }
  };

  const first = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(failed, true, 'the hook must have intercepted the event write');
  assert.equal(first.state, 'CONFLICT');
  assert.equal(first.stage, 'approval');
  assert.equal(first.detail, 'the governance state could not be confirmed; retry before relying on it');
  assertNoApprovalSignal(first, 'event write failure');
  assert.equal(eventCount(env), 0);
  assert.equal(pointerCount(env), 0);
  assert.equal(markerCount(env), 0);

  const status = await statusOf(env);
  assert.equal(status.state, 'INCOMPLETE');
  assert.equal(status.ledger?.state, 'ABSENT');
  assertNoApprovalSignal(status, 'event write failure');
  assert.equal((await readinessAt(env)).state, 'INCOMPLETE');

  const retry = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(retry.state, 'APPROVED', `retry failed: ${retry.detail}`);
  assert.equal(eventCount(env), 1);
  assert.equal(pointerCount(env), 1);
  assert.equal(pointerRecord(env).status, 'APPROVED');
});

test('partial write: the event persists but the active-pointer write fails; no success is reported and a retry repairs the pointer', async () => {
  const env = environment();
  await saveMapping(env);
  await initializeAllowlist(env, [APPROVER, SECOND_APPROVER]);

  let failed = false;
  env.store.hooks.beforeSet = (key) => {
    if (!failed && key === env.pointerKey) {
      failed = true;
      throw new Error('KVS unavailable while writing the active pointer');
    }
  };

  const first = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(failed, true);
  assert.equal(first.state, 'CONFLICT', 'a pointer write failure must never be reported as success');
  assert.equal(first.stage, 'approval');
  assert.equal(first.detail, 'the governance state could not be confirmed; retry before relying on it');
  assertNoApprovalSignal(first, 'pointer write failure');
  assert.equal(eventCount(env), 1);
  assert.equal(pointerCount(env), 0);
  const event = eventRecord(env);
  assert.equal(event.approverAccountId, APPROVER);

  const status = await statusOf(env);
  assert.equal(status.state, 'INCOMPLETE');
  assert.equal(status.ledger?.state, 'INCOMPLETE');
  assertNoApprovalSignal(status, 'pointer write failure');
  const read = await blockedPolicyRead(env, 'pointer write failure');
  assert.equal(read.ledger?.state, 'INCOMPLETE');
  assert.match(read.error ?? '', /pointer is missing|retry approval/i);

  // The event is immutable and now present; the retry must repair the pointer without rewriting it.
  const retry = await approveCurrentPolicy(contextFor(SECOND_APPROVER), env.deps);
  assert.equal(retry.state, 'APPROVED', `retry failed: ${retry.detail}`);
  assert.equal(eventCount(env), 1);
  assert.equal(pointerCount(env), 1);
  assert.equal(eventRecord(env).approverAccountId, APPROVER, 'the retry must reuse the existing immutable event');
  assert.equal(pointerRecord(env).status, 'APPROVED');
  assert.equal((await statusOf(env)).state, 'APPROVED');
});

test('readback failure after approval: a CONFLICT is returned even though the pointer landed; status then reflects the durable ledger and retry is a no-op', async () => {
  const env = environment();
  await saveMapping(env);
  await initializeAllowlist(env, [APPROVER]);

  let readsToFail = 0;
  env.store.hooks.afterSet = (key) => {
    if (key === env.pointerKey) readsToFail = 1;
  };
  env.store.hooks.beforeGet = (key) => {
    if (key === env.pointerKey && readsToFail > 0) {
      readsToFail -= 1;
      throw new Error('KVS readback failed for the active pointer');
    }
  };

  const first = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(first.state, 'CONFLICT', 'a failed readback must never report success');
  assert.equal(first.stage, 'approval');
  assert.equal(first.detail, 'the governance state could not be confirmed; retry before relying on it');
  assertNoApprovalSignal(first, 'approval readback failure');
  assert.equal(eventCount(env), 1);
  assert.equal(pointerCount(env), 1);
  assert.equal(pointerRecord(env).status, 'APPROVED');
  const afterFailedReadback = snapshotRows(env);

  // The write did land; the truthful status now reports that durable state.
  const status = await statusOf(env);
  assert.equal(status.state, 'APPROVED');
  assert.equal(eventCount(env), 1);
  assert.equal(pointerCount(env), 1);

  // Retry is an idempotent read, not another event or pointer write.
  const retry = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(retry.state, 'APPROVED');
  assert.equal(snapshotRows(env), afterFailedReadback, 'the retry must not rewrite the durable approval');
  assert.equal(eventCount(env), 1);
  assert.equal(pointerCount(env), 1);
});

test('partial write: a failed revocation-marker write leaves the approval active, reports CONFLICT, and a retry revokes', async () => {
  const env = await approvedEnvironment();
  let failed = false;
  env.store.hooks.beforeSet = (key) => {
    if (!failed && key.startsWith(env.markerPrefix)) {
      failed = true;
      throw new Error('KVS unavailable while writing the revocation marker');
    }
  };

  const first = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
  assert.equal(failed, true);
  assert.equal(first.state, 'CONFLICT');
  assert.equal(first.stage, 'approval');
  assert.equal(first.detail, 'the governance state could not be confirmed; retry before relying on it');
  assert.notEqual(first.state, 'REVOKED');
  assert.equal(markerCount(env), 0);
  assert.equal(pointerRecord(env).status, 'APPROVED');

  // No revocation happened, so the truthful status remains APPROVED.
  const status = await statusOf(env);
  assert.equal(status.state, 'APPROVED');
  assert.equal(status.ledger?.state, 'APPROVED');

  const retry = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
  assert.equal(retry.state, 'REVOKED', `retry failed: ${retry.detail}`);
  assert.equal(markerCount(env), 1);
  assert.equal(pointerRecord(env).status, 'REVOKED');
  assert.equal((await statusOf(env)).state, 'REVOKED');
});

test('partial write: the marker is written but the REVOKED pointer write fails; no success is reported even though the marker already blocks, and a retry repairs it', async () => {
  const env = await approvedEnvironment();
  let failed = false;
  env.store.hooks.beforeSet = (key) => {
    if (!failed && key === env.pointerKey) {
      failed = true;
      throw new Error('KVS unavailable while writing the REVOKED pointer');
    }
  };

  const first = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
  assert.equal(failed, true);
  assert.equal(first.state, 'CONFLICT', 'a marker-only transition must never be reported as success');
  assert.equal(first.stage, 'approval');
  assert.equal(first.detail, 'the governance state could not be confirmed; retry before relying on it');
  assert.notEqual(first.state, 'REVOKED');
  assertNoApprovalSignal(first, 'revoked pointer write failure');
  assert.equal(markerCount(env), 1);
  assert.equal(pointerRecord(env).status, 'APPROVED', 'the pointer write failed, so it is still APPROVED');
  assert.equal(eventCount(env), 1);

  // The marker is authoritative: despite the CONFLICT and the stale pointer, merge/status see REVOKED.
  const status = await statusOf(env);
  assert.equal(status.state, 'REVOKED');
  assert.equal(status.ledger?.state, 'REVOKED');
  assert.equal(status.policy?.approvalStatus?.status, 'REVOKED');
  const read = await blockedPolicyRead(env, 'marker written, pointer failed');
  assert.equal(read.ledger?.state, 'REVOKED');
  assert.match(read.error ?? '', /revoked/i);

  // Approval of the same content cannot use the stale APPROVED pointer to get back in.
  const beforeRetry = snapshotRows(env);
  const approveRetry = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(approveRetry.state, 'REVOKED');
  assert.equal(snapshotRows(env), beforeRetry);

  const retry = await revokeCurrentApproval(contextFor(SECOND_APPROVER), env.deps);
  assert.equal(retry.state, 'REVOKED', `repair retry failed: ${retry.detail}`);
  assert.equal(pointerRecord(env).status, 'REVOKED');
  assert.equal(markerCount(env), 1);
  assert.equal(eventCount(env), 1);
  assert.ok(env.store.rows.has(env.pointerKey));
});

test('readback failure after revocation: a CONFLICT is returned, the durable marker/status still block, and a retry is idempotent', async () => {
  const env = await approvedEnvironment();

  let readsToFail = 0;
  env.store.hooks.afterSet = (key) => {
    if (key === env.pointerKey) readsToFail = 1;
  };
  env.store.hooks.beforeGet = (key) => {
    if (key === env.pointerKey && readsToFail > 0) {
      readsToFail -= 1;
      throw new Error('KVS readback failed for the revoked active pointer');
    }
  };

  const first = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
  assert.equal(first.state, 'CONFLICT', 'a failed revocation readback must never report success');
  assert.equal(first.stage, 'approval');
  assert.equal(first.detail, 'the governance state could not be confirmed; retry before relying on it');
  assert.notEqual(first.state, 'REVOKED');
  assertNoApprovalSignal(first, 'revocation readback failure');
  assert.equal(markerCount(env), 1);
  assert.equal(pointerRecord(env).status, 'REVOKED');
  const afterFailedReadback = snapshotRows(env);

  const status = await statusOf(env);
  assert.equal(status.state, 'REVOKED');
  assert.equal(status.ledger?.state, 'REVOKED');

  const retry = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
  assert.equal(retry.state, 'REVOKED');
  assert.equal(snapshotRows(env), afterFailedReadback, 'the idempotent retry must not rewrite marker or pointer');
  assert.equal(markerCount(env), 1);
  assert.equal(eventCount(env), 1);
});

test('store exceptions during authority reads and approval-event reads fail closed with no writes', async () => {
  // Approver-list read throws before approval: no authority, no writes.
  {
    const env = await approvedEnvironment();
    let fired = false;
    env.store.hooks.beforeGet = (key) => {
      if (!fired && key === env.allowlistKey) {
        fired = true;
        throw new Error('KVS unavailable while reading the approver list');
      }
    };
    const before = snapshotRows(env);
    const denied = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
    assert.equal(fired, true);
    assert.equal(denied.state, 'AUTHORIZATION_DENIED');
    assert.equal(denied.stage, 'approvers');
    assert.equal(denied.detail, 'this account is not authorized to perform that action');
    assert.equal(snapshotRows(env), before);
    assert.equal((await statusOf(env)).state, 'APPROVED', 'the existing approval is unaffected');
    // Retry after the store recovers.
    const retry = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
    assert.equal(retry.state, 'APPROVED');
    assert.equal(snapshotRows(env), before);
  }

  // Approver-list read throws before revocation: no authority, no marker.
  {
    const env = await approvedEnvironment();
    let fired = false;
    env.store.hooks.beforeGet = (key) => {
      if (!fired && key === env.allowlistKey) {
        fired = true;
        throw new Error('KVS unavailable while reading the approver list');
      }
    };
    const before = snapshotRows(env);
    const denied = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
    assert.equal(fired, true);
    assert.equal(denied.state, 'AUTHORIZATION_DENIED');
    assert.equal(denied.stage, 'approvers');
    assert.equal(denied.detail, 'this account is not authorized to perform that action');
    assert.equal(snapshotRows(env), before);
    assert.equal((await statusOf(env)).state, 'APPROVED');
    const retry = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
    assert.equal(retry.state, 'REVOKED');
    assert.equal(markerCount(env), 1);
  }

  // Approval-event read throws after the source was verified: INVALID, no partial writes.
  {
    const env = environment();
    await saveMapping(env);
    await initializeAllowlist(env, [APPROVER]);
    let fired = false;
    env.store.hooks.beforeGet = (key) => {
      if (!fired && key.startsWith(env.eventPrefix)) {
        fired = true;
        throw new Error('KVS unavailable while reading the approval record');
      }
    };
    const before = snapshotRows(env);
    const failed = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
    assert.equal(fired, true);
    assert.equal(failed.state, 'INVALID');
    assert.equal(failed.stage, 'approval');
    assert.equal(failed.detail, 'the policy could not be verified; merges are blocked');
    assertNoApprovalSignal(failed, 'approval-record read failure');
    assert.equal(snapshotRows(env), before, 'a read failure must not write an event or pointer');
    assert.equal(eventCount(env), 0);
    assert.equal(pointerCount(env), 0);
    const status = await statusOf(env);
    assert.equal(status.state, 'INCOMPLETE');
    // Retry succeeds once the store recovers.
    const retry = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
    assert.equal(retry.state, 'APPROVED');
  }
});

// ---------------------------------------------------------------------------------------------
// 5. Allowlist validation, idempotency and removal
// ---------------------------------------------------------------------------------------------

test('allowlist: initialize validates the account list and never writes invalid content', async () => {
  const env = environment();
  await saveMapping(env);

  const invalidLists: { label: string; accounts: unknown }[] = [
    { label: 'empty list', accounts: [] },
    { label: 'whitespace account', accounts: ['   '] },
    { label: 'too-short account', accounts: ['short'] },
    { label: 'too-long account', accounts: ['a'.repeat(129)] },
    { label: 'malformed account', accounts: [APPROVER, 'not a valid account!'] },
    { label: 'duplicate accounts', accounts: [APPROVER, APPROVER] },
    { label: 'non-array', accounts: 'not-an-array' },
  ];
  for (const entry of invalidLists) {
    const before = snapshotRows(env);
    const result = await initializeApprovers(ADMIN_CONTEXT, entry.accounts as string[], env.deps);
    assert.equal(result.state, 'INVALID', `${entry.label}: must be INVALID`);
    assert.equal(result.stage, 'approvers');
    assert.equal(result.mapping?.issueKey, MAPPING.issueKey);
    assert.ok(result.detail.length > 0);
    assert.equal(snapshotRows(env), before, `${entry.label}: invalid initialization must not write`);
    assert.equal(env.store.rows.has(env.allowlistKey), false);
  }

  // A valid initialization creates the schema-version-2 record at revision 1 with real 24-hex ids.
  const initialized = await initializeApprovers(ADMIN_CONTEXT, [APPROVER], env.deps);
  assert.equal(initialized.state, 'READY');
  const record = objectAt(env, env.allowlistKey);
  assert.equal(record.schemaVersion, 2);
  assert.deepEqual(record.accounts, [APPROVER]);
  assert.equal(record.revision, 1);
  assert.equal(record.updatedAt, NOW_ISO);
  assert.equal(record.updatedBy, ADMIN);
  for (const account of [APPROVER, SECOND_APPROVER, ADMIN, OUTSIDER]) {
    assert.match(account, /^[A-Za-z0-9][A-Za-z0-9:._-]{5,127}$/);
  }

  // Re-initializing replaces the list and increments the revision.
  const replaced = await initializeApprovers(ADMIN_CONTEXT, [APPROVER, SECOND_APPROVER], env.deps);
  assert.equal(replaced.state, 'READY');
  assert.deepEqual(
    env.store.rows.get(env.allowlistKey),
    allowlistValue([APPROVER, SECOND_APPROVER], 2),
  );
});

test('allowlist: add/remove validation, idempotent add, and final-approver protection', async () => {
  const env = environment();
  await saveMapping(env);
  await initializeAllowlist(env, [APPROVER]);

  // Adding an existing account is idempotent: READY, same revision, no write.
  const beforeIdempotentAdd = snapshotRows(env);
  const setsBefore = env.store.sets.length;
  const existing = await addApprover(ADMIN_CONTEXT, APPROVER, env.deps);
  assert.equal(existing.state, 'READY');
  assert.match(existing.detail, /already present/);
  assert.equal(snapshotRows(env), beforeIdempotentAdd);
  assert.equal(env.store.sets.length, setsBefore);

  // Invalid account ids are refused without altering the list.
  for (const bad of ['', '   ', 'short', 'a'.repeat(129), 'bad id!']) {
    const before = snapshotRows(env);
    const result = await addApprover(ADMIN_CONTEXT, bad, env.deps);
    assert.equal(result.state, 'INVALID', `add ${JSON.stringify(bad)} must be INVALID`);
    assert.equal(result.stage, 'approvers');
    assert.equal(snapshotRows(env), before, `add ${JSON.stringify(bad)} must not write`);
    assert.deepEqual(objectAt(env, env.allowlistKey).accounts, [APPROVER]);
  }

  // Adding a new account bumps the revision and records the actor/time.
  const added = await addApprover(ADMIN_CONTEXT, SECOND_APPROVER, env.deps);
  assert.equal(added.state, 'READY');
  assert.deepEqual(
    env.store.rows.get(env.allowlistKey),
    allowlistValue([APPROVER, SECOND_APPROVER], 2),
  );

  // Removing an absent account is refused and changes nothing.
  {
    const before = snapshotRows(env);
    const absent = await removeApprover(ADMIN_CONTEXT, OUTSIDER, env.deps);
    assert.equal(absent.state, 'INVALID');
    assert.match(absent.detail, /not in approver list/);
    assert.equal(snapshotRows(env), before);
  }

  // Removing a non-final approver is allowed and bumps the revision.
  {
    const removed = await removeApprover(ADMIN_CONTEXT, SECOND_APPROVER, env.deps);
    assert.equal(removed.state, 'READY');
    assert.deepEqual(env.store.rows.get(env.allowlistKey), allowlistValue([APPROVER], 3));
  }

  // Removing the final approver is refused and the list is unchanged.
  {
    const before = snapshotRows(env);
    const setsBeforeFinal = env.store.sets.length;
    const finalAttempt = await removeApprover(ADMIN_CONTEXT, APPROVER, env.deps);
    assert.equal(finalAttempt.state, 'INVALID');
    assert.match(finalAttempt.detail, /final approver cannot be removed/);
    assert.equal(snapshotRows(env), before);
    assert.equal(env.store.sets.length, setsBeforeFinal);
    assert.deepEqual(objectAt(env, env.allowlistKey).accounts, [APPROVER]);
  }

  // Adding an approver to a repository whose list was never initialized is INCOMPLETE, not READY.
  {
    const uninitialized = environment();
    await saveMapping(uninitialized);
    const addedToMissing = await addApprover(ADMIN_CONTEXT, SECOND_APPROVER, uninitialized.deps);
    assert.equal(addedToMissing.state, 'INCOMPLETE');
    assert.match(addedToMissing.detail, /not initialized/);
    assert.equal(uninitialized.store.rows.has(uninitialized.allowlistKey), false);
  }
});

test('allowlist: malformed stored lists block initialization and approval without being overwritten', async () => {
  const malformed: { label: string; value: unknown }[] = [
    {
      label: 'unsupported schemaVersion',
      value: allowlistValue([APPROVER], 1, { schemaVersion: 99 }),
    },
    {
      label: 'invalid account entry',
      value: allowlistValue(['not a valid id'], 1),
    },
    {
      label: 'duplicate accounts',
      value: allowlistValue([APPROVER, APPROVER], 1),
    },
    {
      label: 'non-positive revision',
      value: allowlistValue([APPROVER], 0),
    },
    {
      label: 'malformed timestamp',
      value: allowlistValue([APPROVER], 1, { updatedAt: 'not-a-date' }),
    },
    {
      label: 'not an object',
      value: 'malformed',
    },
  ];
  for (const entry of malformed) {
    const env = environment();
    await saveMapping(env);
    env.store.rows.set(env.allowlistKey, structuredClone(entry.value));
    const before = snapshotRows(env);

    const attempted = await initializeApprovers(ADMIN_CONTEXT, [SECOND_APPROVER], env.deps);
    assert.equal(attempted.state, 'INVALID', `${entry.label}: malformed storage must block re-initialization`);
    assert.match(attempted.detail, /malformed|unsupported schema/i);
    assert.equal(snapshotRows(env), before, `${entry.label}: malformed storage must not be overwritten`);

    const denied = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
    assert.equal(denied.state, 'AUTHORIZATION_DENIED', `${entry.label}: malformed storage must contain nobody`);
    assert.equal(snapshotRows(env), before);
    assert.equal(eventCount(env), 0);
    assert.equal(pointerCount(env), 0);
    assert.equal((await statusOf(env)).state, 'INCOMPLETE');
  }
});

test('allowlist: a removed approver is denied approval and revocation; remaining approvers still work', async () => {
  const env = environment();
  await saveMapping(env);
  await initializeAllowlist(env, [APPROVER, SECOND_APPROVER]);

  const removed = await removeApprover(ADMIN_CONTEXT, SECOND_APPROVER, env.deps);
  assert.equal(removed.state, 'READY');
  assert.deepEqual(objectAt(env, env.allowlistKey).accounts, [APPROVER]);

  const before = snapshotRows(env);
  const deniedApprove = await approveCurrentPolicy(contextFor(SECOND_APPROVER), env.deps);
  assert.equal(deniedApprove.state, 'AUTHORIZATION_DENIED');
  assert.equal(deniedApprove.detail, 'this account is not authorized to perform that action');
  const deniedRevoke = await revokeCurrentApproval(contextFor(SECOND_APPROVER), env.deps);
  assert.equal(deniedRevoke.state, 'AUTHORIZATION_DENIED');
  assert.equal(deniedRevoke.detail, 'this account is not authorized to perform that action');
  assert.equal(snapshotRows(env), before);
  assert.equal(eventCount(env), 0);
  assert.equal(pointerCount(env), 0);

  const approved = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(approved.state, 'APPROVED');
  assert.equal((await statusOf(env, APPROVER)).state, 'APPROVED');
  assert.equal(eventRecord(env).approverAccountId, APPROVER);
});

test('allowlist: administrator authority is re-checked at the commit boundary (controlled store hook); a denied commit writes nothing', async () => {
  const env = environment();
  await saveMapping(env);

  let fired = false;
  env.store.hooks.afterGet = (key) => {
    if (!fired && key === env.allowlistKey) {
      fired = true;
      env.admins.delete(ADMIN);
    }
  };
  const before = snapshotRows(env);
  const denied = await initializeApprovers(ADMIN_CONTEXT, [APPROVER], env.deps);
  assert.equal(fired, true, 'the hook must have fired when the allowlist was read');
  assert.equal(denied.state, 'CONFLICT');
  assert.match(denied.detail, /does not administer|authorization/i);
  assert.equal(snapshotRows(env), before, 'withdrawn authority must prevent the allowlist write');
  assert.equal(env.store.rows.has(env.allowlistKey), false);

  // Authority restored: the operation can be retried.
  env.admins.add(ADMIN);
  const retried = await initializeApprovers(ADMIN_CONTEXT, [APPROVER], env.deps);
  assert.equal(retried.state, 'READY');
  assert.deepEqual(objectAt(env, env.allowlistKey).accounts, [APPROVER]);

  // Same boundary for addApprover.
  let addFired = false;
  env.store.hooks.afterGet = (key) => {
    if (!addFired && key === env.allowlistKey) {
      addFired = true;
      env.admins.delete(ADMIN);
    }
  };
  const beforeAdd = snapshotRows(env);
  const deniedAdd = await addApprover(ADMIN_CONTEXT, SECOND_APPROVER, env.deps);
  assert.equal(addFired, true);
  assert.equal(deniedAdd.state, 'CONFLICT');
  assert.equal(snapshotRows(env), beforeAdd);
  assert.deepEqual(objectAt(env, env.allowlistKey).accounts, [APPROVER]);
});

test('approval: authority is re-checked before the pointer commit; withdrawal produces AUTHORIZATION_DENIED with the event recorded but no active approval', async () => {
  const env = environment();
  await saveMapping(env);
  await initializeAllowlist(env, [APPROVER, SECOND_APPROVER]);

  let fired = false;
  env.store.hooks.afterSet = (key) => {
    if (!fired && key.startsWith(env.eventPrefix)) {
      fired = true;
      // A concurrent administrator removes APPROVER while the event write is completing.
      env.store.rows.set(env.allowlistKey, allowlistValue([SECOND_APPROVER], 2));
    }
  };

  const denied = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(fired, true);
  assert.equal(denied.state, 'AUTHORIZATION_DENIED');
  assert.equal(denied.stage, 'approvers');
  assert.equal(denied.detail, 'this account is not authorized to perform that action');
  assertNoApprovalSignal(denied, 'approval commit-boundary withdrawal');
  assert.equal(eventCount(env), 1, 'the immutable event was already written');
  assert.equal(pointerCount(env), 0, 'no pointer was written after authority was withdrawn');
  assert.equal(pointerRecordSafe(env), undefined);

  const status = await statusOf(env, SECOND_APPROVER);
  assert.equal(status.state, 'INCOMPLETE');
  assert.equal(status.ledger?.state, 'INCOMPLETE');
  assertNoApprovalSignal(status, 'event written, pointer absent');

  // The removed account cannot retry; the still-authorized account can complete the pointer.
  const retryDenied = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(retryDenied.state, 'AUTHORIZATION_DENIED');
  assert.equal(pointerCount(env), 0);

  const repaired = await approveCurrentPolicy(contextFor(SECOND_APPROVER), env.deps);
  assert.equal(repaired.state, 'APPROVED', `repair by the remaining approver failed: ${repaired.detail}`);
  assert.equal(eventCount(env), 1);
  assert.equal(pointerCount(env), 1);
  assert.equal(eventRecord(env).approverAccountId, APPROVER, 'the event keeps its original approver');
  assert.equal((await statusOf(env, SECOND_APPROVER)).state, 'APPROVED');
});

function pointerRecordSafe(env: Env): Record<string, unknown> | undefined {
  return env.store.rows.has(env.pointerKey) ? objectAt(env, env.pointerKey) : undefined;
}

test('approval: a revocation marker committed while the approval event is written blocks the APPROVED pointer and leaves the policy REVOKED', async () => {
  const env = environment();
  await saveMapping(env);
  await initializeAllowlist(env, [APPROVER, SECOND_APPROVER]);
  const identity = ledgerIdentity(ADDRESS, MAPPING);

  let fired = false;
  let revocationId: string | undefined;
  env.store.hooks.afterSet = (key, value) => {
    if (fired || !key.startsWith(env.eventPrefix)) return;
    fired = true;
    // A concurrent revocation of the just-written approval: the immutable marker and its REVOKED
    // pointer land after the approval event commits but before approveCurrentPolicy can write the
    // APPROVED pointer. The marker write is simulated directly (the real write is FAIL_IF_EXISTS).
    const approval = value as ApprovalEvent;
    const revocation = buildRevocationEvent({ approval, revokerAccountId: SECOND_APPROVER, at: NOW });
    revocationId = revocation.revocationId;
    const revokedPointer = buildRevokedPointer({
      identity,
      approval,
      revocation,
      actorAccountId: SECOND_APPROVER,
      at: NOW,
    });
    env.store.rows.set(revokedKey(identity.scopeHash, approval.approvalId), revocation);
    env.store.rows.set(env.pointerKey, revokedPointer);
  };

  const result = await approveCurrentPolicy(contextFor(APPROVER), env.deps);
  assert.equal(fired, true, 'the hook must fire when the approval event is committed');
  assert.equal(result.state, 'REVOKED');
  assert.match(result.detail, /revok/i);
  assertNoApprovalSignal(result, 'revocation committed during the approval event write');

  assert.equal(eventCount(env), 1);
  assert.equal(markerCount(env), 1);
  assert.equal(
    env.store.sets.filter((entry) => entry.key === env.pointerKey).length,
    0,
    'approve must not write an APPROVED pointer once the marker exists',
  );
  assert.equal(pointerRecord(env).status, 'REVOKED');
  assert.equal(pointerRecord(env).revocationId, revocationId);
  assert.equal(pointerRecord(env).approvalId, eventRecord(env).approvalId);
  assert.equal(markerRecord(env).revocationId, revocationId);

  // The marker is authoritative on every read path even though the event remains in storage.
  const status = await statusOf(env);
  assert.equal(status.state, 'REVOKED');
  assert.equal(status.ledger?.state, 'REVOKED');
  assertNoApprovalSignal(status, 'revocation committed during the approval event write');
  const read = await blockedPolicyRead(env, 'revocation committed during the approval event write');
  assert.equal(read.ledger?.state, 'REVOKED');
});

test('revocation: authority is re-checked before the REVOKED pointer commit; the marker blocks and another approver can repair the pointer', async () => {
  const env = await approvedEnvironment();
  let fired = false;
  env.store.hooks.afterSet = (key) => {
    if (!fired && key.startsWith(env.markerPrefix)) {
      fired = true;
      // A concurrent administrator removes APPROVER while the marker write is completing.
      env.store.rows.set(env.allowlistKey, allowlistValue([SECOND_APPROVER], 2));
    }
  };

  const denied = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
  assert.equal(fired, true);
  assert.equal(denied.state, 'AUTHORIZATION_DENIED');
  assert.equal(denied.stage, 'approvers');
  assert.equal(denied.detail, 'this account is not authorized to perform that action');
  assert.notEqual(denied.state, 'REVOKED');
  assert.equal(markerCount(env), 1);
  assert.equal(pointerRecord(env).status, 'APPROVED', 'no REVOKED pointer was committed after authority was withdrawn');

  // The marker still blocks merge/status even though the pointer is stale.
  const status = await statusOf(env, SECOND_APPROVER);
  assert.equal(status.state, 'REVOKED');
  assert.equal(status.ledger?.state, 'REVOKED');
  assertNoApprovalSignal(status, 'marker written, revocation pointer withheld');
  const read = await blockedPolicyRead(env, 'marker written, revocation pointer withheld');
  assert.equal(read.ledger?.state, 'REVOKED');

  // The removed account cannot repair; the still-authorized account can.
  const retryDenied = await revokeCurrentApproval(contextFor(APPROVER), env.deps);
  assert.equal(retryDenied.state, 'AUTHORIZATION_DENIED');
  assert.equal(pointerRecord(env).status, 'APPROVED');

  const repaired = await revokeCurrentApproval(contextFor(SECOND_APPROVER), env.deps);
  assert.equal(repaired.state, 'REVOKED', `repair by the remaining approver failed: ${repaired.detail}`);
  assert.equal(pointerRecord(env).status, 'REVOKED');
  assert.equal(markerRecord(env).revokerAccountId, APPROVER, 'the marker keeps its original revoker');
  assert.equal((await statusOf(env, SECOND_APPROVER)).state, 'REVOKED');
});

test('allowlist administration: non-administrators are denied and nothing is written', async () => {
  const env = environment();
  await saveMapping(env);

  for (const operation of [
    () => initializeApprovers(contextFor(APPROVER), [APPROVER], env.deps),
    () => addApprover(contextFor(APPROVER), SECOND_APPROVER, env.deps),
    () => removeApprover(contextFor(APPROVER), APPROVER, env.deps),
  ]) {
    const before = snapshotRows(env);
    const denied = await operation();
    assert.equal(denied.state, 'AUTHORIZATION_DENIED');
    assert.equal(snapshotRows(env), before);
    assert.equal(env.store.rows.has(env.allowlistKey), false);
  }

  const initialized = await initializeApprovers(ADMIN_CONTEXT, [APPROVER], env.deps);
  assert.equal(initialized.state, 'READY');
  const beforeRemove = snapshotRows(env);
  const deniedRemove = await removeApprover(contextFor(APPROVER), APPROVER, env.deps);
  assert.equal(deniedRemove.state, 'AUTHORIZATION_DENIED');
  assert.equal(snapshotRows(env), beforeRemove);
  assert.equal(env.store.rows.has(env.allowlistKey), true);
});

test('resolver: initializeApprovers rejects a mixed payload instead of filtering non-strings', async () => {
  const env = environment();
  await saveMapping(env);
  const handlers = createAdminHandlers(env.deps);
  const context = {
    accountId: ADMIN,
    workspaceId: WORKSPACE,
    extension: { repository: { uuid: REPOSITORY } },
  };

  const mixed = await handlers.initializeApprovers({
    context,
    payload: { accounts: [APPROVER, 123] },
  });
  assert.equal(mixed.state, 'INVALID');
  assert.match(mixed.detail, /entry 2 is not a valid account id/);
  assert.equal(env.store.rows.has(env.allowlistKey), false, 'a rejected list must not be truncated and stored');

  const valid = await handlers.initializeApprovers({ context, payload: { accounts: [APPROVER] } });
  assert.equal(valid.state, 'READY');
  const stored = env.store.rows.get(env.allowlistKey) as { accounts: string[] };
  assert.deepEqual(stored.accounts, [APPROVER]);
});
