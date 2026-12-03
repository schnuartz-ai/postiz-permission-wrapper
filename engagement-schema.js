'use strict';
const { z } = require('zod');

const delayMinutes = z.number().int().refine(n => (n >= 0 && Number.isSafeInteger(n * 60000)) || n === -30 || n === -60);
const target = z.object({ id: z.string().min(1) }).strict();
const textTarget = target.extend({ text: z.string().trim().min(1) });
const quoteTarget = target.extend({ text: z.string().trim().describe('Empty string = native repost; nonempty text = quoted repost.') });
const uniqueTargets = targets => new Set(targets.map(t => t.id)).size === targets.length;

// Keep the public Postiz contract intact: one mode, one shared delay, and
// an explicit text field per quote-mode target. Never infer intent from omissions.
const engagementsSchema = z.object({
  repost: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('off') }).strict(),
    z.object({ mode: z.literal('repost'), targets: z.array(target).min(1).max(100), delayMinutes: delayMinutes.optional() }).strict(),
    z.object({ mode: z.literal('quote'), targets: z.array(quoteTarget).min(1).max(100), delayMinutes: delayMinutes.optional() }).strict(),
  ]).optional(),
  comments: z.object({ targets: z.array(textTarget).max(100), delayMinutes: delayMinutes.optional() }).strict().optional(),
}).strict().refine(value =>
  (!value.repost || value.repost.mode === 'off' || uniqueTargets(value.repost.targets)) &&
  (!value.comments || uniqueTargets(value.comments.targets)), 'Duplicate engagement account');

const mixedRepostHelp = 'For mixed reposts use repost.mode=quote and one target per account: text="" for native repost, nonempty text for quote; comment text cannot be empty.';

module.exports = { delayMinutes, engagementsSchema, mixedRepostHelp };
