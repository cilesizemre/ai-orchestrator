# shellcheck shell=bash disable=SC2034

# shellcheck source=/dev/null
. "$IMPL_HOME/lib/project-rules.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/lib/catalog.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/adapters/lib/subscription-directory.sh"
. "$IMPL_HOME/lib/subscription-routes.sh"

OC_PROVIDER=opencode-go
OC_SMALL_MODEL=minimax-m3
OC_USER="${USER:-$(id -un)}"
OC_BIN=""
OC_MODEL=""
OC_EFFORT=""
OC_VARIANT=""
OC_MODELS=""
OC_ENV=()
OC_ACCOUNT_DATA=""
OC_QUOTA_PATTERN='status(code)?[ :=]*429|HTTP 429|429 Too Many|rate.?limit|quota|insufficient (balance|quota)|usage limit'

OC_TOOLS=( read write edit glob grep list todowrite )
OC_ALLOWED_SHELL=(
  "git status" "git status *" "git diff" "git diff *" "git log" "git log *" "git show" "git show *"
)
OC_DENIED_SHELL=(
  "git checkout*" "git switch*" "git restore*" "git reset*"
  "git stash*" "git clean*" "git commit*" "git push*"
  "git rebase*" "git merge*" "git rm*" "git update-ref*"
  "rm *" "rm" "mv *" "sudo *" "security *"
  "find *-exec*" "find *-ok*" "find *-delete*" "find *-fprint*" "find *-fls*"
  "rg *--pre*" "rg *--hostname-bin*" "git -c*" "git * -c*" "git *--config-env*" "git *--output*" "git *--ext-diff*" "git *--textconv*"
  "git -C*" "git * -C*" "git *--git-dir*" "git *--work-tree*" "git *--no-index*"
  "*>*"
  "* /*" "*=/*" "*../*" "* .." "* ~*" "*=~*"
)

adapter_bind_subscription() {
  # Saved OpenCode credentials take precedence over API-key environment connections.
  if jq -e '.env | has("OPENCODE_API_KEY")' <<< "$SUBSCRIPTION_SETTINGS" >/dev/null; then
    SUBSCRIPTION_BIND_PROBLEM=opencode_native_auth_required
    return 2
  fi
  subscription_directory XDG_DATA_HOME "$HOME/.local/share" "$1" opencode || return "$?"
  OC_ACCOUNT_DATA=$SUBSCRIPTION_DIRECTORY
}

oc_find() {
  OC_BIN=$(command -v opencode 2>/dev/null || true)
  if [ -z "$OC_BIN" ] && [ -x /opt/homebrew/bin/opencode ]; then OC_BIN=/opt/homebrew/bin/opencode; fi
  [ -n "$OC_BIN" ]
}

