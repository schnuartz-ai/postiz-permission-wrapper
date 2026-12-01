'use strict';
const express      = require('express');
const session      = require('express-session');
const bcrypt       = require('bcrypt');
const http         = require('http');
const https        = require('https');
const path         = require('path');
const db           = require('./db');
const { applyPolicy }    = require('./policy');
const { trackPostMutation } = require('./post-tracking');
const { campaignMutation, authorizeCampaignRequest } = require('./campaign-policy');
const { assertNewPosts, authorizePostMutation, authorizePostDeletion, authorizeMoves } = require('./mutation-policy');
const adminRoutes        = require('./admin-routes');
const { deleteMedia } = require('./media-library');
const { mountMcpRoutes } = require('./mcp-server');
const oauthRoutes       = require('./oauth-routes');

const PORT        = parseInt(process.env.PORT || '3001', 10);
const HOST        = process.env.HOST || '127.0.0.1';
const POSTIZ_BASE = process.env.POSTIZ_BASE_URL || 'http://localhost:4007';
const API_PREFIX  = process.env.POSTIZ_API_PREFIX || '/api';

function requireWrapperKey(req, res, next) {
  const auth = req.headers['authorization'] || '';
  const raw  = auth.startsWith('Bearer ') ? auth.slice(7)
             : auth                        ? auth
             : (req.query.key || '');

  const apiKey = db.getApiKeyByValue(raw);
  if (!apiKey) {
    res.set('WWW-Authenticate',
      'Bearer resource_metadata="https://postiz.clavastack.com/wrapper/.well-known/oauth-authorization-server"');
    return res.status(401).json({ error: 'Invalid or missing Authorization header' });
  }
  req.apiKeyId   = apiKey.id;
  req.apiKeyName = apiKey.name;
  next();
}

