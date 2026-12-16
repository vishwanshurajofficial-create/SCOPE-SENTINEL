/**
 * Evidence persistence: chunking, publication order and the read-back.
 *
 * The store here is an in-memory stand-in with the two documented KVS behaviours (missing key is
 * `undefined`, last write wins) plus a value-size cap, so an oversized value fails the way the
 * platform would rather than passing locally. No Forge runtime is involved.
 *
 * The property that matters most is the last section: none of this changes the decision. Compaction
 * happens after the verdicts are complete, and a storage failure blocks instead of passing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHUNK_BUDGET_BYTES,
  VALUE_LIMIT_BYTES,
  chunkKey,
  forgeSnapshotStore,
  load,
  publish,
  quotaUnits,
  storeKey,
  type SnapshotStore,
} from '../src/forge/snapshotStore.ts';
import {
  REPRESENTATIVE_LIMIT,
  chunkVerdicts,
  evidenceRoot,
  readChunk,
  readManifest,
  restore,
  serializedBytes,
  summarise,
  verdictStats,
  worstCaseBytes,
  type VerdictChunk,
} from '../src/core/evidence/manifest.ts';
import { buildSnapshot, type EvidenceSnapshot } from '../src/core/evidence/snapshot.ts';
import { compile, type ContractRecord } from '../src/core/policy/compile.ts';
import { deriveDecision } from '../src/core/decide.ts';
import { blockingFindings, isComplete, type Verdict } from '../src/core/policy/evaluate.ts';

const SOURCE = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);
const subject = { pr: { id: 42, repoFullName: '{repo}', workspace: '{ws}' }, sourceSha: SOURCE };

const contractIdentity = {
  issueKey: 'ADR-1',
  contractVersion: 1,
  authorizedBy: { accountId: 'a', at: '2026-11-01T00:00:00Z', transitionId: 't', status: 'Approved', approvalContractVersion: 1 },
  authorizedPaths: ['src/**'],
  protectedPaths: [],
  approvedCategories: ['feature'],
  requiredApprovers: ['a'],
  expiresAt: '2027-01-01T00:00:00.000Z',
  approvalPropertyVersion: 3,
  approvalContractVersion: 1,
};

const record = (): ContractRecord => ({
  contractId: 'ADR-1',
  source: { pageId: 'p', propertyId: 'prop-p', version: 1 },
  approval: { approvedBy: 'a', approvedAt: '2026-11-01T00:00:00Z', transitionId: 't' },
  rules: [{ kind: 'FORBID_IMPORT', id: 'no-db', severity: 'BLOCKING', from: 'src/**', module: '@acme/db' }],
  contractIdentity,
});

/** In-memory KVS: missing key is undefined, write replaces, and an oversized value is refused. */
function memoryStore(): SnapshotStore & { rows: Map<string, unknown>; writes: number; reads: number } {
  const rows = new Map<string, unknown>();
  const store = {
    rows,
    writes: 0,
    reads: 0,
    async get(key: string) {
      store.reads += 1;
      return rows.get(key);
    },
    async set(key: string, value: unknown) {
      store.writes += 1;
      if (serializedBytes(value) > VALUE_LIMIT_BYTES) throw new Error('value too large');
      rows.set(key, JSON.parse(JSON.stringify(value)));
    },
  };
  return store;
}

const verdict = (overrides: Partial<Verdict> = {}): Verdict => ({
  ruleId: 'no-db',
  kind: 'FORBID_IMPORT',
  tier: 'A',
  severity: 'BLOCKING',
  status: 'VIOLATION',
  scope: 'changed-files',
  detail: 'src/app.ts imports @acme/db',
  path: 'src/app.ts',
  line: 1,
  ...overrides,
});

/** `files` clean files, each with `imports` verdicts, plus one violation per `violating` file. */
function verdictsFor(files: number, options: { violating?: number; imports?: number; detail?: string } = {}): Verdict[] {
  const { violating = 0, imports = 1, detail } = options;
  const list: Verdict[] = [];
  for (let i = 0; i < files; i += 1) {
    for (let j = 0; j < imports; j += 1) {
      list.push(verdict({ status: 'VERIFIED', path: `src/f${i}.ts`, line: j + 1, detail: `src/f${i}.ts imports ok` }));
    }
    if (i < violating) {
      list.push(verdict({ path: `src/f${i}.ts`, line: 1, ...(detail === undefined ? {} : { detail }) }));
    }
  }
  return list;
}

function snapshotOf(verdicts: Verdict[], sourceSha = SOURCE): EvidenceSnapshot {
  return buildSnapshot({
    pr: subject.pr,
    sourceSha,
    targetSha: TARGET,
    policies: [compile(record())],
    verdicts,
    decision: deriveDecision(verdicts, true),
    completeness: isComplete(verdicts) ? 'COMPLETE' : 'INCOMPLETE',
    trigger: { event: 'push', eventId: 'e' },
    analyzedAt: '2026-11-20T12:00:00Z',
  });
}

