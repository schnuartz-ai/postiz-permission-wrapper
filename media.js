'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns/promises');
const net = require('node:net');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
const STAGING_DIR = path.join(__dirname, '.media-staging');
const PUBLIC_BASE = (process.env.WRAPPER_PUBLIC_UPLOAD_BASE || 'https://postiz.clavastack.com/wrapper/uploads').replace(/\/+$/, '');
const TYPES = Object.freeze({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'video/mp4': '.mp4' });
const MIME_BY_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4' };
const IMAGE_LIMIT = 20 * 1024 * 1024;
const VIDEO_LIMIT = Number(process.env.WRAPPER_VIDEO_MAX_BYTES || 256 * 1024 * 1024);
if (!Number.isSafeInteger(VIDEO_LIMIT) || VIDEO_LIMIT < 1) throw new Error('Invalid WRAPPER_VIDEO_MAX_BYTES');
const MAX_LIMIT = Math.max(IMAGE_LIMIT, VIDEO_LIMIT);
const limitFor = mime => mime === 'video/mp4' ? VIDEO_LIMIT : IMAGE_LIMIT;
const mimeFromPath = p => MIME_BY_EXT[path.extname(p).toLowerCase()];
const inside = (root, file) => file.startsWith(root + path.sep);
const roots = () => (process.env.WRAPPER_MEDIA_ROOTS || '').split(path.delimiter).filter(Boolean).map(p => path.resolve(p));

const blocked = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8],
  ['169.254.0.0',16], ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24],
  ['192.88.99.0',24], ['192.168.0.0',16], ['198.18.0.0',15], ['198.51.100.0',24],
  ['203.0.113.0',24], ['224.0.0.0',3],
]) blocked.addSubnet(ip, bits, 'ipv4');
// IPv4-only outbound transport deliberately fails closed for IPv6-only hosts.
function publicAddress(ip) { return net.isIPv4(ip) && !blocked.check(ip, 'ipv4'); }
async function openRemote(input, signal, hops = 0) {
  if (hops > 4) throw new Error('Too many media redirects');
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      (url.port && url.port !== (url.protocol === 'https:' ? '443' : '80'))) throw new Error('Unsafe media URL');
  const addresses = await dns.lookup(url.hostname, { all: true, family: 4 });
  if (!addresses.length || addresses.some(a => !publicAddress(a.address))) throw new Error('Media host is not public');
  const address = addresses[0].address;
  const response = await new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).get(url, {
      signal, agent: false, family: 4, autoSelectFamily: false,
      lookup: (_host, options, cb) => options.all ? cb(null, [{ address, family: 4 }]) : cb(null, address, 4),
      headers: { 'User-Agent': 'PostizWrapper/2.1', 'Accept-Encoding': 'identity' },
    }, resolve);
    req.on('error', reject);
  });
  if ([301,302,303,307,308].includes(response.statusCode) && response.headers.location) {
    response.destroy();
    return openRemote(new URL(response.headers.location, url).href, signal, hops + 1);
  }
  if (response.statusCode !== 200 || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
    response.destroy(); throw new Error('Invalid media HTTP response');
  }
  const header = (response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const mime = header && header !== 'application/octet-stream' ? header : mimeFromPath(url.pathname);
  if (!Object.hasOwn(TYPES, mime) || Number(response.headers['content-length']) > limitFor(mime)) {
    response.destroy(); throw new Error('Unsupported or oversized media');
  }
  return { stream: response, mime };
}

