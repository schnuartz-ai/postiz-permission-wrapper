'use strict';
const Database = require('better-sqlite3');
const crypto = require('crypto');
const path = require('path');
const { encrypt, decrypt } = require('./crypto');

const DB_PATH = path.join(__dirname, 'data', 'wrapper.db');
let _db = null;

function getDb() {
  if (_db) return _db;
  _db = new Database(DB_PATH);
  _db.pragma('journal_mode = WAL');
  _db.pragma('foreign_keys = ON');
  _initSchema();
  return _db;
}

function _initSchema() {
  _db.exec(`
    CREATE TABLE IF NOT EXISTS config (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS channel_policies (
      channel_id   TEXT PRIMARY KEY,
      policy       TEXT NOT NULL DEFAULT 'draft',
      channel_name TEXT,
      updated_at   INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS activity_log (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp      INTEGER NOT NULL,
      channel_ids    TEXT    NOT NULL,
      requested_type TEXT    NOT NULL,
      effective_type TEXT    NOT NULL,
      policy_applied TEXT    NOT NULL,
      request_path   TEXT,
      key_id         TEXT
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      key_value  TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS post_attribution (
      post_id TEXT PRIMARY KEY,
      key_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      integration_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      initial_type TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS post_attribution_created ON post_attribution(created_at);
    CREATE TABLE IF NOT EXISTS post_activity (
      id INTEGER PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      key_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      action TEXT NOT NULL,
      outcome TEXT NOT NULL,
      count INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS post_activity_time ON post_activity(timestamp);
    CREATE INDEX IF NOT EXISTS activity_log_time ON activity_log(timestamp);

    CREATE TABLE IF NOT EXISTS media_upload_cache (
      scope TEXT NOT NULL,
      hash TEXT NOT NULL,
      media_id TEXT NOT NULL,
      media_path TEXT NOT NULL,
      PRIMARY KEY (scope, hash)
    );
    CREATE INDEX IF NOT EXISTS media_cache_path ON media_upload_cache(scope, media_path);
    CREATE INDEX IF NOT EXISTS media_cache_id ON media_upload_cache(scope, media_id);

    CREATE TABLE IF NOT EXISTS api_key_policies (
      key_id       TEXT NOT NULL,
      channel_id   TEXT NOT NULL,
      policy       TEXT NOT NULL DEFAULT 'draft',
      channel_name TEXT,
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (key_id, channel_id),
      FOREIGN KEY (key_id) REFERENCES api_keys(id) ON DELETE CASCADE
    );
  `);

  // Add key_id column to activity_log if it doesn't exist yet (migration)
  try { _db.exec('ALTER TABLE activity_log ADD COLUMN key_id TEXT'); } catch (_) {}

  if (!_db.pragma('table_info(api_keys)').some(c => c.name === 'campaign_manage')) {
    _db.exec('ALTER TABLE api_keys ADD COLUMN campaign_manage INTEGER NOT NULL DEFAULT 0 CHECK(campaign_manage IN (0,1))');
  }
  if (!_db.pragma('table_info(api_keys)').some(c => c.name === 'media_delete')) {
    _db.exec('ALTER TABLE api_keys ADD COLUMN media_delete INTEGER NOT NULL DEFAULT 0 CHECK(media_delete IN (0,1))');
  }

  // Migrate old single wrapper_api_key → api_keys table
  _migrateWrapperKey();
}

function _migrateWrapperKey() {
  const count = _db.prepare('SELECT COUNT(*) as c FROM api_keys').get();
  if (count.c > 0) return; // Already migrated

  const oldKey = getConfig('wrapper_api_key');
  if (oldKey) {
    const id = 'key_' + crypto.randomBytes(12).toString('hex');
    _db.prepare('INSERT INTO api_keys (id, name, key_value, created_at) VALUES (?, ?, ?, ?)')
      .run(id, 'Default', oldKey, Date.now());
    console.log('[db] Migrated existing wrapper_api_key to api_keys table as "Default"');
  } else {
    // No old key → create first default key
    const id       = 'key_' + crypto.randomBytes(12).toString('hex');
    const keyValue = 'wk_' + crypto.randomBytes(32).toString('hex');
    _db.prepare('INSERT INTO api_keys (id, name, key_value, created_at) VALUES (?, ?, ?, ?)')
      .run(id, 'Default', keyValue, Date.now());
    console.log('[db] Created initial api_key "Default"');
  }
}

// ── generic config ────────────────────────────────────────────────────────────
function getConfig(key) {
  const row = getDb().prepare('SELECT value FROM config WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setConfig(key, value) {
  getDb().prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').run(key, value);
}

// ── Postiz API key (AES-256-GCM encrypted) ───────────────────────────────────
function getPostizApiKey() {
  const enc = getConfig('postiz_api_key_encrypted');
  const iv  = getConfig('postiz_api_key_iv');
  const tag = getConfig('postiz_api_key_auth_tag');
  if (!enc || !iv || !tag) return null;
  try {
    return decrypt(enc, iv, tag);
  } catch {
    console.error('[db] Failed to decrypt Postiz API key');
    return null;
  }
}

function setPostizApiKey(plaintext) {
  const { encrypted, iv, authTag } = encrypt(plaintext);
  const db = getDb();
  const insert = db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)');
  const tx = db.transaction(() => {
    insert.run('postiz_api_key_encrypted', encrypted);
    insert.run('postiz_api_key_iv',        iv);
    insert.run('postiz_api_key_auth_tag',  authTag);
  });
  tx();
}

