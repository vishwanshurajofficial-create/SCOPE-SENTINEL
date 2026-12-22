/**
 * Pinned Ed25519 public keys trusted to sign governance evidence.
 *
 * Keys are provisioned out of band: the local signer (scripts/signer.ts)
 * generates its key pair at ~/.scope-sentinel/signing-key.json and the
 * operator pins the resulting public key here. The evidence branch itself
 * can never add or replace a trusted key — only a source change can.
 *
 * Key ID is sha256(SPKI PEM, latin1).slice(0, 16), matching scripts/signer.ts.
 */
export interface TrustedEvidenceKey {
  keyId: string;
  publicKeyPem: string;
}

/** Single pinned key. Add more entries here as keys are rotated. */
export const TRUSTED_EVIDENCE_KEYS: readonly TrustedEvidenceKey[] = [
  {
    keyId: '3cf596643041297b',
    publicKeyPem: `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAcRewyLZvoWSffv0xaDwP/6Euy/KYJEDd196sQcAw/j8=
-----END PUBLIC KEY-----`,
  },
];

/** Resolve a key ID to its pinned public key, or undefined if not trusted. */
export function resolveTrustedKey(keyId: string): string | undefined {
  const entry = TRUSTED_EVIDENCE_KEYS.find((k) => k.keyId === keyId);
  return entry?.publicKeyPem;
}
