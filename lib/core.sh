# shellcheck shell=bash

ADAPTER_DIR="${IMPL_ADAPTER_DIR:-$IMPL_HOME/adapters}"
RULES_FILE="$IMPL_HOME/config/implementer-rules.md"
CHILD_RULES_FILE="$IMPL_HOME/config/impl-child-rules.md"
RANKS_FILE="$IMPL_HOME/config/model-ranks.tsv"
ADAPTER_FUNCS="adapter_check adapter_resolve adapter_quota_precheck adapter_run adapter_parse"
OPTIONAL_ADAPTER_FUNCS="adapter_usage adapter_precheck_reads_quota adapter_bind_subscription"
SUBSCRIPTION_SECRET_KEY="token|secret|password|passwd|apikey|api_key|(^|_)(auth|key)(_|$)"
SWITCH_NOTE_OTHER="Earlier rounds of this task ran on another implementer."
SWITCH_NOTE_SAME="Earlier rounds of this task ran in another session."
SWITCH_NOTE_REST="Check the saved stage patch and the current branch and working tree to see which earlier changes are present."

# shellcheck source=/dev/null
. "$IMPL_HOME/lib/limits.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/lib/routes.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/lib/subscription-routes.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/lib/catalog.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/lib/summary.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/lib/plan.sh"
. "$IMPL_HOME/lib/version.sh"

PICKS=()
PICK_START=0
SAVED_RESUME_PICK=""
EXTRA_ALLOW=()
IMPLEMENTER_ROUTES=""
SUBSCRIPTION_ACCOUNTS=()
PICK_TARGET=""
PICK_ROUTE_INDEX=""
SUBSCRIPTION_ID=""
SUBSCRIPTION_NAME=""
unset SUBSCRIPTION_SETTINGS
SUBSCRIPTION_SETTINGS=""
SUBSCRIPTION_CONTEXT_KEY=""
SUBSCRIPTION_BIND_PROBLEM=""
SUBSCRIPTION_DIRECTORY=""
SUBSCRIPTION_DIRECTORY_KEY=""
BACKEND=""
MODEL=""
EFFORT=""
EFFORT_REQUESTED=""
EFFORT_LIMIT=""
LIMIT_CLAMPED=0
LIMIT_ALLOWS_FIXED=0
LIMIT_UNCHECKED=0
A_MODEL=""
A_EFFORT_NOTE=""
A_EFFORT_APPLIED=""
A_EFFORT_KIND=""
CHILD_RC=0
STAGE_ID=""
SDIR=""
TASK=""
O_SESSION=""
O_STATUS=""
O_PROVIDER_STATUS=""
O_MODELS=""
O_FOREIGN=0
O_INCOMPLETE=0
O_TIMED_OUT=0
O_REPORT=""
O_NOTES=""
O_EXIT_HINT=""
RUN_PROMPT=""
FEEDBACK=""
REF_BACKEND=""
REF_SESSION=""
REF_SUBSCRIPTION_ID=""
REF_SUBSCRIPTION_NAME=""
REF_SUBSCRIPTION_CONTEXT_KEY=""
REF_PICK=""
NEXT_ROUND=1
ROUND=0
RDIR=""
ROUND_RC=0
ROUND_RESUME=""
PICK_READY=0
QUOTA_PICKS=0
CREDENTIAL_PICKS=0
READY_CODE=0
FALLBACK_LINES=""
DISPOSITION=""
ADAPTER_OUT=""
PRECHECK_NOTES=""
PICK_ACCOUNT_NOTES=""
KEPT_STATE=""
LAST_ROUND=0
IMPL_DRY_RUN=0
DRY_JSON=0
PICK_CHECK_RC=0
PICK_CHECK_OUT=""
PICK_PRECHECK_RC=""
PICK_PRECHECK_OUT=""
NO_ROUND_CODE=2
NO_ROUND_STATUS=""
CHILD_PID=""
CHILD_SIGNAL=""
CHILD_STOP_GRACE=5
CODEX_TIMEOUT_GRACE=5

usage() {
  cat <<EOF
Usage:
  impl run <prompt-file> --pick BACKEND[@ACCOUNT]:MODEL:EFFORT [--pick ...] [--repo DIR] [--allow PATTERN]... [--task ID] [--dry-run [--json]]
  impl resume <stage-id> <feedback-file> {--pick BACKEND[@ACCOUNT]:MODEL:EFFORT [--pick ...] | --saved-picks} [--allow PATTERN]... [--repo DIR] [--dry-run [--json]]
  impl changes <stage-id> [--live] [--repo DIR]
  impl workspace <stage-id> show|publish|discard|recover [--repo DIR]
  impl workspace <stage-id> publish|discard --force [--repo DIR]
  impl status [<stage-id>] [--repo DIR] [--json]
  impl logs <stage-id> [--round N] [--follow] [--raw] [--repo DIR]
  impl stages [--repo DIR | --all] [--json]
  impl prune --older-than <N>d [--repo DIR | --all] [--dry-run] [--refs]
  impl check [--repo DIR]
  impl capabilities --json
  impl usage [BACKEND | BACKEND@ACCOUNT]
  impl usage [BACKEND] [--repo DIR [--include-worktrees] | --all] [--since YYYY-MM-DD] [--json]
  impl plan set [--] <title> [<title> ...] | done [--] <id> [<id> ...] | show
  impl mode-text [--hook]
  impl --version

Runs one implementation round in a headless implementer child.
Picks are tried in order. A pick that is not ready or out of quota is skipped;
a round that hits its quota is discarded and the next pick runs a new round.
Only in repos under a root listed in ~/.config/deepseek-impl/roots.
When AI_IMPL_ROUTES_JSON is set, select configured routes in chain order.
Use BACKEND@ACCOUNT for a named subscription or BACKEND when it selects one route.
The route caps and +fixed settings also come from AI_IMPL_ROUTES_JSON.
A named account's pre-launch command runs before its check in a real run, not in check or --dry-run.
A failed pre-launch command makes the pick not ready (exit 2), so the next pick runs.
Otherwise each pick's BACKEND must be in AI_IMPL_CHAIN (comma list).
AI_IMPL_LIMITS (optional BACKEND:EFFORT comma list) caps each backend's effort.
  EFFORT: low | medium | high | xhigh | max (each backend maps it to its nearest variant).
  Add +fixed (opencode:high+fixed) to also run models whose effort cannot be checked.
IMPL_ROUND_TIMEOUT sets the adapter run limit in seconds (default 7200).
--saved-picks reuses the picks from the stage's last run or resume, subject to
  the current chain and effort caps. For a named account, it starts at the
  last live pick when included. Pass --allow again for any extra permissions.
--allow adds a shell command pattern, e.g. "flutter analyze*" or
  "Bash(flutter analyze*)". The built-in denies still win.
State: ~/.local/state/ai-impl/<stage-id>/
--task ID tags the stage with a task of the plan (see impl plan --help).
--dry-run runs the checks and shows which pick would run. It takes no lock and writes nothing.
  A lock held by a live run makes it exit 7 (reason lock_held).
  --json prints the same data as one JSON object.
--repo on resume, changes, workspace and logs must name the stage's repo (else exit 2).
changes shows the saved stage patch. By default, changes and workspace show take no lock.
  The lock-free views print a NOTE when a publish, discard or recover runs on the stage.
  --live locks the allowed repo and compares the current files on paths in the saved
  stage patch to their baselines. It writes a separate changes.live.patch.
workspace shows, publishes or discards a private workspace that a round kept.
  discard keeps the workspace when its changes cannot be saved; --force drops it anyway.
  publish refuses a round that hit its quota; --force publishes it anyway.
  discard works when the repo is gone. publish, show and recover then exit 2.
  recover restores the user's files from round-N/journal when a publish stopped before committing.
  After a publish commits, recover completes the stage records.
  It stops and changes nothing more if a file changed since then (exit 9).
status shows a stage, or the repo's last 10 stages, with the lock and the next command.
  The next command keeps the stage's last picks and --allow patterns.
  It only reads. It never takes the lock.
logs shows each round of a stage: times, status, notes and the last 20 lines of stderr.
  --round N shows one round with its full stderr.
  --follow streams the stderr of a running round until the round ends.
  --raw prints a round's raw stderr and child output. They may hold secrets. It needs --round.
  It only reads. It never takes the lock.
stages lists the repo's stages, or every stage with --all, with size and flags.
prune removes stages not updated in the last N days.
  It keeps running stages, kept workspaces and interrupted rounds.
  It removes a stage whose repo no longer exists, even with a kept workspace, and says so.
  --dry-run only lists them. --refs also deletes leftover refs/ai-impl/* refs.
usage shows each backend's live quota.
  With AI_IMPL_ROUTES_JSON it shows each route's account, labelled with the route.
  It does not run pre-launch commands. Spend totals stay per backend, not per account.
  With --repo, --all, --since or --json it first adds up the spend of past rounds.
  --since takes a local date. The default is 7 days ago.
  Each money total keeps its billing basis. Totals of different bases are never added.
  It only reads. It never takes the lock.
check prints the repo, chain, tools, python:, state: and volume: lines, then each route.
  It exits 2 for a repo or tool problem or a chain entry with no adapter.
  Else 4 if a route lacks credentials, 2 if a route is not ready, 0 when all are ready.
plan records the approved plan's stages in AI_PLAN_FILE for the app.

Exit codes: 0 ok, 1 internal error (read stderr), 2 usage/tooling, 3 repo not allowed, 4 credentials missing,
            5 child failed, 6 model not the requested backend's, 7 lock held,
            8 backend not in this session's chain, 9 every pick hit its quota
            or a private workspace could not be finalized safely,
            129/130/143 stopped by HUP, INT (Ctrl-C) or TERM.
            With no usable pick: 9 only if every pick hit quota, else 4 if one lacks credentials, else 2.
Reasons include interrupted (a signal stopped the round; its workspace is kept)
  and workspace_setup_failed (impl could not make the private copy; the round never ran, exit 2).
Stage final_status is ok only when the last round was published.
  kept: the workspace is kept (reason workspace_kept, exit 9).
  discarded: impl workspace discard dropped the round (reason workspace_discarded).
  The stage summary.json has published: true or false.
EOF
}

valid_backend() {
  case $1 in ''|[!a-z0-9]*|*[!a-z0-9_-]*) return 1 ;; esac
  return 0
}

load_implementer_routes() {
  local entries entry chain
  [ "${AI_COORDINATOR:-}" != claude ] || die 2 "Claude coordinator is unavailable in this release"
  if [ -z "${AI_IMPL_ROUTES_JSON+x}" ]; then
    chain=$(printf '%s' "${AI_IMPL_CHAIN:-}" | tr -d '[:space:]')
    case ",$chain," in
      *,claude,*|*,claude@*) die 2 "Claude implementer is unavailable in this release" ;;
    esac
  fi
  [ -n "${AI_IMPL_ROUTES_JSON+x}" ] || return 0
  # Named attempts keep the private snapshot in shell variables. Neither
  # traces nor automatic export may expose it to child processes.
  set +ax
  export -n SUBSCRIPTION_SETTINGS SUBSCRIPTION_ACCOUNTS O_NOTES O_REPORT O_MODELS O_SESSION A_EFFORT_NOTE
  need_jq
  IMPLEMENTER_ROUTES=$(subscription_routes_validate "$AI_IMPL_ROUTES_JSON") || return 2
  entries=$(route_limits "$IMPLEMENTER_ROUTES") || return 2
  while IFS= read -r entry; do
    [ -z "$entry" ] || LIMITS_ENTRIES+=("$entry")
  done <<< "$entries"
}

reject_named_target_without_routes() {
  case $1 in *@*) die 8 "named $2 requires an account-aware session chain" ;; esac
}

parse_pick_syntax() {
  local pick=$1 target m e
  IFS=: read -r target m e <<< "$pick"
  PICK_TARGET=$target PICK_ROUTE_INDEX="" SUBSCRIPTION_ID="" SUBSCRIPTION_NAME=""
  SUBSCRIPTION_SETTINGS="" SUBSCRIPTION_CONTEXT_KEY="" SUBSCRIPTION_BIND_PROBLEM=""
  if [ -n "$IMPLEMENTER_ROUTES" ]; then
    case $pick in *$'\n'*|*$'\r'*) die 2 "bad --pick target (use BACKEND[@ACCOUNT]:MODEL:EFFORT)" ;; esac
    subscription_route_parse "$target" || die 2 "bad --pick target (use BACKEND[@ACCOUNT]:MODEL:EFFORT)"
    BACKEND=$ROUTE_BACKEND
  else
    reject_named_target_without_routes "$target" --pick
    [ "$target" != claude ] || die 2 "Claude implementer is unavailable in this release"
    valid_backend "$target" || die 2 "bad --pick backend in $pick (use BACKEND:MODEL:EFFORT)"
    BACKEND=$target
  fi
  [ -n "$m" ] || die 2 "bad --pick model in $pick (use BACKEND[@ACCOUNT]:MODEL:EFFORT)"
  case $e in
    low|medium|high|xhigh|max) ;;
    *) die 2 "bad --pick effort in $pick (use low, medium, high, xhigh or max)" ;;
  esac
  MODEL=$m EFFORT=$e
}

parse_pick() {
  parse_pick_syntax "$1"
  [ -n "$IMPLEMENTER_ROUTES" ] || return 0
  select_route_target
}

select_route_target() {
  local route
  route=$(select_implementer_route "$BACKEND" "$ROUTE_SUBSCRIPTION_ID") || die 2 "cannot resolve implementer route"
  case $route in
    missing) die 8 "route $PICK_TARGET is not in this session's chain" ;;
    ambiguous) die 8 "route $PICK_TARGET matches multiple subscriptions (use BACKEND@ACCOUNT)" ;;
    *) IFS=' ' read -r PICK_ROUTE_INDEX SUBSCRIPTION_ID <<< "$route" ;;
  esac
  PICK_TARGET="$BACKEND${SUBSCRIPTION_ID:+@$SUBSCRIPTION_ID}"
}

pick_account_snapshot() {
  [ -n "$SUBSCRIPTION_ID" ] || return 0
  if [ -n "$PICK_ROUTE_INDEX" ]; then
    SUBSCRIPTION_SETTINGS=${SUBSCRIPTION_ACCOUNTS[$PICK_ROUTE_INDEX]:-}
  fi
  if [ -z "$SUBSCRIPTION_SETTINGS" ]; then
    SUBSCRIPTION_SETTINGS=$(subscription_route_account_settings "$BACKEND" "$SUBSCRIPTION_ID") || return 2
    if [ -n "$PICK_ROUTE_INDEX" ]; then
      SUBSCRIPTION_ACCOUNTS[$PICK_ROUTE_INDEX]=$SUBSCRIPTION_SETTINGS
    fi
  fi
  SUBSCRIPTION_NAME=$(jq -r '.name' <<< "$SUBSCRIPTION_SETTINGS")
}

load_pick_account() {
  local model_catalog
  [ -n "$SUBSCRIPTION_ID" ] || return 0
  pick_account_snapshot || die 2 "cannot select subscription for $PICK_TARGET"
  if jq -e '.models == null' <<< "$SUBSCRIPTION_SETTINGS" >/dev/null; then return 0; fi
  # shellcheck disable=SC2016
  model_catalog=$(catalog_value '.implementers[$backend].models // {}' --arg backend "$BACKEND") ||
    die 2 "cannot read model catalog for $PICK_TARGET"
  # shellcheck disable=SC2016
  jq -e --arg model "$MODEL" --argjson catalog "$model_catalog" '
    def catalog_id: $catalog[.].id // .;
    ($model | catalog_id) as $requested | any(.models[]; catalog_id == $requested)
  ' <<< "$SUBSCRIPTION_SETTINGS" >/dev/null || die 8 "model $MODEL is not allowed for $PICK_TARGET"
}

check_picks() {
  local i j previous=-1
  [ "${#PICKS[@]}" -gt 0 ] || die 2 "--pick BACKEND[@ACCOUNT]:MODEL:EFFORT is required"
  if [ -z "$IMPLEMENTER_ROUTES" ]; then
    local pick
    for pick in "${PICKS[@]}"; do parse_pick "$pick"; done
    for pick in "${PICKS[@]}"; do
      check_pick_allowed "${pick%%:*}"
    done
  else
    for ((i = 0; i < PICK_START; i++)); do parse_pick_syntax "${PICKS[$i]}"; done
    for ((i = PICK_START; i < ${#PICKS[@]}; i++)); do
      parse_pick "${PICKS[$i]}"
      [ "$PICK_ROUTE_INDEX" -ge "$previous" ] || die 8 "--pick routes must follow the configured chain order"
      previous=$PICK_ROUTE_INDEX
      load_pick_account
      PICKS[$i]="$PICK_TARGET:$MODEL:$EFFORT"
      for ((j = PICK_START; j < i; j++)); do
        [ "${PICKS[$j]}" != "${PICKS[$i]}" ] || die 8 "duplicate --pick for $PICK_TARGET"
      done
    done
  fi
  parse_pick "${PICKS[$PICK_START]}"
}

add_allow() {
  local r=$1
  case $r in
    'Bash('*')') r=${r#"Bash("}; r=${r%")"} ;;
  esac
  case $r in
    *'('*|*')'*|*$'\r'*|*$'\n'*) die 2 "--allow takes a shell command pattern like \"flutter analyze*\" or \"Bash(flutter analyze*)\": $1" ;;
  esac
  [ -n "$r" ] || die 2 "--allow needs a value"
  EXTRA_ALLOW+=("$r")
}

adapter_file() { printf '%s/%s.sh\n' "$ADAPTER_DIR" "$1"; }

load_adapter() {
  local file f
  [ "$1" != claude ] || die 2 "Claude implementer is unavailable in this release"
  file=$(adapter_file "$1")
  [ -f "$file" ] || die 2 "no adapter for backend $1 ($file)"
  for f in $ADAPTER_FUNCS $OPTIONAL_ADAPTER_FUNCS; do unset -f "$f"; done
  # shellcheck source=/dev/null
  . "$file"
  for f in $ADAPTER_FUNCS; do
    declare -F "$f" >/dev/null || die 2 "adapter $file does not define $f"
  done
}

ready_code() {
  case $1 in 4) echo 4 ;; *) echo 2 ;; esac
}

bind_pick_account() {
  local rc=0 problem=""
  # Runs in the current shell after load_adapter. The hook sets adapter-local
  # context and must be safe to call in check and dry-run.
  if ! declare -F adapter_bind_subscription >/dev/null; then
    printf '%s: adapter does not support named subscriptions\n' "$PICK_TARGET"
    return 2
  fi
  SUBSCRIPTION_DIRECTORY="" SUBSCRIPTION_DIRECTORY_KEY=""
  adapter_bind_subscription "$SUBSCRIPTION_ID" >/dev/null 2>&1 || rc=$?
  if [ "$rc" = 0 ]; then
    if [ -z "$SUBSCRIPTION_CONTEXT_KEY" ] || valid_subscription_context "$SUBSCRIPTION_CONTEXT_KEY"; then return 0; fi
    SUBSCRIPTION_CONTEXT_KEY="" SUBSCRIPTION_BIND_PROBLEM=invalid_profile rc=2
  fi
  case $SUBSCRIPTION_BIND_PROBLEM in
    native_profile_required)
      case $BACKEND in
        codex) problem="set CODEX_HOME on this subscription and sign in with codex login using that directory" ;;
        opencode) problem="set XDG_DATA_HOME on this subscription and sign in to Go using that directory" ;;
        *) problem="configure a separate native CLI profile for this subscription" ;;
      esac ;;
    keychain_required) problem="set a Keychain service for this subscription" ;;
    opencode_native_auth_required)
      problem="sign in to the selected Go profile with the OpenCode CLI and remove OPENCODE_API_KEY from this subscription" ;;
    unsupported_account)
      if [ "$BACKEND" = agy ]; then problem="Antigravity uses its current local login. Select the agy subscription."
      else problem="this account configuration is unsupported by the adapter"; fi ;;
    invalid_profile) problem="the configured subscription profile is invalid" ;;
    *) if [ "$rc" = 4 ]; then problem="subscription credentials missing"; else problem="cannot bind subscription"; fi ;;
  esac
  printf '%s: %s\n' "$PICK_TARGET" "$problem"
  return "$(ready_code "$rc")"
}

bind_route_adapter() {
  if ! has_adapter "$BACKEND"; then
    printf '%s: no adapter\n' "$PICK_TARGET"
    return 2
  fi
  load_adapter "$BACKEND"
  if [ -n "$SUBSCRIPTION_ID" ]; then bind_pick_account; fi
}

check_pick_adapter() {
  if [ -n "$SUBSCRIPTION_ID" ]; then
    bind_route_adapter || return "$?"
    subscription_account_prepare "$BACKEND" "${1:-check}" || return 2
  fi
  adapter_check
}

add_fallback() { FALLBACK_LINES="$FALLBACK_LINES$1"$'\n'; }

add_fallback_detail() {
  [ -n "$1" ] || return 0
  add_fallback "$(printf '%s\n' "$1" | sed 's/^/  /')"
}

capture_adapter() {
  local rc=0
  ADAPTER_TMP=$(mktemp "${TMPDIR:-/tmp}/impl-adapter.XXXXXX") || die 2 "cannot create a temp file"
  "$@" > "$ADAPTER_TMP" 2>&1 || rc=$?
  ADAPTER_OUT=$(redact_subscription_text < "$ADAPTER_TMP")
  rm -f "$ADAPTER_TMP"
  ADAPTER_TMP=""
  return "$rc"
}

redact_subscription_text() {
  if [ -z "$SUBSCRIPTION_SETTINGS" ]; then cat; return; fi
  # Pass the snapshot through a descriptor so jq sees only a file path in its
  # argument vector. Match literal and JSON-escaped provider diagnostics.
  # shellcheck disable=SC2016
  jq -Rsrj --slurpfile snapshot /dev/fd/3 --arg key "$SUBSCRIPTION_SECRET_KEY" '
    ([$snapshot[0].env | to_entries[] | select(.value != "" and
      ((.key | test($key; "i")) or (.value | length >= 8)))
      | .value | ., (tojson | .[1:-1])]
      | unique | sort_by(-length)) as $values
    | reduce $values[] as $value (.; split($value) | join("[redacted]"))
  ' 3< <(printf '%s\n' "$SUBSCRIPTION_SETTINGS") 2>/dev/null ||
    printf '%s\n' 'Subscription diagnostics could not be redacted.'
}

redacted_subscription_value() {
  if [ -z "$SUBSCRIPTION_SETTINGS" ]; then printf '%s' "$1"
  else printf '%s' "$1" | redact_subscription_text; fi
}

rank_id() { printf '%s\n' "${1##*/}"; }

