# Engineering lessons learned

This file is the RAIDER failure-memory location for Trigenys Insights.

Capture meaningful incidents and near misses that reveal a reusable lesson. Do not record noise.

## 2026-10-28 — Original image metadata pointed to a thumbnail

The live social upload exposed an original 1080×1350 media record whose filename
and URL referred to a 300×375 size. Its initial unsuffixed URL returned 404.
The installed cloud-storage hook uploads sizes concurrently with a shared
metadata object, while the Blob adapter mutates that object's filename.
Social uploads now persist a canonical original Blob filename using the verified
input bytes, repair the existing media ID on retry and point invalid derivative
references at the verified original. Asset validation compares the public file length with the original's
length. Tests cover the thumbnail/original mismatch and idempotent repair.
Dimensions in a database record do not prove that its URL serves that image.

## 2026-10-28 — A queued social request is not a confirmed Buffer draft

**Classification**
Automation / API contracts / observability

**Context and symptom**
Six Trigenys Group social requests were persisted but failed before any remote draft was confirmed. The client retained only generic error codes and always selected the article's hero image.

**Root cause and resolution**
Facebook's platform-specific post type was omitted. Generic GraphQL/mutation errors also concealed the distinction between input rejection and an unknown mutation outcome. Add the required Facebook metadata, fixed-vocabulary typed diagnostics, an explicit locale/channel-bound social media selection and actual remote-media receipts. LinkedIn's production cause must be established from those diagnostics rather than inferred from Facebook's error.

**Prevention and generalized lesson**
Test platform-specific request contracts, image-only edits, external changes, safe diagnostics and retry reconciliation. Reuse export and remote IDs. Treat persistence, remote draft confirmation and approved scheduling as separate states; never report or infer the next state from the previous one.

## Template

### YYYY-MM-DD — Short title

**Classification**  
Architecture / analytics / security / CI-CD / data / dependencies / infrastructure / release / automation / UX / performance / tests / process

**Context**  
What was being changed?

**Symptom / impact**  
What failed or nearly failed?

**Root cause**  
Why did it happen?

**Resolution**  
What fixed the immediate problem?

**Prevention**  
What test, guardrail, validation, checklist or architecture change now reduces recurrence?

**Generalized lesson**  
What should remain true beyond this incident?

**Derived principle / standard change**  
If this exposed a RAIDER gap, what pattern, ADR or convention should change?

---

## 2026-09-22 — Sticky TOC constrained by its parent

**Classification**  
UX / CSS layout

**Context**  
The article table of contents was intended to remain visible during vertical reading.

**Symptom / impact**  
The inner panel used `position: sticky`, but disappeared while the reader scrolled through the article.

**Root cause**  
The sticky element lived inside a grid child whose height collapsed to the TOC content because the parent grid used `align-items: start`. Sticky positioning was therefore bounded by a container no taller than itself.

**Resolution**  
Move sticky positioning to the grid `aside` and constrain only the inner panel's viewport height.

**Prevention**  
For future sticky UI, verify the complete ancestor chain and scroll container before changing `top` values.

**Generalized lesson**  
Sticky positioning is a relationship between an element and its containing/scrolling ancestors, not a property that can be debugged in isolation.

**Derived principle / standard change**  
When a layout behavior depends on CSS containment, test it at realistic page height rather than only at the initial viewport.

---

## 2026-09-22 — Production fix existed only in an unmerged PR

**Classification**  
Release / process

**Context**  
A sticky TOC correction had passed review but had not reached the production branch.

**Symptom / impact**  
The code description was correct while the public site still exhibited the old behavior.

**Root cause**  
Implementation state and deployment state were conflated.

**Resolution**  
Verify the PR status and production branch before claiming a fix is live.

**Prevention**  
For user-visible fixes, report separately: coded → CI green → merged → production deployment verified.

**Generalized lesson**  
A correct patch is not a production fix until the deployed revision contains it.

---

## 2026-11-09 — Fresh database cannot run the full migration chain

**Classification**  
Near miss / data migrations

**Context**  
Local verification of the SEO/GEO changes needed an empty Postgres with all migrations applied.

