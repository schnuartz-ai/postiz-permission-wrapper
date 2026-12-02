'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GCS_PREFIX, createGcsCleanupScheduler } = require('./gcs-staging');

test('GCS cleanup deletes only when all tracked posts are PUBLISHED and adopts manual reschedules', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcs-cleanup-test-'));
  const dbPath = path.join(dir, 'gcs-cleanup.json');
  const deleted = [];
  const futureIso = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
  const pastIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();

  let mockPosts = [
    { id: 'p1', state: 'PUBLISHED', publishDate: pastIso },
    { id: 'p2', state: 'QUEUE', publishDate: futureIso }, // manually rescheduled in Postiz
    { id: 'p3', state: 'PUBLISHED', publishDate: pastIso },
  ];

  const scheduler = createGcsCleanupScheduler({
    proxyToPostiz: async () => ({ status: 200, body: { posts: mockPosts } }),
    db: { getPostizApiKey: () => 'test-key' },
    apiPrefix: '/api',
    dbPath,
    hasKeyFn: () => true,
    deleteFn: async (obj) => { deleted.push(obj); return true; },
  });

  // Track two objects: obj1 has p1+p2 (p2 moved to future), obj2 has p3 (already published)
  scheduler.trackGcsPosts([`${GCS_PREFIX}wrapper/2026-12-02/obj1.mp4`], ['p1', 'p2'], pastIso);
  scheduler.trackGcsPosts([`${GCS_PREFIX}wrapper/2026-12-02/obj2.mp4`], ['p3'], pastIso);

  await scheduler.runCleanup();

  assert.deepEqual(deleted, ['wrapper/2026-12-02/obj2.mp4']);
  const remaining = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].objectName, 'wrapper/2026-12-02/obj1.mp4');
  assert.equal(remaining[0].publishDate, futureIso);

  fs.rmSync(dir, { recursive: true, force: true });
});
