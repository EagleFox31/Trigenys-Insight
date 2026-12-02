#!/usr/bin/env bash
# Install the already built, approved media fix on the existing Insight VPS.
# No local build, database migration, .env rewrite, DNS or Caddy change.
set -euo pipefail
[[ "$EUID" -eq 0 ]] || { echo "Run this installer with sudo bash."; exit 1; }
insight_dir=/opt/trigenys-insight
insight_image=trigenys-insight:d43c589b8630
insight_sha=d43c589b8630c3f62b40b23f051be102f551edc7
insight_archive_sha=a8cf83f88f7f091a2d7de21f08da6c7556394a87144cc68b912b1a1362f4ab00
[[ -f "$insight_dir/compose.yml" && -f "$insight_dir/.env" ]] || { echo "Existing Insight deployment not found."; exit 1; }
exec 9>"$insight_dir/.media-fix-174.lock"
flock -n 9 || { echo "Another media-fix installation is running."; exit 1; }
insight_current_sha=$(docker inspect -f '{{ index .Config.Labels "org.opencontainers.image.revision" }}' insight)
insight_health=$(docker inspect -f '{{.State.Health.Status}}' insight)
if [[ "$insight_current_sha" == "$insight_sha" && "$insight_health" == healthy ]]; then
  echo "Approved image already running and healthy."
  exit 0
fi
insight_available_ram=$(awk '/MemAvailable:/{print int($2/1024)}' /proc/meminfo)
insight_available_disk=$(df -Pm "$insight_dir" | awk 'NR==2{print $4}')
(( insight_available_ram >= 800 )) || { echo "Not enough available RAM: ${insight_available_ram} MB; minimum 800 MB. Nothing deployed."; exit 1; }
(( insight_available_disk >= 2048 )) || { echo "Not enough available disk: ${insight_available_disk} MB; minimum 2048 MB. Nothing deployed."; exit 1; }
insight_old_id=$(docker inspect -f '{{.Image}}' insight)
insight_old_ref=$(docker inspect -f '{{.Config.Image}}' insight)
insight_tmp=$(mktemp -d "$insight_dir/.media-fix-174.XXXXXX")
trap 'rm -rf "$insight_tmp"' EXIT
curl --fail --location --retry 2 --max-time 300 \
  https://github.com/EagleFox31/Trigenys-Insight/releases/download/media-fix-174-d43c589b8630/insight-image.tar.gz \
  --output "$insight_tmp/image.tar.gz"
printf '%s  %s\n' "$insight_archive_sha" "$insight_tmp/image.tar.gz" | sha256sum --check -
gzip -dc "$insight_tmp/image.tar.gz" | docker load
[[ "$(docker image inspect -f '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$insight_image")" == "$insight_sha" ]] || { echo "Image revision mismatch. Nothing deployed."; exit 1; }
insight_new_id=$(docker image inspect -f '{{.Id}}' "$insight_image")
[[ "$(docker inspect -f '{{.Image}}' insight)" == "$insight_old_id" ]] || { echo "Concurrent deployment detected. Nothing replaced."; exit 1; }
insight_compose=(docker compose --project-directory "$insight_dir" -f "$insight_dir/compose.yml")
insight_new_ok=false
if INSIGHT_IMAGE="$insight_image" "${insight_compose[@]}" up -d --no-deps --pull never insight; then
  for insight_attempt in {1..36}; do
    insight_health=$(docker inspect -f '{{.State.Health.Status}}' insight)
    if [[ "$insight_health" == healthy ]]; then insight_new_ok=true; break; fi
    [[ "$insight_health" == unhealthy ]] && break
    sleep 5
  done
fi
insight_running_id=$(docker inspect -f '{{.Image}}' insight)
if [[ "$insight_running_id" != "$insight_new_id" && "$insight_running_id" != "$insight_old_id" ]]; then
  echo "Another image is now running; preserving that concurrent deployment."
  exit 1
fi
if [[ "$insight_new_ok" != true || "$insight_running_id" != "$insight_new_id" ]]; then
  echo "New image did not become healthy; restoring the previous image."
  INSIGHT_IMAGE="$insight_old_id" "${insight_compose[@]}" up -d --no-deps --pull never insight
  exit 1
fi
printf '%s\n' "$insight_old_ref" > "$insight_dir/PREVIOUS_IMAGE"
printf '%s\n' "$insight_image" > "$insight_dir/DEPLOYED_IMAGE"
echo "Approved media fix installed; container healthy. CMS media upload still needs verification."
