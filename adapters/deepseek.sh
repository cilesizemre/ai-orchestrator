# shellcheck shell=bash disable=SC2034

# shellcheck source=/dev/null
. "$IMPL_HOME/lib/project-rules.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/lib/catalog.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/adapters/lib/claude-code.sh"

DS_KEY_SERVICE=deepseek-api-key
DS_BASE_URL="https://api.deepseek.com/anthropic"
DS_CONFIG_DIR="$HOME/.claude-deepseek"
DS_SMALL_MODEL=deepseek-flash
DS_QUOTA_PATTERN='^(API Error: (402|429)([^0-9]|$)|Insufficient Balance)'
DS_AUTH_PATTERN='^(API Error: 401([^0-9]|$)|Authentication Fails|Failed to authenticate|Invalid API key)'
DS_MODEL_RE='^deepseek[][A-Za-z0-9._-]*$'
DS_PRICE_PRO="1.32 0.044 3.96"
DS_PRICE_FLASH="0.30 0.006 1.20"
DS_EFFORT=""
DS_ARGS=()
_ds_key=""

adapter_bind_subscription() {
  [ "$1" = "${SUBSCRIPTION_ID:-}" ] || return 2
  cc_bind_account
}

ds_key_present() {
  security find-generic-password -a "$CC_USER" -s "$DS_KEY_SERVICE" >/dev/null 2>&1
}

ds_read_key() {
  _ds_key=$(security find-generic-password -a "$CC_USER" -s "$DS_KEY_SERVICE" -w 2>/dev/null) || _ds_key=""
  [ -n "$_ds_key" ] && [[ $_ds_key != *$'\n'* && $_ds_key != *$'\r'* ]]
}

ds_config_dir_safe() {
  [ ! -L "$DS_CONFIG_DIR" ] &&
    [ ! -e "$DS_CONFIG_DIR/.credentials.json" ] &&
    [ ! -L "$DS_CONFIG_DIR/.credentials.json" ]
}

adapter_check() {
  if [ -n "$CC_ACCOUNT_CONFIG" ]; then cc_account_check; return "$?"; fi
  local code=0 reason
  if cc_find_claude; then echo "claude: $CC_BIN"; else echo "claude: missing"; code=2; fi
  if ! ds_config_dir_safe; then
    echo "child config: unsafe ($DS_CONFIG_DIR must be a dedicated directory without Claude sign-in credentials)"
    return 2
  elif [ ! -f "$DS_CONFIG_DIR/settings.json" ]; then
    echo "child config: incomplete ($DS_CONFIG_DIR needs settings.json)"
    code=2
  elif ! reason=$(child_settings_build "$DS_CONFIG_DIR/settings.json" /dev/null); then
    echo "child config: unsafe ($DS_CONFIG_DIR/settings.json: $reason)"
    code=2
  else
    echo "child config: $DS_CONFIG_DIR"
  fi
  if ds_key_present; then
    echo "key: present"
  else
    echo "key: missing (Keychain service $DS_KEY_SERVICE)"
    code=4
  fi
  return "$code"
}

adapter_resolve() {
  local model=$1 id
  id=$(catalog_alias_id deepseek "$model") || return 2
  if [ -n "$id" ]; then model=$id; fi
  if ! [[ $model =~ $DS_MODEL_RE ]]; then
    cc_resolve_error "bad deepseek model: $1 (use pro, flash or a deepseek model name)"
    return 2
  fi
  A_EFFORT_NOTE=""
  case $2 in
    low|medium|high|max) DS_EFFORT=$2 ;;
    xhigh) DS_EFFORT=max A_EFFORT_NOTE="CLAUDE_CODE_EFFORT_LEVEL max" ;;
    *) cc_resolve_error "bad deepseek effort: $2"; return 2 ;;
  esac
  if ! cc_find_claude; then
    cc_resolve_error "claude not found (PATH or ~/.local/bin/claude)"
    return 2
  fi
  A_MODEL=$model
  A_EFFORT_APPLIED=$DS_EFFORT
  A_EFFORT_KIND=known
}

adapter_quota_precheck() {
  return 0
}

ds_child_args() {
  cc_child_args "$1" "$2" "$3" || return 1
  DS_ARGS=( "${CC_ARGS[@]}" )
}

