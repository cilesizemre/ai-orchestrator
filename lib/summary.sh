# shellcheck shell=bash

ROUND_STARTED_AT=""
ROUND_ENDED_AT=""
ROUND_FB_START=0
SKIP_BACKENDS=()
SKIP_MODELS=()
SKIP_REASONS=()
SKIP_DETAILS=()
SKIP_SUBSCRIPTION_IDS=()
SKIP_ACCOUNT_NAMES=()

summary_now() {
  date -u '+%Y-%m-%dT%H:%M:%SZ'
}

summary_round_start() {
  ROUND_STARTED_AT=$(summary_now)
  printf '%s\n' "$ROUND_STARTED_AT" > "$1/started_at" || warn "cannot record the start time in $1/started_at"
}

summary_round_times() {
  ROUND_STARTED_AT=$1 ROUND_ENDED_AT=$2
}

summary_round_end() {
  ROUND_ENDED_AT=$(summary_now)
}

summary_fb_mark() {
  ROUND_FB_START=${#FALLBACK_LINES}
}

add_skip() {
  SKIP_BACKENDS+=("$1")
  SKIP_MODELS+=("$2")
  SKIP_REASONS+=("$3")
  SKIP_DETAILS+=("${4:-}")
  SKIP_SUBSCRIPTION_IDS+=("$SUBSCRIPTION_ID")
  SKIP_ACCOUNT_NAMES+=("$SUBSCRIPTION_NAME")
}

write_round_subscription() {
  local rdir=$1 tmp
  [ -n "$SUBSCRIPTION_ID" ] || return 0
  tmp=$(mktemp "$rdir/.subscription.json.XXXXXX") || return 1
  # shellcheck disable=SC2016
  if jq -nc --arg id "$SUBSCRIPTION_ID" --arg name "$SUBSCRIPTION_NAME" --arg context "$SUBSCRIPTION_CONTEXT_KEY" \
    --arg pick "$PICK_TARGET:$MODEL:$EFFORT_REQUESTED" '
    {schema: 1, subscription_id: $id, account_name: $name, context_key: $context, requested_pick: $pick}
  ' >"$tmp" && mv "$tmp" "$rdir/subscription.json"; then return 0; fi
  rm -f "$tmp"
  return 1
}

read_round_subscription() {
  local file=$1/subscription.json
  if [ ! -f "$file" ]; then echo '{}'; return 0; fi
  jq -cse '
    select(length == 1) | .[0]
    | select(
      type == "object" and .schema == 1
      and (.subscription_id | type == "string" and test("\\A[a-z0-9-]{1,64}\\z"))
      and (.account_name | type == "string" and length > 0)
      and (.context_key | type == "string" and test("\\A[A-Za-z0-9._-]{0,128}\\z"))
      and ((has("requested_pick") | not) or (.requested_pick | type == "string"
        and test("\\A[a-z0-9_-]+@[a-z0-9-]{1,64}:[^:\\r\\n]+:(low|medium|high|xhigh|max)\\z")))
    )
  ' "$file" 2>/dev/null
}

read_round_summary_pick() {
  local rdir=$1 round=${1##*/round-} backend=$2 id=$3
  # Workspace recovery can rebuild a summary from the resolved model and
  # applied effort. A summary with no recorded child exit is not pick evidence.
  # shellcheck disable=SC2016
  jq -rs --arg stage "$STAGE_ID" --arg backend "$backend" --arg id "$id" --arg round "$round" '
    select(length == 1) | .[0]
    | select(.schema == 1 and .stage_id == $stage and (.round | tostring) == $round
      and .backend == $backend and .subscription_id == $id
      and (.child_exit | type == "number")
      and (.model.requested | type == "string" and test("\\A[^:\\r\\n]+\\z"))
      and (.effort.requested | type == "string" and test("\\A(low|medium|high|xhigh|max)\\z")))
    | "\($backend)@\($id):\(.model.requested):\(.effort.requested)"
  ' "$rdir/summary.json" 2>/dev/null
}

round_public_subscription() {
  local record
  record=$(read_round_subscription "$1") || record='{}'
  jq -c 'if has("subscription_id") then {subscription_id, account_name} else {} end' <<< "$record"
}

summary_round_nums() {
  local d n
  for d in "$1"/round-*; do
    [ -d "$d" ] || continue
    n=${d##*/round-}
    case $n in ''|*[!0-9]*) continue ;; esac
    printf '%s\n' "$n"
  done | sort -n
}

max_round() {
  local n
  n=$(summary_round_nums "$1" | tail -n 1)
  printf '%s\n' "${n:-0}"
}

summary_write_warn() {
  warn "WARNING: could not write $1/summary.json"
}

write_round_summary() {
  local rdir=$1 reason=${2:-} target=${3:-$1/summary.json} score clamped=false fixed_allowed=false fb_slice tmp
  [ ! -d "$target" ] || return 1
  score=$(pick_score)
  if [ "$LIMIT_CLAMPED" = 1 ]; then clamped=true; fi
  if [ "$LIMIT_ALLOWS_FIXED" = 1 ]; then fixed_allowed=true; fi
  fb_slice=${FALLBACK_LINES:$ROUND_FB_START}
  tmp=$(mktemp "$rdir/.summary.json.XXXXXX") || return 1
  # Parse known cost lines (number or null) and agy tokens lines from O_NOTES into .cost.
  # shellcheck disable=SC2016
  if jq_redact -n \
    --arg stage_id "$STAGE_ID" \
    --arg round "$ROUND" \
    --arg backend "$BACKEND" \
    --arg subscription_id "$SUBSCRIPTION_ID" \
    --arg account_name "$SUBSCRIPTION_NAME" \
    --arg model_req "$MODEL" \
    --arg model_res "$A_MODEL" \
    --arg eff_req "$EFFORT_REQUESTED" \
    --arg eff_app "$A_EFFORT_APPLIED" \
    --arg eff_lim "$EFFORT_LIMIT" \
    --argjson clamped "$clamped" \
    --arg eff_kind "$A_EFFORT_KIND" \
    --argjson fixed_allowed "$fixed_allowed" \
    --arg eff_note "$(redacted_subscription_value "$A_EFFORT_NOTE")" \
    --arg score "$score" \
    --arg status "$O_STATUS" \
    --arg provider_status "$O_PROVIDER_STATUS" \
    --arg child_exit "$CHILD_RC" \
    --arg models "$(redacted_subscription_value "$O_MODELS")" \
    --arg session "$O_SESSION" \
    --arg resumed "$ROUND_RESUME" \
    --arg notes "$(redacted_subscription_value "$O_NOTES")" \
    --arg fallbacks "$fb_slice" \
    --arg started_at "$ROUND_STARTED_AT" \
    --arg ended_at "$ROUND_ENDED_AT" \
    --arg reason "$reason" \
    --arg disposition "$(cat "$rdir/disposition" 2>/dev/null || true)" \
    --arg resolved "$(cat "$rdir/resolved" 2>/dev/null || true)" \
    'include "redact";
    def opt: if . == "" then null else . end;
    def lines: split("\n") | map(select(length > 0));
    def parse_num:
      sub("^\\s+"; "") | sub("\\s+$"; "")
      | if test("^-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?$") then tonumber else null end;
    def parse_bool: sub("^\\s+"; "") | sub("\\s+$"; "") | if . == "true" then true elif . == "false" then false else null end;
    def extract_cost:
      [ .[]
        | if test("^(est_go_usage_usd|est_go_usage_priced_usd|est_deepseek_cost_usd|est_deepseek_priced_usd|api_equivalent_cost_usd)( \\([^)]*\\))?:") then
            capture("^(?<key>est_go_usage_usd|est_go_usage_priced_usd|est_deepseek_cost_usd|est_deepseek_priced_usd|api_equivalent_cost_usd)(?: \\([^)]*\\))?:\\s*(?<val>.*)$")
            | { key: .key, value: (.val | parse_num) }
          elif test("^(est_go_usage_complete|est_deepseek_complete):") then
            capture("^(?<key>est_go_usage_complete|est_deepseek_complete):\\s*(?<val>.*)$")
            | { key: .key, value: (.val | parse_bool) }
          elif test("^tokens:") then
            { key: "tokens", value: sub("^tokens:\\s*"; "") }
          else empty end
      ] | from_entries;
    ($notes | lines) as $note_lines |
    {
      schema: 1,
      stage_id: $stage_id,
      round: ($round | tonumber),
      backend: $backend,
      model: { requested: $model_req, resolved: $model_res },
      effort: {
        requested: $eff_req,
        applied: ($eff_app | opt),
        limit: ($eff_lim | opt),
        clamped: $clamped,
        note: $eff_note,
        kind: ($eff_kind | opt),
        fixed_allowed: $fixed_allowed
      },
      score: (if ($score | test("^[0-9]+$")) then ($score | tonumber) else null end),
      status: $status,
      provider_status: ($provider_status | opt),
      disposition: ($disposition | opt),
      resolved: ($resolved | opt),
      child_exit: (if $child_exit == "" then null else ($child_exit | tonumber) end),
      models: $models,
      session: ($session | opt),
      resumed_session: ($resumed | opt),
      cost: ($note_lines | extract_cost),
      notes: ($note_lines | map(redact)),
      fallbacks: ($fallbacks | lines | map(redact)),
      started_at: ($started_at | opt),
      ended_at: ($ended_at | opt),
      reason: ($reason | opt)
    } + (if $subscription_id == "" then {} else
      {subscription_id: $subscription_id, account_name: $account_name} end)
    ' > "$tmp"; then
    mv -f "$tmp" "$target"
  else
    rm -f "$tmp"
    return 1
  fi
}

mark_round_resolved() {
  local rdir=$1 source=${2:-$1/summary.json} tmp
  [ ! -d "$rdir/summary.json" ] || return 1
  tmp=$(mktemp "$rdir/.summary.json.XXXXXX") || return 1
  if jq \
    --arg disposition "$(cat "$rdir/disposition" 2>/dev/null || true)" \
    --arg resolved "$(cat "$rdir/resolved" 2>/dev/null || true)" \
    'def opt: if . == "" then null else . end;
      .disposition = ($disposition | opt) | .resolved = ($resolved | opt)' "$source" > "$tmp"; then
    mv "$tmp" "$rdir/summary.json"
  else
    rm -f "$tmp"
    return 1
  fi
}

last_round_file() {
  local n
  n=$(summary_round_nums "$SDIR" | tail -n 1)
  [ -n "$n" ] || return 0
  cat "$SDIR/round-$n/$1" 2>/dev/null || true
}

stage_task() {
  [ -f "$SDIR/task" ] || return 0
  tr -d '[:space:]' < "$SDIR/task"
}

write_stage_summary() {
  local final_status=$1 exit_code=$2 reason=$3
  [ -n "$SDIR" ] && [ -d "$SDIR" ] || return 0
  [ ! -d "$SDIR/summary.json" ] || return 1
  local n rounds_num=() round_files=() skip_args=() rounds_str="" round_summaries="[]" prev_skipped="[]" i tmp
  local contexts="" recorded context
  while IFS= read -r n; do
    [ -n "$n" ] || continue
    rounds_num+=("$n")
    if [ -f "$SDIR/round-$n/summary.json" ]; then
      round_files+=("$SDIR/round-$n/summary.json")
      if [ -f "$SDIR/round-$n/subscription.json" ]; then
        recorded=$(read_round_subscription "$SDIR/round-$n") || recorded='{}'
        context=$(jq -r '.context_key // empty' <<< "$recorded")
        if [ -n "$context" ]; then contexts="$contexts$n:$context"$'\n'; fi
      fi
    fi
  done < <(summary_round_nums "$SDIR")
  if [ "${#rounds_num[@]}" -gt 0 ]; then
    rounds_str=$(printf '%s\n' "${rounds_num[@]}")
  fi
  if [ "${#round_files[@]}" -gt 0 ]; then
    round_summaries=$(jq -c -s '.' "${round_files[@]}" 2>/dev/null) || round_summaries="[]"
  fi
  if [ -f "$SDIR/summary.json" ]; then
    prev_skipped=$(jq -c 'if (.skipped | type) == "array" then .skipped else [] end' "$SDIR/summary.json" 2>/dev/null) || prev_skipped="[]"
    [ -n "$prev_skipped" ] || prev_skipped="[]"
  fi
  for ((i = 0; i < ${#SKIP_BACKENDS[@]}; i++)); do
    skip_args+=( "${SKIP_BACKENDS[$i]}" "${SKIP_MODELS[$i]}" "${SKIP_REASONS[$i]}" "${SKIP_DETAILS[$i]}"
      "${SKIP_SUBSCRIPTION_IDS[$i]}" "${SKIP_ACCOUNT_NAMES[$i]}" )
  done
  tmp=$(mktemp "$SDIR/.summary.json.XXXXXX") || return 1
  # Merge the latest cost only within the same provider session and credential context.
  # shellcheck disable=SC2016
  if jq_redact -n \
    --arg stage_id "$STAGE_ID" \
    --arg repo "$REPO" \
    --arg task "$(stage_task)" \
    --arg rounds_str "$rounds_str" \
    --arg final_status "$final_status" \
    --arg exit_code "$exit_code" \
    --arg reason "$reason" \
    --arg disposition "$(last_round_file disposition)" \
    --arg resolved "$(last_round_file resolved)" \
    --arg updated_at "$(summary_now)" \
    --argjson round_summaries "$round_summaries" \
    --arg contexts "$contexts" \
    --argjson prev_skipped "$prev_skipped" \
    'include "redact";
    def account($id; $name):
      if ($id // "") == "" then {} else {subscription_id: $id, account_name: $name} end;
    ($contexts | split("\n") | map(select(length > 0) | split(":") | {key: .[0], value: .[1]})
      | from_entries) as $round_contexts |
    def merge_sessions:
      reduce .[] as $r ([];
        if ($r.session // "") == "" then .
        else
          ($round_contexts[$r.round | tostring]) as $context
          | . as $acc
          | ([range($acc | length) | select(
              $acc[.].backend == $r.backend and $acc[.].session == $r.session
              and $acc[.].subscription_id == $r.subscription_id and $acc[.].context == $context
            )] | first) as $i
          | account($r.subscription_id; $r.account_name) as $account
          | if $i == null then . + [({backend: $r.backend, session: $r.session, context: $context} + $account + ($r.cost // {}))]
            else .[$i] = (.[$i] + $account + ($r.cost // {}))
            end
        end) | map(del(.context));
    {
      schema: 1,
      stage_id: $stage_id,
      repo: $repo,
      task: (if $task == "" then null else $task end),
      rounds: ($rounds_str | split("\n") | map(select(length > 0) | tonumber)),
      sessions: ($round_summaries | merge_sessions),
      skipped: ($prev_skipped + [
        range(0; ($ARGS.positional | length); 6)
        | { backend: $ARGS.positional[.], model: $ARGS.positional[. + 1], reason: $ARGS.positional[. + 2],
            detail: ($ARGS.positional[. + 3] | if . == "" then null else redact end) }
          + account($ARGS.positional[. + 4]; $ARGS.positional[. + 5])
      ]),
      final_status: $final_status,
      exit_code: ($exit_code | tonumber),
      reason: $reason,
      disposition: (if $disposition == "" then null else $disposition end),
      published: ($disposition == "published"),
      resolved: (if $resolved == "" then null else $resolved end),
      updated_at: $updated_at
    }
    ' --args ${skip_args[@]+"${skip_args[@]}"} > "$tmp"; then
    mv "$tmp" "$SDIR/summary.json"
  else
    rm -f "$tmp"
    return 1
  fi
}
