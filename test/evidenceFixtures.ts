/**
 * Test fixtures for signed-evidence integration tests.
 *
 * Generates valid Ed25519 signed approval/revocation attestations with bindings that match the
 * pipeline test fixtures (WORKSPACE, REPOSITORY, SOURCE, PR 42). No Bitbucket, Jira or Forge
 * runtime is contacted.
 */
import { generateKeyPairSync, sign, createHash, createPublicKey, type KeyObject } from 'node:crypto';
import type { Transport } from '../src/forge/evidenceVerifier';
import type { JiraChangeContract } from '../src/core/contract/changeContract';

const WORKSPACE = '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}';
const REPOSITORY = '{15a31549-1cff-45dc-9d0d-310114c5038b}';
const SOURCE = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);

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
  contract: JiraChangeContract | null;
  contractIdentity?: {
    issueKey: string;
    contractVersion: number;
    authorizedBy: { accountId: string; at: string; transitionId: string; status: string; approvalContractVersion: number };
    authorizedPaths: string[];
    protectedPaths: string[];
    approvedCategories: string[];
    requiredApprovers: string[];
    expiresAt: string;
    approvalPropertyVersion: number;
    approvalContractVersion: number;
  };
  rules: unknown[];
  source: { pageId: string; propertyId: string; version: number };
  policyDigest: string;
  contractDigest: string;
  rulesDigest: string;
  signedAt: string;
  expiresAt: string;
  keyId: string;
  approvalId?: string;
  signature: string;
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString('base64url');
}

export interface EvidenceFixture {
  keyId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  approval: SignedAttestation;
  revocation: SignedAttestation;
}

function makeContract(overrides: Partial<JiraChangeContract> = {}): JiraChangeContract {
  return {
    issueKey: 'GOV-1',
    version: 1,
    authorizedPaths: ['src/**'],
    protectedPaths: [],
    approvedCategories: ['feature'],
    requiredApprovers: ['acct-1'],
    expiresAt: '2027-01-01T00:00:00Z',
    state: 'ACTIVE',
    authorizedBy: {
      accountId: 'acct-1',
      at: '2026-11-01T00:00:00Z',
      transitionId: 't-1',
      status: 'Approved',
      approvalContractVersion: 3,
    },
    ...overrides,
  };
}

function makeSource(): SignedAttestation['source'] {
  return { pageId: 'p-1', propertyId: 'prop-1', version: 1 };
}

export function makeEvidenceFixture(overrides: Partial<SignedAttestation> = {}): EvidenceFixture {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519') as { publicKey: KeyObject; privateKey: KeyObject };
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const keyId = sha256(publicKeyPem).slice(0, 16);

  const now = new Date('2026-11-20T12:00:00Z');
  const expiresAt = new Date('2027-11-20T12:00:00Z').toISOString();

  const contract = makeContract();
  const source = makeSource();
  const rules = [{ kind: 'FORBID_IMPORT', id: 'no-db', severity: 'BLOCKING', from: 'src/**', module: '@acme/db' }];

  const basePayload: Record<string, unknown> = {
    schemaVersion: 1,
    repositoryUuid: REPOSITORY,
    workspaceUuid: WORKSPACE,
    pullRequestId: 42,
    sourceSha: SOURCE,
    targetSha: TARGET,
    jiraIssueKey: 'GOV-1',
    confluencePageId: 'p-1',
    contract,
    contractIdentity: {
      issueKey: contract.issueKey,
      contractVersion: contract.version,
      authorizedBy: contract.authorizedBy,
      authorizedPaths: contract.authorizedPaths,
      protectedPaths: contract.protectedPaths,
      approvedCategories: contract.approvedCategories,
      requiredApprovers: contract.requiredApprovers,
      expiresAt: contract.expiresAt,
      approvalPropertyVersion: 1,
      approvalContractVersion: contract.authorizedBy.approvalContractVersion,
    },
    rules,
    source,
    policyDigest: sha256('policy-digest'),
    contractDigest: sha256('contract-digest'),
    rulesDigest: sha256('rules-digest'),
    signedAt: now.toISOString(),
    expiresAt,
    keyId,
  };

  const makeEvent = (eventType: 'APPROVAL' | 'REVOCATION', extra: Record<string, unknown> = {}): SignedAttestation => {
    const payload = { ...basePayload, eventType, ...extra };
    const canonical = canonicalJson(payload);
    const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKey);
    return { ...payload, signature: base64UrlEncode(signature) } as SignedAttestation;
  };

  const approval = makeEvent('APPROVAL', overrides);
  const revocation = makeEvent('REVOCATION');

  return { keyId, publicKeyPem, privateKeyPem, approval, revocation };
}

