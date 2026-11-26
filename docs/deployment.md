# Deployment setup

## Neon database

The `trigenys-insight` project is provisioned in the confirmed `darren` organization on the Free plan, in AWS Frankfurt (`aws-eu-central-1`), with PostgreSQL 17. Compute is capped at 0.25 CU. The account's default suspension policy is retained.

- Project: `little-hall-51748511`
- Production branch: `br-gentle-butterfly-b1z9ve9k`
- Development branch: `br-falling-boat-b1tihzjq`
- Database on both branches: `trigenys_insight`
- Dashboard: https://console.neon.tech/app/projects/little-hall-51748511

Never use the production connection for local development or preview deployments. Obtain each branch's connection through Neon; credentials are not part of this repository.

`DATABASE_URL` uses the pooled hostname, while `DATABASE_URL_UNPOOLED` uses the direct hostname. The `db:migrate*` commands set `PAYLOAD_MIGRATING=true` so Payload selects the direct connection. Schema push is disabled; all changes use committed Payload migrations.

## Automatic migrations on deploy

Vercel runs the `vercel-build` script instead of `build` when it exists: `pnpm run db:migrate && pnpm run build`. Every deployment therefore applies pending Payload migrations to the Neon branch of its own environment (Preview → development branch, Production → production branch) over `DATABASE_URL_UNPOOLED`, before `next build`. Already-applied migrations are skipped, so a deploy without schema changes is a no-op for the database. If a migration fails, the build fails and the previous deployment keeps serving traffic.

Requirements: `DATABASE_URL_UNPOOLED`, `DATABASE_URL` and `PAYLOAD_SECRET` must be available to the build in each Vercel environment, and the project's *Build Command* setting must be left on its default (an override bypasses `vercel-build`).

Migrations must stay backward compatible with the deployment still serving traffic (additive changes first, removals in a later release), because the database is migrated before the new code goes live.

## Initial migration verification — 2026-09-09

Payload generated `20260909_073929` from the editorial collections, followed by two integrity migrations for authorship, research-source uniqueness, and query indexes. Development and production each contain 92 tables and all three `payload_migrations` records.

The local runtime could not resolve the Neon PostgreSQL hostname (`EAI_AGAIN`). The generated UP SQL was therefore executed, together with its migration-history insert, as one transaction through the authenticated Neon connector. Development was applied and checked first, then the same migration was applied and checked on the new, empty production branch. Do not manually repeat that history insert during normal deployment; use `pnpm db:migrate`.

The final audit returned 131 foreign keys, 406 indexes, 122 unique indexes, and zero custom triggers on each branch. These SQL checks verify provisioning and schema application. They do not verify Payload login, editorial workflows, uploads, or production HTTP behavior against the database.

## Remaining launch setup

1. Link a Vercel project and configure its environment variables. Use the development branch for Preview, and production for Production. Keep all database credentials and Payload secrets server-only.
2. Configure persistent media storage (`S3_*` for Cloudflare R2, or `BLOB_READ_WRITE_TOKEN`) before enabling uploads; a container or serverless filesystem is not durable upload storage.
3. Configure an email adapter before relying on password reset or outbound newsletters.
4. Secure the deployment while creating the first editorial administrator. The initial database currently contains no users or editorial content.
5. Import the founder draft through Payload after administrator creation. The current dashboard seed action clears editorial data and must only be used on a new, empty database.
6. Verify login, draft privacy, publication, media upload, and newsletter subscription on the deployed application before launch.

## Media storage migration (Vercel Blob to R2)

The application selects the media adapter from the environment: `S3_BUCKET` enables `@payloadcms/storage-s3`; otherwise `BLOB_READ_WRITE_TOKEN` keeps Vercel Blob. The S3 adapter reads `media/<filename>`, where `filename` is the value stored on the media record; with `addRandomSuffix`, Blob URLs of image sizes carry an extra suffix, so the copy derives each key from the database rather than from the Blob URL. With S3, files are streamed by Payload from `/api/media/file/<filename>` (`disablePayloadAccessControl: false`), and Buffer receives the absolute `https://insight.trigenys.com/api/media/file/...` URL.

