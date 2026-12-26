# shellcheck shell=bash disable=SC2034

# shellcheck source=/dev/null
. "$IMPL_HOME/lib/project-rules.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/lib/catalog.sh"
. "$IMPL_HOME/lib/subscription-routes.sh"

AGY_USER="${USER:-$(id -un)}"
AGY_BIN=""
AGY_SCALE="low medium high xhigh max"
AGY_MODE=accept-edits
AGY_QUOTA_PATTERN='RESOURCE_EXHAUSTED|quota reached|code 429'
AGY_HOOKS_FILE="$HOME/.gemini/config/hooks.json"
AGY_GUARD_KEY=ai-impl-child-guard
AGY_MODEL_RE='^[A-Za-z0-9][A-Za-z0-9._-]*$'
AGY_ENV=()
AGY_ARGS=()
AGY_JSON=""
AGY_EVENTS="[]"
: "${AGY_USAGE_DONE:=0}"
: "${AGY_USAGE=}"
: "${AGY_USAGE_ERR=}"

AGY_ALLOWED_COMMANDS=(
  "git status" "git diff" "git log" "git show"
  ls cat head tail wc rg grep find mkdir
)
AGY_DENIED_GIT=( checkout switch restore reset stash clean commit push rebase merge rm update-ref add )
AGY_DENIED_RULES=(
  "command(rm)" "command(mv)" "command(sudo)" "command(security)" "command(git -c)" "command(git -C)"
  "read_url(*)" "execute_url(*)" "download_url(*)" "mcp(*)"
)
AGY_ARGV_LIMIT=921600

adapter_bind_subscription() {
  if [ "$1" != agy ]; then
    SUBSCRIPTION_BIND_PROBLEM=unsupported_account
    return 2
  fi
  SUBSCRIPTION_CONTEXT_KEY=agy-local
  AGY_USAGE_DONE=0 AGY_USAGE="" AGY_USAGE_ERR=""
}

agy_find() {
  AGY_BIN=$(command -v agy 2>/dev/null || true)
  if [ -z "$AGY_BIN" ] && [ -x "$HOME/.local/bin/agy" ]; then AGY_BIN="$HOME/.local/bin/agy"; fi
  [ -n "$AGY_BIN" ]
}

agy_error() {
  printf '%s: %s\n' "${PROG:-impl}" "$1" >&2
  return 2
}

agy_need() {
  agy_find && return 0
  agy_error "agy not found (PATH or ~/.local/bin/agy)"
}

agy_child_env() {
  git_trusted_env
  network_child_env
  AGY_ENV=( env -i
    HOME="$HOME" USER="$AGY_USER" LOGNAME="${LOGNAME:-$AGY_USER}" PATH="$PATH"
    SHELL="${SHELL:-/bin/bash}" LANG="${LANG:-en_US.UTF-8}" TERM=dumb
    TMPDIR="${TMPDIR:-/tmp}"
    "${GIT_TRUSTED_ENV[@]}"
    ${NETWORK_CHILD_ENV[@]+"${NETWORK_CHILD_ENV[@]}"}
    "$@"
  )
  subscription_account_command agy
  AGY_ENV+=( ${SUBSCRIPTION_ACCOUNT_COMMAND[@]+"${SUBSCRIPTION_ACCOUNT_COMMAND[@]}"} )
}

agy_account_env_bytes() {
  if [ -z "${SUBSCRIPTION_SETTINGS:-}" ]; then
    echo 0
    return 0
  fi
  jq -r '[.env | to_entries[] | "\(.key)=\(.value)" | utf8bytelength + 1] | add // 0' <<< "$SUBSCRIPTION_SETTINGS"
}

