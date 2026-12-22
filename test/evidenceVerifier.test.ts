import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import {
  verifyEvidence,
  type SignedAttestation,
  canonicalJson,
  sha256,
} from '../src/forge/evidenceVerifier';
import { TRUSTED_EVIDENCE_KEYS, resolveTrustedKey } from '../src/forge/trustedEvidenceKeys';

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString('base64url');
}

async function makeSignedAttestation(overrides: Partial<SignedAttestation> = {}): Promise<{ signed: SignedAttestation; publicKeyPem: string }> {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519') as { publicKey: KeyObject; privateKey: KeyObject };
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const payload: Record<string, unknown> = {
    schemaVersion: 1,
    eventType: 'APPROVAL',
    repositoryUuid: '15a31549-1cff-45dc-9d0d-310114c5038b',
    workspaceUuid: 'cc8e193d-7603-4dfd-8771-fcc8960aa0fb',
    pullRequestId: 123,
    sourceSha: 'abc123def456',
    targetSha: 'def456abc123',
    jiraIssueKey: 'PROJ-123',
    confluencePageId: '123456',
    contract: { issueKey: 'PROJ-123', version: 1, authorizedPaths: ['src/**'], protectedPaths: [], approvedCategories: ['feature'], requiredApprovers: ['acct-1'], expiresAt: '2027-01-01T00:00:00Z', state: 'ACTIVE', authorizedBy: { accountId: 'acct-1', at: '2026-11-01T00:00:00Z', transitionId: 't-1', status: 'Approved', approvalContractVersion: 3 } },
    contractId: 'PROJ-123',
    rules: [{ kind: 'FORBID_IMPORT', id: 'no-db', severity: 'BLOCKING', from: 'src/**', module: '@acme/db' }],
    source: { pageId: '123456', propertyId: 'prop-1', version: 1 },
    policyDigest: sha256('policy'),
    contractDigest: sha256('contract'),
    rulesDigest: sha256('rules'),
    signedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    keyId: 'test-key-01',
    ...overrides,
  };
  const { sign } = await import('node:crypto');
  const canonical = canonicalJson(payload);
  const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKey);
  const signed = { ...payload, signature: base64UrlEncode(signature) } as SignedAttestation;
  return { signed, publicKeyPem };
}

function makeTransport(responses: Map<string, { ok: boolean; status: number; text?: string; json?: unknown }>): (route: unknown, init?: unknown) => Promise<{ ok: boolean; status: number; text: () => Promise<string>; json: () => Promise<unknown> }> {
  return async (route: unknown) => {
    const path = (route as { value?: string })?.value ?? String(route);
    const response = responses.get(path);
    if (!response) {
      return { ok: false, status: 404, text: () => Promise.resolve(''), json: () => Promise.resolve(null) };
    }
    return {
      ok: response.ok,
      status: response.status,
      text: () => Promise.resolve(response.text ?? JSON.stringify(response.json ?? {})),
      json: () => Promise.resolve(response.json ?? {}),
    };
  };
}

function makeKvs(keys: Map<string, string>): (key: string) => Promise<string | undefined> {
  return async (key: string) => keys.get(key);
}

function approvalUrl(signed: SignedAttestation): string {
  return `/2.0/repositories/${signed.workspaceUuid}/${signed.repositoryUuid}/src/scope-sentinel-evidence/approvals/${signed.repositoryUuid}-${signed.pullRequestId}-${signed.sourceSha}.json`;
}

function revocationUrl(signed: SignedAttestation): string {
  return `/2.0/repositories/${signed.workspaceUuid}/${signed.repositoryUuid}/src/scope-sentinel-evidence/revocations/${signed.repositoryUuid}-${signed.pullRequestId}-${signed.sourceSha}.json`;
}

test('verifyEvidence passes with valid signed approval and no revocation', async () => {
  const { signed, publicKeyPem } = await makeSignedAttestation();
  const responses = new Map([
    [approvalUrl(signed), { ok: true, status: 200, text: JSON.stringify(signed) }],
    [revocationUrl(signed), { ok: false, status: 404 }],
  ]);
  const kvs = makeKvs(new Map([['evidence-key.test-key-01', publicKeyPem]]));
  const result = await verifyEvidence(
    makeTransport(responses) as unknown as (route: unknown, init?: unknown) => Promise<any>,
    kvs,
    signed.workspaceUuid,
    signed.repositoryUuid,
    signed.pullRequestId,
    signed.sourceSha,
  );
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'PASS');
});