// ── Wrapper API key (backward compat — returns first/default key) ─────────────
function getWrapperApiKey() {
  const row = getDb().prepare('SELECT key_value FROM api_keys ORDER BY created_at ASC LIMIT 1').get();
  return row ? row.key_value : null;
}

// Keep for backward compat (OAuth rotate, etc.)
function generateWrapperApiKey() {
  const db  = getDb();
  const row = db.prepare('SELECT id FROM api_keys ORDER BY created_at ASC LIMIT 1').get();
  if (row) {
    const newVal = 'wk_' + crypto.randomBytes(32).toString('hex');
    db.prepare('UPDATE api_keys SET key_value = ? WHERE id = ?').run(newVal, row.id);
    return newVal;
  }
  // Fallback: create one
  return createApiKey('Default').key_value;
}

// ── Multi API-Key management ──────────────────────────────────────────────────
function createApiKey(name) {
  const id       = 'key_' + crypto.randomBytes(12).toString('hex');
  const keyValue = 'wk_' + crypto.randomBytes(32).toString('hex');
  const now      = Date.now();
  getDb().prepare('INSERT INTO api_keys (id, name, key_value, created_at) VALUES (?, ?, ?, ?)')
    .run(id, name, keyValue, now);
  return { id, name, key_value: keyValue, created_at: now, media_delete: 0, campaign_manage: 0 };
}

function listApiKeys() {
  return getDb().prepare('SELECT id, name, key_value, created_at, media_delete, campaign_manage FROM api_keys ORDER BY created_at ASC').all();
}

function getApiKeyById(id) {
  return getDb().prepare('SELECT id, name, key_value, created_at, media_delete, campaign_manage FROM api_keys WHERE id = ?').get(id) || null;
}

function getApiKeyByValue(value) {
  if (!value) return null;
  return getDb().prepare('SELECT id, name, key_value, created_at, media_delete, campaign_manage FROM api_keys WHERE key_value = ?').get(value) || null;
}

function setCampaignManage(id, allowed) {
  return getDb().prepare('UPDATE api_keys SET campaign_manage = ? WHERE id = ?').run(allowed ? 1 : 0, id).changes === 1;
}

function setMediaDelete(id, allowed) {
  return getDb().prepare('UPDATE api_keys SET media_delete = ? WHERE id = ?').run(allowed ? 1 : 0, id).changes === 1;
}

function getCachedMedia(scope, hash) {
  return getDb().prepare('SELECT media_id FROM media_upload_cache WHERE scope = ? AND hash = ?').get(scope, hash);
}
function getCachedMediaByPath(scope, mediaPath) {
  return getDb().prepare('SELECT media_id FROM media_upload_cache WHERE scope = ? AND media_path = ? LIMIT 1').get(scope, mediaPath);
}
function cacheMedia(scope, hash, media) {
  getDb().prepare('INSERT OR REPLACE INTO media_upload_cache(scope, hash, media_id, media_path) VALUES (?, ?, ?, ?)').run(scope, hash, media.id, media.path);
}
function forgetCachedMedia(scope, id) {
  getDb().prepare('DELETE FROM media_upload_cache WHERE scope = ? AND media_id = ?').run(scope, id);
}

function renameApiKey(id, name) {
  getDb().prepare('UPDATE api_keys SET name = ? WHERE id = ?').run(name, id);
}

function rotateApiKey(id) {
  const newKey = 'wk_' + crypto.randomBytes(32).toString('hex');
  getDb().prepare('UPDATE api_keys SET key_value = ? WHERE id = ?').run(newKey, id);
  return newKey;
}

function deleteApiKey(id) {
  const count = getDb().prepare('SELECT COUNT(*) as c FROM api_keys').get();
  if (count.c <= 1) throw new Error('Der letzte API-Key kann nicht gelöscht werden.');
  getDb().prepare('DELETE FROM api_keys WHERE id = ?').run(id);
}

// ── Per-key channel policies ──────────────────────────────────────────────────
function getKeyChannelPolicy(keyId, channelId) {
  const row = getDb()
    .prepare('SELECT policy FROM api_key_policies WHERE key_id = ? AND channel_id = ?')
    .get(keyId, String(channelId));
  return row ? row.policy : 'draft';
}

