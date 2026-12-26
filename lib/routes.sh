# shellcheck shell=bash

route_transport_text() {
  echo "impl rounds. Private workspace, round patches, quota fallback, model check when reported."
}

route_targets() {
  if [ -n "${2:-}" ]; then
    jq -r '.routes[] | .backend + (if .subscriptionId == null then "" else "@" + .subscriptionId end)' <<< "$2"
  else
    printf '%s\n' "$1" | tr ',' '\n'
  fi
}

route_limits() {
  jq -r '.routes[] | select(.maxEffort != null)
    | .backend + (if .subscriptionId == null then "" else "@" + .subscriptionId end)
      + ":" + .maxEffort + (if .allowFixed then "+fixed" else "" end)' <<< "$1"
}

route_lines() {
  local target
  while IFS= read -r target; do
    [ -n "$target" ] || continue
    printf '%s: %s\n' "$target" "$(route_transport_text)"
  done < <(route_targets "$1" "${2:-}")
}
