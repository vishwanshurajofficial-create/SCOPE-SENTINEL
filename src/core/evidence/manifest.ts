/**
 * Evidence persistence shape: a bounded manifest plus content-addressed verdict chunks.
 *
 * The reason this exists is measured, not theoretical. A snapshot is one KVS value, and the
 * documented value limit is 240 KiB raw. A 500-file PR with widespread violations serialises to
 * ~3.9 MB, so the single-value shape simply cannot hold real evidence.
 *
 * The split is chosen so the decision cannot depend on it:
 *   - the manifest carries the decision, completeness and everything the id hashes over, except
 *     verdicts; it is small and bounded whatever the PR size
 *   - the verdicts are chunked verbatim, in order, each chunk content-addressed by its own hash
 *   - `root` is the hash of the ordered chunk-hash list, so count, order and content are all pinned
 *
 * Nothing here compacts, dedupes or truncates verdicts. The full verdict stream is what the decision
 * was derived from, and it is what gets stored — a summarised stream would be a second, weaker
 * evidence record that could disagree with the decision.
 *
 * Pure: no I/O, no clock, no platform import. The byte budget is a parameter, because "how big is
 * too big" is a storage decision, not an evidence decision.
 */
import { canonicalJson, sha256 } from '../policy/compile.ts';
import { isBlockingVerdict, type Verdict } from '../policy/evaluate.ts';
import type { Severity } from '../policy/schema.ts';
import type { EvidenceSnapshot } from './snapshot.ts';

export const MANIFEST_VERSION = '1.0.0';
export const CHUNK_VERSION = '1.0.0';

/**
 * Representative locations kept per rule. The aggregate is a reading aid, not evidence: the verdicts
 * themselves live in the chunks. A cap keeps the manifest bounded by rule count rather than PR size,
 * which is the whole reason the manifest fits in one KVS value.
 */
export const REPRESENTATIVE_LIMIT = 5;

export interface VerdictChunk {
  version: string;
  /** Position in the manifest's hash list. Verified on read, so a reordered chunk is refused. */
  seq: number;
  verdicts: Verdict[];
}

export interface RuleAggregate {
  verdicts: number;
  violations: number;
  undecided: number;
  /** Distinct paths this rule reported on. */
  files: number;
  /** Severities the rules under this id declared, sorted. A rule id may be declared by two policies. */
  severities: Severity[];
  /** True if any verdict here would block a merge, by the same predicate the decision uses. */
  blocking: boolean;
  /** Up to `REPRESENTATIVE_LIMIT` `path:line` samples, sorted, so a reader can locate the findings. */
  sample: string[];
}

export interface EvidenceMeta {
  version: string;
  /** sha256 over the canonical form of `chunkHashes`, in order. */
  root: string;
  /** Chunk identities, in sequence. Also the read plan: `get` follows only these. */
  chunkHashes: string[];
  chunkCount: number;
  verdictCount: number;
  /** Verdicts that are findings, i.e. everything except VERIFIED. */
  findingCount: number;
  /** Total serialised bytes of all chunks. */
  bytes: number;
  ruleCounts: Record<string, RuleAggregate>;
}

/** Everything the snapshot has except `verdicts`, which live in the chunks. */
export type EvidenceManifest = Omit<EvidenceSnapshot, 'verdicts'> & { evidence: EvidenceMeta };

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Bytes as the KVS SDK serialises the value. Not `String.length`: a multi-byte character is 2-4. */
export function serializedBytes(value: unknown): number {
  return utf8Bytes(JSON.stringify(value));
}

/**
 * Upper bound on the bytes a *different* conforming serialiser could produce for the same value.
 *
 * `serializedBytes` measures what we send. The storage limit is documented on the raw value, but the
 * platform may re-serialise, and JSON permits escaping a non-ASCII code unit as `\uXXXX` (6 bytes)
 * and a backslash as `\\` (2 bytes). This counts the worst case of that second pass over the text
 * `JSON.stringify` already produced, so a budget expressed in these bytes cannot be exceeded by any
 * escaping choice the platform is allowed to make. It equals `serializedBytes` for pure ASCII.
 */
export function worstCaseBytes(value: unknown): number {
  const text = JSON.stringify(value);
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit === 0x5c) bytes += 2;
    else if (unit > 0x7e) bytes += 6;
    else bytes += 1;
  }
  return bytes;
}