agy_usage_probe() {
  local err
  [ "$AGY_USAGE_DONE" = 0 ] || return 0
  AGY_USAGE_DONE=1 AGY_USAGE="" AGY_USAGE_ERR=""
  err=$(mktemp "${TMPDIR:-/tmp}/impl-agy-usage.XXXXXX") || return 0
  agy_child_env
  AGY_USAGE=$(cd "$HOME" && "${AGY_ENV[@]}" "$AGY_BIN" -p /usage --output-format json --print-timeout 60s </dev/null 2>"$err" 3< <(subscription_settings_stream)) || true
  AGY_USAGE_ERR=$(cat "$err" 2>/dev/null) || AGY_USAGE_ERR=""
  rm -f "$err"
}

agy_usage_groups_ok() {
  jq -e '.command.data.groups | type == "array"' <<< "$AGY_USAGE" >/dev/null 2>&1
}

agy_auth_state() {
  if grep -qi 'authentication required' <<< "$AGY_USAGE"$'\n'"$AGY_USAGE_ERR"; then
    echo missing
  elif [ "$(jq -r 'if type == "object" then .status else empty end' <<< "$AGY_USAGE" 2>/dev/null)" = SUCCESS ]; then
    echo ok
  else
    echo unknown
  fi
}

agy_guard_command() {
  [ -f "$AGY_HOOKS_FILE" ] || return 1
  jq -r --arg k "$AGY_GUARD_KEY" \
    '.[$k].PreToolUse // [] | map(select(.matcher == "*")) | .[0].hooks[0].command // empty' \
    "$AGY_HOOKS_FILE" 2>/dev/null
}

agy_unquote_command() {
  local q="'" cmd=$1
  case $cmd in
    "$q"*"$q") cmd=${cmd#"$q"}; cmd=${cmd%"$q"}; cmd=${cmd//"$q\\$q$q"/$q} ;;
  esac
  printf '%s\n' "$cmd"
}

agy_guard_state() {
  local cmd
  cmd=$(agy_guard_command) || cmd=""
  cmd=$(agy_unquote_command "$cmd")
  if [ -z "$cmd" ] || [ ! -f "$cmd" ] || [ ! -x "$cmd" ]; then
    echo missing
  elif ! cmp -s "$cmd" "$IMPL_HOME/agy/child-guard.sh"; then
    echo outdated
  else
    echo installed
  fi
}

adapter_check() {
  local code=0
  if ! agy_find; then
    echo "agy: missing"
    return 2
  fi
  echo "agy: $AGY_BIN"
  agy_usage_probe
  case $(agy_auth_state) in
    ok) echo "auth: ok" ;;
    missing)
      echo "auth: missing (run agy once interactively)"
      code=4
      ;;
    *) echo "quota: unknown (cannot read agy /usage; auth not confirmed)" ;;
  esac
  case $(agy_guard_state) in
    installed) echo "child guard: installed" ;;
    *)
      echo "child guard: $(agy_guard_state) (run install.sh)"
      if [ "$code" = 0 ]; then code=2; fi
      ;;
  esac
  return "$code"
}

agy_scale_index() {
  local i=0 s
  for s in $AGY_SCALE; do
    if [ "$s" = "$1" ]; then echo "$i"; return 0; fi
    i=$((i + 1))
  done
  return 1
}

agy_scale_name() {
  local i=0 s
  for s in $AGY_SCALE; do
    if [ "$i" = "$1" ]; then echo "$s"; return 0; fi
    i=$((i + 1))
  done
  return 1
}

agy_list_models() {
  local out line
  agy_child_env
  out=$(cd "$HOME" && "${AGY_ENV[@]}" "$AGY_BIN" models </dev/null 2>/dev/null 3< <(subscription_settings_stream)) || return 1
  while IFS= read -r line; do
    case $line in *$'\t'*) printf '%s\n' "${line%%$'\t'*}" ;; esac
  done <<< "$out"
}