rank_lookup() {
  [ -f "$RANKS_FILE" ] || return 1
  awk -F '\t' -v id="$1" '$1 == id && $2 ~ /^[0-9]+$/ { print $2; found = 1; exit } END { exit !found }' "$RANKS_FILE"
}

model_score() {
  local id
  id=$(rank_id "$1")
  [ -n "$id" ] || return 1
  rank_lookup "$id" && return 0
  case $id in
    claude-*-low|claude-*-medium|claude-*-high|claude-*-xhigh|claude-*-max) rank_lookup "${id%-*}" ;;
    *) return 1 ;;
  esac
}

pick_score() {
  local score eff=${A_EFFORT_APPLIED:-$EFFORT}
  if score=$(rank_lookup "$(rank_id "$A_MODEL")-$eff"); then
    printf '%s\n' "$score"
  elif score=$(model_score "$A_MODEL"); then
    printf '%s\n' "$score"
  else
    printf '%s\n' unranked
  fi
}

skip_pick() {
  READY_CODE=$(worse_code "$READY_CODE" "$(ready_code "$2")")
  if [ "$3" = credentials_missing ]; then CREDENTIAL_PICKS=$((CREDENTIAL_PICKS + 1)); fi
  add_fallback "fallback: $PICK_TARGET $1 (exit $2) -> next"
  add_skip "$BACKEND" "$MODEL" "$3"
}

not_ready_reason() {
  if [ "$1" = 4 ]; then echo credentials_missing; else echo not_ready; fi
}

settle_effort_kind() {
  case $A_EFFORT_KIND in known|fixed) ;; *) A_EFFORT_KIND=unknown ;; esac
  if [ "$A_EFFORT_KIND" = unknown ] || ! effort_rank "$A_EFFORT_APPLIED" >/dev/null; then
    A_EFFORT_APPLIED=""
    if [ "$A_EFFORT_KIND" = known ]; then A_EFFORT_KIND=unknown; fi
  fi
}

skip_unverified_effort() {
  if [ "$A_EFFORT_KIND" = fixed ] && [ -n "$A_EFFORT_APPLIED" ]; then
    [ "$(effort_rank "$A_EFFORT_APPLIED")" -gt "$(effort_rank "$EFFORT_LIMIT")" ] || return 1
    warn "backend $PICK_TARGET ($A_MODEL) runs fixed effort $A_EFFORT_APPLIED, above limit $EFFORT_LIMIT"
    add_fallback "fallback: $PICK_TARGET $A_MODEL runs fixed effort $A_EFFORT_APPLIED, above limit $EFFORT_LIMIT -> next"
    add_skip "$BACKEND" "$MODEL" no_variant_within_limit
    return 0
  fi
  if [ "$LIMIT_ALLOWS_FIXED" = 1 ]; then
    LIMIT_UNCHECKED=1
    return 1
  fi
  warn "backend $PICK_TARGET ($A_MODEL) effort cannot be checked against limit $EFFORT_LIMIT"
  add_fallback "fallback: $PICK_TARGET $A_MODEL effort cannot be checked against limit $EFFORT_LIMIT -> next"
  add_skip "$BACKEND" "$MODEL" effort_unverifiable
}

prepare_pick() {
  local rc=0 limit_rank="" step=run
  PICK_READY=0
  PRECHECK_NOTES="" PICK_ACCOUNT_NOTES=""
  PICK_PRECHECK_RC="" PICK_PRECHECK_OUT=""
  if [ -n "$SUBSCRIPTION_ID" ]; then
    pick_account_snapshot || die 2 "cannot read subscription for $PICK_TARGET"
  else
    load_adapter "$BACKEND"
  fi
  A_MODEL="" A_EFFORT_NOTE="" A_EFFORT_APPLIED="" A_EFFORT_KIND=""
  EFFORT_REQUESTED=$EFFORT
  EFFORT_LIMIT=$(limit_for "$PICK_TARGET")
  LIMIT_CLAMPED=0
  LIMIT_UNCHECKED=0
  LIMIT_ALLOWS_FIXED=0
  if limit_allows_fixed "$PICK_TARGET"; then LIMIT_ALLOWS_FIXED=1; fi
  if [ "$IMPL_DRY_RUN" = 1 ]; then step=check; fi
  capture_adapter check_pick_adapter "$step" || rc=$?
  PICK_CHECK_RC=$rc PICK_CHECK_OUT=$ADAPTER_OUT
  if [ "$rc" != 0 ]; then
    printf '%s\n' "$ADAPTER_OUT" | redact_text >&2
    warn "backend $PICK_TARGET is not ready (exit $rc)"
    skip_pick "not ready" "$rc" "$(not_ready_reason "$rc")"
    return 0
  fi
  PICK_ACCOUNT_NOTES=$(grep '^account env: ' <<< "$ADAPTER_OUT" || true)
  if [ -n "$EFFORT_LIMIT" ]; then
    limit_rank=$(effort_rank "$EFFORT_LIMIT")
    if [ "$(effort_rank "$EFFORT")" -gt "$limit_rank" ]; then
      EFFORT=$EFFORT_LIMIT
      LIMIT_CLAMPED=1
    fi
  fi
  while :; do
    A_MODEL="" A_EFFORT_NOTE="" A_EFFORT_APPLIED="" A_EFFORT_KIND=""
    rc=0
    if [ -n "$SUBSCRIPTION_ID" ]; then
      capture_adapter adapter_resolve "$MODEL" "$EFFORT" || rc=$?
      if [ -n "$ADAPTER_OUT" ]; then printf '%s\n' "$ADAPTER_OUT" >&2; fi
    else
      adapter_resolve "$MODEL" "$EFFORT" || rc=$?
    fi
    if [ "$rc" = 0 ] && [ -z "$A_MODEL" ]; then
      warn "adapter $BACKEND resolved no model for $MODEL"
      rc=2
    fi
    if [ "$rc" != 0 ]; then
      warn "backend $PICK_TARGET could not resolve $MODEL (exit $rc)"
      skip_pick "resolve failed" "$rc" resolve_failed
      return 0
    fi
    settle_effort_kind
    [ -n "$EFFORT_LIMIT" ] || break
    if [ "$A_EFFORT_KIND" != known ]; then
      if skip_unverified_effort; then return 0; fi
      break
    fi
    [ "$(effort_rank "$A_EFFORT_APPLIED")" -gt "$limit_rank" ] || break
    if [ "$EFFORT" = low ]; then
      warn "backend $PICK_TARGET ($A_MODEL) has no variant within limit $EFFORT_LIMIT"
      add_fallback "fallback: $PICK_TARGET $A_MODEL has no variant within limit $EFFORT_LIMIT -> next"
      add_skip "$BACKEND" "$MODEL" no_variant_within_limit
      return 0
    fi
    EFFORT=$(effort_lower "$EFFORT")
    LIMIT_CLAMPED=1
  done
  rc=0
  capture_adapter adapter_quota_precheck || rc=$?
  PICK_PRECHECK_RC=$rc PICK_PRECHECK_OUT=$ADAPTER_OUT
  if [ -n "$ADAPTER_OUT" ]; then printf '%s\n' "$ADAPTER_OUT" | redact_text >&2; fi
  case $rc in
    0)
      PICK_READY=1
      PRECHECK_NOTES=$ADAPTER_OUT
      ;;
    9)
      warn "backend $PICK_TARGET has no quota left"
      QUOTA_PICKS=$((QUOTA_PICKS + 1))
      add_fallback "fallback: $PICK_TARGET precheck quota -> next"
      add_fallback_detail "$ADAPTER_OUT"
      add_skip "$BACKEND" "$MODEL" precheck_quota "$ADAPTER_OUT"
      ;;
    *) skip_pick "precheck failed" "$rc" precheck_failed ;;
  esac
}

new_stage() {
  local id
  private_dir "$STATE_ROOT" || die 2 "cannot create $STATE_ROOT"
  STATE_ROOT=$(cd "$STATE_ROOT" && pwd -P)
  for _ in 1 2 3 4 5; do
    id="st-$(date +%Y%m%dT%H%M%S)-$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
    if mkdir -m 700 "$STATE_ROOT/$id" 2>/dev/null; then
      STAGE_ID=$id SDIR="$STATE_ROOT/$id"
      return 0
    fi
    sleep 1
  done
  die 2 "cannot create a stage dir under $STATE_ROOT"
}

record_stage_args() {
  local name=$1 tmp
  shift
  tmp=$(mktemp "$SDIR/.$name.XXXXXX") || return 1
  if { [ "$#" -eq 0 ] || printf '%s\n' "$@"; } >"$tmp" && mv "$tmp" "$SDIR/$name"; then
    return 0
  fi
  rm -f "$tmp"
  return 1
}

record_picks() {
  record_stage_args picks "${PICKS[@]}" || warn "cannot record the picks in $SDIR/picks"
  record_stage_args allow ${EXTRA_ALLOW[@]+"${EXTRA_ALLOW[@]}"} || warn "cannot record the --allow patterns in $SDIR/allow"
}

ensure_stage() {
  local common_dir
  [ -z "$SDIR" ] || return 0
  new_stage
  set_lock_stage "$STAGE_ID"
  printf '%s\n' "$REPO" > "$SDIR/repo"
  if common_dir=$(git_common_dir "$REPO"); then
    record_stage_args repo-common-dir "$common_dir" || warn "cannot record the Git common directory in $SDIR/repo-common-dir"
  fi
  [ -z "$TASK" ] || printf '%s\n' "$TASK" > "$SDIR/task"
  record_picks
  : > "$SDIR/isolated"
  : > "$SDIR/changes.patch"
}

switch_prompt() {
  local first="$SDIR/round-1/prompt.md"
  cat "$first"
  if [ -n "$(tail -c 1 "$first")" ]; then echo; fi
  if [ -n "$REF_BACKEND" ]; then printf '\n## Previous rounds\n%s %s\n' "$(switch_note)" "$SWITCH_NOTE_REST"; fi
  printf '\n## Feedback\n'
  cat "$FEEDBACK"
}

switch_note() {
  if [ "$BACKEND" = "$REF_BACKEND" ] && [ "$SUBSCRIPTION_ID" = "$REF_SUBSCRIPTION_ID" ]; then
    echo "$SWITCH_NOTE_SAME"
  else
    echo "$SWITCH_NOTE_OTHER"
  fi
}

resumes_session() {
  [ -n "$REF_SESSION" ] && [ "$BACKEND" = "$REF_BACKEND" ] && [ "$SUBSCRIPTION_ID" = "$REF_SUBSCRIPTION_ID" ] || return 1
  [ -z "$SAVED_RESUME_PICK" ] || [ "$PICK_TARGET:$MODEL:$EFFORT_REQUESTED" = "$SAVED_RESUME_PICK" ] || return 1
  [ -z "$SUBSCRIPTION_ID" ] ||
    { [ -n "$SUBSCRIPTION_CONTEXT_KEY" ] && [ "$SUBSCRIPTION_CONTEXT_KEY" = "$REF_SUBSCRIPTION_CONTEXT_KEY" ]; }
}

write_round_prompt() {
  ROUND_RESUME=""
  if [ -z "$FEEDBACK" ]; then
    cp "$RUN_PROMPT" "$RDIR/prompt.md"
  elif resumes_session; then
    ROUND_RESUME=$REF_SESSION
    cp "$FEEDBACK" "$RDIR/prompt.md"
  else
    switch_prompt > "$RDIR/prompt.md"
  fi
}

prepare_round() {
  mkdir "$RDIR" || die 2 "cannot create $RDIR"
  write_round_subscription "$RDIR" || die 2 "cannot record subscription for round $ROUND"
  printf '%s\n' "$BACKEND" > "$RDIR/backend"
  printf '%s\n' "$A_MODEL" > "$RDIR/model"
  printf '%s\n' "$EFFORT" > "$RDIR/effort"
  write_round_prompt
  printf '%s\n' "$ROUND_RESUME" > "$RDIR/resume"
  workspace seed > "$RDIR/seed.notes" 2> "$RDIR/seed.log" || seed_failed
  checkout_guard_state > "$RDIR/git-guard.before"
}

seed_failed() {
  local line
  cat "$RDIR/seed.log" >&2
  warn "could not prepare the private workspace for round $ROUND; state: $SDIR"
  reset_outcome
  O_STATUS=failed O_PROVIDER_STATUS=failed O_MODELS=unconfirmed CHILD_RC="" ROUND_RC=2
  summary_round_times "" ""
  add_notes_from "$RDIR/seed.notes"
  while IFS= read -r line; do
    if [ -n "$line" ]; then add_note "ERROR: could not prepare the private workspace: $line"; fi
  done < "$RDIR/seed.log"
  printf 'not_started\n' > "$RDIR/outcome"
  printf '%s\n' "$ROUND_RC" > "$RDIR/exit-code"
  write_round_summary "$RDIR" workspace_setup_failed || summary_write_warn "$RDIR"
  write_stage_summary "$O_STATUS" "$ROUND_RC" workspace_setup_failed || summary_write_warn "$SDIR"
  print_summary "$RDIR" "$ROUND" workspace_setup_failed
  exit "$ROUND_RC"
}

workspace() { ( umask "$USER_UMASK" && exec python3 -I -B "$IMPL_HOME/lib/round_workspace.py" "$1" "$REPO" "$RDIR" "${@:2}" ); }

checkout_guard_state() {
  local REPO="$SDIR/checkout"
  if [ ! -d "$REPO/.git" ] || [ -L "$REPO/.git" ]; then
    printf '.git\tchanged\n'
  else
    git_guard_state "$REPO"
  fi
}

validate_round_timeout() {
  local seconds=${IMPL_ROUND_TIMEOUT-7200} error='IMPL_ROUND_TIMEOUT must be a whole number of seconds from 1 through 2147483647'
  case $seconds in ''|*[!0-9]*) die 2 "$error" ;; esac
  seconds=${seconds#"${seconds%%[!0]*}"}
  [ -n "$seconds" ] && [ "${#seconds}" -le 10 ] && [ "$seconds" -le 2147483647 ] || die 2 "$error"
  export IMPL_ROUND_TIMEOUT=$seconds
}

adapter_child() {
  local watcher timeout=$IMPL_ROUND_TIMEOUT
  if [ "$BACKEND" = codex ]; then timeout=$((timeout + CODEX_TIMEOUT_GRACE)); fi
  python3 -I "$IMPL_HOME/lib/round_watchdog.py" "$$" "$timeout" "$CHILD_STOP_GRACE" "$RDIR/adapter.timed-out" < /dev/null &
  watcher=$!
  adapter_run "$RDIR" "$ROUND_RESUME"
  kill "$watcher" 2>/dev/null || true
  wait "$watcher" 2>/dev/null || true
  printf '%s\n%s\n' "$CHILD_RC" "$O_EXIT_HINT" > "$RDIR/adapter.result"
}

on_child_signal() {
  CHILD_SIGNAL=$1
  if [ -n "$CHILD_PID" ]; then kill -TERM -- "-$CHILD_PID" 2>/dev/null || true; fi
}

child_group_alive() { kill -0 -- "-$1" 2>/dev/null; }

wait_child_group() {
  local pid=$1 tries=0
  while child_group_alive "$pid" && [ "$tries" -lt "$((CHILD_STOP_GRACE * 10))" ]; do
    sleep 0.1
    tries=$((tries + 1))
  done
  if child_group_alive "$pid"; then kill -KILL -- "-$pid" 2>/dev/null || true; fi
}

stop_child_group() {
  kill -TERM -- "-$1" 2>/dev/null || true
  wait_child_group "$1"
}

load_adapter_result() {
  local rc=$1 child_rc="" hint=""
  if [ ! -f "$RDIR/adapter.result" ]; then
    if [ "$rc" = 0 ]; then
      if [ -f "$RDIR/adapter.timed-out" ]; then rc=124; else rc=2; fi
    fi
    CHILD_RC=$rc
    return 0
  fi
  { IFS= read -r child_rc || true; IFS= read -r hint || true; } < "$RDIR/adapter.result"
  case $child_rc in ''|*[!0-9]*) child_rc=2 ;; esac
  case $hint in *[!0-9]*) hint="" ;; esac
  CHILD_RC=$child_rc O_EXIT_HINT=$hint
}

