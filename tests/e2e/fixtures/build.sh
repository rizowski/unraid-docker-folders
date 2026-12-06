#!/usr/bin/env bash
# Build the fixture images on the host: e2e-fx/<name>:v1 and :v2 for every
# fixtures/<name>.Dockerfile. Idempotent: the layer cache makes a rebuild cheap.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
for f in "$DIR"/*.Dockerfile; do
  name="$(basename "$f" .Dockerfile)"
  for v in v1 v2; do
    docker build -q -f "$f" --build-arg "VERSION=$v" -t "e2e-fx/$name:$v" "$DIR" >/dev/null
  done
done