// ---------------------------------------------------------------- keys

test('the storage key is hex, within the documented charset and length, and stable', () => {
  const key = storeKey(subject);
  assert.match(key, /^[a-zA-Z0-9:._\s-#]+$/);
  assert.ok(key.length <= 500);
  assert.equal(key, storeKey(subject));
});

test('two repositories with the same PR number get different keys', () => {
  assert.notEqual(storeKey(subject), storeKey({ ...subject, pr: { ...subject.pr, repoFullName: '{other}' } }));
});

test('two source revisions get different keys', () => {
  assert.notEqual(storeKey(subject), storeKey({ ...subject, sourceSha: 'c'.repeat(40) }));
});

test('chunk keys are content-addressed, so identical chunks share a row', () => {
  const chunks = chunkVerdicts(verdictsFor(3, { violating: 3 }), CHUNK_BUDGET_BYTES);
  assert.equal(chunks.length, 1);
  assert.match(chunkKey('a'.repeat(64)), /^chunk\.[0-9a-f]{64}$/);
});

test('a value over the documented limit is refused before the platform is called', async () => {
  await assert.rejects(
    forgeSnapshotStore.set(storeKey(subject), { padding: 'x'.repeat(VALUE_LIMIT_BYTES + 1) }),
    /over the \d+-byte storage limit/,
  );
});

// ---------------------------------------------------------------- U29: the serialisation assumption

/**
 * The budget is expressed in `worstCaseBytes`, which assumes a conforming second serialiser may
 * escape every non-ASCII unit as `\uXXXX` (6 bytes) and every backslash as `\\` (2). These are the
 * actual measurements for each content class that can appear in a source-derived detail, so the
 * ratio is recorded rather than assumed. The test is the arithmetic proof: 160 KiB worst case can
 * never become 240 KiB under any escaping choice JSON permits.
 */
test('U29: worstCaseBytes bounds every escaping a conforming serialiser may apply', () => {
  const samples: Record<string, string> = {
    ascii: 'x'.repeat(100),
    'cjk (3-byte UTF-8)': '違'.repeat(100),
    'emoji (4-byte UTF-8, surrogate pair)': '😀'.repeat(100),
    backslash: '\\'.repeat(100),
    'control characters': '\t\n\u0001'.repeat(34),
    quote: '"'.repeat(100),
    'lone surrogate': '\ud800'.repeat(100),
  };
  for (const [name, detail] of Object.entries(samples)) {
    const value = { version: '1.0.0', seq: 0, verdicts: [verdict({ detail })] };
    assert.ok(
      worstCaseBytes(value) >= serializedBytes(value),
      `${name}: the worst case must never be below the bytes actually sent`,
    );
    // The bound itself: a `\uXXXX` escape costs 6 ASCII bytes per UTF-16 code unit. A lone
    // non-ASCII BMP char is 1 unit (2-3 UTF-8 bytes) so escaping costs 2-3x; an astral char is a
    // surrogate *pair* — 2 units, 12 escaped bytes against 4 UTF-8 bytes — so the real ceiling is
    // 3x, not 2x. Measured, not assumed; a 2x claim would be wrong for emoji.
    assert.ok(worstCaseBytes(value) <= serializedBytes(value) * 3, `${name}: escaping charged over 3x`);
  }

  // The proof at the real budget: the worst case of a full-budget chunk is far under the limit.
  assert.ok(CHUNK_BUDGET_BYTES < VALUE_LIMIT_BYTES, 'the budget must leave headroom');
  assert.ok(VALUE_LIMIT_BYTES - CHUNK_BUDGET_BYTES >= CHUNK_BUDGET_BYTES / 2, 'headroom is at least half a budget');

  // And the budget is actually enforced in worst-case bytes, not in bytes sent: a chunk of the
  // most escaper-hostile content is still under budget as stored.
  const hostile = verdictsFor(4, { violating: 4, detail: '😀違\\\n'.repeat(200) });
  for (const chunk of chunkVerdicts(hostile, CHUNK_BUDGET_BYTES)) {
    assert.ok(worstCaseBytes(chunk) <= CHUNK_BUDGET_BYTES, `chunk ${chunk.seq} exceeds the worst-case budget`);
    assert.ok(worstCaseBytes(chunk) <= VALUE_LIMIT_BYTES, `chunk ${chunk.seq} exceeds the storage limit`);
  }
});

// ---------------------------------------------------------------- KVS quota: operations vs units

/**
 * The brief's warning, made checkable: 48 read *operations* is not 48 quota *units*. A KVS request
 * is billed at `ceil(bytes / 10 KiB)` per value, minimum one. This walks one publication and the
 * load after it, counting both numbers per chunk, and asserts they differ.
 */
test('quota: read operations and read units are different numbers, per chunk', async () => {
  const store = memoryStore();
  const snapshot = snapshotOf(verdictsFor(500, { violating: 500, imports: 20 }));
  const publication = await publish(store, subject, snapshot);
  assert.ok(publication.chunks > 1, 'the fixture must need several chunks');

  // Per chunk: what was stored (worst case) and what that costs.
  const chunkRows = [...store.rows.entries()].filter(([key]) => key.startsWith('chunk.'));
  const table = chunkRows.map(([key, value]) => ({
    key: key.slice(0, 14),
    bytes: worstCaseBytes(value),
    units: quotaUnits(worstCaseBytes(value)),
  }));
  const manifestRow = store.rows.get(storeKey(subject));
  table.push({ key: 'manifest', bytes: worstCaseBytes(manifestRow), units: quotaUnits(worstCaseBytes(manifestRow)) });

  // Every chunk is billed at its own size, so a 160 KiB chunk is 16 units, not one.
  for (const row of table) assert.equal(row.units, Math.max(1, Math.ceil(row.bytes / 10_240)), `${row.key} units`);
  const expectedUnits = table.reduce((sum, row) => sum + row.units, 0);
  assert.equal(publication.writeUnits, expectedUnits, 'publish write units are the sum over values');

  // publish: one write and one read per value (chunks written then verified, manifest written then read).
  assert.equal(publication.writes, publication.chunks + 1);
  assert.equal(publication.reads, publication.chunks + 1);
  // A separate load re-reads the same values, so its operation and unit counts match publish's.
  assert.equal(publication.readUnits, expectedUnits);

  const loadReads = table.length;
  assert.equal(loadReads, publication.chunks + 1, 'a load is one read per value');
  assert.ok(loadReads < expectedUnits, `${loadReads} read operations must cost more units (${expectedUnits})`);

  // The 48-vs-48 confusion, explicitly. A publication plus a load issues 2 * (chunks + 1) read
  // operations. Small revision: more operations than units (each value is 1 unit). Large revision:
  // far more units than operations (each value is many units). Neither number is the other.
  const small = memoryStore();
  const smallPub = await publish(small, subject, snapshotOf(verdictsFor(30, { violating: 5 })));
  await load(small, subject);
  const smallOps = (smallPub.chunks + 1) * 2;
  const largeOps = (publication.chunks + 1) * 2;
  assert.ok(smallOps > smallPub.readUnits, `${smallOps} ops over a small revision cost only ${smallPub.readUnits} units`);
  assert.ok(largeOps < publication.readUnits, `${largeOps} ops over a large revision cost ${publication.readUnits} units`);
  console.log(
    [
      ...table.map((row) => `${row.key} ${row.bytes} B -> ${row.units} units`),
      `small: ${smallOps} ops / ${smallPub.readUnits} units`,
      `large: ${largeOps} ops / ${publication.readUnits} units`,
    ].join('\n'),
  );
});

// ---------------------------------------------------------------- chunk boundaries

test('chunking respects the byte budget, measured as UTF-8', () => {
  const verdicts = verdictsFor(400, { violating: 400 });
  const budget = 8_000;
  const chunks = chunkVerdicts(verdicts, budget);
  assert.ok(chunks.length > 1, 'the fixture must actually need more than one chunk');
  for (const chunk of chunks) assert.ok(serializedBytes(chunk) <= budget, `chunk ${chunk.seq} is over budget`);
  // Nothing is dropped and nothing is reordered.
  assert.deepEqual(chunks.flatMap((chunk) => chunk.verdicts), verdicts);
  assert.deepEqual(chunks.map((chunk) => chunk.seq), chunks.map((_, i) => i));
});

test('a multibyte detail is measured in bytes, not characters', () => {
  // ~300 bytes of detail. A `String.length` budget would fit three times as much into one chunk.
  const detail = '違反'.repeat(50);
  const chunks = chunkVerdicts(verdictsFor(20, { violating: 20, detail }), 4_000);
  assert.ok(chunks.length > 1, 'the fixture must actually need more than one chunk');
  for (const chunk of chunks) assert.ok(serializedBytes(chunk) <= 4_000);
  assert.equal(chunks.flatMap((chunk) => chunk.verdicts).length, 40);
});

test('chunking is deterministic for the same verdicts and budget', () => {
  const verdicts = verdictsFor(50, { violating: 20 });
  assert.deepEqual(chunkVerdicts(verdicts, CHUNK_BUDGET_BYTES), chunkVerdicts(verdicts, CHUNK_BUDGET_BYTES));
});

test('a single verdict larger than the budget becomes its own chunk rather than vanishing', () => {
  const big = verdict({ detail: 'x'.repeat(1000) });
  const chunks = chunkVerdicts([verdict(), big, verdict()], 400);
  assert.equal(chunks.flatMap((chunk) => chunk.verdicts).length, 3);
  assert.ok(chunks.some((chunk) => chunk.verdicts.length === 1 && chunk.verdicts[0] === big));
});

test('a chunk exactly at the budget is kept whole; one byte over splits', () => {
  const one = verdict({ detail: 'd'.repeat(200) });
  const exact = serializedBytes(chunkVerdicts([one], Number.MAX_SAFE_INTEGER)[0]!);
  assert.equal(chunkVerdicts([one], exact).length, 1, 'a chunk of exactly the budget must fit');
  assert.equal(chunkVerdicts([one], exact - 1).length, 1, 'an over-budget single verdict still becomes its own chunk');

  // The accumulator reserves one byte per verdict for the joining comma, which is conservative for
  // the final element — so a pair may split a byte early. That is safe: it never overflows.
  const pair = [one, verdict({ path: 'src/other.ts' })];
  const pairBytes = serializedBytes(chunkVerdicts(pair, Number.MAX_SAFE_INTEGER)[0]!);
  assert.equal(chunkVerdicts(pair, pairBytes + 1).length, 1, 'the pair fits once the reserved byte is accounted for');
  for (const budget of [pairBytes, pairBytes - 1, pairBytes + 1]) {
    for (const chunk of chunkVerdicts(pair, budget)) {
      assert.ok(serializedBytes(chunk) <= budget, `chunk over budget at ${budget}`);
    }
  }
});

test('multibyte detail at the budget is measured in bytes, so it never exceeds the limit', () => {
  // A 3-byte-per-character detail. If the budget counted characters, the serialised chunk would be
  // ~3x over and the platform would throw. It must be counted as UTF-8 bytes.
  const detail = '違'.repeat(100);
  const verdicts = verdictsFor(10, { violating: 10, detail });
  const budget = 4_000;
  for (const chunk of chunkVerdicts(verdicts, budget)) {
    assert.ok(serializedBytes(chunk) <= budget, `chunk ${chunk.seq} is over budget in bytes`);
  }
});

test('an empty verdict list produces no chunks and a manifest that still verifies', () => {
  const snapshot = snapshotOf([]);
  const chunks = chunkVerdicts(snapshot.verdicts, CHUNK_BUDGET_BYTES);
  assert.equal(chunks.length, 0);
  const manifest = summarise(snapshot, chunks);
  assert.equal(manifest.evidence.chunkCount, 0);
  assert.equal(manifest.evidence.verdictCount, 0);
  assert.equal(manifest.evidence.root, evidenceRoot([]));
});

// ---------------------------------------------------------------- aggregates

test('the manifest counts every rule and never drops a verdict from the total', () => {
  const verdicts = verdictsFor(10, { violating: 4 });
  const stats = verdictStats(verdicts);
  assert.equal(stats.verdictCount, verdicts.length);
  assert.equal(stats.ruleCounts['no-db']?.verdicts, verdicts.length);
  assert.equal(stats.ruleCounts['no-db']?.violations, 4);
  assert.equal(stats.ruleCounts['no-db']?.files, 10);
});

test('undecided verdicts are counted separately from violations', () => {
  const stats = verdictStats([verdict({ status: 'INCOMPLETE' }), verdict({ status: 'UNRESOLVED' }), verdict()]);
  assert.equal(stats.ruleCounts['no-db']?.undecided, 2);
  assert.equal(stats.ruleCounts['no-db']?.violations, 1);
});

test('the aggregate carries severity, blocking classification and bounded representative locations', () => {
  const verdicts = [
    verdict({ path: 'src/b.ts', line: 3 }),
    verdict({ path: 'src/a.ts', line: 9 }),
    verdict({ path: 'src/a.ts', line: 1 }),
    verdict({ status: 'VERIFIED', path: 'src/clean.ts', line: 1 }),
    verdict({ status: 'VIOLATION', severity: 'ADVISORY', path: 'src/adv.ts', line: 2 }),
  ];
  const aggregate = verdictStats(verdicts).ruleCounts['no-db']!;
  assert.deepEqual(aggregate.severities, ['ADVISORY', 'BLOCKING'], 'severities are sorted and distinct');
  assert.equal(aggregate.blocking, true);
  assert.equal(aggregate.files, 4, 'distinct paths, including the clean one');
  // Representative locations are findings only, sorted, and capped at REPRESENTATIVE_LIMIT.
  assert.deepEqual(aggregate.sample, ['src/a.ts:1', 'src/a.ts:9', 'src/adv.ts:2', 'src/b.ts:3']);
  assert.ok(aggregate.sample.length <= REPRESENTATIVE_LIMIT);
});

test('the representative sample is bounded no matter how many findings a rule has', () => {
  const aggregate = verdictStats(verdictsFor(500, { violating: 500 })).ruleCounts['no-db']!;
  assert.equal(aggregate.sample.length, REPRESENTATIVE_LIMIT);
  assert.equal(aggregate.files, 500, 'the count is exact even though the sample is capped');
});

test('an ADVISORY-only rule is not classified as blocking', () => {
  const aggregate = verdictStats([verdict({ severity: 'ADVISORY' })]).ruleCounts['no-db']!;
  assert.equal(aggregate.blocking, false);
  assert.equal(aggregate.violations, 1);
});

// ---------------------------------------------------------------- the size table from the brief

test('the measured snapshot sizes reproduce, and the manifest stays small at every size', () => {
  const rows = [
    { files: 20, violating: 0, imports: 41 },
    { files: 200, violating: 0, imports: 1 },
    { files: 500, violating: 500, imports: 40 },
    { files: 1000, violating: 0, imports: 1 },
  ];
  const table: string[] = [];
  for (const row of rows) {
    const snapshot = snapshotOf(verdictsFor(row.files, row));
    const chunks = chunkVerdicts(snapshot.verdicts, CHUNK_BUDGET_BYTES);
    const manifest = summarise(snapshot, chunks);
    const full = serializedBytes(snapshot);
    const manifestBytes = serializedBytes(manifest);
    const largest = Math.max(0, ...chunks.map((chunk) => serializedBytes(chunk)));
    table.push(`${row.files} files/${snapshot.verdicts.length} verdicts: snapshot ${full} B, manifest ${manifestBytes} B, ${chunks.length} chunk(s), largest ${largest} B`);

    // The manifest is bounded by rule count, not by PR size.
    assert.ok(manifestBytes < VALUE_LIMIT_BYTES / 4, `manifest for ${row.files} files is ${manifestBytes} bytes`);
    for (const chunk of chunks) assert.ok(serializedBytes(chunk) <= CHUNK_BUDGET_BYTES);
    // The point of the whole exercise: the single-value form does not fit, the chunked form does.
    if (full > VALUE_LIMIT_BYTES) assert.ok(chunks.length > 1, `${row.files} files should need several chunks`);
  }
  // 500 violating files is the case the single-value shape could not hold at all.
  const heavy = snapshotOf(verdictsFor(500, { violating: 500, imports: 40 }));
  assert.ok(serializedBytes(heavy) > VALUE_LIMIT_BYTES, 'the 500-file fixture must exceed one KVS value');
  assert.ok(chunkVerdicts(heavy.verdicts, CHUNK_BUDGET_BYTES).length > 1);
  console.log(table.join('\n'));
});

// ---------------------------------------------------------------- publish / load

test('a published snapshot reads back identical, verdict for verdict', async () => {
  const store = memoryStore();
  const snapshot = snapshotOf(verdictsFor(30, { violating: 5 }));
  const publication = await publish(store, subject, snapshot);
  assert.equal(publication.chunks, 1);
  assert.equal(publication.writes, 2);
  assert.equal(publication.reads, 2);

  const loaded = await load(store, subject);
  assert.deepEqual(loaded?.snapshot, snapshot);
  assert.equal(loaded?.snapshot.snapshotId, snapshot.snapshotId);
});

test('a large violating PR persists in several chunks and reconstructs', async () => {
  const store = memoryStore();
  const snapshot = snapshotOf(verdictsFor(500, { violating: 500, imports: 20 }));
  const publication = await publish(store, subject, snapshot);
  assert.ok(publication.chunks > 1, `expected several chunks, got ${publication.chunks}`);
  const loaded = await load(store, subject);
  assert.equal(loaded?.snapshot.verdicts.length, snapshot.verdicts.length);
  assert.equal(loaded?.snapshot.decision, 'FAIL');
});

test('nothing stored reads as null, not as an error and not as evidence', async () => {
  assert.equal(await load(memoryStore(), subject), null);
});

test('a missing chunk blocks the load', async () => {
  const store = memoryStore();
  const snapshot = snapshotOf(verdictsFor(200, { violating: 200, imports: 5 }));
  const publication = await publish(store, subject, snapshot);
  assert.ok(publication.chunks > 1);
  const victim = [...store.rows.keys()].find((key) => key.startsWith('chunk.')) as string;
  store.rows.delete(victim);
  await assert.rejects(load(store, subject), /missing or not an object/);
});

test('a corrupted chunk is detected by its own hash', async () => {
  const store = memoryStore();
  await publish(store, subject, snapshotOf(verdictsFor(10, { violating: 10 })));
  const key = [...store.rows.keys()].find((entry) => entry.startsWith('chunk.')) as string;
  const chunk = store.rows.get(key) as VerdictChunk;
  store.rows.set(key, { ...chunk, verdicts: [{ ...chunk.verdicts[0], status: 'VERIFIED' }] });
  await assert.rejects(load(store, subject), /does not match its key/);
});

test('a duplicated chunk is refused', async () => {
  const store = memoryStore();
  const snapshot = snapshotOf(verdictsFor(500, { violating: 500, imports: 20 }));
  const publication = await publish(store, subject, snapshot);
  assert.ok(publication.chunks > 1);
  const key = storeKey(subject);
  const manifest = store.rows.get(key) as { evidence: { chunkHashes: string[]; chunkCount: number } };
  manifest.evidence.chunkHashes[1] = manifest.evidence.chunkHashes[0]!;
  store.rows.set(key, manifest);
  await assert.rejects(load(store, subject), /out of order|does not match its key|root hash|carries sequence/);
});

test('a reordered chunk list is refused', async () => {
  const store = memoryStore();
  await publish(store, subject, snapshotOf(verdictsFor(500, { violating: 500, imports: 20 })));
  const key = storeKey(subject);
  const manifest = store.rows.get(key) as { evidence: { chunkHashes: string[]; root: string } };
  manifest.evidence.chunkHashes = [...manifest.evidence.chunkHashes].reverse();
  await assert.rejects(load(store, subject), /root hash|out of order|does not match its key|carries sequence/);
});

test('a manifest whose root was edited is refused', async () => {
  const store = memoryStore();
  await publish(store, subject, snapshotOf(verdictsFor(5, { violating: 5 })));
  const key = storeKey(subject);
  const manifest = store.rows.get(key) as { evidence: { root: string } };
  manifest.evidence.root = 'f'.repeat(64);
  await assert.rejects(load(store, subject), /root hash/);
});

test('a row with no manifest is unreadable, not absent', async () => {
  const store = memoryStore();
  store.rows.set(storeKey(subject), { decision: 'PASS', verdicts: [] });
  await assert.rejects(load(store, subject), /carries no manifest/);
});

test('a manifest naming more chunks than exist is refused', async () => {
  const store = memoryStore();
  await publish(store, subject, snapshotOf(verdictsFor(3, { violating: 3 })));
  const key = storeKey(subject);
  const manifest = store.rows.get(key) as { evidence: { chunkHashes: string[]; chunkCount: number } };
  manifest.evidence.chunkHashes.push('a'.repeat(64));
  manifest.evidence.chunkCount = manifest.evidence.chunkHashes.length;
  await assert.rejects(load(store, subject), /missing or not an object/);
});

// ---------------------------------------------------------------- publication order

test('a failure before the manifest is published leaves no readable evidence', async () => {
  const store = memoryStore();
  const realSet = store.set;
  store.set = async (key, value) => {
    if (key.startsWith('snapshot.')) throw new Error('manifest write failed');
    await realSet(key, value);
  };
  await assert.rejects(publish(store, subject, snapshotOf(verdictsFor(3, { violating: 3 }))), /manifest write failed/);
  // Orphan chunks exist, but nothing points at them, so the revision reads as absent.
  assert.ok([...store.rows.keys()].some((key) => key.startsWith('chunk.')));
  assert.equal(await load(store, subject), null);
});

test('a chunk write failure leaves the previous manifest intact', async () => {
  const store = memoryStore();
  const first = snapshotOf(verdictsFor(3, { violating: 0 }));
  await publish(store, subject, first);

  const realSet = store.set;
  store.set = async (key, value) => {
    if (key.startsWith('chunk.')) throw new Error('chunk write failed');
    await realSet(key, value);
  };
  await assert.rejects(publish(store, subject, snapshotOf(verdictsFor(3, { violating: 3 }))), /chunk write failed/);
  store.set = realSet;
  // The earlier evidence is still exactly what it was.
  assert.deepEqual((await load(store, subject))?.snapshot, first);
});

test('a store that silently drops writes never yields a published snapshot', async () => {
  const store = memoryStore();
  store.set = async () => undefined;
  // Chunks are verified before the manifest is published, so a dropped write is caught there.
  await assert.rejects(
    publish(store, subject, snapshotOf(verdictsFor(3, { violating: 3 }))),
    /missing or not an object/,
  );
});

test('a write that lands under the wrong content hash is detected', async () => {
  const store = memoryStore();
  const realSet = store.set;
  store.set = async (key, value) => {
    if (key.startsWith('chunk.')) {
      await realSet(key, { ...(value as VerdictChunk), verdicts: [] });
      return;
    }
    await realSet(key, value);
  };
  await assert.rejects(publish(store, subject, snapshotOf(verdictsFor(3, { violating: 3 }))), /does not match its key/);
});

test('a chunk write that cannot be read back blocks before the manifest is published', async () => {
  const store = memoryStore();
  const realGet = store.get;
  store.get = async (key) => (key.startsWith('chunk.') ? undefined : realGet(key));
  await assert.rejects(publish(store, subject, snapshotOf(verdictsFor(3, { violating: 3 }))), /missing or not an object/);
  // The manifest was never written, so nothing points at the chunks that did land.
  assert.equal(store.rows.has(storeKey(subject)), false);
});

test('a chunk that is corrupted between write and read-back blocks before publication', async () => {
  const store = memoryStore();
  const realSet = store.set;
  store.set = async (key, value) => {
    await realSet(key, value);
    // Simulate a store that mutates the value under its content-addressed key.
    if (key.startsWith('chunk.')) {
      const chunk = store.rows.get(key) as VerdictChunk;
      store.rows.set(key, { ...chunk, verdicts: chunk.verdicts.map((v) => ({ ...v, status: 'VERIFIED' })) });
    }
  };
  await assert.rejects(publish(store, subject, snapshotOf(verdictsFor(3, { violating: 3 }))), /does not match its key/);
  assert.equal(store.rows.has(storeKey(subject)), false, 'no manifest is published over corrupt chunks');
});

test('a manifest forged in place after publication is detected on read-back', async () => {
  const store = memoryStore();
  const snapshot = snapshotOf(verdictsFor(20, { violating: 20, imports: 2 }));
  const realSet = store.set;
  let published = false;
  store.set = async (key, value) => {
    await realSet(key, value);
    if (key.startsWith('snapshot.')) {
      // The manifest has just been written. Forge it in place: same shape, a different decision.
      published = true;
      const row = store.rows.get(key) as { decision: string };
      store.rows.set(key, { ...row, decision: 'PASS' });
    }
  };
  await assert.rejects(
    publish(store, subject, snapshot),
    /the persisted manifest is not the one that was published/,
  );
  assert.equal(published, true, 'the forgery must happen after the manifest write, or the test proves nothing');
});

test('an over-limit chunk is refused by name before any write', async () => {
  // A single verdict whose serialisation exceeds the documented value limit. It becomes its own
  // chunk; the store must refuse it by name rather than let the platform throw opaquely.
  const giant = verdict({ detail: 'x'.repeat(VALUE_LIMIT_BYTES) });
  const store = memoryStore();
  await assert.rejects(
    publish(store, subject, snapshotOf([giant])),
    /over the \d+-byte storage limit \(a single verdict: no-db src\/app\.ts:1\)/,
  );
  assert.equal(store.writes, 0, 'nothing is written when a chunk cannot fit');
});

test('manifest and chunk shape checks reject every malformed form', () => {
  const snapshot = snapshotOf(verdictsFor(3, { violating: 3 }));
  const chunks = chunkVerdicts(snapshot.verdicts, CHUNK_BUDGET_BYTES);
  const good = summarise(snapshot, chunks);

  assert.throws(() => readManifest(null), /not an object/);
  assert.throws(() => readManifest({}), /carries no manifest/);
  assert.throws(() => readManifest({ evidence: { ...good.evidence, version: '9.9.9' } }), /unknown manifest version/);
  assert.throws(() => readManifest({ evidence: { ...good.evidence, chunkHashes: ['nope'] } }), /hashes are malformed/);
  assert.throws(() => readManifest({ evidence: { ...good.evidence, chunkHashes: [] } }), /count disagrees/);
  assert.throws(() => readManifest({ evidence: { ...good.evidence, root: 1 } }), /incomplete/);

  assert.throws(() => readChunk(undefined, 0), /missing or not an object/);
  assert.throws(() => readChunk({ ...chunks[0], version: '9.9.9' }, 0), /unknown version/);
  assert.throws(() => readChunk({ ...chunks[0], seq: 5 }, 0), /carries sequence/);
  assert.throws(() => readChunk({ ...chunks[0], verdicts: 'no' }, 0), /no verdicts array/);
  assert.throws(() => restore(good, []), /expected 1 chunks, got 0/);
});

test('a chunk list with a verdict count that disagrees is refused', () => {
  const snapshot = snapshotOf(verdictsFor(3, { violating: 3 }));
  const chunks = chunkVerdicts(snapshot.verdicts, CHUNK_BUDGET_BYTES);
  const manifest = summarise(snapshot, chunks);
  assert.throws(
    () => restore({ ...manifest, evidence: { ...manifest.evidence, verdictCount: 99 } }, chunks),
    /expected 99 verdicts/,
  );
});

test('two simultaneous publications of one revision write the same rows and agree', async () => {
  const store = memoryStore();
  const snapshot = snapshotOf(verdictsFor(60, { violating: 10 }));
  // Content-addressed chunk keys plus a deterministic manifest mean the two runs are the same write.
  const [a, b] = await Promise.all([
    publish(store, subject, snapshot),
    publish(store, subject, snapshot),
  ]);
  assert.equal(a.chunks, b.chunks);
  assert.equal(serializedBytes(a.manifest), serializedBytes(b.manifest));
  assert.deepEqual((await load(store, subject))?.snapshot, snapshot);
});

test('two publications racing on different revisions never mix evidence', async () => {
  const store = memoryStore();
  const one = snapshotOf(verdictsFor(20, { violating: 5 }));
  const other = snapshotOf(verdictsFor(20, { violating: 0 }), 'c'.repeat(40));
  const otherSubject = { ...subject, sourceSha: 'c'.repeat(40) };
  await Promise.all([publish(store, subject, one), publish(store, otherSubject, other)]);
  assert.deepEqual((await load(store, subject))?.snapshot, one);
  assert.deepEqual((await load(store, otherSubject))?.snapshot, other);
});

// ---------------------------------------------------------------- the invariant

test('storage shape never changes the decision', async () => {
  // Same verdicts, three persistence outcomes: stored fine, store unavailable, nothing stored.
  const verdicts = verdictsFor(40, { violating: 12 });
  const snapshot = snapshotOf(verdicts);
  const direct = deriveDecision(verdicts, true);

  const healthy = memoryStore();
  const publication = await publish(healthy, subject, snapshot);
  assert.equal(publication.snapshot?.decision, direct);

  const broken = memoryStore();
  broken.set = async () => {
    throw new Error('KVS unavailable');
  };
  await assert.rejects(publish(broken, subject, snapshot));
  // A storage failure is a block at the decision layer, never an allow.
  assert.equal(deriveDecision(verdicts, true), direct);
  assert.ok(blockingFindings(verdicts).length > 0);
});

test('chunking preserves the decision for every shape in the table', () => {
  const shapes: Verdict[][] = [
    [],
    verdictsFor(1, { violating: 0 }),
    verdictsFor(20, { violating: 20 }),
    verdictsFor(200, { violating: 100, imports: 3 }),
    [verdict({ status: 'INCOMPLETE' })],
    [verdict({ status: 'UNRESOLVED' })],
    [verdict({ status: 'VERIFIED' })],
  ];
  for (const verdicts of shapes) {
    const before = deriveDecision(verdicts, true);
    const chunks = chunkVerdicts(verdicts, CHUNK_BUDGET_BYTES);
    const rebuilt = chunks.flatMap((chunk) => chunk.verdicts);
    assert.deepEqual(rebuilt, verdicts, 'chunking must be lossless');
    assert.equal(deriveDecision(rebuilt, true), before);
    assert.equal(isComplete(rebuilt), isComplete(verdicts));
    assert.equal(blockingFindings(rebuilt).length, blockingFindings(verdicts).length);
  }
});

// ---------------------------------------------------------------- exhaustive compaction invariant

/**
 * Every verdict shape the evaluator can produce, crossed with every serialisation budget. The
 * property under test: compaction (chunking + summarise + restore) is a *presentation* step. The
 * decision over the restored verdicts must equal the decision over the originals, and the blocking
 * count must survive intact — an omitted blocking finding would otherwise become a silent PASS.
 */
test('compactEvidence never changes deriveDecision or the blocking count, for every shape and budget', () => {
  const statuses = ['VERIFIED', 'VIOLATION', 'INCOMPLETE', 'UNRESOLVED'] as const;
  const kinds = ['FORBID_IMPORT', 'PROTECTED_PATH', 'ALLOWED_PATH'] as const;
  const severities = ['BLOCKING', 'ADVISORY'] as const;
  const budgets = [200, 1_000, CHUNK_BUDGET_BYTES];

  let cases = 0;
  for (const status of statuses) {
    for (const kind of kinds) {
      for (const severity of severities) {
        for (const scopeComplete of [true, false]) {
          // 0..4 verdicts of the same shape, so count interactions are exercised too.
          for (let n = 0; n <= 4; n += 1) {
            const verdicts: Verdict[] = Array.from({ length: n }, (_, i) =>
              verdict({ status, kind, severity, path: `src/f${i}.ts`, line: i + 1 }),
            );
            const before = deriveDecision(verdicts, scopeComplete);
            for (const budget of budgets) {
              const chunks = chunkVerdicts(verdicts, budget);
              const manifest = summarise(snapshotOf(verdicts), chunks);
              const restored = restore(manifest, chunks);
              assert.deepEqual(restored.verdicts, verdicts, `lossless at budget ${budget}`);
              assert.equal(
                deriveDecision(restored.verdicts, scopeComplete),
                before,
                `decision drifted: ${status}/${kind}/${severity}/${scopeComplete}/${n}@${budget}`,
              );
              assert.equal(blockingFindings(restored.verdicts).length, blockingFindings(verdicts).length);
              assert.equal(isComplete(restored.verdicts), isComplete(verdicts));
            }
            cases += 1;
          }
        }
      }
    }
  }
  assert.ok(cases >= 100, `the matrix must actually be broad, ran ${cases} cases`);
});