interrupt_round() {
  ROUND_RC=$1
  trap '' PIPE
  reset_outcome
  O_STATUS=failed O_PROVIDER_STATUS=failed O_MODELS=unconfirmed CHILD_RC=""
  add_note "WARNING: round $ROUND was stopped by a signal before the child finished (exit $ROUND_RC)"
  kept_workspace_help
  printf 'interrupted\n' > "$RDIR/outcome"
  printf '%s\n' "$ROUND_RC" > "$RDIR/exit-code"
  close_round interrupted || true
  write_stage_summary "$O_STATUS" "$ROUND_RC" interrupted || summary_write_warn "$SDIR"
  print_summary "$RDIR" "$ROUND" interrupted 2>/dev/null || true
  exit "$ROUND_RC"
}

run_adapter_child() {
  local pid rc=0 group_waited=0
  rm -f "$RDIR/adapter.result" "$RDIR/adapter.timed-out"
  CHILD_SIGNAL="" CHILD_PID=""
  trap 'on_child_signal 143' TERM
  trap 'on_child_signal 130' INT
  trap 'on_child_signal 129' HUP
  set -m
  adapter_child < /dev/null &
  pid=$!
  set +m
  CHILD_PID=$pid
  if [ -z "$CHILD_SIGNAL" ]; then
    wait "$pid" 2>/dev/null || rc=$?
  else
    on_child_signal "$CHILD_SIGNAL"
  fi
  if [ -f "$RDIR/adapter.timed-out" ]; then
    wait_child_group "$pid"
    group_waited=1
  fi
  if [ -z "$CHILD_SIGNAL" ]; then restore_signal_traps; fi
  if [ -n "$CHILD_SIGNAL" ]; then
    if [ "$group_waited" = 0 ]; then stop_child_group "$pid"; fi
    wait "$pid" 2>/dev/null || true
    interrupt_round "$CHILD_SIGNAL"
  fi
  CHILD_PID=""
  load_adapter_result "$rc"
}

restore_signal_traps() {
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap - HUP
}

run_child() {
  local REPO="$SDIR/checkout" PWD_BEFORE=$PWD
  cd "$REPO" || die 2 "cannot enter the private checkout $REPO"
  run_adapter_child
  checkout_guard_state > "$RDIR/git-guard.after"
  guard_changes "$RDIR/git-guard.before" "$RDIR/git-guard.after" > "$RDIR/git-config.changed"
  reset_outcome
  if [ -f "$RDIR/adapter.timed-out" ] || [ ! -f "$RDIR/adapter.result" ]; then
    [ -f "$RDIR/child.out" ] || : > "$RDIR/child.out"
    [ -f "$RDIR/stderr.log" ] || : > "$RDIR/stderr.log"
  fi
  adapter_parse "$RDIR"
  if [ "$O_TIMED_OUT" = 1 ] || [ -f "$RDIR/adapter.timed-out" ]; then
    O_TIMED_OUT=1 O_INCOMPLETE=1 O_STATUS=failed O_EXIT_HINT=""
    add_note "ERROR: timed out after $IMPL_ROUND_TIMEOUT seconds"
  elif [ ! -f "$RDIR/adapter.result" ]; then
    O_INCOMPLETE=1 O_STATUS=failed O_EXIT_HINT=""
    add_note "ERROR: the adapter stopped without a result (exit $CHILD_RC)"
  fi
  cd "$PWD_BEFORE" || die 2 "cannot return to $PWD_BEFORE"
}

guard_named_session_output() {
  [ -n "$SUBSCRIPTION_ID" ] || return 0
  [ -n "$O_SESSION" ] || return 0
  # The ID remains fresh if a provider ever reflects a configured credential.
  # Short flags and values unrelated to credentials cannot invalidate an ID.
  # shellcheck disable=SC2016
  if jq -Rse --slurpfile snapshot /dev/fd/3 --arg key "$SUBSCRIPTION_SECRET_KEY" '
    . as $session | any($snapshot[0].env | to_entries[];
      (.key | test($key; "i")) and (.value | length >= 8) and (.value as $value | $session | contains($value)))
  ' 3< <(printf '%s\n' "$SUBSCRIPTION_SETTINGS") <<< "$O_SESSION" >/dev/null 2>&1; then
    O_SESSION=""
    add_note "WARNING: ignoring session id containing a subscription value"
  fi
}

round_tampered() { [ -s "$1/git-config.changed" ]; }

add_notes_from() {
  local line
  [ -f "$1" ] || return 0
  while IFS= read -r line; do add_note "$line"; done < "$1"
}

settle_round_checks() {
  local path
  add_notes_from "$RDIR/seed.notes"
  if round_tampered "$RDIR"; then
    while IFS= read -r path; do
      add_note "WARNING: the child changed git config in its private checkout: $path (not published)"
    done < "$RDIR/git-config.changed"
  fi
}

add_limit_note() {
  if [ "$LIMIT_UNCHECKED" = 1 ]; then add_note "effort: not checked against limit $EFFORT_LIMIT (fixed effort allowed)"; fi
}

add_precheck_notes() {
  local line
  while IFS= read -r line; do
    if [ -n "$line" ]; then add_note "WARNING: $line"; fi
  done <<< "$PICK_ACCOUNT_NOTES"$'\n'"$PRECHECK_NOTES"
}

reset_outcome() {
  O_SESSION="" O_STATUS="" O_PROVIDER_STATUS="" O_MODELS="" O_FOREIGN=0 O_INCOMPLETE=0 O_TIMED_OUT=0 O_REPORT="" O_NOTES=""
}

settle_outcome() {
  local resumed=$1
  if [ -n "$O_SESSION" ] && ! valid_id "$O_SESSION"; then
    O_NOTES=$(printf '%s\n%s' "$O_NOTES" "WARNING: ignoring odd session id from child")
    O_SESSION=""
  fi
  case $O_STATUS in ok|failed|quota) ;; *) O_STATUS=failed ;; esac
  O_PROVIDER_STATUS=$O_STATUS
  if [ "$CHILD_RC" != 0 ] && [ "$O_STATUS" = ok ]; then O_STATUS=failed; fi
  if [ -n "$resumed" ] && [ -n "$O_SESSION" ] && [ "$O_SESSION" != "$resumed" ]; then
    O_NOTES=$(printf '%s\n%s' "$O_NOTES" "ERROR: child ran in session $O_SESSION, not $resumed; the resume did not continue the session")
    if [ "$O_STATUS" = ok ]; then O_STATUS=failed; fi
  fi
  [ "$O_FOREIGN" = 1 ] || O_FOREIGN=0
  if [ "$O_FOREIGN" = 1 ]; then O_STATUS=foreign; fi
  [ -n "$O_MODELS" ] || O_MODELS=unconfirmed
  settle_round_checks
}

effort_text() {
  local base=$EFFORT
  if [ "$LIMIT_CLAMPED" = 1 ]; then
    base="$EFFORT_REQUESTED -> $EFFORT (limit)"
  fi
  if [ -n "$A_EFFORT_NOTE" ]; then
    printf '%s (%s)\n' "$base" "$(redacted_subscription_value "$A_EFFORT_NOTE")"
  else
    printf '%s\n' "$base"
  fi
}

print_summary() {
  local rdir=$1 round=$2 reason=$3
  echo "stage_id: $STAGE_ID"
  echo "round: $round"
  echo "backend: $BACKEND"
  if [ -n "$SUBSCRIPTION_ID" ]; then printf 'account: %s (%s)\n' "$SUBSCRIPTION_NAME" "$PICK_TARGET"; fi
  echo "model: $A_MODEL"
  echo "effort: $(effort_text)"
  if [ -n "$EFFORT_LIMIT" ]; then echo "limit: $EFFORT_LIMIT"; fi
  echo "score: $(pick_score)"
  echo "child_exit: $CHILD_RC"
  echo "status: $O_STATUS"
  if [ "$O_PROVIDER_STATUS" != "$O_STATUS" ]; then echo "provider_status: $O_PROVIDER_STATUS"; fi
  echo "reason: $reason"
  echo "models: $(redacted_subscription_value "$O_MODELS")"
  printf '%s' "$FALLBACK_LINES" | redact_text
  printf '%s\n' "$O_NOTES" | redact_subscription_text | sed '/^$/d' | redact_text
  echo
  echo "--- report ---"
  if [ -n "$O_REPORT" ]; then printf '%s\n' "$O_REPORT" | redact_subscription_text; else echo "(no report)"; fi
  if [ "$O_STATUS" != ok ] && [ -s "$rdir/stderr.log" ]; then
    echo
    echo "--- child stderr (last 20 lines) ---"
    tail -n 20 "$rdir/stderr.log" | redact_subscription_text | redact_text
    echo "raw stderr: $rdir/stderr.log"
  fi
  stored_changes "Changes this round (vs round base)" "$rdir"
  ignored_section "$rdir"
  stored_changes "Changes cumulative (vs stage base)" "$SDIR"
  echo
  echo "patch: $SDIR/changes.patch"
  echo "state: $SDIR"
}

failure_reason() {
  if [ "$O_TIMED_OUT" = 1 ]; then
    echo child_incomplete
  elif grep -q '^ERROR: child ran in session .* the resume did not continue the session$' <<< "$O_NOTES"; then
    echo resume_mismatch
  elif [ "$O_INCOMPLETE" = 1 ]; then
    echo child_incomplete
  else
    echo child_failed
  fi
}

stage_reason() {
  local code=$1
  if [ "${2:-}" = no-round ]; then
    if [ "$code" = 9 ]; then echo all_quota
    elif [ "$CREDENTIAL_PICKS" = "$((${#PICKS[@]} - PICK_START))" ]; then echo credentials_missing
    else echo no_usable_pick; fi
    return 0
  fi
  case $code in
    0) echo ok ;;
    4) echo credentials_missing ;;
    129|130|143) echo interrupted ;;
    6) echo foreign_model ;;
    9) if [ "$DISPOSITION" = published ]; then echo all_quota; else echo workspace_kept; fi ;;
    *) failure_reason ;;
  esac
}

round_exit_code() {
  if [ "$O_FOREIGN" = 1 ]; then echo 6; return; fi
  case $O_STATUS in
    foreign) echo 6 ;;
    quota) echo 9 ;;
    failed) if [ "$O_EXIT_HINT" = 4 ]; then echo 4; else echo 5; fi ;;
    *) echo 0 ;;
  esac
}

run_round() {
  ROUND=$NEXT_ROUND
  NEXT_ROUND=$((ROUND + 1))
  ensure_stage
  RDIR="$SDIR/round-$ROUND"
  prepare_round
  warn "running $PICK_TARGET ($A_MODEL, effort $(effort_text)) in $SDIR/checkout, round $ROUND; state: $SDIR"
  CHILD_RC=0
  O_EXIT_HINT=""
  summary_round_start "$RDIR"
  run_child
  add_precheck_notes
  add_limit_note
  settle_outcome "$ROUND_RESUME"
  guard_named_session_output
  printf '%s\n' "$O_SESSION" > "$RDIR/session"
  printf '%s\n' "$O_STATUS" > "$RDIR/outcome"
  printf '%s\n' "$O_PROVIDER_STATUS" > "$RDIR/provider-status"
  printf '%s\n' "$O_FOREIGN" > "$RDIR/foreign"
  printf '%s\n' "$O_INCOMPLETE" > "$RDIR/incomplete"
  ROUND_RC=$(round_exit_code)
  printf '%s\n' "$ROUND_RC" > "$RDIR/exit-code"
}

kept_workspace_help() {
  add_note "The child's work is kept in $SDIR/checkout; the round's starting copy is $RDIR/baseline."
  add_note "Review it with impl workspace $STAGE_ID show, then run impl workspace $STAGE_ID publish or discard."
}

finalize_round() {
  local action=$1 workspace_rc=0 reason="" options=()
  if [ "$action" = publish ]; then
    summary_round_end
    if [ "$O_TIMED_OUT" = 1 ]; then reason=$(stage_reason "$ROUND_RC"); fi
    write_round_summary "$RDIR" "$reason" "$RDIR/publish-summary.json" || true
    options=(--automatic)
  fi
  workspace "$action" ${options[@]+"${options[@]}"} > "$RDIR/workspace.notes" 2> "$RDIR/workspace.log" || workspace_rc=$?
  if [ "$action" = publish ]; then rm -f "$RDIR/publish-summary.json"; fi
  DISPOSITION=$(cat "$RDIR/disposition" 2>/dev/null || true)
  if [ -z "$DISPOSITION" ]; then
    DISPOSITION=refused
    printf '%s\n' "$DISPOSITION" > "$RDIR/disposition"
  fi
  add_notes_from "$RDIR/workspace.notes"
  case $DISPOSITION in
    published)
      if [ "$workspace_rc" != 0 ]; then add_notes_from "$RDIR/workspace.log"; fi
      ;;
    refused)
      add_note "ERROR: could not $action the private workspace of round $ROUND:"
      add_notes_from "$RDIR/workspace.log"
      ROUND_RC=9
      kept_workspace_help
      ;;
    retained)
      if [ "$action" = publish ]; then ROUND_RC=9; fi
      kept_workspace_help
      ;;
  esac
}

close_round() {
  summary_round_end
  write_round_summary "$RDIR" "${1:-}" || { summary_write_warn "$RDIR"; return 1; }
}

stage_final_status() {
  if [ "$ROUND_RC" = 9 ]; then
    case $DISPOSITION in retained|refused) echo kept; return 0 ;; esac
  fi
  printf '%s\n' "$O_STATUS"
}

finish_round() {
  local reason summary_reason="" summary_failed=0
  reason=$(stage_reason "$ROUND_RC")
  if [ "$O_TIMED_OUT" = 1 ]; then summary_reason=$reason; fi
  close_round "$summary_reason" || summary_failed=1
  print_summary "$RDIR" "$ROUND" "$reason"
  write_stage_summary "$(stage_final_status)" "$ROUND_RC" "$reason" || { summary_write_warn "$SDIR"; summary_failed=1; }
  if [ "$DISPOSITION" = published ] && journal_busy; then complete_publish "$summary_failed" || true; fi
  exit "$ROUND_RC"
}

discard_quota_round() {
  local next=$1
  finalize_round discard
  QUOTA_PICKS=$((QUOTA_PICKS + 1))
  if [ "$DISPOSITION" != discarded ]; then
    add_fallback "fallback: $PICK_TARGET quota -> stopped, could not discard the private workspace"
    ROUND_RC=9
    finish_round
  fi
  add_skip "$BACKEND" "$MODEL" quota
  close_round || true
  if [ -n "$ROUND_RESUME" ]; then REF_SESSION=""; fi
  printf 'round %s: %s %s: quota, discarded (patch: %s)\n' "$ROUND" "$PICK_TARGET" "$A_MODEL" "$RDIR/reverted.patch"
  printf '%s\n' "$O_NOTES" | redact_subscription_text | sed '/^$/d; s/^/  /' | redact_text
  summary_fb_mark
  add_fallback "fallback: $PICK_TARGET quota -> $next"
}

no_round_outcome() {
  NO_ROUND_CODE=$READY_CODE NO_ROUND_STATUS="not ready"
  if [ "$QUOTA_PICKS" = "$((${#PICKS[@]} - PICK_START))" ]; then
    NO_ROUND_CODE=9 NO_ROUND_STATUS=quota
  elif [ "$NO_ROUND_CODE" = 0 ]; then
    NO_ROUND_CODE=2
  fi
}

finish_without_round() {
  local code status reason
  no_round_outcome
  code=$NO_ROUND_CODE status=$NO_ROUND_STATUS
  reason=$(stage_reason "$code" no-round)
  echo "stage_id: ${STAGE_ID:-none}"
  echo "status: $status"
  echo "reason: $reason"
  printf '%s' "$FALLBACK_LINES" | redact_text
  if [ -n "$SDIR" ]; then
    stored_changes "Changes cumulative (vs stage base)" "$SDIR"
    echo
    echo "patch: $SDIR/changes.patch"
    echo "state: $SDIR"
    write_stage_summary "$status" "$code" "$reason" || summary_write_warn "$SDIR"
  fi
  exit "$code"
}

run_picks() {
  local i n=${#PICKS[@]} next
  for ((i = PICK_START; i < n; i++)); do
    parse_pick "${PICKS[$i]}"
    prepare_pick
    [ "$PICK_READY" = 1 ] || continue
    run_round
    case $O_STATUS in
      foreign) finalize_round hold; finish_round ;;
      quota) ;;
      *) finalize_round publish; finish_round ;;
    esac
    next=none
    if [ $((i + 1)) -lt "$n" ]; then next=${PICKS[$((i + 1))]%%:*}; fi
    discard_quota_round "$next"
  done
  finish_without_round
}

dry_private_tmp() {
  DRY_TMP=$(mktemp -d "${TMPDIR:-/tmp}/impl-dry.XXXXXX") || die 2 "cannot create a temp dir"
  TMPDIR=$DRY_TMP
  export TMPDIR
}

last_skip_reason() {
  local n=${#SKIP_REASONS[@]}
  [ "$n" -gt 0 ] || return 0
  printf '%s\n' "${SKIP_REASONS[$((n - 1))]}"
}

precheck_reads_quota() {
  declare -F adapter_precheck_reads_quota >/dev/null && adapter_precheck_reads_quota
}

dry_quota_state() {
  case $PICK_PRECHECK_RC in
    '') echo not_checked ;;
    0)
      if ! precheck_reads_quota; then echo unknown_until_run
      elif [ -n "$PICK_PRECHECK_OUT" ]; then echo unknown
      else echo ok; fi
      ;;
    9) echo exhausted ;;
    *) echo failed ;;
  esac
}

dry_lines() {
  [ -n "$1" ] || return 0
  printf '%s\n' "$1" | redact_text
}

dry_pick_json() {
  local index=$1 pick=$2 chosen=$3 usable=false reason="" decision resolved=$A_MODEL score="" session=""
  if [ "$PICK_READY" = 1 ]; then usable=true; else reason=$(last_skip_reason); fi
  if [ -n "$chosen" ]; then decision=fallback_only
  elif [ "$usable" = true ]; then decision=would_run
  else decision=would_skip; fi
  if [ "$PICK_CHECK_RC" != 0 ] || [ "$reason" = resolve_failed ]; then resolved=""; fi
  if [ -n "$resolved" ]; then score=$(pick_score); fi
  if [ -n "$FEEDBACK" ]; then
    if resumes_session; then session=$REF_SESSION; else session=new; fi
  fi
  # shellcheck disable=SC2016
  jq -n -c \
    --argjson index "$index" \
    --arg pick "$pick" \
    --arg backend "$BACKEND" \
    --arg subscription_id "$SUBSCRIPTION_ID" \
    --arg account_name "$SUBSCRIPTION_NAME" \
    --arg model "$MODEL" \
    --arg resolved "$resolved" \
    --arg requested "$EFFORT_REQUESTED" \
    --arg used "$EFFORT" \
    --arg applied "$A_EFFORT_APPLIED" \
    --arg limit "$EFFORT_LIMIT" \
    --arg clamped "$LIMIT_CLAMPED" \
    --arg kind "$A_EFFORT_KIND" \
    --arg note "$(redacted_subscription_value "$A_EFFORT_NOTE")" \
    --arg fixed_allowed "$LIMIT_ALLOWS_FIXED" \
    --arg score "$score" \
    --argjson check_exit "$PICK_CHECK_RC" \
    --arg check_out "$(dry_lines "$PICK_CHECK_OUT")" \
    --arg quota "$(dry_quota_state)" \
    --arg precheck_exit "$PICK_PRECHECK_RC" \
    --arg precheck_out "$(dry_lines "$PICK_PRECHECK_OUT")" \
    --arg session "$session" \
    --arg decision "$decision" \
    --arg reason "$reason" \
    --argjson usable "$usable" \
    'def opt: if . == "" then null else . end;
    def lines: split("\n") | map(select(length > 0));
    ($resolved != "") as $done |
    {
      index: $index,
      pick: $pick,
      backend: $backend,
      model: { requested: $model, resolved: ($resolved | opt) },
      effort: {
        requested: $requested,
        used: $used,
        applied: (if $done then $applied | opt else null end),
        limit: ($limit | opt),
        clamped: ($clamped == "1"),
        kind: (if $done then $kind | opt else null end),
        note: (if $done then $note else "" end),
        fixed_allowed: ($fixed_allowed == "1")
      },
      score: (if ($score | test("^[0-9]+$")) then ($score | tonumber) else null end),
      check: { exit: $check_exit, ready: ($check_exit == 0), output: ($check_out | lines) },
      quota: {
        state: $quota,
        precheck_exit: (if $precheck_exit == "" then null else ($precheck_exit | tonumber) end),
        output: ($precheck_out | lines)
      },
      session: (if $session == "" then null
        elif $session == "new" then { resume: false, id: null }
        else { resume: true, id: $session } end),
      usable: $usable,
      decision: $decision,
      reason: ($reason | opt)
    } + (if $subscription_id == "" then {} else
      {subscription_id: $subscription_id, account_name: $account_name} end)'
}

