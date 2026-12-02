'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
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

// Cache only a verified media ID, scoped to the upstream instance and credential.
// Every reuse is checked against Postiz, including after UI deletion.
async function resolveLibraryMedia({ db, proxy, apiKey, source }) {
  if (!apiKey) throw new Error('Postiz API key not configured');
  const scope = scopeFor(apiKey);
  if (source.startsWith('postiz:')) {
    const media = await lookupMedia(proxy, mediaId(source.slice(7)));
    if (!media) throw new Error('Postiz media not found');
    return media;
  }
  const useGcs = !!findGcsKeyPath();
  if (useGcs && source.startsWith(GCS_PREFIX)) {
    const mime = mimeFromPath(source.split(/[?#]/)[0]) || 'video/mp4';
    return { id: crypto.randomUUID(), path: source, url: source, mime };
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
      return await uploadFileToGcs(staged.file, staged.mime, staged.hash);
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

module.exports = { mediaId, mediaRoute, deleteMedia, lookupMedia, resolveLibraryMedia, createMediaResolver };
