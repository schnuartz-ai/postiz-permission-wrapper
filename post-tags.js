'use strict';

async function listTags(proxy) {
  const result = await proxy('GET', '/public/v1/tags', {});
  if (!result || result.status < 200 || result.status >= 300 ||
      !Array.isArray(result.body?.tags) ||
      result.body.tags.some(tag => !tag || typeof tag.id !== 'string' || typeof tag.name !== 'string')) {
    throw new Error('Cannot read workspace tags. Check that the Postiz backend supports GET /public/v1/tags.');
  }
  return result.body.tags.map(({ id, name, color }) => ({ id, name, color }));
}

async function resolveTags(proxy, requested = []) {
  if (!Array.isArray(requested)) throw new Error('Tags must be an array');
  if (!requested.length) return [];
  const available = await listTags(proxy);
  const selected = new Map();
  for (const key of requested) {
    if (typeof key !== 'string' || !key.trim()) throw new Error('Invalid tag selection');
    const exactId = available.find(tag => tag.id === key);
    const matches = exactId ? [exactId] : available.filter(tag => tag.name === key);
    if (matches.length !== 1) throw new Error('Unknown or ambiguous tag: ' + key + '. Call list_tags and choose its ID.');
    const tag = matches[0];
    selected.set(tag.id, { value: tag.id, label: tag.name });
  }
  return [...selected.values()];
}

module.exports = { listTags, resolveTags };