function setKeyChannelPolicy(keyId, channelId, policy, channelName) {
  getDb().prepare(`
    INSERT OR REPLACE INTO api_key_policies (key_id, channel_id, policy, channel_name, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(keyId, String(channelId), policy, channelName || null, Date.now());
}

function getKeyChannelPolicies(keyId) {
  return getDb().prepare('SELECT * FROM api_key_policies WHERE key_id = ?').all(keyId);
}

// ── Admin password ────────────────────────────────────────────────────────────
function getAdminPasswordHash() {
  return getConfig('admin_password_hash');
}

function setAdminPasswordHash(hash) {
  setConfig('admin_password_hash', hash);
}

// ── Channel policies (legacy — kept for compatibility) ────────────────────────
function getChannelPolicy(channelId) {
  const row = getDb()
    .prepare('SELECT policy FROM channel_policies WHERE channel_id = ?')
    .get(String(channelId));
  return row ? row.policy : 'draft';
}

function setChannelPolicy(channelId, policy, channelName) {
  getDb().prepare(`
    INSERT OR REPLACE INTO channel_policies (channel_id, policy, channel_name, updated_at)
    VALUES (?, ?, ?, ?)
  `).run(String(channelId), policy, channelName || null, Date.now());
}

function getAllChannelPolicies() {
  return getDb().prepare('SELECT * FROM channel_policies').all();
}

// ── Activity log ──────────────────────────────────────────────────────────────
function logActivity({ channelIds, requestedType, effectiveType, policyApplied, requestPath, keyId }) {
  getDb().prepare(`
    INSERT INTO activity_log
      (timestamp, channel_ids, requested_type, effective_type, policy_applied, request_path, key_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    Date.now(),
    JSON.stringify(channelIds),
    requestedType,
    effectiveType,
    policyApplied,
    requestPath || null,
    keyId || null,
  );
}

function getRecentActivity(limit = 50) {
  return getDb()
    .prepare('SELECT * FROM activity_log ORDER BY id DESC LIMIT ?')
    .all(limit);
}

// Attribution survives renames, rotation and deletion of the API key.
function recordPostActivity({ keyId, agentName, timestamp, action, outcome, count, posts = [], initialType }) {
  const database = getDb();
  const insert = database.prepare(`
    INSERT OR IGNORE INTO post_attribution
      (post_id, key_id, agent_name, integration_id, created_at, initial_type)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  database.transaction(() => {
    if (action === 'create') {
      count = posts.reduce((n, post) => n + insert.run(post.id, keyId, agentName,
        post.integration, timestamp, initialType).changes, 0);
    }
    database.prepare(`
      INSERT INTO post_activity (timestamp, key_id, agent_name, action, outcome, count)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(timestamp, keyId, agentName, action, outcome, count);
  })();
}

function getPostAnalytics(start, end, postIds) {
  const database = getDb();
  return database.transaction(() => ({
    // Retain attribution even if a post has been rescheduled outside its creation window.
    attribution: postIds.length ? database.prepare(`
      SELECT post_id, key_id, agent_name FROM post_attribution
      WHERE post_id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify([...new Set(postIds)])) : [],
    agents: database.prepare('SELECT id, name FROM api_keys').all(),
    activities: database.prepare(`
      SELECT key_id, agent_name, action, outcome, SUM(count) AS count, COUNT(*) AS requests
      FROM post_activity WHERE timestamp >= ? AND timestamp < ?
      GROUP BY key_id, agent_name, action, outcome
    `).all(start, end),
    initial: database.prepare(`
      SELECT key_id, agent_name, initial_type, COUNT(*) AS count
      FROM post_attribution WHERE created_at >= ? AND created_at < ?
      GROUP BY key_id, agent_name, initial_type
    `).all(start, end),
    blocked: database.prepare(`
      SELECT key_id, COUNT(*) AS count FROM activity_log
      WHERE timestamp >= ? AND timestamp < ? AND policy_applied = 'blocked' AND key_id IS NOT NULL
      GROUP BY key_id
    `).all(start, end)
  }))();
}

// ── Session secret ────────────────────────────────────────────────────────────
function getSessionSecret() {
  let secret = getConfig('session_secret');
  if (!secret) {
    secret = crypto.randomBytes(64).toString('hex');
    setConfig('session_secret', secret);
  }
  return secret;
}

module.exports = {
  getDb,
  getPostizApiKey,
  setPostizApiKey,
  getWrapperApiKey,
  generateWrapperApiKey,
  // Multi-key management
  createApiKey,
  listApiKeys,
  getApiKeyById,
  getApiKeyByValue,
  renameApiKey,
  setMediaDelete,
  setCampaignManage,
  getCachedMedia,
  getCachedMediaByPath,
  cacheMedia,
  forgetCachedMedia,
  rotateApiKey,
  deleteApiKey,
  // Per-key channel policies
  getKeyChannelPolicy,
  setKeyChannelPolicy,
  getKeyChannelPolicies,
  // Legacy
  getAdminPasswordHash,
  setAdminPasswordHash,
  getChannelPolicy,
  setChannelPolicy,
  getAllChannelPolicies,
  logActivity,
  getRecentActivity,
  recordPostActivity,
  getPostAnalytics,
  getSessionSecret,
};
