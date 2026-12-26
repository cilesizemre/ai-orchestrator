# shellcheck shell=bash disable=SC2034

CC_USER="${USER:-$(id -un)}"
CC_PERMISSION_MODE=acceptEdits
CC_BIN=""
CC_ARGS=()
CC_JSON=""
CC_RESULT=""
CC_FAILED=0
CC_ACCOUNT_CONFIG=""

CC_ALLOWED_BASE=(
  "Edit(./**)" "Write(./**)" "MultiEdit(./**)" TodoWrite
  "Bash(git status)" "Bash(git status *)" "Bash(git diff)" "Bash(git diff *)"
  "Bash(git log)" "Bash(git log *)" "Bash(git show)" "Bash(git show *)"
  "Bash(ls*)" "Bash(cat *)" "Bash(head *)" "Bash(tail *)" "Bash(wc *)"
  "Bash(rg *)" "Bash(grep *)"
)
CC_DISALLOWED=(
  Agent Task WebFetch WebSearch NotebookEdit
  "Bash(git checkout*)" "Bash(git switch*)" "Bash(git restore*)" "Bash(git reset*)"
  "Bash(git stash*)" "Bash(git clean*)" "Bash(git commit*)" "Bash(git push*)"
  "Bash(git rebase*)" "Bash(git merge*)" "Bash(git rm*)" "Bash(git update-ref*)"
  "Bash(rm *)" "Bash(rm)" "Bash(mv *)" "Bash(sudo *)" "Bash(security *)"
  "Bash(git *--output*)" "Bash(git *--ext-diff*)" "Bash(git *--textconv*)" "Bash(rg *--pre*)" "Bash(rg *--hostname-bin*)"
  "Bash(find *-exec*)" "Bash(find *-delete*)" "Bash(find *-ok*)" "Bash(find *-fprint*)" "Bash(find *-fls*)"
)

cc_find_claude() {
  CC_BIN=$(command -v claude 2>/dev/null || true)
  if [ -z "$CC_BIN" ] && [ -x "$HOME/.local/bin/claude" ]; then CC_BIN="$HOME/.local/bin/claude"; fi
  [ -n "$CC_BIN" ]
}

cc_resolve_error() {
  printf '%s: %s\n' "${PROG:-impl}" "$1" >&2
  return 2
}

cc_protected_rules() {
  local names name tool
  names=$(protected_names) || return 1
  while IFS= read -r name; do
    for tool in Edit Write MultiEdit; do printf '%s\n' "$tool(./$name)" "$tool(**/$name)" "$tool(./$name/**)" "$tool(**/$name/**)"; done
  done <<< "$names"
}

cc_child_args() {
  local session=$1 rules=$2 settings=$3 rule denies line
  shift 3
  denies=$(cc_protected_rules) || return 1
  CC_ARGS=( -p --output-format json "$@" --permission-mode "$CC_PERMISSION_MODE" --strict-mcp-config )
  CC_ARGS+=( --setting-sources "" --settings "$settings" --append-system-prompt-file "$rules" )
  if [ -n "$session" ]; then CC_ARGS+=( --resume "$session" ); fi
  CC_ARGS+=( --allowedTools "${CC_ALLOWED_BASE[@]}" )
  for rule in ${EXTRA_ALLOW[@]+"${EXTRA_ALLOW[@]}"}; do CC_ARGS+=( "Bash($rule)" ); done
  CC_ARGS+=( --disallowedTools "${CC_DISALLOWED[@]}" )
  while IFS= read -r line; do CC_ARGS+=( "$line" ); done <<< "$denies"
}

cc_run_error() {
  printf '%s\n' "$2" > "$1/stderr.log"
  : > "$1/child.out"
}

cc_rules_file() {
  local rdir=$1
  if ! project_rules_file "$REPO" "$rdir/project-rules.md"; then
    echo "cannot write project rules: $rdir/project-rules.md"
    return 1
  fi
  if ! project_rules_prompt "${RULES_FILE:-}" "${CHILD_RULES_FILE:-}" "$rdir/project-rules.md" > "$rdir/child-rules.md"; then
    echo "implementer rules not readable: ${RULES_FILE:-(unset)} or ${CHILD_RULES_FILE:-(unset)}"
    return 1
  fi
}

