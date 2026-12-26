# shellcheck shell=bash disable=SC2034

. "$IMPL_HOME/lib/project-rules.sh"
. "$IMPL_HOME/lib/catalog.sh"
. "$IMPL_HOME/lib/subscription-routes.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/adapters/lib/subscription-directory.sh"

CX_BIN=""
CX_EFFORT=""
CX_HELPER="$IMPL_HOME/codex/implementer.py"
CX_ACCOUNT_HOME=""

adapter_bind_subscription() {
  subscription_directory CODEX_HOME "$HOME/.codex" "$1" codex || return "$?"
  CX_ACCOUNT_HOME=$SUBSCRIPTION_DIRECTORY
}

cx_find() {
  CX_BIN=${CODEX_BIN:-}
  if [ -z "$CX_BIN" ]; then CX_BIN=$(command -v codex 2>/dev/null || true); fi
  [ -n "$CX_BIN" ] && [ -x "$CX_BIN" ] && command -v python3 >/dev/null 2>&1
}

cx_helper() (
  if [ -n "$CX_ACCOUNT_HOME" ]; then export CODEX_HOME="$CX_ACCOUNT_HOME"; fi
  git_trusted_env
  subscription_account_command codex
  exec env -u AI_IMPL_ACCOUNT_ENV "${GIT_TRUSTED_ENV[@]}" ${SUBSCRIPTION_ACCOUNT_COMMAND[@]+"${SUBSCRIPTION_ACCOUNT_COMMAND[@]}"} \
    python3 -I -B "$CX_HELPER" "$1" --codex "$CX_BIN" --repo "${REPO:-$PWD}" "${@:2}" 3< <(subscription_settings_stream)
)

cx_readiness_error() {
  local result=$1 rc=$2 error home=${CX_ACCOUNT_HOME:-${CODEX_HOME:-}}
  if [ "$rc" = 4 ]; then
    if [ -n "$home" ]; then
      printf 'auth: missing (run: mkdir -p -m 700 %q && CODEX_HOME=%q %q login)\n' "$home" "$home" "$CX_BIN"
    else
      printf 'auth: missing (run: %q login)\n' "$CX_BIN"
    fi
  else
    error=$(jq -r '.error | strings' <<< "$result" 2>/dev/null) || error=""
    printf 'codex: %s\n' "${error:-helper failed with exit $rc}"
  fi
}

adapter_check() {
  local result rc=0
  if ! cx_find; then
    echo "codex: Codex CLI and Python 3.9+ required (set CODEX_BIN to the Codex executable)"
    return 2
  fi
  echo "codex: $CX_BIN"
  result=$(cx_helper check) || rc=$?
  if [ "$rc" != 0 ]; then
    cx_readiness_error "$result" "$rc"
    return "$rc"
  fi
  if ! jq -e '.ready == true and .auth == "chatgpt"' <<< "$result" >/dev/null 2>&1; then
    echo 'codex: invalid authentication response'
    return 2
  fi
  echo 'auth: chatgpt'
}

adapter_resolve() {
  local model=$1 effort=$2 id result rc=0
  cx_find || { echo "codex: CLI or Python 3.9+ missing" >&2; return 2; }
  id=$(catalog_alias_id codex "$model") || return 2
  [ -z "$id" ] || model=$id
  result=$(cx_helper resolve --model "$model" --effort "$effort") || rc=$?
  if [ "$rc" != 0 ]; then cx_readiness_error "$result" "$rc" >&2; return "$rc"; fi
  A_MODEL=$(jq -er '.model | strings | select(length > 0)' <<< "$result") || return 2
  CX_EFFORT=$(jq -er '.effort | strings | select(length > 0)' <<< "$result") || return 2
  case $CX_EFFORT in
    none|minimal) A_EFFORT_APPLIED=low ;;
    low|medium|high|xhigh|max) A_EFFORT_APPLIED=$CX_EFFORT ;;
    *) echo "codex: unsupported resolved effort: $CX_EFFORT" >&2; return 2 ;;
  esac
  A_EFFORT_KIND=known
  A_EFFORT_NOTE=""
  if [ "$CX_EFFORT" != "$effort" ]; then A_EFFORT_NOTE="Codex effort $CX_EFFORT"; fi
}

adapter_quota_precheck() {
  # Available credits can permit work after the ordinary quota is exhausted.
  return 0
}

adapter_usage() {
  local result rc=0
  cx_find || { echo "codex: CLI or Python missing"; return 2; }
  result=$(cx_helper usage) || rc=$?
  if [ "$rc" != 0 ]; then printf '%s\n' "$result"; return "$rc"; fi
  jq -r '
    def window_key($slot):
      .windowDurationMins
      | if . == 300 then "five_hour"
        elif . == 10080 then "seven_day"
        elif type == "number" and . > 0 and . == floor then "\(.)m"
        else "\($slot)_window"
        end;
    .rateLimits as $r
    | if $r == null then "codex: quota unavailable"
      else [ ["primary", $r.primary], ["secondary", $r.secondary] ][]
        | . as [$slot, $window]
        | $window | objects
        | "codex: \(window_key($slot)): \(.usedPercent | if type == "number" then "\(100 - .)% left" else "unknown" end), resets \(.resetsAt | if type == "number" then todateiso8601 else "unknown" end)"
      end' <<< "$result"
  jq -r 'if .ordinaryUsageAllowed == false then "codex: ordinary allowance exhausted; credit availability determines whether another turn can run" else empty end' <<< "$result"
}