export function chunkHash(chunk: VerdictChunk): string {
  return sha256(canonicalJson(chunk));
}

export function evidenceRoot(chunkHashes: readonly string[]): string {
  return sha256(canonicalJson(chunkHashes));
}

/**
 * Split verdicts into ordered chunks, each at most `maxBytes` **worst-case** bytes.
 *
 * The budget is measured with `worstCaseBytes`, not `serializedBytes`, because the documented 240 KiB
 * limit is on the raw stored value and the platform may re-serialise it. A conforming serialiser is
 * allowed to escape a non-ASCII code unit as `\uXXXX` (6 bytes where UTF-8 used 3) and a backslash as
 * `\\`. Budgeting on the escaped worst case means no escaping choice the platform can make puts a
 * chunk over the limit — the alternative is a 160 KiB budget that a string of emoji turns into 480 KiB
 * after re-serialisation. ASCII-only content is unaffected: the two measures are identical.
 *
 * Deterministic: the same verdicts and budget always give the same chunks, so two invocations for
 * one revision write the same keys. A single verdict larger than the budget becomes a chunk of its
 * own — the store then refuses it by name rather than the platform throwing something opaque.
 *
 * The running size is accumulated rather than re-serialising the candidate chunk per verdict: that
 * was quadratic and took seconds on a 20 000-verdict fixture. The empty-chunk overhead plus each
 * verdict's own worst-case size plus one comma is exactly what an escaped serialisation would produce.
 */
export function chunkVerdicts(verdicts: readonly Verdict[], maxBytes: number): VerdictChunk[] {
  const chunks: VerdictChunk[] = [];
  const emptyBytes = (seq: number) => worstCaseBytes({ version: CHUNK_VERSION, seq, verdicts: [] });
  let current: Verdict[] = [];
  let bytes = emptyBytes(0);

  for (const verdict of verdicts) {
    const cost = worstCaseBytes(verdict) + 1; // the comma that joins array elements
    if (current.length > 0 && bytes + cost > maxBytes) {
      chunks.push({ version: CHUNK_VERSION, seq: chunks.length, verdicts: current });
      current = [verdict];
      bytes = emptyBytes(chunks.length) + cost;
      continue;
    }
    current.push(verdict);
    bytes += cost;
  }
  if (current.length > 0) chunks.push({ version: CHUNK_VERSION, seq: chunks.length, verdicts: current });
  return chunks;
}

export function verdictStats(verdicts: readonly Verdict[]): {
  verdictCount: number;
  findingCount: number;
  ruleCounts: Record<string, RuleAggregate>;
} {
  const ruleCounts: Record<string, RuleAggregate> = {};
  const filesByRule = new Map<string, Set<string>>();
  const severitiesByRule = new Map<string, Set<Severity>>();
  const samplesByRule = new Map<string, Set<string>>();
  let findingCount = 0;

  for (const verdict of verdicts) {
    const aggregate =
      ruleCounts[verdict.ruleId] ??
      { verdicts: 0, violations: 0, undecided: 0, files: 0, severities: [], blocking: false, sample: [] };
    aggregate.verdicts += 1;
    if (verdict.status === 'VIOLATION') aggregate.violations += 1;
    if (verdict.status === 'INCOMPLETE' || verdict.status === 'UNRESOLVED') aggregate.undecided += 1;
    if (isBlockingVerdict(verdict)) aggregate.blocking = true;
    ruleCounts[verdict.ruleId] = aggregate;

    const severities = severitiesByRule.get(verdict.ruleId) ?? new Set<Severity>();
    severities.add(verdict.severity);
    severitiesByRule.set(verdict.ruleId, severities);

    if (verdict.status !== 'VERIFIED') findingCount += 1;
    if (verdict.path !== undefined) {
      const paths = filesByRule.get(verdict.ruleId) ?? new Set<string>();
      paths.add(verdict.path);
      filesByRule.set(verdict.ruleId, paths);
      // Sample findings only: a verified verdict is not where a reader wants to look.
      if (verdict.status !== 'VERIFIED') {
        const samples = samplesByRule.get(verdict.ruleId) ?? new Set<string>();
        samples.add(`${verdict.path}:${verdict.line ?? 0}`);
        samplesByRule.set(verdict.ruleId, samples);
      }
    }
  }
  for (const [ruleId, paths] of filesByRule) ruleCounts[ruleId]!.files = paths.size;
  for (const [ruleId, severities] of severitiesByRule) {
    ruleCounts[ruleId]!.severities = [...severities].sort();
  }
  for (const [ruleId, samples] of samplesByRule) {
    ruleCounts[ruleId]!.sample = [...samples].sort().slice(0, REPRESENTATIVE_LIMIT);
  }

  return { verdictCount: verdicts.length, findingCount, ruleCounts };
}

