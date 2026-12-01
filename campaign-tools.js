'use strict';
const { z } = require('zod');
const { authorizeCampaignRequest } = require('./campaign-policy');
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const date = z.string().datetime({offset:true});
const url = z.string().url().max(2048).refine(v => /^https?:\/\//i.test(v));
const campaign = z.object({
  name: z.string().min(1).max(200), color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  description: z.string().max(10000).optional(), instructions: z.string().max(20000).optional(),
  startAt: date.nullable().optional(), endAt: date.nullable().optional(),
  status: z.enum(['planned','active','done']).optional(),
  links: z.array(z.object({label:z.string().min(1).max(200),url}).strict()).max(30).optional(),
  sequence: z.array(z.object({offsetDays:z.number().int().min(-365).max(365),label:z.string().min(1).max(200)}).strict()).max(30).optional()
}).strict();
const event = z.object({
  campaignId:id.nullable().optional(), title:z.string().min(1).max(200), startAt:date,
  endAt:date.nullable().optional(), location:z.string().max(1000).optional(),
  onlineUrl:url.nullable().optional(), registrationUrl:url.nullable().optional(), replayUrl:url.nullable().optional()
}).strict();
function registerCampaignTools(server, db, keyId, proxy, toolResult, toolError) {
  const base = '/public/v1';
  const register = (name, description, schema, method, route, payload = () => ({})) =>
    server.tool(name, description, schema, async args => {
      try {
        const path = base + route(args), body = payload(args);
        if (method !== 'GET') await authorizeCampaignRequest(db,keyId,proxy,method,path,body);
        return toolResult(await proxy(method,path,body));
      } catch (error) { return toolError(error); }
    });
  const postIds = z.array(id).min(1).max(100);
  const changes = z.array(z.object({id,integrationId:id,expectedPublishDate:date,expectedUpdatedAt:date,date,kind:z.enum(['insert','shift'])}).strict()).min(1).max(100);
  register('get_scheduling_rules','Read per-account posting times (UTC minute offsets) and default evergreen setting.',{},'GET',()=>'/evergreen/rules');
  register('set_account_scheduling_default','Set account default for future new posts; existing posts stay unchanged. Requires auto and campaign management.',{integration_id:id,evergreen:z.boolean()},'PUT',a=>'/evergreen/rules/'+a.integration_id,a=>({evergreen:a.evergreen}));
  register('bulk_set_post_flexibility','Mark selected future root posts fixed or evergreen. Campaign and recurring posts are protected regardless.',{evergreen:z.boolean(),posts:z.array(z.object({id,expectedPublishDate:date}).strict()).min(1).max(100)},'PUT',()=>'/evergreen/flexibility',a=>({posts:a.posts,action:{kind:'flexibility',evergreen:a.evergreen}}));
  register('preview_evergreen_insert','Plan insertion of existing drafts at their configured posting times; return exact changes for review. Never modifies posts.',{post_ids:postIds},'POST',()=>'/evergreen/preview',a=>({postIds:a.post_ids}));
  register('apply_evergreen_insert','Schedule existing drafts and shift explicitly approved evergreen posts. Pass the exact preview changes; requires auto on every affected account. If workflowFailed is nonempty inspect before retrying.',{post_ids:postIds,changes},'POST',()=>'/evergreen/apply',a=>({postIds:a.post_ids,changes:a.changes}));
  register('list_campaigns','List workspace campaigns and agent instructions.',{},'GET',()=>'/campaigns');
  register('get_campaign','Campaign timeline, events, posts and status counts.',{campaign_id:id},'GET',a=>'/campaigns/'+a.campaign_id);
  register('create_campaign','Create a campaign; requires campaign management permission.',{campaign},'POST',()=>'/campaigns',a=>a.campaign);
  register('update_campaign','Replace campaign metadata. Read current values first and preserve fields you want to keep.',{campaign_id:id,campaign},'PUT',a=>'/campaigns/'+a.campaign_id,a=>a.campaign);
  register('delete_campaign','Delete campaign metadata only; existing posts and events remain.',{campaign_id:id},'DELETE',a=>'/campaigns/'+a.campaign_id);
  register('list_events','List calendar events overlapping an ISO date range.',{start:date,end:date},'GET',a=>'/events?'+new URLSearchParams(a));
  register('create_event','Create non-publishing calendar event.',{event},'POST',()=>'/events',a=>a.event);
  register('update_event','Replace event metadata; this does not reschedule posts.',{event_id:id,event},'PUT',a=>'/events/'+a.event_id,a=>a.event);
  register('delete_event','Remove event only; existing posts remain.',{event_id:id},'DELETE',a=>'/events/'+a.event_id);
  register('assign_campaign','Assign or detach existing unpublished root posts; null detaches. Auto channel rights required.',{campaign_id:id.nullable(),post_ids:z.array(id).min(1).max(100)},'PUT',()=>'/campaign-memberships',a=>({campaignId:a.campaign_id,postIds:a.post_ids}));
  register('plan_event_sequence','Preview draft dates and labels from a campaign sequence template.',{event_id:id},'GET',a=>'/events/'+a.event_id+'/sequence');
  register('generate_event_sequence','Create draft placeholders only, never publish. Preview first; use exact event start. Skips duplicate sequence entries.',{event_id:id,integration_ids:z.array(id).min(1).max(100),expected_start_at:date},'POST',a=>'/events/'+a.event_id+'/sequence',a=>({integrationIds:a.integration_ids,expectedStartAt:a.expected_start_at}));
  register('bulk_campaign_posts','Change status or shift explicitly selected unpublished posts in a campaign. Requires auto on all affected channels; refresh on uncertain response. No send-now.',{
    campaign_id:id, action:z.enum(['draft','schedule','reschedule']),
    posts:z.array(z.object({id,expectedPublishDate:date,date:date.optional()}).strict()).min(1).max(100)
  },'POST',a=>'/campaigns/'+a.campaign_id+'/bulk',a=>({action:{kind:a.action},posts:a.posts}));
  register('get_campaign_analytics','Aggregated platform metrics with coverage; missing data is not zero.',{campaign_id:id,days:z.union([z.literal(7),z.literal(30),z.literal(90)]).default(30)},'GET',a=>'/campaigns/'+a.campaign_id+'/analytics?days='+a.days);
}
module.exports = { registerCampaignTools };
