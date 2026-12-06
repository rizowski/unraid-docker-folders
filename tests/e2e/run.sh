#!/usr/bin/env bash
# Run the e2e scenarios. See tests/e2e/README.md.
#
#   tests/e2e/run.sh [--docker 27,28,29] [--backend php] [scenario ids...]
#
# Brings the daemons up (reuses running ones, leaves them running afterwards),
# builds the PHP test image, then runs the scenarios. Stop the daemons with
# tests/e2e/daemons.sh down.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

versions="27,28,29"
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  if [ "${args[$i]}" = "--docker" ]; then versions="${args[$((i + 1))]}"; fi
done

docker build -q -t unraid-php-tests "$DIR/../php" >/dev/null
"$DIR/daemons.sh" up ${versions//,/ }
exec node "$DIR/runner.mjs" "$@"
