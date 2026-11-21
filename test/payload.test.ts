import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateCheckEvent } from '../src/forge/payload.ts';

const base = {
  workspace: { uuid: '{ws}' },
  repository: { uuid: '{repo}' },
  pullrequest: { id: 7 },
  trigger: { type: 'on-merge' },
};

function valid(overrides: Record<string, unknown> = {}) {
  const result = validateCheckEvent({ ...base, ...overrides });
  assert.equal(result.ok, true, result.ok ? '' : result.problem);
  return result.ok ? result.value : assert.fail('unreachable');
}

test('accepts a minimal documented payload', () => {
  const value = valid();
  assert.equal(value.pullRequestId, 7);
  assert.equal(value.declaredTrigger, 'on-merge');
  assert.equal(value.triggerRecognised, true);
  assert.equal(value.mergeAttempt, false);
  assert.equal(value.disagreement, false);
});

test('the documented on-merge example (type says on-code-pushed, mergeProperties present) is flagged, not rejected', () => {
  // This is Atlassian's own example payload, verbatim in shape. Rejecting it would block every merge.
  const value = valid({
    trigger: { type: 'on-code-pushed' },
    mergeProperties: { commitMessage: 'm', commitMessageTruncated: false, mergeStrategy: 'squash', closeSourceBranch: true },
  });
  assert.equal(value.mergeAttempt, true);
  assert.equal(value.disagreement, true);
});

test('mergeProperties alone marks a merge attempt when the type is unrecognised', () => {
  const value = valid({ trigger: { type: 'something-new' }, mergeProperties: {} });
  assert.equal(value.triggerRecognised, false);
  assert.equal(value.disagreement, true);
});

test('rejects everything needed to address a resource', () => {
  const cases: Array<[string, unknown]> = [
    ['null payload', null],
    ['string payload', 'nope'],
    ['empty workspace uuid', { ...base, workspace: { uuid: '' } }],
    ['missing repository', { ...base, repository: {} }],
    ['missing workspace', { ...base, workspace: undefined }],
    ['non-object trigger', { ...base, trigger: 'on-merge' }],
    ['empty trigger type', { ...base, trigger: { type: '' } }],
  ];
  for (const [label, payload] of cases) {
    const result = validateCheckEvent(payload);
    assert.equal(result.ok, false, `${label} should be rejected`);
  }
});

test('rejects pull request ids that are not positive integers', () => {
  for (const id of [0, -1, 1.5, '7', null, undefined, Number.NaN]) {
    const result = validateCheckEvent({ ...base, pullrequest: { id } });
    assert.equal(result.ok, false, `id ${String(id)} should be rejected`);
  }
});
