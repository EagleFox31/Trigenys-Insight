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

2. Rewrite stored URLs. Media records written by the automation hold absolute Blob URLs in `url` and `sizes_*_url`. The script rewrites only Blob URLs under `media/`, to `<gateway>/media/<filename>` by default or to `/api/media/file/<filename>` with `--target=file-route`, using the filename stored on the same row, inside one transaction; other values are reported and left unchanged.

   ```bash
   node scripts/rewrite-blob-media-urls.mjs
   node scripts/rewrite-blob-media-urls.mjs --apply
   ```

   It uses `DATABASE_URL_UNPOOLED` (or `DATABASE_URL`), otherwise the neonctl connection string above. Run it after step 1 and after the application runs with `S3_*`, so no new Blob URL is written in between. A second run must report zero values to rewrite.

3. Verify an article image, an `/api/media/file/...` response (200, correct `content-length`) and one Buffer media URL. Keep the Blob store until this check passes; `next.config.ts` still allows Blob image hosts during the transition.

Rollback: remove `S3_BUCKET` to return to Vercel Blob. URLs already rewritten to `/api/media/file/...` remain valid with either adapter as long as the objects exist in the active store.

## Media gateway Worker (R2 binding)

`workers/media-gateway` is a Cloudflare Worker bound to the R2 bucket `trigenys-insight-media`. It replaces S3 keys: Cloudflare OAuth cannot create R2 API tokens, and the Worker keeps the VPS light. Public URL: `https://trigenys-insight-media.lawrynnjennifer.workers.dev` (`workers.dev`, no route on trigenys.com).

- `GET` and `HEAD /media/<key>`: public, `Cache-Control: public, max-age=31536000, immutable`, ETag, `If-None-Match` (304) and `Range` (206).
- `PUT` and `DELETE /media/<key>`: `Authorization: Bearer <MEDIA_GATEWAY_TOKEN>`, compared in constant time. Uploads need a `Content-Length` up to `MAX_UPLOAD_BYTES` (25 MB) and an allowed image, PDF or video type. `If-None-Match: *` makes a PUT create-only. `DELETE` is idempotent.
- Only keys under `media/` are served; traversal, empty segments and control characters are rejected.

The application selects the adapter in this order: `MEDIA_GATEWAY_URL` + `MEDIA_GATEWAY_TOKEN` (gateway), then `S3_BUCKET` (S3), then `BLOB_READ_WRITE_TOKEN` (Blob). In gateway mode, media URLs point at the Worker, `/api/media/file/<filename>` proxies it, and Buffer receives the Worker URL. `next.config.ts` allows the default Worker host and the configured one for `next/image`; the list is fixed at build time.

Order (each step needs owner approval):

1. Deploy the Worker. Dry run by default (`wrangler deploy --dry-run`, nothing uploaded):

   ```bash
   node scripts/deploy-gateway.mjs
   node scripts/deploy-gateway.mjs --apply
   ```

2. Copy the objects (`migrate-blob-to-r2.mjs`, below).
3. Set `storage.mode` to `gateway` in `deploy/vps/deploy.config.json` and run `deploy-vps.mjs --apply`: it generates the token, pushes it to the Worker, then writes the `.env`.
4. Rewrite the stored URLs to the Worker (`rewrite-blob-media-urls.mjs`, below). The default target is the gateway: `--gateway-url=`, otherwise `MEDIA_GATEWAY_URL`, otherwise `storage.gateway.url`. `--target=file-route` keeps the previous `/api/media/file/<filename>` rewrite.

Do not switch the mode before step 2: media URLs would point at objects not yet copied.

## Self-hosting on the shared VPS

Insight can run on the shared OVH VPS instead of Vercel. The Vercel deployment remains unchanged: it does not use the `Dockerfile`, and `output: 'standalone'` is enabled only when `NEXT_OUTPUT=standalone` (set by the image build).

Files:

- `Dockerfile`: the `runner` target (default) is the Next.js standalone server. It runs as the non-root `node` user and has an HTTP healthcheck. The `migrate` target runs `payload migrate`. The server never runs migrations at start.
- `deploy/vps/compose.yml`: a single service.
  - Memory: 640 MB (no swap), 448 MB heap.
  - CPU: 1.
  - Port: `127.0.0.1:8795`.
  - Filesystem: read-only root.
  - Logs: capped.
  - No `build:` key: the image is never built on the VPS.
- `deploy/vps/insight.caddy`: `insight.trigenys.com` → `127.0.0.1:8795` with zstd/gzip encoding. It is installed as `/etc/caddy/sites/insight.caddy`.
- `deploy/vps/deploy.config.json`: the host, paths, limits, environment sources and storage mode.
- `scripts/deploy-vps.mjs`: the deployment, run from this machine. Its logic is in `scripts/lib/vpsDeploy.mjs` and tested in `tests/unit/vpsDeploy.spec.ts`.

Prerequisites on this machine: Docker with buildx, `neonctl` authenticated, the SSH key `~/.ssh/id_ed25519_fleet_vps`, and the Vercel env backup listed in `deploy.config.json`.

```bash
node scripts/deploy-vps.mjs                       # dry run: reads the VPS, prints the plan (key names only)
node scripts/deploy-vps.mjs --apply               # build, transfer, write files, compose up, wait for healthy
node scripts/deploy-vps.mjs --apply --migrate     # also run payload migrate locally before the restart
node scripts/deploy-vps.mjs --apply --caddy       # also install the Caddy site, validate, reload
```

What `--apply` does, in order:

1. It refuses to deploy when the VPS has less than `minAvailableMB` (800) of memory available, as read from `free -m`.
2. It builds the image on this machine in a capped buildx builder named after its caps (`insight-capped-5g-3cpu`, see the build memory exception below). `docker buildx build` ignores `--memory`, so the cap lives on the builder.
3. With `--migrate`, it runs migrations from the `migrate` image on this machine (1 GB, 2 CPUs), against `DATABASE_URL_UNPOOLED`.
4. It runs `docker save | ssh docker load`. This step is skipped when the VPS already has that tag.
5. It writes `compose.yml` and `.env` (mode 600) under `/opt/trigenys-insight`, only when their content changes.
6. It runs `docker compose up -d`, records the tag in `DEPLOYED_IMAGE` (the previous one in `PREVIOUS_IMAGE`), and waits for the healthcheck.

A second `--apply` on the same commit builds nothing, transfers nothing and writes nothing.

The image tag is the commit (`git rev-parse --short=12`). `--apply` refuses a dirty tree unless `--allow-dirty` is passed.

### VPS `.env`

| Key | Source |
| --- | --- |
| `DATABASE_URL` | neonctl, pooled, role from `scripts/migration.config.json` |
| `DATABASE_URL_UNPOOLED` | neonctl, direct (migrations) |
| `NEXT_PUBLIC_SERVER_URL`, `NODE_ENV` | `deploy.config.json` |
| `INDEXNOW_KEY`, `EDITORIAL_OS_API_URL`, `NEXT_PUBLIC_POSTHOG_*` | Vercel env backup (`copyFromBackup`) |
| storage variables | `storage.mode` (below) |
| `PAYLOAD_SECRET`, `PREVIEW_SECRET` | generated once (32 random bytes), then never replaced |

Keys the script does not manage are preserved. When the storage mode changes, the variables of the old mode are removed. The plan prints key names and actions, never values.

The Vercel backup does not contain the following keys: `PUBLICATION_SCHEDULER_SECRET` (the Cloudflare scheduler Worker calls the site with it), `ARTICLE_VIEWS_SECRET`, `BUFFER_*` and `EDITORIAL_OS_API_TOKEN`. Add each one to the VPS `.env` once, with the same value as the current production. Later deployments keep them.

The `PAYLOAD_SECRET` on the VPS differs from the Vercel one. A new secret does the following:

- It invalidates every admin session: admins must sign in again. There is no data loss: no API keys and no encrypted fields depend on it.
- If `ARTICLE_VIEWS_SECRET` is unset, it changes the article-view fingerprints once, so a reader can be counted again on the first visit after the switch.