function signatureMatches(mime, b) {
  if (mime === 'image/png') return b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
  if (mime === 'image/jpeg') return b.subarray(0,3).equals(Buffer.from('ffd8ff','hex'));
  if (mime === 'image/gif') return ['GIF87a','GIF89a'].includes(b.toString('ascii',0,6));
  if (mime === 'image/webp') return b.toString('ascii',0,4) === 'RIFF' && b.toString('ascii',8,12) === 'WEBP';
  if (mime === 'video/mp4') return b.toString('ascii',4,8) === 'ftyp';
  return false;
}
function byteLimiter(max) {
  let total = 0;
  return new Transform({ transform(chunk, _enc, cb) {
    total += chunk.length;
    cb(total > max ? new Error('Media size limit exceeded') : null, chunk);
  } });
}
async function stage(stream, mime, signal, publish = true) {
  if (!Object.hasOwn(TYPES, mime)) { stream.destroy(); throw new Error('Unsupported media type'); }
  const name = crypto.randomUUID() + TYPES[mime];
  const file = path.join(STAGING_DIR, name);
  try {
    await fsp.mkdir(STAGING_DIR, { recursive: true, mode: 0o700 });
    const digest = crypto.createHash('sha256');
    const hashing = new Transform({ transform(chunk, _encoding, cb) { digest.update(chunk); cb(null, chunk); } });
    await pipeline(stream, byteLimiter(limitFor(mime)), hashing, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
    const hash = digest.digest('hex');
    const handle = await fsp.open(file, 'r');
    try {
      const prefix = Buffer.alloc(16);
      const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
      if (!signatureMatches(mime, prefix.subarray(0, bytesRead))) throw new Error('Media content does not match MIME type');
    } finally { await handle.close(); }
    const { size } = await fsp.stat(file);
    if (!publish) return { file, mime, size, hash };
    await fsp.mkdir(UPLOAD_DIR, { recursive: true });
    const publicFile = path.join(UPLOAD_DIR, name);
    await fsp.rename(file, publicFile);
    return { file: publicFile, mime, size, hash, url: PUBLIC_BASE + '/' + name };
  } catch (error) {
    stream.destroy();
    await fsp.unlink(file).catch(() => {});
    throw error;
  }
}
async function openLocal(input, allowedRoots) {
  const resolved = path.resolve(input);
  const root = allowedRoots.find(r => inside(r, resolved));
  if (!root || !mimeFromPath(resolved)) throw new Error('Local media path not allowed');
  const realRoot = await fsp.realpath(root);
  if (realRoot !== root || await fsp.realpath(resolved) !== resolved) throw new Error('Symlink media path not allowed');
  const handle = await fsp.open(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    // On Linux verify the actual opened descriptor, not just the pre-open path.
    if (process.platform !== 'linux' || await fsp.realpath('/proc/self/fd/' + handle.fd) !== resolved) throw new Error('Cannot verify opened media path');
    const stat = await handle.stat();
    const mime = mimeFromPath(resolved);
    if (!stat.isFile() || !stat.size || stat.size > limitFor(mime)) throw new Error('Invalid or oversized local media');
    return { stream: handle.createReadStream(), mime };
  } catch (error) { await handle.close(); throw error; }
}
async function stageSource(input, publish = true) {
  const signal = AbortSignal.timeout(5 * 60 * 1000);
  let source;
  if (input.startsWith('data:')) {
    const match = input.match(/^data:([^;]+);base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match || !Object.hasOwn(TYPES, match[1]) || match[2].length > Math.ceil(limitFor(match[1]) / 3) * 4) throw new Error('Invalid or oversized data URL');
    source = { stream: Readable.from([Buffer.from(match[2], 'base64')]), mime: match[1] };
  } else if (input.startsWith(PUBLIC_BASE + '/')) {
    const name = input.slice(PUBLIC_BASE.length + 1);
    if (!/^[a-zA-Z0-9._-]+\.(png|jpe?g|gif|webp|mp4)$/i.test(name) || name.includes('..')) throw new Error('Invalid wrapper media URL');
    source = await openLocal(path.join(UPLOAD_DIR, name), [UPLOAD_DIR]);
  } else if (/^https?:\/\//i.test(input)) {
    source = await openRemote(input, signal);
  } else {
    if (!path.isAbsolute(input)) throw new Error('Use an absolute media path or URL');
    source = await openLocal(input, roots());
  }
  return stage(source.stream, source.mime, signal, publish);
}
async function uploadToPostiz(media, apiKey) {
  if (!apiKey) throw new Error('Postiz API key not configured');
  const base = new URL(process.env.POSTIZ_BASE_URL || 'http://localhost:4007');
  const boundary = 'PostizWrapper' + crypto.randomBytes(12).toString('hex');
  const header = Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="' + path.basename(media.file) + '"\r\nContent-Type: ' + media.mime + '\r\n\r\n');
  const footer = Buffer.from('\r\n--' + boundary + '--\r\n');
  const signal = AbortSignal.timeout(5 * 60 * 1000);
  return new Promise((resolve, reject) => {
    const request = (base.protocol === 'https:' ? https : http).request(base, {
      path: (process.env.POSTIZ_API_PREFIX || '/api') + '/public/v1/upload',
      method: 'POST', signal,
      headers: { Authorization: apiKey, 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': header.length + media.size + footer.length },
    }, async response => {
      try {
        let raw = '';
        for await (const chunk of response) {
          raw += chunk.toString();
          if (raw.length > 1024 * 1024) throw new Error('Postiz upload response too large');
        }
        if (response.statusCode < 200 || response.statusCode >= 300) throw new Error('Postiz media upload HTTP ' + response.statusCode);
        const data = JSON.parse(raw);
        if (!data.id || typeof data.path !== 'string' || (media.mime === 'video/mp4' && !/\.mp4(?:[?#]|$)/i.test(data.path))) throw new Error('Postiz did not return valid media');
        resolve({ id: data.id, url: data.path, path: data.path, mime: media.mime });
      } catch (error) { response.destroy(); reject(error); }
    });
    request.on('error', reject);
    const body = Readable.from((async function* () {
      yield header;
      yield* fs.createReadStream(media.file);
      yield footer;
    })());
    pipeline(body, request, { signal }).catch(reject);
  });
}
async function resolveAndUploadMedia(input, apiKey) {
  const media = await stageSource(input, false);
  try { return await uploadToPostiz(media, apiKey); }
  finally { await fsp.unlink(media.file).catch(() => {}); }
}

module.exports = { UPLOAD_DIR, PUBLIC_BASE, TYPES, MAX_LIMIT, limitFor, publicAddress, signatureMatches, byteLimiter, stage, stageSource, uploadToPostiz, mimeFromPath, resolveAndUploadMedia };
