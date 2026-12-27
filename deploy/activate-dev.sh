#!/usr/bin/env bash
# Called by systemd on the Huawei host. Only this service pair owns the live app.
set -Eeuo pipefail
umask 077
sha=$1
id=$2
[[ $sha =~ ^[a-f0-9]{40}$ && $id =~ ^[0-9]+-[0-9]+$ ]]
cd /opt/cloud-pi
exec 9>.dev-deploy.lock
flock -w 90 9
stage="$PWD/releases/ci-$id"
backup="$PWD/backups/ci-$id"
receipt=/www/wwwroot/pi.6260381.xyz/DEPLOYMENT.txt
agent=cloud-pi-agent.service
gateway=cloud-pi-gateway.service
site=pi.6260381.xyz
env_file="$PWD/secrets/agent.env"

# Never move an installation that stores state under the code directory.
[[ -d app && ! -L app && -d data && ! -L data && -s $env_file ]]
[[ -d $stage && ! -L $stage && ! -e $backup && -d $(dirname "$receipt") ]]
[[ -s "$stage/web/dist/index.html" && -s "$stage/src/api/owner-gateway.mjs" ]]
node - "$env_file" <<'NODE'
const { parseEnv } = require('node:util');
const { readFileSync, realpathSync } = require('node:fs');
const env = parseEnv(readFileSync(process.argv[2], 'utf8'));
if (realpathSync(env.CLOUD_AGENT_STATE_DIR) !== '/opt/cloud-pi/data' ||
    realpathSync(env.RESEARCH_RUNS_DIR) !== '/opt/cloud-pi/data/research-runs') process.exit(1);
NODE
systemctl is-active --quiet "$gateway"
systemctl is-active --quiet "$agent"
for unit in "$agent" "$gateway"; do
  [[ $(systemctl show "$unit" -p WorkingDirectory --value) == "$PWD/app" ]]
done
(cd "$stage" && node --env-file="$env_file" src/entry/main.mjs --channels none --check >/dev/null)
(( $(df -Pk . | awk 'END {print $4}') > $(du -sk data | cut -f1) + 524288 ))
mkdir -m 700 "$backup"
cp .deployed-cloud-pi-sha "$backup/version"
if [[ -f $receipt ]]; then cp "$receipt" "$backup/receipt"; fi

healthy() {
  local url=http://127.0.0.1:8793 unit pid
  for unit in "$agent" "$gateway"; do
    systemctl is-active --quiet "$unit" || return 1
    pid=$(systemctl show "$unit" -p MainPID --value) || return 1
    [[ $pid != 0 && /proc/$pid/cwd -ef app ]] || return 1
  done
  curl -fsS --max-time 3 http://127.0.0.1:8787/v1/health >/dev/null 2>&1 || return 1
  [[ $(curl -s --max-time 3 -o /dev/null -w '%{http_code}' "$url/v1/status") == 401 ]] || return 1
  curl -fs --max-time 4 "$url/" | cmp -s - app/web/dist/index.html || return 1
  curl -fs --max-time 5 --resolve "$site:443:127.0.0.1" "https://$site/" | cmp -s - app/web/dist/index.html || return 1
  curl -fs --max-time 5 --resolve "$site:443:127.0.0.1" "https://$site/.well-known/mira-application" |
    node -e 'if (!JSON.parse(require("fs").readFileSync(0)).appId) process.exit(1)' 2>/dev/null
}
wait_ready() {
  for _ in {1..24}; do
    if healthy; then sleep 2; healthy && return 0; fi
    sleep 2
  done
  return 1
}

restore() {
  trap - ERR HUP INT TERM
  set +e
  if [[ -d "$backup/app" ]]; then
    systemctl stop "$gateway" "$agent"
    if [[ -e app ]]; then mv -T app "$stage" || exit 2; fi
    mv -T "$backup/app" app || exit 2
  fi
  cp "$backup/version" .deployed-cloud-pi-sha
  if [[ -f $backup/receipt ]]; then cp "$backup/receipt" "$receipt"; else rm -f "$receipt"; fi
  systemctl start "$agent" "$gateway"
  if wait_ready; then echo "Previous app recovered"; else echo "Recovery needs attention" >&2; fi
  exit 1
}

trap restore ERR HUP INT TERM
systemctl stop "$gateway" "$agent"
tar -cf "$backup/data.tar" data
mv -T app "$backup/app"
mv -T "$stage" app
systemctl start "$agent" "$gateway"
wait_ready
printf '%s\n' "$sha" > .deployed-cloud-pi-sha.next
{
  echo '烤派 · Cloud Pi'
  echo "dev   $sha"
  echo "https://github.com/uichat-mira/cloud-pi/actions/runs/${id%-*}"
  TZ=Asia/Shanghai date '+部署完成  %Y-%m-%d %H:%M:%S  北京时间'
  echo '已验证  Agent / Gateway / 首页 / Mira ID 应用清单'
} > "$receipt.next"
chmod 0644 "$receipt.next"
mv -T "$receipt.next" "$receipt"
mv -T .deployed-cloud-pi-sha.next .deployed-cloud-pi-sha
trap - ERR HUP INT TERM
echo "Cloud Pi dev $sha healthy"

# This namespace is owned exclusively by this script. Keep two previous releases.
find backups -regextype posix-extended -mindepth 1 -maxdepth 1 -type d \
  -regex 'backups/ci-[0-9]+-[0-9]+' -printf '%T@ %p\n' |
  sort -rn | tail -n +3 | cut -d' ' -f2- | xargs -r rm -rf -- || echo 'Snapshot cleanup deferred' >&2