dry_text() {
  jq -r --arg lock "$1" '
    def effort_text:
      (if .clamped then "\(.requested) -> \(.used) (limit)" else .used end) as $base
      | if .note != "" then "\($base) (\(.note))" else $base end;
    def kind_text:
      if .kind == null then "not resolved"
      elif .applied != null then "\(.kind), applied \(.applied)"
      else .kind end;
    def limit_text:
      if .limit == null then "none"
      elif .fixed_allowed then "\(.limit) (fixed-effort models allowed)"
      else .limit end;
    def readiness:
      if .ready then "ready"
      elif .exit == 4 then "not ready: credentials missing (exit 4)"
      else "not ready (exit \(.exit))" end;
    def quota_text:
      if .state == "ok" then "ok"
      elif .state == "unknown_until_run" then "unknown until the round runs"
      elif .state == "unknown" then "unknown (see precheck)"
      elif .state == "exhausted" then "exhausted"
      elif .state == "failed" then "precheck failed (exit \(.precheck_exit))"
      else "not checked" end;
    def decision_text:
      if .decision == "would_run" then "would run"
      elif .decision == "would_skip" then "would skip: \(.reason)"
      elif .usable then "fallback only"
      else "fallback only (would skip: \(.reason))" end;
    def reference_route:
      .backend + (if .subscription_id == null then "" else "@" + .subscription_id end);
    "dry_run: \(.command)",
    "repo: \(.repo)",
    (if .stage_id != null then "stage_id: \(.stage_id)" else empty end),
    "task: \(.task // "none")",
    $lock,
    "limits: \(if (.limits | length) == 0 then "none" else (.limits | join(",")) end)",
    (if .command == "resume" then
      "next_round: \(.next_round)",
      "reference: \(if .reference == null then "none (new session)"
        elif .reference.session == null then "\(.reference | reference_route), no session (new session)"
        else "\(.reference | reference_route) \(.reference.session)" end)",
      "workspace: \(if .workspace == null then "none" else "\(.workspace.state) at \(.workspace.path) (blocks resume)" end)"
    else empty end),
    (.picks[] |
      "",
      "pick \(.index): \(.pick)",
      "  backend: \(.backend)",
      (if .subscription_id == null then empty else "  account: \(.account_name) (\(.subscription_id))" end),
      "  model: \(.model.resolved // "unresolved (requested \(.model.requested))")",
      "  effort: \(.effort | effort_text)",
      "  effort_kind: \(.effort | kind_text)",
      "  limit: \(.effort | limit_text)",
      "  score: \(if .model.resolved == null then "none" else (.score // "unranked" | tostring) end)",
      "  readiness: \(.check | readiness)",
      (.check.output[] | "  check: \(.)"),
      "  quota: \(.quota | quota_text)",
      (.quota.output[] | "  precheck: \(.)"),
      (if .session == null then empty
        elif .session.resume then "  session: resume \(.session.id)"
        else "  session: new session" end),
      "  decision: \(decision_text)"),
    "",
    "result: \(if .reason == "lock_held" then "blocked by the lock"
      elif .workspace != null then "blocked by the kept workspace"
      elif .would_run != null then "would run \(.would_run)"
      else "no pick would run" end)",
    "exit_code: \(.exit_code)",
    "reason: \(.reason)"'
}

dry_run_picks() {
  local command=$1 i n=${#PICKS[@]} chosen="" picks="" code reason json
  dry_private_tmp
  for ((i = PICK_START; i < n; i++)); do
    parse_pick "${PICKS[$i]}"
    prepare_pick >&2
    picks="$picks$(dry_pick_json "$((i - PICK_START + 1))" "${PICKS[$i]}" "$chosen")"$'\n'
    if [ -z "$chosen" ] && [ "$PICK_READY" = 1 ]; then chosen=${PICKS[$i]}; fi
  done
  status_read_lock
  if [ "$LOCK_VERDICT" = held ]; then
    code=7 reason=lock_held
  elif [ -n "$KEPT_STATE" ]; then
    code=9 reason=workspace_kept
  elif [ -n "$chosen" ]; then
    code=0 reason=ok
  else
    no_round_outcome
    code=$NO_ROUND_CODE
    reason=$(stage_reason "$code" no-round)
  fi
  # shellcheck disable=SC2016
  json=$(printf '%s' "$picks" | jq -s -c \
    --arg command "$command" \
    --arg repo "$REPO" \
    --arg stage_id "$STAGE_ID" \
    --arg task "$TASK" \
    --argjson lock "$(status_lock_json)" \
    --arg limits "$(printf '%s\n' ${LIMITS_ENTRIES[@]+"${LIMITS_ENTRIES[@]}"})" \
    --argjson next_round "$NEXT_ROUND" \
    --arg ref_backend "$REF_BACKEND" \
    --arg ref_session "$REF_SESSION" \
    --arg ref_subscription "$REF_SUBSCRIPTION_ID" \
    --arg ref_account_name "$REF_SUBSCRIPTION_NAME" \
    --arg kept "$KEPT_STATE" \
    --argjson last_round "$LAST_ROUND" \
    --arg checkout "$SDIR/checkout" \
    --arg chosen "$chosen" \
    --argjson exit_code "$code" \
    --arg reason "$reason" \
    'def opt: if . == "" then null else . end;
    {
      schema: 1,
      dry_run: true,
      command: $command,
      repo: $repo,
      stage_id: ($stage_id | opt),
      task: ($task | opt),
      lock: $lock,
      limits: ($limits | split("\n") | map(select(length > 0))),
      next_round: $next_round,
      reference: (if $command == "resume" and $ref_backend != "" then
        { backend: $ref_backend, session: ($ref_session | opt) } +
        (if $ref_subscription == "" then {} else
          {subscription_id: $ref_subscription, account_name: $ref_account_name} end)
        else null end),
      workspace: (if $kept == "" then null else
        { state: $kept, round: $last_round, path: $checkout, blocks_resume: true } end),
      picks: .,
      would_run: ($chosen | opt),
      exit_code: $exit_code,
      reason: $reason
    }')
  if [ "$DRY_JSON" = 1 ]; then
    printf '%s\n' "$json"
  else
    printf '%s\n' "$json" | dry_text "$(status_lock_text)"
  fi
  exit "$code"
}

check_dry_flags() {
  [ "$DRY_JSON" = 0 ] || [ "$IMPL_DRY_RUN" = 1 ] || die 2 "--json needs --dry-run"
}

check_rules() {
  [ -f "$RULES_FILE" ] || die 2 "implementer rules missing: $RULES_FILE"
  [ -f "$CHILD_RULES_FILE" ] || die 2 "impl child rules missing: $CHILD_RULES_FILE"
}

parse_round_opt() {
  if [ $# -lt 2 ] || [ -z "$2" ]; then
    die 2 "$1 needs a value"
  fi
  case $1 in
    --pick) PICKS+=("$2") ;;
    --allow) add_allow "$2" ;;
  esac
}

cmd_run() {
  local prompt="" repo_arg=""
  umask "$PRIVATE_UMASK"
  while [ $# -gt 0 ]; do
    case $1 in
      --pick|--allow) parse_round_opt "$@"; shift 2 ;;
      --repo) [ $# -ge 2 ] || die 2 "--repo needs a value"; repo_arg=$2; shift 2 ;;
      --task)
        if [ $# -lt 2 ] || [ -z "$2" ]; then
          die 2 "--task needs a value"
        fi
        TASK=$2
        shift 2
        ;;
      --dry-run) IMPL_DRY_RUN=1; shift ;;
      --json) DRY_JSON=1; shift ;;
      -h|--help) usage; exit 0 ;;
      -*) die 2 "unknown option: $1" ;;
      *) [ -z "$prompt" ] || die 2 "too many arguments: $1"; prompt=$1; shift ;;
    esac
  done
  [ -n "$prompt" ] || { usage >&2; exit 2; }
  check_dry_flags
  validate_round_timeout
  [ -z "$TASK" ] || plan_check_task "$TASK"
  load_implementer_routes || exit 2
  [ -n "$IMPLEMENTER_ROUTES" ] || limits_parse "${AI_IMPL_LIMITS:-}" || exit 2
  check_picks
  need_jq
  RUN_PROMPT=$(abs_prompt "$prompt")
  resolve_repo "${repo_arg:-$PWD}"
  check_allowed
  require_commit
  check_rules
  need_workspace_tools
  check_state_place
  if [ "$IMPL_DRY_RUN" = 1 ]; then dry_run_picks run; fi
  take_lock run
  run_picks
}

state_root_physical() {
  local dir=$STATE_ROOT rest=""
  while [ "${#dir}" -gt 1 ] && [ "${dir%/}" != "$dir" ]; do dir=${dir%/}; done
  while [ ! -d "$dir" ]; do
    case $dir in /|.) break ;; esac
    rest="/${dir##*/}$rest"
    dir=$(dirname "$dir")
  done
  dir=$(cd "$dir" && pwd -P) || return 1
  printf '%s%s\n' "${dir%/}" "$rest"
}

