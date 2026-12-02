'use strict';
const express  = require('express');
const bcrypt   = require('bcrypt');
const fs       = require('fs');
const http     = require('http');
const path     = require('path');
const db       = require('./db');
const { validatePeriod, aggregate } = require('./analytics');
const { GCS_BUCKET, findGcsKeyPath } = require('./gcs-staging');

const updates  = require('./admin-updates');

const router = express.Router();

const POSTIZ_BASE_URL = process.env.POSTIZ_BASE_URL || 'http://localhost:4007';
const BASE_PATH       = process.env.WRAPPER_BASE_PATH || '';
const API_PREFIX      = process.env.POSTIZ_API_PREFIX || '/api';

// ── Auth middleware ───────────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  if (req.session?.adminAuthenticated) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  res.redirect(`${BASE_PATH}/admin/login`);
}

// ── Pages ─────────────────────────────────────────────────────────────────────
router.get('/login', (req, res) => {
  if (req.session?.adminAuthenticated) return res.redirect(`${BASE_PATH}/admin`);
  res.sendFile('login.html', { root: path.join(__dirname, 'public') });
});

router.get('/', requireAdmin, (req, res) => {
  res.sendFile('index.html', { root: path.join(__dirname, 'public') });
});

// ── Auth actions ──────────────────────────────────────────────────────────────
router.post('/login', express.json(), express.urlencoded({ extended: false }), async (req, res) => {
  const password = (req.body.password || '').toString().trim();
  if (!password) return res.status(400).json({ error: 'Password required' });

  const hash = db.getAdminPasswordHash();
  if (!hash) return res.status(503).json({ error: 'Admin password not configured' });

  const valid = await bcrypt.compare(password, hash);
  if (!valid) return res.status(401).json({ error: 'Invalid password' });

  req.session.adminAuthenticated = true;
  res.json({ ok: true });
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

// Only admin sessions may invoke maintenance; MCP/API keys cannot use it.
router.get('/api/updates', requireAdmin, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const csrf = updates.csrfToken(req.session);
  const [wrapper, postiz] = await Promise.all(['wrapper', 'postiz'].map(target => updates.status(target)));
  req.session.save(error => {
    if (error) return res.status(503).json({ error: 'Session could not be saved' });
    res.json({ csrf, wrapper, postiz });
  });
});

router.post('/api/updates/:target', requireAdmin, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!Object.hasOwn(updates.targets, req.params.target)) return res.status(404).json({ error: 'Unbekanntes Update-Ziel' });
  if (!updates.verifyCsrf(req.session, req.get('X-Update-CSRF'))) return res.status(403).json({ error: 'Ungültige Sicherheitsprüfung. Einstellungen neu laden.' });
  try {
    const result = await updates.start(req.params.target);
    console.info('[admin] GitHub update requested:', req.params.target);
    res.status(202).json(result);
  } catch (error) {
    res.status(error.status || 503).json({ error: error.message });
  }
});

// ── API: GCS Staging Key upload / status / delete ─────────────────────────────
router.get('/api/gcs-key', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const csrf = updates.csrfToken(req.session);
  const keyPath = findGcsKeyPath();
  let configured = false;
  let clientEmail = null;
  if (keyPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
      configured = Boolean(parsed?.client_email && parsed?.private_key);
      clientEmail = parsed?.client_email || null;
    } catch { /* ignore unreadable key */ }
  }
  req.session.save(error => {
    if (error) return res.status(503).json({ error: 'Session could not be saved' });
    res.json({ configured, clientEmail, bucket: GCS_BUCKET, csrf });
  });
});

router.post('/api/gcs-key', requireAdmin, express.json({ limit: '128kb' }), (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!updates.verifyCsrf(req.session, req.get('X-Update-CSRF'))) {
    return res.status(403).json({ error: 'Ungültige Sicherheitsprüfung. Einstellungen neu laden.' });
  }
  const raw = req.body?.jsonContent;
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return res.status(400).json({ error: 'Ungültiges JSON-Format.' });
  }
  if (!parsed || parsed.type !== 'service_account' ||
      typeof parsed.client_email !== 'string' || !parsed.client_email.includes('@') ||
      typeof parsed.private_key !== 'string' || !parsed.private_key.includes('BEGIN PRIVATE KEY')) {
    return res.status(400).json({ error: 'Keine gültige Google Service-Account-JSON-Datei (type=service_account, client_email, private_key erforderlich).' });
  }
  const targetPath = path.join(__dirname, 'data', 'gcs-staging-key.json');
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, JSON.stringify(parsed, null, 2), { mode: 0o600 });
  try { fs.chmodSync(targetPath, 0o600); } catch { /* Windows fallback */ }
  console.info('[admin] GCS staging key uploaded for:', parsed.client_email);
  res.json({ ok: true, configured: true, clientEmail: parsed.client_email, bucket: GCS_BUCKET });
});

