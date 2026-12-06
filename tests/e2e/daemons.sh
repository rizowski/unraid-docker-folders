#!/usr/bin/env bash
# Pinned Docker-in-Docker daemons for the e2e suite.
#
#   daemons.sh up [27 28 29]      start (or reuse) daemons, load fixture images
#   daemons.sh down [27 28 29]    remove them and what they created
#   daemons.sh status
#
# Everything is named e2e-*: container e2e-dind-<v>, network e2e-net-<v>,
# volume e2e-sock-<v> (holds the daemon socket the test runner mounts).
# `down` removes exactly those names with `docker rm -fv`. It never prunes.
# E2E_PREFIX (also read by the runner) replaces e2e, and E2E_SUBNET_OCTET moves the 10.250 subnet,
# so two runs can share a machine. The stub registry port 5099 is still shared.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
P="${E2E_PREFIX:-e2e}"

# docker:<v>-dind, pinned by digest.
dind_image() {
  case "$1" in
    27) echo "docker@sha256:aa3df78ecf320f5fafdce71c659f1629e96e9de0968305fe1de670e0ca9176ce" ;;
    28) echo "docker@sha256:2a232a42256f70d78e3cc5d2b5d6b3276710a0de0596c145f627ecfae90282ac" ;;
    29) echo "docker@sha256:788c403e819858c41171119a6fa32ac79431d3ea5b50596a9712a5a7db5a1679" ;;
    *) echo "unsupported docker version: $1" >&2; return 1 ;;
  esac
}
# Fixed subnet of the network the dind container itself sits on.
outer_subnet() { echo "10.${E2E_SUBNET_OCTET:-250}.$1.0/24"; }
# The stub registry as the dind daemon reaches it (plain HTTP, so insecure).
REGISTRY_HOST="${E2E_REGISTRY_HOST:-host.docker.internal:5099}"

FIXTURE_TAGS=()
for f in "$DIR"/fixtures/*.Dockerfile; do
  n="$(basename "$f" .Dockerfile)"
  FIXTURE_TAGS+=("e2e-fx/$n:v1" "e2e-fx/$n:v2")
done

dind() { docker exec "${P}-dind-$1" "${@:2}"; }

up_one() {
  local v="$1" c="${P}-dind-$1" i
  if [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null || true)" != true ]; then
    if docker container inspect "$c" >/dev/null 2>&1; then docker rm -fv "$c" >/dev/null; fi
    docker network inspect "${P}-net-$v" >/dev/null 2>&1 || docker network create --subnet "$(outer_subnet "$v")" "${P}-net-$v" >/dev/null
    docker volume inspect "${P}-sock-$v" >/dev/null 2>&1 || docker volume create "${P}-sock-$v" >/dev/null
    docker run -d --privileged --name "$c" --network "${P}-net-$v" -v "${P}-sock-$v:/sock" \
      -e DOCKER_TLS_CERTDIR= "$(dind_image "$v")" \
      --host=unix:///sock/docker.sock --insecure-registry="$REGISTRY_HOST" >/dev/null
  fi
  for i in $(seq 1 90); do dind "$v" docker info >/dev/null 2>&1 && break; sleep 1; done
  dind "$v" docker info >/dev/null 2>&1 || { echo "dind $v did not come up" >&2; return 1; }
  load_fixtures "$v"
}

# Build once on the host, then docker save | docker load. The daemon pulls nothing from a hub.
load_fixtures() {
  local v="$1" stale=0 t
  "$DIR/fixtures/build.sh"
  for t in "${FIXTURE_TAGS[@]}"; do
    [ "$(dind "$v" docker image inspect -f '{{.Id}}' "$t" 2>/dev/null)" = "$(docker image inspect -f '{{.Id}}' "$t")" ] || stale=1
  done
  [ "$stale" = 0 ] && return 0
  docker save "${FIXTURE_TAGS[@]}" | docker exec -i "${P}-dind-$v" docker load >/dev/null
}

down_one() {
  local v="$1"
  if docker container inspect "${P}-dind-$v" >/dev/null 2>&1; then docker rm -fv "${P}-dind-$v" >/dev/null; fi
  if docker volume inspect "${P}-sock-$v" >/dev/null 2>&1; then docker volume rm "${P}-sock-$v" >/dev/null; fi
  if docker network inspect "${P}-net-$v" >/dev/null 2>&1; then docker network rm "${P}-net-$v" >/dev/null; fi
  return 0
}

cmd="${1:-}"; shift || true
versions=("$@"); [ ${#versions[@]} -gt 0 ] || versions=(27 28 29)
case "$cmd" in
  up) for v in "${versions[@]}"; do up_one "$v"; done ;;
  down) for v in "${versions[@]}"; do down_one "$v"; done ;;
  status) for v in "${versions[@]}"; do
      echo "$v: $(docker inspect -f '{{.State.Status}}' "${P}-dind-$v" 2>/dev/null || echo absent)"; done ;;
  *) echo "usage: daemons.sh up|down|status [27 28 29]" >&2; exit 2 ;;
esac
