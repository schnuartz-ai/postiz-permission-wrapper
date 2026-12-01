'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { campaignMutation, authorizeCampaignRequest } = require('./campaign-policy');
const db = (enabled, policy = 'auto') => ({
  getApiKeyById: () => ({ campaign_manage: enabled ? 1 : 0 }),
  getKeyChannelPolicy: () => policy
});
const proxy = async (method, path) => ({ status: 200, body: {
  integration: 'channel1', settings: {}, posts: [{ id: path.split('/').pop(), state: 'DRAFT', parentPostId: null }]
}});
test('campaign writes are denied by default', async () => {
  await assert.rejects(authorizeCampaignRequest(db(false), 'k', proxy, 'POST', '/public/v1/campaigns', {}), /permission/);
});
test('only explicit routes are recognized', () => {
  assert.equal(campaignMutation('POST','/public/v1/campaigns/c1/bulk'),'bulk');
  assert.equal(campaignMutation('POST','/public/v1/campaigns/c1/send'),null);
  assert.equal(campaignMutation('DELETE','/public/v1/campaigns/../posts'),null);
});
test('sequence allows draft but rejects blocked channels and duplicate IDs', async () => {
  const path = '/public/v1/events/e1/sequence';
  await authorizeCampaignRequest(db(true,'draft'), 'k', proxy,'POST',path,{integrationIds:['channel1']});
  await assert.rejects(authorizeCampaignRequest(db(true,'blocked'),'k',proxy,'POST',path,{integrationIds:['channel1']}),/blocked/);
  await assert.rejects(authorizeCampaignRequest(db(true),'k',proxy,'POST',path,{integrationIds:['a','a']}),/distinct/);
});
test('bulk and assignment require auto and cannot send now', async () => {
  const path='/public/v1/campaigns/c1/bulk', body={action:{kind:'schedule'},posts:[{id:'p1'}]};
  await authorizeCampaignRequest(db(true),'k',proxy,'POST',path,body);
  await assert.rejects(authorizeCampaignRequest(db(true,'draft'),'k',proxy,'POST',path,body),/auto/);
  await assert.rejects(authorizeCampaignRequest(db(true),'k',proxy,'POST',path,{...body,action:{kind:'send'}}),/Unsupported/);
  await assert.rejects(authorizeCampaignRequest(db(true,'draft'),'k',proxy,'PUT','/public/v1/campaign-memberships',{postIds:['p1'],campaignId:'c1'}),/auto/);
});