export function summarise(snapshot: EvidenceSnapshot, chunks: readonly VerdictChunk[]): EvidenceManifest {
  const { verdicts, ...rest } = snapshot;
  const chunkHashes = chunks.map(chunkHash);
  const stats = verdictStats(verdicts);
  return {
    ...rest,
    evidence: {
      version: MANIFEST_VERSION,
      root: evidenceRoot(chunkHashes),
      chunkHashes,
      chunkCount: chunks.length,
      verdictCount: stats.verdictCount,
      findingCount: stats.findingCount,
      bytes: chunks.reduce((sum, chunk) => sum + serializedBytes(chunk), 0),
      ruleCounts: stats.ruleCounts,
    },
  };
}

/** Shape check only. `validateSnapshot` remains the trust boundary for the rebuilt snapshot. */
export function readManifest(raw: unknown): EvidenceManifest {
  if (typeof raw !== 'object' || raw === null) throw new Error('evidence: stored value is not an object');
  const evidence = (raw as { evidence?: unknown }).evidence;
  if (typeof evidence !== 'object' || evidence === null) {
    // A row written by an older single-value scheme, or a hand-made forgery. Neither is readable.
    throw new Error('evidence: stored value carries no manifest');
  }
  const meta = evidence as Record<string, unknown>;
  if (meta.version !== MANIFEST_VERSION) {
    throw new Error(`evidence: unknown manifest version ${JSON.stringify(meta.version)}`);
  }
  const hashes = meta.chunkHashes;
  if (!Array.isArray(hashes) || hashes.some((hash) => typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))) {
    throw new Error('evidence: manifest chunk hashes are malformed');
  }
  if (meta.chunkCount !== hashes.length) throw new Error('evidence: manifest chunk count disagrees with its hashes');
  if (typeof meta.root !== 'string' || typeof meta.verdictCount !== 'number' || typeof meta.bytes !== 'number') {
    throw new Error('evidence: manifest is incomplete');
  }
  return raw as EvidenceManifest;
}

export function readChunk(raw: unknown, seq: number): VerdictChunk {
  if (typeof raw !== 'object' || raw === null) throw new Error(`evidence chunk ${seq} is missing or not an object`);
  const chunk = raw as Record<string, unknown>;
  if (chunk.version !== CHUNK_VERSION) throw new Error(`evidence chunk ${seq} has an unknown version`);
  if (chunk.seq !== seq) throw new Error(`evidence chunk ${seq} carries sequence ${String(chunk.seq)}`);
  if (!Array.isArray(chunk.verdicts)) throw new Error(`evidence chunk ${seq} has no verdicts array`);
  return raw as VerdictChunk;
}

/**
 * Rebuild the snapshot from the manifest and its chunks, refusing anything inconsistent. Order,
 * count, per-chunk content and the root hash are all checked, so a reordered, duplicated, missing or
 * edited chunk cannot produce a snapshot that verifies.
 */
export function restore(manifest: EvidenceManifest, chunks: readonly VerdictChunk[]): EvidenceSnapshot {
  const { evidence, ...rest } = manifest;
  if (chunks.length !== evidence.chunkCount) {
    throw new Error(`evidence: expected ${evidence.chunkCount} chunks, got ${chunks.length}`);
  }
  const chunkHashes = chunks.map(chunkHash);
  if (evidenceRoot(chunkHashes) !== evidence.root) throw new Error('evidence: root hash does not match the chunks');

  const verdicts: Verdict[] = [];
  chunks.forEach((chunk, index) => {
    if (chunk.seq !== index) throw new Error(`evidence: chunk ${index} is out of order`);
    if (chunkHashes[index] !== evidence.chunkHashes[index]) {
      throw new Error(`evidence: chunk ${index} is not the one the manifest names`);
    }
    verdicts.push(...chunk.verdicts);
  });
  if (verdicts.length !== evidence.verdictCount) {
    throw new Error(`evidence: expected ${evidence.verdictCount} verdicts, got ${verdicts.length}`);
  }
  return { ...rest, verdicts };
}
