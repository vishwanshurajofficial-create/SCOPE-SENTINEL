/**
 * Whole-path timing, measured locally with fixtures. Not a Forge measurement.
 *
 * The Bitbucket transport is a fixture, so "network" here is fixture overhead, not API latency.
 * That separation is the point: parser time is a property of this code, network time is not, and
 * conflating them is how a 90 ms parse became a claim about an invocation's wall clock.
 *
 * Run: node scripts/bench-pipeline.mjs [files]
 */
import { performance } from 'node:perf_hooks';
import { validateCheckEvent } from '../src/forge/payload.ts';
import { fetchFacts } from '../src/forge/bitbucket.ts';
import { check } from '../src/forge/mergeCheck.ts';
import { analyze } from '../src/core/pipeline.ts';
import { compile } from '../src/core/policy/compile.ts';
import { buildSnapshot, verifySnapshot } from '../src/core/evidence/snapshot.ts';

const WORKSPACE = '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}';
const REPOSITORY = '{15a31549-1cff-45dc-9d0d-310114c5038b}';
const SOURCE = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);

const fileCount = Number(process.argv[2] ?? 20);

/** A realistic-ish source file: 40 imports, ~120 lines of filler. */
function sourceFile(index) {
  const imports = Array.from({ length: 40 }, (_, i) => `import { v${i} } from './mod-${index}-${i}';`).join('\n');
  const body = Array.from({ length: 80 }, (_, i) => `export const f${i} = (x) => x * ${i} + v0;`).join('\n');
  return `${imports}\n${body}\n`;
}

const files = Array.from({ length: fileCount }, (_, i) => ({ path: `src/f${i}.ts`, text: sourceFile(i) }));
const bytes = files.reduce((sum, file) => sum + file.text.length, 0);

const record = {
  contractId: 'ADR-1',
  source: { pageId: 'p-1', version: 3 },
  approval: { approvedBy: 'acct-1', approvedAt: '2026-11-01T00:00:00Z', transitionId: 't-1' },
  rules: [
    { kind: 'FORBID_IMPORT', id: 'no-db', severity: 'BLOCKING', from: 'src/**', module: '@acme/db' },
    { kind: 'PROTECTED_PATH', id: 'protect-billing', severity: 'BLOCKING', path: 'src/billing/**' },
    { kind: 'DEPENDENCY_RESTRICTION', id: 'lodash-scope', severity: 'BLOCKING', package: 'lodash', allowedInto: ['src/legacy/**'] },
  ],
};

const contract = {
  issueKey: 'GOV-1',
  version: 1,
  authorizedPaths: ['src/**'],
  protectedPaths: [],
  approvedCategories: ['feature'],
  requiredApprovers: ['acct-1'],
  expiresAt: '2027-01-01T00:00:00Z',
  state: 'ACTIVE',
  authorizedBy: { accountId: 'acct-1', at: '2026-11-01T00:00:00Z', transitionId: 't-1' },
};

const json = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: '',
  headers: new Headers(),
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  arrayBuffer: async () => new ArrayBuffer(0),
});

const byPath = new Map(files.map((file) => [`/src/${SOURCE}/${file.path}`, file.text]));
const fixtureTransport = async (route) => {
  const url = route.value;
  if (url.endsWith('/pullrequests/42')) {
    return json({
      source: { commit: { hash: SOURCE } },
      destination: { commit: { hash: TARGET }, repository: { full_name: 'acme/shop' } },
      participants: [],
    });
  }
  if (url.includes('/diffstat/')) {
    return json({
      values: files.map((file) => ({ status: 'modified', new: { path: file.path } })),
    });
  }
  const text = byPath.get(url.slice(url.indexOf('/2.0/repositories') + '/2.0/repositories'.length));
  const key = [...byPath.keys()].find((path) => url.endsWith(path));
  if (key) return json(text ?? byPath.get(key));
  return json({ error: 'not found' }, 404);
};

