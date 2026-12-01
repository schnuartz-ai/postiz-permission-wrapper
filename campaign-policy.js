'use strict';
const { authorizeMoves } = require('./mutation-policy');
const id = '[A-Za-z0-9_-]{1,128}';
const item = new RegExp('^/public/v1/(campaigns|events)/' + id + '$');
const bulk = new RegExp('^/public/v1/campaigns/' + id + '/bulk$');
const sequence = new RegExp('^/public/v1/events/' + id + '/sequence$');
const validId = value => typeof value === 'string' && new RegExp('^' + id + '$').test(value);
function campaignMutation(method, path) {
  if (method === 'POST' && path === '/public/v1/evergreen/preview') return 'queuePreview';
  if (method === 'POST' && path === '/public/v1/evergreen/apply') return 'queueApply';
  if (method === 'PUT' && path === '/public/v1/evergreen/flexibility') return 'queueFlexibility';
  if (method === 'PUT' && new RegExp('^/public/v1/evergreen/rules/'+id+'
  if (method === 'POST' && ['/public/v1/campaigns', '/public/v1/events'].includes(path)) return 'metadata';
  if (['PUT', 'DELETE'].includes(method) && item.test(path)) return 'metadata';
  if (method === 'PUT' && path === '/public/v1/campaign-memberships') return 'assign';
  if (method === 'POST' && bulk.test(path)) return 'bulk';
  if (method === 'POST' && sequence.test(path)) return 'sequence';
  return null;
}
function distinctIds(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(validId) || new Set(ids).size !== ids.length)
    throw new Error('Supply 1–100 distinct valid IDs');
}
async function authorizeCampaignRequest(db, keyId, proxy, method, path, body) {
  const operation = campaignMutation(method, path);
  if (!operation || db.getApiKeyById(keyId)?.campaign_manage !== 1) throw new Error('Campaign management permission required');
  const policyFor = id => db.getKeyChannelPolicy(keyId, id);
  if (operation === 'queueDefault') {
    if (policyFor(path.split('/').pop()) !== 'auto' || typeof body?.evergreen !== 'boolean') throw new Error('Auto channel permission required');
  } else if (operation === 'queuePreview') {
    distinctIds(body?.postIds);
    await authorizeMoves(proxy,policyFor,body.postIds.map(id=>({id})));
  } else if (operation === 'queueApply') {
    distinctIds(body?.postIds);
    const ids = body?.changes?.map?.(c=>c?.id);
    distinctIds(ids);
    if (body.postIds.some(id=>!ids.includes(id))) throw new Error('Plan omits selected draft');
    await authorizeMoves(proxy,policyFor,body.changes);
  } else if (operation === 'queueFlexibility') {
    if (body?.action?.kind !== 'flexibility' || typeof body.action.evergreen !== 'boolean') throw new Error('Invalid flexibility action');
    distinctIds(body?.posts?.map?.(p=>p?.id));
    await authorizeMoves(proxy,policyFor,body.posts);
  } else if (operation === 'assign') {
    distinctIds(body?.postIds);
    await authorizeMoves(proxy, policyFor, body.postIds.map(id => ({ id })));
  } else if (operation === 'bulk') {
    if (!['draft', 'schedule', 'reschedule'].includes(body?.action?.kind)) throw new Error('Unsupported campaign bulk action');
    distinctIds(body?.posts?.map?.(p => p?.id));
    await authorizeMoves(proxy, policyFor, body.posts);
  } else if (operation === 'sequence') {
    distinctIds(body?.integrationIds);
    if (body.integrationIds.some(id => !['auto', 'draft'].includes(policyFor(id)))) throw new Error('Sequence contains a blocked channel');
  }
}
module.exports = { campaignMutation, authorizeCampaignRequest };
).test(path)) return 'queueDefault';
  if (method === 'POST' && ['/public/v1/campaigns', '/public/v1/events'].includes(path)) return 'metadata';
  if (['PUT', 'DELETE'].includes(method) && item.test(path)) return 'metadata';
  if (method === 'PUT' && path === '/public/v1/campaign-memberships') return 'assign';
  if (method === 'POST' && bulk.test(path)) return 'bulk';
  if (method === 'POST' && sequence.test(path)) return 'sequence';
  return null;
}
function distinctIds(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(validId) || new Set(ids).size !== ids.length)
    throw new Error('Supply 1–100 distinct valid IDs');
}
async function authorizeCampaignRequest(db, keyId, proxy, method, path, body) {
  const operation = campaignMutation(method, path);
  if (!operation || db.getApiKeyById(keyId)?.campaign_manage !== 1) throw new Error('Campaign management permission required');
  const policyFor = id => db.getKeyChannelPolicy(keyId, id);
  if (operation === 'assign') {
    distinctIds(body?.postIds);
    await authorizeMoves(proxy, policyFor, body.postIds.map(id => ({ id })));
  } else if (operation === 'bulk') {
    if (!['draft', 'schedule', 'reschedule'].includes(body?.action?.kind)) throw new Error('Unsupported campaign bulk action');
    distinctIds(body?.posts?.map?.(p => p?.id));
    await authorizeMoves(proxy, policyFor, body.posts);
  } else if (operation === 'sequence') {
    distinctIds(body?.integrationIds);
    if (body.integrationIds.some(id => !['auto', 'draft'].includes(policyFor(id)))) throw new Error('Sequence contains a blocked channel');
  }
}
module.exports = { campaignMutation, authorizeCampaignRequest };
