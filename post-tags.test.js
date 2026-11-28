'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { listTags, resolveTags } = require('./post-tags');

const tags = [{ id: 'a', name: 'Postiz Manager', color: '#000000' }, { id: 'b', name: 'Review', color: '#ffffff' }];
const proxy = async (method, path) => {
  assert.equal(method, 'GET');
  assert.equal(path, '/public/v1/tags');
  return { status: 200, body: { tags } };
};
test('lists all tags and resolves names and IDs into Postiz tag objects', async () => {
  assert.deepEqual(await listTags(proxy), tags);
  assert.deepEqual(await resolveTags(proxy, ['Postiz Manager', 'a', 'b']), [
    { value: 'a', label: 'Postiz Manager' }, { value: 'b', label: 'Review' },
  ]);
});
test('rejects unknown and ambiguous tags before scheduling', async () => {
  await assert.rejects(resolveTags(proxy, ['missing']), /Unknown or ambiguous/);
  const duplicate = async () => ({ status: 200, body: { tags: [...tags, { id: 'c', name: 'Postiz Manager' }] } });
  await assert.rejects(resolveTags(duplicate, ['Postiz Manager']), /ambiguous/);
  assert.deepEqual(await resolveTags(duplicate, ['c']), [{ value: 'c', label: 'Postiz Manager' }]);
});
test('fails closed on unavailable tag API and skips lookup for untagged posts', async () => {
  const unavailable = async () => ({ status: 404, body: {} });
  await assert.rejects(resolveTags(unavailable, ['a']), /Cannot read/);
  assert.deepEqual(await resolveTags(() => { throw Error('unexpected lookup'); }, []), []);
});
