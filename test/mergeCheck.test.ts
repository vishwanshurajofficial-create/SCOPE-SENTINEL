import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handler, check, INVALID_PAYLOAD_MESSAGE } from '../src/forge/mergeCheck.ts';

// Well-formed payloads that pass validation reach the network client, which fails closed on a non-ok
// response. No Forge runtime, no network: every one of these must still return a block, never throw.
const valid = {
  workspace: { uuid: '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}' },
  repository: { uuid: '{15a31549-1cff-45dc-9d0d-310114c5038b}' },
  pullrequest: { id: 123 },
  trigger: { type: 'on-code-pushed' },
};

test('handler returns exactly the two documented response fields', async () => {
  const result = await handler(valid);
  assert.deepEqual(Object.keys(result).sort(), ['message', 'success']);
});

test('handler blocks when the payload is valid but the facts cannot be fetched', async () => {
  // Outside Forge the request throws; the handler must convert that into a block, not an exception.
  const result = await handler(valid);
  assert.equal(result.success, false);
  assert.equal(typeof result.message, 'string');
  assert.ok((result.message ?? '').length > 0);
});

test('a malformed payload blocks with the designed message and makes no request', async () => {
  const bom = { trigger: { type: 'on-merge' } };
  const result = await handler(bom);
  assert.deepEqual(result, { success: false, message: INVALID_PAYLOAD_MESSAGE });
});

test('on-merge with mergeProperties still blocks in M4', async () => {
  const result = await handler({
    ...valid,
    trigger: { type: 'on-merge' },
    mergeProperties: {
      commitMessage: 'x',
      commitMessageTruncated: false,
      mergeStrategy: 'merge_commit',
      closeSourceBranch: true,
    },
  });
  assert.equal(result.success, false);
});

test('handler survives a payload that cannot be serialised (circular)', async () => {
  const circular: Record<string, unknown> = { ...valid };
  circular.self = circular;
  const result = await handler(circular);
  assert.deepEqual(Object.keys(result).sort(), ['message', 'success']);
  assert.equal(result.success, false);
});

test('handler survives null and array payloads', async () => {
  for (const bad of [null, undefined, 42, 'payload', []]) {
    const result = await handler(bad);
    assert.equal(result.success, false);
  }
});

test('the production path blocks outside Forge, where no live read can succeed', async () => {
  // The shipped adapter reads real Atlassian records, but `@forge/api` has no runtime here, so every
  // read throws and the check must turn that into a block rather than an exception or a pass. If
  // this ever returns success outside Forge, a failed read has become a silent allow.
  const result = await check(valid);
  assert.equal(result.success, false);
  assert.equal(result.findings, null);
});
