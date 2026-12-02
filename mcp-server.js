'use strict';
const { registerCampaignTools } = require('./campaign-tools');
const { trackPostMutation } = require('./post-tracking');
const { validatePeriod, publicSummary, channelSummary } = require('./analytics');
const { McpServer }                     = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z }                             = require('zod');
const { UPLOAD_DIR } = require('./media');
const { mediaRoute, deleteMedia, createMediaResolver } = require('./media-library');
const { listTags, resolveTags } = require('./post-tags');
const { targetIds } = require('./mutation-policy');
const { buildSettings, validateMedia, validateSchedule } = require('./post-input');
const { createGcsCleanupScheduler } = require('./gcs-staging');

/**
 * Formats the Postiz API response into the clean success structure.
 * Postiz v1 returns: [{postId, integration}]
 */
function formatScheduleResponse(postizBody, scheduledAt, integrationMap) {
  // Postiz public v1 returns array of {postId, integration (id string)}
  const items = Array.isArray(postizBody) ? postizBody : (postizBody?.posts || []);
  const scheduled_posts = items.map(p => {
    const integId = p.integration || p.integrationId || null;
    const info    = integrationMap?.[integId] || {};
    return {
      platform:     info.platform || 'unknown',
      profile:      info.name || integId || 'unknown',
      post_id:      p.postId || p.id || null,
      scheduled_at: scheduledAt || null,
      media_count:  info.media_count || 0,
    };
  });
  return { success: true, scheduled_posts };
}

// ---------------------------------------------------------------------------

const { authorizePostMutation, authorizePostDeletion, authorizeMoves } = require('./mutation-policy');
const delayMinutes = z.number().int().refine(n => (n >= 0 && Number.isSafeInteger(n * 60000)) || n === -30 || n === -60);
const target = z.object({ id: z.string().min(1) }).strict();
const textTarget = target.extend({ text: z.string().trim().min(1) });
const engagementsSchema = z.object({
  repost: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('off') }).strict(),
    z.object({ mode: z.literal('repost'), targets: z.array(target).min(1).max(100), delayMinutes: delayMinutes.optional() }).strict(),
    z.object({ mode: z.literal('quote'), targets: z.array(textTarget).min(1).max(100), delayMinutes: delayMinutes.optional() }).strict(),
  ]).optional(),
  comments: z.object({ targets: z.array(textTarget).max(100), delayMinutes: delayMinutes.optional() }).strict().optional(),
}).strict();
const providerSettings = z.record(z.string(), z.unknown());
const toolResult = (response) => ({
  ...(response.status >= 200 && response.status < 300 ? {} : { isError: true }),
  content: [{ type: 'text', text: JSON.stringify(response.body, null, 2) }],
});
const toolError = (error) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: error.message || 'Operation failed' }) }] });

