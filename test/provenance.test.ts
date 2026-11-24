/**
 * Approval provenance: a claimed approval against the Jira changelog.
 *
 * FIXTURES. No Jira is contacted. What is pinned is the law the enforcement path depends on: an
 * approval is proven only by a move into the approved status, by the named account, at the named
 * instant — and a changelog id is refused as the wrong kind of identifier rather than accepted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transitionBlocker, type StatusChange } from '../src/core/contract/provenance.ts';

const APPROVER = '5b10ac8d82e05b22cc7d4ef5';
const BITBUCKET_UUID = '{8f3d2a7e-1b4c-4d5e-9f60-7a8b9c0d1e2f}';
const AT = '2026-11-01T09:15:00.000+0000';
const APPROVED = 'Approved';

const change = (overrides: Partial<StatusChange> = {}): StatusChange => ({
  accountId: APPROVER,
  at: AT,
  toStatus: APPROVED,
  ...overrides,
});

const claim = (overrides: Record<string, string> = {}) => ({
  accountId: APPROVER,
  transitionId: '31',
  at: AT,
  ...overrides,
});

/** `31` is the workflow transition id in these fixtures; `10101` is the changelog entry that recorded it. */
const ids = (...entries: string[]) => new Set(entries);

test('a claim the changelog proves is accepted', () => {
  assert.equal(transitionBlocker(claim(), [change()], ids('10101'), APPROVED), null);
});

test('a Jira-style +0000 offset and the same instant as Z are the same instant', () => {
  // The changelog says +0000; a contract author may well write Z. Same moment, so it is proven.
  assert.equal(transitionBlocker(claim({ at: '2026-11-01T09:15:00.000Z' }), [change()], ids('10101'), APPROVED), null);
});

test('a changelog history id is refused as a transition id, even though it names a real entry', () => {
  // THE confusion the brief names. The id exists, the account matches, the instant matches, the
  // status matches — and it is still refused, because the two identifiers are different namespaces.
  const blocker = transitionBlocker(claim({ transitionId: '10101' }), [change()], ids('10101'), APPROVED);
  assert.match(blocker ?? '', /changelog history id, not a workflow transition id/);
});

test('the claimed transition id is not itself checkable, so the effect is what decides', () => {
  // The changelog never carries a workflow transition id, so `99` cannot be matched against it. It is
  // a label: a bogus one cannot authorise anything on its own, and a correct one adds nothing to the
  // effect that is verified. Pinned so nobody "fixes" this by trusting the id.
  assert.equal(transitionBlocker(claim({ transitionId: '99' }), [change()], ids('10101'), APPROVED), null);
  // ...and it cannot rescue a claim the effect does not support.
  assert.match(transitionBlocker(claim({ transitionId: '99' }), [change({ toStatus: 'Rejected' })], ids('10101'), APPROVED) ?? '', /moved the issue to the approved status/);
});

test('a status change by a different account does not authorise the claimant', () => {
  const blocker = transitionBlocker(claim(), [change({ accountId: 'someone-else' })], ids('10101'), APPROVED);
  assert.match(blocker ?? '', /no status change by/);
});

test('a move to a different status is not an approval — including a rejection', () => {
  // The previous version checked only that *a* status changed, so a transition to "Rejected" by the
  // right person authorised a merge. That is the defect this pins.
  const blocker = transitionBlocker(claim(), [change({ toStatus: 'Rejected' })], ids('10101'), APPROVED);
  assert.match(blocker ?? '', /moved the issue to the approved status/);
  assert.match(blocker ?? '', /"Approved"/);
});

test('an entry that changed status without saying to which is refused, not assumed', () => {
  const blocker = transitionBlocker(claim(), [change({ toStatus: '' })], ids('10101'), APPROVED);
  assert.match(blocker ?? '', /moved the issue to the approved status/);
});

test('an authorisation time that disagrees with the transition is refused', () => {
  const blocker = transitionBlocker(claim({ at: '2026-11-02T09:15:00.000+0000' }), [change()], ids('10101'), APPROVED);
  assert.match(blocker ?? '', /time does not match/);
});

test('an unparseable claimed time is refused, not compared as NaN', () => {
  // NaN !== NaN, so a naive comparison would pass. The code rejects unparseable inputs explicitly.
  assert.match(transitionBlocker(claim({ at: 'yesterday' }), [change()], ids('10101'), APPROVED) ?? '', /time does not match/);
});

test('a Bitbucket participant UUID is never accepted as a Jira account id', () => {
  // The specific substitution the brief forbids. Even a changelog that (impossibly) carried the same
  // string would not make it a Jira identity, so it is refused before the lookup.
  const blocker = transitionBlocker(
    claim({ accountId: BITBUCKET_UUID }),
    [change({ accountId: BITBUCKET_UUID })],
    ids('10101'),
    APPROVED,
  );
  assert.match(blocker ?? '', /Bitbucket participant id, not a Jira account id/);
});

test('an empty approver account is refused', () => {
  assert.match(transitionBlocker(claim({ accountId: '' }), [change()], ids('10101'), APPROVED) ?? '', /names no approver/);
});

test('an empty transition id is refused', () => {
  assert.match(transitionBlocker(claim({ transitionId: '' }), [change()], ids('10101'), APPROVED) ?? '', /names no transition/);
});

test('no approved status configured proves nothing, rather than proving any status', () => {
  assert.match(transitionBlocker(claim(), [change()], ids('10101'), '') ?? '', /no approved status is configured/);
});

test('no changelog at all proves nothing', () => {
  assert.match(transitionBlocker(claim(), [], ids(), APPROVED) ?? '', /no status change by/);
});

test('one disqualifying entry does not veto a later qualifying one', () => {
  // The same account rejected the issue earlier and approved it later: the approval is proven.
  const history = [change({ toStatus: 'Rejected', at: '2026-10-01T00:00:00.000+0000' }), change()];
  assert.equal(transitionBlocker(claim(), history, ids('10001', '10101'), APPROVED), null);
});
