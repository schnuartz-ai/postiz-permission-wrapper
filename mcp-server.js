'use strict';
const { McpServer }                     = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z }                             = require('zod');
const path                              = require('path');
const db                                = require('./db');
const fs                                = require('fs');
const http                              = require('http');
const https                             = require('https');
const crypto                            = require('crypto');

const UPLOAD_DIR    = path.join(__dirname, 'public', 'uploads');
const PUBLIC_BASE   = 'https://postiz.clavastack.com/wrapper/uploads';
const GCS_BUCKET    = process.env.GCS_STAGING_BUCKET || 'clavastack-shortform-staging';
const GCS_PREFIX    = `https://storage.googleapis.com/${GCS_BUCKET}/`;
const GCS_CLEANUP_DB = path.join(__dirname, 'data', 'gcs-cleanup.json');
const ALLOWED_TYPES = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
};
// Local paths the wrapper is allowed to read from
const ALLOWED_DIRS  = ['/home/', '/tmp/', '/mnt/', '/opt/postiz-wrapper/public/'];

// ---------------------------------------------------------------------------
// Google Cloud Storage Staging & Cleanup helpers (zero external deps)
// ---------------------------------------------------------------------------

let _gcsTokenCache = { token: null, expiresAt: 0 };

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

function base64UrlEncode(input) {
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
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getGcsAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (_gcsTokenCache.token && _gcsTokenCache.expiresAt > now + 60) {
    return _gcsTokenCache.token;
  }
  const keyPath = findGcsKeyPath();
  if (!keyPath) throw new Error('GCS Service Account Key nicht gefunden.');
  const sa = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify({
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
  const assertion = `${header}.${payload}.${sig}`;

  const form = `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(assertion)}`;
  const res = await httpsRequest(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form) },
    body: form,
  });
  const parsed = JSON.parse(res.body);
  if (!parsed.access_token) {
    throw new Error('GCS OAuth Fehler: ' + res.body.slice(0, 200));
  }
  _gcsTokenCache = { token: parsed.access_token, expiresAt: now + (parsed.expires_in || 3600) };
  return parsed.access_token;
}

