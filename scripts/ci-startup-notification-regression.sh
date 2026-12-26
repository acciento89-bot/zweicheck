#!/usr/bin/env bash
# Disposable GitHub-hosted CI only. No deployment, published port, or provider credentials.
set -Eeuo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == Linux && ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT:-} =~ ^[0-9]+$ && -d ${RUNNER_TEMP:-/nonexistent} && -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} ]] || { echo 'Refused outside isolated local CI' >&2; exit 1; }
d() { timeout -k 5s 30s docker "$@"; }
[[ $(d context show) == default ]] || { echo 'Refused non-default Docker context' >&2; exit 1; }
pg_image=$(d image inspect --format '{{.Id}}' postgres:17-alpine)
app_image=$(d image inspect --format '{{.Id}}' zweicheck:test)
[[ $pg_image =~ ^sha256:[0-9a-f]{64}$ && $app_image =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
umask 077
scratch=$(mktemp -d "$RUNNER_TEMP/zc-startup-ci.XXXXXXXX")
suffix=${scratch##*.}
owner="${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-${suffix}"
label="org.kamilunavo.zweicheck.startup-ci=$owner"
net="zc-startup-$owner-net"; pg="zc-startup-$owner-db"; app="zc-startup-$owner-app"
# Exact predeclared names plus unique ownership label recover lost create responses.
remove_owned() {
  local kind=$1 name=$2 found id own extra
  if [[ $kind == container ]]; then
    found=$(d container ls -a --no-trunc --filter "name=^/$name$" --format '{{.ID}}') || return 1
  else
    found=$(d network ls --no-trunc --filter "name=^$name$" --format '{{.ID}}') || return 1
  fi
  [[ -n $found ]] || return 0
  [[ $found =~ ^[0-9a-f]{64}$ ]] || return 1
  if [[ $kind == container ]]; then
    read -r id own extra <<< "$(d container inspect --format '{{.Id}} {{index .Config.Labels "org.kamilunavo.zweicheck.startup-ci"}}' "$found")"
  else
    read -r id own extra <<< "$(d network inspect --format '{{.Id}} {{index .Labels "org.kamilunavo.zweicheck.startup-ci"}}' "$found")"
  fi
  [[ $id == "$found" && $own == "$owner" && -z $extra ]] || return 1
  if [[ $kind == container ]]; then d container rm -f "$id"; else d network rm "$id"; fi
}
cleanup() {
  local rc=$? failed=0
  trap - EXIT INT TERM HUP
  remove_owned container "$app" || failed=1
  remove_owned container "$pg" || failed=1
  remove_owned network "$net" || failed=1
  # Only the exact owner scratch file and directory created above.
  rm -f "$scratch/test.tap"; rmdir "$scratch" || failed=1
  if [[ $failed == 1 ]]; then echo 'Exact CI resource cleanup failed' >&2; exit 1; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
net_id=$(d network create --internal --label "$label" "$net")
[[ $net_id =~ ^[0-9a-f]{64}$ ]] || exit 1
pg_id=$(d container create --pull never --name "$pg" --label "$label" --network "$net_id" --network-alias startup-db --tmpfs /var/lib/postgresql/data:rw --env POSTGRES_DB=zweicheck_startup_scratch --env POSTGRES_USER=startupqa --env POSTGRES_PASSWORD=synthetic-only "$pg_image")
[[ $pg_id =~ ^[0-9a-f]{64}$ ]] || exit 1
d container start "$pg_id" >/dev/null
ready=0
for attempt in {1..30}; do
  if timeout -k 2s 5s docker container exec "$pg_id" pg_isready -h 127.0.0.1 -U startupqa -d zweicheck_startup_scratch >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[[ $ready == 1 ]] || exit 1
app_id=$(d container create --pull never --name "$app" --label "$label" --network "$net_id" --env ZWEICHECK_STARTUP_QA_DATABASE_URL=postgresql://startupqa:synthetic-only@startup-db:5432/zweicheck_startup_scratch --env ZWEICHECK_STARTUP_QA_RUNTIME=/app "$app_image" node --test --test-reporter=tap /app/tests/startup-notification-schema.test.js)
[[ $app_id =~ ^[0-9a-f]{64}$ ]] || exit 1
timeout -k 5s 180s docker container start -a "$app_id" | tee "$scratch/test.tap" || exit 1
exit_code=$(d container inspect --format '{{.State.ExitCode}}' "$app_id") || exit 1
[[ $exit_code == 0 ]] || { echo "Candidate regression exited unsuccessfully" >&2; exit 1; }
for summary in '# tests 1' '# pass 1' '# fail 0' '# skipped 0'; do
  count=$(awk -v expected="$summary" '$0 == expected { n++ } END { print n+0 }' "$scratch/test.tap")
  [[ $count == 1 ]] || { echo "Missing or repeated TAP summary: $summary" >&2; exit 1; }
done
echo 'Actual image startup regression executed exactly one test, passed and not skipped.'
