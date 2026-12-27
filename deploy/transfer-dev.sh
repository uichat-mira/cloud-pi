#!/usr/bin/env bash
# GitHub-hosted runner only. The control socket keeps the password out of rsync.
set -Eeuo pipefail
umask 077
[[ $GITHUB_REPOSITORY == uichat-mira/cloud-pi && $GITHUB_REF == refs/heads/dev ]]
[[ $GITHUB_SHA =~ ^[a-f0-9]{40}$ ]]
[[ $HW_DEPLOY_HOST =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ && $HW_DEPLOY_USER =~ ^[a-zA-Z0-9_][a-zA-Z0-9_-]*$ && -n $HW_DEPLOY_PASSWORD ]]
id="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
[[ $id =~ ^[0-9]+-[0-9]+$ ]]
site=pi.6260381.xyz
root=/opt/cloud-pi
stage="$root/releases/ci-$id"
sock="$RUNNER_TEMP/pi.sock"
remote="$HW_DEPLOY_USER@$HW_DEPLOY_HOST"
opts=(-F /dev/null -4 -p 22 -S "$sock" -o StrictHostKeyChecking=yes
  -o HostKeyAlias=cloud-pi-dev -o HostKeyAlgorithms=ssh-ed25519
  -o "UserKnownHostsFile=$PWD/deploy/huawei.known_hosts" -o GlobalKnownHostsFile=/dev/null
  -o UpdateHostKeys=no -o ForwardAgent=no -o ClearAllForwardings=yes
  -o ServerAliveInterval=10 -o ServerAliveCountMax=6 -o ConnectTimeout=25
  -o ConnectionAttempts=2 -o NumberOfPasswordPrompts=1 -o PreferredAuthentications=password)
current() {
  local head
  head=$(gh api "repos/$GITHUB_REPOSITORY/branches/dev" --jq .commit.sha) || exit 1
  if [[ $head != "$GITHUB_SHA" ]]; then
    echo "::error::dev has moved. Refusing to deploy an older run."
    exit 1
  fi
}
current
SSHPASS="$HW_DEPLOY_PASSWORD" sshpass -e ssh "${opts[@]}" -MNf "$remote"
unset HW_DEPLOY_PASSWORD
ssh_cmd=(ssh -F /dev/null -S "$sock" -o BatchMode=yes -o ProxyCommand=false)
cleanup() {
  "${ssh_cmd[@]}" -O exit "$remote" 2>/dev/null || true
}
trap cleanup EXIT
"${ssh_cmd[@]}" "$remote" "set -eu; cd $root; test -d app; test -d releases; test -d data; test -s secrets/agent.env; mkdir -m 755 '$stage'"
# The comparison directory is read-only. Only unchanged bytes are reused, never inodes.
rsync -rlptzc --no-owner --no-group --timeout=150 --copy-dest="$root/app" \
  -e "${ssh_cmd[*]}" ./ "$remote:$stage/"
current
# A transient unit owns the swap and rollback even if the SSH session drops.
"${ssh_cmd[@]}" "$remote" "systemd-run --quiet --wait --collect --unit='cloud-pi-release-$id' /bin/bash '$stage/deploy/activate-dev.sh' '$GITHUB_SHA' '$id'"
"${ssh_cmd[@]}" "$remote" "grep -qx '$GITHUB_SHA' '$root/.deployed-cloud-pi-sha'"
curl --fail --silent --show-error --retry 3 --max-time 15 "https://$site/" | cmp -s - web/dist/index.html
curl --fail --silent --show-error --retry 3 --max-time 15 "https://$site/.well-known/mira-application" | jq -e '.appId and .manifestRevision' >/dev/null
echo "Verified $GITHUB_SHA on https://$site"
