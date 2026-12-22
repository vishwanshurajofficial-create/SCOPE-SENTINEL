import { createPublicKey, createHash, verify, type KeyObject } from 'node:crypto';
import { routeFromAbsolute, type Response, type Route } from '@forge/api';
import type { ContractRecord, ContractSource } from '../core/policy/compile';
import type { JiraChangeContract } from '../core/contract/changeContract';
import { resolveTrustedKey } from './trustedEvidenceKeys';

const API_HOST = 'https://api.bitbucket.org';
const EVIDENCE_BRANCH = 'scope-sentinel-evidence';

export interface AttestationPayload {
  schemaVersion: number;
  eventType: 'APPROVAL' | 'REVOCATION';
  repositoryUuid: string;
  workspaceUuid: string;
  pullRequestId: number;
  sourceSha: string;
  targetSha: string;
  jiraIssueKey: string;
  confluencePageId: string;
  // Policy content — required for Bitbucket-only enforcement (no Jira/Confluence reads in Forge).
  contract: JiraChangeContract | null;
  contractIdentity?: ContractRecord['contractIdentity'];
  rules: unknown[];
  source: ContractSource;
  // Digests (for binding verification against the local signer's computation).
  policyDigest: string;
  contractDigest: string;
  rulesDigest: string;
  signedAt: string;
  expiresAt: string;
  keyId: string;
  approvalId?: string;
}

export interface SignedAttestation extends AttestationPayload {
  signature: string;
}

export interface VerificationResult {
  ok: boolean;
  reason: 'PASS' | 'MISSING_EVIDENCE' | 'INVALID_SIGNATURE' | 'WRONG_SUBJECT' | 'STALE_EVIDENCE' | 'REVOKED' | 'EXPIRED' | 'UNKNOWN_KEY' | 'CORRUPTED' | 'TRANSPORT_ERROR';
  detail: string;
  attestation?: SignedAttestation;
}

export type Transport = (route: Route, init?: { signal?: AbortSignal }) => Promise<Response>;
export type KvsGet = (key: string) => Promise<string | undefined>;

function apiRoute(path: string): Route {
  return routeFromAbsolute(`${API_HOST}${path}`);
}

