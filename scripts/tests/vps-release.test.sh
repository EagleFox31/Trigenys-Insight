#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../../deploy/vps/release-receiver.sh"
sha=$(printf '%040d' 1)
digest=$(printf '%064d' 2)
valid_header "$sha" "trigenys-insight:d43c589b8630" "$digest" "sha256:$digest" 100000000 20000000 "$digest"
for bad in 'bad' '../etc/passwd' '$(id)' 'trigenys-insight:latest'; do
  if valid_header "$sha" "$bad" "$digest" "sha256:$digest" 100 100 "$digest"; then exit 1; fi
done
if valid_header "$sha" "trigenys-insight:d43c589b8630" "$digest" "sha256:$digest" 100 1500000001 "$digest"; then exit 1; fi
if valid_header "$sha" "trigenys-insight:d43c589b8630" "$digest" "sha256:$digest" 0 100 "$digest"; then exit 1; fi
if valid_header "$sha" "trigenys-insight:d43c589b8630" "$digest" "sha256:$digest" 100 100 bad; then exit 1; fi
# Exercise the real rollback EXIT handler with mocked switch/health and a temp
# directory, never invoking Docker or touching /opt on the runner.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
(
  cd "$tmp"
  archive=$(mktemp)
  old="trigenys-insight:d43c589b8630"
  old_id="sha256:$digest"
  switched=1
  switch_image() { printf '%s\n' "$1" > switched-to; }
  wait_healthy() { [[ "$1" == "$old_id" ]]; }
  trap cleanup EXIT
  exit 42
) && exit 1 || [[ $? == 42 ]]
[[ "$(cat "$tmp/switched-to")" == "trigenys-insight:d43c589b8630" ]]
[[ "$(cat "$tmp/DEPLOYED_IMAGE")" == "trigenys-insight:d43c589b8630" ]]
[[ -z "$(find "$tmp" -maxdepth 1 -type f ! -name switched-to ! -name DEPLOYED_IMAGE -print)" ]]
(
  cd "$tmp"
  switched=1
  old="trigenys-insight:d43c589b8630"
  old_id="sha256:$digest"
  switch_image() { return 1; }
  wait_healthy() { return 1; }
  trap cleanup EXIT
  exit 43
) && exit 1 || [[ $? == 43 ]]
echo 'VPS release protocol and rollback handler checks passed'
