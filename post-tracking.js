'use strict';

// Only authenticated, authorized post mutations are observed here.
// No content, credentials, or upstream error bodies are stored.
function mutationAction(method, url) {
  const path = url.split('?')[0];
  if (method === 'POST' && path === '/public/v1/posts') return 'create';
  if (method === 'POST' && path === '/public/v1/posts/reschedule') return 'reschedule';
  if (method === 'DELETE' && /^\/public\/v1\/posts\/[^/]+(?:\/draft)?$/.test(path)) return 'delete';
  if (method === 'PUT' && /^\/public\/v1\/posts\/[^/]+\/(settings|engagements|status|release-id)$/.test(path)) return 'edit';
  return null;
}

function resultMetrics(action, body, response) {
  if (response.status < 200 || response.status >= 300) return { outcome: 'failed', count: 0 };
  if (action === 'create') {
    const requested = new Set((body?.posts || []).map(p => p.integration?.id));
    const items = Array.isArray(response.body) ? response.body : response.body?.posts;
    const posts = [];
    const seen = new Set();
    if (Array.isArray(items)) for (const item of items) {
      const id = item?.postId || item?.id;
      const integration = item?.integration?.id || item?.integration;
      if (typeof id !== 'string' || !id || typeof integration !== 'string' ||
          !requested.has(integration) || seen.has(id)) continue;
      seen.add(id);
      posts.push({ id, integration });
    }
    return { outcome: posts.length === body?.posts?.length && posts.length > 0 ? 'ok' : 'uncertain',
      count: posts.length, posts, initialType: String(body?.type || 'unknown') };
  }
  if (action === 'reschedule') {
    const requested = new Set((body?.moves || []).map(m => m.id));
    const moved = response.body?.moved;
    const count = Array.isArray(moved) ? new Set(moved.filter(id => requested.has(id))).size : 0;
    return { outcome: !response.body?.uncertain && count === requested.size && count > 0 ? 'ok' : 'uncertain', count };
  }
  return { outcome: 'ok', count: 1 };
}

async function trackPostMutation(db, keyId, method, url, body, invoke) {
  const action = mutationAction(method, url);
  if (!action || !keyId) return invoke();
  let agentName = keyId;
  try { agentName = db.getApiKeyById(keyId)?.name || keyId; }
  catch { console.error('[analytics] Could not resolve agent name'); }
  const timestamp = Date.now();
  function record(metrics) {
    try { db.recordPostActivity({ keyId, agentName, timestamp, action, ...metrics }); }
    catch { console.error('[analytics] Could not persist post activity'); }
  }
  let response;
  try { response = await invoke(); }
  catch (error) {
    record({ outcome: 'uncertain', count: 0 });
    throw error;
  }
  try { record(resultMetrics(action, body, response)); }
  catch { console.error('[analytics] Could not interpret post response'); }
  return response;
}
module.exports = { mutationAction, resultMetrics, trackPostMutation };
