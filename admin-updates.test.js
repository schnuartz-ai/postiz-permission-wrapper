'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { unitFor, csrfToken, verifyCsrf, status, start } = require('./admin-updates');

test('only the two fixed unit names are accepted', () => {
  assert.equal(unitFor('wrapper'), 'postiz-update@wrapper.service');
  assert.equal(unitFor('postiz'), 'postiz-update@postiz.service');
  for (const value of ['ssh.service','../wrapper','constructor','__proto__','wrapper;id']) {
    assert.throws(() => unitFor(value), /Unknown/);
  }
});
test('CSRF token is session-bound and malformed Unicode is rejected', () => {
  const session = {};
  const token = csrfToken(session);
  assert.equal(csrfToken(session), token);
  assert.equal(verifyCsrf(session, token), true);
  assert.equal(verifyCsrf({}, token), false);
  assert.equal(verifyCsrf(session, 'é'.repeat(64)), false);
  assert.equal(verifyCsrf(session, '0'.repeat(64)), false);
});
test('disabled updates do not execute commands; enabled updates start fixed units only', async () => {
  const before = process.env.WRAPPER_UPDATES_ENABLED;
  const calls = [];
  let active = 'inactive';
  const execute = async (file, args) => {
    calls.push({file,args});
    return { stdout: 'LoadState=loaded\nActiveState=' + active + '\nSubState=dead\nResult=success\n' };
  };
  try {
    delete process.env.WRAPPER_UPDATES_ENABLED;
    assert.equal((await status('wrapper', execute)).available,false);
    await assert.rejects(start('wrapper',execute), /nicht eingerichtet/);
    assert.equal(calls.length, 0);
    process.env.WRAPPER_UPDATES_ENABLED = '1';
    assert.equal((await start('postiz',execute)).accepted,true);
    assert.deepEqual(calls.at(-1), {file:'/usr/bin/systemctl',args:['--no-ask-password','start','--no-block','postiz-update@postiz.service']});
    active = 'activating';
    await assert.rejects(start('postiz',execute), /bereits/);
    assert.equal(calls.filter(c=>c.args.includes('start')).length,1);
  } finally {
    if (before === undefined) delete process.env.WRAPPER_UPDATES_ENABLED;
    else process.env.WRAPPER_UPDATES_ENABLED = before;
  }
});
