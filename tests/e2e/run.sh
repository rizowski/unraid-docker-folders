#!/usr/bin/env bash
# Run the e2e scenarios. See tests/e2e/README.md.
#
#   tests/e2e/run.sh [--docker 27,28,29] [--backend php,plugin] [scenario ids...]
#
# Brings the daemons up (reuses running ones, leaves them running afterwards),
# builds the PHP test image and the plugin, then runs the scenarios on each
# backend. Stop the daemons with tests/e2e/daemons.sh down.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN="$DIR/../../packages/unraid-api-plugin-docker-folders"

versions="27,28,29"
backends="php,plugin"
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  if [ "${args[$i]}" = "--docker" ]; then versions="${args[$((i + 1))]}"; fi
  if [ "${args[$i]}" = "--backend" ]; then backends="${args[$((i + 1))]}"; fi
done

case ",$backends," in
  *,php,*) docker build -q -t unraid-php-tests "$DIR/../php" >/dev/null ;;
esac
case ",$backends," in
  *,plugin,*)
    if [ ! -d "$PLUGIN/node_modules/@nestjs/testing" ]; then
      echo "plugin dependencies missing: see 'Plugin setup' in tests/e2e/README.md" >&2
      exit 2
    fi
    # The driver imports the built plugin, and the schema spec is the guard
    # against a GraphQL type name that the Unraid API would reject.
    (cd "$PLUGIN" && npm run build --silent && npx vitest run src/__tests__/schema-rules.spec.ts)
    ;;
esac
"$DIR/daemons.sh" up ${versions//,/ }
exec node "$DIR/runner.mjs" "$@"