agy_nearest_variant() {
  local base=$1 want have="" id s i best="" lower=""
  want=$(agy_scale_index "$2") || return 1
  while IFS= read -r id; do
    case $id in "$base"-*) ;; *) continue ;; esac
    s=${id#"$base"-}
    i=$(agy_scale_index "$s") || continue
    have="$have $i"
  done
  for i in $have; do
    if [ "$i" -ge "$want" ]; then
      if [ -z "$best" ] || [ "$i" -lt "$best" ]; then best=$i; fi
    elif [ -z "$lower" ] || [ "$i" -gt "$lower" ]; then
      lower=$i
    fi
  done
  best=${best:-$lower}
  [ -n "$best" ] || return 1
  agy_scale_name "$best"
}

agy_reject_orchestrator() {
  case $1 in gemini-pro-orchestrator*) agy_error "agy model $1 is an orchestrator; it cannot be an implementer" ;; esac
}

adapter_resolve() {
  local model=$1 effort=$2 base ids variant suffix
  if ! [[ $model =~ $AGY_MODEL_RE ]]; then
    agy_error "bad agy model: $model"
    return 2
  fi
  agy_reject_orchestrator "$model" || return 2
  if ! agy_scale_index "$effort" >/dev/null; then
    agy_error "bad agy effort: $effort"
    return 2
  fi
  base=$(catalog_alias_id agy "$model") || return 2
  [ -n "$base" ] || base=$model
  agy_need || return 2
  if ! ids=$(agy_list_models); then
    agy_error "cannot list agy models (agy models failed)"
    return 2
  fi
  A_EFFORT_NOTE=""
  A_EFFORT_APPLIED=""
  if grep -qxF -- "$model" <<< "$ids"; then
    A_MODEL=$model
    A_EFFORT_KIND=fixed
    suffix=""
    case $model in *-*) suffix=${model##*-} ;; esac
    if agy_scale_index "$suffix" >/dev/null; then
      A_EFFORT_APPLIED=$suffix
      A_EFFORT_KIND=known
      if [ "$suffix" != "$effort" ]; then A_EFFORT_NOTE="variant $suffix"; fi
    fi
    return 0
  fi
  if ! variant=$(agy_nearest_variant "$base" "$effort" <<< "$ids"); then
    agy_error "unknown agy model: $model (see agy models)"
    return 2
  fi
  agy_reject_orchestrator "$base-$variant" || return 2
  A_MODEL="$base-$variant"
  A_EFFORT_APPLIED=$variant
  A_EFFORT_KIND=known
  if [ "$variant" != "$effort" ]; then A_EFFORT_NOTE="variant $variant"; fi
}

agy_quota_group() {
  case $1 in gemini-*) echo "Gemini Models" ;; *) echo "Claude and GPT models" ;; esac
}

