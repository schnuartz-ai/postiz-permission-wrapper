#!/usr/bin/env bash
# Install as /etc/postiz-updates/wrapper-deploy after adapting to the host.
set -Eeuo pipefail
cd "$1"
[[ "$(git rev-parse HEAD)" = "$2" ]]
npm ci
npm test
# Configure the actual wrapper unit and allow only this exact restart in sudoers.
sudo -n /usr/bin/systemctl restart "$WRAPPER_SERVICE"
curl --fail --silent --show-error --output /dev/null --retry 20 --retry-delay 2 --retry-all-errors --max-time 5 "$HEALTH_URL"