function proxyToPostiz(method, urlPath, body, postizKey) {
  const base    = new URL(POSTIZ_BASE);
  const hasBody = body && method !== 'GET' && method !== 'HEAD' && Object.keys(body).length > 0;
  const bodyStr = hasBody ? JSON.stringify(body) : null;

  const options = {
    hostname: base.hostname,
    port:     base.port || (base.protocol === 'https:' ? 443 : 80),
    path:     urlPath,
    method,
    headers: {
      'Authorization': postizKey,
      'Content-Type':  'application/json',
      'Accept':        'application/json',
    },
  };
  if (bodyStr) options.headers['Content-Length'] = Buffer.byteLength(bodyStr);

  const lib = base.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = lib.request(options, (res) => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(raw); } catch { parsed = { raw }; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function bootstrap() {
  db.getDb();

  const initialPw = process.env.INITIAL_ADMIN_PASSWORD;
  if (initialPw) {
    if (!db.getAdminPasswordHash()) {
      const hash = await bcrypt.hash(initialPw, 12);
      db.setAdminPasswordHash(hash);
      console.log('[bootstrap] Initial admin password stored');
    }
    delete process.env.INITIAL_ADMIN_PASSWORD;
  }

  const SQLiteStore = require('connect-sqlite3')(session);
  const store = new SQLiteStore({
    db:  'sessions',
    dir: path.join(__dirname, 'data'),
  });

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  app.use(session({
    store,
    secret:            db.getSessionSecret(),
    resave:            false,
    saveUninitialized: false,
    name:              'pwsid',
    cookie: {
      httpOnly:  true,
      secure:    true,
      sameSite:  'strict',
      maxAge:    24 * 60 * 60 * 1000,
    },
  }));

  app.use('/', oauthRoutes);
  app.use('/admin', adminRoutes);


  // Multipart uploads share the same MIME checks and bounded streaming as MCP.
  {
    const multer = require('multer');
    const fs = require('node:fs');
    const os = require('node:os');
    const { TYPES, MAX_LIMIT, stage } = require('./media');
    const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'postiz-ingress-'));
    const upload = multer({
      dest: uploadDir,
      limits: { fileSize: MAX_LIMIT, files: 10, fields: 0, parts: 10 },
      fileFilter: (_req, file, cb) => cb(null, Object.hasOwn(TYPES, file.mimetype)),
    }).array('files', 10);
    app.post('/upload', requireWrapperKey, (req, res) => {
      upload(req, res, async error => {
        if (error) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: 'Invalid multipart media upload' });
        if (!req.files?.length) return res.status(400).json({ error: 'No supported files received' });
        const media_urls = [], errors = [];
        for (const [index, file] of req.files.entries()) {
          try {
            const media = await stage(fs.createReadStream(file.path), file.mimetype, AbortSignal.timeout(5 * 60 * 1000));
            media_urls.push(media.url);
          } catch (error) { errors.push('Media ' + (index + 1) + ': ' + error.message); }
          finally { await fs.promises.unlink(file.path).catch(() => {}); }
        }
        res.status(media_urls.length ? 200 : 400).json({ media_urls, ...(errors.length ? { errors } : {}) });
      });
    });
  }

  mountMcpRoutes(app, { requireWrapperKey, proxyToPostiz, applyPolicy, db, apiPrefix: API_PREFIX });

  app.post('/public/v1/posts', requireWrapperKey, async (req, res) => {
    const postizKey = db.getPostizApiKey();
    if (!postizKey)
      return res.status(503).json({ error: 'Postiz API key not configured. Set it in the admin UI.' });

    try {
      try { assertNewPosts(req.body); } catch (error) { return res.status(403).json({ error: error.message }); }
      const result = applyPolicy(req.body, req.path, req.apiKeyId);
      if (result.blocked) {
        return res.status(403).json({
          error: 'Post blocked by permission policy.',
          blockedChannels: result.blockedChannels || [],
        });
      }
      const upstream = await trackPostMutation(db, req.apiKeyId, 'POST', '/public/v1/posts', result.body,
        () => proxyToPostiz('POST', API_PREFIX + '/public/v1/posts', result.body, postizKey));
      res.status(upstream.status).json(upstream.body);
    } catch (err) {
      console.error('[proxy] POST /public/v1/posts error:', err.message);
      res.status(502).json({ error: 'Upstream error' });
    }
  });

  app.all('/public/v1/*', requireWrapperKey, async (req, res) => {
    const postizKey = db.getPostizApiKey();
    if (!postizKey)
      return res.status(503).json({ error: 'Postiz API key not configured. Set it in the admin UI.' });

    try {
      // Do not let the generic REST proxy bypass the MCP mutation checks.
      // Only explicitly understood writes may use the organization-wide key.
      const proxy = (method, url, body) => proxyToPostiz(method, API_PREFIX + url, body, postizKey);
      const policyFor = id => db.getKeyChannelPolicy(req.apiKeyId, id);
      let deleteRoute;
      if (!['GET', 'HEAD'].includes(req.method)) {
        const media = req.method === 'DELETE' && req.path.match(/^[/]public[/]v1[/]media[/]([a-zA-Z0-9_-]{1,128})$/);
        if (media) {
          const result = await deleteMedia(db, req.apiKeyId, proxy, media[1]);
          return res.status(result.status).json(result.body);
        }
        try {
          if (campaignMutation(req.method, req.path)) {
            await authorizeCampaignRequest(db, req.apiKeyId, proxy, req.method, req.path, req.body);
          } else if (req.method === 'POST' && req.path === '/public/v1/posts/reschedule') {
            await authorizeMoves(proxy, policyFor, req.body?.moves);
          } else {
            const match = req.path.match(/^\/public\/v1\/posts\/([^/]+)(?:\/(settings|engagements|status|release-id))?$/);
            if (match && req.method === 'DELETE' && !match[2]) {
              deleteRoute = await authorizePostDeletion(proxy, policyFor, decodeURIComponent(match[1]));
            } else if (match && req.method === 'PUT' && match[2]) {
              await authorizePostMutation(proxy, policyFor, decodeURIComponent(match[1]), {
                settings: match[2] === 'settings' ? req.body?.settings : undefined,
                engagements: match[2] === 'engagements' ? req.body : undefined,
              });
            } else if (!(req.method === 'POST' && ['/public/v1/upload-from-url', '/public/v1/generate-video', '/public/v1/video/function', '/public/v1/clipping'].includes(req.path))) {
              return res.status(403).json({ error: 'Mutation not explicitly authorized by wrapper' });
            }
          }
        } catch (error) { return res.status(403).json({ error: error.message }); }
      }
      const upstream = await trackPostMutation(db, req.apiKeyId, req.method, req.path, req.body,
        () => proxyToPostiz(req.method, API_PREFIX + (deleteRoute || req.url), deleteRoute ? {} : req.body, postizKey));
      res.status(upstream.status).json(upstream.body);
    } catch (err) {
      console.error('[proxy] ' + req.method + ' ' + req.path + ' error:', err.message);
      res.status(502).json({ error: 'Upstream error' });
    }
  });

  app.use((req, res) => res.status(404).json({ error: 'Not found' }));

  app.listen(PORT, HOST, () => {
    console.log('[server] Postiz Permission Wrapper listening on ' + HOST + ':' + PORT);
  });
}

bootstrap().catch(err => {
  console.error('[bootstrap] Fatal:', err);
  process.exit(1);
});
