# YouTube and media transport

Deploy the wrapper from this branch after CI passes. The native Postiz backend already implements YouTube metadata and resumable video uploads; no separate login or organization-wide API key should be given to agents.

Reconnect/re-import MCP tools in clients that cache tool schemas. Confirm tools/list exposes create_post.channel_settings, thumbnail_source and get_integration_schema. The MCP server advertises version 2.1.0.

Example (use the actual integration ID and video URL):

    {
      "integration_ids": ["youtube-id"],
      "content": "Description",
      "type": "schedule",
      "date": "2027-01-01T13:00:00Z",
      "media_paths": ["https://example.com/short.mp4"],
      "channel_settings": [{
        "integration_id": "youtube-id",
        "settings": {
          "title": "Short title",
          "type": "unlisted",
          "selfDeclaredMadeForKids": "no",
          "tags": [{"value":"bitcoin","label":"bitcoin"}]
        },
        "thumbnail_source": "https://example.com/cover.jpg"
      }]
    }

- The outer type is the scheduling mode; settings.type is YouTube visibility.
- The permission wrapper still enforces the channel policy at creation.
- Videos: default cap 256 MiB (WRAPPER_VIDEO_MAX_BYTES); images 20 MiB. Align reverse proxy and Postiz backend limits. The JSON/MCP limit remains 10 MiB; use public HTTPS URLs or authenticated multipart /upload for larger files. The original video is streamed without transcoding.
- Local paths are disabled unless WRAPPER_MEDIA_ROOTS is configured to a colon-separated list of dedicated, canonical, trusted media ingress directories on the wrapper host. Do not configure broad /home, /tmp, or /mnt roots. Symlinks and non-regular files are rejected. Linux is required for descriptor verification.
- Remote download permits only public IPv4 addresses on standard HTTP(S) ports, checks each redirect, and pins the resolved address. IPv6-only hosts and private URLs intentionally fail closed. Use a configured local ingress directory or multipart instead.
- WRAPPER_PUBLIC_UPLOAD_BASE optionally overrides the public URL of the wrapper's static upload directory. Explicit upload_media and multipart uploads remain public by design; do not upload confidential media there. Direct post creation stages privately and sends the file to Postiz to obtain a real media ID.
- Set storage quotas/retention for explicit public uploads, and configure proxy request/concurrency limits appropriate to the deployment.
- Smoke test with an unlisted/draft video on an authorized channel, verify metadata and actual media ID, then test an actual authorized scheduled upload separately. Do not assume a draft proves publish validation.

Run npm test on Linux/Node 22. Tests use synthetic media and a local mock API; they do not publish anything.

## Media library (wrapper 2.2)

Deploy Postiz fork's media GET/DELETE routes first, then the wrapper. In Settings select an API key and enable media deletion only for trusted agents. Default is off for all existing and new keys; reads are organization-wide as before. Both REST and MCP check the current DB permission on every deletion and record the result. Deletion is soft only; no storage files are deleted. Do not equate this with reclaiming disk space.

Use list_media (page/search) and get_media (media_id) to find existing files. get_media returns metadata and a resource link for absolute URLs. upload_media returns media_ids, media_paths (postiz:ID) and media_urls. Use media_paths for all subsequent posts/threads; no reupload. Identical staged bytes use a persistent SHA-256 cache scoped to the configured upstream and key, with a live status check on reuse and in-process concurrent upload coalescing. A new upstream API key starts a fresh cache. Uploads from before this change can be reused by ID, but are not automatically hashed. Existing multipart /upload remains wrapper staging. Google-hosted direct references are not enabled: remote sources still pass existing validation and upload to Postiz.

Staging computes size, MIME signature and SHA-256 in one streaming pass; public multipart staging skips unused hashing. Repeated sources within one MCP operation are resolved once; separate operations still verify media live. A timeout during deletion is recorded as uncertain, and an unconfirmed 2xx is not reported as a successful deletion.

## Google Cloud Storage Staging (optional, 0 MB on Postiz disk)

When a Google Cloud Service Account JSON key is present on the wrapper host, `media-library.js` streams validated media to a Google Cloud Storage (GCS) staging bucket instead of uploading it to Postiz's local storage, and `gcs-staging.js` deletes each staged object once all associated Postiz posts reach `PUBLISHED` (respecting manual reschedules in the Postiz UI).

GCS staging returns a stable, wrapper-managed `postiz:gcs_...` reference. The wrapper stores its mapping in the existing scoped media cache, verifies the GCS object is still reachable before reuse, and supports `get_media` for that reference. It is not a native Postiz media-library record and will not appear in Postiz's `list_media`. Existing GCS URLs can be registered through `upload_media` without re-uploading their bytes. Old random GCS IDs returned before this fix were not persisted and cannot be resolved; register the original URL again to obtain the stable reference. Avoid logging or sharing the URL before the intended release: GCS staging URLs are public.

If no key is configured, the wrapper falls back to standard Postiz media library uploads.

### Where to get the `.json` key file (or recreate it if lost)

Never commit this `.json` file to Git. You can create or replace it anytime in Google Cloud Console:

1. **Create (or reuse) the GCS Bucket:**
   - Open [console.cloud.google.com/storage/browser](https://console.cloud.google.com/storage/browser) in your billed Google Cloud project.
   - Create a bucket (default name: `clavastack-shortform-staging`) in region **`us-central1`** (eligible for Google Cloud Always Free Tier: 5 GB/month), **Standard** class, **Uniform** access control, and **Public Access Prevention disabled** (unchecked).
   - Under **Permissions → Grant Access**: add principal `allUsers` with role **`Storage Object Viewer`** so Postiz and social platforms can fetch staged media URLs.
   - Under **Lifecycle → Add Rule**: add **`Delete object`** when **`Age: 90 days`** as a safety net.
2. **Create a restricted Service Account (no project-wide permissions):**
   - Open **IAM & Admin → Service Accounts → Create Service Account** (e.g. `shortform-staging-bot`) and finish **without** assigning any project-wide roles.
   - Return to your bucket's **Permissions → Grant Access**, add the service account email (`<name>@<project-id>.iam.gserviceaccount.com`), and assign **`Storage Object Admin`** (`roles/storage.objectAdmin`) scoped only to that bucket.
3. **Download the `.json` key:**
   - Open **IAM & Admin → Service Accounts → `<your-service-account>` → Keys → Add Key → Create new key → JSON**.
   - Google downloads a `<project>-<id>.json` file immediately. *(If lost, simply create a new JSON key on the same service account and delete the old key ID in the Keys tab.)*

### Server placement & environment variables

- Place the file on the wrapper server at `/opt/postiz-wrapper/data/gcs-staging-key.json` (or `gcs-staging-key.json` in the wrapper root, or set `GCS_SERVICE_ACCOUNT_JSON=/path/to/key.json`) with `chmod 600`.
- Optional: set `GCS_STAGING_BUCKET` if your bucket name differs from `clavastack-shortform-staging`.
- Restart `postiz-wrapper.service`.
