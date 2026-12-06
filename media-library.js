'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const https = require('node:https');
const { stageSource, uploadToPostiz, mimeFromPath } = require('./media');
const { GCS_PREFIX, findGcsKeyPath, uploadFileToGcs } = require('./gcs-staging');
const pending = new Map();

function mediaId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid media ID');
  return id;
}
const mediaRoute = id => '/public/v1/media/' + mediaId(id);
function scopeFor(apiKey) {
  return crypto.createHash('sha256').update(JSON.stringify([process.env.POSTIZ_BASE_URL || 'http://localhost:4007', process.env.POSTIZ_API_PREFIX || '/api', apiKey])).digest('hex');
}
async function deleteMedia(db, keyId, proxy, id) {
  const route = mediaRoute(id);
  const allowed = db.getApiKeyById(keyId)?.media_delete === 1;
  const audit = effectiveType => db.logActivity({ channelIds: [], requestedType: 'delete_media', effectiveType, policyApplied: allowed ? 'media-delete' : 'blocked', requestPath: route, keyId });
  if (!allowed) {
    audit('blocked');
    return { status: 403, body: { error: 'Media deletion is not permitted for this agent' } };
  }
  let response;
  try { response = await proxy('DELETE', route, {}); }
  catch (error) { audit('uncertain'); throw error; }
  const success = response.status >= 200 && response.status < 300 && response.body?.deleted === true;
  audit(success ? 'deleted' : 'failed');
  if (!success && response.status >= 200 && response.status < 300) {
    return { status: 502, body: { error: 'Postiz did not confirm media deletion' } };
  }
  return response;
}
async function lookupMedia(proxy, id) {
  const response = await proxy('GET', mediaRoute(id) + '/status', {});
  if (response.status === 404) return null;
  if (response.status < 200 || response.status >= 300) throw new Error('Unable to verify Postiz media');
  const media = response.body;
  if (media?.id !== id || typeof media.path !== 'string' || !media.path) throw new Error('Invalid Postiz media response');
  if (media.status !== 'ready') throw new Error('Postiz media is not ready');
  const mime = mimeFromPath(media.path.split(/[?#]/)[0]);
  if (!mime) throw new Error('Unsupported Postiz media type');
  return { id, path: media.path, url: media.path, mime };
}

function validateGcsPath(value) {
  const parsed = new URL(value);
  const expected = new URL(GCS_PREFIX);
  if (!value.startsWith(GCS_PREFIX) || parsed.origin !== expected.origin ||
      !parsed.pathname.startsWith(expected.pathname) || parsed.username || parsed.password ||
      parsed.search || parsed.hash || !mimeFromPath(parsed.pathname)) {
    throw new Error('Invalid GCS media path');
  }
  return mimeFromPath(parsed.pathname);
}

function checkGcsMedia(url) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, { method: 'HEAD', timeout: 15000 }, response => {
      response.resume();
      if (response.statusCode >= 200 && response.statusCode < 300) resolve();
      else reject(new Error('GCS media is not available'));
    });
    request.on('timeout', () => request.destroy(new Error('GCS media check timed out')));
    request.on('error', () => reject(new Error('GCS media check failed')));
    request.end();
  });
}

async function lookupGcsMedia(db, apiKey, id, verify = checkGcsMedia) {
  if (!apiKey) throw new Error('Postiz API key not configured');
  mediaId(id);
  if (!id.startsWith('gcs_')) return null;
  const row = db.getCachedMediaById(scopeFor(apiKey), id);
  if (!row || !row.hash.startsWith('gcs:')) return null;
  const mime = validateGcsPath(row.media_path);
  await verify(row.media_path);
  return { id, path: row.media_path, url: row.media_path, mime };
}

async function registerGcsMedia(db, scope, path, verify) {
  const mime = validateGcsPath(path);
  await verify(path);
  const hash = crypto.createHash('sha256').update(path).digest('hex');
  const id = 'gcs_' + crypto.createHash('sha256').update(scope + ':' + path).digest('hex');
  const media = { id, path, url: path, mime };
  db.cacheMedia(scope, 'gcs:' + hash, media);
  return media;
}

// Cache only a verified media ID, scoped to the upstream instance and credential.
// Every reuse is checked against Postiz, including after UI deletion.
async function resolveLibraryMedia({ db, proxy, apiKey, source, gcsEnabled, verifyGcs = checkGcsMedia }) {
  if (!apiKey) throw new Error('Postiz API key not configured');
  const scope = scopeFor(apiKey);
  if (source.startsWith('postiz:')) {
    const id = mediaId(source.slice(7));
    const media = id.startsWith('gcs_')
      ? await lookupGcsMedia(db, apiKey, id, verifyGcs)
      : await lookupMedia(proxy, id);
    if (!media) throw new Error('Postiz media not found');
    return media;
  }
  const useGcs = gcsEnabled ?? !!findGcsKeyPath();
  if (useGcs && source.startsWith(GCS_PREFIX)) {
    return registerGcsMedia(db, scope, source, verifyGcs);
  }
  const byPath = !useGcs && (source.startsWith('http://') || source.startsWith('https://')) ? db.getCachedMediaByPath(scope, source) : null;
  if (byPath) {
    const media = await lookupMedia(proxy, byPath.media_id);
    if (!media) {
      db.forgetCachedMedia(scope, byPath.media_id);
      throw new Error('Postiz media was deleted; upload the original source again');
    }
    return media;
  }
  const staged = await stageSource(source, false);
  try {
    if (useGcs) {
      const stagedMedia = await uploadFileToGcs(staged.file, staged.mime, staged.hash);
      return await registerGcsMedia(db, scope, stagedMedia.path, verifyGcs);
    }
    const key = scope + ':' + staged.hash;
    if (pending.has(key)) return await pending.get(key);
    const operation = (async () => {
      const cached = db.getCachedMedia(scope, staged.hash);
      if (cached) {
        const media = await lookupMedia(proxy, cached.media_id);
        if (media) return media;
        db.forgetCachedMedia(scope, cached.media_id);
      }
      const media = await uploadToPostiz(staged, apiKey);
      db.cacheMedia(scope, staged.hash, media);
      return media;
    })();
    pending.set(key, operation);
    try { return await operation; }
    finally { pending.delete(key); }
  } finally { await fs.unlink(staged.file).catch(() => {}); }
}

// One resolver per tool invocation: repeated sources (e.g. thread or thumbnail)
// need neither another download nor a second upstream lookup in the same operation.
function createMediaResolver(options) {
  const resolved = new Map();
  return source => {
    if (!resolved.has(source)) resolved.set(source, resolveLibraryMedia({ ...options, source }));
    return resolved.get(source);
  };
}

module.exports = { mediaId, mediaRoute, deleteMedia, lookupMedia, lookupGcsMedia, resolveLibraryMedia, createMediaResolver };
