/**
 * Evidence storage, behind one boundary.
 *
 * API verified 2026-11-20 against the official reference (V26–V30):
 *   import { kvs } from '@forge/kvs'          kvs.get(key) -> value | undefined
 *                                             kvs.set(key, value) -> void
 *   scope required                            storage:app
 *   key length 500, key charset             `[a-zA-Z0-9:._\s-#]`, value 240 KiB, depth 31
 *   partition                               per app + installation + environment + Atlassian product
 *   missing key                             `undefined`, not a throw
 *
 * `@forge/api` does NOT re-export storage: the legacy `storage` module lives there and stopped
 * receiving features on 2025-03-17, so `@forge/kvs` is the current package.
 *
 * Two things forced the two-tier shape:
 *   - the value limit is 240 KiB raw, and a snapshot with real findings is measured in megabytes
 *     (500 files with widespread violations: ~3.9 MB), so one value cannot hold it
 *   - the key charset excludes `|`, `/`, `@` and `#`, which the core's cache identity contains
 *
 * Publication order is the atomicity story, and it is a weak one — say so plainly. Chunks are
 * written first, the manifest last. A crash between them leaves orphan chunks under content-addressed
 * keys that nothing points at, so they cannot be read as evidence. There is NO cross-key atomicity
 * and NO immutability: last write wins, so anyone who can write this app's storage can write a
 * consistent forgery. What the hashes buy is detection of an *inconsistent* edit; the real protection
 * is the merge check recomputing `inputsHash` from live policy, which a forger cannot predict.
 */
import { kvs } from '@forge/kvs';
import { cacheKey, verifySnapshot, type EvidenceSnapshot, type RevisionIdentity } from '../core/evidence/snapshot.ts';
import {
  chunkHash,
  chunkVerdicts,
  readChunk,
  readManifest,
  restore,
  serializedBytes,
  summarise,
  type EvidenceManifest,
  type VerdictChunk,
} from '../core/evidence/manifest.ts';
import { sha256 } from '../core/policy/compile.ts';