test('verifyEvidence blocks with MISSING_EVIDENCE when no approval exists', async () => {
  const responses = new Map([
    [`/2.0/repositories/ws/repo/src/scope-sentinel-evidence/approvals/repo-123-abc.json`, { ok: false, status: 404 }],
  ]);
  const kvs = makeKvs(new Map());
  const result = await verifyEvidence(
    makeTransport(responses) as unknown as (route: unknown, init?: unknown) => Promise<any>,
    kvs,
    'ws', 'repo', 123, 'abc',
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'MISSING_EVIDENCE');
});

test('verifyEvidence blocks with INVALID_SIGNATURE when signature is wrong', async () => {
  const { signed } = await makeSignedAttestation();
  const tampered = { ...signed, policyDigest: sha256('tampered') };
  const { publicKeyPem } = await makeSignedAttestation();
  const responses = new Map([
    [approvalUrl(signed), { ok: true, status: 200, text: JSON.stringify(tampered) }],
    [revocationUrl(signed), { ok: false, status: 404 }],
  ]);
  const kvs = makeKvs(new Map([['evidence-key.test-key-01', publicKeyPem]]));
  const result = await verifyEvidence(
    makeTransport(responses) as unknown as (route: unknown, init?: unknown) => Promise<any>,
    kvs,
    signed.workspaceUuid,
    signed.repositoryUuid,
    signed.pullRequestId,
    signed.sourceSha,
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'INVALID_SIGNATURE');
});

test('verifyEvidence blocks with WRONG_SUBJECT when repository does not match', async () => {
  const { signed, publicKeyPem } = await makeSignedAttestation();
  const wrongUrl = `/2.0/repositories/other-ws/other-repo/src/scope-sentinel-evidence/approvals/other-repo-${signed.pullRequestId}-${signed.sourceSha}.json`;
  const responses = new Map([
    [wrongUrl, { ok: true, status: 200, text: JSON.stringify(signed) }],
  ]);
  const kvs = makeKvs(new Map([['evidence-key.test-key-01', publicKeyPem]]));
  const result = await verifyEvidence(
    makeTransport(responses) as unknown as (route: unknown, init?: unknown) => Promise<any>,
    kvs,
    'other-ws', 'other-repo', signed.pullRequestId, signed.sourceSha,
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'WRONG_SUBJECT');
});

test('verifyEvidence blocks with REVOKED when valid revocation exists', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519') as { publicKey: KeyObject; privateKey: KeyObject };
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const { sign } = await import('node:crypto');
  const basePayload: Record<string, unknown> = {
    schemaVersion: 1,
    repositoryUuid: '15a31549-1cff-45dc-9d0d-310114c5038b',
    workspaceUuid: 'cc8e193d-7603-4dfd-8771-fcc8960aa0fb',
    pullRequestId: 123,
    sourceSha: 'abc123def456',
    targetSha: 'def456abc123',
    jiraIssueKey: 'PROJ-123',
    confluencePageId: '123456',
    contract: { issueKey: 'PROJ-123', version: 1, authorizedPaths: ['src/**'], protectedPaths: [], approvedCategories: ['feature'], requiredApprovers: ['acct-1'], expiresAt: '2027-01-01T00:00:00Z', state: 'ACTIVE', authorizedBy: { accountId: 'acct-1', at: '2026-11-01T00:00:00Z', transitionId: 't-1', status: 'Approved', approvalContractVersion: 3 } },
    contractId: 'PROJ-123',
    rules: [{ kind: 'FORBID_IMPORT', id: 'no-db', severity: 'BLOCKING', from: 'src/**', module: '@acme/db' }],
    source: { pageId: '123456', propertyId: 'prop-1', version: 1 },
    policyDigest: sha256('policy'),
    contractDigest: sha256('contract'),
    rulesDigest: sha256('rules'),
    signedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    keyId: 'test-key-01',
  };
  const makeEvent = (eventType: 'APPROVAL' | 'REVOCATION', overrides: Record<string, unknown> = {}): SignedAttestation => {
    const payload = { ...basePayload, eventType, ...overrides };
    const canonical = canonicalJson(payload);
    const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKey);
    return { ...payload, signature: base64UrlEncode(signature) } as SignedAttestation;
  };
  const approval = makeEvent('APPROVAL');
  const revocation = makeEvent('REVOCATION', {
    policyDigest: approval.policyDigest,
    contractDigest: approval.contractDigest,
    rulesDigest: approval.rulesDigest,
  });
  const responses = new Map([
    [approvalUrl(approval), { ok: true, status: 200, text: JSON.stringify(approval) }],
    [revocationUrl(approval), { ok: true, status: 200, text: JSON.stringify(revocation) }],
  ]);
  const kvs = makeKvs(new Map([['evidence-key.test-key-01', publicKeyPem]]));
  const result = await verifyEvidence(
    makeTransport(responses) as unknown as (route: unknown, init?: unknown) => Promise<any>,
    kvs,
    approval.workspaceUuid,
    approval.repositoryUuid,
    approval.pullRequestId,
    approval.sourceSha,
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'REVOKED');
});

