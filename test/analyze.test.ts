import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSource } from '../src/core/analyze/imports.ts';
import {
  contractBlocker,
  validateChangeContract,
  type JiraChangeContract,
} from '../src/core/contract/changeContract.ts';
import { checkScope, scopeIsComplete, scopeViolations } from '../src/core/contract/scope.ts';

const specifiers = (text: string) => analyzeSource('a.ts', text).imports?.map((i) => i.specifier);

test('static imports, re-exports, require and literal dynamic import are all found', () => {
  const text = [
    "import a from './a';",
    "import { b } from '@acme/db';",
    "export * from './barrel';",
    "export { c } from './c';",
    "const d = require('./d');",
    "const e = await import('./e');",
    "import './side-effect';",
  ].join('\n');
  assert.deepEqual(specifiers(text), ['./a', '@acme/db', './barrel', './c', './d', './e', './side-effect']);
});

test('a string in a comment or a string literal is not an import', () => {
  const text = ["// import x from '@acme/db'", "const s = \"import y from '@acme/db'\";"].join('\n');
  assert.deepEqual(specifiers(text), []);
});

test('AC2.3 computed specifiers make the import set unknown, never empty', () => {
  for (const text of ['const m = await import(`./${x}`);', 'const m = require(path);', 'const m = await import(name);']) {
    const analysis = analyzeSource('a.ts', text);
    assert.equal(analysis.imports, null, `must not report an empty import list for: ${text}`);
    assert.equal(analysis.unresolved.length, 1);
    assert.ok(analysis.unresolved[0]!.line >= 1);
  }
});

test('a parse error makes the import set unknown and is reported with a line', () => {
  const analysis = analyzeSource('a.ts', "import x from './ok';\nconst = ;");
  assert.equal(analysis.imports, null, 'a file that does not parse must not claim "imports nothing"');
  assert.ok(analysis.parseErrors.length >= 1);
  assert.equal(analysis.parseErrors[0]!.line, 2);
});

test('aliased and namespace imports resolve to the module specifier', () => {
  assert.deepEqual(specifiers("import { a as b } from './x';"), ['./x']);
  assert.deepEqual(specifiers("import * as ns from './x';"), ['./x']);
});

test('import lines are 1-based and correct', () => {
  const analysis = analyzeSource('a.ts', "\n\nimport x from './late';");
  assert.equal(analysis.imports?.[0]?.line, 3);
});

const baseContract: JiraChangeContract = {
  issueKey: 'ABC-1',
  version: 2,
  authorizedPaths: ['src/app/**'],
  protectedPaths: ['src/app/secrets/**'],
  approvedCategories: ['feature'],
  requiredApprovers: ['acct-1'],
  expiresAt: '2026-12-31T00:00:00Z',
  state: 'ACTIVE',
  authorizedBy: { accountId: 'acct-1', at: '2026-11-01T00:00:00Z', transitionId: 't-9', status: 'Approved', approvalContractVersion: 2 },
};
const now = new Date('2026-11-19T00:00:00Z');

test('AC2.1 an unauthorised path is a violation', () => {
  const findings = checkScope({
    contract: baseContract,
    contractBlocker: null,
    changedPaths: [{ path: 'src/app/a.ts', change: 'modified' }, { path: 'scripts/deploy.sh', change: 'added' }],
  });
  assert.deepEqual(scopeViolations(findings).map((f) => f.path), ['scripts/deploy.sh']);
});

test('AC2.2 an authorised-only PR has no violations and is complete', () => {
  const findings = checkScope({
    contract: baseContract,
    contractBlocker: null,
    changedPaths: [
      { path: 'src/app/a.ts', change: 'modified' },
      { path: 'src/app/b/c.ts', change: 'added' },
    ],
  });
  assert.equal(scopeViolations(findings).length, 0);
  assert.equal(scopeIsComplete(findings), true);
});