export interface SnapshotStore {
  /** Raw, unvalidated. Everything read from storage crosses `readManifest`/`readChunk` before use. */
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

/** Documented value limit is 240 KiB. Refuse here so the platform's opaque throw never happens. */
export const VALUE_LIMIT_BYTES = 240 * 1024;

/**
 * Per-chunk budget. 160 KiB leaves a third of the documented limit as headroom, because the limit is
 * on the platform's own serialisation, which we cannot see: `JSON.stringify` is the closest
 * available approximation, so the budget is set well under the limit rather than at it.
 */
export const CHUNK_BUDGET_BYTES = 160 * 1024;

/** `snapshot.<sha256(cacheKey)>` — 73 chars, hex only, so it satisfies the documented key format. */
export function storeKey(subject: RevisionIdentity): string {
  return `snapshot.${sha256(cacheKey(subject))}`;
}

/** Content-addressed: the same chunk written twice lands on the same key, so retries are idempotent. */
export function chunkKey(hash: string): string {
  return `chunk.${hash}`;
}

export interface Publication {
  /** The snapshot as read back from storage, not as it was sent. null = the write did not persist. */
  snapshot: EvidenceSnapshot | null;
  manifest: EvidenceManifest;
  chunks: number;
  writes: number;
  reads: number;
  bytes: number;
}

export const forgeSnapshotStore: SnapshotStore = {
  async get(key: string): Promise<unknown> {
    return (await kvs.get(key)) ?? undefined;
  },
  async set(key: string, value: unknown): Promise<void> {
    const bytes = serializedBytes(value);
    if (bytes > VALUE_LIMIT_BYTES) {
      throw new Error(`evidence value is ${bytes} bytes, over the ${VALUE_LIMIT_BYTES}-byte storage limit`);
    }
    await kvs.set(key, value);
  },
};

/**
 * Read every chunk a manifest names and rebuild the snapshot. The single authority for chunk
 * verification: `restore` checks order, count, per-chunk content and the root hash, and the key is
 * the content hash, so a row replaced under its own name is caught before that.
 */
async function rebuild(
  store: SnapshotStore,
  manifest: EvidenceManifest,
): Promise<{ snapshot: EvidenceSnapshot; chunks: VerdictChunk[] }> {
  const chunks: VerdictChunk[] = [];
  for (let seq = 0; seq < manifest.evidence.chunkHashes.length; seq += 1) {
    const hash = manifest.evidence.chunkHashes[seq]!;
    const chunk = readChunk(await store.get(chunkKey(hash)), seq);
    if (chunkHash(chunk) !== hash) throw new Error(`evidence chunk ${seq} does not match its key`);
    chunks.push(chunk);
  }
  return { snapshot: restore(manifest, chunks), chunks };
}

/**
 * Persist a snapshot, then prove it by reading it back through the same path the merge check uses.
 *
 * Order is the atomicity story, and it is a weak one: chunks are written and verified first, the
 * manifest last. A crash before the manifest write leaves content-addressed chunks that nothing
 * references, so they cannot be read as evidence. The read-back is not a formality: a `set` that
 * silently does nothing is indistinguishable from a successful one at the call site, so only a read
 * proves the evidence is there. `rebuild` runs *before* the manifest is published, so a missing,
 * substituted or reordered chunk can never produce a manifest that names it.
 */
export async function publish(
  store: SnapshotStore,
  subject: RevisionIdentity,
  snapshot: EvidenceSnapshot,
): Promise<Publication> {
  const chunks = chunkVerdicts(snapshot.verdicts, CHUNK_BUDGET_BYTES);
  const manifest = summarise(snapshot, chunks);
  const manifestBytes = serializedBytes(manifest);
  if (manifestBytes > VALUE_LIMIT_BYTES) {
    throw new Error(`evidence manifest is ${manifestBytes} bytes, over the ${VALUE_LIMIT_BYTES}-byte storage limit`);
  }
  // Refuse an over-limit chunk by name before writing anything, rather than letting the platform
  // throw opaquely mid-publication. A single verdict larger than the budget lands here.
  for (const chunk of chunks) {
    const bytes = serializedBytes(chunk);
    if (bytes > VALUE_LIMIT_BYTES) {
      const first = chunk.verdicts[0];
      throw new Error(
        `evidence chunk ${chunk.seq} is ${bytes} bytes, over the ${VALUE_LIMIT_BYTES}-byte storage limit` +
          (chunk.verdicts.length === 1 && first ? ` (a single verdict: ${first.ruleId} ${first.path ?? '-'}:${first.line ?? 0})` : ''),
      );
    }
  }

  for (const chunk of chunks) await store.set(chunkKey(chunkHash(chunk)), chunk);

  // Verify every chunk before the manifest exists. If any is missing or bad, no manifest is written
  // and no reader can see a "complete" snapshot built on it.
  const verified = await rebuild(store, manifest);
  if (!verifySnapshot(verified.snapshot) || verified.snapshot.snapshotId !== snapshot.snapshotId) {
    throw new Error('stored evidence does not verify against the analysis that produced it');
  }

  const key = storeKey(subject);
  await store.set(key, manifest);

  // One extra read proves the manifest itself persisted. A `set` that silently does nothing looks
  // identical to a successful one at the call site, so an absent row is absent evidence.
  const persisted = await store.get(key);
  if (persisted === undefined || persisted === null) {
    return {
      snapshot: null,
      manifest,
      chunks: chunks.length,
      writes: chunks.length + 1,
      reads: chunks.length + 1,
      bytes: manifestBytes,
    };
  }
  const storedManifest = readManifest(persisted);
  // Rebuild from the *persisted* manifest, reusing the chunks already verified. A same-size forgery
  // of the manifest would pass a byte-length check, so the manifest that is actually stored has to
  // be the one that is restored.
  const loaded = restore(storedManifest, verified.chunks);
  if (!verifySnapshot(loaded) || loaded.snapshotId !== snapshot.snapshotId) {
    throw new Error('the persisted manifest is not the one that was published');
  }

  return {
    snapshot: loaded,
    manifest,
    chunks: chunks.length,
    writes: chunks.length + 1,
    reads: chunks.length + 1,
    bytes: manifestBytes + chunks.reduce((sum, chunk) => sum + serializedBytes(chunk), 0),
  };
}

/**
 * Read and verify. `null` means nothing was stored for this revision; every other problem throws,
 * because a half-readable evidence row must block rather than be treated as absent or as valid.
 */
export async function load(
  store: SnapshotStore,
  subject: RevisionIdentity,
): Promise<{ snapshot: EvidenceSnapshot; manifest: EvidenceManifest } | null> {
  const raw = await store.get(storeKey(subject));
  if (raw === undefined || raw === null) return null;

  const manifest = readManifest(raw);
  return { snapshot: (await rebuild(store, manifest)).snapshot, manifest };
}
