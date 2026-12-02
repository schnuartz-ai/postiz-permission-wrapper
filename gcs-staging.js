'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = fs.promises;
const https = require('node:https');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const GCS_BUCKET = process.env.GCS_STAGING_BUCKET || 'clavastack-shortform-staging';
const GCS_PREFIX = `https://storage.googleapis.com/${GCS_BUCKET}/`;
const GCS_CLEANUP_DB = path.join(__dirname, 'data', 'gcs-cleanup.json');
const MAX_TIMEOUT_MS = 2147483647; // ~24.8 days (Node.js setTimeout cap)

let _tokenCache = { token: null, expiresAt: 0 };

function findGcsKeyPath() {
  const candidates = [
    process.env.GCS_SERVICE_ACCOUNT_JSON,
    path.join(__dirname, 'data', 'gcs-staging-key.json'),
    path.join(__dirname, 'gcs-staging-key.json'),
  ].filter(Boolean);
  return candidates.find(p => {
    try { return fs.statSync(p).isFile(); } catch { return false; }
  }) || null;
}

function base64Url(input) {
  return Buffer.from(input).toString('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function httpsRequest(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method,
      headers,
      timeout: 30000,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('GCS request timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getGcsAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (_tokenCache.token && _tokenCache.expiresAt > now + 60) {
    return _tokenCache.token;
  }
  const keyPath = findGcsKeyPath();
  if (!keyPath) throw new Error('GCS Service Account Key nicht gefunden.');
  const sa = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';

  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/devstorage.read_write',
    aud: tokenUri,
    iat: now,
    exp: now + 3600,
  }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const sig = signer.sign(sa.private_key, 'base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

  const form = `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(`${header}.${payload}.${sig}`)}`;
  const res = await httpsRequest(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form) },
    body: form,
  });
  const parsed = JSON.parse(res.body);
  if (!parsed.access_token) {
    throw new Error('GCS OAuth Fehler: ' + res.body.slice(0, 200));
  }
  _tokenCache = { token: parsed.access_token, expiresAt: now + (parsed.expires_in || 3600) };
  return parsed.access_token;
}

async function uploadFileToGcs(filePath, mime, hash) {
  const token = await getGcsAccessToken();
  const stat = await fsp.stat(filePath);
  const ext = path.extname(filePath) || (mime === 'video/mp4' ? '.mp4' : '.bin');
  const shortHash = (hash || crypto.randomBytes(8).toString('hex')).slice(0, 16);
  const objName = `wrapper/${new Date().toISOString().slice(0, 10)}/${shortHash}_${crypto.randomBytes(4).toString('hex')}${ext}`;
  const uploadUrl = new URL(`https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(GCS_BUCKET)}/o?uploadType=media&name=${encodeURIComponent(objName)}`);

  const signal = AbortSignal.timeout(5 * 60 * 1000);
  await new Promise((resolve, reject) => {
    const req = https.request(uploadUrl, {
      method: 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': mime || 'application/octet-stream',
        'Content-Length': stat.size,
      },
    }, async res => {
      try {
        let raw = '';
        for await (const chunk of res) raw += chunk.toString();
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`GCS Upload HTTP ${res.statusCode}: ${raw.slice(0, 200)}`));
        }
        resolve();
      } catch (err) { reject(err); }
    });
    req.on('error', reject);
    pipeline(fs.createReadStream(filePath), req, { signal }).catch(reject);
  });

  const publicUrl = `${GCS_PREFIX}${objName}`;
  return { id: crypto.randomUUID(), path: publicUrl, url: publicUrl, mime };
}