adapter_run() {
  local rdir=$1 session=${2:-} rule rc=0
  local args=()
  if ! project_rules_file "$REPO" "$rdir/project-rules.md" ||
     ! project_rules_prompt "$RULES_FILE" "$CHILD_RULES_FILE" "$rdir/project-rules.md" > "$rdir/codex-rules.md"; then
    echo "codex: cannot read implementer/project rules" > "$rdir/stderr.log"
    : > "$rdir/child.out"
    CHILD_RC=2
    return 0
  fi
  args=( run --model "$A_MODEL" --effort "$CX_EFFORT" --prompt "$rdir/prompt.md" --rules "$rdir/codex-rules.md"
         --timeout "${IMPL_ROUND_TIMEOUT:-7200}" )
  [ -z "$session" ] || args+=( --session "$session" )
  for rule in ${EXTRA_ALLOW[@]+"${EXTRA_ALLOW[@]}"}; do args+=( --allow "$rule" ); done
  ( umask "$USER_UMASK" && cx_helper "${args[@]}" ) > "$rdir/child.out" 2> "$rdir/stderr.log" || rc=$?
  CHILD_RC=$rc
  return 0
}

cx_result() {
  jq -cs '[.[] | select(.type == "codex_result")] | if length == 1 then .[0] else error("expected exactly one final Codex result") end' "$1" 2>/dev/null
}

cx_line_result() {
  jq -n -R -c '[inputs | fromjson? | objects | select(.type == "codex_result")] | if length == 1 then .[0] else error("expected exactly one final Codex result") end' "$1" 2>/dev/null
}

adapter_parse() {
  local rdir=$1 result bad=0
  O_SESSION="" O_STATUS=failed O_MODELS=unconfirmed O_FOREIGN=0 O_INCOMPLETE=0 O_TIMED_OUT=0 O_REPORT="" O_NOTES="" O_EXIT_HINT=""
  if ! result=$(cx_result "$rdir/child.out"); then
    stream_scan "$rdir/child.out"
    if [ "$STREAM_BAD" -gt 0 ] && result=$(cx_line_result "$rdir/child.out"); then
      bad=1
    else
      O_NOTES="ERROR: missing or malformed Codex result"
      stream_bad_note
      return 0
    fi
  fi
  O_SESSION=$(jq -r '.session // empty' <<< "$result")
  O_MODELS=$(jq -r '.model // "unconfirmed"' <<< "$result")
  O_REPORT=$(jq -r '.report // empty' <<< "$result")
  O_EXIT_HINT=$(jq -r '.exit_hint // empty' <<< "$result")
  if [ "$O_EXIT_HINT" = 6 ]; then O_FOREIGN=1; fi
  if jq -e '.complete == true and (.session | type == "string" and test("^[A-Za-z0-9][A-Za-z0-9._-]*$")) and (.model == null or (.model | type == "string")) and (.effort | type == "string") and (.report | type == "string") and (.tokens | type == "object")' <<< "$result" >/dev/null; then
    case $(jq -r '.status' <<< "$result") in
      ok) if [ "$CHILD_RC" = 0 ]; then O_STATUS=ok; fi ;;
      quota) if [ "$CHILD_RC" = 1 ]; then O_STATUS=quota; fi ;;
    esac
  fi
  O_NOTES=$(jq_redact -r 'include "redact";
    (if .error != null and .timed_out != true then "ERROR: \(.error | if type == "string" then . else tojson end)" else empty end),
    (if .effort != null then "codex_effort: \(.effort)" else empty end),
    (.tokens | objects
     | [ ["in", .inputTokens], ["cache_read", .cachedInputTokens], ["cache_write", .cacheWriteInputTokens],
         ["out", .outputTokens], ["reasoning", .reasoningOutputTokens] ]
     | map(select(.[1] | type == "number") | "\(.[0]) \(.[1])")
     | select(length > 0) | "tokens: \(join(", "))"),
    (.commands[]? | "codex_command: \(.argv | tojson) exit \(.exit_code // "blocked")\(if .error then " - \(.error)" else "" end)" | redact | .[0:200])' <<< "$result")
  if jq -e '.timed_out == true' <<< "$result" >/dev/null 2>&1; then
    O_TIMED_OUT=1 O_INCOMPLETE=1
  elif jq -e '.complete == false and .incomplete != false' <<< "$result" >/dev/null 2>&1 && valid_id "$O_SESSION"; then
    O_INCOMPLETE=1
    add_note "ERROR: child output is incomplete: the Codex turn did not finish"
  fi
  if [ "$bad" = 1 ]; then
    O_STATUS=failed
    stream_bad_note
  fi
  if [ "$O_STATUS" = ok ]; then
    if [ "$O_MODELS" = unconfirmed ]; then add_note "WARNING: Codex did not report its model; cannot confirm it"; fi
    if [ -z "${O_REPORT//[[:space:]]/}" ]; then add_note "WARNING: the child finished with an empty report"; fi
  fi
  if [ "$O_STATUS" = ok ] || [ "$O_INCOMPLETE" = 1 ]; then
    if jq -e '.tokens == {}' <<< "$result" >/dev/null; then add_note "WARNING: Codex round token totals are unavailable"; fi
  fi
}