adapter_quota_precheck() {
  local group hit
  agy_find || { echo "quota: unknown (agy not found)"; return 0; }
  group=$(agy_quota_group "$A_MODEL")
  agy_usage_probe
  if ! agy_usage_groups_ok; then
    echo "quota: unknown (cannot read agy /usage)"
    return 0
  fi
  if ! jq -e --arg g "$group" 'any(.command.data.groups[]; .name == $g)' <<< "$AGY_USAGE" >/dev/null 2>&1; then
    echo "quota: unknown (no $group group in agy /usage)"
    return 0
  fi
  hit=$(jq -r --arg g "$group" '
    # disabled or <=0 bucket is exhausted; disabled falls back to exhausted weekly reset
    def exhausted: .disabled == true or ((.remaining_fraction | type) == "number" and .remaining_fraction <= 0);
    [ .command.data.groups[] | select(.name == $g) | (.buckets // []) as $bs
      | ([ $bs[] | select(.window == "weekly" and exhausted) | .reset_time ] | first // null) as $wreset
      | $bs[] | select(exhausted)
      | "\(.name)\t\(if .disabled == true then ($wreset // "unknown") else (.reset_time // "unknown") end)" ]
    | first // empty' <<< "$AGY_USAGE" 2>/dev/null) || {
    echo "quota: unknown (cannot read agy /usage)"
    return 0
  }
  [ -n "$hit" ] || return 0
  printf 'quota: exhausted (%s, %s), resets %s\n' "$group" "${hit%%$'\t'*}" "${hit#*$'\t'}"
  return 9
}

adapter_precheck_reads_quota() { return 0; }

adapter_usage() {
  agy_find || { echo "agy: missing"; return 2; }
  agy_usage_probe
  if [ "$(agy_auth_state)" = missing ]; then
    echo "agy: auth missing (run agy once interactively)"
    return 2
  fi
  if ! agy_usage_groups_ok; then
    echo "agy: cannot read /usage"
    return 2
  fi
  jq -r '.command.data.groups[] | .name as $g | .buckets[]
    | if .disabled == true then "agy: \($g) / \(.name): disabled"
      else
        (if (.remaining_fraction | type) == "number" then "\(.remaining_fraction * 100 + 0.5 | floor)% left" else "unknown" end) as $left
        | (.reset_time // "unknown" | if startswith("1970-") then "window not started" else "resets \(.)" end) as $reset
        | "agy: \($g) / \(.name): \($left), \($reset)"
      end' <<< "$AGY_USAGE"
}

agy_allow_rules() {
  local c only_prefix=${1:-0}
  for c in "${AGY_ALLOWED_COMMANDS[@]}"; do printf 'command(%s)\n' "$c"; done
  for c in ${EXTRA_ALLOW[@]+"${EXTRA_ALLOW[@]}"}; do
    case $c in *\*) ;; *) [ "$only_prefix" = 0 ] || continue ;; esac
    c=${c%\*}
    c="${c%"${c##*[![:space:]]}"}"
    [ -z "$c" ] || printf 'command(%s)\n' "$c"
  done
}

agy_deny_rules() {
  local g names d
  names=$(protected_names) || return 1
  for g in "${AGY_DENIED_GIT[@]}"; do printf 'command(git %s)\n' "$g"; done
  printf '%s\n' "${AGY_DENIED_RULES[@]}"
  while IFS= read -r d; do printf 'write_file(%s/)\n' "$d"; done <<< "$names"
}

agy_write_settings() {
  local deny
  deny=$(agy_deny_rules) || return 1
  jq -n --rawfile allow <(agy_allow_rules) --arg deny "$deny" '
    def lines: split("\n") | map(select(length > 0));
    { toolPermission: "request-review",
      allowNonWorkspaceAccess: false,
      useG1Credits: false,
      permissions: { allow: ($allow | lines), deny: ($deny | lines) } }' > "$1/agy-settings.json" || return 1
  jq -n --rawfile allow <(agy_allow_rules 1) --arg deny "$deny" '
    def lines: split("\n") | map(select(length > 0));
    { permissions: { allow: ($allow | lines), deny: ($deny | lines) },
      allowPatterns: $ARGS.positional }' --args ${EXTRA_ALLOW[@]+"${EXTRA_ALLOW[@]}"} > "$1/impl-settings.json"
}

agy_argv_bytes() {
  printf '%s\0' "$@" | wc -c | tr -d ' '
}

agy_prompt_text() {
  project_rules_prompt "$RULES_FILE" "$CHILD_RULES_FILE" "$1/project-rules.md" || return 1
  printf '\n# Task\n\n'
  cat "$1/prompt.md"
}

agy_run_error() {
  printf '%s\n' "$2" > "$1/stderr.log"
  : > "$1/child.out"
}

adapter_run() {
  local rdir=$1 session=${2:-} rc=0 text size timeout=${IMPL_ROUND_TIMEOUT:-7200}
  AGY_USAGE_DONE=0
  if ! agy_need 2>/dev/null; then
    agy_run_error "$rdir" "agy not found (PATH or ~/.local/bin/agy)"
    CHILD_RC=2
    return 0
  fi
  if ! project_rules_file "$REPO" "$rdir/project-rules.md" || ! text=$(agy_prompt_text "$rdir"); then
    agy_run_error "$rdir" "cannot build the prompt (rules: ${RULES_FILE:-(unset)}, child rules: ${CHILD_RULES_FILE:-(unset)}, project rules: $rdir/project-rules.md)"
    CHILD_RC=2
    return 0
  fi
  if ! agy_write_settings "$rdir"; then
    agy_run_error "$rdir" "cannot write the agy settings (protected path list: $IMPL_HOME/config/protected-paths)"
    CHILD_RC=2
    return 0
  fi
  AGY_ARGS=( -p "$text" --model "$A_MODEL" --mode "$AGY_MODE" --settings "$rdir/agy-settings.json"
    --disable-slash-commands --output-format stream-json --print-timeout "$(((timeout + 59) / 60))m" )
  if [ -n "$session" ]; then AGY_ARGS+=( --conversation "$session" ); fi
  agy_child_env AI_IMPL_CHILD=1 AI_IMPL_SETTINGS="$rdir/impl-settings.json" AI_IMPL_PROTECTED="$IMPL_HOME/config/protected-paths"
  size=$(($(agy_argv_bytes "${AGY_ENV[@]}" "$AGY_BIN" "${AGY_ARGS[@]}") + $(agy_account_env_bytes)))
  if [ "$size" -gt "$AGY_ARGV_LIMIT" ]; then
    agy_run_error "$rdir" "the agy prompt is too large: argv and env are $size bytes, over the limit of $AGY_ARGV_LIMIT bytes (900 KiB). agy takes the prompt in argv. Shorten the prompt or the project rules."
    cp "$rdir/stderr.log" "$rdir/run-error"
    CHILD_RC=2
    return 0
  fi
  (
    cd "$REPO" || exit 97
    umask "$USER_UMASK"
    exec "${AGY_ENV[@]}" "$AGY_BIN" "${AGY_ARGS[@]}" 3< <(subscription_settings_stream)
  ) < /dev/null > "$rdir/child.out" 2> "$rdir/stderr.log" || rc=$?
  CHILD_RC=$rc
  return 0
}

agy_field() { jq -r "$1" <<< "$AGY_JSON" 2>/dev/null || true; }

agy_read_events() {
  AGY_EVENTS=$(jq -n -R -c '[ inputs | fromjson? | objects ]' "$1" 2>/dev/null) || AGY_EVENTS="[]"
  AGY_JSON=$(jq -c '[ .[] | select(.event == "result") | .result | objects ] | last // empty' <<< "$AGY_EVENTS" 2>/dev/null) || AGY_JSON=""
}

agy_blocked_lines() {
  # shellcheck disable=SC2016
  jq_redact -r 'include "redact"; [ .[] | select(.event == "step_update") | .step_update | objects
      | select(.tool_name != null and (.state == "ERROR" or .tool_info.error != null)) ]
    | unique_by(.step_index) | .[]
    | (.tool_info.parameters // {}) as $p
    | ($p.CommandLine // $p.Path // $p.AbsolutePath // $p.TargetFile // "" | tostring | redact | .[0:120]) as $arg
    | (.tool_info.error.message // "(no error message)" | tostring | redact | .[0:160]) as $msg
    | "blocked: \(.tool_name)\(if $arg == "" then "" else " " + $arg end): \($msg)" | gsub("[\r\n]+"; " ")' \
    <<< "$AGY_EVENTS" 2>/dev/null || true
}

agy_add_blocked_notes() {
  local blocked
  blocked=$(agy_blocked_lines)
  [ -n "$blocked" ] || return 0
  add_note "$blocked"
  add_note "WARNING: the child hit blocked actions; review them"
}

agy_parse_notes() {
  local denied
  add_note "agy_status: $(agy_field '.status // "-" | tostring')"
  add_note "duration_s: $(agy_field '.duration_seconds // "-" | tostring')"
  add_note "$(agy_field '.usage // {} | "tokens: in \(.input_tokens // 0), cache_read \(.cache_read_tokens // 0), out \(.output_tokens // 0), thinking \(.thinking_tokens // 0)"')"
  denied=$(agy_field '[ .denied_actions // [] | .[] | "\(.action // "?") (\(.display_name // "?"))" ] | join(", ")')
  if [ -n "$denied" ]; then add_note "denied: $denied"; fi
}

agy_base_id() {
  case $1 in
    *-low|*-medium|*-high|*-xhigh|*-max) printf '%s\n' "${1%-*}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

agy_check_model() {
  local seen expected=${A_MODEL:-}
  seen=$(jq -r '[ .[] | select(.event == "init") | .init | objects | .model | strings ] | first // empty' <<< "$AGY_EVENTS" 2>/dev/null) || seen=""
  if [ -z "$seen" ]; then
    if [ -n "$AGY_JSON" ]; then add_note "WARNING: agy did not report its model; cannot confirm it"; fi
    return 0
  fi
  O_MODELS=$seen
  if [ -n "$expected" ] && [ "$(agy_base_id "$seen")" != "$(agy_base_id "$expected")" ]; then
    O_FOREIGN=1
    add_note "ERROR: agy ran model $seen, not $expected"
  fi
}

adapter_parse() {
  local rdir=$1 failed=0 err text reset denied
  AGY_USAGE_DONE=0
  O_NOTES="" O_SESSION="" O_REPORT="" O_MODELS=unconfirmed O_FOREIGN=0 O_INCOMPLETE=0
  if [ -s "$rdir/run-error" ]; then
    add_note "ERROR: $(cat "$rdir/run-error")"
    O_STATUS=failed
    return 0
  fi
  agy_read_events "$rdir/child.out"
  stream_scan "$rdir/child.out"
  agy_check_model
  err=""
  if [ -z "$AGY_JSON" ]; then
    failed=1
    O_SESSION=$(jq -r '[ .[] | select(.event == "init") | .conversation_id | strings ] | first // empty' <<< "$AGY_EVENTS")
    add_note "ERROR: no result event"
    if [ "$AGY_EVENTS" != "[]" ] || [ "$STREAM_CUT" = 1 ]; then O_INCOMPLETE=1; fi
  else
    O_SESSION=$(agy_field '.conversation_id // empty | strings')
    O_REPORT=$(agy_field '.response // empty | strings')
    err=$(agy_field '.error // empty | tostring')
    agy_parse_notes
    if [ "$(agy_field '.status')" != SUCCESS ]; then failed=1; fi
    denied=$(agy_field '.denied_actions // [] | length')
    if [ -z "${O_REPORT//[[:space:]]/}" ]; then
      if [ "$denied" != 0 ]; then
        failed=1
        add_note "ERROR: the child stopped at a denied action and gave no report"
      elif [ "$failed" = 0 ]; then
        add_note "WARNING: the child finished with an empty report"
      fi
    elif [ "$denied" != 0 ]; then
      add_note "WARNING: the child hit denied actions; check its report"
    fi
  fi
  if [ "$STREAM_BAD" -gt 0 ]; then
    failed=1
    stream_bad_note
  fi
  agy_add_blocked_notes
  if [ -n "$err" ]; then add_note "child_error: $err"; fi
  add_note "$(grep '^AGY_ERROR' "$rdir/stderr.log" 2>/dev/null || true)"
  if [ "$CHILD_RC" != 0 ]; then failed=1; fi
  text=$(printf '%s\n%s' "$err" "$(cat "$rdir/stderr.log" 2>/dev/null || true)")
  if quota_from_failure "$failed" "$text" "$AGY_QUOTA_PATTERN"; then
    O_STATUS=quota
    reset=$(grep -oE 'Resets in [0-9hms]+' <<< "$text" | head -n 1 || true)
    if [ -n "$reset" ]; then add_note "quota_reset: $reset"; fi
  elif [ "$failed" = 1 ]; then
    O_STATUS=failed
  else
    O_STATUS=ok
  fi
}