router.delete('/api/gcs-key', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!updates.verifyCsrf(req.session, req.get('X-Update-CSRF'))) {
    return res.status(403).json({ error: 'Ungültige Sicherheitsprüfung. Einstellungen neu laden.' });
  }
  const targetPath = path.join(__dirname, 'data', 'gcs-staging-key.json');
  try { if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath); } catch (e) {
    return res.status(500).json({ error: 'Schlüssel konnte nicht gelöscht werden: ' + e.message });
  }
  res.json({ ok: true, configured: false });
});

// ── API: Change password ──────────────────────────────────────────────────────
router.post('/api/change-password', requireAdmin, express.json(), async (req, res) => {
  const currentPassword = (req.body?.currentPassword || '').toString();
  const newPassword     = (req.body?.newPassword     || '').toString();
  const confirmPassword = (req.body?.confirmPassword || '').toString();

  if (!currentPassword || !newPassword || !confirmPassword)
    return res.status(400).json({ error: 'Alle drei Felder sind erforderlich.' });
  if (newPassword.length < 12)
    return res.status(400).json({ error: 'Neues Passwort muss mindestens 12 Zeichen haben.' });
  if (newPassword !== confirmPassword)
    return res.status(400).json({ error: 'Neues Passwort und Bestätigung stimmen nicht überein.' });

  const hash = db.getAdminPasswordHash();
  if (!hash) return res.status(503).json({ error: 'Kein Passwort konfiguriert.' });

  const valid = await bcrypt.compare(currentPassword, hash);
  if (!valid) return res.status(401).json({ error: 'Aktuelles Passwort ist falsch.' });

  const newHash = await bcrypt.hash(newPassword, 12);
  db.setAdminPasswordHash(newHash);

  req.session.destroy(() => {
    res.json({ ok: true, message: 'Passwort geändert. Bitte neu einloggen.' });
  });
});

// ── API: Postiz key ───────────────────────────────────────────────────────────
router.post('/api/postiz-key', requireAdmin, express.json(), (req, res) => {
  const key = (req.body?.key || '').toString().trim();
  if (!key) return res.status(400).json({ error: 'key is required' });
  db.setPostizApiKey(key);
  res.json({ ok: true });
});