function sha256Hex(text: string): string {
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

function payloadForSignature(signed: SignedAttestation): AttestationPayload {
  const { signature, ...rest } = signed;
  return rest as AttestationPayload;
}

async function readText(transport: Transport, path: string): Promise<string | null> {
  try {
    const response = await transport(apiRoute(path));
    if (!response.ok) return null;
    return response.text();
  } catch {
    return null;
  }
}

async function readAttestation(
  transport: Transport,
  workspaceUuid: string,
  repositoryUuid: string,
  eventType: 'APPROVAL' | 'REVOCATION',
  pullRequestId: number,
  sourceSha: string,
): Promise<SignedAttestation | null> {
  const fileName = `${repositoryUuid}-${pullRequestId}-${sourceSha}.json`;
  const text = await readText(transport, `/2.0/repositories/${workspaceUuid}/${repositoryUuid}/src/${EVIDENCE_BRANCH}/${eventType.toLowerCase()}s/${fileName}`);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isSignedAttestation(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isSignedAttestation(value: unknown): value is SignedAttestation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return typeof s.eventType === 'string'
    && typeof s.repositoryUuid === 'string'
    && typeof s.workspaceUuid === 'string'
    && Number.isInteger(s.pullRequestId)
    && typeof s.sourceSha === 'string'
    && typeof s.targetSha === 'string'
    && typeof s.jiraIssueKey === 'string'
    && typeof s.confluencePageId === 'string'
    && typeof s.policyDigest === 'string'
    && typeof s.contractDigest === 'string'
    && typeof s.rulesDigest === 'string'
    && typeof s.signedAt === 'string'
    && typeof s.expiresAt === 'string'
    && typeof s.keyId === 'string'
    && typeof s.signature === 'string'
    && s.schemaVersion === 1
    && (s.eventType === 'APPROVAL' || s.eventType === 'REVOCATION')
    && (s.eventType !== 'APPROVAL' || s.contract === null || (typeof s.contract === 'object' && s.contract !== null))
    && (s.eventType !== 'APPROVAL' || Array.isArray(s.rules))
    && (s.eventType !== 'APPROVAL' || typeof s.source === 'object' && s.source !== null);
}

async function verifySignature(signed: SignedAttestation, kvsGet?: KvsGet): Promise<'OK' | 'INVALID_SIGNATURE' | 'UNKNOWN_KEY' | 'CORRUPTED'> {
  // Pinned trusted keys are the authoritative source. KVS is a fallback only
  // for key rotation; the evidence branch itself can never add a trusted key.
  let pem = resolveTrustedKey(signed.keyId);
  if (pem === undefined && kvsGet) {
    pem = await kvsGet(`evidence-key.${signed.keyId}`);
  }
  if (pem === undefined) return 'UNKNOWN_KEY';
  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey(pem);
  } catch {
    return 'CORRUPTED';
  }
  const payload = payloadForSignature(signed);
  const canonical = canonicalJson(payload);
  let signature: Buffer;
  try {
    signature = Buffer.from(signed.signature, 'base64url');
  } catch {
    return 'CORRUPTED';
  }
  try {
    const ok = verify(null, Buffer.from(canonical, 'utf8'), publicKey, signature);
    return ok ? 'OK' : 'INVALID_SIGNATURE';
  } catch {
    return 'CORRUPTED';
  }
}

function checkSubjectBinding(
  attestation: SignedAttestation,
  workspaceUuid: string,
  repositoryUuid: string,
  pullRequestId: number,
  sourceSha: string,
): 'OK' | 'WRONG_SUBJECT' {
  if (attestation.workspaceUuid !== workspaceUuid) return 'WRONG_SUBJECT';
  if (attestation.repositoryUuid !== repositoryUuid) return 'WRONG_SUBJECT';
  if (attestation.pullRequestId !== pullRequestId) return 'WRONG_SUBJECT';
  if (attestation.sourceSha !== sourceSha) return 'WRONG_SUBJECT';
  return 'OK';
}

function checkExpiry(signed: SignedAttestation, now: Date): 'OK' | 'EXPIRED' {
  const expires = new Date(signed.expiresAt);
  if (isNaN(expires.getTime())) return 'EXPIRED';
  if (now.getTime() >= expires.getTime()) return 'EXPIRED';
  return 'OK';
}

export async function verifyEvidence(
  transport: Transport,
  kvsGet: KvsGet,
  workspaceUuid: string,
  repositoryUuid: string,
  pullRequestId: number,
  sourceSha: string,
  now: Date = new Date(),
): Promise<VerificationResult> {
  const approval = await readAttestation(transport, workspaceUuid, repositoryUuid, 'APPROVAL', pullRequestId, sourceSha);
  if (approval === null) {
    return { ok: false, reason: 'MISSING_EVIDENCE', detail: `no signed approval evidence for PR ${pullRequestId}@${sourceSha} on branch ${EVIDENCE_BRANCH}` };
  }

  const subject = checkSubjectBinding(approval, workspaceUuid, repositoryUuid, pullRequestId, sourceSha);
  if (subject !== 'OK') {
    return { ok: false, reason: 'WRONG_SUBJECT', detail: 'approval evidence does not match this PR and source commit', attestation: approval };
  }

  const expiry = checkExpiry(approval, now);
  if (expiry !== 'OK') {
    return { ok: false, reason: 'EXPIRED', detail: 'approval evidence has expired', attestation: approval };
  }

  const sigResult = await verifySignature(approval, kvsGet);
  if (sigResult !== 'OK') {
    return { ok: false, reason: sigResult, detail: `signature verification failed: ${sigResult}`, attestation: approval };
  }

  const revocation = await readAttestation(transport, workspaceUuid, repositoryUuid, 'REVOCATION', pullRequestId, sourceSha);
  if (revocation !== null) {
    const revSubject = checkSubjectBinding(revocation, workspaceUuid, repositoryUuid, pullRequestId, sourceSha);
    if (revSubject !== 'OK') {
      return { ok: false, reason: 'WRONG_SUBJECT', detail: 'revocation evidence does not match this PR and source commit', attestation: approval };
    }
    const revSig = await verifySignature(revocation, kvsGet);
    if (revSig !== 'OK') {
      return { ok: false, reason: revSig, detail: `revocation signature verification failed: ${revSig}`, attestation: approval };
    }
    const revExpiry = checkExpiry(revocation, now);
    if (revExpiry !== 'OK') {
      return { ok: false, reason: 'EXPIRED', detail: 'revocation evidence has expired', attestation: approval };
    }
    if (revocation.approvalId !== undefined && revocation.approvalId !== approval.approvalId) {
      return { ok: false, reason: 'REVOKED', detail: 'revocation names a different approval than the evidence found', attestation: approval };
    }
    return { ok: false, reason: 'REVOKED', detail: 'approval has been revoked for this PR and source commit', attestation: approval };
  }

  return { ok: true, reason: 'PASS', detail: 'signed approval evidence verified, no revocation found', attestation: approval };
}

export function sha256(text: string): string {
  return sha256Hex(text);
}

export { canonicalJson };
