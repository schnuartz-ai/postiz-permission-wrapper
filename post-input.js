'use strict';
function buildSettings(provider, supplied = {}, postType = 'post') {
  if (supplied.__type !== undefined && supplied.__type !== provider) throw new Error('Provider settings do not match selected channel');
  const defaults = provider === 'instagram' || provider === 'instagram-standalone' ? { post_type: postType } :
    provider === 'x' || provider === 'twitter' ? { who_can_reply_post: 'everyone' } : {};
  const settings = { ...defaults, ...supplied, __type: provider };
  if (provider === 'youtube') {
    if (typeof settings.title !== 'string' || settings.title.trim().length < 2 || settings.title.length > 100) throw new Error('YouTube settings.title must contain 2–100 characters');
    if (!['public','private','unlisted'].includes(settings.type)) throw new Error('YouTube settings.type must be public, private or unlisted');
    if (settings.selfDeclaredMadeForKids !== undefined && !['yes','no'].includes(settings.selfDeclaredMadeForKids)) throw new Error('Invalid YouTube selfDeclaredMadeForKids');
  }
  return settings;
}
function validateMedia(provider, media) {
  if (provider === 'youtube' && (media.length !== 1 || media[0].mime !== 'video/mp4')) throw new Error('YouTube requires exactly one MP4 video');
}
function validateSchedule(type, date) {
  if (type === 'schedule' && (!date || !Number.isFinite(Date.parse(date)) || Date.parse(date) <= Date.now())) throw new Error('Scheduled posts need a valid future date');
}
module.exports = { buildSettings, validateMedia, validateSchedule };
