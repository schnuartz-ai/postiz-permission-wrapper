'use strict';
const DAY = 86400000;
function validatePeriod(start, end, basis) {
  const a = Date.parse(start), b = Date.parse(end);
  if (!['createdAt', 'publishDate'].includes(basis) || !Number.isFinite(a) || !Number.isFinite(b) ||
      b <= a || b - a > 366 * DAY) throw new Error('Ungültiger Zeitraum (maximal 366 Tage).');
  return { start: new Date(a).toISOString(), end: new Date(b).toISOString(), basis };
}
function selectPosts(posts, start, end, basis) {
  const a = Date.parse(start), b = Date.parse(end), seen = new Set();
  return posts.filter(post => {
    const time = Date.parse(post[basis]);
    if (typeof post.id !== 'string' || !Number.isFinite(time) || time < a || time >= b) return false;
    // Creation counts roots; calendar counts distinct scheduled occurrences.
    const key = JSON.stringify([post.id, basis === 'createdAt' ? null : time]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function aggregate(posts, period, tracking) {
  const { start, end, basis } = period;
  const rows = selectPosts(posts, start, end, basis);
  const owners = new Map(tracking.attribution.map(p => [p.post_id, p]));
  const names = new Map(tracking.agents.map(a => [a.id, a.name]));
  const byAgent = new Map(), byPlatform = new Map(), byAccount = new Map(), byDay = new Map();
  const byState = Object.create(null);
  const bySource = { agent: 0, web: 0, api: 0, unknown: 0 };
  function bucket(map, key, initial) {
    if (!map.has(key)) map.set(key, { ...initial, total: 0, published: 0, errors: 0, draft: 0, queue: 0 });
    return map.get(key);
  }
  function count(row, state) {
    row.total++;
    const field = { PUBLISHED: 'published', ERROR: 'errors', DRAFT: 'draft', QUEUE: 'queue' }[state];
    if (field && Object.hasOwn(row, field)) row[field]++;
  }
  function agentRow(key, name, source = 'agent') {
    return bucket(byAgent, JSON.stringify([source, key]), {
      id: key, name: names.get(key) || name, source,
      created: 0, initially_scheduled: 0, initially_draft: 0, initially_now: 0,
      rescheduled: 0, deleted: 0, edited: 0, failed: 0, uncertain: 0, blocked: 0
    });
  }
  for (const post of rows) {
    const state = post.state || 'UNKNOWN', platform = post.integration?.providerIdentifier || 'unknown';
    const accId = post.integration?.id, owner = owners.get(post.id);
    let source, actor;
    if (owner) { source = 'agent'; actor = agentRow(owner.key_id, owner.agent_name); }
    else if (post.creationMethod === 'WEB') { source = 'web'; actor = agentRow('web', 'Manuell / Web', source); }
    else if (['API', 'CLI'].includes(post.creationMethod)) { source = 'api'; actor = agentRow('api', 'API / CLI – nicht zugeordnet', source); }
    else { source = 'unknown'; actor = agentRow('unknown', 'Unbekannt / Sonstige', source); }
    bySource[source]++;
    count(actor, state);
    byState[state] = (byState[state] || 0) + 1;
    count(bucket(byPlatform, platform, { platform }), state);
    if (accId) count(bucket(byAccount, accId, { id: accId, name: post.integration.name || accId, platform }), state);
    const date = new Date(post[basis]).toISOString().slice(0, 10);
    if (!byDay.has(date)) byDay.set(date, { date, count: 0, agent: 0, web: 0, api: 0, unknown: 0 });
    const day = byDay.get(date); day.count++; day[source]++;
  }
  for (const activity of tracking.activities) {
    const row = agentRow(activity.key_id, activity.agent_name);
    const field = { create: 'created', reschedule: 'rescheduled', delete: 'deleted', edit: 'edited' }[activity.action];
    if (field) row[field] += activity.count;
    if (activity.outcome === 'failed') row.failed += activity.requests;
    if (activity.outcome === 'uncertain') row.uncertain += activity.requests;
  }
  for (const agent of tracking.agents) agentRow(agent.id, agent.name);
  for (const item of tracking.initial || []) {
    const row = agentRow(item.key_id, item.agent_name);
    if (item.initial_type === 'schedule') row.initially_scheduled += item.count;
    else if (item.initial_type === 'draft') row.initially_draft += item.count;
    else if (item.initial_type === 'now') row.initially_now += item.count;
  }
  for (const blocked of tracking.blocked) agentRow(blocked.key_id, blocked.key_id).blocked += blocked.count;
  const sorted = map => [...map.values()].sort((a,b) => b.total - a.total);
  return { period, total: rows.length, by_state: byState, by_source: bySource,
    by_agent: sorted(byAgent), by_platform: sorted(byPlatform), by_account: sorted(byAccount),
    by_day: [...byDay.values()].sort((a,b) => a.date.localeCompare(b.date)) };
}
module.exports = { validatePeriod, selectPosts, aggregate };