state_place_problem() {
  local state
  if ! state=$(state_root_physical); then
    echo "cannot resolve the state dir $STATE_ROOT"
    return 0
  fi
  case $state/ in "$REPO"/*) echo "the state dir $state is inside the repo $REPO"; return 0 ;; esac
  case $REPO/ in "$state"/*) echo "the repo $REPO is inside the state dir $state" ;; esac
}

check_state_place() {
  local problem
  problem=$(state_place_problem)
  [ -z "$problem" ] || die 2 "$problem; the state dir and the repo must not contain each other (set AI_ORCHESTRATOR_STATE_ROOT)"
}

stage_state_dir() {
  local id=$1
  valid_id "$id" || die 2 "bad stage id: $id"
  SDIR="$STATE_ROOT/$id"
  STAGE_ID=$id
  [ -f "$SDIR/repo" ] || die 2 "no impl state for stage $id ($SDIR)"
  SDIR=$(cd "$SDIR" && pwd -P)
  [ "${2:-}" != read-only ] || return 0
  [ "$IMPL_DRY_RUN" = 0 ] || return 0
  private_stage_dirs
}

private_stage_dirs() {
  private_dir "$STATE_ROOT"
  private_dir "$SDIR"
}

round_dropped() {
  [ "$(cat "$SDIR/round-$1/outcome" 2>/dev/null || true)" = quota ] ||
    [ "$(cat "$SDIR/round-$1/disposition" 2>/dev/null || true)" = discarded ]
}

round_not_started() {
  [ "$(cat "$SDIR/round-$1/outcome" 2>/dev/null || true)" = not_started ]
}

round_started() {
  local outcome
  [ ! -f "$SDIR/round-$1/started_at" ] || return 0
  outcome=$(cat "$SDIR/round-$1/outcome" 2>/dev/null || true)
  [ -n "$outcome" ] && [ "$outcome" != not_started ]
}

stage_started() {
  local n
  for n in $(summary_round_nums "$SDIR"); do
    if round_started "$n"; then return 0; fi
  done
  return 1
}

round_foreign() {
  [ "$(cat "$SDIR/round-$1/outcome" 2>/dev/null || true)" = foreign ] ||
    [ "$(cat "$SDIR/round-$1/foreign" 2>/dev/null || true)" = 1 ]
}

live_round() {
  local n=$1
  while [ "$n" -gt 0 ] && { round_dropped "$n" || round_not_started "$n"; }; do
    n=$((n - 1))
  done
  printf '%s\n' "$n"
}

set_reference() {
  local n recorded rdir
  n=$(live_round "$1")
  REF_BACKEND="" REF_SESSION=""
  REF_SUBSCRIPTION_ID="" REF_SUBSCRIPTION_NAME="" REF_SUBSCRIPTION_CONTEXT_KEY=""
  REF_PICK=""
  [ "$n" -gt 0 ] || return 0
  rdir="$SDIR/round-$n"
  REF_BACKEND=$(cat "$rdir/backend" 2>/dev/null || true)
  recorded=$(read_round_subscription "$rdir") ||
    die 2 "invalid recorded subscription for round $n of $STAGE_ID"
  REF_SUBSCRIPTION_ID=$(jq -r '.subscription_id // empty' <<< "$recorded")
  REF_SUBSCRIPTION_NAME=$(jq -r '.account_name // empty' <<< "$recorded")
  REF_SUBSCRIPTION_CONTEXT_KEY=$(jq -r '.context_key // empty' <<< "$recorded")
  if [ -n "$REF_SUBSCRIPTION_ID" ]; then
    REF_PICK=$(jq -r '.requested_pick // empty' <<< "$recorded")
    if [ -z "$REF_PICK" ]; then
      REF_PICK=$(read_round_summary_pick "$rdir" "$REF_BACKEND" "$REF_SUBSCRIPTION_ID") || REF_PICK=""
    elif [ "${REF_PICK%%:*}" != "$REF_BACKEND@$REF_SUBSCRIPTION_ID" ]; then
      die 2 "recorded pick does not match the subscription for round $n of $STAGE_ID"
    fi
  fi
  if round_foreign "$n"; then return 0; fi
  if [ -n "$REF_SUBSCRIPTION_ID" ] && [ -z "$REF_SUBSCRIPTION_CONTEXT_KEY" ]; then return 0; fi
  REF_SESSION=$(cat "$rdir/session" 2>/dev/null || true)
  [ -z "$REF_SESSION" ] || valid_id "$REF_SESSION" || die 2 "bad saved session id in $SDIR/round-$n/session"
  if [ -n "$REF_SESSION" ] && session_tainted "$((n + 1))" "$1" "$REF_SESSION"; then REF_SESSION=""; fi
}

session_tainted() {
  local m=$1 last=$2 session=$3 recorded
  while [ "$m" -le "$last" ]; do
    if round_dropped "$m" &&
       [ "$(cat "$SDIR/round-$m/backend" 2>/dev/null || true)" = "$REF_BACKEND" ] &&
       [ "$(cat "$SDIR/round-$m/resume" 2>/dev/null || true)" = "$session" ]; then
      recorded=$(read_round_subscription "$SDIR/round-$m") || return 0
      if [ "$(jq -r '.subscription_id // empty' <<< "$recorded")" = "$REF_SUBSCRIPTION_ID" ] &&
         [ "$(jq -r '.context_key // empty' <<< "$recorded")" = "$REF_SUBSCRIPTION_CONTEXT_KEY" ]; then
        return 0
      fi
    fi
    m=$((m + 1))
  done
  return 1
}

load_resume_state() {
  [ -f "$SDIR/isolated" ] ||
    die 2 "stage $STAGE_ID predates private workspaces and cannot be resumed; start a new impl run (impl changes $STAGE_ID still shows its patch)"
  LAST_ROUND=$(max_round "$SDIR")
  [ "$LAST_ROUND" -gt 0 ] || die 2 "stage $STAGE_ID has no rounds"
  KEPT_STATE=$(kept_state "$LAST_ROUND") || KEPT_STATE=""
  [ "$IMPL_DRY_RUN" = 1 ] || refuse_kept_workspace "$LAST_ROUND"
  [ -s "$SDIR/round-1/prompt.md" ] || die 2 "stage $STAGE_ID has no round-1 prompt"
  set_reference "$LAST_ROUND"
  NEXT_ROUND=$((LAST_ROUND + 1))
  check_rules
  need_workspace_tools
}

load_saved_picks() {
  local file="$SDIR/picks" pick i ref_target
  if [ -f "$file" ] && [ -r "$file" ]; then
    while IFS= read -r pick || [ -n "$pick" ]; do
      [ -n "$pick" ] || continue
      PICKS+=("$pick")
    done < "$file"
  fi
  [ "${#PICKS[@]}" -gt 0 ] ||
    die 2 "stage $STAGE_ID has no saved picks; resume with --pick BACKEND:MODEL:EFFORT"
  if [ -n "$REF_SUBSCRIPTION_ID" ] && [ -n "$IMPLEMENTER_ROUTES" ]; then
    SAVED_RESUME_PICK=$REF_PICK
    ref_target="$REF_BACKEND@$REF_SUBSCRIPTION_ID"
    for ((i = 0; i < ${#PICKS[@]}; i++)); do
      if [ -n "$SAVED_RESUME_PICK" ]; then
        [ "${PICKS[$i]}" = "$SAVED_RESUME_PICK" ] || continue
      else
        [ "${PICKS[$i]%%:*}" = "$ref_target" ] || continue
      fi
      PICK_START=$i
      break
    done
  fi
  check_picks
}

cmd_resume() {
  local id="" feedback="" stated repo_arg="" saved_picks=0
  umask "$PRIVATE_UMASK"
  while [ $# -gt 0 ]; do
    case $1 in
      --pick|--allow) parse_round_opt "$@"; shift 2 ;;
      --saved-picks) saved_picks=1; shift ;;
      --repo) [ $# -ge 2 ] || die 2 "--repo needs a value"; repo_arg=$2; shift 2 ;;
      --dry-run) IMPL_DRY_RUN=1; shift ;;
      --json) DRY_JSON=1; shift ;;
      -h|--help) usage; exit 0 ;;
      -*) die 2 "unknown option: $1" ;;
      *)
        if [ -z "$id" ]; then id=$1
        elif [ -z "$feedback" ]; then feedback=$1
        else die 2 "too many arguments: $1"; fi
        shift ;;
    esac
  done
  if [ -z "$id" ] || [ -z "$feedback" ]; then
    usage >&2
    exit 2
  fi
  check_dry_flags
  validate_round_timeout
  load_implementer_routes || exit 2
  [ -n "$IMPLEMENTER_ROUTES" ] || limits_parse "${AI_IMPL_LIMITS:-}" || exit 2
  if [ "$saved_picks" = 1 ]; then
    [ "${#PICKS[@]}" -eq 0 ] || die 2 "--saved-picks cannot be combined with --pick"
  else
    check_picks
  fi
  need_jq
  status_check_stage "$id" "$repo_arg"
  stage_state_dir "$id" read-only
  FEEDBACK=$(abs_prompt "$feedback")
  stated=$(cat "$SDIR/repo")
  resolve_repo "$stated"
  [ "$REPO" = "$stated" ] || die 2 "repo moved or changed: state says $stated, found $REPO"
  check_allowed
  require_commit
  check_state_place
  if [ "$IMPL_DRY_RUN" = 0 ]; then take_lock resume "$STAGE_ID"; fi
  load_resume_state
  if [ "$saved_picks" = 1 ]; then load_saved_picks; fi
  if [ "$IMPL_DRY_RUN" = 1 ]; then dry_run_picks resume; fi
  private_stage_dirs
  record_picks
  run_picks
}

kept_state() {
  local disposition
  [ "$1" -gt 0 ] || return 1
  [ -e "$SDIR/checkout" ] || [ -L "$SDIR/checkout" ] || return 1
  disposition=$(cat "$SDIR/round-$1/disposition" 2>/dev/null || true)
  case $disposition in
    published|discarded) return 1 ;;
    '') echo interrupted ;;
    *) printf '%s\n' "$disposition" ;;
  esac
}

refuse_kept_workspace() {
  local last=$1 state RDIR="$SDIR/round-$1"
  if journal_busy; then
    die 9 "stage $STAGE_ID round $last has an unfinished publish in $RDIR/journal; run impl workspace $STAGE_ID recover first"
  fi
  state=$(kept_state "$last") || return 0
  die 9 "stage $STAGE_ID keeps the private workspace of round $last ($state) at $SDIR/checkout; review it with impl workspace $STAGE_ID show, then run impl workspace $STAGE_ID publish or discard"
}

stage_id_args() {
  STAGE_ARGS=() STAGE_REPO_ARG=""
  while [ $# -gt 0 ]; do
    case $1 in
      --repo) [ $# -ge 2 ] || die 2 "--repo needs a value"; STAGE_REPO_ARG=$2; shift 2 ;;
      *) STAGE_ARGS+=("$1"); shift ;;
    esac
  done
}

stage_changing_note() {
  status_read_lock
  [ "$LOCK_VERDICT" = held ] && [ "$OWNER_STAGE" = "$STAGE_ID" ] || return 0
  case $(owner_command) in
    workspace) echo "NOTE: stage $STAGE_ID is changing now ($(owner_desc)); run this again when it ends." ;;
  esac
}

cmd_changes_live() {
  local id=$1 stated=$REPO
  require_stage_repo
  resolve_repo "$stated"
  [ "$REPO" = "$stated" ] || die 2 "repo moved or changed: state says $stated, found $REPO"
  check_allowed
  check_state_place
  need_workspace_tools
  umask "$PRIVATE_UMASK"
  take_lock changes "$id"
  [ ! -L "$STATE_ROOT/$id" ] || die 2 "stage $id is a symlink"
  stage_state_dir "$id"
  [ "$(cat "$SDIR/repo")" = "$REPO" ] || die 2 "repo for stage $id changed while taking the lock"
  ROUND=$(max_round "$SDIR")
  RDIR="$SDIR/round-$ROUND"
  if journal_busy; then
    die 9 "stage $id has an unfinished publish; run impl workspace $id recover first"
  fi
  workspace live-changes || return
  echo
  echo "patch: $SDIR/changes.live.patch"
  echo "state: $SDIR"
}

cmd_changes() {
  local id="" repo_arg="" live=0
  while [ $# -gt 0 ]; do
    case $1 in
      --live) live=1; shift ;;
      --repo)
        case ${2:-} in ''|--repo|--live|-h|--help) die 2 "--repo needs a value" ;; esac
        repo_arg=$2; shift 2 ;;
      -h|--help) usage; exit 0 ;;
      -*) die 2 "unknown option: $1" ;;
      *) [ -z "$id" ] || die 2 "too many arguments: $1"; id=$1; shift ;;
    esac
  done
  [ -n "$id" ] || { usage >&2; exit 2; }
  need_jq
  status_check_stage "$id" "$repo_arg"
  if [ "$live" = 1 ]; then
    cmd_changes_live "$id"
    return
  fi
  stage_state_dir "$id" read-only
  REPO=$(cat "$SDIR/repo")
  stage_changing_note
  ROUND=$(max_round "$SDIR")
  RDIR="$SDIR/round-$ROUND"
  if published_pending; then
    echo "WARNING: published stage records may be incomplete. Run impl workspace $STAGE_ID recover before relying on this patch."
  fi
  stored_changes "Changes cumulative (vs stage base)" "$SDIR"
  if [ -f "$SDIR/changes.patch.incomplete" ]; then
    echo "WARNING: the stage patch is incomplete: $(paste -sd ';' "$SDIR/changes.patch.incomplete"); use the round patches"
  fi
  echo
  echo "patch: $SDIR/changes.patch"
  echo "state: $SDIR"
}

round_value() {
  local value
  value=$(cat "$RDIR/$1" 2>/dev/null || true)
  printf '%s\n' "${value:-$2}"
}

round_status() {
  local status
  status=$(round_value outcome failed)
  if [ "$(round_value foreign 0)" = 1 ]; then status=foreign; fi
  case $status in ok|failed|quota|foreign) printf '%s\n' "$status" ;; *) echo failed ;; esac
}

round_provider_status() {
  local status
  status=$(round_value provider-status "")
  case $status in ok|failed|quota) ;; *) status=$(round_value outcome failed) ;; esac
  case $status in ok|failed|quota) printf '%s\n' "$status" ;; *) echo failed ;; esac
}

shown_outcome() {
  if [ -f "$RDIR/outcome" ]; then round_status; else echo unknown; fi
}

foreign_text() {
  case $(round_value foreign "") in
    1) echo yes ;;
    0) echo no ;;
    *) echo "not recorded" ;;
  esac
}

journal_busy() {
  [ -d "$RDIR/journal" ] && [ -n "$(ls -A "$RDIR/journal" 2>/dev/null)" ]
}

published_pending() {
  journal_busy && [ "$(round_value disposition '')" = published ]
}

complete_publish() {
  if [ "$1" = 0 ] && workspace finish-publish; then return 0; fi
  warn "round $ROUND was published but its records need recovery; run impl workspace $STAGE_ID recover"
  return 9
}

load_kept_round() {
  ROUND=$(max_round "$SDIR")
  RDIR="$SDIR/round-$ROUND"
  KEPT_STATE=$(kept_state "$ROUND")
}

journal_text() {
  if journal_busy; then echo "unfinished publish in $RDIR/journal"; else echo none; fi
}

journal_help() {
  if published_pending; then
    echo "WARNING: round $ROUND was published but its records may be incomplete."
    echo "Run impl workspace $STAGE_ID recover first. It finishes the stage records."
  else
    echo "WARNING: round $ROUND has an unfinished publish. The user's files may be missing from the repo."
    echo "Run impl workspace $STAGE_ID recover first. It puts them back from $RDIR/journal."
  fi
}

require_stage_repo() {
  [ -d "$REPO" ] || die 2 "repo no longer exists: $REPO"
}

workspace_show() {
  REPO=$(cat "$SDIR/repo")
  require_stage_repo
  stage_changing_note
  if ! load_kept_round; then
    echo "stage $STAGE_ID: no kept workspace"
    if journal_busy; then
      echo "journal: $(journal_text)"
      journal_help
      echo "next:"
      echo "  impl workspace $STAGE_ID recover"
    fi
    exit 0
  fi
  echo "stage_id: $STAGE_ID"
  echo "round: $ROUND"
  echo "backend: $(round_value backend unknown)"
  echo "model: $(round_value model unknown)"
  echo "state: $KEPT_STATE"
  echo "outcome: $(shown_outcome)"
  echo "foreign model: $(foreign_text)"
  if [ -s "$RDIR/conflicts" ]; then
    echo "conflicts:"
    cat "$RDIR/conflicts"
  fi
  echo "checkout: $SDIR/checkout"
  echo "baseline: $RDIR/baseline"
  echo "journal: $(journal_text)"
  if journal_busy; then journal_help; fi
  echo "changes:"
  workspace status 2>&1 || echo "  (could not list the changes)"
  echo "next:"
  if journal_busy; then
    echo "  impl workspace $STAGE_ID recover"
    return 0
  fi
  echo "  impl workspace $STAGE_ID publish"
  echo "  impl workspace $STAGE_ID discard"
}

refuse_busy_journal() {
  journal_busy || return 0
  echo "ERROR: round $ROUND has an unfinished publish in $RDIR/journal, so impl will not $1 it."
  if published_pending; then
    echo "Run impl workspace $STAGE_ID recover first. It finishes the stage records."
  else
    echo "Run impl workspace $STAGE_ID recover first. It puts the user's files back."
  fi
  exit 9
}

refuse_quota_publish() {
  [ "$(round_value outcome "")" = quota ] || return 0
  if [ -n "$1" ]; then
    echo "WARNING: round $ROUND hit its quota and may be half discarded; publishing it because you used --force"
    return 0
  fi
  echo "ERROR: round $ROUND hit its quota, so impl does not publish it."
  echo "A discard that was cut short can leave its checkout half removed. A publish would then delete files from the repo."
  echo "Run impl workspace $STAGE_ID discard. Use impl workspace $STAGE_ID publish --force only after you checked $SDIR/checkout."
  exit 9
}

publish_warnings() {
  if [ "$(round_status)" = foreign ]; then
    echo "WARNING: round $ROUND ran a model that is not the backend's; publishing it because you asked"
  fi
  if [ "$KEPT_STATE" = interrupted ]; then
    echo "WARNING: round $ROUND was interrupted before impl finished it (outcome: $(round_value outcome unknown)); publishing it because you asked"
  fi
}

load_round_record() {
  local subscription
  BACKEND=$(round_value backend "") A_MODEL=$(round_value model "") EFFORT=$(round_value effort "")
  subscription=$(round_public_subscription "$RDIR")
  SUBSCRIPTION_ID=$(jq -r '.subscription_id // empty' <<< "$subscription")
  SUBSCRIPTION_NAME=$(jq -r '.account_name // empty' <<< "$subscription")
  MODEL=$A_MODEL EFFORT_REQUESTED=$EFFORT
  A_EFFORT_APPLIED="" A_EFFORT_NOTE="" EFFORT_LIMIT="" LIMIT_CLAMPED=0
  A_EFFORT_KIND=unknown LIMIT_ALLOWS_FIXED=0 LIMIT_UNCHECKED=0
  O_STATUS=$(round_status) O_PROVIDER_STATUS=$(round_provider_status) O_MODELS=unconfirmed CHILD_RC=""
  O_SESSION=$(round_value session "") ROUND_RESUME=$(round_value resume "")
  summary_round_times "$(round_value started_at "")" ""
  O_NOTES="WARNING: round $ROUND was interrupted before impl finished it"
}

round_reason() {
  if round_interrupted; then echo interrupted; fi
}

round_interrupted() {
  [ "$(round_status)" != foreign ] || return 1
  [ -z "$(round_value exit-code "")" ] || [ "$(round_value outcome "")" = interrupted ]
}

round_own_exit() {
  local code
  code=$(round_value exit-code "")
  case $code in
    ''|*[!0-9]*)
      O_STATUS=$(round_status) O_FOREIGN=$(round_value foreign 0) O_EXIT_HINT=""
      round_exit_code
      ;;
    *) printf '%s\n' "$code" ;;
  esac
}

resolved_stage_summary() {
  local status code reason=""
  status=$(round_status)
  code=$(round_own_exit)
  if [ "$DISPOSITION" = discarded ]; then
    status=discarded reason=workspace_discarded
    code=$(jq -r '.exit_code // empty' "$SDIR/summary.json" 2>/dev/null || true)
    case $code in ''|*[!0-9]*) code=$(round_own_exit) ;; esac
  fi
  if [ -z "$reason" ] && round_interrupted; then reason=interrupted; fi
  if [ -z "$reason" ]; then
    O_NOTES=$(jq -r '(.notes // [])[] | strings' "$RDIR/summary.json" 2>/dev/null || true)
    O_INCOMPLETE=$(round_value incomplete 0)
    reason=$(stage_reason "$code")
  fi
  write_stage_summary "$status" "$code" "$reason" || { summary_write_warn "$SDIR"; return 1; }
}

write_resolved_summaries() {
  local source="$RDIR/summary.json"
  if [ ! -f "$source" ] && [ -f "$RDIR/journal/stage-projection/round-summary.json" ]; then
    source="$RDIR/journal/stage-projection/round-summary.json"
  fi
  if [ -f "$source" ]; then
    mark_round_resolved "$RDIR" "$source" || { summary_write_warn "$RDIR"; return 1; }
  else
    load_round_record
    if [ -f "$RDIR/journal/stage-projection/automatic" ]; then
      O_NOTES="WARNING: complete provider details were unavailable when recovering this round's summary"
      if [ -f "$RDIR/adapter.result" ]; then load_adapter_result 0; fi
    fi
    write_round_summary "$RDIR" "$(round_reason)" || { summary_write_warn "$RDIR"; return 1; }
  fi
  resolved_stage_summary
}

finish_resolution() {
  local action=$1 summary_failed=0
  printf 'workspace %s\n' "$action" > "$RDIR/resolved" || summary_failed=1
  write_resolved_summaries || summary_failed=1
  if [ "$action" = publish ] && journal_busy; then complete_publish "$summary_failed" || true; fi
  echo "stage $STAGE_ID round $ROUND: $DISPOSITION"
  if [ "$action" = publish ]; then
    stored_changes "Changes this round (vs round base)" "$RDIR"
    echo
    echo "patch: $RDIR/changes.patch"
  else
    echo "patch: $RDIR/reverted.patch"
  fi
  echo "state: $SDIR"
}

workspace_repo_lock() {
  local stated
  stated=$(cat "$SDIR/repo")
  if [ ! -d "$stated" ]; then
    REPO=$stated
    [ "$1" = discard ] || require_stage_repo
    echo "NOTE: repo no longer exists: $REPO; discarding without the repo lock."
    return 0
  fi
  resolve_repo "$stated"
  [ "$REPO" = "$stated" ] || die 2 "repo moved or changed: state says $stated, found $REPO"
  check_allowed
  take_lock workspace "$STAGE_ID"
}

workspace_recover() {
  local rc=0 kept summary_failed=0
  workspace_repo_lock recover
  ROUND=$(max_round "$SDIR")
  RDIR="$SDIR/round-$ROUND"
  [ "$ROUND" -gt 0 ] || die 2 "stage $STAGE_ID has no rounds"
  if ! journal_busy; then
    echo "stage $STAGE_ID round $ROUND: no unfinished publish to recover"
    exit 0
  fi
  workspace recover > "$RDIR/recover.notes" 2> "$RDIR/recover.log" || rc=$?
  cat "$RDIR/recover.notes"
  if [ "$rc" != 0 ]; then
    if [ "$rc" != 9 ]; then
      cat "$RDIR/recover.log"
      echo "ERROR: could not recover round $ROUND; the journal stays at $RDIR/journal"
    fi
    exit 9
  fi
  if published_pending; then
    DISPOSITION=published
    if [ -d "$RDIR/journal/stage-projection" ] && [ ! -f "$RDIR/journal/stage-projection/automatic" ]; then
      printf 'workspace publish\n' > "$RDIR/resolved" || summary_failed=1
    fi
    write_resolved_summaries || summary_failed=1
    complete_publish "$summary_failed" || exit $?
  fi
  echo "stage $STAGE_ID round $ROUND: recovered"
  if kept=$(kept_state "$ROUND"); then
    echo "The workspace stays at $SDIR/checkout (state: $kept)."
    echo "Review it with impl workspace $STAGE_ID show, then run impl workspace $STAGE_ID publish or discard."
  fi
  exit 0
}

workspace_resolve() {
  local action=$1 force=$2 rc=0
  workspace_repo_lock "$action"
  load_kept_round || KEPT_STATE=""
  refuse_busy_journal "$action"
  [ -n "$KEPT_STATE" ] || die 2 "stage $STAGE_ID: no kept workspace"
  if [ "$action" = publish ]; then
    refuse_quota_publish "$force"
    publish_warnings
    force=""
  fi
  workspace "$action" ${force:+"$force"} > "$RDIR/resolve.notes" 2> "$RDIR/resolve.log" || rc=$?
  DISPOSITION=$(cat "$RDIR/disposition" 2>/dev/null || true)
  cat "$RDIR/resolve.notes"
  case $action:$DISPOSITION in
    publish:published|discard:discarded)
      if [ "$rc" != 0 ]; then cat "$RDIR/resolve.log"; fi
      finish_resolution "$action" || return $?
      return 0
      ;;
  esac
  if [ "$rc" != 0 ]; then
    cat "$RDIR/resolve.log"
    echo "ERROR: could not $action the private workspace of round $ROUND"
  fi
  echo "The workspace stays at $SDIR/checkout (state: ${DISPOSITION:-interrupted})."
  if journal_busy; then
    echo "Run impl workspace $STAGE_ID recover first. It puts the user's files back from $RDIR/journal."
  else
    echo "Review it with impl workspace $STAGE_ID show, then run impl workspace $STAGE_ID publish or discard."
  fi
  exit 9
}

cmd_workspace() {
  stage_id_args "$@"
  set -- ${STAGE_ARGS[@]+"${STAGE_ARGS[@]}"}
  case ${1:-} in -h|--help) usage; exit 0 ;; esac
  [ $# -eq 2 ] || [ $# -eq 3 ] || { usage >&2; exit 2; }
  case $2 in show|publish|discard|recover) ;; *) usage >&2; die 2 "unknown workspace action: $2" ;; esac
  if [ $# -eq 3 ] && [ "$2:$3" != discard:--force ] && [ "$2:$3" != publish:--force ]; then
    usage >&2
    die 2 "unknown workspace option: $3 (only publish and discard take --force)"
  fi
  umask "$PRIVATE_UMASK"
  need_jq
  need_workspace_tools
  status_check_stage "$1" "$STAGE_REPO_ARG"
  if [ "$2" = show ]; then
    stage_state_dir "$1" read-only
  else
    stage_state_dir "$1"
  fi
  case $2 in
    show) workspace_show ;;
    recover) workspace_recover ;;
    *) workspace_resolve "$2" "${3:-}" ;;
  esac
}

STATUS_LIMIT=10

epoch_time() {
  case $1 in ''|*[!0-9]*) return 0 ;; esac
  date -u -r "$1" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || date -u -d "@$1" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || true
}

status_time() {
  local epoch
  epoch=$(path_mtime "$1") || return 0
  epoch_time "$epoch"
}

# shellcheck disable=SC2034
status_read_lock() {
  local gd
  [ -d "$REPO" ] || return 0
  gd=$(git -C "$REPO" rev-parse --absolute-git-dir 2>/dev/null) || return 0
  LOCK_DIR="$gd/ai-impl.lock"
  LOCK_HOST=$(lock_host)
  LOCK_SELF_START=$(proc_start "$$")
  judge_lock
}

status_lock_text() {
  local text
  case $LOCK_VERDICT in
    '') echo "lock: unknown"; return 0 ;;
    gone) echo "lock: free"; return 0 ;;
  esac
  if [ -n "$OWNER_PID" ]; then text="held by $(owner_desc)"; else text="held, owner unknown"; fi
  if [ -n "$OWNER_HOST" ] && [ "$OWNER_HOST" != "$LOCK_HOST" ]; then text="$text, host $OWNER_HOST"; fi
  if [ "$LOCK_VERDICT" = stale ]; then text="$text (stale)"; fi
  printf 'lock: %s\n' "$text"
}

status_lock_json() {
  local held=null stale=null
  case $LOCK_VERDICT in
    gone) held=false stale=false ;;
    held) held=true stale=false ;;
    stale) held=true stale=true ;;
  esac
  # shellcheck disable=SC2016,SC2153
  jq -n -c \
    --argjson held "$held" \
    --argjson stale "$stale" \
    --arg path "$LOCK_DIR" \
    --arg pid "$OWNER_PID" \
    --arg host "$OWNER_HOST" \
    --arg command "$OWNER_CMD" \
    --arg stage "$OWNER_STAGE" \
    --arg started "$OWNER_STARTED" \
    'def opt: if . == "" then null else . end;
    {
      held: $held,
      stale: $stale,
      path: ($path | opt),
      owner: (if $pid == "" then null else {
        pid: ($pid | tonumber),
        host: ($host | opt),
        command: ($command | opt),
        stage: ($stage | opt),
        started: ($started | opt)
      } end)
    }'
}

stage_ids_by_time() {
  local repo=$1 common_dir=${2:-} d id epoch checkout candidate matches
  if [ -n "$common_dir" ]; then shift 2; fi
  [ -d "$STATE_ROOT" ] || return 0
  for d in "$STATE_ROOT"/*; do
    [ -f "$d/repo" ] || continue
    id=${d##*/}
    valid_id "$id" || continue
    if [ -n "$repo" ]; then
      # A recorded identity wins if another repository later reuses a checkout path.
      if [ -n "$common_dir" ] && [ -s "$d/repo-common-dir" ]; then
        [ "$(cat "$d/repo-common-dir" 2>/dev/null || true)" = "$common_dir" ] || continue
      else
        checkout=$(cat "$d/repo" 2>/dev/null || true)
        if [ "$checkout" != "$repo" ]; then
          [ -n "$common_dir" ] || continue
          matches=0
          for candidate in "$@"; do
            if [ "$checkout" = "$candidate" ]; then matches=1; break; fi
          done
          [ "$matches" = 1 ] || continue
        fi
      fi
    fi
    epoch=$(path_mtime "$d/repo") || epoch=0
    case $epoch in ''|*[!0-9]*) epoch=0 ;; esac
    printf '%s\t%s\n' "$epoch" "$id"
  done | sort -t "$(printf '\t')" -k1,1nr -k2,2r | awk -F '\t' '{ print $2 }'
}