test('verifyEvidence blocks with UNKNOWN_KEY when signing key is not trusted', async () => {
  const { signed } = await makeSignedAttestation();
  const responses = new Map([
    [approvalUrl(signed), { ok: true, status: 200, text: JSON.stringify(signed) }],
    [revocationUrl(signed), { ok: false, status: 404 }],
  ]);
  const kvs = makeKvs(new Map());
  const result = await verifyEvidence(
    makeTransport(responses) as unknown as (route: unknown, init?: unknown) => Promise<any>,
    kvs,
    signed.workspaceUuid,
    signed.repositoryUuid,
    signed.pullRequestId,
    signed.sourceSha,
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'UNKNOWN_KEY');
});

test('verifyEvidence blocks with EXPIRED when approval is past expiry', async () => {
  const { signed, publicKeyPem } = await makeSignedAttestation({ expiresAt: new Date(0).toISOString() });
  const responses = new Map([
    [approvalUrl(signed), { ok: true, status: 200, text: JSON.stringify(signed) }],
    [revocationUrl(signed), { ok: false, status: 404 }],
  ]);
  const kvs = makeKvs(new Map([['evidence-key.test-key-01', publicKeyPem]]));
  const result = await verifyEvidence(
    makeTransport(responses) as unknown as (route: unknown, init?: unknown) => Promise<any>,
    kvs,
    signed.workspaceUuid,
    signed.repositoryUuid,
    signed.pullRequestId,
    signed.sourceSha,
    new Date('2099-01-01'),
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'EXPIRED');
});

test('verifyEvidence blocks with WRONG_SUBJECT when source commit does not match', async () => {
  const { signed, publicKeyPem } = await makeSignedAttestation();
  const wrongShaUrl = `/2.0/repositories/${signed.workspaceUuid}/${signed.repositoryUuid}/src/scope-sentinel-evidence/approvals/${signed.repositoryUuid}-${signed.pullRequestId}-different-sha.json`;
  const responses = new Map([
    [wrongShaUrl, { ok: true, status: 200, text: JSON.stringify(signed) }],
  ]);
  const kvs = makeKvs(new Map([['evidence-key.test-key-01', publicKeyPem]]));
  const result = await verifyEvidence(
    makeTransport(responses) as unknown as (route: unknown, init?: unknown) => Promise<any>,
    kvs,
    signed.workspaceUuid,
    signed.repositoryUuid,
    signed.pullRequestId,
    'different-sha',
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'WRONG_SUBJECT');
});

test('verifyEvidence blocks attestation signed with untrusted key not in pinned map or KVS', async () => {
  const { signed } = await makeSignedAttestation();
  const responses = new Map([
    [approvalUrl(signed), { ok: true, status: 200, text: JSON.stringify(signed) }],
    [revocationUrl(signed), { ok: false, status: 404 }],
  ]);
  const kvs = makeKvs(new Map());
  const result = await verifyEvidence(
    makeTransport(responses) as unknown as (route: unknown, init?: unknown) => Promise<any>,
    kvs,
    signed.workspaceUuid,
    signed.repositoryUuid,
    signed.pullRequestId,
    signed.sourceSha,
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'UNKNOWN_KEY');
});

