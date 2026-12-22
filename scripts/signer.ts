import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { canonicalJson, sha256, type ContractRecord, type ContractSource } from '../src/core/policy/compile';
import type { JiraChangeContract } from '../src/core/contract/changeContract';
import { validateChangeContract } from '../src/core/contract/changeContract';

const KEY_DIR = `${process.env.HOME ?? ''}/.scope-sentinel`;
const KEY_PATH = `${KEY_DIR}/signing-key.json`;
const EVIDENCE_BRANCH = 'scope-sentinel-evidence';

interface AttestationPayload {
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

interface SignedAttestation extends AttestationPayload {
  signature: string;
}

interface KeyStore {
  keyId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  createdAt: string;
}

function payloadForSignature(signed: SignedAttestation): AttestationPayload {
  const { signature, ...rest } = signed;
  return rest as AttestationPayload;
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

async function loadOrCreateKey(): Promise<KeyStore> {
  if (existsSync(KEY_PATH)) {
    const raw = await readFile(KEY_PATH, 'utf8');
    return JSON.parse(raw) as KeyStore;
  }
  await mkdir(KEY_DIR, { recursive: true });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const store: KeyStore = {
    keyId: sha256(publicKey.export({ type: 'spki', format: 'pem' }).toString('latin1')).slice(0, 16),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    createdAt: new Date().toISOString(),
  };
  await writeFile(KEY_PATH, JSON.stringify(store, null, 2), { mode: 0o600 });
  return store;
}

async function signAttestation(payload: AttestationPayload, privateKeyPem: string): Promise<SignedAttestation> {
  const privateKey = createPrivateKey({ key: privateKeyPem, format: 'pem', type: 'pkcs8' });
  const canonical = canonicalJson(payload);
  const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKey);
  return { ...payload, signature: base64UrlEncode(signature) };
}

function verifyAttestation(signed: SignedAttestation, publicKeyPem: string): boolean {
  const publicKey = createPublicKey({ key: publicKeyPem, format: 'pem', type: 'spki' });
  const payload = payloadForSignature(signed);
  const canonical = canonicalJson(payload);
  const signature = base64UrlDecode(signed.signature);
  return verify(null, Buffer.from(canonical, 'utf8'), publicKey, signature);
}

async function readJiraIssue(issueKey: string): Promise<Record<string, unknown> | null> {
  const email = process.env.JIRA_EMAIL;
  const token = process.env.JIRA_API_TOKEN;
  const domain = process.env.JIRA_DOMAIN;
  if (!email || !token || !domain) return null;
  const auth = Buffer.from(`${email}:${token}`).toString('base64');
  try {
    const response = await fetch(`https://${domain}.atlassian.net/rest/api/3/issue/${issueKey}?fields=status`, {
      headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
    });
    if (!response.ok) return null;
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function readConfluencePageProperties(pageId: string): Promise<{ rules: unknown[]; approval: Record<string, unknown>; approvedStatus: string; propertyVersion: number; propertyId: string } | null> {
  const email = process.env.CONFLUENCE_EMAIL;
  const token = process.env.CONFLUENCE_API_TOKEN;
  const domain = process.env.CONFLUENCE_DOMAIN;
  if (!email || !token || !domain) return null;
  const auth = Buffer.from(`${email}:${token}`).toString('base64');
  try {
    const response = await fetch(`https://${domain}.atlassian.net/wiki/api/v2/pages/${pageId}/properties?key=scope-sentinel-rules&limit=250`, {
      headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as Record<string, unknown>;
    const results = (body.results as unknown[]) ?? [];
    const property = results.find((entry) => (entry as Record<string, unknown>)?.key === 'scope-sentinel-rules');
    if (!property) return null;
    const prop = property as Record<string, unknown>;
    const value = prop.value as Record<string, unknown> | undefined;
    if (!value) return null;
    const rules = (value.rules as unknown[]) ?? [];
    const approval = (value.approval as Record<string, unknown>) ?? {};
    const approvedStatus = String(value.approvedStatus ?? '');
    const versionObj = prop.version as Record<string, unknown> | undefined;
    const propertyVersion = versionObj && typeof versionObj.number === 'number' ? versionObj.number : 0;
    return { rules, approval, approvedStatus, propertyVersion, propertyId: String(prop.id ?? '') };
  } catch {
    return null;
  }
}

function computePolicyDigest(
  repositoryUuid: string,
  workspaceUuid: string,
  jiraIssueKey: string,
  confluencePageId: string,
  confluencePropertyId: string,
  contract: Record<string, unknown>,
  rules: unknown[],
  approval: Record<string, unknown>,
  approvedStatus: string,
  propertyVersion: number,
): { policyDigest: string; contractDigest: string; rulesDigest: string } {
  const contractDigest = sha256(canonicalJson({
    domain: 'scope-sentinel/contract-digest/v1',
    repositoryUuid,
    workspaceUuid,
    jiraIssueKey,
    confluencePageId,
    contract,
  }));
  const rulesCanonical = [...rules]
    .map((rule) => ({ canonical: canonicalJson(rule), value: rule }))
    .sort((a, b) => (a.canonical < b.canonical ? -1 : a.canonical > b.canonical ? 1 : 0))
    .map((entry) => entry.value);
  const rulesDigest = sha256(canonicalJson({
    domain: 'scope-sentinel/rules-digest/v1',
    repositoryUuid,
    workspaceUuid,
    jiraIssueKey,
    confluencePageId,
    actualConfluencePropertyVersion: propertyVersion,
    approvalPropertyVersion: propertyVersion,
    approvedStatus,
    approvalClaim: { accountId: approval.approvedBy, transitionId: approval.transitionId, at: approval.approvedAt },
    rules: rulesCanonical,
  }));
  const policyDigest = sha256(canonicalJson({
    domain: 'scope-sentinel/policy-digest/v1',
    repositoryUuid,
    workspaceUuid,
    jiraIssueKey,
    contractDigest,
    rulesDigest,
    contractVersion: Number(contract.version) || 1,
    approvalContractVersion: Number((approval as Record<string, unknown>).approvalContractVersion || 1),
    approvalPropertyVersion: propertyVersion,
    confluencePropertyVersion: propertyVersion,
    confluencePageId,
    confluencePropertyKey: 'scope-sentinel-rules',
    confluencePropertyId,
  }));
  return { policyDigest, contractDigest, rulesDigest };
}

async function git(args: string[], cwd: string): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ stdout: stdout.toString(), stderr: stderr.toString(), code: error ? 1 : 0 });
    });
  });
}