interface MockResponse {
  ok: boolean;
  status: number;
  text?: string;
  json?: unknown;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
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

function makeMockResponse(response: MockResponse) {
  return {
    ok: response.ok,
    status: response.status,
    text: () => Promise.resolve(response.text ?? JSON.stringify(response.json ?? {})),
    json: () => Promise.resolve(response.json ?? {}),
  };
}

export function transportWithEvidence(approval: SignedAttestation, revocation?: SignedAttestation): Transport {
  const approvalFile = `${approval.repositoryUuid}-${approval.pullRequestId}-${approval.sourceSha}.json`;
  const responses = new Map<string, MockResponse>([
    [
      `/2.0/repositories/${approval.workspaceUuid}/${approval.repositoryUuid}/src/scope-sentinel-evidence/approvals/${approvalFile}`,
      { ok: true, status: 200, text: JSON.stringify(approval) },
    ],
  ]);

  if (revocation) {
    const revFile = `${revocation.repositoryUuid}-${revocation.pullRequestId}-${revocation.sourceSha}.json`;
    responses.set(
      `/2.0/repositories/${revocation.workspaceUuid}/${revocation.repositoryUuid}/src/scope-sentinel-evidence/revocations/${revFile}`,
      { ok: true, status: 200, text: JSON.stringify(revocation) },
    );
  } else {
    const revFile = `${approval.repositoryUuid}-${approval.pullRequestId}-${approval.sourceSha}.json`;
    responses.set(
      `/2.0/repositories/${approval.workspaceUuid}/${approval.repositoryUuid}/src/scope-sentinel-evidence/revocations/${revFile}`,
      { ok: false, status: 404 },
    );
  }

  return ((route: unknown) => {
    const rawPath = (route as { value?: string })?.value ?? String(route);
    const path = decodeURIComponent(rawPath);
    const response = responses.get(path);
    if (!response) {
      return makeMockResponse({ ok: false, status: 404 });
    }
    return makeMockResponse(response);
  }) as unknown as Transport;
}

export function kvsWithKey(keyId: string, publicKeyPem: string) {
  return async (key: string) => (key === `evidence-key.${keyId}` ? publicKeyPem : undefined);
}

/** Create a new evidence fixture with a modified contract, re-signed with a fresh key. */
export function fixtureWithModifiedContract(
  base: EvidenceFixture,
  modifications: Partial<ReturnType<typeof makeContract>> & { rules?: unknown[]; contract?: JiraChangeContract | null },
  attestationOpts?: { expiresAt?: string }
): EvidenceFixture {
  const { privateKey } = generateKeyPairSync('ed25519') as { privateKey: KeyObject };
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKey = createPublicKey({ key: privateKeyPem, format: 'pem', type: 'spki' });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const keyId = sha256(publicKeyPem).slice(0, 16);

  const baseContract = base.approval.contract ?? makeContract();
  const modifiedContract = modifications.contract !== undefined ? modifications.contract : { ...baseContract, ...modifications };

  // Strip the old signature before re-signing: the canonical payload must not include it.
  const { signature: _oldSig, ...approvalWithoutSig } = base.approval;
  const modifiedApproval = {
    ...approvalWithoutSig,
    ...(attestationOpts?.expiresAt !== undefined ? { expiresAt: attestationOpts.expiresAt } : {}),
    contract: modifiedContract,
    rules: modifications.rules ?? base.approval.rules,
    keyId,
    jiraIssueKey: modifiedContract?.issueKey ?? base.approval.jiraIssueKey,
  } as Omit<SignedAttestation, 'signature'>;

  const canonical = canonicalJson(modifiedApproval);
  const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKey);
  const signed = { ...modifiedApproval, signature: base64UrlEncode(signature) } as SignedAttestation;

  return { keyId, publicKeyPem, privateKeyPem, approval: signed, revocation: base.revocation };
}