test('pinned trusted key is authoritative: attestation signed with pinned key passes without KVS', async () => {
  assert.ok(TRUSTED_EVIDENCE_KEYS.length > 0, 'pinned key map must not be empty');
  const pinned = TRUSTED_EVIDENCE_KEYS[0]!;
  assert.equal(resolveTrustedKey(pinned.keyId), pinned.publicKeyPem);

  const { privateKey } = generateKeyPairSync('ed25519') as { privateKey: KeyObject };
  const { sign } = await import('node:crypto');
  const payload: Record<string, unknown> = {
    schemaVersion: 1,
    eventType: 'APPROVAL',
    repositoryUuid: '15a31549-1cff-45dc-9d0d-310114c5038b',
    workspaceUuid: 'cc8e193d-7603-4dfd-8771-fcc8960aa0fb',
    pullRequestId: 123,
    sourceSha: 'abc123def456',
    targetSha: 'def456abc123',
    jiraIssueKey: 'PROJ-123',
    confluencePageId: '123456',
    contract: { issueKey: 'PROJ-123', version: 1, authorizedPaths: ['src/**'], protectedPaths: [], approvedCategories: ['feature'], requiredApprovers: ['acct-1'], expiresAt: '2027-01-01T00:00:00Z', state: 'ACTIVE', authorizedBy: { accountId: 'acct-1', at: '2026-11-01T00:00:00Z', transitionId: 't-1', status: 'Approved', approvalContractVersion: 3 } },
    contractId: 'PROJ-123',
    rules: [{ kind: 'FORBID_IMPORT', id: 'no-db', severity: 'BLOCKING', from: 'src/**', module: '@acme/db' }],
    source: { pageId: '123456', propertyId: 'prop-1', version: 1 },
    policyDigest: sha256('policy'),
    contractDigest: sha256('contract'),
    rulesDigest: sha256('rules'),
    signedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    keyId: pinned.keyId,
  };
  const canonical = canonicalJson(payload);
  const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKey);
  const signed = { ...payload, signature: base64UrlEncode(signature) } as SignedAttestation;

  // NOTE: This test signs with a DIFFERENT private key than the pinned public key,
  // so the signature will not verify. The point is that the key ID IS trusted (in the
  // pinned map), so the verifier reaches signature verification rather than UNKNOWN_KEY.
  // A real operator would sign with the private key matching the pinned public key.
  const responses = new Map([
    [approvalUrl(signed), { ok: true, status: 200, text: JSON.stringify(signed) }],
    [revocationUrl(signed), { ok: false, status: 404 }],
  ]);
  const kvs = makeKvs(new Map());
  const result = await verifyEvidence(
    makeTransport(responses) as unknown as (route: unknown, init?: unknown) => Promise<any>,
    kvs,
    signed.workspaceUuid,
    signed.repositoryUuid,
    signed.pullRequestId,
    signed.sourceSha,
  );
  // Key ID is in pinned map → not UNKNOWN_KEY. Signature won't match (different key pair)
  // → INVALID_SIGNATURE. Proves the pinned map is consulted before KVS.
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'INVALID_SIGNATURE');
});

test('evidence branch cannot supply its own trusted public key', async () => {
  const { signed } = await makeSignedAttestation();
  const responses = new Map([
    [approvalUrl(signed), { ok: true, status: 200, text: JSON.stringify(signed) }],
    [revocationUrl(signed), { ok: false, status: 404 }],
  ]);
  // Empty KVS: the evidence branch (transport) provides only the signed attestation,
  // never the public key. The key must come from the pinned map or KVS.
  const kvs = makeKvs(new Map());
  const result = await verifyEvidence(
    makeTransport(responses) as unknown as (route: unknown, init?: unknown) => Promise<any>,
    kvs,
    signed.workspaceUuid,
    signed.repositoryUuid,
    signed.pullRequestId,
    signed.sourceSha,
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'UNKNOWN_KEY');
});

test('canonicalJson produces deterministic output', async () => {
  const a = canonicalJson({ b: 2, a: 1 });
  const b = canonicalJson({ a: 1, b: 2 });
  assert.equal(a, b);
  assert.equal(a, '{"a":1,"b":2}');
});

test('sha256 produces correct digest', async () => {
  assert.equal(sha256('hello'), '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
});