oc_go_auth_present() {
  local out integration
  out=$(oc_cli auth list --standalone --format json 2>/dev/null) || return 1
  integration=$(jq -er --arg provider "$OC_PROVIDER" '
    def credential($id): any(.[]; .id == $id and any(.connections[]?;
      .type == "credential" and .status.status != "needs_auth"));
    if type != "array" then empty
    elif credential($provider) then $provider
    elif credential("opencode") then "opencode"
    else empty end' <<< "$out" 2>/dev/null) || return 1
  [ "$integration" != "$OC_PROVIDER" ] || return 0

  # Newer clients store a shared OpenCode credential. Require the selected
  # profile to activate Go, since the same integration can also provide Zen.
  out=$(oc_cli api --standalone GET /api/provider 2>/dev/null) || return 1
  jq -e --arg provider "$OC_PROVIDER" --arg integration "$integration" '
    .data | type == "array" and any(.[];
      .id == $provider and .integrationID == $integration and .activation == "enabled")
  ' <<< "$out" >/dev/null 2>&1
}

oc_auth_present() {
  local out
  if [ -n "$OC_ACCOUNT_DATA" ]; then
    oc_with_temp_config oc_go_auth_present 2>/dev/null
    return "$?"
  fi
  git_trusted_env
  network_child_env
  out=$(env -i HOME="$HOME" PATH="$PATH" TERM=dumb "${GIT_TRUSTED_ENV[@]}" ${NETWORK_CHILD_ENV[@]+"${NETWORK_CHILD_ENV[@]}"} "$OC_BIN" auth list 2>/dev/null | tr -d '\033') || return 1
  grep -Eq '^OpenCode([^A-Za-z].*)?[[:space:]]stored[[:space:]]*$' <<< "$out"
}

oc_child_env() {
  git_trusted_env
  network_child_env
  OC_ENV=( env -i
    HOME="$HOME" USER="$OC_USER" LOGNAME="${LOGNAME:-$OC_USER}" PATH="$PATH"
    SHELL="${SHELL:-/bin/bash}" LANG="${LANG:-en_US.UTF-8}" TERM="${TERM:-dumb}"
    TMPDIR="${TMPDIR:-/tmp}"
    "${GIT_TRUSTED_ENV[@]}"
    ${NETWORK_CHILD_ENV[@]+"${NETWORK_CHILD_ENV[@]}"}
    OPENCODE_CONFIG_DIR="$1"
    OPENCODE_CONFIG="$1/opencode.json"
    OPENCODE_DISABLE_CLAUDE_CODE=1
    OPENCODE_DISABLE_AUTOUPDATE=1
    OPENCODE_DISABLE_PROJECT_CONFIG=1
  )
  if [ -n "$OC_ACCOUNT_DATA" ]; then OC_ENV+=( XDG_DATA_HOME="$OC_ACCOUNT_DATA" ); fi
  subscription_account_command opencode
  OC_ENV+=( ${SUBSCRIPTION_ACCOUNT_COMMAND[@]+"${SUBSCRIPTION_ACCOUNT_COMMAND[@]}"} )
}

oc_json_array() { jq -n -c '$ARGS.positional' --args "$@"; }

oc_denied_paths() {
  local names d
  names=$(protected_names) || return 1
  while IFS= read -r d; do printf '%s\n' "$d" "$d/*" "*/$d" "*/$d/*"; done <<< "$names"
}

oc_write_config() {
  local dir=$1 project=${2:-} instr=( "$RULES_FILE" "$CHILD_RULES_FILE" ) paths=() line denied
  if [ -n "$project" ] && [ -s "$project" ]; then instr+=( "$project" ); fi
  denied=$(oc_denied_paths) || return 1
  while IFS= read -r line; do paths+=( "$line" ); done <<< "$denied"
  mkdir -p "$dir"
  jq -n \
    --arg model "$OC_PROVIDER/${OC_MODEL:-$OC_SMALL_MODEL}" --arg small "$OC_PROVIDER/$OC_SMALL_MODEL" --arg provider "$OC_PROVIDER" \
    --argjson instr "$(oc_json_array "${instr[@]}")" \
    --argjson tools "$(oc_json_array "${OC_TOOLS[@]}")" \
    --argjson allow "$(oc_json_array "${OC_ALLOWED_SHELL[@]}" ${EXTRA_ALLOW[@]+"${EXTRA_ALLOW[@]}"})" \
    --argjson deny "$(oc_json_array "${OC_DENIED_SHELL[@]}")" \
    --argjson paths "$(oc_json_array "${paths[@]}")" '
    { "$schema": "https://opencode.ai/config.json",
      model: $model,
      small_model: $small,
      enabled_providers: [ $provider ],
      snapshot: false,
      instructions: $instr,
      permissions: (
        [ { action: "*", resource: "*", effect: "deny" } ]
        + ($tools | map({ action: ., resource: "*", effect: "allow" }))
        + [ { action: "edit", resource: "/*", effect: "deny" },
            { action: "shell", resource: "*", effect: "ask" } ]
        + ($allow | map({ action: "shell", resource: ., effect: "allow" }))
        + ($deny | map({ action: "shell", resource: ., effect: "deny" }))
        + ($paths | map({ action: "edit", resource: ., effect: "deny" }, { action: "write", resource: ., effect: "deny" }))
      ) }' > "$dir/opencode.json"
}

oc_resolve_error() {
  printf '%s: %s\n' "${PROG:-impl}" "$1" >&2
  return 2
}

oc_cli() ( cd "$REPO" && "${OC_ENV[@]}" "$OC_BIN" "$@" 3< <(subscription_settings_stream) )

oc_with_temp_config() (
  local cfg rc=0
  cfg=$(mktemp -d "${TMPDIR:-/tmp}/$PROG-oc-cfg.XXXXXX") || { oc_resolve_error "cannot make a temp dir"; return 2; }
  oc_write_config "$cfg" || rc=$?
  if [ "$rc" = 0 ]; then
    oc_child_env "$cfg"
    "$@" || rc=$?
  fi
  rm -rf "$cfg"
  return "$rc"
)

oc_lookup_model() {
  local list
  if ! list=$(oc_with_temp_config oc_cli api --standalone GET /api/model 2>/dev/null); then
    oc_resolve_error "cannot list OpenCode Go models (opencode api GET /api/model failed)"
    return 2
  fi
  if ! OC_MODELS=$(printf '%s' "$list" | jq -c --arg p "$OC_PROVIDER" '
    [ .data[] | select(.providerID == $p)
      | { id, variants: [ (.variants // [])[] | .id ], cost: ((.cost // []) | map(select(.tier == null)) | first // null) } ]'); then
    oc_resolve_error "cannot read the OpenCode Go model list"
    return 2
  fi
  if ! jq -e --arg m "$OC_MODEL" 'any(.[]; .id == $m)' <<< "$OC_MODELS" >/dev/null; then
    oc_resolve_error "unknown OpenCode Go model: $OC_MODEL"
    return 2
  fi
  # Nearest variant: same name, else nearest stronger, else nearest weaker.
  OC_VARIANT=$(jq -r --arg m "$OC_MODEL" --arg e "$OC_EFFORT" '
    ["low", "medium", "high", "xhigh", "max"] as $scale
    | ($scale | index($e)) as $want
    | .[] | select(.id == $m)
    | [ .variants[] as $v | $scale | index($v) | select(. != null) ] as $have
    | ([ $have[] | select(. >= $want) ] | min) // ([ $have[] | select(. < $want) ] | max)
    | if . == null then "" else $scale[.] end' <<< "$OC_MODELS")
}

oc_fixed_effort() {
  # shellcheck disable=SC2016
  catalog_value 'first(.implementers.opencode.models[] | select(.id == $m) | .fixedEffort | strings) // empty' --arg m "$OC_MODEL"
}

adapter_check() {
  if ! oc_find; then
    echo "opencode: missing"
    return 2
  fi
  echo "opencode: $OC_BIN"
  if oc_auth_present; then
    echo "go credentials: present"
  else
    if [ -n "$OC_ACCOUNT_DATA" ]; then
      echo 'go credentials: missing (run: opencode auth login for OpenCode Go with the selected XDG_DATA_HOME)'
    else
      echo 'go credentials: missing (run: opencode auth login)'
    fi
    return 4
  fi
  return 0
}

adapter_resolve() {
  local id
  OC_MODEL=$1 OC_EFFORT=$2
  id=$(catalog_alias_id opencode "$OC_MODEL") || return 2
  if [ -n "$id" ]; then
    OC_MODEL=$id
  else
    case $OC_MODEL in
      */*)
        oc_resolve_error "bad opencode model: $OC_MODEL (give a Go model name without a provider; only $OC_PROVIDER is used)"
        return 2
        ;;
      ''|.*|*[!A-Za-z0-9._-]*) oc_resolve_error "bad opencode model: $OC_MODEL"; return 2 ;;
    esac
  fi
  if ! oc_find; then
    oc_resolve_error "opencode not found (PATH or /opt/homebrew/bin/opencode)"
    return 2
  fi
  oc_lookup_model || return 2
  A_MODEL="$OC_PROVIDER/$OC_MODEL"
  if [ -n "$OC_VARIANT" ]; then
    A_EFFORT_APPLIED=$OC_VARIANT
    A_EFFORT_KIND=known
    A_EFFORT_NOTE="variant $OC_VARIANT"
  else
    A_EFFORT_APPLIED=$(oc_fixed_effort) || return 2
    A_EFFORT_KIND=fixed
    A_EFFORT_NOTE="no variant for $OC_MODEL, ignored"
  fi
}

adapter_quota_precheck() {
  return 0
}

adapter_run() {
  local rdir=$1 session=${2:-} ref="$OC_PROVIDER/$OC_MODEL" args rc=0
  if [ -n "$OC_VARIANT" ]; then ref="$ref#$OC_VARIANT"; fi
  printf '%s\n' "$OC_MODELS" > "$rdir/go-models.json"
  if ! project_rules_file "$REPO" "$rdir/project-rules.md" || ! oc_write_config "$rdir/oc-config" "$rdir/project-rules.md"; then
    printf '%s\n' "cannot write the OpenCode config in $rdir" > "$rdir/stderr.log"
    : > "$rdir/child.out"
    CHILD_RC=2
    return 0
  fi
  args=( run --standalone --format json --archived --title "impl ${rdir#"$STATE_ROOT/"}" -m "$ref" )
  if [ -n "$session" ]; then args+=( --session "$session" ); fi
  oc_child_env "$rdir/oc-config"
  (
    cd "$REPO" || exit 97
    umask "$USER_UMASK"
    exec "${OC_ENV[@]}" "$OC_BIN" "${args[@]}" 3< <(subscription_settings_stream)
  ) < "$rdir/prompt.md" > "$rdir/child.out" 2> "$rdir/stderr.log" || rc=$?
  CHILD_RC=$rc
}

oc_events() { jq -n -R -r "[inputs | fromjson? | objects] | $1" "$2"; }

oc_finished() {
  [ "$(oc_events 'map(select(.type == "step_start" or .type == "step_finish")) | last
    | .type == "step_finish" and .part.reason == "stop"' "$1" 2>/dev/null)" = true ]
}

oc_confirm_models() {
  local rdir=$1 exp_file="$1/session-export.json" models m nongo=0 cost
  if [ -z "$O_SESSION" ]; then
    add_note "WARNING: no session id, so no session to check; no model was confirmed"
    return 0
  fi
  oc_child_env "$rdir/oc-config"
  if ! (cd "$REPO" && exec "${OC_ENV[@]}" "$OC_BIN" session export "$O_SESSION" --standalone 3< <(subscription_settings_stream)) \
         > "$exp_file" 2>> "$rdir/stderr.log" ||
     ! jq -e '.messages | type == "array"' "$exp_file" >/dev/null 2>&1; then
    add_note "WARNING: cannot confirm models (session export failed for $O_SESSION)"
    return 0
  fi
  models=$(jq -r '[ .messages[] | select(.type == "assistant")
    | "\(.model.providerID // "?")/\(.model.id // "?")" ] | unique | .[]' "$exp_file" 2>/dev/null) || models=""
  if [ -z "$models" ]; then
    add_note "WARNING: the session has no assistant messages; no model was used"
    return 0
  fi
  O_MODELS=$(printf '%s\n' "$models" | paste -sd ',' - | sed 's/,/, /g')
  while IFS= read -r m; do
    case $m in "$OC_PROVIDER"/*) ;; *) nongo=1 ;; esac
  done <<< "$models"
  if [ "$nongo" = 1 ]; then
    O_FOREIGN=1
    add_note "ERROR: non-Go model used: $O_MODELS"
  fi
  cost=$(jq -r --slurpfile prices "$rdir/go-models.json" --arg p "$OC_PROVIDER" '
    def r4: . * 10000 | round / 10000;
    ($prices[0] | map({ key: .id, value: .cost }) | from_entries) as $price
    | [ .messages[] | select(.type == "assistant") ]
    | group_by("\(.model.providerID)/\(.model.id)")
    | map({ m: "\(.[0].model.providerID)/\(.[0].model.id)",
            c: (if .[0].model.providerID == $p then $price[.[0].model.id] else null end),
            in: (map(.tokens.input // 0) | add), out: (map(.tokens.output // 0) | add),
            rs: (map(.tokens.reasoning // 0) | add), cr: (map(.tokens.cache.read // 0) | add),
            cw: (map(.tokens.cache.write // 0) | add), rep: (map(.cost // 0) | add) })
    | map(. + { usd: (if .c then (.in * .c.input + (.out + .rs) * .c.output
                                  + .cr * (.c.cache.read // 0) + .cw * (.c.cache.write // 0)) / 1e6
                      else null end) })
    | (map(.rep) | add // 0) as $reported
    | (map(.usd // 0) | add // 0) as $priced
    | (map(.usd != null) | all) as $complete
    | (.[] | "tokens \(.m): in \(.in), cache_read \(.cr), cache_write \(.cw), out \(.out), reasoning \(.rs)"
             + (if .usd then ", est $\(.usd | r4)" else ", est unknown (no price)" end)),
      "reported_cost_usd (by OpenCode): \($reported | r4)",
      "est_go_usage_usd (session so far, Go list prices): \(if $reported > 0 then $reported | r4 elif $complete then $priced | r4 else "unknown" end)",
      "est_go_usage_priced_usd (session so far, Go list prices): \($priced | r4)",
      "est_go_usage_complete: \($reported > 0 or $complete)"' \
    "$exp_file" 2>/dev/null) || cost="WARNING: cost estimate failed"
  add_note "$cost"
}

oc_blocked_notes() {
  local blocked
  # shellcheck disable=SC2016
  blocked=$(jq_redact -n -R -r 'include "redact"; [inputs | fromjson? | objects] | [ .[] | select(.type == "tool_use" and .part.state.status == "error")
    | .part as $p | ($p.state.error // "" | tostring) as $e
    | select($e | test("Permission denied|cannot ask the user for permission"))
    | "blocked: \($p.tool) \(($p.state.input.command // $p.state.input.filePath // "") | tostring | redact | gsub("[\r\n]+"; " ") | .[0:120]): \($e | redact | gsub("[\r\n]+"; " ") | .[0:160])" ]
    | unique | .[]' "$1" 2>/dev/null) || blocked=""
  [ -n "$blocked" ] || return 0
  add_note "$blocked"
  add_note "WARNING: the child hit blocked actions; review them"
}

oc_quota_error() {
  jq -n -R -e --arg re "$OC_QUOTA_PATTERN" '[inputs | fromjson? | objects]
    | any(.[]; .type == "error" and (.error | type) == "object" and .error.name == "APIError"
      and (.error.data.statusCode as $s
        | if ($s | type) == "number" then $s == 429 or $s == 402
          else (.error.data.message // "" | tostring | test($re; "i")) end))' "$1" >/dev/null 2>&1
}

oc_report() {
  # shellcheck disable=SC2016
  oc_events '[ .[] | select(.type == "text") | { m: .part.messageID, t: (.part.text // "") } ] as $t
    | if ($t | length) == 0 then ""
      else ($t | last | .m) as $last
        | ([ $t[] | select(.m == $last) | .t ] | join("\n")) as $r
        | if ($r | test("\\S")) then $r else ([ $t[] | .t ] | join("\n")) end
      end' "$1" 2>/dev/null || true
}

adapter_parse() {
  local rdir=$1 out="$1/child.out" errs events failed=0
  O_MODELS=unconfirmed O_FOREIGN=0 O_INCOMPLETE=0
  stream_scan "$out"
  O_SESSION=$(oc_events 'map(.sessionID // empty | strings) | first // empty' "$out" 2>/dev/null) || O_SESSION=""
  events=$(oc_events 'length' "$out" 2>/dev/null || echo 0)
  errs=$(oc_events '.[] | select(.type == "error") | .error
    | "\(.name // .type // "error"): \(.data.message // .message // tostring)"
      + (if (.data.statusCode | type) == "number" then " (status \(.data.statusCode))" else "" end)' "$out" 2>/dev/null) || errs=""
  if [ "$events" = 0 ] && [ "$STREAM_CUT" = 0 ]; then
    failed=1
    add_note "ERROR: child printed no JSON events ($out)"
  elif [ -z "$errs" ] && ! oc_finished "$out"; then
    failed=1 O_INCOMPLETE=1
    add_note "ERROR: child output is incomplete: the last step did not finish with reason stop ($out)"
  fi
  if [ "$STREAM_BAD" -gt 0 ]; then
    failed=1
    stream_bad_note
  fi
  if [ -n "$errs" ]; then
    failed=1
    add_note "$(printf '%s\n' "$errs" | sed 's/^/child_error: /')"
  fi
  if [ "$CHILD_RC" != 0 ]; then failed=1; fi
  oc_confirm_models "$rdir"
  oc_blocked_notes "$out"
  O_REPORT=$(oc_report "$out")
  if oc_quota_error "$out"; then
    O_STATUS=quota
  elif [ "$failed" = 1 ]; then
    O_STATUS=failed
  else
    O_STATUS=ok
    if [ -z "${O_REPORT//[[:space:]]/}" ]; then add_note "WARNING: the child finished with an empty report"; fi
  fi
}