cc_child_env() {
  git_trusted_env
  network_child_env
  CC_ENV=( env -i
    HOME="$HOME" USER="$CC_USER" LOGNAME="${LOGNAME:-$CC_USER}" PATH="$PATH"
    SHELL="${SHELL:-/bin/bash}" LANG="${LANG:-en_US.UTF-8}" TERM="${TERM:-dumb}"
    TMPDIR="${TMPDIR:-/tmp}"
    "${GIT_TRUSTED_ENV[@]}"
    ${NETWORK_CHILD_ENV[@]+"${NETWORK_CHILD_ENV[@]}"}
    "$@"
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
    CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=0
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1
    DISABLE_AUTOUPDATER=1
    API_TIMEOUT_MS=600000
  )
}

cc_launch() {
  local rdir=$1 secret_var=$2 rc=0
  shift 2
  (
    cd "$REPO" || exit 97
    umask "$USER_UMASK"
    cc_child_env "$@"
    exec "${CC_ENV[@]}" \
      /bin/bash -c 'IFS= read -r ANTHROPIC_API_KEY <&3 || exit 98; exec 3<&-; export ANTHROPIC_API_KEY; exec "$@"' \
      impl-deepseek-child "$CC_BIN" "${CC_ARGS[@]}"
  ) < "$rdir/prompt.md" > "$rdir/child.out" 2> "$rdir/stderr.log" 3< <(printf '%s\n' "${!secret_var}") || rc=$?
  CHILD_RC=$rc
}

cc_account_command() (
  local action=$1
  shift
  cc_child_env "$@"
  exec "${CC_ENV[@]}" python3 -I -B "$IMPL_HOME/adapters/lib/subscription-deepseek.py" \
    "$action" "$SUBSCRIPTION_ID" "$CC_BIN" "${SUBSCRIPTION_CONTEXT_KEY:-}" \
    ${CC_ARGS[@]+"${CC_ARGS[@]}"} 3< <(
      { set +x; } 2>/dev/null
      printf '%s\n' "${SUBSCRIPTION_SETTINGS:-}"
    )
)

cc_bind_account() {
  local bound rc=0
  bound=$(cc_account_command bind 2>/dev/null) || rc=$?
  if [ "$rc" != 0 ]; then
    case $bound in
      keychain_required) SUBSCRIPTION_BIND_PROBLEM=$bound ;;
      *) SUBSCRIPTION_BIND_PROBLEM=invalid_profile ;;
    esac
    return "$rc"
  fi
  CC_ACCOUNT_CONFIG=$(jq -er '.configDir' <<< "$bound") || return 2
  SUBSCRIPTION_DIRECTORY=$CC_ACCOUNT_CONFIG SUBSCRIPTION_DIRECTORY_KEY=CLAUDE_CONFIG_DIR
  SUBSCRIPTION_CONTEXT_KEY=$(jq -er '.contextKey' <<< "$bound")
}

cc_account_check() {
  local rc=0
  if ! cc_find_claude; then
    echo "claude: missing"
    return 2
  fi
  echo "claude: $CC_BIN"
  if ! cc_account_settings /dev/null; then
    echo "child config: unsafe (review the selected subscription's settings.json)"
    return 2
  fi
  echo "child config: checked"
  cc_account_command check >/dev/null 2>&1 || rc=$?
  case $rc in
    0) echo "credentials: present" ;;
    4) echo "credentials: missing (configure the selected subscription's Keychain entry)" ;;
    *) echo "credentials: could not check the selected subscription" ;;
  esac
  return "$rc"
}

cc_account_settings() {
  local settings="$CC_ACCOUNT_CONFIG/settings.json"
  if [ -e "$settings" ] || [ -L "$settings" ]; then
    [ -f "$settings" ] && child_settings_build "$settings" "$1" >/dev/null
  else
    printf '{}\n' > "$1"
  fi
}

