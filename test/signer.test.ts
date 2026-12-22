import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, createHash, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';

interface SignedAttestation {
  schemaVersion: number;
  eventType: 'APPROVAL' | 'REVOCATION';
  repositoryUuid: string;
  workspaceUuid: string;
  pullRequestId: number;
  sourceSha: string;
  targetSha: string;
  jiraIssueKey: string;
  confluencePageId: string;
  policyDigest: string;
  contractDigest: string;
  rulesDigest: string;
  signedAt: string;
  expiresAt: string;
  keyId: string;
  approvalId?: string;
  signature: string;
}

function canonicalJson(value: unknown): string {
  if (value === undefined) throw new Error('canonicalJson: undefined is not serialisable');
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error(`canonicalJson: ${value} is not serialisable`);
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

function payloadForSignature(signed: SignedAttestation): Record<string, unknown> {
  const { signature, ...rest } = signed;
  return rest;
}

async function makeKeyPair(): Promise<{ publicKeyPem: string; privateKeyPem: string }> {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519') as { publicKey: KeyObject; privateKey: KeyObject };
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

async function signPayload(payload: Record<string, unknown>, privateKeyPem: string): Promise<SignedAttestation> {
  const privateKey = createPrivateKey({ key: privateKeyPem, format: 'pem', type: 'pkcs8' });
  const canonical = canonicalJson(payload);
  const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKey);
  return { ...payload, signature: base64UrlEncode(signature) } as SignedAttestation;
}

function verifySigned(signed: SignedAttestation, publicKeyPem: string): boolean {
  const publicKey = createPublicKey({ key: publicKeyPem, format: 'pem', type: 'spki' });
  const payload = payloadForSignature(signed);
  const canonical = canonicalJson(payload);
  const signature = base64UrlDecode(signed.signature);
  return verify(null, Buffer.from(canonical, 'utf8'), publicKey, signature);
}

test('signer produces a verifiable Ed25519 signature', async () => {
  const { publicKeyPem, privateKeyPem } = await makeKeyPair();
  const payload = {
    schemaVersion: 1,
    eventType: 'APPROVAL',
    repositoryUuid: '15a31549-1cff-45dc-9d0d-310114c5038b',
    workspaceUuid: 'cc8e193d-7603-4dfd-8771-fcc8960aa0fb',
    pullRequestId: 123,
    sourceSha: 'abc123def456',
    targetSha: 'def456abc123',
    jiraIssueKey: 'PROJ-123',
    confluencePageId: '123456',
    policyDigest: sha256('policy'),
    contractDigest: sha256('contract'),
    rulesDigest: sha256('rules'),
    signedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    keyId: 'test-key-01',
  };
  const signed = await signPayload(payload, privateKeyPem);
  assert.ok(verifySigned(signed, publicKeyPem), 'signature must verify with the matching public key');
});

test('signer signature fails with wrong public key', async () => {
  const { privateKeyPem } = await makeKeyPair();
  const { publicKeyPem: pemB } = await makeKeyPair();
  const payload = {
    schemaVersion: 1,
    eventType: 'APPROVAL',
    repositoryUuid: 'repo-uuid',
    workspaceUuid: 'ws-uuid',
    pullRequestId: 1,
    sourceSha: 'abc',
    targetSha: 'def',
    jiraIssueKey: 'PROJ-1',
    confluencePageId: '123',
    policyDigest: sha256('policy'),
    contractDigest: sha256('contract'),
    rulesDigest: sha256('rules'),
    signedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    keyId: 'test-key-01',
  };
  const signed = await signPayload(payload, privateKeyPem);
  assert.ok(!verifySigned(signed, pemB), 'signature must NOT verify with a different public key');
});

test('canonicalJson is order-independent', async () => {
  const a = canonicalJson({ b: 2, a: 1 });
  const b = canonicalJson({ a: 1, b: 2 });
  assert.equal(a, b);
});

test('sha256 produces correct digest', async () => {
  assert.equal(sha256('hello'), '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
});

test('payloadForSignature excludes the signature field', async () => {
  const signed = { foo: 'bar', signature: 'sig123' } as unknown as SignedAttestation;
  const payload = payloadForSignature(signed);
  assert.equal(payload.signature, undefined);
  assert.equal(payload.foo, 'bar');
});
