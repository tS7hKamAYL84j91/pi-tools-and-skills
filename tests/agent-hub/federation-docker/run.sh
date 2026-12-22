#!/usr/bin/env bash
# Two independent users, sshd instances, Pi sessions, homes and registries.
# Only test code and dependencies are mounted (read-only). No published ports.
set -euo pipefail
cd "$(dirname "$0")/../../.."
image=$(docker image inspect --format '{{.Id}}' "${HUB_TEST_IMAGE:-nvcr.io/nvidia/pytorch:26.01-py3}")
node=$(realpath "$(command -v node)")
[[ -d node_modules/@earendil-works/pi-coding-agent ]]
net="hub-test-$(node -p 'crypto.randomUUID()')"
a=$net-alpha; b=$net-beta
mounts=(--mount "type=bind,src=$node,dst=/usr/local/bin/node,readonly")
for item in package.json extensions/pi-agent-hub scripts/agent-hub-receive.ts lib node_modules tests/agent-hub/federation-docker; do
  mounts+=(--mount "type=bind,src=$PWD/$item,dst=/repo/$item,readonly")
done
# The cached Ubuntu image on Spark has the client but not the server.
if [[ -z ${HUB_TEST_IMAGE:-} ]]; then
  mounts+=(--mount 'type=bind,src=/usr/sbin/sshd,dst=/usr/sbin/sshd,readonly'
    --mount "type=bind,src=$(realpath /lib/aarch64-linux-gnu/libwrap.so.0),dst=/usr/lib/aarch64-linux-gnu/libwrap.so.0,readonly")
fi
docker network create --internal --opt com.docker.network.bridge.gateway_mode_ipv4=isolated "$net" >/dev/null
# shellcheck disable=SC2317 # Called by the EXIT trap.
cleanup() {
  local rc=$?
  trap - EXIT
  for box in "$a" "$b"; do
    if docker container inspect "$box" >/dev/null 2>&1; then docker rm -fv "$box" >/dev/null || rc=1; fi
  done
  docker network rm "$net" >/dev/null || rc=1
  exit "$rc"
}
trap cleanup EXIT
for box in "$a" "$b"; do
  docker run -d --pull never --network "$net" --network-alias "${box##*-}" --hostname "${box##*-}" --name "$box" \
    --cpus 1 --memory 1g --security-opt no-new-privileges -e NVIDIA_VISIBLE_DEVICES=void \
    "${mounts[@]}" --entrypoint /bin/sh "$image" -c 'exec sleep 180' >/dev/null
  docker exec "$box" /bin/sh -ec '
    id sshd >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin sshd
    id ubuntu >/dev/null 2>&1 || useradd -m -s /bin/sh ubuntu
    usermod -p "*" ubuntu
    mkdir -p /run/sshd
    ssh-keygen -q -t ed25519 -N "" -f /run/host
  '
  docker exec -u ubuntu -w /home/ubuntu "$box" /bin/sh -ec '
    umask 077; mkdir .ssh inbox; ssh-keygen -q -t ed25519 -N "" -f .ssh/route
  '
done
configure() {
  local box=$1 peer=$2 me=$3 remote=$4
  # Exchange public keys only. The source key chooses the sender and inbox.
  docker exec "$peer" awk '{print $1,$2}' /run/host.pub /home/ubuntu/.ssh/route.pub |
  docker exec -i -u ubuntu -w /home/ubuntu "$box" /bin/sh -ec '
    umask 077; read -r hostkey; read -r sourcekey
    printf "%s %s\n" "$1" "$hostkey" >.ssh/known_hosts
    printf "restrict,command=\"/usr/local/bin/node /repo/scripts/agent-hub-receive.ts /home/ubuntu/incoming.json\" %s\n" "$sourcekey" >.ssh/authorized_keys
  ' sh "${peer##*-}"
  local incoming="{\"from\":\"$remote\",\"to\":\"$me\",\"mailboxPath\":\"/home/ubuntu/inbox\"}"
  docker exec -i -u ubuntu -w /home/ubuntu "$box" /bin/sh -ec 'umask 077; read -r route; echo "$route" > incoming.json; read -r config; echo "$config" > hub.json' <<EOF
$incoming
{"self":"$me","inbound":[$incoming],"outbound":[{"transport":"ssh","to":"$remote","host":"${peer##*-}","user":"ubuntu","identityFile":"/home/ubuntu/.ssh/route","knownHostsFile":"/home/ubuntu/.ssh/known_hosts"}]}
EOF
  docker exec -i "$box" sh -ec 'umask 077; tee /run/hub-sshd.conf >/dev/null; exec /usr/sbin/sshd -f /run/hub-sshd.conf' <<'SSH'
HostKey /run/host
AllowUsers ubuntu
DisableForwarding yes
PermitRootLogin no
PasswordAuthentication no
AuthenticationMethods publickey
PermitTTY no
SSH
}
configure "$a" "$b" alpha/alice beta/bob
configure "$b" "$a" beta/bob alpha/alice

# A valid frame must still fail with a wrong host pin, unbound sender key,
# or a command other than the receiver trigger. Use only the disposable peers.
docker exec -i -u ubuntu -w /home/ubuntu "$a" /bin/bash -es <<'SH'
umask 077
ssh-keygen -q -t ed25519 -N '' -f .ssh/unbound
awk '{print "beta", $1, $2}' /run/host.pub >.ssh/wrong-pin
frame='{"version":1,"to":"beta/bob","reference":"1-00000000-0000-0000-0000-000000000000.json","text":"must not arrive"}'
refused() {
  local rc=0
  ssh -F /dev/null -T -o BatchMode=yes -o ConnectTimeout=3 -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
    -o "UserKnownHostsFile=.ssh/$1" -i ".ssh/$2" ubuntu@beta "$3" <<<"$frame" >/dev/null 2>&1 || rc=$?
  [[ $rc == "$4" ]]
}
refused wrong-pin route /bin/false 255
refused known_hosts unbound /bin/false 255
refused known_hosts route /bin/true 1
SH
docker exec "$b" sh -ec 'test ! -e /home/ubuntu/inbox/new; /usr/sbin/sshd -T -f /run/hub-sshd.conf | grep -qx "disableforwarding yes"'
echo 'PASS wrong host pin, unauthorized key and unexpected command refused; inbox untouched'

agent() {
  timeout -k 2 55 docker exec -u ubuntu -w /home/ubuntu "$1" env -i PATH=/usr/local/bin:/usr/bin:/bin \
    HOME=/home/ubuntu HUB_DOCKER_TEST=1 PI_OFFLINE=1 PI_PANOPTICON_SPAWN_NAME="$2" \
    PI_AGENT_HUB_FEDERATION_CONFIG=/home/ubuntu/hub.json \
    /usr/local/bin/node /repo/tests/agent-hub/federation-docker/agent.mjs
}
agent "$b" bob & bob=$!
agent "$a" alice & alice=$!
rc=0
wait "$alice" || rc=1
wait "$bob" || rc=1
exit "$rc"
