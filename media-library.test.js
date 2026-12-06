'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mediaId, deleteMedia, lookupMedia, resolveLibraryMedia, createMediaResolver } = require('./media-library');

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

test('one tool invocation resolves repeated media only once, next invocation verifies again', async () => {
  let reads = 0;
  const options = { db: {}, apiKey: 'key', proxy: async () => {
    reads++;
    return { status: 200, body: { id: 'a', status: 'ready', path: 'https://example.com/a.mp4' } };
  } };
  const resolve = createMediaResolver(options);
  await Promise.all([resolve('postiz:a'), resolve('postiz:a')]);
  await resolve('postiz:a');
  assert.equal(reads, 1);
  await createMediaResolver(options)('postiz:a');
  assert.equal(reads, 2);
});

test('GCS upload result survives separate invocations and resolves without another upload', async () => {
  const rows = new Map();
  const db = {
    cacheMedia(scope, hash, media) { rows.set(scope + ':' + media.id, { media_id: media.id, media_path: media.path, hash }); },
    getCachedMediaById(scope, id) { return rows.get(scope + ':' + id); },
  };
  const url = 'https://storage.googleapis.com/clavastack-shortform-staging/test/video.mp4';
  let checks = 0;
  const verifyGcs = async value => { assert.equal(value, url); checks++; };
  const proxy = async () => { throw new Error('Postiz lookup must not be used for GCS media'); };
  const options = { db, proxy, apiKey: 'key', gcsEnabled: true, verifyGcs };
  const first = await createMediaResolver(options)(url);
  assert.match(first.id, /^gcs_[a-f0-9]{64}$/);
  const second = await createMediaResolver(options)('postiz:' + first.id);
  assert.deepEqual(second, first);
  assert.deepEqual(await createMediaResolver(options)(url), first);
  assert.equal(checks, 3);
  await assert.rejects(createMediaResolver({ ...options, apiKey: 'different' })('postiz:' + first.id), /not found/);
  await assert.rejects(createMediaResolver({ ...options, verifyGcs: async () => { throw new Error('unavailable'); } })('postiz:' + first.id), /unavailable/);
  await assert.rejects(createMediaResolver(options)(url + '?x=1'), /Invalid GCS/);
});

test('failed or ambiguous upstream deletion is not reported as success', async () => {
  const audit = [];
  const db = { getApiKeyById: () => ({ media_delete: 1 }), logActivity: x => audit.push(x) };
  assert.equal((await deleteMedia(db, 'agent', async () => ({ status: 200, body: {} }), 'a')).status, 502);
  await assert.rejects(deleteMedia(db, 'agent', async () => { throw new Error('network'); }, 'a'));
  assert.deepEqual(audit.map(x => x.effectiveType), ['failed', 'uncertain']);
});