To keep both unchanged, copy the Vercel `PAYLOAD_SECRET` into the VPS `.env` before the first deploy. The script keeps whatever value is present.

### Storage mode (R2)

`storage.mode` in `deploy.config.json` selects the media adapter variables. Nothing else in the deployment changes:

- `vercel-blob` (current): copies `BLOB_READ_WRITE_TOKEN` from the backup. This mode is consistent while the database URLs still point at Blob.
- `s3-keys` (option a, an R2 API token): writes `S3_BUCKET`, `S3_ENDPOINT` and `S3_REGION` from `storage.s3`. It reads `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` from the local environment of the deploy run, or keeps the values already in the VPS `.env`. They are never stored in the repository.
- `gateway` (option b, chosen, see [ADR 0001](adr/0001-media-gateway.md)): writes `MEDIA_GATEWAY_URL` from `storage.gateway.url` and generates `MEDIA_GATEWAY_TOKEN` once (32 random bytes). An existing token is never replaced. When the token is new, `--apply` pushes it to the Worker with `wrangler secret put` through stdin, then writes the `.env`; nothing is printed. If the push fails, the `.env` is not written and the next run retries. `--sync-worker-secrets` (alias `--sync-gateway-secret`) pushes the current Worker secrets again (for example after recreating a Worker).

Other secrets shared with a Worker are declared in `env.workerSecrets` (`key`, `wranglerConfig`). Each is generated once, like `generateOnce`, and pushed to its Worker before the `.env` is written, only when it is new. `PUBLICATION_SCHEDULER_SECRET` is shared with `workers/publication-cron` this way. Pushing a new value replaces the one the Worker held for Vercel, so best-effort wake calls from Vercel fail until the cutover. The hourly reconciliation still publishes.

### Differences from Vercel

- The article-view endpoint counts only when `VERCEL_ENV=production`, and it trusts `x-vercel-forwarded-for` only on Vercel. On the VPS, views are not counted until a configurable trusted client-IP header is added. Caddy strips any client-supplied `X-Vercel-Forwarded-For`.
- Vercel Analytics and Speed Insights receive no data off Vercel.

### Rollback

- To roll back on the VPS to the previous image, run `cd /opt/trigenys-insight && sudo env INSIGHT_IMAGE=$(cat PREVIOUS_IMAGE) docker compose up -d`.
- To roll back to Vercel, point the `insight` DNS record at Vercel again. Vercel and its environment are not touched by the VPS deployment, and both read the same Neon database. Migrations must stay backward compatible while both can run.
- To remove the Caddy site, the script keeps the previous site file as `/etc/caddy/sites/insight.caddy.previous`. `caddy validate` failures restore it automatically.

## IndexNow

IndexNow support is optional and server-side only.

1. Generate a key that satisfies the IndexNow format (8-128 letters, numbers, or dashes).
2. Set `INDEXNOW_KEY` in the production environment.
3. Deploy, then confirm `https://insight.trigenys.com/indexnow-key.txt` returns only the configured key.
4. Publishing, materially updating, unpublishing, or deleting a post will notify the IndexNow endpoint for the affected canonical FR/EN URLs.
5. Failures are logged without exposing the key and never reject the editorial write.

IndexNow is a change-notification protocol. A successful response means the URL notification was received; it does not guarantee crawling or indexing. Google does not currently use IndexNow.

> Keep `INDEXNOW_KEY` server-side. Do not prefix the key with `NEXT_PUBLIC_` or expose it to client bundles.

## Build memory exception

The local image build is capped at 5 GB and 3 CPUs (`build` in `deploy/vps/deploy.config.json`), above the usual 3 GB Docker cap. `next build` with Turbopack was killed at 3 GB, even with the Node heap lowered to 2 GB, and Next 16 has no Turbopack memory limit. The cap still bounds the build. Check free RAM before a deploy. The builder name includes its caps, so a cap change creates a new builder; remove old ones with `docker buildx rm`.
