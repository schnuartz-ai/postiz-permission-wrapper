#!/usr/bin/env bash
# Install outside the Git checkout as /usr/local/libexec/postiz-update.
set -Eeuo pipefail
umask 022
target="$1"
case "$target" in
  wrapper) remote=https://github.com/schnuartz-ai/postiz-permission-wrapper.git ;;
  postiz) remote=https://github.com/schnuartz-ai/postiz-app.git ;;
  *) exit 64 ;;
esac
state_dir=/var/lib/postiz-updates
state_file="$state_dir/$target.json"
id="$(cat /proc/sys/kernel/random/uuid)"
revision=""
step=preflight
write_status() {
  local state="$1" tmp
  tmp="$(mktemp "$state_dir/.status-XXXXXX")"
  printf '{"state":"%s","id":"%s","at":"%s","revision":"%s","step":"%s"}\n' \
    "$state" "$id" "$(date -u +%FT%TZ)" "$revision" "$step" > "$tmp"
  chmod 0644 "$tmp"
  mv -f -- "$tmp" "$state_file"
}
finish() {
  local code=$?
  trap - EXIT
  if [[ "$code" == 0 ]]; then write_status success; else write_status failed; fi
  exit "$code"
}
trap finish EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
write_status running
# Both targets share one lock. Never overlap updates, builds or restarts.
exec 9>"$state_dir/update.lock"
step=lock
flock -w 5 9
step=preflight
[[ "$CHECKOUT" = /* ]]
[[ "$(realpath "$CHECKOUT")" = "$CHECKOUT" ]]
hook="/etc/postiz-updates/$target-deploy"
[[ -f "$hook" && -x "$hook" && ! -L "$hook" ]]
# The hook and its directory must be administrator-owned and not writable by
# the service user. The hook is not part of the checkout being updated.
[[ "$(stat -c %u "$hook")" == 0 && "$(stat -c %u "$(dirname "$hook")")" == 0 ]]
[[ ! -w "$hook" && ! -w "$(dirname "$hook")" ]]
cd "$CHECKOUT"
[[ "$(git rev-parse --show-toplevel)" = "$CHECKOUT" ]]
[[ "$(git symbolic-ref --short HEAD)" = main ]]
git diff --quiet
git diff --cached --quiet
# Fetch a fixed trusted fork and branch, not an arbitrary remote from HTTP.
step=fetch
write_status running
git -c credential.helper= fetch --no-tags "$remote" refs/heads/main
revision="$(git rev-parse --verify FETCH_HEAD)"
[[ "$revision" =~ ^[0-9a-f]{40,64}$ ]]
git merge-base --is-ancestor HEAD "$revision"
step=sync
write_status running
git merge --ff-only "$revision"
[[ "$(git rev-parse HEAD)" = "$revision" ]]
step=deploy
write_status running
# Hook must build/install, activate and health-check the exact checkout.
# Also called if already current, because the user requested a restart.
"$hook" "$CHECKOUT" "$revision"
step=complete