test('protection outranks authorization (a protected path is a violation even when authorised)', () => {
  const findings = checkScope({
    contract: baseContract,
    contractBlocker: null,
    changedPaths: [{ path: 'src/app/secrets/key.ts', change: 'modified' }],
  });
  assert.equal(findings[0]?.status, 'VIOLATION');
  assert.match(findings[0]?.detail ?? '', /protected/);
});

test('no usable contract is INCOMPLETE, not a violation and not a pass', () => {
  const findings = checkScope({
    contract: null,
    contractBlocker: 'change contract expired',
    changedPaths: [{ path: 'src/app/a.ts', change: 'modified' }],
  });
  assert.equal(findings[0]?.status, 'INCOMPLETE');
  assert.equal(scopeIsComplete(findings), false, 'incomplete must block at the decision layer');
  assert.equal(scopeViolations(findings).length, 0);
});

test('expiry, revocation and a bad state each block the contract', () => {
  assert.equal(contractBlocker(baseContract, now), null);
  assert.match(contractBlocker({ ...baseContract, expiresAt: '2026-01-01T00:00:00Z' }, now) ?? '', /expired/);
  assert.match(contractBlocker({ ...baseContract, state: 'REVOKED' }, now) ?? '', /REVOKED/);
  assert.match(contractBlocker({ ...baseContract, expiresAt: 'not-a-date' }, now) ?? '', /unparseable/);
});

test('a change contract without an attributable transition is rejected', () => {
  const { transitionId: _drop, ...noTransition } = baseContract.authorizedBy;
  assert.throws(
    () => validateChangeContract({ ...baseContract, authorizedBy: noTransition }),
    /a comment is not an authorization/,
  );
});

test('expiresAt is mandatory on a change contract', () => {
  const { expiresAt: _drop, ...noExpiry } = baseContract;
  assert.throws(() => validateChangeContract(noExpiry), /expiresAt is mandatory/);
});

test('a valid change contract round-trips through validation', () => {
  assert.deepEqual(validateChangeContract(JSON.parse(JSON.stringify(baseContract))), baseContract);
});

test('unknown change categories are rejected', () => {
  assert.throws(
    () => validateChangeContract({ ...baseContract, approvedCategories: ['refactor', 'whatever'] }),
    /unknown category/,
  );
});

test('a contract with nothing protected is valid; an empty authorizedPaths is not', () => {
  assert.deepEqual(validateChangeContract({ ...baseContract, protectedPaths: [] }).protectedPaths, []);
  assert.throws(
    () => validateChangeContract({ ...baseContract, authorizedPaths: [] }),
    /non-empty array/,
    'a contract that authorises nothing must be a mistake, not a silent blanket denial',
  );
});

test('every rejection in the contract trust boundary is exercised', () => {
  const bad = [
    [{ ...baseContract, issueKey: '' }, /issueKey is required/],
    [{ ...baseContract, version: 0 }, /positive integer/],
    [{ ...baseContract, state: 'MAYBE' }, /ACTIVE, EXPIRED or REVOKED/],
    [{ ...baseContract, approvedCategories: [] }, /non-empty array/],
    [{ ...baseContract, requiredApprovers: [''] }, /non-empty string/],
    [{ ...baseContract, authorizedPaths: ['bad['] }, /unclosed/],
    [{ ...baseContract, authorizedBy: null }, /authorizedBy is required/],
    [{ ...baseContract, authorizedBy: { accountId: '', transitionId: 't', at: 'x' } }, /accountId is required/],
    [{ ...baseContract, authorizedBy: { accountId: 'a', transitionId: 't', at: 'nope' } }, /ISO 8601/],
    [{ ...baseContract, authorizedBy: { accountId: 'a', transitionId: 't', at: '2026-11-01T00:00:00Z' } }, /status is required/],
    [{ ...baseContract, expiresAt: 42 }, /ISO 8601/],
  ] as const;
  for (const [input, expected] of bad) {
    assert.throws(() => validateChangeContract(input), expected, `should reject ${JSON.stringify(input).slice(0, 60)}`);
  }
});