const memoryStore = () => {
  const rows = new Map();
  return {
    rows,
    async get(key) {
      return rows.get(key);
    },
    async set(key, value) {
      rows.set(key, JSON.parse(JSON.stringify(value)));
    },
  };
};

const time = async (label, fn) => {
  const started = performance.now();
  const value = await fn();
  return { label, ms: performance.now() - started, value };
};

const payload = {
  workspace: { uuid: WORKSPACE },
  repository: { uuid: REPOSITORY },
  pullrequest: { id: 42 },
  trigger: { type: 'on-code-merge' },
};

const rows = [];
rows.push(await time('payload validation', () => validateCheckEvent(payload)));
rows.push(await time('facts (fixture transport)', () => fetchFacts({ workspaceUuid: WORKSPACE, repositoryUuid: REPOSITORY, pullRequestId: 42 }, fixtureTransport)));
rows.push(await time('policy compile (3 rules)', () => compile(record)));

const policies = [compile(record)];
rows.push(await time('analyze (parse + evaluate)', () => analyze({
  pr: { id: 42, repoFullName: 'acme/shop', workspace: WORKSPACE },
  sourceSha: SOURCE,
  targetSha: TARGET,
  changed: files.map((file) => ({ path: file.path, change: 'modified' })),
  sources: files,
  policies,
  contract,
  contractBlocker: null,
  trigger: { event: 'push', eventId: 'e' },
  now: new Date('2026-11-20T12:00:00Z'),
})));
const analysis = rows[rows.length - 1].value;
rows.push(await time('snapshot verify', () => verifySnapshot(analysis.snapshot)));
rows.push(await time('buildSnapshot (redundant rebuild)', () => buildSnapshot({ ...analysis.snapshot })));

const store = memoryStore();
rows.push(await time('full check() (fixture transport)', () => check(payload, {
  facts: (address) => fetchFacts(address, fixtureTransport),
  policies: { load: async () => ({ records: [record], contract, contractBlocker: null }) },
  store,
  now: () => new Date('2026-11-20T12:00:00Z'),
})));

// Storage on its own, so persistence cost is visible without the analysis around it.
const { publish, load, CHUNK_BUDGET_BYTES } = await import('../src/forge/snapshotStore.ts');
const { chunkVerdicts } = await import('../src/core/evidence/manifest.ts');
const storeRows = memoryStore();
const published = await time('publish (chunks + manifest)', () => publish(storeRows, {
  pr: { id: 42, repoFullName: REPOSITORY, workspace: WORKSPACE },
  sourceSha: SOURCE,
}, analysis.snapshot));
rows.push(published);
rows.push(await time('load + verify chunks', () => load(storeRows, {
  pr: { id: 42, repoFullName: REPOSITORY, workspace: WORKSPACE },
  sourceSha: SOURCE,
})));

const facts = rows[1].value;
console.log(`fixture: ${fileCount} files, ${bytes} bytes of source\n`);
for (const row of rows) console.log(`${row.label.padEnd(36)} ${row.ms.toFixed(1).padStart(8)} ms`);
console.log(`\nrequests issued                 ${String(facts.requests).padStart(8)}`);
console.log(`source bytes read               ${String(bytes).padStart(8)}`);
console.log(`parse-only (analyze.parseMs)    ${String(analysis.parseMs).padStart(8)} ms`);
console.log(`decision                        ${String(analysis.snapshot.decision).padStart(8)}`);
const pub = published.value;
console.log(`\nevidence chunks                 ${String(pub.chunks).padStart(8)}`);
console.log(`evidence bytes                  ${String(pub.bytes).padStart(8)}`);
console.log(`kvs writes                      ${String(pub.writes).padStart(8)}`);
console.log(`kvs reads                       ${String(pub.reads).padStart(8)}`);
console.log(`chunk budget                    ${String(CHUNK_BUDGET_BYTES).padStart(8)} bytes`);
console.log('\nNote: the transport and the store are fixtures. None of the above is Bitbucket, KVS or Forge latency.');
