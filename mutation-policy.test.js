'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { targetIds, postChannelIds, assertNewPosts, authorizePostMutation, authorizePostDeletion, authorizeMoves } = require('./mutation-policy');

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
test('mixed native and quoted targets are deduplicated but never skipped by permissions', async () => {
  const engagements = { repost: { mode: 'quote', targets: [{ id: 'plain', text: '' }, { id: 'quote', text: 'message' }] } };
  const saved = { 'plug--x-repost-post-users--quoteIntegrations': [{ id: 'plain', quoteText: '', mode: 'repost' }] };
  assert.deepEqual(postChannelIds([
    { integration: { id: 'root-channel' }, settings: saved, engagements },
    { integration: { id: 'quote' }, engagements },
  ]), ['root-channel', 'plain', 'quote']);
  await assert.rejects(authorizePostMutation(proxy, id => id === 'plain' ? 'blocked' : 'auto', 'post', { engagements }));
  await assert.rejects(authorizePostMutation(proxy, id => id === 'plain' ? 'draft' : 'auto', 'post', { settings: saved }));
  assert.equal(await authorizePostMutation(proxy, () => 'auto', 'post', { engagements }), details);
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

const draftVersion = '2026-01-01T10:00:00.000Z';
const draftProxy = async () => ({ status: 200, body: {
  ...details, posts: [{ ...details.posts[0], state: 'DRAFT', updatedAt: draftVersion }],
} });
test('draft permission uses only atomic draft-delete endpoint; auto keeps existing deletion', async () => {
  const route = await authorizePostDeletion(draftProxy, () => 'draft', 'post');
  assert.equal(route, '/public/v1/posts/post/draft?' + new URLSearchParams({ expectedUpdatedAt: draftVersion }));
  assert.equal(await authorizePostDeletion(proxy, () => 'auto', 'post'), '/public/v1/posts/post');
  assert.equal(await authorizePostDeletion(draftProxy, () => 'auto', 'post'), '/public/v1/posts/post');
  await assert.rejects(authorizePostMutation(draftProxy, () => 'draft', 'post'));
});
test('draft deletion fails closed for queued posts, blocked targets and missing version', async () => {
  await assert.rejects(authorizePostDeletion(proxy, () => 'draft', 'post'));
  await assert.rejects(authorizePostDeletion(draftProxy, id => id === 'commenter' ? 'blocked' : 'draft', 'post'));
  await assert.rejects(authorizePostDeletion(draftProxy, id => id === 'root-channel' ? 'blocked' : 'auto', 'post'));
  await assert.rejects(authorizePostDeletion(async () => ({ status: 200, body: {
    ...details, posts: [{ ...details.posts[0], state: 'DRAFT' }],
  } }), () => 'draft', 'post'));
  await assert.rejects(authorizePostDeletion(async () => ({ status: 200, body: {
    ...details, posts: [{ ...details.posts[0], state: 'PUBLISHED' }],
  } }), () => 'draft', 'post'));
  await assert.rejects(authorizePostDeletion(draftProxy, () => 'draft', 'different'));
});
