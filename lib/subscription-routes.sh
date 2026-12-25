# shellcheck shell=bash

# Populates ROUTE_BACKEND and ROUTE_SUBSCRIPTION_ID. An empty ID is a legacy pick.
subscription_route_parse() {
  local target=${1:-} backend id=""
  ROUTE_BACKEND="" ROUTE_SUBSCRIPTION_ID=""
  backend=${target%%@*}
  case $backend in opencode|agy|deepseek|codex) ;; *) return 2 ;; esac
  if [ "$backend" != "$target" ]; then
    id=${target#*@}
    [[ $id =~ ^[a-z0-9-]{1,64}$ ]] || return 2
  fi
  # shellcheck disable=SC2034
  ROUTE_BACKEND=$backend ROUTE_SUBSCRIPTION_ID=$id
}

subscription_routes_helper() {
  local root=${IMPL_HOME:-${AI_HOME:-}}
  if ! command -v python3 >/dev/null 2>&1; then
    printf '%s\n' 'subscriptions: Python 3.9 or newer is required' >&2
    return 2
  fi
  python3 -I "$root/lib/subscription_routes.py" "$@"
}

# Accepts backend[@id][:effort[+fixed]] entries in preference order.
subscription_routes_build() { subscription_routes_helper build "$@"; }

subscription_routes_validate() {
  printf '%s\n' "$1" | subscription_routes_helper validate
}

# Exact lookup. The returned route has a zero-based index.
subscription_route_lookup() {
  printf '%s\n' "$1" | subscription_routes_helper lookup "$2"
}

subscription_route_account() { subscription_routes_helper account "$1" "$2"; }

# Private input to the adapter launcher. Capture it without xtrace, argv or logs.
subscription_route_account_settings() { subscription_routes_helper account-settings "$1" "$2"; }

subscription_account_command() {
  SUBSCRIPTION_ACCOUNT_COMMAND=()
  if [ -n "${SUBSCRIPTION_SETTINGS:-}" ]; then
    SUBSCRIPTION_ACCOUNT_COMMAND=( python3 -I -B "${IMPL_HOME:-${AI_HOME:-}}/adapters/lib/subscription_account.py" run "$1" )
  fi
}

subscription_settings_stream() {
  { set +x; } 2>/dev/null
  printf '%s\n' "${SUBSCRIPTION_SETTINGS:-}"
}

subscription_account_prepare() {
  SUBSCRIPTION_ACCOUNT_DIRECTORY=${SUBSCRIPTION_DIRECTORY:-} python3 -I -B "${IMPL_HOME:-${AI_HOME:-}}/adapters/lib/subscription_account.py" \
    prepare "$1" "$2" ${SUBSCRIPTION_DIRECTORY_KEY:+"$SUBSCRIPTION_DIRECTORY_KEY"} 3< <(subscription_settings_stream)
}
