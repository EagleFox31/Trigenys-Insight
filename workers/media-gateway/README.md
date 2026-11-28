# Trigenys Insight media gateway

Worker bound to the R2 bucket `trigenys-insight-media` (binding `MEDIA`). It serves
`media/<key>` publicly and accepts authenticated writes from the application. Design
and reasons: [ADR 0001](../../docs/adr/0001-media-gateway.md).

| Method        | Auth           | Result                                                                              |
| ------------- | -------------- | ----------------------------------------------------------------------------------- |
| `GET`, `HEAD` | none           | 200, 206 (`Range`), 304 (`If-None-Match`), 404; immutable cache, ETag               |
| `PUT`         | `Bearer` token | 201; 411 without length, 413 over `MAX_UPLOAD_BYTES`, 415, 412 (`If-None-Match: *`) |
| `DELETE`      | `Bearer` token | 204, idempotent                                                                     |

Secret `MEDIA_GATEWAY_TOKEN`: generated and pushed by `scripts/deploy-vps.mjs`
(`wrangler secret put`, stdin). Without it, writes return 503. Never print it.

Deploy: `node scripts/deploy-gateway.mjs` (dry run), then `--apply`.
Tests: `tests/unit/mediaGateway.spec.ts` (in-memory R2 stand-in).
