'use strict';
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const run = promisify(execFile);
const targets = Object.freeze({ wrapper: 'postiz-update@wrapper.service', postiz: 'postiz-update@postiz.service' });
const statusRoot = '/var/lib/postiz-updates';
const systemctl = '/usr/bin/systemctl';

function unitFor(target) {
  if (!Object.hasOwn(targets, target)) throw new Error('Unknown update target');
  return targets[target];
}
function csrfToken(session) {
  return session.updateCsrf || (session.updateCsrf = crypto.randomBytes(32).toString('hex'));
}
function verifyCsrf(session, token) {
  const expected = session?.updateCsrf;
  return typeof expected === 'string' && typeof token === 'string' &&
    /^[a-f0-9]{64}$/.test(token) && token.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(token, 'utf8'), Buffer.from(expected, 'utf8'));
}
async function status(target, execute = run) {
  const unit = unitFor(target);
  let last = null;
  try {
    const data = JSON.parse(await fs.readFile(statusRoot + '/' + target + '.json', 'utf8'));
    if (['running','success','failed'].includes(data.state)) {
      last = { state: data.state, id: data.id, at: data.at, revision: data.revision, step: data.step };
    }
  } catch {}
  if (process.env.WRAPPER_UPDATES_ENABLED !== '1') return { available: false, busy: false, last };
  try {
    const { stdout } = await execute(systemctl, ['show', unit, '--property=LoadState,ActiveState,SubState,Result'], { timeout: 5000, maxBuffer: 8192 });
    const props = Object.fromEntries(stdout.trim().split('\n').map(line => line.split(/=(.*)/s).slice(0,2)));
    const busy = ['activating','deactivating','reloading'].includes(props.ActiveState) || (props.ActiveState === 'active' && props.SubState !== 'exited');
    return { available: props.LoadState === 'loaded', busy, last, serviceResult: props.Result };
  } catch {
    return { available: false, busy: false, last };
  }
}
async function start(target, execute = run) {
  const unit = unitFor(target);
  const current = await status(target, execute);
  if (!current.available) throw Object.assign(new Error('Update-Dienst nicht eingerichtet.'), { status: 503 });
  if (current.busy) throw Object.assign(new Error('Update läuft bereits.'), { status: 409 });
  // Only start a fixed systemd unit. Never pass request data to a shell,
  // pass env overrides, restart a running update, or call sudo/Docker.
  try {
    await execute(systemctl, ['--no-ask-password', 'start', '--no-block', unit], { timeout: 5000, maxBuffer: 8192 });
  } catch {
    throw Object.assign(new Error('Update-Dienst konnte nicht gestartet werden.'), { status: 503 });
  }
  return { accepted: true, previousId: current.last?.id || null };
}
module.exports = { targets, unitFor, csrfToken, verifyCsrf, status, start };
