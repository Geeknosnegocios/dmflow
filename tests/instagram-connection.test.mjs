import assert from 'node:assert/strict';
import test from 'node:test';
import { persistInactiveConnection, selectOwnedAccount, canSendFollowup, instagramRedirectUri } from '../lib/instagram-connection.ts';

const identity = { id: 'scoped-id', username: 'andrey.geek', account_type: 'BUSINESS' };
function fixture(existing = null) {
  const state = { rows: [], writes: 0 };
  return { state, repo: {
    async findByInstagramId() { return existing; },
    async insert(row) { state.writes++; state.rows.push(row); return { id: 'new-account' }; },
    async update(id, owner, row) { state.writes++; state.rows.push({ id, owner_user_id: owner, ...row }); return { id }; },
  } };
}
const input = { userId: 'owner', identity, appId: 'test-app', appSecret: 'fixture-secret', accessToken: 'fixture-token', expiresAt: '2027-01-29T00:00:00Z', verifyToken: 'fixture-verify', expectedUsername: 'andrey.geek' };

test('new connection is inactive and writes no rules or subscription', async () => {
  const { state, repo } = fixture();
  assert.equal(await persistInactiveConnection(repo, input), 'new-account');
  assert.equal(state.rows[0].active, false);
  assert.equal(state.rows[0].owner_user_id, 'owner');
  assert.equal(state.rows[0].ig_business_id, 'scoped-id');
  assert.equal(state.writes, 1);
});
test('reconnection cannot activate an account or transfer its owner', async () => {
  const { state, repo } = fixture({ id: 'existing', owner_user_id: 'owner', active: false });
  await persistInactiveConnection(repo, input);
  assert.equal(state.rows[0].active, false);
  assert.equal(state.rows[0].owner_user_id, 'owner');
});
test('another owner or an unclaimed legacy account fails before any write', async () => {
  for (const owner_user_id of ['other', null]) {
    const { state, repo } = fixture({ id: 'foreign', owner_user_id });
    await assert.rejects(persistInactiveConnection(repo, input), /owner/i);
    assert.equal(state.writes, 0);
  }
});
test('wrong Instagram identity is rejected before storage', async () => {
  for (const changed of [{ username: 'other' }, { id: '' }, { account_type: 'PERSONAL' }]) {
    const { state, repo } = fixture();
    await assert.rejects(persistInactiveConnection(repo, { ...input, identity: { ...identity, ...changed } }));
    assert.equal(state.writes, 0);
  }
});
test('database failure never reports a connection as saved', async () => {
  const { repo } = fixture();
  repo.insert = async () => { throw new Error('database unavailable'); };
  await assert.rejects(persistInactiveConnection(repo, input), /database unavailable/);
  repo.insert = async () => null;
  await assert.rejects(persistInactiveConnection(repo, input), /persist/i);
});
test('account selection accepts an inactive owned connection and never a foreign or discarded profile', () => {
  const rows = [
    { id: 'old', owner_user_id: 'owner', ig_username: 'andreyogeek', active: true },
    { id: 'current', owner_user_id: 'owner', ig_username: 'andrey.geek', active: false },
    { id: 'foreign', owner_user_id: 'other', ig_username: 'foreign', active: true },
  ];
  assert.equal(selectOwnedAccount(rows, 'owner', 'current').id, 'current');
  assert.equal(selectOwnedAccount(rows, 'owner', 'foreign'), null);
  assert.equal(selectOwnedAccount(rows, 'owner', 'old'), null);
  assert.equal(selectOwnedAccount(rows, 'owner').id, 'current');
});
test('inactive or cross-account followups cannot reach the sending callback', async () => {
  let sent = 0;
  for (const [account, rule] of [
    [{ id: 'a', active: false }, { account_id: 'a', active: true }],
    [{ id: 'a', active: true }, { account_id: 'a', active: false }],
    [{ id: 'a', active: true }, { account_id: 'b', active: true }],
  ]) { if (canSendFollowup(account, rule, 'a')) sent++; }
  assert.equal(sent, 0);
  assert.equal(canSendFollowup({ id: 'a', active: true }, { account_id: 'a', active: true }, 'a'), true);
});
test('both approved origins use the identical callback during authorize and exchange', () => {
  assert.equal(instagramRedirectUri('https://dmflow.vercel.app/auth/instagram/start'), 'https://dmflow.vercel.app/auth/instagram/callback');
  assert.equal(instagramRedirectUri('https://dmflow.geekacademy.site/auth/instagram/callback?code=test'), 'https://dmflow.geekacademy.site/auth/instagram/callback');
});

test('canonical Instagram user_id is stored while both identity namespaces are checked', async () => {
  const { state, repo } = fixture();
  const lookedUp = [];
  repo.findByInstagramId = async id => { lookedUp.push(id); return null; };
  await persistInactiveConnection(repo, { ...input, identity: { ...identity, user_id: 'canonical-id' } });
  assert.deepEqual(lookedUp.sort(), ['canonical-id', 'scoped-id']);
  assert.equal(state.rows[0].ig_business_id, 'canonical-id');
});

test('foreign canonical ownership and conflicting identity rows fail without writes', async () => {
  for (const foreign of [true, false]) {
    const { state, repo } = fixture();
    repo.findByInstagramId = async id => id === 'canonical-id'
      ? { id: 'canonical-row', owner_user_id: foreign ? 'other' : 'owner' }
      : foreign ? null : { id: 'scoped-row', owner_user_id: 'owner' };
    await assert.rejects(persistInactiveConnection(repo, { ...input, identity: { ...identity, user_id: 'canonical-id' } }));
    assert.equal(state.writes, 0);
  }
});