// ── API: Test Postiz connection ───────────────────────────────────────────────
router.get('/api/test-postiz', requireAdmin, async (req, res) => {
  const postizKey = db.getPostizApiKey();
  if (!postizKey)
    return res.status(503).json({ ok: false, error: 'Kein Postiz API-Key gesetzt.' });
  try {
    await fetchFromPostiz(`${API_PREFIX}/public/v1/integrations`, postizKey);
    res.json({ ok: true, message: 'Verbindung erfolgreich.' });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// ── API: Wrapper key (legacy – returns first key for backward compat) ─────────
router.get('/api/wrapper-key', requireAdmin, (req, res) => {
  res.json({ key: db.getWrapperApiKey() });
});

router.post('/api/wrapper-key/rotate', requireAdmin, (req, res) => {
  const key = db.generateWrapperApiKey();
  res.json({ key });
});

// ── API: Multi-key management ─────────────────────────────────────────────────

// List all keys
router.get('/api/keys', requireAdmin, (req, res) => {
  const keys = db.listApiKeys();
  res.json({ keys });
});

// Create a new key
router.post('/api/keys', requireAdmin, express.json(), (req, res) => {
  const name = (req.body?.name || '').toString().trim();
  if (!name) return res.status(400).json({ error: 'name ist erforderlich.' });
  const apiKey = db.createApiKey(name);
  res.status(201).json({ key: apiKey });
});

// Rename a key
router.patch('/api/keys/:id', requireAdmin, express.json(), (req, res) => {
  const { id } = req.params;
  const name = (req.body?.name || '').toString().trim();
  if (!name) return res.status(400).json({ error: 'name ist erforderlich.' });
  const apiKey = db.getApiKeyById(id);
  if (!apiKey) return res.status(404).json({ error: 'Key nicht gefunden.' });
  db.renameApiKey(id, name);
  res.json({ ok: true, id, name });
});

// Organization-wide media library permission; independent of channel policy.
router.patch('/api/keys/:id/media-permissions', requireAdmin, express.json(), (req, res) => {
  if (typeof req.body?.allow_delete !== 'boolean') return res.status(400).json({ error: 'allow_delete must be boolean' });
  if (!db.setMediaDelete(req.params.id, req.body.allow_delete)) return res.status(404).json({ error: 'Key nicht gefunden.' });
  res.json({ ok: true, media_delete: req.body.allow_delete ? 1 : 0 });
});

router.patch('/api/keys/:id/campaign-permissions', requireAdmin, express.json(), (req, res) => {
  if (typeof req.body?.allow_manage !== 'boolean') return res.status(400).json({ error: 'allow_manage must be boolean' });
  if (!db.setCampaignManage(req.params.id, req.body.allow_manage)) return res.status(404).json({ error: 'Key nicht gefunden.' });
  res.json({ ok: true, campaign_manage: req.body.allow_manage ? 1 : 0 });
});

// Rotate a key's value
router.post('/api/keys/:id/rotate', requireAdmin, (req, res) => {
  const { id } = req.params;
  const apiKey = db.getApiKeyById(id);
  if (!apiKey) return res.status(404).json({ error: 'Key nicht gefunden.' });
  const newKeyValue = db.rotateApiKey(id);
  res.json({ ok: true, id, key_value: newKeyValue });
});

// Delete a key
router.delete('/api/keys/:id', requireAdmin, (req, res) => {
  const { id } = req.params;
  const apiKey = db.getApiKeyById(id);
  if (!apiKey) return res.status(404).json({ error: 'Key nicht gefunden.' });
  try {
    db.deleteApiKey(id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── API: Per-key channels ─────────────────────────────────────────────────────

// Get channels with per-key policies
router.get('/api/keys/:keyId/channels', requireAdmin, async (req, res) => {
  const { keyId } = req.params;
  if (!db.getApiKeyById(keyId))
    return res.status(404).json({ error: 'Key nicht gefunden.' });

  const postizKey = db.getPostizApiKey();
  if (!postizKey) {
    return res.status(503).json({
      error: 'Postiz API-Key nicht gesetzt. Bitte zuerst in den Einstellungen eintragen.'
    });
  }

  try {
    const data    = await fetchFromPostiz(`${API_PREFIX}/public/v1/integrations`, postizKey);
    const rawList = Array.isArray(data) ? data : (data.integrations || data.items || []);

    const policies  = db.getKeyChannelPolicies(keyId);
    const policyMap = Object.fromEntries(policies.map(p => [p.channel_id, p.policy]));

    const channels = rawList.map(ch => ({
      id:       String(ch.id),
      name:     ch.name || ch.profile?.name || ch.identifier || String(ch.id),
      type:     ch.identifier || ch.type || '',
      picture:  ch.picture || ch.profile?.picture || null,
      username: ch.profile?.username || ch.profile?.handle || null,
      disabled: ch.disabled || false,
      policy:   policyMap[String(ch.id)] || 'draft',
    }));

    res.json({ channels });
  } catch (err) {
    console.error('[admin] /api/keys/:keyId/channels error:', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Set per-key channel policy
router.post('/api/keys/:keyId/channels/:channelId/policy', requireAdmin, express.json(), (req, res) => {
  const { keyId, channelId } = req.params;
  const policy  = (req.body?.policy || '').toString();
  const name    = req.body?.name || null;

  if (!db.getApiKeyById(keyId))
    return res.status(404).json({ error: 'Key nicht gefunden.' });
  if (!['auto', 'draft', 'blocked'].includes(policy))
    return res.status(400).json({ error: 'policy muss "auto", "draft" oder "blocked" sein.' });

  db.setKeyChannelPolicy(keyId, channelId, policy, name);
  res.json({ ok: true, keyId, channelId, policy });
});

// ── API: Channels (legacy – global policies, kept for compatibility) ───────────
router.get('/api/channels', requireAdmin, async (req, res) => {
  const postizKey = db.getPostizApiKey();
  if (!postizKey) {
    return res.status(503).json({
      error: 'Postiz API-Key nicht gesetzt. Bitte zuerst in den Einstellungen eintragen.'
    });
  }

  try {
    const data    = await fetchFromPostiz(`${API_PREFIX}/public/v1/integrations`, postizKey);
    const rawList = Array.isArray(data) ? data : (data.integrations || data.items || []);

    const policies  = db.getAllChannelPolicies();
    const policyMap = Object.fromEntries(policies.map(p => [p.channel_id, p.policy]));

    const channels = rawList.map(ch => ({
      id:      String(ch.id),
      name:    ch.name || ch.profile?.name || ch.identifier || String(ch.id),
      type:    ch.identifier || ch.type || '',
      picture: ch.picture || ch.profile?.picture || null,
      username: ch.profile?.username || ch.profile?.handle || null,
      disabled: ch.disabled || false,
      policy:  policyMap[String(ch.id)] || 'draft',
    }));

    res.json({ channels });
  } catch (err) {
    console.error('[admin] /api/channels error:', err.message);
    res.status(502).json({ error: err.message });
  }
});

router.post('/api/channels/:id/policy', requireAdmin, express.json(), (req, res) => {
  const { id } = req.params;
  const policy  = (req.body?.policy || '').toString();
  const name    = req.body?.name || null;

  if (!['auto', 'draft', 'blocked'].includes(policy))
    return res.status(400).json({ error: 'policy must be "auto", "draft", or "blocked"' });

  db.setChannelPolicy(id, policy, name);
  res.json({ ok: true, id, policy });
});

// ── API: Activity log ─────────────────────────────────────────────────────────
router.get('/api/activity', requireAdmin, (req, res) => {
  const entries = db.getRecentActivity(50);
  res.json({ entries });
});

// ── API: Analytics summary ────────────────────────────────────────────────────
router.get('/api/analytics/summary', requireAdmin, async (req, res) => {
  const postizKey = db.getPostizApiKey();
  if (!postizKey)
    return res.status(503).json({ error: 'Postiz API-Key nicht gesetzt.' });

  const now = new Date();
  const defaultStart = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()
  ) - 30 * 86400 * 1000).toISOString();
  const defaultEnd = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();

  let period;
  try {
    period = validatePeriod(String(req.query.start_date || defaultStart),
      String(req.query.end_date || defaultEnd), String(req.query.basis || 'publishDate'));
  } catch (error) { return res.status(400).json({ error: error.message }); }

  try {
    const qs = new URLSearchParams({ startDate: period.start, endDate: period.end, view: 'analytics' });
    if (period.basis === 'createdAt') qs.set('dateField', 'createdAt');
    const data = await fetchFromPostiz(`${API_PREFIX}/public/v1/posts?${qs}`, postizKey);
    if (!Array.isArray(data.posts)) throw new Error('Ungültige Postiz-Antwort.');
    if (period.basis === 'createdAt' && data.dateField !== 'createdAt') {
      return res.status(409).json({ error: 'Erstellungsansicht benötigt das Postiz-Analytics-Update. Bitte vorerst Kalenderansicht verwenden.' });
    }
    const tracking = db.getPostAnalytics(Date.parse(period.start), Date.parse(period.end), data.posts.map(p => p.id));
    res.json(aggregate(data.posts, period, tracking));
  } catch (err) {
    console.error('[admin] analytics error:', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Helpers ───────────────────────────────────────────────────────────────────
function fetchFromPostiz(urlPath, apiKey) {
  const base = new URL(POSTIZ_BASE_URL);
  const options = {
    hostname: base.hostname,
    port:     base.port || (base.protocol === 'https:' ? 443 : 80),
    path:     urlPath,
    method:   'GET',
    headers:  {
      'Authorization': apiKey,
      'Accept':        'application/json',
    },
  };

  const lib = base.protocol === 'https:' ? require('https') : http;

  return new Promise((resolve, reject) => {
    const req = lib.request(options, (res) => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          const location = res.headers['location'] || '?';
          return reject(new Error(
            `Postiz API-Key ungültig oder abgelaufen (HTTP ${res.statusCode} → ${location}). ` +
            `Bitte Key in den Einstellungen prüfen.`
          ));
        }
        if (res.statusCode >= 400) {
          return reject(new Error(
            `Postiz antwortete mit HTTP ${res.statusCode}: ${raw.slice(0, 200)}`
          ));
        }
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new Error(
            `Postiz antwortete nicht mit JSON (HTTP ${res.statusCode}). ` +
            `Antwort: ${raw.slice(0, 100)}`
          ));
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

module.exports = router;