Prerequisites (owner approval required): an R2 bucket. No public bucket domain, DNS change or R2 access key is needed.

Access is resolved automatically from what the machine already has; no secret is written by hand. The non-secret sources are declared in `scripts/migration.config.json`:

- `BLOB_READ_WRITE_TOKEN`: read from the Vercel env backup (`blob.envFile`).
- Database: the direct (non-pooled) connection string returned by an authenticated `neonctl connection-string` for `neon.branchId` and `neon.role` (default `trigenys_app`, least privilege; override with `--neon-role=<role>`); a pooled string is refused.
- R2: the Cloudflare REST API (`/accounts/<id>/r2/buckets/<bucket>/objects/<key>`) with the `wrangler login` OAuth token, read from the first existing `r2.wranglerConfig` path and refreshed with `wrangler whoami` when expired. If the API refuses the token, the script switches to `wrangler r2 object get|put --remote`.

Environment variables override each source: `BLOB_READ_WRITE_TOKEN`, `DATABASE_URL_UNPOOLED`, `CLOUDFLARE_API_TOKEN`, or `S3_BUCKET`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` to use the S3 API. Resolved values are never printed; errors name the source only.

1. Copy objects. Dry run first, then apply. Objects already present with the same size are skipped, so the command can be re-run safely; a second `--apply` must report `copied: 0`.

   ```bash
   node scripts/migrate-blob-to-r2.mjs
   node scripts/migrate-blob-to-r2.mjs --apply
   ```

   Object keys come from the media table: each Blob URL stored in `url` or `sizes_*_url` is copied to `media/<filename>` from the matching `filename` or `sizes_*_filename` column. The Blob listing `pathname` is not a valid key: it omits the random suffix, and re-uploads of the same file share it. When several Blob objects share a pathname, only the one the database references is copied; unreferenced objects are counted and left in Blob. Without a reachable database the dry run falls back to listing pathnames, lists shared pathnames as "to arbitrate" without choosing, and `--apply` refuses to run. The command exits non-zero while any path is to arbitrate or any reference has no object.

2. Rewrite stored URLs. Media records written by the automation hold absolute Blob URLs in `url` and `sizes_*_url`. The script rewrites only Blob URLs under `media/` to `/api/media/file/<filename>`, using the filename stored on the same row, inside one transaction; other values are reported and left unchanged.

   ```bash
   node scripts/rewrite-blob-media-urls.mjs
   node scripts/rewrite-blob-media-urls.mjs --apply
   ```

   It uses `DATABASE_URL_UNPOOLED` (or `DATABASE_URL`), otherwise the neonctl connection string above. Run it after step 1 and after the application runs with `S3_*`, so no new Blob URL is written in between. A second run must report zero values to rewrite.

3. Verify an article image, an `/api/media/file/...` response (200, correct `content-length`) and one Buffer media URL. Keep the Blob store until this check passes; `next.config.ts` still allows Blob image hosts during the transition.

Rollback: remove `S3_BUCKET` to return to Vercel Blob. URLs already rewritten to `/api/media/file/...` remain valid with either adapter as long as the objects exist in the active store.

## IndexNow

IndexNow support is optional and server-side only.

1. Generate a key that satisfies the IndexNow format (8-128 letters, numbers, or dashes).
2. Set `INDEXNOW_KEY` in the production environment.
3. Deploy, then confirm `https://insight.trigenys.com/indexnow-key.txt` returns only the configured key.
4. Publishing, materially updating, unpublishing, or deleting a post will notify the IndexNow endpoint for the affected canonical FR/EN URLs.
5. Failures are logged without exposing the key and never reject the editorial write.

IndexNow is a change-notification protocol. A successful response means the URL notification was received; it does not guarantee crawling or indexing. Google does not currently use IndexNow.

> Keep `INDEXNOW_KEY` server-side. Do not prefix the key with `NEXT_PUBLIC_` or expose it to client bundles.
