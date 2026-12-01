import assert from 'node:assert/strict';
import test from 'node:test';
import { isOwnInstagramComment, permitsTestComment } from '../lib/comment-rules.ts';

test('own comments are rejected by business id or normalized username', () => {
  const account = { ig_business_id: 'biz-1', ig_username: '@andrey.geek' };
  assert.equal(isOwnInstagramComment({ id: 'biz-1' }, account), true);
  assert.equal(isOwnInstagramComment({ username: 'Andrey.Geek' }, account), true);
  assert.equal(isOwnInstagramComment({ id: 'person-1', username: 'someone' }, account), false);
});

test('test-mode comment rules require a post and a matching allowlisted username', () => {
  const rule = { test_mode: true, post_id: 'post-1' };
  assert.equal(permitsTestComment(rule, { username: '@Dicas_SupremasGeek' }, 'dicas_supremasgeek'), true);
  assert.equal(permitsTestComment(rule, { username: 'other' }, 'dicas_supremasgeek'), false);
  assert.equal(permitsTestComment({ ...rule, post_id: null }, { username: 'dicas_supremasgeek' }, 'dicas_supremasgeek'), false);
  assert.equal(permitsTestComment({ test_mode: false }, { username: 'other' }, undefined), true);
});