function mountMcpRoutes(app, { requireWrapperKey, proxyToPostiz, applyPolicy, db, apiPrefix }) {

  app.use('/uploads', require('express').static(UPLOAD_DIR, { maxAge: '7d' }));
  const gcsCleanup = createGcsCleanupScheduler({ proxyToPostiz, db, apiPrefix });

  function createServer(keyId) {
    const server = new McpServer({
      name: 'Postiz Wrapper',
      version: '2.2.0',
      instructions: [
        'Tools zum Planen und Verwalten von Social-Media-Posts via Postiz.',
        'Vor create_post get_integration_schema aufrufen; Provider-Einstellungen über channel_settings übergeben. YouTube benötigt title, type (public/private/unlisted) und genau ein MP4-Video.',
        'Medien: öffentliche HTTPS-URLs, freigegebene lokale Serverpfade und kleine base64-Data-URLs. Große Videos per URL oder Multipart-Upload bereitstellen.',
        'Für X/Twitter-Threads: create_thread verwenden. Für alle anderen Plattformen: create_post.',
      ].join(' '),
    });

    async function proxy(method, urlPath, body) {
      const postizKey = db.getPostizApiKey();
      if (!postizKey) throw new Error('Postiz API key nicht konfiguriert.');
      return trackPostMutation(db, keyId, method, urlPath, body,
        () => proxyToPostiz(method, apiPrefix + urlPath, body || {}, postizKey));
    }

    // Das Postiz-Backend hat keine GET-Route für einzelne Posts, und DELETE
    // erwartet die `group`-ID statt der Post-`id`. Beides lässt sich nur über
    // die Listen-Route auflösen, daher hier: Post per `id` über /public/v1/posts
    // suchen (über einen weiten Datumsbereich paginiert) und das volle Objekt
    // (inkl. `group`) zurückgeben.
    async function findPostById(post_id) {
      const wideStart = new Date(Date.now() - 3 * 365 * 24 * 60 * 60 * 1000).toISOString();
      const wideEnd   = new Date(Date.now() + 3 * 365 * 24 * 60 * 60 * 1000).toISOString();
      for (let page = 1; page <= 50; page++) {
        const qs = new URLSearchParams({ page: String(page), limit: '50', startDate: wideStart, endDate: wideEnd });
        const r  = await proxy('GET', `/public/v1/posts?${qs}`, {});
        const posts = r.body?.posts || [];
        const found = posts.find((p) => p.id === post_id);
        if (found) return found;
        if (posts.length < 50) break;
      }
      return null;
    }

    registerCampaignTools(server, db, keyId, proxy, toolResult, toolError);
    const policyFor = id => db.getKeyChannelPolicy(keyId, id);
    const mediaResolver = () => {
      const apiKey = db.getPostizApiKey();
      const mediaProxy = (method, route, body) => proxyToPostiz(method, apiPrefix + route, body || {}, apiKey);
      return createMediaResolver({ db, proxy: mediaProxy, apiKey });
    };
    const preflight = posts => {
      for (const post of posts) {
        const ids = [post.integration.id, ...targetIds(post.settings, post.engagements)];
        if (ids.some(id => policyFor(id) === 'blocked')) throw new Error('Post durch Policy blockiert');
      }
    };
    const authorize = (id, patch) => authorizePostMutation(proxy, policyFor, id, patch);
    async function requireEngagementApi() {
      const result = await proxy('GET', '/public/v1/settings/default-delay', {});
      if (result.status < 200 || result.status >= 300 || !Number.isInteger(result.body?.defaultDelay)) {
        throw new Error('Postiz backend does not support the new engagement/delay API. Upgrade it before using this tool.');
      }
    }

    // ── list_integrations ──────────────────────────────────────────────────
    server.tool(
      'list_integrations',
      'Listet alle verbundenen Social-Media-Konten auf. Gibt ID, Name und Plattform zurück. Die integrationId wird beim Erstellen von Posts benötigt.',
      {},
      async () => {
        const r = await proxy('GET', '/public/v1/integrations', {});
        return { content: [{ type: 'text', text: JSON.stringify(r.body, null, 2) }] };
      }
    );

    server.tool(
      'list_media',
      'Listet vorhandene Postiz-Medien (18 pro Seite), optional nach Dateiname. IDs und Pfade zur Vorschau und Wiederverwendung.',
      { page: z.number().int().min(1).max(100000).default(1), search: z.string().max(200).optional() },
      async ({ page, search }) => {
        try {
          const query = new URLSearchParams({ page: String(page) });
          if (search) query.set('search', search);
          return toolResult(await proxy('GET', '/public/v1/media?' + query, {}));
        } catch (error) { return toolError(error); }
      }
    );

    server.tool(
      'get_media',
      'Zeigt Metadaten und den Datei-/Thumbnail-Pfad eines vorhandenen Mediums. Die Datei kann über den Pfad geöffnet werden. Für Posts media_paths: ["postiz:MEDIA_ID"] verwenden.',
      { media_id: z.string() },
      async ({ media_id }) => {
        try {
          const response = await proxy('GET', mediaRoute(media_id), {});
          const result = toolResult(response);
          const uri = response.body?.path;
          if (!result.isError && typeof uri === 'string' && (uri.startsWith('https://') || uri.startsWith('http://'))) {
            result.content.push({ type: 'resource_link', uri, name: response.body.originalName || response.body.name || media_id });
          }
          return result;
        } catch (error) { return toolError(error); }
      }
    );

    server.tool(
      'delete_media',
      'Entfernt ein Medium aus der Postiz-Mediathek, wenn der Admin diesem API-Key das Löschrecht erteilt hat. Die gespeicherte Datei bleibt für bestehende Posts erhalten.',
      { media_id: z.string() },
      async ({ media_id }) => {
        try { return toolResult(await deleteMedia(db, keyId, proxy, media_id)); }
        catch (error) { return toolError(error); }
      }
    );

    // ── upload_media ────────────────────────────────────────────────────────
    server.tool(
      'upload_media',
      [
        'Lädt Bilder oder MP4 einmal in Postiz hoch (SHA-256-Deduplizierung) und gibt URLs sowie wiederverwendbare media_paths zurück.',
        'Jeder Eintrag in file_paths kann sein:',
        '(1) base64 data-URL: "data:image/png;base64,..." — empfohlen wenn ChatGPT Bilder generiert hat,',
        '(2) https-URL: wird heruntergeladen und re-gehostet,',
        '(3) lokaler Serverpfad: /home/..., /tmp/..., /mnt/... — nur wenn die Datei auf dem Wrapper-Server liegt.',
        'Rückgabe: { media_urls: [...], media_paths: ["postiz:ID"], media_ids: [...], errors: [...] }. Für create_post/create_thread bevorzugt media_paths verwenden.',
      ].join(' '),
      {
        file_paths: z.array(z.string()).min(1).max(10)
          .describe('Liste von Medienpfaden/-quellen. Max. 10 Einträge.'),
      },
      async ({ file_paths }) => {
        const resolveAndUploadMedia = mediaResolver();
        const media = [], errors = [];
        for (const [index, source] of file_paths.entries()) {
          try { media.push(await resolveAndUploadMedia(source)); }
          catch (error) { errors.push('Media ' + (index + 1) + ': ' + error.message); }
        }
        const result = {
          media_urls: media.map(m => m.url),
          media_paths: media.map(m => 'postiz:' + m.id),
          media_ids: media.map(m => m.id),
        };
        if (errors.length > 0) result.errors = errors;
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
    );

    server.tool(
      'list_tags',
      'Listet alle vorhandenen, aktiven Tags des Postiz-Workspaces mit ID, Name und Farbe. Verwende die ID oder den exakten Namen in create_post oder create_thread. Legt keine neuen Tags an.',
      {},
      async () => {
        try {
          return { content: [{ type: 'text', text: JSON.stringify({ tags: await listTags(proxy) }, null, 2) }] };
        } catch (error) {
          return toolError(error);
        }
      }
    );

    // ── create_post ─────────────────────────────────────────────────────────
    server.tool(
      'create_post',
      [
        'Erstellt oder plant einen Social-Media-Post auf einer oder mehreren Plattformen.',
        'Für X/Twitter-Threads stattdessen create_thread verwenden.',
        'Medien via media_paths übergeben (postiz:MEDIA_ID, kleine base64-Datei, öffentliche HTTPS-URL oder freigegebener Serverpfad); MP4 unterstützt. Vorhandene IDs werden nicht erneut hochgeladen.',
        'Vorher get_integration_schema aufrufen. YouTube: settings.title und settings.type (public/private/unlisted), genau ein MP4. type auf oberster Ebene ist der Planungsmodus.',
        'Policy-Regeln gelten: gesperrte Kanäle → 403, draft-Kanäle → Entwurfsmodus.',
      ].join(' '),
      {
        integration_ids: z.array(z.string()).min(1)
          .describe('Konto-IDs aus list_integrations. Pro ID wird ein Post erstellt.'),
        content: z.string()
          .describe('Posttext.'),
        channel_settings: z.array(z.object({ integration_id: z.string(), settings: providerSettings.optional(), thumbnail_source: z.string().optional(), engagements: engagementsSchema.optional() }).strict()).optional().describe('Pro ausgewähltem Kanal: Provider-Settings (YouTube title, type, tags, selfDeclaredMadeForKids), optional thumbnail_source als Bild-URL/Serverpfad und X/Nostr-Engagements. target.id ist die Postiz-Kanal-ID. Delay in Minuten, -30/-60 für Random; weglassen für Workspace-Default.'),
        type: z.enum(['now', 'schedule', 'draft']).default('now')
          .describe('"now" = sofort, "schedule" = geplant (date erforderlich), "draft" = Entwurf.'),
        post_type: z.enum(['post', 'story']).default('post')
          .describe('Nur für Instagram: "post" oder "story" (Standard: "post"). Stories unterstützen nur ein Bild.'),
        date: z.string().optional()
          .describe('ISO-8601 Datum, z.B. "2026-06-19T16:00:00.000Z". Nur bei type="schedule".'),
        media_paths: z.array(z.string()).max(10).optional()
          .describe([
            'Mediendateien für den Post. Akzeptiert:',
            '• base64 data-URL: "data:image/png;base64,..." (von ChatGPT generierte Bilder so übergeben)',
            '• https-URL: wird heruntergeladen',
            '• Serverpfad: /mnt/data/bild.png, /home/finn/bild.png usw.',
          ].join(' ')),
        image_urls: z.array(z.string()).max(10).optional()
          .describe('Bereits öffentliche Medien-URLs (Legacy-Feld). Alternativ media_paths verwenden.'),
        short_link: z.boolean().default(false).optional()
          .describe('URLs im Post als Kurzlink.'),
        scheduling_flexibility: z.enum(['fixed','evergreen']).optional().describe('Omit to use account default. Campaign posts are protected.'),
        campaign_id: z.string().min(1).max(128).optional().describe('Campaign ID from list_campaigns.'),
        tags: z.array(z.string()).default([]).optional()
          .describe('Vorhandene Workspace-Tags als IDs oder exakte Namen aus list_tags. Mehrere erlaubt. Unbekannte Tags werden abgelehnt.'),
      },
      async ({ integration_ids, content, type = 'now', post_type = 'post', date, media_paths, image_urls, short_link = false, tags = [], campaign_id, scheduling_flexibility, channel_settings = [] }) => {
        const resolveAndUploadMedia = mediaResolver();
        if (new Set(integration_ids).size !== integration_ids.length ||
            new Set(channel_settings.map(entry => entry.integration_id)).size !== channel_settings.length ||
            channel_settings.some(entry => !integration_ids.includes(entry.integration_id))) {
          return toolError(new Error('Each channel_settings entry must identify a distinct requested channel'));
        }
        const byChannel = new Map(channel_settings.map(entry => [entry.integration_id, entry]));
        if (channel_settings.some(entry => entry.engagements !== undefined)) {
          try { await requireEngagementApi(); } catch (error) { return toolError(error); }
        }

        // The public integrations endpoint returns the provider as `identifier`.
        // Resolve every requested account before uploading media or creating posts.
        let integrations;
        try {
          integrations = await proxy('GET', '/public/v1/integrations', {});
        } catch (e) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({
            error: 'Plattformen konnten nicht ermittelt werden: Integrationen sind nicht erreichbar.',
          }) }] };
        }
        if (!Number.isInteger(integrations?.status) || integrations.status < 200 ||
            integrations.status >= 300 || !Array.isArray(integrations.body)) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({
            error: 'Plattformen konnten nicht ermittelt werden: Ungültige Antwort der Integrationen.',
          }) }] };
        }
        const providers = new Map(integrations.body
          .filter(integration => typeof integration?.id === 'string' &&
            typeof integration.identifier === 'string' && integration.identifier.length > 0)
          .map(integration => [integration.id, integration.identifier]));
        const missingIds = integration_ids.filter(id => !providers.has(id));
        if (missingIds.length > 0) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({
            error: 'Plattform für mindestens eine Integration nicht gefunden.',
            integration_ids: missingIds,
          }) }] };
        }

        const allSources = [...(media_paths || []), ...(image_urls || [])];
        const effectiveDate = date || new Date().toISOString();
        let body, resolvedMedia;
        try {
          validateSchedule(type, date);
          if (allSources.length > 10) throw new Error('Maximum 10 media attachments');
          const posts = integration_ids.map(id => {
            const entry = byChannel.get(id);
            const provider = providers.get(id);
            const settings = buildSettings(provider, entry?.settings, post_type);
            if (provider === 'youtube' && allSources.length !== 1) throw new Error('YouTube requires exactly one MP4 video');
            if (entry?.thumbnail_source && provider !== 'youtube') throw new Error('thumbnail_source is currently supported for YouTube only');
            return { integration: { id }, settings, ...(entry?.engagements === undefined ? {} : { engagements: entry.engagements }) };
          });
          preflight(posts);
          const selectedTags = await resolveTags(proxy, tags);
          resolvedMedia = [];
          for (const source of allSources) resolvedMedia.push(await resolveAndUploadMedia(source));
          const image = resolvedMedia.map(({ id, url, path }) => ({ id, url, path }));
          for (const post of posts) {
            const provider = providers.get(post.integration.id);
            validateMedia(provider, resolvedMedia);
            const thumbnail = byChannel.get(post.integration.id)?.thumbnail_source;
            if (thumbnail) {
              const media = await resolveAndUploadMedia(thumbnail);
              if (!['image/jpeg', 'image/png'].includes(media.mime)) throw new Error('YouTube thumbnail must be JPEG or PNG');
              post.settings.thumbnail = { id: media.id, path: media.path };
            }
            post.value = [{ content, image }];
          }
          body = { type, date: effectiveDate, shortLink: short_link, tags: selectedTags, ...(scheduling_flexibility ? {schedulingFlexibility:scheduling_flexibility} : {}), ...(campaign_id ? {campaignId:campaign_id} : {}), posts };
        } catch (error) { return toolError(error); }
        const allUrls = resolvedMedia.map(m => m.url);

        const policyResult = applyPolicy(body, '/public/v1/posts', keyId);
        if (policyResult.blocked) {
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({
              error: 'Post durch Policy blockiert',
              blockedChannels: policyResult.blockedChannels,
            }, null, 2) }],
          };
        }

        const r      = await proxy('POST', '/public/v1/posts', policyResult.body);

        // Non-2xx → report the actual Postiz error
        if (r.status < 200 || r.status >= 300) {
          const errResult = {
            success: false,
            error: 'Postiz returned HTTP ' + r.status,
            postiz_response: r.body,
          };
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(errResult, null, 2) }] };
        }

        // Build integration map for response enrichment
        const integMap = {};
        integration_ids.forEach(id => {
          integMap[id] = { media_count: allUrls.length };
        });
        const result = formatScheduleResponse(r.body, effectiveDate, integMap);
        result.effective_type = policyResult.body.type;
        try {
          const thumbUrls = postsPayload.map(p => p.settings?.image?.url).filter(Boolean);
          const createdIds = (result.scheduled_posts || []).map(p => p.post_id).filter(Boolean);
          gcsCleanup.trackGcsPosts([...allUrls, ...thumbUrls], createdIds, effectiveDate);
        } catch (e) { console.error('[gcs-track] Fehler:', e.message); }

        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
    );

    // ── create_thread ────────────────────────────────────────────────────────
    server.tool(
      'create_thread',
      [
        'Erstellt einen Thread oder einen Post mit Folgekommentaren auf einem Kanal, sofern der Provider dies unterstützt.',
        'Einträge nach dem ersten nutzen den Workspace-Default-Delay, falls kein eigener delay_minutes angegeben wird.',
        'Medien pro Tweet via media_paths (base64, https-URL, Serverpfad) ODER image_urls (bereits gehostete URLs vom upload_media-Tool — kein Re-Hosting).',
      ].join(' '),
      {
        integration_id: z.string()
          .describe('Kanal-ID aus list_integrations.'),
        settings: providerSettings.optional().describe('Provider-Settings aus get_integration_schema.'),
        engagements: engagementsSchema.optional().describe('X/Nostr Reposts, Quotes und Kommentare anderer Accounts; Delay in Minuten, -30/-60 für Random.'),
        type: z.enum(['now', 'schedule', 'draft']).default('now')
          .describe('"now" = sofort, "schedule" = geplant, "draft" = Entwurf.'),
        date: z.string().optional()
          .describe('ISO-8601 Datum für den Thread. Nur bei type="schedule".'),
        posts: z.array(z.object({
          content: z.string()
            .describe('Text dieses Tweets oder Kommentars.'),
          delay_minutes: delayMinutes.optional().describe('Delay vor diesem Eintrag; -30/-60 für Random. Root ignoriert, sonst Workspace-Default wenn nicht gesetzt.'),
          media_paths: z.array(z.string()).optional()
            .describe('Medien für diesen Tweet (base64, https-URL oder Serverpfad). Max. 4 Bilder pro Tweet.'),
          image_urls: z.array(z.string()).optional()
            .describe('Bereits öffentliche Bild-URLs (z. B. vom upload_media-Tool). Werden ohne Re-Hosting direkt referenziert.'),
        })).min(1).max(25)
          .describe('Die einzelnen Tweets des Threads. Reihenfolge = Reihenfolge im Thread.'),
        short_link: z.boolean().default(false).optional()
          .describe('URLs als Kurzlink.'),
        scheduling_flexibility: z.enum(['fixed','evergreen']).optional().describe('Omit to use account default. Campaign posts are protected.'),
        campaign_id: z.string().min(1).max(128).optional().describe('Campaign ID from list_campaigns.'),
        tags: z.array(z.string()).default([]).optional()
          .describe('Vorhandene Workspace-Tags als IDs oder exakte Namen aus list_tags. Mehrere erlaubt. Unbekannte Tags werden abgelehnt.'),
      },
      async ({ integration_id, type = 'now', date, posts, short_link = false, tags = [], campaign_id, scheduling_flexibility, settings, engagements }) => {
        const resolveAndUploadMedia = mediaResolver();

        try {
          validateSchedule(type, date);
          preflight([{ integration: { id: integration_id }, settings, engagements }]);
          await requireEngagementApi();
        } catch (error) { return toolError(error); }

        let selectedTags;
        try { selectedTags = await resolveTags(proxy, tags); }
        catch (error) { return toolError(error); }

        // Resolve all media for all thread posts
        const value = [];
        

        for (const post of posts) {
          let image = [];
          const sources = [...(post.media_paths || []), ...(post.image_urls || [])].slice(0, 4);
          for (const src of sources) {
            try {
              const m = await resolveAndUploadMedia(src);
              image.push({ id: m.id, url: m.url, path: m.url });
            } catch (e) {
              return toolError(e);
            }
          }
          value.push({ content: post.content, image, ...(post.delay_minutes === undefined ? {} : { delay: post.delay_minutes }) });
        }

        const effectiveDate = date || new Date().toISOString();

        const body = {
          type,
          date: effectiveDate,
          shortLink: short_link,
          tags: selectedTags,
          ...(scheduling_flexibility ? {schedulingFlexibility:scheduling_flexibility} : {}),
          ...(campaign_id ? {campaignId:campaign_id} : {}),
          useDefaultDelay: true,
          posts: [{
            integration: { id: integration_id },
            value,
            settings: { who_can_reply_post: 'everyone', ...settings },
            ...(engagements === undefined ? {} : { engagements }),
          }],
        };

        const policyResult = applyPolicy(body, '/public/v1/posts', keyId);
        if (policyResult.blocked) {
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({
              error: 'Thread durch Policy blockiert',
              blockedChannels: policyResult.blockedChannels,
            }, null, 2) }],
          };
        }

        const r = await proxy('POST', '/public/v1/posts', policyResult.body);

        // Non-2xx → report the actual Postiz error
        if (r.status < 200 || r.status >= 300) {
          const errResult = {
            success: false,
            error: 'Postiz returned HTTP ' + r.status,
            postiz_response: r.body,
          };
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(errResult, null, 2) }] };
        }

        const created = Array.isArray(r.body) ? r.body : (r.body?.posts || []);
        const firstPost = created[0] || {};
        const result = {
          success: true,
          effective_type: policyResult.body.type,
          thread: {
            integration_id,
            tweet_count: posts.length,
            scheduled_at: effectiveDate,
            post_id: firstPost.postId || firstPost.id || null,
          },
        };
        try {
          const threadUrls = value.flatMap(v => (v.image || []).map(img => img.url)).filter(Boolean);
          const createdIds = created.map(p => p.postId || p.id).filter(Boolean);
          gcsCleanup.trackGcsPosts(threadUrls, createdIds, effectiveDate);
        } catch (e) { console.error('[gcs-track] Fehler:', e.message); }

        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
    );


    // ── get_channel_policies ─────────────────────────────────────────────────
    server.tool(
      'get_channel_policies',
      'Zeigt für jeden verbundenen Account, ob Postings direkt veröffentlicht werden (auto), als Entwurf gespeichert und nur als Entwurf gelöscht werden dürfen (draft) oder blockiert sind (blocked). Vor dem Schedulen aufrufen um sicherzustellen dass der Channel auf auto steht.',
      {},
      async () => {
        const r = await proxy('GET', '/public/v1/integrations', {});
        const integrations = Array.isArray(r.body) ? r.body : [];
        const result = integrations.map(i => ({
          id:       i.id,
          name:     i.name,
          platform: i.identifier,
          policy:   db.getKeyChannelPolicy(keyId, i.id),
        }));
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }
    );

    // ── list_posts ───────────────────────────────────────────────────────────
    server.tool(
      'list_posts',
      'Listet geplante und veröffentlichte Posts im angegebenen Zeitraum auf. Standard: heute bis +60 Tage.',
      {
        page: z.number().int().min(1).default(1).optional(),
        limit: z.number().int().min(1).max(50).default(20).optional(),
        campaign_id: z.string().min(1).max(128).optional(),
        start_date: z.string().optional()
          .describe('ISO-8601 Startdatum. Standard: heute 00:00 UTC.'),
        end_date: z.string().optional()
          .describe('ISO-8601 Enddatum. Standard: heute +60 Tage.'),
      },
      async ({ page = 1, limit = 20, start_date, end_date, campaign_id }) => {
        const now = new Date();
        const sd  = start_date || new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
        const ed  = end_date   || new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000).toISOString();
        const qs  = new URLSearchParams({ page: String(page), limit: String(limit), startDate: sd, endDate: ed, ...(campaign_id ? {campaignId:campaign_id} : {}) });
        const r   = await proxy('GET', `/public/v1/posts?${qs}`, {});
        return { content: [{ type: 'text', text: JSON.stringify(r.body, null, 2) }] };
      }
    );

    server.tool('get_default_delay', 'Liest die globale Workspace-Verzögerung in Minuten; -30/-60 sind Random-Modi.', {},
      async () => toolResult(await proxy('GET', '/public/v1/settings/default-delay', {})));
    server.tool('get_integration_schema', 'Liest Provider-Regeln und unterstützte Einstellungen für einen Kanal.',
      { integration_id: z.string() },
      async ({ integration_id }) => toolResult(await proxy('GET', '/public/v1/integration-settings/' + encodeURIComponent(integration_id), {})));

    server.tool('reschedule_posts', 'Verschiebt 1–100 bestehende, noch nicht veröffentlichte Posts. Keine Kopien. expected_publish_date ist der aktuelle Zeitstempel aus list_posts. Bei Gruppen denselben Zeitversatz anwenden. Bei uncertain zuerst Kalender neu laden.',
      { moves: z.array(z.object({ post_id: z.string(), expected_publish_date: z.string(), date: z.string() }).strict()).min(1).max(100) },
      async ({ moves }) => {
        const mapped = moves.map(m => ({ id: m.post_id, expectedPublishDate: m.expected_publish_date, date: m.date }));
        try {
          await authorizeMoves(proxy, policyFor, mapped);
          const response = await proxy('POST', '/public/v1/posts/reschedule', { moves: mapped });
          const result = toolResult(response);
          if (response.body?.uncertain) result.isError = true;
          return result;
        } catch (error) { return toolError(error); }
      });

    server.tool('update_engagements', 'Ändert Reposts, Quoted Reposts und Kommentare anderer Accounts eines noch nicht veröffentlichten Posts. Fehlende Bereiche bleiben erhalten; mode off bzw. leere Kommentarziele deaktivieren. Auto-Policy für alle beteiligten Kanäle erforderlich.',
      { post_id: z.string(), engagements: engagementsSchema },
      async ({ post_id, engagements }) => {
        try {
          await authorize(post_id, { engagements });
          return toolResult(await proxy('PUT', '/public/v1/posts/' + encodeURIComponent(post_id) + '/engagements', engagements));
        } catch (error) { return toolError(error); }
      });

    server.tool('update_post_settings', 'Ändert Provider-Settings eines noch nicht veröffentlichten Posts ohne Änderung von Text oder Datum. Auto-Policy für alle beteiligten Kanäle erforderlich.',
      { post_id: z.string(), settings: providerSettings },
      async ({ post_id, settings }) => {
        try {
          await authorize(post_id, { settings });
          return toolResult(await proxy('PUT', '/public/v1/posts/' + encodeURIComponent(post_id) + '/settings', { settings }));
        } catch (error) { return toolError(error); }
      });

    // ── get_post ─────────────────────────────────────────────────────────────
    server.tool(
      'get_post',
      'Ruft Details zu einem einzelnen Post ab.',
      { post_id: z.string() },
      async ({ post_id }) => {
        const details = await proxy('GET', '/public/v1/posts/' + encodeURIComponent(post_id), {});
        if (details.status >= 200 && details.status < 300 && details.body?.posts?.[0]) {
          return toolResult({ status: details.status, body: { ...details.body.posts[0], settings: details.body.settings, posts: details.body.posts } });
        }
        if (details.status !== 404) return toolResult(details);
        const post = await findPostById(post_id);
        if (!post) return toolError(new Error('Post nicht gefunden'));
        return { content: [{ type: 'text', text: JSON.stringify(post, null, 2) }] };
      }
    );

    // ── delete_post ──────────────────────────────────────────────────────────
    server.tool(
      'delete_post',
      'Löscht einen unveröffentlichten Post. Draft-Permission erlaubt ausschließlich das Löschen aktueller Entwürfe auf erlaubten Kanälen; geplante Posts erfordern Auto-Permission.',
      { post_id: z.string() },
      async ({ post_id }) => {
        try {
          const route = await authorizePostDeletion(proxy, policyFor, post_id);
          return toolResult(await proxy('DELETE', route, {}));
        } catch (error) { return toolError(error); }
      }
    );

    // ── Analytics ────────────────────────────────────────────────────────────
    async function readAnalytics(startDate, endDate, defaultDays, summarize) {
      try {
        const now = Date.now(), day = 86400000;
        const period = validatePeriod(startDate || new Date(now - defaultDays * day).toISOString(),
          endDate || new Date(now + day).toISOString(), 'publishDate');
        const qs = new URLSearchParams({ startDate: period.start, endDate: period.end, view: 'analytics' });
        const r = await proxy('GET', `/public/v1/posts?${qs}`, {});
        if (r.status < 200 || r.status >= 300) return toolResult(r);
        if (!Array.isArray(r.body?.posts)) throw new Error('Invalid Postiz analytics response');
        return { content: [{ type: 'text', text: JSON.stringify(summarize(r.body.posts, period), null, 2) }] };
      } catch (error) { return toolError(error); }
    }

    const analyticsDates = {
      start_date: z.string().optional().describe('ISO-8601 Startdatum.'),
      end_date: z.string().optional().describe('ISO-8601 Enddatum (exklusiv). Standard: morgen.'),
    };
    server.tool(
      'get_analytics_summary',
      'Aggregierte Übersicht nach Status, Plattform, Account und Tag. Standard: letzte 30 Tage.',
      analyticsDates,
      ({ start_date, end_date }) => readAnalytics(start_date, end_date, 30, publicSummary)
    );
    server.tool(
      'get_channel_analytics',
      'Statistiken pro Kanal: Posts, Veröffentlichungsanteil, letzte Aktivität. Standard: letzte 90 Tage.',
      { ...analyticsDates, integration_id: z.string().optional().describe('Nur diesen Account anzeigen.') },
      ({ start_date, end_date, integration_id }) => readAnalytics(start_date, end_date, 90,
        (posts, period) => channelSummary(posts, period, integration_id))
    );

    return server;
  }

  app.all('/mcp', requireWrapperKey, async (req, res) => {
    const server    = createServer(req.apiKeyId || null);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[mcp] Fehler:', err.message);
      if (!res.headersSent) res.status(500).json({ error: 'Interner MCP-Fehler' });
    }
  });

  console.log('[mcp] Endpoint bereit: /mcp');
}

module.exports = { mountMcpRoutes };