status_stage_ids() {
  stage_ids_by_time "$REPO" | awk -v max="$STATUS_LIMIT" 'NR <= max'
}

status_check_stage() {
  local id=$1 repo_arg=$2 stated
  valid_id "$id" || die 2 "bad stage id: $id"
  [ -f "$STATE_ROOT/$id/repo" ] || die 2 "no impl state for stage $id ($STATE_ROOT/$id)"
  stated=$(cat "$STATE_ROOT/$id/repo") || die 2 "cannot read $STATE_ROOT/$id/repo"
  REPO=$stated
  [ -n "$repo_arg" ] || return 0
  resolve_repo "$repo_arg"
  [ "$REPO" = "$stated" ] || die 2 "stage $id belongs to $stated, not $REPO"
}

status_running() {
  [ "$LOCK_VERDICT" = held ] || return 1
  if [ "$OWNER_STAGE" = "$STAGE_ID" ]; then return 0; fi
  [ -z "$OWNER_STAGE" ] || return 1
  case $(owner_command) in resume|workspace) ;; *) return 1 ;; esac
  [ "$ROUND" -gt 0 ] && [ ! -f "$RDIR/outcome" ]
}

status_resumable() {
  [ -f "$SDIR/isolated" ] && [ "$ROUND" -gt 0 ] && [ -s "$SDIR/round-1/prompt.md" ] && stage_started &&
    [ "$(live_round "$ROUND")" -gt 0 ]
}

status_saved_args() {
  local flag=$1 value args=""
  [ -r "$2" ] || return 0
  while IFS= read -r value || [ -n "$value" ]; do
    [ -n "$value" ] || continue
    args="$args $flag $(printf '%q' "$value")"
  done < "$2"
  printf '%s\n' "${args# }"
}

status_pick_args() {
  local picks allow
  picks=$(status_saved_args --pick "$SDIR/picks")
  allow=$(status_saved_args --allow "$SDIR/allow")
  printf '%s%s\n' "${picks:---pick ...}" "${allow:+ $allow}"
}

status_next() {
  local running=$1 kept=$2 final=$3 repo=$4 journal=$5 disposition=$6 reference allow
  if [ "$running" = true ]; then
    echo "wait; impl status $STAGE_ID"
  elif [ "$journal" = true ]; then
    echo "impl workspace $STAGE_ID recover"
  elif [ -n "$kept" ] && [ ! -d "$repo" ]; then
    echo "repo gone: impl workspace $STAGE_ID discard"
  elif [ -n "$kept" ]; then
    echo "impl workspace $STAGE_ID show"
  elif [ "$final" = ok ] && [ "$disposition" = published ]; then
    echo "review: impl changes $STAGE_ID"
  elif status_resumable; then
    reference=$(round_public_subscription "$SDIR/round-$(live_round "$ROUND")")
    if [ "$reference" != '{}' ] && [ -s "$SDIR/picks" ]; then
      allow=$(status_saved_args --allow "$SDIR/allow")
      echo "impl resume $STAGE_ID <feedback-file> --saved-picks${allow:+ $allow}"
    else
      echo "impl resume $STAGE_ID <feedback-file> $(status_pick_args)"
    fi
  else
    echo "impl run <prompt-file> --repo $(printf '%q' "$repo") $(status_pick_args)"
  fi
}

status_summary() {
  local out
  out=$(jq -cs 'if length == 1 and (.[0] | type) == "object" then .[0] | {final_status, exit_code, reason, updated_at} else {} end' \
    "$SDIR/summary.json" 2>/dev/null) || out=""
  if [ -n "$out" ]; then printf '%s\n' "$out"; else echo '{}'; fi
}

status_stage_json() {
  local id=$1 repo kept running=false summary final status="" picks="" has_picks=false journal=false allow="" has_allow=false disposition
  local patch_incomplete=false
  STAGE_ID=$id SDIR="$STATE_ROOT/$id"
  repo=$(cat "$SDIR/repo" 2>/dev/null || true)
  ROUND=$(max_round "$SDIR")
  RDIR="$SDIR/round-$ROUND"
  kept=$(kept_state "$ROUND") || kept=""
  if status_running; then running=true; fi
  if [ "$running" = true ] && [ "$kept" = interrupted ]; then kept=""; fi
  if [ "$ROUND" -gt 0 ] && journal_busy; then journal=true; fi
  summary=$(status_summary)
  final=$(jq -r '.final_status | strings' <<< "$summary" 2>/dev/null || true)
  if [ "$ROUND" -gt 0 ] && [ -f "$RDIR/outcome" ]; then status=$(round_status); fi
  if [ -r "$SDIR/picks" ]; then has_picks=true picks=$(cat "$SDIR/picks"); fi
  if [ -r "$SDIR/allow" ]; then has_allow=true allow=$(cat "$SDIR/allow"); fi
  disposition=$(round_value disposition "")
  if [ -f "$SDIR/changes.patch.incomplete" ] ||
    { [ "$journal" = true ] && [ "$disposition" = published ] && [ ! -f "$RDIR/journal/stage-projection/applied" ]; }; then
    patch_incomplete=true
  fi
  # shellcheck disable=SC2016
  jq -n -c \
    --arg stage_id "$id" \
    --arg repo "$repo" \
    --arg task "$(stage_task)" \
    --arg created_at "$(status_time "$SDIR/repo")" \
    --arg rounds "$(summary_round_nums "$SDIR" | awk 'END { print NR }')" \
    --arg round "$ROUND" \
    --arg backend "$(round_value backend "")" \
    --argjson subscription "$(round_public_subscription "$RDIR")" \
    --arg model "$(round_value model "")" \
    --arg effort "$(round_value effort "")" \
    --arg status "$status" \
    --arg provider_status "$(round_value provider-status "")" \
    --arg disposition "$disposition" \
    --arg resolved "$(round_value resolved "")" \
    --argjson summary "$summary" \
    --arg kept "$kept" \
    --argjson running "$running" \
    --argjson journal "$journal" \
    --argjson patch_incomplete "$patch_incomplete" \
    --argjson has_picks "$has_picks" \
    --arg picks "$picks" \
    --argjson has_allow "$has_allow" \
    --arg allow "$allow" \
    --arg next "$(status_next "$running" "$kept" "$final" "$repo" "$journal" "$disposition")" \
    'def opt: if . == "" then null else . end;
    def text: if type == "string" then . else null end;
    {
      stage_id: $stage_id,
      repo: ($repo | opt),
      task: ($task | opt),
      created_at: ($created_at | opt),
      updated_at: ($summary.updated_at | text),
      rounds: ($rounds | tonumber),
      last_round: (if $round == "0" then null else {
        round: ($round | tonumber),
        backend: ($backend | opt),
        model: ($model | opt),
        effort: ($effort | opt),
        status: ($status | opt),
        provider_status: ($provider_status | opt),
        disposition: ($disposition | opt),
        resolved: ($resolved | opt)
      } + $subscription end),
      final_status: ($summary.final_status | text),
      exit_code: ($summary.exit_code | if type == "number" then . else null end),
      reason: ($summary.reason | text),
      workspace_kept: ($kept != ""),
      workspace_state: ($kept | opt),
      unfinished_publish: $journal,
      running: $running,
      picks: (if $has_picks then $picks | split("\n") | map(select(length > 0)) else null end),
      allow: (if $has_allow then $allow | split("\n") | map(select(length > 0)) else null end),
      next_action: $next
    } + (if $patch_incomplete then {stage_patch_incomplete: true} else {} end)'
}

status_stage_text() {
  jq -r '
    def shown: if . == null then "unknown" else tostring end;
    "stage_id: \(.stage_id)",
    "repo: \(.repo | shown)",
    "task: \(.task // "none")",
    "created_at: \(.created_at | shown)",
    "updated_at: \(.updated_at | shown)",
    "rounds: \(.rounds)",
    (if .last_round == null then "round: none" else
      (.last_round
        | "round: \(.round)",
          "backend: \(.backend | shown)",
          (if .subscription_id == null then empty else "account: \(.account_name) (\(.subscription_id))" end),
          "model: \(.model | shown)",
          "effort: \(.effort | shown)",
          "status: \(.status | shown)",
          (if .provider_status != null and .provider_status != .status then "provider_status: \(.provider_status)" else empty end),
          "disposition: \(.disposition // "none")",
          (if .resolved != null then "resolved: \(.resolved)" else empty end))
    end),
    "final_status: \(.final_status | shown)",
    "exit_code: \(.exit_code | shown)",
    "reason: \(.reason | shown)",
    "workspace: \(if .workspace_kept then "\(.workspace_state) (kept)" else "none" end)",
    "journal: \(if .unfinished_publish then "unfinished publish (run impl workspace \(.stage_id) recover)" else "none" end)",
    (if .stage_patch_incomplete then "stage patch: incomplete (use round patches until stage records are complete)" else empty end),
    "running: \(if .running then "yes" else "no" end)",
    "next: \(.next_action)"'
}

cmd_status() {
  local id="" repo_arg="" json=0 ids stage stages=""
  while [ $# -gt 0 ]; do
    case $1 in
      --repo) [ $# -ge 2 ] || die 2 "--repo needs a value"; repo_arg=$2; shift 2 ;;
      --json) json=1; shift ;;
      -h|--help) usage; exit 0 ;;
      -*) die 2 "unknown option: $1" ;;
      *) [ -z "$id" ] || die 2 "too many arguments: $1"; id=$1; shift ;;
    esac
  done
  need_jq
  if [ -n "$id" ]; then
    status_check_stage "$id" "$repo_arg"
    ids=$id
  else
    resolve_repo "${repo_arg:-$PWD}"
    ids=$(status_stage_ids)
  fi
  status_read_lock
  for stage in $ids; do
    stages="$stages$(status_stage_json "$stage")"$'\n'
  done
  if [ "$json" = 1 ]; then
    # shellcheck disable=SC2016
    printf '%s' "$stages" | jq -s -c --arg repo "$REPO" --argjson lock "$(status_lock_json)" \
      '{schema: 1, repo: $repo, lock: $lock, stages: .}'
    exit 0
  fi
  echo "repo: $REPO"
  status_lock_text
  if [ -z "$stages" ]; then echo "stages: none"; fi
  printf '%s' "$stages" | while IFS= read -r stage; do
    echo
    printf '%s\n' "$stage" | status_stage_text
  done
  exit 0
}

LOGS_TAIL=20
LOGS_RAW_FILES="stderr.log child.out"

logs_line_count() {
  if [ -r "$1" ]; then wc -l < "$1" | tr -d ' '; else echo 0; fi
}

logs_end_newline() {
  if [ -n "$(tail -c 1 "$1" 2>/dev/null)" ]; then echo; fi
}

logs_summary_time() {
  jq -r --arg key "$1" '.[$key] // empty' "$RDIR/summary.json" 2>/dev/null || true
}

logs_times() {
  local started ended
  started=$(logs_summary_time started_at)
  ended=$(logs_summary_time ended_at)
  printf 'started_at: %s\n' "${started:-$(round_value started_at unknown)}"
  printf 'ended_at: %s\n' "${ended:-unknown}"
}

logs_lists() {
  jq -r 'def section(name): if type == "array" and length > 0 then "\(name):", (.[] | "  \(.)") else "\(name): none" end;
    (.notes | section("notes")), (.fallbacks | section("fallbacks"))' "$RDIR/summary.json" 2>/dev/null ||
    printf '%s\n' "notes: none" "fallbacks: none"
}

logs_stderr_lines() {
  local file=$1 mode=$2 limit=$3
  [ "$limit" != 0 ] || return 0
  if [ -n "$limit" ]; then head -n "$limit" "$file"; else cat "$file"; fi |
    if [ "$mode" = tail ]; then tail -n "$LOGS_TAIL"; else cat; fi | redact_text
}

logs_stderr() {
  local mode=$1 limit=$2 file="$RDIR/stderr.log" label=stderr text=""
  if [ "$mode" = tail ]; then label="stderr (last $LOGS_TAIL lines)"; fi
  if [ -r "$file" ]; then text=$(logs_stderr_lines "$file" "$mode" "$limit") || true; fi
  if [ -z "$text" ]; then echo "stderr: none"; return 0; fi
  printf '%s:\n' "$label"
  printf '%s\n' "$text" | sed 's/^/  /'
}

logs_round() {
  local n=$1 mode=$2 limit=$3 live=$4 status
  RDIR="$SDIR/round-$n"
  status=$(shown_outcome)
  if [ "$live" = 1 ]; then status=running; fi
  printf 'round: %s\n' "$n"
  logs_times
  printf 'backend: %s\n' "$(round_value backend unknown)"
  printf 'model: %s\n' "$(round_value model unknown)"
  printf 'effort: %s\n' "$(round_value effort unknown)"
  printf 'status: %s\n' "$status"
  printf 'provider_status: %s\n' "$(round_value provider-status unknown)"
  printf 'disposition: %s\n' "$(round_value disposition none)"
  printf 'resolved: %s\n' "$(round_value resolved none)"
  logs_lists
  logs_stderr "$mode" "$limit"
}

logs_stage_final() {
  local out
  out=$(jq -rs 'def shown: if . == null then "unknown" else tostring end;
    (if length == 1 and (.[0] | type) == "object" then .[0] else {} end)
    | "final_status: \(.final_status | shown)", "reason: \(.reason | shown)", "exit_code: \(.exit_code | shown)"' "$SDIR/summary.json" 2>/dev/null) || out=""
  if [ -n "$out" ]; then
    printf '%s\n' "$out"
  else
    printf '%s\n' "final_status: unknown" "reason: unknown" "exit_code: unknown"
  fi
}

logs_timeline() {
  local running=$1 live=$2 limit=$3 n
  printf 'stage_id: %s\n' "$STAGE_ID"
  printf 'repo: %s\n' "$REPO"
  printf 'rounds: %s\n' "$(summary_round_nums "$SDIR" | awk 'END { print NR }')"
  printf 'running: %s\n' "$running"
  for n in $(summary_round_nums "$SDIR"); do
    echo
    if [ "$n" = "$live" ]; then logs_round "$n" tail "$limit" 1; else logs_round "$n" tail "" 0; fi
  done
  echo
  logs_stage_final
}

logs_raw() {
  local n=$1 limit=$2 name file shown=0
  echo "WARNING: raw logs may hold secrets"
  for name in $LOGS_RAW_FILES; do
    file="$SDIR/round-$n/$name"
    [ -f "$file" ] || continue
    shown=1
    echo "--- $file"
    if [ "$name" = stderr.log ] && [ -n "$limit" ]; then
      [ "$limit" = 0 ] || head -n "$limit" "$file" || warn "cannot read $file"
    else
      cat "$file" || warn "cannot read $file"
      logs_end_newline "$file"
    fi
  done
  [ "$shown" = 1 ] || echo "(no raw logs in $SDIR/round-$n)"
}

logs_emit() {
  if [ "$1" = 1 ]; then cat; else redact_text | sed 's/^/  /'; fi
}

logs_live() {
  [ ! -f "$RDIR/outcome" ] || return 1
  judge_lock
  status_running
}

logs_follow() {
  local n=$1 shown=$2 raw=$3 file now
  RDIR="$SDIR/round-$n"
  file="$RDIR/stderr.log"
  echo
  echo "--- following round $n; stops when the round ends"
  while logs_live; do
    now=$(logs_line_count "$file")
    if [ "$now" -lt "$shown" ]; then shown=0; fi
    if [ "$now" -gt "$shown" ]; then
      sed -n "$((shown + 1)),${now}p" "$file" | logs_emit "$raw" || true
      shown=$now
    fi
    sleep 1
  done
  now=$(logs_line_count "$file")
  if [ "$now" -lt "$shown" ]; then shown=0; fi
  if [ -r "$file" ]; then
    sed -n "$((shown + 1)),\$p" "$file" | logs_emit "$raw" || true
    if [ "$raw" = 1 ]; then logs_end_newline "$file"; fi
  fi
  printf 'round %s ended with status: %s\n' "$n" "$(shown_outcome)"
}

cmd_logs() {
  local id="" round="" follow=0 raw=0 running=no live=0 limit="" repo_arg=""
  while [ $# -gt 0 ]; do
    case $1 in
      --repo) [ $# -ge 2 ] || die 2 "--repo needs a value"; repo_arg=$2; shift 2 ;;
      --round) [ $# -ge 2 ] && [ -n "$2" ] || die 2 "--round needs a value"; round=$2; shift 2 ;;
      --follow) follow=1; shift ;;
      --raw) raw=1; shift ;;
      -h|--help) usage; exit 0 ;;
      -*) die 2 "unknown option: $1" ;;
      *) [ -z "$id" ] || die 2 "too many arguments: $1"; id=$1; shift ;;
    esac
  done
  [ -n "$id" ] || die 2 "logs needs a stage id"
  [ "$raw" = 0 ] || [ -n "$round" ] || die 2 "--raw needs --round"
  case $round in *[!0-9]*) die 2 "bad round: $round" ;; esac
  need_jq
  status_check_stage "$id" "$repo_arg"
  STAGE_ID=$id SDIR="$STATE_ROOT/$id"
  [ -z "$round" ] || [ -d "$SDIR/round-$round" ] || die 2 "no round $round for stage $id"
  ROUND=$(max_round "$SDIR")
  RDIR="$SDIR/round-$ROUND"
  status_read_lock
  if status_running; then running=yes; fi
  if [ "$running" = yes ] && [ "$ROUND" -gt 0 ] && [ ! -f "$RDIR/outcome" ]; then live=$ROUND; fi
  if [ -n "$round" ] && [ "$round" != "$live" ]; then follow=0; fi
  if [ "$live" = 0 ]; then follow=0; fi
  if [ "$follow" = 1 ]; then limit=$(logs_line_count "$RDIR/stderr.log"); fi
  if [ "$raw" = 1 ]; then
    logs_raw "$round" "$limit"
  elif [ -n "$round" ]; then
    if [ "$round" = "$live" ]; then logs_round "$round" full "$limit" 1; else logs_round "$round" full "" 0; fi
  else
    logs_timeline "$running" "$live" "$limit"
  fi
  [ "$follow" = 0 ] || logs_follow "$live" "${limit:-0}" "$raw"
  exit 0
}

