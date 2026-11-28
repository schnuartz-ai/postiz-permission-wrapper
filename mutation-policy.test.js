'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { targetIds, assertNewPosts, authorizePostMutation, authorizeMoves } = require('./mutation-policy');

const details = {
  integration: 'root-channel',
  posts: [{ id: 'post', state: 'QUEUE', publishDate: '2099-01-01T10:00:00Z' }],
  settings: { 'plug--x-add-comment--commentIntegrations': [{ id: 'commenter', quoteText: 'hi' }] },
};
const proxy = async () => ({ status: 200, body: details });
test('extracts structured and persisted engagement accounts', () => {
  assert.deepEqual(targetIds(details.settings, { repost: { mode: 'quote', targets: [{ id: 'quoter', text: 'quote' }] } }), ['commenter', 'quoter']);
  assert.throws(() => targetIds({ 'plug--x-add-comment--commentIntegrations': 'invalid' }));
});
test('existing mutations require auto for all current and new accounts', async () => {
  await assert.rejects(authorizePostMutation(proxy, id => id === 'commenter' ? 'blocked' : 'auto', 'post'));
  await assert.rejects(authorizePostMutation(proxy, id => id === 'quoter' ? 'draft' : 'auto', 'post', { engagements: { repost: { mode: 'quote', targets: [{ id: 'quoter' }] } } }));
  assert.equal(await authorizePostMutation(proxy, () => 'auto', 'post'), details);
});
test('does not authorize nonexistent, published or mismatched roots', async () => {
  await assert.rejects(authorizePostMutation(proxy, () => 'auto', 'other'));
  await assert.rejects(authorizePostMutation(async () => ({ status: 404 }), () => 'auto', 'post'));
  await assert.rejects(authorizePostMutation(async () => ({ status: 200, body: { ...details, posts: [{ ...details.posts[0], state: 'PUBLISHED' }] } }), () => 'auto', 'post'));
});
test('bulk move preflight rejects duplicate IDs', async () => {
  await assert.rejects(authorizeMoves(proxy, () => 'auto', [{ id: 'post' }, { id: 'post' }]));
});
test('create route refuses updates and republishing', () => {
  const body = { type: 'schedule', posts: [{ integration: { id: 'root-channel' }, value: [{ content: 'hello' }] }] };
  assert.doesNotThrow(() => assertNewPosts(body));
  assert.throws(() => assertNewPosts({ ...body, type: 'update' }));
  assert.throws(() => assertNewPosts({ ...body, republish: true }));
  assert.throws(() => assertNewPosts({ ...body, posts: [{ ...body.posts[0], value: [{ id: 'existing' }] }] }));
});
