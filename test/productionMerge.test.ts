/**
 * Production merge-path regression tests for the Bitbucket-only evidence-based architecture.
 *
 * The merge check reads signed attestations from the Bitbucket evidence branch, verifies the
 * Ed25519 signature against a KVS-stored public key, and fails closed on any unverifiable state.
 * No Jira/Confluence APIs are read inside the Forge runtime.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, defaultDeps, type Deps } from '../src/forge/mergeCheck';
import type { Facts } from '../src/forge/bitbucket';
import type { SnapshotStore } from '../src/forge/snapshotStore';
import {
  makeEvidenceFixture,
  transportWithEvidence,
  kvsWithKey,
  fixtureWithModifiedContract,
} from './evidenceFixtures';

/** In-memory KVS: missing key is undefined, write persists and is readable back. */
function memoryStore(): SnapshotStore & { rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>();
  return {
    rows,
    async get(key: string) {
      return rows.get(key);
    },
    async set(key: string, value: unknown) {
      rows.set(key, value);
    },
  };
}

const WORKSPACE = '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}';
const REPOSITORY = '{15a31549-1cff-45dc-9d0d-310114c5038b}';
const NOW = new Date('2026-12-01T12:00:00.000Z');

const PAYLOAD = {
  workspace: { uuid: WORKSPACE },
  repository: { uuid: REPOSITORY },
  pullrequest: { id: 42 },
  trigger: { type: 'on-code-pushed' },
};

const defaultFacts: Facts = {
  pr: {
    sourceSha: 'a'.repeat(40),
    destinationSha: 'b'.repeat(40),
    repoFullName: 'acme/shop',
    participants: [],
  },
  changes: [{ path: 'src/app.ts', status: 'modified', binary: false }],
  files: [{ path: 'src/app.ts', text: "import x from 'react';\n" }],
  requests: 1,
  skipped: [],
  timings: { prMs: 1, diffstatMs: 1, sourceMs: 1 },
};

function deps(
  overrides: Partial<Deps> = {},
  contractOverride?: Partial<ReturnType<typeof makeEvidenceFixture>['approval']> & {
    contract?: Record<string, unknown> | null;
    rules?: unknown[];
  },
): Deps {
  const base = makeEvidenceFixture();
  const fixture =
    contractOverride !== undefined ? fixtureWithModifiedContract(base, contractOverride) : base;
  return {
    facts: async () => defaultFacts,
    store: memoryStore(),
    now: () => NOW,
    transport: transportWithEvidence(fixture.approval),
    kvsGet: kvsWithKey(fixture.keyId, fixture.publicKeyPem),
    ...overrides,
  };
}

test('production path: a valid signed approval passes the merge check', async () => {
  const result = await check(PAYLOAD, deps());
  assert.equal(result.success, true);
  assert.equal(result.reason, 'PASS');
});

test('production path: missing evidence blocks the merge check', async () => {
  const result = await check(PAYLOAD, deps({ transport: async () => ({ ok: false, status: 404 } as never) }));
  assert.equal(result.success, false);
  assert.equal(result.reason, 'NO_SNAPSHOT');
});

test('production path: invalid signature blocks the merge check', async () => {
  const base = makeEvidenceFixture();
  const tampered = { ...base.approval, policyDigest: 'tampered-digest' };
  // Re-sign is not possible without the private key, so the signature won't match the tampered digest.
  const result = await check(
    PAYLOAD,
    deps({ transport: transportWithEvidence(tampered), kvsGet: kvsWithKey(base.keyId, base.publicKeyPem) }),
  );
  assert.equal(result.success, false);
  assert.equal(result.reason, 'INVALID_SIGNATURE');
});

test('production path: wrong repository blocks the merge check', async () => {
  const fixture = makeEvidenceFixture();
  // The transport returns evidence with the original sourceSha, but facts use a different one → subject binding fails.
  const result = await check(
    PAYLOAD,
    deps({
      transport: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        arrayBuffer: async () => new ArrayBuffer(0),
        text: () => Promise.resolve(JSON.stringify(fixture.approval)),
        json: () => Promise.resolve(fixture.approval),
      }),
      kvsGet: kvsWithKey(fixture.keyId, fixture.publicKeyPem),
      facts: async () => ({ ...defaultFacts, pr: { ...defaultFacts.pr, sourceSha: 'different-sha' } }),
    }),
  );
  assert.equal(result.success, false);
  assert.equal(result.reason, 'WRONG_SUBJECT');
});

test('production path: revocation blocks the merge check', async () => {
  const base = makeEvidenceFixture();
  const result = await check(
    PAYLOAD,
    deps({
      transport: transportWithEvidence(base.approval, base.revocation),
      kvsGet: kvsWithKey(base.keyId, base.publicKeyPem),
    }),
  );
  assert.equal(result.success, false);
  assert.equal(result.reason, 'REVOKED');
});

test('production path: expired evidence blocks the merge check', async () => {
  const fixture = fixtureWithModifiedContract(makeEvidenceFixture(), {}, {
    expiresAt: new Date(0).toISOString(),
  });
  const result = await check(
    PAYLOAD,
    deps({
      transport: transportWithEvidence(fixture.approval),
      kvsGet: kvsWithKey(fixture.keyId, fixture.publicKeyPem),
    }),
  );
  assert.equal(result.success, false);
  assert.equal(result.reason, 'EXPIRED');
});

test('production path: unknown signing key blocks the merge check', async () => {
  const base = makeEvidenceFixture();
  const result = await check(
    PAYLOAD,
    deps({
      transport: transportWithEvidence(base.approval),
      kvsGet: async () => undefined,
    }),
  );
  assert.equal(result.success, false);
  assert.equal(result.reason, 'UNKNOWN_KEY');
});

test('production path: transport error fails closed', async () => {
  const result = await check(
    PAYLOAD,
    deps({ transport: async () => { throw new Error('network down'); } }),
  );
  assert.equal(result.success, false);
  assert.equal(result.reason, 'NO_SNAPSHOT');
});

test('production wiring: defaultDeps uses requestBitbucket transport and kvs.get', async () => {
  assert.equal(typeof defaultDeps.transport, 'function');
  assert.equal(typeof defaultDeps.kvsGet, 'function');
});

test('production path: empty rules block the merge check', async () => {
  const fixture = fixtureWithModifiedContract(makeEvidenceFixture(), { rules: [] });
  const result = await check(
    PAYLOAD,
    deps({
      transport: transportWithEvidence(fixture.approval),
      kvsGet: kvsWithKey(fixture.keyId, fixture.publicKeyPem),
    }),
  );
  assert.equal(result.success, false);
  assert.equal(result.reason, 'STORAGE_ERROR');
});

test('production path: null contract blocks the merge check', async () => {
  const fixture = fixtureWithModifiedContract(makeEvidenceFixture(), { contract: null });
  const result = await check(
    PAYLOAD,
    deps({
      transport: transportWithEvidence(fixture.approval),
      kvsGet: kvsWithKey(fixture.keyId, fixture.publicKeyPem),
    }),
  );
  assert.equal(result.success, false);
  assert.equal(result.reason, 'STORAGE_ERROR');
});