PRUNE_DRY=0
PRUNE_REFS=0
PRUNE_NOW=0
PRUNE_LIMIT=0
PRUNE_KB=0
PRUNE_FAILED=0
PRUNE_HOLD=""

resolve_state_root() {
  [ -d "$STATE_ROOT" ] || return 0
  STATE_ROOT=$(cd "$STATE_ROOT" && pwd -P) || die 2 "cannot read $STATE_ROOT"
}

stage_kb() {
  local kb
  kb=$(du -sk -- "$1" 2>/dev/null | awk 'NR == 1 { print $1 }') || true
  case $kb in ''|*[!0-9]*) kb=0 ;; esac
  printf '%s\n' "$kb"
}

human_kb() {
  awk -v k="$1" 'BEGIN {
    split("K M G T", unit, " ")
    i = 1
    while (k >= 1024 && i < 4) { k /= 1024; i++ }
    if (i == 1) printf "%dK\n", k
    else printf "%.1f%s\n", k, unit[i]
  }'
}

stage_updated_epoch() {
  local epoch
  epoch=$(jq -r '.updated_at | strings | fromdateiso8601' "$SDIR/summary.json" 2>/dev/null) || epoch=""
  case $epoch in ''|*[!0-9]*) epoch=$(path_mtime "$SDIR") || epoch="" ;; esac
  case $epoch in ''|*[!0-9]*) return 0 ;; esac
  printf '%s\n' "$epoch"
}

stage_read_lock() {
  REPO=$1 LOCK_VERDICT="" OWNER_STAGE=""
  status_read_lock
}

leftover_refs() {
  git -C "$REPO" for-each-ref --format='%(objectname) %(refname)' refs/ai-impl/ 2>/dev/null || true
}

count_lines() { awk 'NF { n++ } END { print n + 0 }'; }

stages_stage_json() {
  local id=$1 kb
  SDIR="$STATE_ROOT/$id"
  stage_read_lock "$(cat "$SDIR/repo" 2>/dev/null || true)"
  kb=$(stage_kb "$SDIR")
  # shellcheck disable=SC2016
  status_stage_json "$id" | jq -c --argjson size_kb "$kb" --arg last "$(epoch_time "$(stage_updated_epoch)")" \
    '. + {updated_at: (.updated_at // (if $last == "" then null else $last end)), size_kb: $size_kb}'
}

stages_line() {
  local kb
  kb=$(jq -r '.size_kb' <<< "$1")
  # shellcheck disable=SC2016
  jq -r --arg size "$(human_kb "$kb")" '
    def shown: if . == null then "unknown" else tostring end;
    [.stage_id,
     "updated=\(.updated_at | shown)",
     "final_status=\(.final_status | shown)",
     "reason=\(.reason | shown)",
     "size=\($size)",
     "task=\(.task // "none")",
     "repo=\(.repo | shown)"]
    + (if .workspace_kept then ["kept"] else [] end)
    + (if .running then ["running"] else [] end)
    | join("  ")' <<< "$1"
}

cmd_stages() {
  local repo_arg="" all=0 json=0 scope="" refs="" ids id stages="" count total
  while [ $# -gt 0 ]; do
    case $1 in
      --repo) [ $# -ge 2 ] || die 2 "--repo needs a value"; repo_arg=$2; shift 2 ;;
      --all) all=1; shift ;;
      --json) json=1; shift ;;
      -h|--help) usage; exit 0 ;;
      -*) die 2 "unknown option: $1" ;;
      *) die 2 "too many arguments: $1" ;;
    esac
  done
  [ "$all" = 0 ] || [ -z "$repo_arg" ] || die 2 "use --repo or --all, not both"
  need_jq
  if [ "$all" = 0 ]; then
    resolve_repo "${repo_arg:-$PWD}"
    scope=$REPO
    refs=$(leftover_refs | count_lines)
  fi
  resolve_state_root
  ids=$(stage_ids_by_time "$scope")
  for id in $ids; do
    stages="$stages$(stages_stage_json "$id")"$'\n'
  done
  if [ "$json" = 1 ]; then
    # shellcheck disable=SC2016
    printf '%s' "$stages" | jq -s -c --arg repo "$scope" --arg refs "$refs" '{
      schema: 1,
      repo: (if $repo == "" then null else $repo end),
      count: length,
      total_kb: (map(.size_kb) | add // 0),
      leftover_refs: (if $refs == "" then null else ($refs | tonumber) end),
      stages: .
    }'
    exit 0
  fi
  echo "repo: ${scope:-all}"
  printf '%s' "$stages" | while IFS= read -r id; do
    [ -z "$id" ] || stages_line "$id"
  done
  read -r count total < <(printf '%s' "$stages" | jq -s -r '"\(length) \(map(.size_kb) | add // 0)"')
  echo "stages: $count"
  echo "total: $(human_kb "$total")"
  [ -z "$refs" ] || echo "leftover refs: $refs"
  exit 0
}

stage_dir_safe() {
  case $1 in st-*) ;; *) return 1 ;; esac
  valid_id "$1" && [ ! -L "$STATE_ROOT/$1" ] && [ -d "$STATE_ROOT/$1" ]
}

prune_judge() {
  local epoch kept
  ROUND=$(max_round "$SDIR")
  RDIR="$SDIR/round-$ROUND"
  PRUNE_HOLD=recent
  epoch=$(stage_updated_epoch)
  [ -n "$epoch" ] && [ $((PRUNE_NOW - epoch)) -gt "$PRUNE_LIMIT" ] || return 0
  if status_running; then PRUNE_HOLD=running; return 0; fi
  PRUNE_HOLD=""
  if [ "$ROUND" -gt 0 ] && journal_busy; then PRUNE_HOLD="unfinished publish"; return 0; fi
  [ -d "$REPO" ] || return 0
  if kept=$(kept_state "$ROUND"); then PRUNE_HOLD="kept workspace: $kept"; return 0; fi
}

prune_remove() {
  stage_dir_safe "$1" || return 1
  rm -rf -- "${STATE_ROOT:?}/$1"
}

prune_discarded_leftovers() {
  local dir
  [ "$PRUNE_DRY" = 0 ] || return 0
  if status_running; then return 0; fi
  for dir in "$SDIR"/checkout.discarding-*; do
    [ -d "$dir" ] && [ ! -L "$dir" ] || continue
    rm -rf -- "$dir" || warn "cannot remove the discarded checkout $dir"
  done
}

prune_locked() {
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  take_lock prune
  LOCK_VERDICT=gone
  prune_judge
  case $PRUNE_HOLD in
    '') ;;
    recent) exit 12 ;;
    *) printf '%s\n' "$PRUNE_HOLD"; exit 10 ;;
  esac
  prune_remove "$STAGE_ID" || exit 11
  exit 0
}

prune_stage() {
  local id=$1 repo kb rc=0 hold="" gone=""
  if [ -L "$STATE_ROOT/$id" ]; then echo "kept: $id (symlink)"; return 0; fi
  if ! stage_dir_safe "$id"; then echo "kept: $id (not a stage dir)"; return 0; fi
  STAGE_ID=$id SDIR="$STATE_ROOT/$id"
  repo=$(cat "$SDIR/repo" 2>/dev/null || true)
  stage_read_lock "$repo"
  prune_judge
  prune_discarded_leftovers
  case $PRUNE_HOLD in
    recent) return 0 ;;
    '') ;;
    *) echo "kept: $id ($PRUNE_HOLD)"; return 0 ;;
  esac
  kb=$(stage_kb "$SDIR")
  if [ ! -d "$repo" ]; then gone=", repo no longer exists"; fi
  if [ "$PRUNE_DRY" = 1 ]; then
    echo "would remove: $id ($(human_kb "$kb")$gone)"
    PRUNE_KB=$((PRUNE_KB + kb))
    return 0
  fi
  if [ -d "$repo" ]; then
    hold=$(prune_locked) || rc=$?
  else
    prune_remove "$id" || rc=11
  fi
  case $rc in
    0) echo "removed: $id ($(human_kb "$kb")$gone)"; PRUNE_KB=$((PRUNE_KB + kb)) ;;
    7) echo "skipped: $id (repo lock busy)" ;;
    10) echo "kept: $id ($hold)" ;;
    11) echo "failed: $id (could not remove $SDIR)"; PRUNE_FAILED=1 ;;
    12) ;;
    *) echo "skipped: $id (cannot take the repo lock)" ;;
  esac
}

prune_refs_locked() {
  local oid ref failed=0
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  take_lock prune
  while read -r oid ref; do
    [ -n "$ref" ] || continue
    if git -C "$REPO" update-ref -d "$ref" "$oid"; then echo "deleted ref: $ref"; else failed=1; fi
  done <<< "$1"
  [ "$failed" = 0 ] || exit 11
  exit 0
}

prune_refs() {
  local refs rc=0
  refs=$(leftover_refs)
  echo "leftover refs: $(printf '%s\n' "$refs" | count_lines)"
  [ -n "$refs" ] || return 0
  if [ "$PRUNE_REFS" = 0 ]; then
    printf '%s\n' "$refs" | awk '{ print "ref: " $2 }'
    echo "impl prune --refs deletes them."
    return 0
  fi
  if [ "$PRUNE_DRY" = 1 ]; then
    printf '%s\n' "$refs" | awk '{ print "would delete ref: " $2 }'
    return 0
  fi
  ( prune_refs_locked "$refs" ) || rc=$?
  case $rc in
    0) ;;
    7) echo "skipped refs (repo lock busy)" ;;
    11) echo "failed: could not delete every ref"; PRUNE_FAILED=1 ;;
    *) echo "skipped refs (cannot take the repo lock)" ;;
  esac
}

cmd_prune() {
  local older="" days repo_arg="" all=0 scope="" ids id
  umask "$PRIVATE_UMASK"
  while [ $# -gt 0 ]; do
    case $1 in
      --older-than) [ $# -ge 2 ] || die 2 "--older-than needs a value"; older=$2; shift 2 ;;
      --repo) [ $# -ge 2 ] || die 2 "--repo needs a value"; repo_arg=$2; shift 2 ;;
      --all) all=1; shift ;;
      --dry-run) PRUNE_DRY=1; shift ;;
      --refs) PRUNE_REFS=1; shift ;;
      -h|--help) usage; exit 0 ;;
      -*) die 2 "unknown option: $1" ;;
      *) die 2 "too many arguments: $1" ;;
    esac
  done
  [ -n "$older" ] || die 2 "--older-than is required, for example --older-than 30d"
  days=${older%d}
  case $older in *d) ;; *) days="" ;; esac
  case $days in ''|*[!0-9]*) die 2 "--older-than takes <N>d, for example 30d: $older" ;; esac
  [ "${#days}" -le 6 ] || die 2 "--older-than is too large: $older"
  [ "$all" = 0 ] || [ -z "$repo_arg" ] || die 2 "use --repo or --all, not both"
  [ "$all" = 0 ] || [ "$PRUNE_REFS" = 0 ] || die 2 "--refs needs one repo; drop --all"
  need_jq
  PRUNE_LIMIT=$((10#$days * 86400))
  PRUNE_NOW=$(date +%s)
  if [ "$all" = 0 ]; then
    resolve_repo "${repo_arg:-$PWD}"
    scope=$REPO
    if [ "$PRUNE_REFS" = 1 ] && [ "$PRUNE_DRY" = 0 ]; then check_allowed; fi
  fi
  resolve_state_root
  echo "repo: ${scope:-all}"
  ids=$(stage_ids_by_time "$scope")
  for id in $ids; do
    prune_stage "$id"
  done
  if [ "$PRUNE_DRY" = 1 ]; then
    echo "would free: $(human_kb "$PRUNE_KB") ($((PRUNE_KB * 1024)) bytes)"
  else
    echo "freed: $(human_kb "$PRUNE_KB") ($((PRUNE_KB * 1024)) bytes)"
  fi
  if [ -n "$scope" ]; then
    REPO=$scope
    prune_refs
  fi
  [ "$PRUNE_FAILED" = 0 ] || exit 2
  exit 0
}

worse_code() {
  if [ "$1" = 4 ] || [ "$2" = 4 ]; then echo 4
  elif [ "$1" = 2 ] || [ "$2" = 2 ]; then echo 2
  else echo 0; fi
}

route_readiness() {
  local rc=$1 state
  case $rc in
    0) state=ready ;;
    4) state="not ready: credentials missing (exit 4)" ;;
    *) state="not ready (exit 2)" ;;
  esac
  printf '%s\n' "$state"
}

has_adapter() { [ "$1" != claude ] && valid_backend "$1" && [ -f "$(adapter_file "$1")" ]; }

check_backend_section() {
  local backend=$1 id=$2 target="$1${2:+@$2}" rc=0
  echo "== $target =="
  if [ -n "$id" ]; then
    (
      BACKEND=$backend PICK_TARGET=$target SUBSCRIPTION_ID=$id
      pick_account_snapshot || exit 2
      printf 'account: %s (%s)\n' "$SUBSCRIPTION_NAME" "$SUBSCRIPTION_ID"
      capture_adapter check_pick_adapter || rc=$?
      if [ -n "$ADAPTER_OUT" ]; then printf '%s\n' "$ADAPTER_OUT"; fi
      exit "$rc"
    ) || rc=$?
  elif ! has_adapter "$backend"; then
    echo "$backend: no adapter"
    rc=2
  else
    ( load_adapter "$backend"; adapter_check ) || rc=$?
  fi
  case $rc in 0|4) ;; *) rc=2 ;; esac
  echo "readiness: $(route_readiness "$rc")"
  echo "transport: $(route_transport_text)"
  return "$rc"
}

existing_parent() {
  local dir=$1
  while [ ! -e "$dir" ] && [ ! -L "$dir" ]; do dir=$(dirname "$dir"); done
  printf '%s\n' "$dir"
}

state_root_writable() {
  local dir
  dir=$(existing_parent "$STATE_ROOT")
  [ -d "$dir" ] && [ -w "$dir" ] && [ -x "$dir" ]
}

check_state_line() {
  local problem
  problem=$(state_place_problem)
  if [ -n "$problem" ]; then
    echo "state: $problem (set AI_ORCHESTRATOR_STATE_ROOT so neither holds the other)"
    return 1
  fi
  if ! state_root_writable; then
    echo "state: $(state_root_physical) is not writable"
    return 1
  fi
  echo "state: $(state_root_physical)"
}

check_python_line() {
  local version
  if version=$(python3 -I -B -c 'import sys; v = sys.version_info; print("%d.%d.%d" % v[:3]); sys.exit(v < (3, 9))' 2>/dev/null); then
    echo "python: $(command -v python3) ($version)"
    return 0
  fi
  echo "python: ${version:-missing} (Python 3.9 or newer is required)"
  return 1
}

path_device() { stat -c %d "$1" 2>/dev/null || stat -f %d "$1" 2>/dev/null; }

check_volume_line() {
  local repo_dev state_dev
  repo_dev=$(path_device "$REPO") || repo_dev=""
  state_dev=$(path_device "$(existing_parent "$STATE_ROOT")") || state_dev=""
  if [ -z "$repo_dev" ] || [ -z "$state_dev" ]; then
    echo "volume: unknown"
  elif [ "$repo_dev" = "$state_dev" ]; then
    echo "volume: same as the repo (clone)"
  else
    echo "volume: not the repo's volume (copy fallback: slower, uses disk)"
  fi
}

cmd_check() {
  local repo_arg="" code=0 fatal=0 rc chain target backend id routes=0 usable="" net_env=""
  while [ $# -gt 0 ]; do
    case $1 in
      --repo) [ $# -ge 2 ] || die 2 "--repo needs a value"; repo_arg=$2; shift 2 ;;
      -h|--help) usage; exit 0 ;;
      *) die 2 "unknown argument: $1" ;;
    esac
  done
  resolve_repo "${repo_arg:-$PWD}"
  check_allowed
  echo "repo: $REPO (allowed by root $ALLOWED_BY)"
  if has_commit; then echo "commit: $(git -C "$REPO" rev-parse --short HEAD)"; else echo "commit: none (make an initial commit first)"; fatal=1; fi
  load_implementer_routes || exit 2
  if [ -n "$IMPLEMENTER_ROUTES" ]; then
    chain=$(route_targets "" "$IMPLEMENTER_ROUTES" | paste -sd , -)
    echo "chain: ${chain:-(empty)}"
    if [ "${#LIMITS_ENTRIES[@]}" -gt 0 ]; then
      printf 'limits: %s\n' "$(IFS=,; printf '%s' "${LIMITS_ENTRIES[*]}")"
    else
      echo "limits: (none)"
    fi
  else
    chain=$(printf '%s' "${AI_IMPL_CHAIN:-}" | tr -d '[:space:]')
    echo "chain: ${chain:-(empty)}"
    if limits_parse "${AI_IMPL_LIMITS:-}"; then echo "limits: ${AI_IMPL_LIMITS:-(none)}"; else echo "limits: invalid"; fatal=1; fi
  fi
  if command -v jq >/dev/null 2>&1; then echo "jq: $(command -v jq)"; else echo "jq: missing"; fatal=1; fi
  if [ -f "$RULES_FILE" ]; then echo "rules: $RULES_FILE"; else echo "rules: missing ($RULES_FILE)"; fatal=1; fi
  if [ -f "$CHILD_RULES_FILE" ]; then echo "child rules: $CHILD_RULES_FILE"; else echo "child rules: missing ($CHILD_RULES_FILE)"; fatal=1; fi
  check_python_line || fatal=1
  check_state_line || fatal=1
  check_volume_line
  net_env=$(active_network_env_names)
  if [ -n "$net_env" ]; then echo "network env: $net_env"; fi
  for target in $(printf '%s' "$chain" | tr ',' ' '); do
    backend=$target id=""
    if [ -n "$IMPLEMENTER_ROUTES" ]; then
      backend=${target%%@*}
      if [ "$target" != "$backend" ]; then id=${target#*@}; fi
    fi
    routes=$((routes + 1))
    rc=0
    check_backend_section "$backend" "$id" || rc=$?
    has_adapter "$backend" || fatal=1
    code=$(worse_code "$code" "$rc")
    if [ "$rc" = 0 ]; then usable="${usable:+$usable,}$target"; fi
  done
  echo "== routes =="
  if [ "$routes" = 0 ]; then
    if [ -n "$IMPLEMENTER_ROUTES" ]; then echo "routes: none in AI_IMPL_ROUTES_JSON"
    else echo "routes: none in AI_IMPL_CHAIN"; fi
  fi
  echo "usable: ${usable:-none}"
  if [ -z "$usable" ]; then code=$(worse_code "$code" 2); fi
  if [ "$fatal" = 1 ]; then code=2; fi
  exit "$code"
}

backend_usage() {
  if declare -F adapter_usage >/dev/null; then
    adapter_usage
  else
    echo "$1: no quota API (quota is detected when a run fails)"
  fi
}

usage_report_wanted() {
  local arg
  for arg in "$@"; do
    case $arg in --repo|--all|--include-worktrees|--since|--json) return 0 ;; esac
  done
  return 1
}

usage_week_ago() {
  date -v-7d '+%Y-%m-%d' 2>/dev/null || date -d '7 days ago' '+%Y-%m-%d' 2>/dev/null
}

