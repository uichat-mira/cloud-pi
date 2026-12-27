#!/usr/bin/env bash
# Exercise the production directory swap, snapshot, readiness check and recovery
# without touching a service manager, the network, or application credentials.
set -euo pipefail
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
export SANDBOX="$sandbox" PATH="$sandbox/bin:$PATH"
root="$sandbox/opt/cloud-pi"
panel="$sandbox/www/wwwroot/pi.6260381.xyz"
mkdir -p "$sandbox/bin" "$panel" "$root"/{app/web/dist,backups,secrets,data/research-runs,releases}
sed -e "s|/opt/cloud-pi|$root|g" -e "s|/www/wwwroot|$sandbox/www/wwwroot|g" \
    -e "s|/proc/\$pid/cwd|\$SANDBOX/live-cwd|g" deploy/activate-dev.sh > "$sandbox/activate"
cat > "$sandbox/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
set -eu
app="$SANDBOX/opt/cloud-pi/app"
case "$1" in
  is-active) test -L "$SANDBOX/live-cwd" ;;
  show) if [[ "$*" == *WorkingDirectory* ]]; then echo "$app"; else echo 10; fi ;;
  stop) rm -f "$SANDBOX/live-cwd" ;;
  start) test ! -e "$app/broken-start" && ln -s "$app" "$SANDBOX/live-cwd" ;;
  *) exit 9 ;;
esac
STUB
cat > "$sandbox/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -eu
app="$SANDBOX/live-cwd"
case "${!#}" in
  */v1/health) [[ ! -f "$app/broken-health" ]] ;;
  */v1/status) printf 401 ;;
  */.well-known/mira-application) echo '{"appId":"fixture"}' ;;
  */) cat "$app/web/dist/index.html" ;;
  *) exit 9 ;;
esac
STUB
printf '#!/bin/sh\nexit 0\n' > "$sandbox/bin/sleep"
chmod +x "$sandbox"/bin/*
ln -s "$root/app" "$sandbox/live-cwd"
printf 'CLOUD_AGENT_STATE_DIR=%s/data\nRESEARCH_RUNS_DIR=%s/data/research-runs\n' \
  "$root" "$root" > "$root/secrets/agent.env"
printf 'keep-state' > "$root/data/check"
printf 'previous' > "$root/app/web/dist/index.html"
printf '%040d\n' 1 > "$root/.deployed-cloud-pi-sha"
printf 'prior receipt\n' > "$panel/DEPLOYMENT.txt"
new=$(printf '%040d' 2)
for scenario in broken-start broken-health healthy; do
  case $scenario in
    broken-start) id=11-1 ;;
    broken-health) id=12-1 ;;
    healthy) id=13-1 ;;
  esac
  stage="$root/releases/ci-$id"
  mkdir -p "$stage"/{src/api,src/entry,web/dist}
  echo 'export {}' > "$stage/src/api/owner-gateway.mjs"
  echo 'process.exit(0)' > "$stage/src/entry/main.mjs"
  printf 'candidate' > "$stage/web/dist/index.html"
  touch "$stage/$scenario"
  if [[ $scenario == healthy ]]; then
    bash "$sandbox/activate" "$new" "$id"
    grep -qx "$new" "$root/.deployed-cloud-pi-sha"
    grep -q "$new" "$panel/DEPLOYMENT.txt"
    grep -qx candidate "$sandbox/live-cwd/web/dist/index.html"
    grep -qx previous "$root/backups/ci-$id/app/web/dist/index.html"
  else
    if bash "$sandbox/activate" "$new" "$id"; then exit 1; fi
    grep -qx "$(printf '%040d' 1)" "$root/.deployed-cloud-pi-sha"
    grep -qx 'prior receipt' "$panel/DEPLOYMENT.txt"
    grep -qx previous "$sandbox/live-cwd/web/dist/index.html"
  fi
  grep -qx keep-state "$root/data/check"
  tar -xOf "$root/backups/ci-$id/data.tar" data/check | grep -qx keep-state
done
