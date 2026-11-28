# ADR 0001 — Media through a Worker gateway with an R2 binding

- Status: accepted (2026-11-28)
- Context: media move from Vercel Blob to the R2 bucket `trigenys-insight-media` while the application moves to the shared VPS.

## Decision

Media go through `workers/media-gateway`, a Worker bound to the bucket (`MEDIA`), and a Payload adapter `media-gateway` (`src/storage/gatewayAdapter.ts`). Reads are public on the Worker's `workers.dev` URL; writes and deletes need a shared bearer secret (`MEDIA_GATEWAY_TOKEN`) generated once by `deploy-vps`.

## Why not S3 keys (`@payloadcms/storage-s3`)

- R2 S3 keys come from an R2 API token. The Cloudflare OAuth login used by wrangler has no token-creation scope, so the keys would have to be created and pasted by hand, against the no-manual-secret rule.
- The VPS is small (3.7 GB, shared). Serving files through Payload's `/api/media/file` route would put every image read on the Node process; the Worker serves them at the edge with an immutable cache, ETag and ranges.
- A binding grants access to one bucket only; the shared secret only allows writes under `media/`.

## Reuse

- `Trigenys/trigenys-storage` (multi-tenant, WebP only, opaque IDs, D1 registry, HMAC tokens): **Learn**. It does not keep the 659 existing `media/<filename>` keys, PNG/JPEG uploads or deletes.
- `@payloadcms/plugin-cloud-storage`: **Adopt** for the adapter interface. `@payloadcms/storage-r2`: **Learn**; it needs the binding inside the Next.js process, which runs on the VPS, not on Workers.
- Gateway: **Build**, small (one handler file, tests modelled on `workers/publication-cron`).

## Consequences

- One more deployable (`scripts/deploy-gateway.mjs`, dry run by default) and one secret held in two places (Worker and VPS `.env`); `deploy-vps` pushes it before writing the `.env`, and `--sync-gateway-secret` resyncs it.
- Media URLs depend on the `workers.dev` host. Moving to a custom domain later means a new rewrite run (the script is idempotent) and a `next.config` host.
- Rollback: unset `MEDIA_GATEWAY_*` (S3 or Blob is selected again); rewritten URLs keep working as long as the Worker serves the objects.
