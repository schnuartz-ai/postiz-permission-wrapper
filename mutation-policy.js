'use strict';

// Independent of Express, MCP and SQLite so authorization can be tested once.
function targetIds(settings, engagements) {
  const ids = new Set();
  const add = (targets) => {
    if (!Array.isArray(targets)) throw new Error('Invalid engagement targets');
    for (const target of targets) {
      if (!target || typeof target.id !== 'string' || !target.id) throw new Error('Invalid engagement target');
      ids.add(target.id);
    }
  };
  if (typeof settings === 'string') settings = JSON.parse(settings);
  if (settings != null) {
    if (typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid provider settings');
    for (const [key, value] of Object.entries(settings)) {
      if (/^plug--[^-].*--(?:integrations|quoteIntegrations|commentIntegrations)$/.test(key)) add(value);
    }
  }
  if (engagements !== undefined) {
    if (!engagements || typeof engagements !== 'object' || Array.isArray(engagements)) throw new Error('Invalid engagement configuration');
    if (engagements.repost && engagements.repost.mode !== 'off') add(engagements.repost.targets);
    if (engagements.comments) add(engagements.comments.targets);
  }
  return [...ids];
}

function assertNewPosts(body) {
  if (!body || !['now', 'schedule', 'draft'].includes(body.type) || body.republish ||
      !Array.isArray(body.posts) || !body.posts.length ||
      body.posts.some(p => !p?.integration?.id || p.group ||
        p.type || !Array.isArray(p.value) || p.value.some(entry => entry?.id))) {
    throw new Error('Creation must not update existing posts or republish. Use the dedicated mutation tools.');
  }
}

// All existing-post writes require auto on the original channel and on every
// involved engagement channel, including existing and newly added targets.
// In particular, a draft-only key cannot modify an already queued post.
async function authorizePostMutation(proxy, policyFor, id, patch = {}) {
  if (typeof id !== 'string' || !id) throw new Error('Missing post ID');
  const response = await proxy('GET', '/public/v1/posts/' + encodeURIComponent(id), {});
  if (!response || response.status < 200 || response.status >= 300) throw new Error('Post could not be verified');
  const details = response.body;
  const root = details?.posts?.[0];
  const source = details?.integration;
  if (!root || root.id !== id || root.parentPostId || typeof source !== 'string' ||
      (root.integration?.id && root.integration.id !== source) ||
      !['QUEUE', 'DRAFT'].includes(root.state) ||
      (root.state === 'QUEUE' && !(Date.parse(root.publishDate) > Date.now())) ||
      !details.settings || typeof details.settings !== 'object') {
    throw new Error('Only unpublished, verified root posts can be modified');
  }
  const ids = new Set([source, ...targetIds(details.settings), ...targetIds(patch.settings, patch.engagements)]);
  for (const channel of ids) {
    if (policyFor(channel) !== 'auto') throw new Error('Post mutation requires auto permission for every involved channel');
  }
  return details;
}

async function authorizeMoves(proxy, policyFor, moves) {
  if (!Array.isArray(moves) || !moves.length || moves.length > 100 ||
      new Set(moves.map(move => move.id)).size !== moves.length) throw new Error('Supply 1–100 distinct post IDs');
  for (const move of moves) await authorizePostMutation(proxy, policyFor, move.id);
}

module.exports = { targetIds, assertNewPosts, authorizePostMutation, authorizeMoves };