adapter_run() {
  local rdir=$1 session=${2:-} reason
  local routing_env=(
    ANTHROPIC_BASE_URL="$DS_BASE_URL"
    ANTHROPIC_MODEL="$A_MODEL"
    ANTHROPIC_DEFAULT_OPUS_MODEL="$A_MODEL"
    ANTHROPIC_DEFAULT_SONNET_MODEL="$A_MODEL"
    ANTHROPIC_DEFAULT_HAIKU_MODEL="$DS_SMALL_MODEL"
    CLAUDE_CODE_SUBAGENT_MODEL="$DS_SMALL_MODEL"
    CLAUDE_CODE_EFFORT_LEVEL="$DS_EFFORT"
    CLAUDE_CODE_AUTO_COMPACT_WINDOW=786432
  )
  if ! reason=$(cc_rules_file "$rdir"); then
    cc_run_error "$rdir" "$reason"
    CHILD_RC=2
    return 0
  fi
  if [ -n "$CC_ACCOUNT_CONFIG" ]; then
    if ! cc_account_settings "$rdir/child-settings.json"; then
      cc_run_error "$rdir" "child settings rejected for the selected DeepSeek subscription"
      CHILD_RC=2
      return 0
    fi
  elif ! ds_config_dir_safe; then
    cc_run_error "$rdir" "child config: unsafe ($DS_CONFIG_DIR must be a dedicated directory without Claude sign-in credentials)"
    CHILD_RC=2
    return 0
  elif ! reason=$(child_settings_build "$DS_CONFIG_DIR/settings.json" "$rdir/child-settings.json"); then
    cc_run_error "$rdir" "child settings rejected ($DS_CONFIG_DIR/settings.json: $reason)"
    CHILD_RC=2
    return 0
  fi
  if ! ds_child_args "$session" "$rdir/child-rules.md" "$rdir/child-settings.json"; then
    cc_run_error "$rdir" "cannot read the protected path list ($IMPL_HOME/config/protected-paths)"
    CHILD_RC=2
    return 0
  fi
  if [ -n "$CC_ACCOUNT_CONFIG" ]; then
    cc_launch_account "$rdir" "${routing_env[@]}"
    return 0
  fi
  if ! ds_read_key; then
    _ds_key=""
    cc_run_error "$rdir" "DeepSeek key not in Keychain (service $DS_KEY_SERVICE)"
    CHILD_RC=4
    O_EXIT_HINT=4
    return 0
  fi
  cc_launch "$rdir" _ds_key \
    CLAUDE_CONFIG_DIR="$DS_CONFIG_DIR" \
    "${routing_env[@]}"
  _ds_key=""
  return 0
}

ds_cost_lines() {
  # shellcheck disable=SC2016
  jq -r --arg pro "$DS_PRICE_PRO" --arg flash "$DS_PRICE_FLASH" '
    def p(s): s | split(" ") | map(tonumber) | {i: .[0], c: .[1], o: .[2]};
    def price(m): if (m | startswith("deepseek-v4-pro")) then p($pro)
                  elif (m | startswith("deepseek-flash")) then p($flash) else null end;
    def r4: . * 10000 | round / 10000;
    [ (.modelUsage // {}) | to_entries[]
      | (.value.inputTokens // 0) as $in | (.value.cacheReadInputTokens // 0) as $cr
      | (.value.outputTokens // 0) as $out | price(.key) as $p
      | { m: .key, $in, $cr, $out,
          usd: (if $p then ($in * $p.i + $cr * $p.c + $out * $p.o) / 1e6 else null end) } ]
    | (map(.usd // 0) | add // 0) as $priced
    | (map(.usd != null) | all) as $complete
    | (.[] | "tokens \(.m): in \(.in), cache_read \(.cr), out \(.out)"
             + (if .usd then ", est $\(.usd | r4)" else ", est unknown (no price)" end)),
      "est_deepseek_cost_usd (session so far, peak prices): \(if $complete then $priced | r4 else "unknown" end)",
      "est_deepseek_priced_usd (session so far, peak prices): \($priced | r4)",
      "est_deepseek_complete: \($complete)"' <<< "$1" 2>/dev/null ||
    echo "WARNING: cost estimate failed"
}

ds_check_models() {
  local j=$1 keys k foreign=0
  keys=$(jq -r '(.modelUsage // {}) | if type == "object" then keys[] else empty end' <<< "$j" 2>/dev/null) || keys=""
  if [ -z "$keys" ]; then
    add_note "WARNING: modelUsage is missing or empty; cannot confirm DeepSeek was used"
    return 0
  fi
  O_MODELS=$(printf '%s\n' "$keys" | cc_join)
  while IFS= read -r k; do
    case $k in deepseek*) ;; *) foreign=1 ;; esac
  done <<< "$keys"
  if [ "$foreign" = 1 ]; then
    O_FOREIGN=1
    add_note "ERROR: non-DeepSeek model used: $O_MODELS"
  fi
  add_note "$(ds_cost_lines "$j")"
}

cc_result_notes() {
  ds_check_models "$1"
}

ds_is_quota() {
  if [ -n "$1" ] && jq -e --arg re "$DS_QUOTA_PATTERN" '.is_error == true
      and (.api_error_status == 402 or .api_error_status == 429
           or ((.result | if type == "string" then . else "" end) | test($re)))' <<< "$1" >/dev/null 2>&1; then
    return 0
  fi
  grep -Eq -- "$DS_QUOTA_PATTERN" "$2" 2>/dev/null
}

ds_is_auth_failure() {
  if [ -n "$1" ] && jq -e --arg re "$DS_AUTH_PATTERN" '.is_error == true
      and (.api_error_status == 401
           or ((.result | if type == "string" then . else "" end) | test($re)))' <<< "$1" >/dev/null 2>&1; then
    return 0
  fi
  grep -Eq -- "$DS_AUTH_PATTERN" "$2" 2>/dev/null
}

adapter_parse() {
  cc_parse "$1"
  if [ "$CC_FAILED" = 1 ] && ds_is_quota "$CC_JSON" "$1/stderr.log"; then
    O_STATUS=quota
  elif [ "$CC_FAILED" = 1 ]; then
    O_STATUS=failed
    if ds_is_auth_failure "$CC_JSON" "$1/stderr.log"; then O_EXIT_HINT=4; fi
  else
    O_STATUS=ok
  fi
}
