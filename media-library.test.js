'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mediaId, deleteMedia, lookupMedia, resolveLibraryMedia } = require('./media-library');

test('media ids cannot change upstream route', () => {
  for (const id of ['../posts', '%2f', 'x?y', '', 'x/y']) assert.throws(() => mediaId(id));
  assert.equal(mediaId('cuid-123'), 'cuid-123');
});
test('deletion defaults to denied and checks live permissions', async () => {
  let allowed = 0, calls = 0;
  const audit = [];
  const db = { getApiKeyById: () => ({ media_delete: allowed }), logActivity: x => audit.push(x) };
  const proxy = async (method, route) => {
    calls++;
    assert.equal(method, 'DELETE');
    assert.equal(route, '/public/v1/media/a');
    return { status: 200, body: { deleted: true } };
  };
  assert.equal((await deleteMedia(db, 'agent', proxy, 'a')).status, 403);
  assert.equal(calls, 0);
  allowed = 1;
  assert.equal((await deleteMedia(db, 'agent', proxy, 'a')).status, 200);
  allowed = 0;
  assert.equal((await deleteMedia(db, 'agent', proxy, 'a')).status, 403);
  assert.equal(calls, 1);
  assert.deepEqual(audit.map(x => x.effectiveType), ['blocked', 'deleted', 'blocked']);
});
test('existing media uses actual upstream id and does not upload', async () => {
  const proxy = async (method, route) => {
    assert.equal(method, 'GET');
    assert.equal(route, '/public/v1/media/a/status');
    return { status: 200, body: { id: 'a', status: 'ready', path: 'https://example.com/a.mp4' } };
  };
  assert.equal((await resolveLibraryMedia({ db: {}, apiKey: 'key', proxy, source: 'postiz:a' })).mime, 'video/mp4');
  assert.equal(await lookupMedia(async () => ({ status: 404 }), 'a'), null);
  await assert.rejects(lookupMedia(async () => ({ status: 200, body: { id: 'b', status: 'ready', path: 'a.mp4' } }), 'a'), /Invalid/);
  await assert.rejects(lookupMedia(async () => ({ status: 200, body: { id: 'a', status: 'processing', path: 'a.mp4' } }), 'a'), /not ready/);
});
