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

test('evergreen preview and apply require management, selected drafts and all displaced channels', async () => {
  const mockDb={getApiKeyById:()=>({campaign_manage:1}),getKeyChannelPolicy: id=>id==='denied'?'draft':'auto'};
  const mockProxy=async (_method,path)=>({status:200,body:{integration:path.endsWith('/displaced')?'denied':'allowed',settings:{},posts:[{id:path.split('/').pop(),state:'DRAFT'}]}});
  const preview='/public/v1/evergreen/preview', apply='/public/v1/evergreen/apply';
  await authorizeCampaignRequest(mockDb,'k',mockProxy,'POST',preview,{postIds:['insert']});
  await assert.rejects(authorizeCampaignRequest(db(false),'k',mockProxy,'POST',preview,{postIds:['insert']}),/permission/);
  await assert.rejects(authorizeCampaignRequest(mockDb,'k',mockProxy,'POST',apply,{postIds:['insert'],changes:[{id:'insert'},{id:'displaced'}]}),/auto/);
  await assert.rejects(authorizeCampaignRequest(mockDb,'k',mockProxy,'POST',apply,{postIds:['insert'],changes:[{id:'other'}]}),/omits/);
  await authorizeCampaignRequest(mockDb,'k',mockProxy,'POST',apply,{postIds:['insert'],changes:[{id:'insert'}]});
  await assert.rejects(authorizeCampaignRequest(mockDb,'k',mockProxy,'PUT','/public/v1/evergreen/rules/denied',{evergreen:true}),/Auto/);
});