async function deleteFromGcs(objectName) {
  const token = await getGcsAccessToken();
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(GCS_BUCKET)}/o/${encodeURIComponent(objectName)}`;
  const res = await httpsRequest(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 200 || res.status === 204 || res.status === 404) return true;
  throw new Error(`GCS Delete HTTP ${res.status}: ${res.body.slice(0, 200)}`);
}

function readCleanupList(dbPath = GCS_CLEANUP_DB) {
  try {
    if (!fs.existsSync(dbPath)) return [];
    const data = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

function writeCleanupList(items, dbPath = GCS_CLEANUP_DB) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, JSON.stringify(items, null, 2));
}

function createGcsCleanupScheduler({ proxyToPostiz, db, apiPrefix, dbPath = GCS_CLEANUP_DB, deleteFn = deleteFromGcs, hasKeyFn = findGcsKeyPath }) {
  let timer = null;
  let running = false;

  function trackGcsPosts(urls, postIds, publishDate) {
    if (!Array.isArray(urls) || !Array.isArray(postIds) || postIds.length === 0) return;
    const gcsObjects = [...new Set(
      urls
        .filter(u => typeof u === 'string' && u.startsWith(GCS_PREFIX))
        .map(u => decodeURIComponent(u.slice(GCS_PREFIX.length).split('?')[0]))
    )];
    if (gcsObjects.length === 0) return;

    const items = readCleanupList(dbPath);
    const now = new Date().toISOString();
    const dueAt = publishDate || now;
    for (const objectName of gcsObjects) {
      items.push({ objectName, postIds: [...new Set(postIds)], publishDate: dueAt, createdAt: now });
    }
    writeCleanupList(items, dbPath);
    scheduleNext();
  }

  function scheduleNext(delayOverrideMs = null) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!hasKeyFn()) return;
    const pending = readCleanupList(dbPath);
    if (pending.length === 0) return;

    let delayMs;
    if (typeof delayOverrideMs === 'number') {
      delayMs = Math.max(5000, delayOverrideMs);
    } else {
      const nowMs = Date.now();
      const earliestCheckMs = Math.min(
        ...pending.map(item => {
          const pubMs = new Date(item.publishDate || item.createdAt || nowMs).getTime();
          return (Number.isFinite(pubMs) ? pubMs : nowMs) + 3 * 60 * 1000;
        })
      );
      delayMs = Math.max(5000, earliestCheckMs - nowMs);
    }
    timer = setTimeout(() => { runCleanup(); }, Math.min(delayMs, MAX_TIMEOUT_MS));
    timer.unref();
  }

  async function runCleanup() {
    if (running || !hasKeyFn()) return;
    const pending = readCleanupList(dbPath);
    if (pending.length === 0) return;
    const postizKey = db.getPostizApiKey();
    if (!postizKey) return;

    const nowMs = Date.now();
    const dueItems = pending.filter(item => {
      const pubMs = new Date(item.publishDate || item.createdAt || 0).getTime();
      return !Number.isFinite(pubMs) || nowMs >= pubMs + 60 * 1000;
    });
    if (dueItems.length === 0) {
      scheduleNext();
      return;
    }

    running = true;
    try {
      const neededIds = new Set(dueItems.flatMap(i => Array.isArray(i.postIds) ? i.postIds : []));
      const pubTimes = dueItems.map(i => new Date(i.publishDate || i.createdAt || nowMs).getTime()).filter(Number.isFinite);
      const startIso = new Date(Math.min(...pubTimes, nowMs) - 24 * 60 * 60 * 1000).toISOString();
      const endIso   = new Date(Math.max(...pubTimes, nowMs) + 24 * 60 * 60 * 1000).toISOString();

      const postInfo = new Map();
      const fetchPostsWindow = async (sIso, eIso) => {
        for (let page = 1; page <= 20; page++) {
          const qs = new URLSearchParams({ page: String(page), limit: '50', startDate: sIso, endDate: eIso });
          const r = await proxyToPostiz('GET', `${apiPrefix}/public/v1/posts?${qs}`, {}, postizKey);
          const posts = r.body?.posts || [];
          for (const p of posts) {
            if (p?.id) postInfo.set(p.id, { state: p.state || 'UNKNOWN', publishDate: p.publishDate || null });
          }
          if (posts.length < 50 || [...neededIds].every(id => postInfo.has(id))) break;
        }
      };

      await fetchPostsWindow(startIso, endIso);
      if ([...neededIds].some(id => !postInfo.has(id))) {
        const wideStart = new Date(nowMs - 120 * 24 * 60 * 60 * 1000).toISOString();
        const wideEnd   = new Date(nowMs + 120 * 24 * 60 * 60 * 1000).toISOString();
        await fetchPostsWindow(wideStart, wideEnd);
      }

      const deletedObjects = new Set();
      const updatedDates = new Map();
      let retryDelayMs = null;

      for (const item of dueItems) {
        const ageDays = (nowMs - new Date(item.createdAt || 0).getTime()) / (24 * 60 * 60 * 1000);
        const ids = Array.isArray(item.postIds) ? item.postIds : [];
        const allPublished = ids.length > 0 && ids.every(id => postInfo.get(id)?.state === 'PUBLISHED');

        if (allPublished || ageDays > 95) {
          try {
            await deleteFn(item.objectName);
            deletedObjects.add(item.objectName);
            console.log(`[gcs-cleanup] Gelöscht: ${item.objectName} (published=${allPublished})`);
          } catch (err) {
            console.error(`[gcs-cleanup] Löschfehler für ${item.objectName}:`, err.message);
            retryDelayMs = Math.min(retryDelayMs ?? Infinity, 5 * 60 * 1000);
          }
        } else {
          const pendingInfos = ids.map(id => postInfo.get(id)).filter(info => info && info.state !== 'PUBLISHED');
          const futureDates = pendingInfos
            .filter(info => info.publishDate)
            .map(info => new Date(info.publishDate).getTime())
            .filter(ms => Number.isFinite(ms) && ms > nowMs);

          if (futureDates.length > 0) {
            updatedDates.set(item.objectName, new Date(Math.max(...futureDates)).toISOString());
          } else {
            const hasActiveQueue = pendingInfos.some(i => i.state === 'QUEUE' || i.state === 'UNKNOWN');
            const backoff = hasActiveQueue ? 5 * 60 * 1000 : 24 * 60 * 60 * 1000;
            retryDelayMs = Math.min(retryDelayMs ?? Infinity, backoff);
          }
        }
      }

      const fresh = readCleanupList(dbPath);
      const merged = fresh
        .filter(item => !deletedObjects.has(item.objectName))
        .map(item => updatedDates.has(item.objectName)
          ? { ...item, publishDate: updatedDates.get(item.objectName) }
          : item);
      writeCleanupList(merged, dbPath);

      if (merged.length > 0) scheduleNext(retryDelayMs);
    } catch (err) {
      console.error('[gcs-cleanup] Fehler:', err.message);
      scheduleNext(5 * 60 * 1000);
    } finally {
      running = false;
    }
  }

  scheduleNext();
  return { trackGcsPosts, scheduleNext, runCleanup };
}

module.exports = {
  GCS_BUCKET,
  GCS_PREFIX,
  findGcsKeyPath,
  uploadFileToGcs,
  deleteFromGcs,
  createGcsCleanupScheduler,
};
