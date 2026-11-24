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
  summarise,
  worstCaseBytes,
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
 * Per-chunk budget, measured in **worst-case** bytes (`worstCaseBytes`), not in the bytes we send.
 *
 * 160 KiB leaves a third of the documented limit as headroom. The limit is documented on the raw
 * stored value, and the platform may re-serialise what we hand it; a serialiser is allowed to escape
 * a non-ASCII code unit as `\uXXXX` (6 bytes where UTF-8 used 3). Budgeting on that worst case means
 * the headroom absorbs escaping as well as any other serialisation difference, instead of assuming
 * the platform's writer matches `JSON.stringify`. For ASCII content the two measures are identical,
 * so this costs nothing on ordinary source-derived findings. See U29.
 */
export const CHUNK_BUDGET_BYTES = 160 * 1024;

/** KVS bills storage and retrieval per 10 KiB request, rounded up; one call is at least one unit. */
export const KVS_UNIT_BYTES = 10 * 1024;

/**
 * Quota units a single KVS call costs. Documented: "Request sizes are rounded up to the nearest
 * 10KB… a request with a payload of 65KB will be rounded up to 70KB, resulting in a count of 7
 * requests." So a 160 KiB chunk is **16 units, not one** — operation count and quota cost are
 * different numbers, and a publication's cost is the sum over its values, not its call count.
 */
export function quotaUnits(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / KVS_UNIT_BYTES));
}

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
  /** KVS calls issued. Distinct from `readUnits`/`writeUnits`, which are what the quota counts. */
  writes: number;
  reads: number;
  /** Quota units, i.e. `ceil(bytes/10KiB)` summed per value. Always >= the call count. */
  writeUnits: number;
  readUnits: number;
  /** Worst-case bytes of everything stored for this revision, the same measure the guards use. */
  bytes: number;
}

export const forgeSnapshotStore: SnapshotStore = {
  async get(key: string): Promise<unknown> {
    return (await kvs.get(key)) ?? undefined;
  },
  async set(key: string, value: unknown): Promise<void> {
    // Worst case, so the guard cannot be defeated by how the platform escapes the text.
    const bytes = worstCaseBytes(value);
    if (bytes > VALUE_LIMIT_BYTES) {
      throw new Error(`evidence value is ${bytes} bytes worst case, over the ${VALUE_LIMIT_BYTES}-byte storage limit`);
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
  // Worst case, matching the budget the chunks were split with: a manifest measured only as sent
  // could pass here and still be refused by a store that escapes its non-ASCII content.
  const manifestBytes = worstCaseBytes(manifest);
  if (manifestBytes > VALUE_LIMIT_BYTES) {
    throw new Error(`evidence manifest is ${manifestBytes} bytes worst case, over the ${VALUE_LIMIT_BYTES}-byte storage limit`);
  }
  // Refuse an over-limit chunk by name before writing anything, rather than letting the platform
  // throw opaquely mid-publication. A single verdict larger than the budget lands here.
  for (const chunk of chunks) {
    const bytes = worstCaseBytes(chunk);
    if (bytes > VALUE_LIMIT_BYTES) {
      const first = chunk.verdicts[0];
      throw new Error(
        `evidence chunk ${chunk.seq} is ${bytes} bytes worst case, over the ${VALUE_LIMIT_BYTES}-byte storage limit` +
          (chunk.verdicts.length === 1 && first ? ` (a single verdict: ${first.ruleId} ${first.path ?? '-'}:${first.line ?? 0})` : ''),
      );
    }
  }

  // Quota is billed on the stored value, and `set` refuses on the worst case, so the units are
  // computed from the same measure the guard uses. Billing the bytes we sent would under-report
  // any value the platform escapes — the number in the log would not be what the quota charges.
  const chunkBytes = chunks.map((chunk) => worstCaseBytes(chunk));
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
  // Cost is per value, not per call: every chunk read back plus the manifest, billed at its own size.
  // Writes and reads touch the same values once each, so their unit totals are equal by construction.
  const writeUnits = chunkBytes.reduce((sum, bytes) => sum + quotaUnits(bytes), 0) + quotaUnits(manifestBytes);
  const readUnits = writeUnits;
  if (persisted === undefined || persisted === null) {
    return {
      snapshot: null,
      manifest,
      chunks: chunks.length,
      writes: chunks.length + 1,
      reads: chunks.length + 1,
      writeUnits,
      readUnits,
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
    writeUnits,
    readUnits,
    bytes: manifestBytes + chunkBytes.reduce((sum, bytes) => sum + bytes, 0),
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
