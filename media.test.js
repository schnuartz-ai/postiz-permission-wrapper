'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { Readable, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { publicAddress, signatureMatches, byteLimiter, stage, stageSource, resolveAndUploadMedia } = require('./media');
const { buildSettings, validateMedia, validateSchedule } = require('./post-input');
const mp4 = Buffer.from('00000018667479706d70343200000000','hex');
const data = 'data:video/mp4;base64,' + mp4.toString('base64');

test('provider settings remain per-channel and reject missing YouTube metadata', () => {
  assert.throws(() => buildSettings('youtube'), /title/);
  assert.throws(() => buildSettings('youtube', { title: 'Test title' }), /type/);
  assert.throws(() => buildSettings('youtube', { title: 'Test title', type: 'schedule' }), /type/);
  assert.throws(() => buildSettings('youtube', { __type: 'x' }), /match/);
  const settings = { title: 'Test title', type: 'unlisted', selfDeclaredMadeForKids: 'no', tags: [{value:'btc',label:'btc'}] };
  assert.deepEqual(buildSettings('youtube', settings), { ...settings, __type:'youtube' });
  assert.equal(buildSettings('instagram', {}, 'story').post_type, 'story');
  assert.equal(buildSettings('x').who_can_reply_post, 'everyone');
  assert.equal(buildSettings('nostr', { custom: true }).custom, true);
  assert.throws(() => validateMedia('youtube', []), /MP4/);
  assert.throws(() => validateMedia('youtube', [{mime:'image/png'}]), /MP4/);
  assert.throws(() => validateMedia('youtube', [{mime:'video/mp4'}, {mime:'video/mp4'}]), /MP4/);
  validateMedia('youtube', [{mime:'video/mp4'}]);
  assert.throws(() => validateSchedule('schedule'), /future/);
  validateSchedule('schedule', '2099-01-01T00:00:00Z');
});

test('reject private, reserved and IPv6 destinations; permit public IPv4', () => {
  for (const ip of ['127.0.0.1','10.0.0.1','169.254.169.254','100.100.100.100','192.168.1.1','172.16.0.1','0.0.0.0','224.0.0.1','255.255.255.255','::1','::ffff:127.0.0.1']) assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress('8.8.8.8'), true);
});

test('stream cap and MIME signatures', async () => {
  assert.equal(signatureMatches('video/mp4', mp4), true);
  assert.equal(signatureMatches('image/png', mp4), false);
  await assert.rejects(pipeline(Readable.from([Buffer.alloc(4), Buffer.alloc(4)]), byteLimiter(7), new Writable({write(_c,_e,cb){cb();}})), /limit/);
  await assert.rejects(stageSource('http://127.0.0.1/video.mp4', false), /not public/);
  await assert.rejects(stageSource('data:image/png;base64,' + mp4.toString('base64'), false), /MIME/);
});

test('local paths are explicitly authorized and symlinks are rejected', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'postiz-media-test-'));
  const root = path.join(dir,'allowed');
  const outside = path.join(dir,'outside.mp4');
  const previous = process.env.WRAPPER_MEDIA_ROOTS;
  try {
    await fs.mkdir(root);
    await fs.writeFile(outside,mp4);
    await fs.writeFile(path.join(root,'video.mp4'),mp4);
    await fs.symlink(outside,path.join(root,'escape.mp4'));
    process.env.WRAPPER_MEDIA_ROOTS = root;
    await assert.rejects(stageSource(outside,false), /not allowed/);
    await assert.rejects(stageSource(path.join(root,'escape.mp4'),false), /Symlink/);
    const media = await stageSource(path.join(root,'video.mp4'),false);
    try { assert.equal(media.mime,'video/mp4'); assert.deepEqual(await fs.readFile(media.file),mp4); }
    finally { await fs.unlink(media.file); }
  } finally {
    if (previous === undefined) delete process.env.WRAPPER_MEDIA_ROOTS;
    else process.env.WRAPPER_MEDIA_ROOTS = previous;
    await fs.rm(dir,{recursive:true,force:true});
  }
});

test('stream original MP4 bytes and filename to Postiz with a real media ID', async () => {
  let received;
  const server = http.createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { body: Buffer.concat(chunks), url:req.url, auth:req.headers.authorization };
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({id:'real-media-id',path:'https://example.com/media.mp4'}));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const previous = process.env.POSTIZ_BASE_URL;
  process.env.POSTIZ_BASE_URL = 'http://127.0.0.1:' + server.address().port;
  try {
    const result = await resolveAndUploadMedia(data,'test-key');
    assert.equal(result.id,'real-media-id');
    assert.equal(result.mime,'video/mp4');
    assert.equal(received.auth,'test-key');
    assert.match(received.body.toString('latin1'), /filename="[^"]+\.mp4"/);
    assert.ok(received.body.includes(mp4));
  } finally {
    if (previous === undefined) delete process.env.POSTIZ_BASE_URL;
    else process.env.POSTIZ_BASE_URL = previous;
    await new Promise(resolve => server.close(resolve));
  }
});

test('staging validates split signatures and computes size and hash in one pass', async () => {
  const media = await stage(Readable.from([mp4.subarray(0, 3), mp4.subarray(3)]), 'video/mp4', AbortSignal.timeout(10000), false);
  try {
    assert.equal(media.size, mp4.length);
    assert.equal(media.hash, createHash('sha256').update(mp4).digest('hex'));
    assert.deepEqual(await fs.readFile(media.file), mp4);
  } finally { await fs.unlink(media.file); }
  await assert.rejects(stage(Readable.from([Buffer.from('bad')]), 'video/mp4', AbortSignal.timeout(10000), false), /MIME/);
});
