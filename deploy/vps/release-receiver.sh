#!/usr/bin/env bash
# Root-owned, forced SSH command. Never execute shell supplied by the caller.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077

die() { printf 'Insight release rejected: %s\n' "$1" >&2; exit 1; }

valid_header() {
  [[ $# -eq 7 && "$1" =~ ^[0-9a-f]{40}$ &&
     "$2" =~ ^trigenys-insight:[0-9a-f]{12,40}$ &&
     "$3" =~ ^[0-9a-f]{64}$ &&
     "$4" =~ ^sha256:[0-9a-f]{64}$ &&
     "$5" =~ ^[1-9][0-9]{0,9}$ && "$6" =~ ^[1-9][0-9]{0,9}$ &&
     "$7" =~ ^[0-9a-f]{64}$ ]] || return 1
  (( $5 <= 4000000000 && $6 <= 1500000000 ))
}

running_ref() { docker inspect --format '{{.Config.Image}}' insight; }
running_id() { docker inspect --format '{{.Image}}' insight; }
compose_hash() { sha256sum compose.yml | cut -d' ' -f1; }
healthy() {
  [[ "$(docker inspect --format '{{.State.Health.Status}}' insight 2>/dev/null)" == healthy ]] &&
    [[ "$(running_id)" == "$1" ]] &&
    curl --silent --show-error --fail --max-time 8 --output /dev/null http://127.0.0.1:8795/fr &&
    curl --silent --show-error --fail --max-time 8 --output /dev/null https://insight.trigenys.com/fr
}
wait_healthy() {
  local expected="$1" deadline=$((SECONDS+180))
  while (( SECONDS < deadline )); do
    if healthy "$expected"; then return 0; fi
    sleep 5
  done
  return 1
}
switch_image() {
  INSIGHT_IMAGE="$1" timeout 120 docker compose -f compose.yml up -d --no-build --pull never insight
}
atomic_marker() {
  local tmp
  tmp=$(mktemp ".marker.XXXXXXXX")
  printf '%s\n' "$2" > "$tmp"
  mv -f -- "$tmp" "$1"
}
archive=''
switched=0
old=''
old_id=''
cleanup() {
  local rc=$?
  trap - EXIT
  trap '' HUP INT TERM
  set +e
  if (( rc != 0 && switched == 1 )); then
    printf 'Deployment failed; rolling back to %s\n' "$old" >&2
    if switch_image "$old" && wait_healthy "$old_id"; then
      if atomic_marker DEPLOYED_IMAGE "$old"; then
        printf 'Rollback healthy; release remains failed.\n' >&2
      else
        printf 'CRITICAL: rollback healthy but deployment marker update failed.\n' >&2
      fi
    else
      printf 'CRITICAL: rollback not healthy; operator action required.\n' >&2
    fi
  fi
  [[ -z "$archive" ]] || rm -f -- "$archive"
  exit "$rc"
}

main() {
  [[ "$EUID" == 0 && $# == 0 ]] || die 'root-owned receiver only; no arguments'
  cd /opt/trigenys-insight
  [[ -f .env && -f compose.yml ]] || die 'existing production configuration missing'
  exec 9>/run/lock/trigenys-insight-release.lock
  flock -n 9 || die 'another release is active'
  trap cleanup EXIT
  trap 'exit 130' HUP INT TERM
  local header mode sha expected config_hash image_id image_size bytes checksum extra ref avail needed old_health
  IFS= read -r -t 30 header || die 'missing protocol header'
  read -r mode sha expected config_hash image_id image_size bytes checksum extra <<< "$header"
  old=$(running_ref)
  old_id=$(running_id)
  [[ "$old" =~ ^trigenys-insight:[0-9a-f]{12,40}$ ]] || die 'unrecognized current image'
  [[ "$old_id" =~ ^sha256:[0-9a-f]{64}$ ]] || die 'invalid current image ID'
  old_health=$(docker inspect --format '{{.State.Health.Status}}' insight)
  [[ "$old_health" == healthy ]] && healthy "$old_id" || die 'current deployment is not healthy; recover before release'
  if [[ "$mode" == status && "$header" == status ]]; then
    printf '%s %s\n' "$old" "$(compose_hash)"
    return
  fi
  [[ "$mode" == release && -z "$extra" ]] && valid_header "$sha" "$expected" "$config_hash" "$image_id" "$image_size" "$bytes" "$checksum" || die 'invalid release header'
  [[ "$old" == "$expected" && "$(compose_hash)" == "$config_hash" ]] || die 'production changed since preflight'
  ref="trigenys-insight:$sha"
  # An existing same-revision tag must never be overwritten with a different image.
  if docker image inspect "$ref" >/dev/null 2>&1; then
    [[ "$(docker image inspect --format '{{.Id}}' "$ref")" == "$image_id" ]] || die 'immutable tag collision; investigate or use the existing image'
  fi
  if [[ "$old" == "$ref" && "$old_id" == "$image_id" ]]; then
    printf 'Revision already deployed; run status before retry.\n' >&2
    die 'no switch needed'
  fi
  # Preserve the existing fleet guard. Account for compressed transfer, expanded
  # layers and temporary Docker extraction; never prune other services' images.
  (( $(awk '/MemAvailable:/ {print int($2/1024)}' /proc/meminfo) >= 800 )) || die 'less than 800 MiB RAM available'
  needed=$(( bytes + 2*image_size + 536870912 ))
  avail=$(df -PB1 . /var/lib/docker | awk 'NR>1 {if(min==0 || $4<min) min=$4} END {printf "%.0f", min}')
  [[ "$avail" =~ ^[0-9]+$ ]] && (( avail >= needed )) || die 'insufficient disk for transfer and safe rollback'
  archive=$(mktemp '.release.XXXXXXXX.tar.gz')
  # Bounded input; neither partial transfers nor corrupt archives reach Docker.
  timeout 480 head -c "$bytes" > "$archive"
  [[ "$(stat -c '%s' "$archive")" == "$bytes" ]] || die 'truncated archive'
  [[ "$(sha256sum "$archive" | cut -d' ' -f1)" == "$checksum" ]] || die 'archive checksum mismatch'
  timeout 300 docker load --input "$archive" >/dev/null
  [[ "$(docker image inspect --format '{{.Id}}' "$ref")" == "$image_id" ]] || die 'image ID mismatch'
  [[ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$ref")" == "$sha" ]] || die 'revision label mismatch'
  [[ "$(docker image inspect --format '{{.Config.User}}' "$ref")" == node ]] || die 'unexpected image user'
  [[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$ref")" == linux/amd64 ]] || die 'wrong image platform'
  rm -f -- "$archive"
  archive=''
  switched=1
  switch_image "$ref"
  wait_healthy "$image_id" || die 'candidate health or HTTP smoke failed'
  atomic_marker PREVIOUS_IMAGE "$old"
  atomic_marker DEPLOYED_IMAGE "$ref"
  switched=0
  printf 'Deployed %s; container and HTTP checks healthy\n' "$sha"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
