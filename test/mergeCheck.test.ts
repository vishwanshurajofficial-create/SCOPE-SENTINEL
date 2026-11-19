import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, handler, M0_MESSAGE } from '../src/forge/mergeCheck.ts';
import type { PRCheckEvent } from '../src/forge/mergeCheck.ts';

const event: PRCheckEvent = {
  workspace: { uuid: '{cc8e193d-7603-4dfd-8771-fcc8960aa0fb}' },
  repository: { uuid: '{15a31549-1cff-45dc-9d0d-310114c5038b}' },
  pullrequest: { id: 123 },
  trigger: { type: 'on-code-pushed' },
};

test('decide always blocks in M0', () => {
  assert.deepEqual(decide(event), { success: false, message: M0_MESSAGE });
});

test('handler returns exactly the two documented response fields', async () => {
  const result = await handler(event);
  assert.deepEqual(Object.keys(result).sort(), ['message', 'success']);
  assert.equal(result.success, false);
});

test('handler returns a non-empty message (Bitbucket renders this to the user)', async () => {
  const result = await handler(event);
  assert.equal(typeof result.message, 'string');
  assert.ok((result.message ?? '').length > 0);
});

test('handler survives a malformed payload without throwing', async () => {
  const bom = { trigger: { type: 'on-merge' } } as unknown as PRCheckEvent;
  const result = await handler(bom);
  assert.equal(result.success, false);
});

test('handler survives a payload that cannot be serialised (circular)', async () => {
  // The log line sits inside the try; JSON.stringify throws on this shape.
  const circular: Record<string, unknown> = { trigger: { type: 'on-code-pushed' } };
  circular.self = circular;
  const result = await handler(circular as unknown as PRCheckEvent);
  assert.deepEqual(Object.keys(result).sort(), ['message', 'success']);
  assert.equal(result.success, false);
});

test('on-merge trigger also blocks', async () => {
  const result = await handler({
    ...event,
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
