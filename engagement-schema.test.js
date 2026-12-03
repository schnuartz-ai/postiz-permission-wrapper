'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { engagementsSchema } = require('./engagement-schema');

test('accepts mixed native and quoted reposts with explicit text and trims whitespace', () => {
  const mixed = { repost: { mode: 'quote', delayMinutes: 0, targets: [{ id: 'native', text: '  ' }, { id: 'quote', text: ' message ' }] } };
  assert.deepEqual(engagementsSchema.parse(mixed), { repost: { ...mixed.repost, targets: [{ id: 'native', text: '' }, { id: 'quote', text: 'message' }] } });
  assert.equal(engagementsSchema.safeParse({ repost: { mode: 'repost', targets: [{ id: 'native' }] } }).success, true);
});
test('rejects missing quote text, blank comments, duplicate targets and invalid delays', () => {
  for (const input of [
    { repost: { mode: 'quote', targets: [{ id: 'a' }] } },
    { comments: { targets: [{ id: 'a', text: ' ' }] } },
    { repost: { mode: 'quote', targets: [{ id: 'a', text: '' }, { id: 'a', text: 'quote' }] } },
    { repost: { mode: 'repost', targets: [{ id: 'a' }], delayMinutes: -1 } },
  ]) assert.equal(engagementsSchema.safeParse(input).success, false);
});
