#!/usr/bin/env bash
# Install as /etc/postiz-updates/postiz-deploy after adapting to the host.
set -Eeuo pipefail
cd "$1"
[[ "$(git rev-parse HEAD)" = "$2" ]]
# Use the existing production compose project and its exact service.
# Its build context must be this checkout, not an upstream image.
compose=(docker compose --project-name "$POSTIZ_PROJECT" -f "$POSTIZ_COMPOSE_FILE")
# Check the actual resolved build context without printing compose configuration.
# Refuse image-only deployments rather than falsely reporting a GitHub update.
"${compose[@]}" config --format json | python3 -c 'import json,os,sys; service=json.load(sys.stdin)["services"][sys.argv[1]]; build=service.get("build"); assert isinstance(build,dict) and os.path.realpath(build["context"])==sys.argv[2], "Postiz service must build the checked-out fork"' "$POSTIZ_COMPOSE_SERVICE" "$1"
"${compose[@]}" build --pull "$POSTIZ_COMPOSE_SERVICE"
"${compose[@]}" up -d --no-deps --no-build --pull never --force-recreate --wait "$POSTIZ_COMPOSE_SERVICE"
curl --fail --silent --show-error --output /dev/null --retry 20 --retry-delay 2 --retry-all-errors --max-time 5 "$HEALTH_URL"