async function ensureEvidenceBranch(cwd: string): Promise<void> {
  await git(['checkout', '-B', EVIDENCE_BRANCH], cwd);
}

async function commitEvidenceFile(
  cwd: string,
  eventType: 'APPROVAL' | 'REVOCATION',
  fileName: string,
  content: string,
): Promise<void> {
  const dir = `evidence/${eventType.toLowerCase()}s`;
  await git(['checkout', EVIDENCE_BRANCH], cwd);
  await mkdir(`${cwd}/${dir}`, { recursive: true });
  await writeFile(`${cwd}/${dir}/${fileName}`, content);
  await git(['add', `${dir}/${fileName}`], cwd);
  await git(['commit', '-m', `scope-sentinel: ${eventType.toLowerCase()} evidence ${fileName}`], cwd);
}

async function promptConfirm(message: string): Promise<boolean> {
  const { stdin, stdout } = process;
  return new Promise((resolve) => {
    stdout.write(`${message} (yes/no): `);
    stdin.resume();
    stdin.setEncoding('utf8');
    stdin.once('data', (chunk) => {
      stdin.pause();
      resolve(chunk.toString().trim().toLowerCase() === 'yes');
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (command === 'approve') {
    const [, workspaceUuid, repositoryUuid, prIdStr, sourceSha, targetSha, jiraIssueKey, confluencePageId] = args;
    const pullRequestId = Number(prIdStr);
    if (!workspaceUuid || !repositoryUuid || !Number.isInteger(pullRequestId) || !sourceSha || !targetSha || !jiraIssueKey || !confluencePageId) {
      console.error('Usage: signer approve <workspaceUuid> <repositoryUuid> <pullRequestId> <sourceSha> <targetSha> <jiraIssueKey> <confluencePageId>');
      process.exit(1);
    }

    const issue = await readJiraIssue(jiraIssueKey);
    const confluence = await readConfluencePageProperties(confluencePageId);
    if (!issue || !confluence) {
      console.error('Failed to read Jira or Confluence evidence. Set JIRA_EMAIL, JIRA_API_TOKEN, JIRA_DOMAIN, CONFLUENCE_EMAIL, CONFLUENCE_API_TOKEN, CONFLUENCE_DOMAIN.');
      process.exit(1);
    }

    const rawContract = (issue.fields as Record<string, unknown> | undefined) ?? {};
    const contract = validateChangeContract(rawContract);
    const approval = confluence.approval;
    const approvedStatus = confluence.approvedStatus;
    const propertyVersion = confluence.propertyVersion;
    const confluencePropertyId = confluence.propertyId;

    const contractIdentity = {
      issueKey: contract.issueKey,
      contractVersion: contract.version,
      authorizedBy: contract.authorizedBy,
      authorizedPaths: contract.authorizedPaths,
      protectedPaths: contract.protectedPaths,
      approvedCategories: contract.approvedCategories,
      requiredApprovers: contract.requiredApprovers,
      expiresAt: contract.expiresAt,
      approvalPropertyVersion: propertyVersion,
      approvalContractVersion: contract.authorizedBy.approvalContractVersion,
    };

    const source: ContractSource = {
      pageId: confluencePageId,
      propertyId: confluencePropertyId,
      version: propertyVersion,
    };

    const { policyDigest, contractDigest, rulesDigest } = computePolicyDigest(
      repositoryUuid, workspaceUuid, jiraIssueKey, confluencePageId, confluencePropertyId,
      contract, confluence.rules, approval, approvedStatus, propertyVersion,
    );

    const payload: AttestationPayload = {
      schemaVersion: 1,
      eventType: 'APPROVAL',
      repositoryUuid,
      workspaceUuid,
      pullRequestId,
      sourceSha,
      targetSha,
      jiraIssueKey,
      confluencePageId,
      contract,
      contractIdentity,
      rules: confluence.rules,
      source,
      policyDigest,
      contractDigest,
      rulesDigest,
      signedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      keyId: (await loadOrCreateKey()).keyId,
    };

    console.log(JSON.stringify({ eventType: 'APPROVAL', payload }, null, 2));
    const confirmed = await promptConfirm('Create and commit this approval attestation?');
    if (!confirmed) {
      console.log('Cancelled.');
      process.exit(0);
    }

    const keyStore = await loadOrCreateKey();
    const signed = await signAttestation(payload, keyStore.privateKeyPem);
    if (!verifyAttestation(signed, keyStore.publicKeyPem)) {
      console.error('Self-verification of signed attestation failed.');
      process.exit(1);
    }

    const cwd = process.cwd();
    await ensureEvidenceBranch(cwd);
    const fileName = `${repositoryUuid}-${pullRequestId}-${sourceSha}.json`;
    await commitEvidenceFile(cwd, 'APPROVAL', fileName, JSON.stringify(signed, null, 2));
    console.log(`Committed approval evidence to branch ${EVIDENCE_BRANCH}: evidence/approvals/${fileName}`);
  } else if (command === 'revoke') {
    const [, workspaceUuid, repositoryUuid, prIdStr, sourceSha] = args;
    const pullRequestId = Number(prIdStr);
    if (!workspaceUuid || !repositoryUuid || !Number.isInteger(pullRequestId) || !sourceSha) {
      console.error('Usage: signer revoke <workspaceUuid> <repositoryUuid> <pullRequestId> <sourceSha> [reason]');
      process.exit(1);
    }

    const payload: AttestationPayload = {
      schemaVersion: 1,
      eventType: 'REVOCATION',
      repositoryUuid,
      workspaceUuid,
      pullRequestId,
      sourceSha,
      targetSha: '',
      jiraIssueKey: '',
      confluencePageId: '',
      policyDigest: '',
      contractDigest: '',
      rulesDigest: '',
      signedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      keyId: (await loadOrCreateKey()).keyId,
    };

    console.log(JSON.stringify({ eventType: 'REVOCATION', payload }, null, 2));
    const confirmed = await promptConfirm('Create and commit this revocation attestation?');
    if (!confirmed) {
      console.log('Cancelled.');
      process.exit(0);
    }

    const keyStore = await loadOrCreateKey();
    const signed = await signAttestation(payload, keyStore.privateKeyPem);
    if (!verifyAttestation(signed, keyStore.publicKeyPem)) {
      console.error('Self-verification of signed revocation failed.');
      process.exit(1);
    }

    const cwd = process.cwd();
    await ensureEvidenceBranch(cwd);
    const fileName = `${repositoryUuid}-${pullRequestId}-${sourceSha}.json`;
    await commitEvidenceFile(cwd, 'REVOCATION', fileName, JSON.stringify(signed, null, 2));
    console.log(`Committed revocation evidence to branch ${EVIDENCE_BRANCH}: evidence/revocations/${fileName}`);
  } else if (command === 'key-id') {
    const keyStore = await loadOrCreateKey();
    console.log(keyStore.keyId);
  } else {
    console.error('Usage: signer <approve|revoke|key-id> ...');
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