async function uploadToGcs(buf, ext, mimeType, hint) {
  const token = await getGcsAccessToken();
  const uid = crypto.randomBytes(8).toString('hex');
  const base = hint ? path.basename(hint).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.[^.]+$/, '') : 'media';
  const objName = `wrapper/${new Date().toISOString().slice(0, 10)}/${base}_${uid}${ext}`;
  const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(GCS_BUCKET)}/o?uploadType=media&name=${encodeURIComponent(objName)}`;
  const res = await httpsRequest(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': mimeType || 'application/octet-stream',
      'Content-Length': buf.length,
    },
    body: buf,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`GCS Upload HTTP ${res.status}: ${res.body.slice(0, 200)}`);
  }
  return `${GCS_PREFIX}${objName}`;
}

async function deleteFromGcs(objectName) {
  const token = await getGcsAccessToken();
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(GCS_BUCKET)}/o/${encodeURIComponent(objectName)}`;
  const res = await httpsRequest(url, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` },
  });
  if (res.status === 200 || res.status === 204 || res.status === 404) {
    return true;
  }
  throw new Error(`GCS Delete HTTP ${res.status}: ${res.body.slice(0, 200)}`);
}

function readGcsCleanupList() {
  try {
    if (!fs.existsSync(GCS_CLEANUP_DB)) return [];
    const data = JSON.parse(fs.readFileSync(GCS_CLEANUP_DB, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

function writeGcsCleanupList(items) {
  fs.mkdirSync(path.dirname(GCS_CLEANUP_DB), { recursive: true });
  fs.writeFileSync(GCS_CLEANUP_DB, JSON.stringify(items, null, 2));
}

function trackGcsPosts(urls, postIds, publishDate) {
  if (!Array.isArray(urls) || !Array.isArray(postIds) || postIds.length === 0) return;
  const gcsObjects = urls
    .filter(u => typeof u === 'string' && u.startsWith(GCS_PREFIX))
    .map(u => decodeURIComponent(u.slice(GCS_PREFIX.length).split('?')[0]));
  if (gcsObjects.length === 0) return;
  const items = readGcsCleanupList();
  const now = new Date().toISOString();
  const dueAt = publishDate || now;
  for (const objectName of gcsObjects) {
    items.push({ objectName, postIds: [...new Set(postIds)], publishDate: dueAt, createdAt: now });
  }
  writeGcsCleanupList(items);
}

// ---------------------------------------------------------------------------
// Media helpers
// ---------------------------------------------------------------------------

function extFromMime(mime) {
  return ALLOWED_TYPES[mime] || null;
}

function extFromPath(filePath) {
  const map = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
  };
  const e = path.extname(filePath).toLowerCase();
  return { mime: map[e] || null, ext: ALLOWED_TYPES[map[e]] || null };
}

function saveBuffer(buf, ext, hint) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const uid  = crypto.randomBytes(8).toString('hex');
  const base = hint ? path.basename(hint).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.[^.]+$/, '') : 'media';
  const name = `${base}_${uid}${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return `${PUBLIC_BASE}/${name}`;
}

const MAX_MEDIA_BYTES = 100 * 1024 * 1024;

function isPrivateOrLocalHost(hostname) {
  const h = (hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  const ipv4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ipv4) {
    const [, a, b] = ipv4.map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

async function downloadUrl(srcUrl, redirectsLeft = 5) {
  const parsed = new URL(srcUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Ungültiges URL-Protokoll: ${parsed.protocol}`);
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error(`Zugriff auf lokale/private Adresse blockiert: ${parsed.hostname}`);
  }
  return new Promise((resolve, reject) => {
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.get(srcUrl, { headers: { 'User-Agent': 'PostizWrapper/1.0' }, timeout: 30000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error('Zu viele Weiterleitungen'));
        const nextUrl = new URL(res.headers.location, srcUrl).toString();
        return downloadUrl(nextUrl, redirectsLeft - 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total > MAX_MEDIA_BYTES) {
          req.destroy(new Error('Remote-Datei zu groß (max. 100 MB)'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve({ buf: Buffer.concat(chunks), ct: (res.headers['content-type'] || '').split(';')[0].trim() }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Download-Timeout nach 30s')));
    req.on('error', reject);
  });
}

function isExternalPassthroughUrl(item) {
  return item.startsWith(PUBLIC_BASE + '/') ||
    item.startsWith('https://storage.googleapis.com/') ||
    item.startsWith('https://drive.google.com/') ||
    item.startsWith('https://lh3.googleusercontent.com/') ||
    item.includes('.trycloudflare.com/');
}

async function loadMediaBuffer(item) {
  let buf, mimeType, ext, hint, source;
  if (item.startsWith('data:')) {
    const m = item.match(/^data:([^;]+);base64,(.+)$/s);
    if (!m) throw new Error('Ungültiges data-URL-Format');
    mimeType = m[1];
    ext = extFromMime(mimeType);
    if (!ext) throw new Error(`Nicht unterstützter MIME-Typ in data-URL: ${mimeType}`);
    buf = Buffer.from(m[2], 'base64');
    hint = 'upload';
    source = 'base64';
  } else if (/^https?:\/\//.test(item)) {
    const r = await downloadUrl(item);
    const urlMatch = item.match(/\.(png|jpe?g|gif|webp|mp4|mov)(\?|$)/i);
    const urlMimeMap = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', mp4:'video/mp4', mov:'video/quicktime' };
    mimeType = extFromMime(r.ct) ? r.ct : (urlMatch ? urlMimeMap[urlMatch[1].toLowerCase()] : null);
    ext = extFromMime(mimeType);
    if (!ext) throw new Error(`Nicht unterstützter Typ: ${r.ct || 'unbekannt'}`);
    buf = r.buf;
    hint = path.basename(item.split('?')[0]) || 'remote';
    source = 'url';
  } else {
    const normalized = path.resolve(item);
    if (!ALLOWED_DIRS.some(d => normalized.startsWith(d))) {
      throw new Error(`Pfad nicht erlaubt: ${normalized}. Erlaubt: ${ALLOWED_DIRS.join(', ')}`);
    }
    const info = extFromPath(normalized);
    if (!info.ext) throw new Error(`Nicht unterstütztes Format: ${path.extname(normalized)}`);
    try { buf = fs.readFileSync(normalized); }
    catch (e) { throw new Error(`Datei nicht lesbar: ${e.message}`); }
    mimeType = info.mime;
    ext = info.ext;
    hint = path.basename(normalized);
    source = normalized;
  }

  if (!buf || buf.length === 0) throw new Error('Datei ist leer');
  if (buf.length > MAX_MEDIA_BYTES) throw new Error('Datei zu groß (max. 100 MB)');
  return { buf, mimeType, ext, hint, source };
}

/**
 * Resolves a single media item to a public wrapper or GCS URL.
 */
async function resolveMediaItem(item) {
  if (item.startsWith(PUBLIC_BASE + '/') || item.startsWith(GCS_PREFIX)) {
    return { url: item, size_bytes: 0, source: 'passthrough' };
  }
  const { buf, mimeType, ext, hint, source } = await loadMediaBuffer(item);
  const useGcs = !!findGcsKeyPath();
  const url = useGcs ? await uploadToGcs(buf, ext, mimeType, hint) : saveBuffer(buf, ext, hint);
  return { url, size_bytes: buf.length, source: useGcs ? 'gcs' : source };
}

/**
 * Resolves an array of media items. Returns { urls: string[], errors: string[] }.
 * Never throws — errors are collected per item.
 */
async function resolveMediaItems(items) {
  const urls   = [];
  const errors = [];
  for (const item of items) {
    try {
      const r = await resolveMediaItem(item);
      urls.push(r.url);
    } catch (e) {
      errors.push(`[${item.slice(0, 60)}]: ${e.message}`);
    }
  }
  return { urls, errors };
}

/**
 * Uploads a buffer to Postiz media library.
 * Returns { id, url } — both required by Postiz post creation API.
 */
async function uploadToPostiz(buf, filename, mimeType) {
  const postizKey = db.getPostizApiKey();
  if (!postizKey) throw new Error('Postiz API key nicht konfiguriert.');

  const boundary = '----FormBoundary' + crypto.randomBytes(8).toString('hex');
  const body = Buffer.concat([
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="' + filename + '"\r\nContent-Type: ' + mimeType + '\r\n\r\n'),
    buf,
    Buffer.from('\r\n--' + boundary + '--\r\n'),
  ]);

  return new Promise((resolve, reject) => {
    const urlObj = new URL(process.env.POSTIZ_BASE_URL || 'http://localhost:4007');
    const lib = urlObj.protocol === 'https:' ? require('https') : require('http');
    const req = lib.request({
      hostname: urlObj.hostname,
      port:     urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
      path:     (process.env.POSTIZ_API_PREFIX || '/api') + '/public/v1/upload',
      method:   'POST',
      headers: {
        'Authorization': postizKey,
        'Content-Type':  'multipart/form-data; boundary=' + boundary,
        'Content-Length': body.length,
      },
    }, res => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        try {
          const d = JSON.parse(raw);
          if (!d.id) throw new Error('Kein id in Postiz-Antwort: ' + raw.slice(0, 200));
          resolve({ id: d.id, url: d.path });
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Resolves a media item (data URL / https URL / local path) to a Postiz media object { id, url }.
 * Uploads to Postiz so the returned id is valid for post creation.
 */
async function resolveAndUploadMedia(item) {
  // Own wrapper uploads and external hosted storage (Google Cloud Storage, Google Drive,
  // Cloudflare tunnels, or any direct HTTPS URL):
  // Postiz accepts any non-null UUID as id and references the URL directly (0 MB on Postiz).
  if (isExternalPassthroughUrl(item)) {
    const uuid = crypto.randomBytes(16).toString('hex')
      .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
    return { id: uuid, url: item };
  }

  const { buf, mimeType, ext } = await loadMediaBuffer(item);
  if (findGcsKeyPath()) {
    const gcsUrl = await uploadToGcs(buf, ext, mimeType, 'post');
    const uuid = crypto.randomBytes(16).toString('hex')
      .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
    return { id: uuid, url: gcsUrl };
  }
  const filename = crypto.randomBytes(8).toString('hex') + ext;
  return uploadToPostiz(buf, filename, mimeType);
}

/**
 * Formats the Postiz API response into the clean success structure.
 * Postiz v1 returns: [{postId, integration}]
 */
function formatScheduleResponse(postizBody, scheduledAt, integrationMap) {
  // Postiz public v1 returns array of {postId, integration (id string)}
  const items = Array.isArray(postizBody) ? postizBody : (postizBody?.posts || []);
  const scheduled_posts = items.map(p => {
    const integId = p.integration || p.integrationId || null;
    const info    = integrationMap?.[integId] || {};
    return {
      platform:     info.platform || 'unknown',
      profile:      info.name || integId || 'unknown',
      post_id:      p.postId || p.id || null,
      scheduled_at: scheduledAt || null,
      media_count:  info.media_count || 0,
    };
  });
  return { success: true, scheduled_posts };
}

// ---------------------------------------------------------------------------

function mountMcpRoutes(app, { requireWrapperKey, proxyToPostiz, applyPolicy, db, apiPrefix }) {

  app.use('/uploads', require('express').static(UPLOAD_DIR, { maxAge: '7d' }));

  function createServer(keyId) {
    const server = new McpServer({
      name: 'Postiz Wrapper',
      version: '2.0.0',
      instructions: [
        'Tools zum Planen und Verwalten von Social-Media-Posts via Postiz.',
        'Für Medien-Uploads: media_paths akzeptiert lokale Pfade (/mnt/data/...), base64-Data-URLs (data:image/png;base64,...) und https-URLs.',
        'Für X/Twitter-Threads: create_thread verwenden. Für alle anderen Plattformen: create_post.',
      ].join(' '),
    });

    async function proxy(method, urlPath, body) {
      const postizKey = db.getPostizApiKey();
      if (!postizKey) throw new Error('Postiz API key nicht konfiguriert.');
      return proxyToPostiz(method, apiPrefix + urlPath, body || {}, postizKey);
    }

    // Das Postiz-Backend hat keine GET-Route für einzelne Posts, und DELETE
    // erwartet die `group`-ID statt der Post-`id`. Beides lässt sich nur über
    // die Listen-Route auflösen, daher hier: Post per `id` über /public/v1/posts
    // suchen (über einen weiten Datumsbereich paginiert) und das volle Objekt
    // (inkl. `group`) zurückgeben.
    async function findPostById(post_id) {
      const wideStart = new Date(Date.now() - 3 * 365 * 24 * 60 * 60 * 1000).toISOString();
      const wideEnd   = new Date(Date.now() + 3 * 365 * 24 * 60 * 60 * 1000).toISOString();
      for (let page = 1; page <= 50; page++) {
        const qs = new URLSearchParams({ page: String(page), limit: '50', startDate: wideStart, endDate: wideEnd });
        const r  = await proxy('GET', `/public/v1/posts?${qs}`, {});
        const posts = r.body?.posts || [];
        const found = posts.find((p) => p.id === post_id);
        if (found) return found;
        if (posts.length < 50) break;
      }
      return null;
    }

    // ── list_integrations ──────────────────────────────────────────────────
    server.tool(
      'list_integrations',
      'Listet alle verbundenen Social-Media-Konten auf. Gibt ID, Name und Plattform zurück. Die integrationId wird beim Erstellen von Posts benötigt.',
      {},
      async () => {
        const r = await proxy('GET', '/public/v1/integrations', {});
        return { content: [{ type: 'text', text: JSON.stringify(r.body, null, 2) }] };
      }
    );

    // ── upload_media ────────────────────────────────────────────────────────
    server.tool(
      'upload_media',
      [
        'Lädt eine oder mehrere Mediendateien hoch und gibt öffentliche URLs zurück.',
        'Jeder Eintrag in file_paths kann sein:',
        '(1) base64 data-URL: "data:image/png;base64,..." — empfohlen wenn ChatGPT Bilder generiert hat,',
        '(2) https-URL: wird heruntergeladen und re-gehostet,',
        '(3) lokaler Serverpfad: /home/..., /tmp/..., /mnt/... — nur wenn die Datei auf dem Wrapper-Server liegt.',
        'Rückgabe: { media_urls: ["https://..."], errors: [...] }',
      ].join(' '),
      {
        file_paths: z.array(z.string()).min(1).max(10)
          .describe('Liste von Medienpfaden/-quellen. Max. 10 Einträge.'),
      },
      async ({ file_paths }) => {
        const { urls, errors } = await resolveMediaItems(file_paths);
        const result = { media_urls: urls };
        if (errors.length > 0) result.errors = errors;
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
    );

    // ── create_post ─────────────────────────────────────────────────────────
    server.tool(
      'create_post',
      [
        'Erstellt oder plant einen Social-Media-Post auf einer oder mehreren Plattformen.',
        'Für X/Twitter-Threads stattdessen create_thread verwenden.',
        'Medien via media_paths übergeben (base64, https-URL oder Serverpfad) — der Wrapper hostet sie automatisch.',
        'Policy-Regeln gelten: gesperrte Kanäle → 403, draft-Kanäle → Entwurfsmodus.',
      ].join(' '),
      {
        integration_ids: z.array(z.string()).min(1)
          .describe('Konto-IDs aus list_integrations. Pro ID wird ein Post erstellt.'),
        content: z.string()
          .describe('Posttext.'),
        type: z.enum(['now', 'schedule', 'draft']).default('now')
          .describe('"now" = sofort, "schedule" = geplant (date erforderlich), "draft" = Entwurf.'),
        post_type: z.enum(['post', 'story']).default('post')
          .describe('Nur für Instagram: "post" oder "story" (Standard: "post"). Stories unterstützen nur ein Bild.'),
        title: z.string().optional()
          .describe('Titel des Posts (wichtig für YouTube: Pflichtfeld, max. 100 Zeichen).'),
        date: z.string().optional()
          .describe('ISO-8601 Datum, z.B. "2026-06-19T16:00:00.000Z". Nur bei type="schedule".'),
        media_paths: z.array(z.string()).optional()
          .describe([
            'Mediendateien für den Post. Akzeptiert:',
            '• base64 data-URL: "data:image/png;base64,..." (von ChatGPT generierte Bilder so übergeben)',
            '• https-URL: wird heruntergeladen',
            '• Serverpfad: /mnt/data/bild.png, /home/finn/bild.png usw.',
          ].join(' ')),
        image_urls: z.array(z.string()).optional()
          .describe('Bereits öffentliche Bild-URLs (Legacy-Feld). Alternativ media_paths verwenden.'),
        short_link: z.boolean().default(false).optional()
          .describe('URLs im Post als Kurzlink.'),
        tags: z.array(z.string()).default([]).optional()
          .describe('Optionale Tags.'),
      },
      async ({ integration_ids, content, type = 'now', post_type = 'post', title, date, media_paths, image_urls, short_link = false, tags = [] }) => {

        // The public integrations endpoint returns the provider as `identifier`.
        // Resolve every requested account before uploading media or creating posts.
        let integrations;
        try {
          integrations = await proxy('GET', '/public/v1/integrations', {});
        } catch (e) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({
            error: 'Plattformen konnten nicht ermittelt werden: Integrationen sind nicht erreichbar.',
          }) }] };
        }
        if (!Number.isInteger(integrations?.status) || integrations.status < 200 ||
            integrations.status >= 300 || !Array.isArray(integrations.body)) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({
            error: 'Plattformen konnten nicht ermittelt werden: Ungültige Antwort der Integrationen.',
          }) }] };
        }
        const providers = new Map(integrations.body
          .filter(integration => typeof integration?.id === 'string' &&
            typeof integration.identifier === 'string' && integration.identifier.length > 0)
          .map(integration => [integration.id, integration.identifier]));
        const missingIds = integration_ids.filter(id => !providers.has(id));
        if (missingIds.length > 0) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({
            error: 'Plattform für mindestens eine Integration nicht gefunden.',
            integration_ids: missingIds,
          }) }] };
        }

        // Resolve media_paths → Postiz media objects {id, url}
        let resolvedMedia = [];
        let mediaErrors   = [];
        const allSources  = [...(media_paths || []), ...(image_urls || [])];
        for (const src of allSources) {
          try {
            const m = await resolveAndUploadMedia(src);
            resolvedMedia.push(m);
          } catch (e) {
            mediaErrors.push('[' + src.slice(0, 60) + ']: ' + e.message);
          }
        }

        const allUrls = resolvedMedia.map(m => m.url);
        const image   = resolvedMedia.map(m => ({ id: m.id, url: m.url, path: m.url }));

        const value = [{ content, image }];

        // Postiz always requires a date field
        const effectiveDate = date || new Date().toISOString();

        const body = {
          type,
          date: effectiveDate,
          shortLink: short_link,
          tags,
          posts: integration_ids.map(id => {
            const provider = providers.get(id);
            let settings;
            if (provider === 'instagram' || provider === 'instagram-standalone') {
              settings = { __type: provider, post_type };
            } else if (provider === 'youtube') {
              const ytTitle = (title || content.split('\n')[0] || 'Short').trim().slice(0, 100);
              settings = {
                __type: 'youtube',
                title: ytTitle.length >= 2 ? ytTitle : (ytTitle + '..'),
                type: 'public',
              };
            } else {
              settings = { who_can_reply_post: 'everyone' };
            }
            return { integration: { id }, value, settings };
          }),
        };

        const policyResult = applyPolicy(body, '/public/v1/posts', keyId);
        if (policyResult.blocked) {
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({
              error: 'Post durch Policy blockiert',
              blockedChannels: policyResult.blockedChannels,
            }, null, 2) }],
          };
        }

        const r      = await proxy('POST', '/public/v1/posts', policyResult.body);

        // Non-2xx → report the actual Postiz error
        if (r.status < 200 || r.status >= 300) {
          const errResult = {
            success: false,
            error: 'Postiz returned HTTP ' + r.status,
            postiz_response: r.body,
          };
          if (mediaErrors.length > 0) errResult.media_warnings = mediaErrors;
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(errResult, null, 2) }] };
        }

        // Build integration map for response enrichment
        const integMap = {};
        integration_ids.forEach(id => {
          integMap[id] = { media_count: allUrls.length };
        });
        const result = formatScheduleResponse(r.body, effectiveDate, integMap);
        if (mediaErrors.length > 0) result.media_warnings = mediaErrors;
        try {
          const createdIds = (result.scheduled_posts || []).map(p => p.post_id).filter(Boolean);
          trackGcsPosts(allUrls, createdIds, effectiveDate);
          scheduleNextGcsCleanup();
        } catch (e) { console.error('[gcs-track] Fehler:', e.message); }

        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
    );

    // ── create_thread ────────────────────────────────────────────────────────
    server.tool(
      'create_thread',
      [
        'Erstellt einen X/Twitter-Thread: mehrere Tweets in Folge, jeder mit eigenem Text und eigenen Bildern.',
        'Für Nostr, LinkedIn, etc. stattdessen create_post verwenden (unterstützt mehrere Bilder in einem Post).',
        'Medien pro Tweet via media_paths (base64, https-URL, Serverpfad) ODER image_urls (bereits gehostete URLs vom upload_media-Tool — kein Re-Hosting).',
      ].join(' '),
      {
        integration_id: z.string()
          .describe('ID des X/Twitter-Kontos aus list_integrations.'),
        type: z.enum(['now', 'schedule', 'draft']).default('now')
          .describe('"now" = sofort, "schedule" = geplant, "draft" = Entwurf.'),
        date: z.string().optional()
          .describe('ISO-8601 Datum für den Thread. Nur bei type="schedule".'),
        posts: z.array(z.object({
          content: z.string()
            .describe('Text dieses Tweets.'),
          media_paths: z.array(z.string()).optional()
            .describe('Medien für diesen Tweet (base64, https-URL oder Serverpfad). Max. 4 Bilder pro Tweet.'),
          image_urls: z.array(z.string()).optional()
            .describe('Bereits öffentliche Bild-URLs (z. B. vom upload_media-Tool). Werden ohne Re-Hosting direkt referenziert.'),
        })).min(1).max(25)
          .describe('Die einzelnen Tweets des Threads. Reihenfolge = Reihenfolge im Thread.'),
        short_link: z.boolean().default(false).optional()
          .describe('URLs als Kurzlink.'),
        tags: z.array(z.string()).default([]).optional()
          .describe('Optionale Tags.'),
      },
      async ({ integration_id, type = 'now', date, posts, short_link = false, tags = [] }) => {

        // Resolve all media for all thread posts
        const value = [];
        const allMediaErrors = [];

        for (const post of posts) {
          let image = [];
          const sources = [...(post.media_paths || []), ...(post.image_urls || [])].slice(0, 4);
          for (const src of sources) {
            try {
              const m = await resolveAndUploadMedia(src);
              image.push({ id: m.id, url: m.url, path: m.url });
            } catch (e) {
              allMediaErrors.push('[' + src.slice(0, 60) + ']: ' + e.message);
            }
          }
          value.push({ content: post.content, image });
        }

        const effectiveDate = date || new Date().toISOString();

        const body = {
          type,
          date: effectiveDate,
          shortLink: short_link,
          tags,
          posts: [{
            integration: { id: integration_id },
            value,
            settings: { who_can_reply_post: 'everyone' },
          }],
        };

        const policyResult = applyPolicy(body, '/public/v1/posts', keyId);
        if (policyResult.blocked) {
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({
              error: 'Thread durch Policy blockiert',
              blockedChannels: policyResult.blockedChannels,
            }, null, 2) }],
          };
        }

        const r = await proxy('POST', '/public/v1/posts', policyResult.body);

        // Non-2xx → report the actual Postiz error
        if (r.status < 200 || r.status >= 300) {
          const errResult = {
            success: false,
            error: 'Postiz returned HTTP ' + r.status,
            postiz_response: r.body,
          };
          if (allMediaErrors.length > 0) errResult.media_warnings = allMediaErrors;
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(errResult, null, 2) }] };
        }

        const created = Array.isArray(r.body) ? r.body : (r.body?.posts || []);
        const firstPost = created[0] || {};
        const result = {
          success: true,
          thread: {
            integration_id,
            tweet_count: posts.length,
            scheduled_at: effectiveDate,
            post_id: firstPost.postId || firstPost.id || null,
          },
        };
        if (allMediaErrors.length > 0) result.media_warnings = allMediaErrors;
        try {
          const threadUrls = value.flatMap(v => (v.image || []).map(img => img.url)).filter(Boolean);
          const createdIds = created.map(p => p.postId || p.id).filter(Boolean);
          trackGcsPosts(threadUrls, createdIds, effectiveDate);
          scheduleNextGcsCleanup();
        } catch (e) { console.error('[gcs-track] Fehler:', e.message); }

        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
    );


    // ── get_channel_policies ─────────────────────────────────────────────────
    server.tool(
      'get_channel_policies',
      'Zeigt für jeden verbundenen Account, ob Postings direkt veröffentlicht werden (auto), als Entwurf gespeichert werden (draft) oder blockiert sind (blocked). Vor dem Schedulen aufrufen um sicherzustellen dass der Channel auf auto steht.',
      {},
      async () => {
        const r = await proxy('GET', '/public/v1/integrations', {});
        const integrations = Array.isArray(r.body) ? r.body : [];
        const result = integrations.map(i => ({
          id:       i.id,
          name:     i.name,
          platform: i.identifier,
          policy:   db.getKeyChannelPolicy(keyId, i.id),
        }));
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
    );

    // ── list_posts ───────────────────────────────────────────────────────────
    server.tool(
      'list_posts',
      'Listet geplante und veröffentlichte Posts im angegebenen Zeitraum auf. Standard: heute bis +60 Tage.',
      {
        page: z.number().int().min(1).default(1).optional(),
        limit: z.number().int().min(1).max(50).default(20).optional(),
        start_date: z.string().optional()
          .describe('ISO-8601 Startdatum. Standard: heute 00:00 UTC.'),
        end_date: z.string().optional()
          .describe('ISO-8601 Enddatum. Standard: heute +60 Tage.'),
      },
      async ({ page = 1, limit = 20, start_date, end_date }) => {
        const now = new Date();
        const sd  = start_date || new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
        const ed  = end_date   || new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000).toISOString();
        const qs  = new URLSearchParams({ page: String(page), limit: String(limit), startDate: sd, endDate: ed });
        const r   = await proxy('GET', `/public/v1/posts?${qs}`, {});
        return { content: [{ type: 'text', text: JSON.stringify(r.body, null, 2) }] };
      }
    );

    // ── get_post ─────────────────────────────────────────────────────────────
    server.tool(
      'get_post',
      'Ruft Details zu einem einzelnen Post ab.',
      { post_id: z.string() },
      async ({ post_id }) => {
        const post = await findPostById(post_id);
        if (!post) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'Post nicht gefunden', post_id }, null, 2) }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify(post, null, 2) }] };
      }
    );

    // ── delete_post ──────────────────────────────────────────────────────────
    server.tool(
      'delete_post',
      'Löscht einen geplanten Post.',
      { post_id: z.string() },
      async ({ post_id }) => {
        const post = await findPostById(post_id);
        if (!post) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'Post nicht gefunden, kann nicht gelöscht werden', post_id }, null, 2) }] };
        }
        const r = await proxy('DELETE', `/public/v1/posts/group/${encodeURIComponent(post.group)}`, {});
        return { content: [{ type: 'text', text: JSON.stringify(r.body, null, 2) }] };
      }
    );

    // ── get_analytics_summary ─────────────────────────────────────────────────
    server.tool(
      'get_analytics_summary',
      'Liefert eine aggregierte Übersicht über Posts im Zeitraum: Gesamt, nach Status, Plattform, Account, Tag. Standard: letzte 30 Tage.',
      {
        start_date: z.string().optional().describe('ISO-8601 Startdatum. Standard: -30 Tage.'),
        end_date:   z.string().optional().describe('ISO-8601 Enddatum. Standard: morgen.'),
      },
      async ({ start_date, end_date }) => {
        const now = new Date();
        const sd  = start_date || new Date(now.getTime() - 30 * 86400 * 1000).toISOString();
        const ed  = end_date   || new Date(now.getTime() +      86400 * 1000).toISOString();

        const allPosts = [];
        let page = 1;
        while (true) {
          const qs = new URLSearchParams({ page: String(page), limit: '100', startDate: sd, endDate: ed });
          const r  = await proxy('GET', `/public/v1/posts?${qs}`, {});
          const posts = r.body?.posts || [];
          allPosts.push(...posts);
          if (posts.length < 100 || page >= 10) break;
          page++;
        }

        const byState = {}, byPlatform = {}, byAccount = {}, byDay = {};
        for (const post of allPosts) {
          const state    = post.state || 'UNKNOWN';
          const platform = post.integration?.providerIdentifier || 'unknown';
          const accId    = post.integration?.id;
          const accName  = post.integration?.name || accId || 'Unknown';

          byState[state] = (byState[state] || 0) + 1;

          if (!byPlatform[platform]) byPlatform[platform] = { platform, total: 0, published: 0, errors: 0, draft: 0, queue: 0 };
          byPlatform[platform].total++;
          if      (state === 'PUBLISHED') byPlatform[platform].published++;
          else if (state === 'ERROR')     byPlatform[platform].errors++;
          else if (state === 'DRAFT')     byPlatform[platform].draft++;
          else if (state === 'QUEUE')     byPlatform[platform].queue++;

          if (accId) {
            if (!byAccount[accId]) byAccount[accId] = { id: accId, name: accName, platform, total: 0, published: 0, errors: 0 };
            byAccount[accId].total++;
            if      (state === 'PUBLISHED') byAccount[accId].published++;
            else if (state === 'ERROR')     byAccount[accId].errors++;
          }

          const day = (post.publishDate || '').slice(0, 10);
          if (day) byDay[day] = (byDay[day] || 0) + 1;
        }

        return { content: [{ type: 'text', text: JSON.stringify({
          period:      { start: sd, end: ed },
          total:       allPosts.length,
          by_state:    byState,
          by_platform: Object.values(byPlatform).sort((a, b) => b.total - a.total),
          by_account:  Object.values(byAccount).sort((a, b) => b.total - a.total),
          by_day:      Object.entries(byDay).sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, count })),
        }, null, 2) }] };
      }
    );

    // ── get_channel_analytics ─────────────────────────────────────────────────
    server.tool(
      'get_channel_analytics',
      'Zeigt detaillierte Statistiken pro Kanal: Posts, Erfolgsrate, letzte Aktivität. Standard: letzte 90 Tage.',
      {
        start_date:     z.string().optional().describe('ISO-8601 Startdatum. Standard: -90 Tage.'),
        end_date:       z.string().optional().describe('ISO-8601 Enddatum. Standard: morgen.'),
        integration_id: z.string().optional().describe('Nur diesen Account anzeigen.'),
      },
      async ({ start_date, end_date, integration_id }) => {
        const now = new Date();
        const sd  = start_date || new Date(now.getTime() - 90 * 86400 * 1000).toISOString();
        const ed  = end_date   || new Date(now.getTime() +      86400 * 1000).toISOString();

        const allPosts = [];
        let page = 1;
        while (true) {
          const qs = new URLSearchParams({ page: String(page), limit: '100', startDate: sd, endDate: ed });
          const r  = await proxy('GET', `/public/v1/posts?${qs}`, {});
          const posts = r.body?.posts || [];
          allPosts.push(...posts);
          if (posts.length < 100 || page >= 10) break;
          page++;
        }

        const accounts = {};
        for (const post of allPosts) {
          const accId = post.integration?.id;
          if (!accId || (integration_id && accId !== integration_id)) continue;
          if (!accounts[accId]) {
            accounts[accId] = {
              id: accId, name: post.integration?.name || accId,
              platform: post.integration?.providerIdentifier || 'unknown',
              total: 0, published: 0, errors: 0, draft: 0, queue: 0,
              last_post: null, published_urls: [],
            };
          }
          const acc = accounts[accId], state = post.state || 'UNKNOWN';
          acc.total++;
          if      (state === 'PUBLISHED') { acc.published++; if (post.publishDate && (!acc.last_post || post.publishDate > acc.last_post)) acc.last_post = post.publishDate; if (post.releaseURL) acc.published_urls.push(post.releaseURL); }
          else if (state === 'ERROR')     acc.errors++;
          else if (state === 'DRAFT')     acc.draft++;
          else if (state === 'QUEUE')     acc.queue++;
        }

        return { content: [{ type: 'text', text: JSON.stringify({
          period: { start: sd, end: ed },
          channels: Object.values(accounts).sort((a, b) => b.total - a.total).map(acc => ({
            ...acc,
            success_rate:   acc.total > 0 ? Math.round(acc.published / acc.total * 100) + '%' : 'n/a',
            published_urls: acc.published_urls.slice(-5),
          })),
        }, null, 2) }] };
      }
    );

    return server;
  }

  app.all('/mcp', requireWrapperKey, async (req, res) => {
    const server    = createServer(req.apiKeyId || null);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[mcp] Fehler:', err.message);
      if (!res.headersSent) res.status(500).json({ error: 'Interner MCP-Fehler' });
    }
  });

  let _gcsCleanupTimer = null;
  let _gcsCleanupRunning = false;
  const MAX_TIMEOUT_MS = 2147483647; // ~24.8 days (Node.js setTimeout cap)

  function scheduleNextGcsCleanup(delayOverrideMs = null) {
    if (_gcsCleanupTimer) {
      clearTimeout(_gcsCleanupTimer);
      _gcsCleanupTimer = null;
    }
    if (!findGcsKeyPath()) return;
    const pending = readGcsCleanupList();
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
    const cappedDelay = Math.min(delayMs, MAX_TIMEOUT_MS);
    _gcsCleanupTimer = setTimeout(() => { runGcsCleanup(); }, cappedDelay);
    _gcsCleanupTimer.unref();
  }

  async function runGcsCleanup() {
    if (_gcsCleanupRunning || !findGcsKeyPath()) return;
    const pending = readGcsCleanupList();
    if (pending.length === 0) return;
    const postizKey = db.getPostizApiKey();
    if (!postizKey) return;

    const nowMs = Date.now();
    const dueItems = pending.filter(item => {
      const pubMs = new Date(item.publishDate || item.createdAt || 0).getTime();
      return !Number.isFinite(pubMs) || nowMs >= pubMs + 60 * 1000;
    });
    if (dueItems.length === 0) {
      scheduleNextGcsCleanup();
      return;
    }

    _gcsCleanupRunning = true;
    try {
      const neededIds = new Set(
        dueItems.flatMap(i => Array.isArray(i.postIds) ? i.postIds : [])
      );
      const pubTimes = dueItems
        .map(i => new Date(i.publishDate || i.createdAt || nowMs).getTime())
        .filter(Number.isFinite);
      const minPub = Math.min(...pubTimes, nowMs);
      const maxPub = Math.max(...pubTimes, nowMs);
      const startIso = new Date(minPub - 24 * 60 * 60 * 1000).toISOString();
      const endIso   = new Date(maxPub + 24 * 60 * 60 * 1000).toISOString();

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

      // If any due post was manually moved outside the narrow window, look it up once across +-120d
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
        const allPublished = ids.length > 0 &&
          ids.every(id => postInfo.get(id)?.state === 'PUBLISHED');

        if (allPublished || ageDays > 95) {
          try {
            await deleteFromGcs(item.objectName);
            deletedObjects.add(item.objectName);
            console.log(`[gcs-cleanup] Gelöscht: ${item.objectName} (published=${allPublished})`);
          } catch (err) {
            console.error(`[gcs-cleanup] Löschfehler für ${item.objectName}:`, err.message);
            retryDelayMs = Math.min(retryDelayMs ?? Infinity, 5 * 60 * 1000);
          }
        } else {
          const pendingInfos = ids
            .map(id => postInfo.get(id))
            .filter(info => info && info.state !== 'PUBLISHED');
          const futureDates = pendingInfos
            .filter(info => info.publishDate)
            .map(info => new Date(info.publishDate).getTime())
            .filter(ms => Number.isFinite(ms) && ms > nowMs);

          if (futureDates.length > 0) {
            updatedDates.set(item.objectName, new Date(Math.max(...futureDates)).toISOString());
          } else {
            // Only retry every 5 min if still QUEUE/UNKNOWN; for DRAFT/ERROR back off to 24h
            const hasActiveQueue = pendingInfos.some(i => i.state === 'QUEUE' || i.state === 'UNKNOWN');
            const backoff = hasActiveQueue ? 5 * 60 * 1000 : 24 * 60 * 60 * 1000;
            retryDelayMs = Math.min(retryDelayMs ?? Infinity, backoff);
          }
        }
      }

      // Merge-on-write so concurrent create_post / create_thread entries are never lost
      const fresh = readGcsCleanupList();
      const merged = fresh
        .filter(item => !deletedObjects.has(item.objectName))
        .map(item => updatedDates.has(item.objectName)
          ? { ...item, publishDate: updatedDates.get(item.objectName) }
          : item);
      writeGcsCleanupList(merged);

      if (merged.length > 0) {
        scheduleNextGcsCleanup(retryDelayMs);
      }
    } catch (err) {
      console.error('[gcs-cleanup] Fehler:', err.message);
      scheduleNextGcsCleanup(5 * 60 * 1000);
    } finally {
      _gcsCleanupRunning = false;
    }
  }

  scheduleNextGcsCleanup();

  console.log('[mcp] Endpoint bereit: /mcp');
}

module.exports = { mountMcpRoutes };
