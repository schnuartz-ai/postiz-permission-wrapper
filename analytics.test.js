'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { aggregate, validatePeriod, selectPosts } = require('./analytics');
const { resultMetrics, trackPostMutation } = require('./post-tracking');
const period = validatePeriod('2026-11-01','2026-12-01','createdAt');
const integration = { id: 'channel', providerIdentifier: 'x', name: 'X' };
const post = (id, method, state='QUEUE') => ({ id, creationMethod: method, state, createdAt: '2026-11-15T12:00:00Z', publishDate: '2027-01-01T12:00:00Z', integration });
const tracking = { attribution: [{post_id:'a',key_id:'key',agent_name:'Old'}], agents:[{id:'key',name:'New'}], activities:[], blocked:[] };
test('creation cohort includes future posts, deduplicates roots and separates unassigned API', () => {
  const a = post('a','API'), web = post('b','WEB','PUBLISHED'), api = post('c','CLI'), unknown = post('d','UNKNOWN');
  const data = aggregate([a,a,web,api,unknown],period,tracking);
  assert.equal(data.total,4);
  assert.deepEqual(data.by_source,{agent:1,web:1,api:1,unknown:1});
  assert.equal(data.by_agent.find(a=>a.id==='key').name,'New');
  assert.equal(data.by_state.QUEUE,3);
  assert.equal(data.by_day[0].count,4);
});
test('calendar deduplicates occurrences and excludes out-of-range dates', () => {
  const a = {...post('a','API'),publishDate:'2026-11-04T00:00:00Z'};
  const b = {...a,publishDate:'2026-11-05T00:00:00Z'};
  const outside = {...a,publishDate:'2026-12-01T00:00:00Z'};
  assert.equal(selectPosts([a,a,b,outside],period.start,period.end,'publishDate').length,2);
});
test('successful create tracks returned roots only; failure never creates attribution', () => {
  const body={type:'draft',posts:[{integration:{id:'channel'}}]};
  const success=resultMetrics('create',body,{status:201,body:[{postId:'a',integration:'channel'}]});
  assert.deepEqual(success.posts,[{id:'a',integration:'channel'}]);
  assert.equal(success.outcome,'ok');
  assert.equal(resultMetrics('create',body,{status:400,body:[]}).count,0);
  assert.equal(resultMetrics('create',body,{status:200,body:[{postId:'a',integration:'wrong'}]}).outcome,'uncertain');
});
test('partial move credits only confirmed IDs', () => {
  assert.deepEqual(resultMetrics('reschedule',{moves:[{id:'a'},{id:'b'}]},{status:200,body:{moved:['a','a','x'],uncertain:'b'}}),{outcome:'uncertain',count:1});
});
test('tracking preserves upstream result and records transport ambiguity', async () => {
  const events=[], db={getApiKeyById:()=>({name:'Agent'}),recordPostActivity:x=>events.push(x)};
  const result={status:400,body:{error:'bad'}};
  assert.equal(await trackPostMutation(db,'key','POST','/public/v1/posts',{},async()=>result),result);
  await assert.rejects(trackPostMutation(db,'key','POST','/public/v1/posts',{},async()=>{throw Error('network');}));
  assert.deepEqual(events.map(e=>e.outcome),['failed','uncertain']);
  assert.throws(()=>validatePeriod('2024-01-01','2026-12-01','createdAt'));
});

test('initial scheduling and inactive keys are independent of current post state', () => {
  const data = aggregate([post('a','API','PUBLISHED')], period, {
    ...tracking,
    agents: [...tracking.agents, {id:'idle',name:'Idle'}],
    initial: [{key_id:'key',agent_name:'Old',initial_type:'schedule',count:3}],
    activities: [{key_id:'key',agent_name:'Old',action:'create',outcome:'ok',count:3,requests:3}]
  });
  const a = data.by_agent.find(a=>a.id==='key');
  assert.equal(a.initially_scheduled,3);
  assert.equal(a.created,3);
  assert.equal(a.queue,0);
  assert.equal(data.by_agent.find(a=>a.id==='idle').total,0);
});

test('MCP reuses aggregates without exposing agent metadata and retains channel details', () => {
  const { publicSummary, channelSummary } = require('./analytics');
  const calendar = validatePeriod('2026-11-01','2026-12-01','publishDate');
  const a = {...post('a','API','PUBLISHED'), publishDate:'2026-11-03T00:00:00Z', releaseURL:'https://example.com/a'};
  const b = {...post('b','WEB','QUEUE'), publishDate:'2026-11-04T00:00:00Z'};
  const summary = publicSummary([a,a,b],calendar);
  assert.equal(summary.total,2);
  assert.equal(summary.by_account[0].queue,1);
  assert.equal(summary.by_agent,undefined);
  assert.equal(summary.by_source,undefined);
  assert.deepEqual(summary.by_day,[{date:'2026-11-03',count:1},{date:'2026-11-04',count:1}]);
  const details = channelSummary([a,b],calendar,'channel').channels[0];
  assert.equal(details.last_post,a.publishDate);
  assert.deepEqual(details.published_urls,[a.releaseURL]);
  assert.equal(details.success_rate,'50%');
  assert.equal(channelSummary([a,b],calendar,'missing').channels.length,0);
});