cc_launch_account() {
  local rdir=$1 rc=0
  shift
  (
    cd "$REPO" || exit 97
    umask "$USER_UMASK"
    cc_account_command run "$@"
  ) < "$rdir/prompt.md" > "$rdir/child.out" 2> "$rdir/stderr.log" || rc=$?
  CHILD_RC=$rc
  if [ "$rc" = 4 ] && grep -qx credentials_missing "$rdir/stderr.log"; then
    cc_run_error "$rdir" "Credentials missing for the selected DeepSeek subscription."
    O_EXIT_HINT=4
  fi
}

cc_result_json() {
  jq -c -s '[ .[] | if type == "array" then .[] else . end | objects | select(.type == "result") ] | last // empty' "$1" 2>/dev/null
}

cc_line_objects() {
  jq -n -R -c '[ inputs | fromjson? | if type == "array" then .[] else . end | objects ]' "$1" 2>/dev/null || echo "[]"
}

cc_is_json() {
  jq -e -s 'length > 0' "$1" >/dev/null 2>&1
}

cc_finished() {
  jq -e '.subtype == "success" and .is_error == false' <<< "$1" >/dev/null 2>&1
}

cc_join() { paste -sd ',' - | sed 's/,/, /g'; }

cc_field() {
  jq -r --arg k "$1" 'if has($k) and .[$k] != null then .[$k] | tostring else "-" end' <<< "$2" 2>/dev/null || echo "-"
}

cc_parse_result() {
  local j=$1 k
  O_SESSION=$(jq -r '.session_id // empty | strings' <<< "$j" 2>/dev/null) || O_SESSION=""
  for k in is_error subtype num_turns duration_ms; do add_note "$k: $(cc_field "$k" "$j")"; done
  cc_result_notes "$j"
  add_note "$(denial_notes "$j")"
  CC_RESULT=$(jq -r 'if (.result | type) == "string" then .result else empty end' <<< "$j" 2>/dev/null) || CC_RESULT=""
  O_REPORT=$CC_RESULT
}

cc_read_output() {
  local out=$1 objects
  if cc_is_json "$out"; then
    CC_JSON=$(cc_result_json "$out") || CC_JSON=""
    if [ -z "$CC_JSON" ]; then
      CC_FAILED=1 O_INCOMPLETE=1
      add_note "ERROR: child output is incomplete: no result object ($out)"
    fi
    return 0
  fi
  CC_FAILED=1
  stream_scan "$out"
  objects=$(cc_line_objects "$out")
  CC_JSON=$(jq -c '[ .[] | select(.type == "result") ] | last // empty' <<< "$objects" 2>/dev/null) || CC_JSON=""
  if [ -n "$CC_JSON" ]; then
    :
  elif [ "$(jq 'length' <<< "$objects" 2>/dev/null || echo 0)" != 0 ] || [ "$STREAM_CUT" = 1 ]; then
    O_INCOMPLETE=1
    add_note "ERROR: child output is incomplete: no result object ($out)"
  else
    add_note "ERROR: child output is not valid JSON ($out)"
  fi
  stream_bad_note
}

cc_parse() {
  local rdir=$1
  O_NOTES="" O_SESSION="" O_REPORT="" O_MODELS=unconfirmed O_FOREIGN=0 O_INCOMPLETE=0
  CC_JSON="" CC_RESULT="" CC_FAILED=0
  cc_read_output "$rdir/child.out"
  if [ -n "$CC_JSON" ]; then
    cc_parse_result "$CC_JSON"
    if [ "$(jq -r '.is_error == true' <<< "$CC_JSON" 2>/dev/null)" = true ]; then
      CC_FAILED=1
    elif ! cc_finished "$CC_JSON"; then
      CC_FAILED=1 O_INCOMPLETE=1
      add_note "ERROR: child output is incomplete: the result is not a finished success ($rdir/child.out)"
    fi
  fi
  if [ "$CHILD_RC" != 0 ]; then CC_FAILED=1; fi
  if [ "$CC_FAILED" = 0 ] && [ -z "${CC_RESULT//[[:space:]]/}" ]; then
    add_note "WARNING: the child finished with an empty report"
  fi
}