usage_date_epoch() {
  local day=$1 epoch back
  case $day in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;; *) return 1 ;; esac
  epoch=$(date -j -f '%Y-%m-%d %H:%M:%S' "$day 00:00:00" '+%s' 2>/dev/null) ||
    epoch=$(date -d "$day 00:00:00" '+%s' 2>/dev/null) || return 1
  case $epoch in ''|*[!0-9]*) return 1 ;; esac
  back=$(date -r "$epoch" '+%Y-%m-%d' 2>/dev/null) ||
    back=$(date -d "@$epoch" '+%Y-%m-%d' 2>/dev/null) || return 1
  [ "$back" = "$day" ] || return 1
  printf '%s\n' "$epoch"
}

usage_rounds() {
  local id n rdir subscription
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    while IFS= read -r n; do
      [ -n "$n" ] || continue
      rdir="$STATE_ROOT/$id/round-$n"
      [ -f "$rdir/summary.json" ] || continue
      subscription='{}'
      if [ -f "$rdir/subscription.json" ]; then
        subscription=$(read_round_subscription "$rdir") || subscription='{}'
      fi
      jq -c --arg stage "$id" --argjson subscription "$subscription" \
        '{stage: $stage, summary: ., subscription: $subscription}' "$rdir/summary.json" 2>/dev/null || true
    done < <(summary_round_nums "$STATE_ROOT/$id")
  done < <(stage_ids_by_time "$@")
}

usage_report_json() {
  # shellcheck disable=SC2016
  jq -s -c --arg repo "$1" --arg since "$2" --arg since_utc "$3" --arg backend "$4" '
    def text_or_null: if type == "string" and length > 0 then . else null end;
    def number_or_null: if type == "number" and isfinite and . >= 0 then . else null end;
    def object_or_empty: if type == "object" then . else {} end;
    def r6: . * 1000000 | round / 1000000;
    def token_counts:
      reduce (split(", ")[] | capture("^(?<k>[a-z_]+) (?<v>[0-9]+)$")) as $p ({}; .[$p.k] = ($p.v | tonumber));
    def add_tokens: reduce .[] as $t ({}; reduce ($t | to_entries[]) as $e (.; .[$e.key] += $e.value));
    def ordered_tokens:
      ["in", "cache_read", "cache_write", "out", "reasoning", "thinking"] as $known
      | to_entries | sort_by(.key as $k | [($known | index($k)) // 99, $k]) | from_entries;
    def cumulative: . == "opencode" or . == "deepseek" or . == "claude";
    def basis_of:
      if . == "opencode" then "estimate_go_cap"
      elif . == "deepseek" then "estimate_deepseek_peak"
      elif . == "claude" then "api_equivalent_not_billed"
      else null end;
    def field_of: if . == "claude" then "subscription_equivalent_usd" else "estimated_cost_usd" end;
    def models_used:
      [ .notes[]? | strings | capture("^tokens (?<m>[^:]+): (?<t>.*)$") | {model: .m, tokens: (.t | token_counts)} ] as $lines
      | (.model | object_or_empty) as $model
      | if ($lines | length) > 0 then $lines
        else [{ model: (($model.resolved | text_or_null) // ($model.requested | text_or_null) // "unknown"),
                tokens: (.cost | object_or_empty | .tokens | if type == "string" then token_counts else {} end) }]
        end;
    def priced($total; $priced):
      if ($total | number_or_null) != null then {usd: $total, complete: true}
      else {usd: (($priced | number_or_null) // 0), complete: false} end;
    def money:
      (.cost | object_or_empty) as $c
      | if .backend == "opencode" then priced($c.est_go_usage_usd; $c.est_go_usage_priced_usd)
        elif .backend == "deepseek" then priced($c.est_deepseek_cost_usd; $c.est_deepseek_priced_usd)
        elif .backend == "claude" then priced($c.api_equivalent_cost_usd; null)
        else null end;
    def model_tokens:
      group_by(.model) | map({key: .[0].model, value: (map(.tokens) | add_tokens)}) | from_entries;
    def prior_token_maxima:
      reduce (.[] | .used | model_tokens | to_entries[]) as $model ({};
        .[$model.key] //= {}
        | reduce ($model.value | to_entries[]) as $counter (.;
          .[$model.key][$counter.key] |= ([. // 0, $counter.value] | max)));
    def token_delta($prior; $known; $new_model):
      to_entries | map(
        (if $new_model then 0 else $prior[.key] end) as $start
        | select($start != null and $start >= ($known[.key] // 0) and .value >= $start)
        | .value -= $start
      ) | from_entries;
    def money_delta($prior; $known):
      if $prior.complete and $prior.usd >= $known and .usd >= $prior.usd then .usd -= $prior.usd
      else {usd: 0, complete: false} end;
    def strip_cumulative_totals:
      .used |= map(.tokens = {}) | .money = {usd: 0, complete: false} | .tokens_complete = false;
    def usage_delta($earlier; $baseline):
      ($baseline.used | model_tokens) as $prior
      | ($earlier | prior_token_maxima) as $known
      | (.used | model_tokens) as $current
      | (all($prior[]; length > 0)) as $prior_model_list_known
      | [ $current | to_entries[] | .key as $model | .value as $tokens
          | ($prior[$model] // {}) as $prior_tokens
          | ($known[$model] // {}) as $known_tokens
          | ($tokens | token_delta($prior_tokens; $known_tokens; $prior_model_list_known and ($known | has($model) | not))) as $delta
          | { model: $model, tokens: $delta, complete: (
              ($tokens | length) > 0 and ($tokens | length) == ($delta | length)
              and all(($known_tokens + $prior_tokens) | keys[]; . as $key | $tokens | has($key))
            ) } ] as $used
      | .used = $used
      | .money |= money_delta($baseline.money; ($earlier | map(.money.usd) | max // 0))
      | .tokens_complete = (all($used[]; .complete) and all(($known + $prior) | keys[]; . as $model | $current | has($model)));
    def started_in_window:
      (.started_at | text_or_null) as $started | $started != null and $started >= $since_utc;
    def period_usage:
      sort_by(.round) as $history
      | map(select(started_in_window)) | select(length > 0)
      | .[0] as $first | .[-1] as $last
      | if ($last.backend | cumulative | not) then $last
        # A single delta can only cover consecutive selected rounds within a
        # recorded session. A clock change can leave excluded rounds between them.
        elif any($history[]; .round >= $first.round and .round <= $last.round and (started_in_window | not)) then
          $last | strip_cumulative_totals
        else
          ($history | map(select(.round < $first.round))) as $earlier
          | $earlier[-1] as $baseline
          | if $baseline != null then
              if ($baseline.started_at | text_or_null) == null then $last | strip_cumulative_totals
              else $last | usage_delta($earlier; $baseline) end
            elif ($first.resumed_session | text_or_null) != null
              and (($first.session | text_or_null) == null or $first.session == $first.resumed_session) then
              $last | strip_cumulative_totals
            else $last end
        end;
    def cost_of($backend; $money):
      ($backend | basis_of) as $basis
      | if $basis == null then null
        else { ($backend | field_of): {
          usd: ($money | map(.usd) | add // 0 | r6),
          basis: $basis,
          complete: ($money | map(.complete) | all) } }
        end;
    [ .[] | objects | .stage as $stage | .subscription as $record | .summary | objects
      | select((.backend | text_or_null) != null)
      | select($backend == "" or .backend == $backend)
      | ((.subscription_id | text_or_null) // $record.subscription_id) as $subscription
      # Only use the validated context for the account on the round summary.
      | (if $subscription == $record.subscription_id then ($record.context_key | text_or_null) else null end) as $context
      | . + { stage: $stage, used: models_used, money: money,
              group: (if (.backend | cumulative) and (.session | text_or_null) != null
                      then ["session", $stage, .backend, .session, $subscription, $context]
                      else ["round", $stage, .backend, .round] end) } ] as $history
    | ($history | map(select(started_in_window))) as $rounds
    | ($history | group_by(.group) | map(period_usage)) as $latest
    | [ $rounds | group_by(.backend)[] | . as $group | .[0].backend as $b
        | ($latest | map(select(.backend == $b))) as $counted
        | { backend: $b,
            models: ([$group[].used[].model] | unique | map(. as $m | {
              model: $m,
              rounds: ([$group[] | select(any(.used[]; .model == $m))] | length),
              tokens: ([$counted[].used[] | select(.model == $m) | .tokens] | add_tokens | ordered_tokens) })),
            rounds: ($group | length),
            tokens: ([$counted[].used[].tokens] | add_tokens | ordered_tokens),
            cost: cost_of($b; [$counted[].money]) }
          + (if any($counted[]; .tokens_complete == false) then {tokens_complete: false} else {} end) ] as $backends
    | { schema: 1,
        repo: ($repo | text_or_null),
        since: $since,
        backends: $backends,
        totals: ([$backends[].cost | objects | to_entries[].value] | group_by(.basis)
                 | map({basis: .[0].basis, usd: (map(.usd) | add | r6), complete: (map(.complete) | all)})) }'
}

usage_live_json() {
  local mode=$1 target text observed
  while IFS= read -r target; do
    [ -n "$target" ] || continue
    observed=$(summary_now)
    if [ "$mode" = route ]; then
      text=$(usage_route_text "$target" < /dev/null) || true
    elif has_adapter "$target"; then
      text=$( ( load_adapter "$target"; backend_usage "$target" ) < /dev/null ) || true
    else
      text="$target: no adapter"
    fi
    # shellcheck disable=SC2016
    jq -n -c --arg backend "${target%%@*}" --arg route "$target" --arg mode "$mode" --arg text "$text" \
      --arg observed "$observed" \
      '{backend: $backend} + (if $mode == "route" then {route: $route} else {} end) + {text: $text, observed_at: $observed}'
  done
}

usage_report_text() {
  # shellcheck disable=SC2016
  jq -r '
    def usd2: (. * 100 | round) as $c | "\(($c - ($c % 100)) / 100).\(if ($c % 100) < 10 then "0" else "" end)\($c % 100)";
    def money_text: "\(.usd | usd2)\(if .complete then "" else " (lower bound)" end)";
    def token_text: if length == 0 then "none" else to_entries | map("\(.key) \(.value)") | join(", ") end;
    "repo: \(.repo // "all")",
    "since: \(.since)",
    (if (.backends | length) == 0 then "backends: none" else empty end),
    (.backends[]
      | "",
        .backend,
        "  rounds: \(.rounds)",
        "  tokens: \(.tokens | token_text)",
        (if .tokens_complete == false then "  Some token counts could not be determined for this period." else empty end),
        (.models[] | "  model \(.model): rounds \(.rounds), tokens \(.tokens | token_text)"),
        (if .cost == null then "  cost: none (subscription quota)"
         else .cost | to_entries[] | "  \(.key): \(.value | money_text) [\(.value.basis)]" end)),
    "",
    "totals:",
    (if (.totals | length) == 0 then "  none" else .totals[] | "  \(.basis): \(money_text)" end),
    "",
    "live quota:",
    (if (.live | length) == 0 then "  none"
     else .live[] | "\(.route // .backend) (observed_at \(.observed_at))", (.text | split("\n")[] | select(length > 0) | "  \(.)") end)'
}

cmd_usage_report() {
  local backend="" repo_arg="" all=0 json=0 since="" since_set=0 since_epoch since_utc scope="" report live
  local include_worktrees=0 common_dir="" listed=0 field checkout="" canonical worktrees=() targets=""
  while [ $# -gt 0 ]; do
    case $1 in
      --repo) [ $# -ge 2 ] || die 2 "--repo needs a value"; repo_arg=$2; shift 2 ;;
      --all) all=1; shift ;;
      --include-worktrees) include_worktrees=1; shift ;;
      --since) [ $# -ge 2 ] || die 2 "--since needs a value"; since=$2; since_set=1; shift 2 ;;
      --json) json=1; shift ;;
      -h|--help) usage; exit 0 ;;
      -*) die 2 "unknown option: $1" ;;
      *) [ -z "$backend" ] || die 2 "too many arguments: $1"; backend=$1; shift ;;
    esac
  done
  [ "$all" = 0 ] || [ -z "$repo_arg" ] || die 2 "use --repo or --all, not both"
  [ "$all" = 0 ] || [ "$include_worktrees" = 0 ] || die 2 "--include-worktrees cannot be used with --all"
  [ -z "$backend" ] || valid_backend "$backend" || die 2 "bad backend: $backend"
  if [ "$since_set" = 0 ]; then since=$(usage_week_ago) || die 2 "cannot compute the default date"; fi
  since_epoch=$(usage_date_epoch "$since") || die 2 "bad date: $since (use YYYY-MM-DD)"
  since_utc=$(epoch_time "$since_epoch")
  [ -n "$since_utc" ] || die 2 "bad date: $since (use YYYY-MM-DD)"
  need_jq
  if [ -n "${AI_IMPL_ROUTES_JSON+x}" ]; then
    load_implementer_routes || exit 2
    targets=$(usage_route_targets "$backend") || exit "$?"
  fi
  if [ "$all" = 0 ]; then
    resolve_repo "${repo_arg:-$PWD}"
    scope=$REPO
  fi
  if [ "$include_worktrees" = 1 ]; then
    common_dir=$(git_common_dir "$scope") || die 2 "cannot resolve the Git common directory for $scope"
    # The sentinel preserves Git's exit status without putting its NUL-delimited paths in a variable.
    while IFS= read -r -d '' field; do
      case $field in
        'worktree '*) checkout=${field#worktree } ;;
        prunable|prunable\ *) checkout="" ;;
        '')
          # A stale registration may point to a path now occupied by a different repository.
          if [ -n "$checkout" ] && canonical=$(cd "$checkout" 2>/dev/null && pwd -P) &&
            [ -e "$canonical/.git" ] &&
            { [ "$canonical" = "$scope" ] || [ "$(git_common_dir "$canonical")" = "$common_dir" ]; }; then
            worktrees+=("$canonical")
          fi
          checkout=""
          ;;
        'impl list complete') listed=1 ;;
      esac
    done < <(git -C "$scope" worktree list --porcelain -z && printf 'impl list complete\0')
    [ "$listed" = 1 ] || die 2 "cannot list worktrees for $scope"
  fi
  resolve_state_root
  report=$(usage_rounds "$scope" "$common_dir" ${worktrees[@]+"${worktrees[@]}"} |
    usage_report_json "$scope" "$since" "$since_utc" "$backend") ||
    die 2 "cannot build the usage report"
  if [ -n "$targets" ]; then
    live=$(printf '%s\n' "$targets" | usage_live_json route | jq -s -c .)
  elif [ -n "$backend" ]; then
    live=$(printf '%s\n' "$backend" | usage_live_json backend | jq -s -c .)
  else
    live=$(jq -r '.backends[].backend' <<< "$report" | usage_live_json backend | jq -s -c .)
  fi
  report=$(jq -c --argjson live "$live" '. + {live: $live}' <<< "$report")
  if [ "$json" = 1 ]; then
    printf '%s\n' "$report"
  else
    usage_report_text <<< "$report"
  fi
  exit 0
}

usage_route_select() {
  PICK_TARGET=$1 PICK_ROUTE_INDEX="" SUBSCRIPTION_ID="" SUBSCRIPTION_NAME=""
  SUBSCRIPTION_SETTINGS="" SUBSCRIPTION_CONTEXT_KEY="" SUBSCRIPTION_BIND_PROBLEM=""
  subscription_route_parse "$1" || die 2 "bad usage target: $1 (use BACKEND or BACKEND@ACCOUNT)"
  BACKEND=$ROUTE_BACKEND
  select_route_target
}

usage_route_targets() {
  case $1 in
    '') route_targets "" "$IMPLEMENTER_ROUTES" ;;
    *@*) usage_route_select "$1"; printf '%s\n' "$PICK_TARGET" ;;
    *) route_targets "" "$IMPLEMENTER_ROUTES" | awk -v backend="$1" '$0 == backend || index($0, backend "@") == 1' ;;
  esac
}

usage_route_block() {
  if [ -n "$SUBSCRIPTION_ID" ]; then pick_account_snapshot || return 2; fi
  bind_route_adapter || return "$?"
  backend_usage "$BACKEND"
}

usage_route_text() (
  local rc=0 line
  usage_route_select "$1"
  capture_adapter usage_route_block || rc=$?
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    case $line in
      "$PICK_TARGET: "*) line=${line#"$PICK_TARGET: "} ;;
      "$BACKEND: "*) line=${line#"$BACKEND: "} ;;
    esac
    printf '%s: %s\n' "$PICK_TARGET" "$line"
  done <<< "$ADAPTER_OUT"
  exit "$rc"
)

usage_routes() {
  local target code=0
  while IFS= read -r target; do
    usage_route_text "$target" < /dev/null || code=2
  done <<< "$1"
  exit "$code"
}

cmd_usage() {
  local backends backend code=0 rc targets
  if usage_report_wanted "$@"; then cmd_usage_report "$@"; fi
  case ${1:-} in -h|--help) usage; exit 0 ;; -*) die 2 "unknown option: $1" ;; esac
  [ $# -le 1 ] || { usage >&2; exit 2; }
  if [ -n "${AI_IMPL_ROUTES_JSON+x}" ]; then
    load_implementer_routes || exit 2
    targets=$(usage_route_targets "${1:-}") || exit "$?"
    [ -n "$targets" ] || [ $# = 1 ] || die 2 "no backend given and AI_IMPL_ROUTES_JSON has no routes"
    if [ -n "$targets" ]; then usage_routes "$targets"; fi
  fi
  if [ $# = 1 ]; then
    reject_named_target_without_routes "$1" "usage target"
    backends=$1
  else
    backends=$(printf '%s' "${AI_IMPL_CHAIN:-}" | tr -d '[:space:]' | tr ',' ' ')
  fi
  [ -n "$backends" ] || die 2 "no backend given and AI_IMPL_CHAIN is empty"
  for backend in $backends; do
    if ! has_adapter "$backend"; then
      echo "$backend: no adapter"
      code=2
      continue
    fi
    rc=0
    ( load_adapter "$backend"; backend_usage "$backend" ) || rc=$?
    [ "$rc" = 0 ] || code=2
  done
  exit "$code"
}

main() {
  local cmd=${1:-}
  case $cmd in
    run) shift; cmd_run "$@" ;;
    resume) shift; cmd_resume "$@" ;;
    changes) shift; cmd_changes "$@" ;;
    workspace) shift; cmd_workspace "$@" ;;
    status) shift; cmd_status "$@" ;;
    logs) shift; cmd_logs "$@" ;;
    stages) shift; cmd_stages "$@" ;;
    prune) shift; cmd_prune "$@" ;;
    check) shift; cmd_check "$@" ;;
    capabilities)
      [ "$#" = 2 ] && [ "$2" = --json ] || die 2 "usage: impl capabilities --json"
      need_jq
      local ver commit
      ver=$(orchestrator_version_number "$IMPL_HOME")
      commit=$(orchestrator_git_commit "$IMPL_HOME")
      jq -n -c --arg v "$ver" --arg c "$commit" \
        '{schema: 1, implementerRoutes: 1, version: $v, commit: (if $c == "" then null else $c end)}'
      ;;
    --version)
      [ "$#" = 1 ] || die 2 "usage: impl --version"
      print_orchestrator_version "$PROG" "$IMPL_HOME"
      exit 0
      ;;
    usage) shift; cmd_usage "$@" ;;
    plan) shift; cmd_plan "$@" ;;
    -h|--help|help) usage; exit 0 ;;
    '') usage >&2; exit 2 ;;
    *) usage >&2; die 2 "unknown command: $cmd" ;;
  esac
}