**Symptom / impact**  
`pnpm db:migrate` stops on production-specific content migrations (`20261015_161000_repair_article_translations`, `20261015_162000_archive_ecommerce_duplicate`, `20261016_*` LinkedIn/AgenStudio drafts) whose guards throw when the expected production rows are absent. A new environment (CI, preview database, disaster recovery) cannot be provisioned without manual intervention.

**Root cause**  
Content repair migrations treat "target rows absent" as a failed precondition instead of a no-op.

**Resolution**  
For the throwaway verification database only, those migrations were marked as applied by hand. No migration was changed in this PR.

**Prevention**  
Content migrations must be idempotent: when none of their target rows exist they log and return; they throw only when targets exist in an unexpected state. Track the fix in a dedicated issue and add a CI job that migrates an empty database.

**Generalized lesson**  
A migration chain that only succeeds on one specific database is not a migration chain; empty-database convergence is part of the contract.

## 2026-11-26 — Admin import map depended on the active storage adapter

Near miss while adding the S3/R2 media adapter beside Vercel Blob. Each Payload
cloud-storage adapter registers its own client upload handler in the admin import
map, so the committed `importMap.js` matched only the environment that generated
it: switching to `S3_BUCKET` would have left the admin without
`S3ClientUploadHandler`. `mediaStoragePlugin` now registers both handlers whatever
adapter is selected, and `tests/unit/mediaStorage.spec.ts` asserts it for S3, Blob
and local modes. Generated artifacts must not vary with runtime environment
variables; when a plugin is chosen from the environment, check its build-time
side effects (import map, schema fields) in every mode.

## 2026-11-26 — Blob listing pathname mistaken for the object key

Near miss before the first R2 copy. The migration keyed R2 objects by the
pathname returned by the Blob list API, and the dry run listing showed 203 paths
held by several objects. That pathname is the name requested at upload time:
it omits the random suffix that `addRandomSuffix` adds to the URL, so re-uploads
of a file share it, and keys built from it do not match the `filename` that the
S3 adapter reads. A copy would have overwritten objects with each other, and the
rewritten URLs would have pointed at the wrong files. Copy keys and rewritten URLs
now come from the media table (`url` and `filename`, `sizes_*_url` and
`sizes_*_filename`). Only the Blob object the database references is copied.
`--apply` refuses to run without the database, and the dry run lists unresolved
paths as "to arbitrate". Tests in `tests/unit/mediaMigration.spec.ts` cover
re-uploads, a size URL carrying a second suffix, and encoding differences.
Lesson: during a storage migration, derive keys from the record the application
reads at runtime, never from the source provider's listing, and check one real
object end to end before trusting a plan.

## 2026-11-28 — `docker buildx build` ignores the memory cap

Near miss while preparing the VPS image. The machine rule says that every Docker
build is capped (`--memory`, `--cpus`). With BuildKit, `docker build` maps to
`docker buildx build`, which does not apply `--memory` to the build steps. A
`next build` could therefore use all of the host memory while the command looked
capped. `scripts/deploy-vps.mjs` builds only in a `docker-container` buildx
builder created with `memory`, `memory-swap` and `cpu-quota` driver options
(`deploy.config.json` `build`). The Dockerfile also bounds the Node heap
(`--max-old-space-size=2560`). `tests/unit/vpsDeploy.spec.ts` asserts the configured caps.
Lesson: check that a resource limit is enforced by the component that does the
work, not only accepted by the command line.

## 2026-11-28 — Hero images carrying baked-in text

Content defect found after the desktop carousel started overlaying the title and
excerpt on hero images. From post #84 onward, the automated publisher uploaded
Trigenys text banners (title, figures, logo) as `heroImage`, so the homepage and
article cards showed the title twice and text collided with the overlay. Root
cause: the MCP contract never said what a hero image may contain, and the
publisher's prompt lives outside any repository. The rule is now in the MCP tool
descriptions (`HERO_IMAGE_RULE`) and a unit test asserts it is present on every
tool that uploads media or sets `heroImage`. Text banners belong in
`socialMediaId`. Lesson: when a client outside the repository produces content,
state the content contract in the tool descriptions it reads, and test that the
contract stays there.
