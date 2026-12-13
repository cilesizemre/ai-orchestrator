#!/bin/bash

subfb_env() {
  impl_env
  make_repo "$TEST_TMP/repo"
  export AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/desktop"
  mkdir "$AI_ORCHESTRATOR_DATA_DIR"
  (
    umask 077
    jq -n '{subscriptions: (["work", "personal", "backup"] | map({
      id: ., name: ((.[0:1] | ascii_upcase) + .[1:]), backend: "deepseek", enabled: true,
      isDefault: false, showQuota: true, preLaunchCommand: null,
      configDir: ("~/deepseek-" + .), models: ["pro"],
      env: ({CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1"} +
        (if . == "work" then {AUTH_TOKEN: "fixture secret @@ token"} else {} end))
    }))}' >"$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  ) || fail "could not initialize subscription settings fixture"
  sed -E 's/^adapter_(check|resolve|quota_precheck|run|parse)\(\)/stub_adapter_\1()/' \
    "$REPO/tests/stub-adapter.sh" >"$IMPL_ADAPTER_DIR/deepseek.sh"
  cat >>"$IMPL_ADAPTER_DIR/deepseek.sh" <<'BASH'

BOUND_ACCOUNT=legacy

adapter_bind_subscription() {
  BOUND_ACCOUNT=$1
  if ! /bin/bash -c '[ -z "${SUBSCRIPTION_SETTINGS+x}" ]'; then
    : >"$TEST_TMP/escaped-snapshot"
    return 2
  fi
  jq -e --arg id "$BOUND_ACCOUNT" '.subscriptionId == $id' <<< "$SUBSCRIPTION_SETTINGS" >/dev/null || return 2
  SUBSCRIPTION_CONTEXT_KEY=$(jq -r '.configDir' <<< "$SUBSCRIPTION_SETTINGS" | shasum -a 256)
  SUBSCRIPTION_CONTEXT_KEY=${SUBSCRIPTION_CONTEXT_KEY%% *}
  jq -r '"\(.subscriptionId) \(.configDir)"' <<< "$SUBSCRIPTION_SETTINGS" >>"$TEST_TMP/binds"
}

adapter_check() {
  if [ "${SUBFB_EDIT_SETTINGS:-}" = 1 ] && [ "$BOUND_ACCOUNT" = work ]; then
    local data="$AI_ORCHESTRATOR_DATA_DIR/settings.json"
    jq '(.subscriptions[] | select(.id == "personal")).configDir = "~/different-personal"' "$data" >"$data.new"
    chmod 600 "$data.new"
    mv "$data.new" "$data"
  fi
  if [ "${SUBFB_DIAGNOSTICS:-}" = 1 ]; then jq -r '.env.AUTH_TOKEN' <<< "$SUBSCRIPTION_SETTINGS"; fi
  stub_adapter_check
}

adapter_resolve() { stub_adapter_resolve "$@"; }
adapter_quota_precheck() {
  if [ "${SUBFB_WORK_QUOTA_PICK:-}" = "$MODEL:$EFFORT_REQUESTED" ] && [ "$BOUND_ACCOUNT" = work ]; then
    echo "quota: Work pick exhausted"
    return 9
  fi
  stub_adapter_quota_precheck
}

bound_outcome() {
  local key="SUBFB_$(printf '%s' "$BOUND_ACCOUNT" | tr '[:lower:]' '[:upper:]')_OUTCOME"
  printf '%s\n' "${!key:-ok}"
}

adapter_run() {
  local STUB_OUTCOME STUB_WRITES
  STUB_OUTCOME=$(bound_outcome) STUB_WRITES="$BOUND_ACCOUNT.txt=$BOUND_ACCOUNT"
  printf '%s|%s\n' "$BOUND_ACCOUNT" "${2:-}" >>"$TEST_TMP/runs"
  stub_adapter_run "$@"
}

adapter_parse() {
  local STUB_OUTCOME STUB_SESSION=shared-1-id STUB_NOTES="" STUB_REPORT="implemented"
  STUB_OUTCOME=$(bound_outcome)
  if [ "${SUBFB_DIAGNOSTICS:-}" = 1 ]; then
    STUB_NOTES=$(jq -r '.env.AUTH_TOKEN' <<< "$SUBSCRIPTION_SETTINGS")
    STUB_REPORT=$STUB_NOTES
  fi
  stub_adapter_parse "$@"
}
BASH
  subfb_wire deepseek@work deepseek@personal deepseek@backup
  printf 'Please refine the result.\n' >"$TEST_TMP/feedback.md"
}

subfb_wire() {
  AI_IMPL_ROUTES_JSON=$(
    IMPL_HOME=$REPO
    # shellcheck source=/dev/null
    . "$IMPL_HOME/lib/subscription-routes.sh"
    subscription_routes_build "$@"
  )
  export AI_IMPL_ROUTES_JSON
}

subfb_run() {
  subfb_expect "${1:-0}" err impl_run \
    --pick deepseek@work:pro:low --pick deepseek@personal:pro:low --pick deepseek@backup:pro:low
}

subfb_resume() {
  local expected=$1
  shift
  subfb_expect "$expected" err2 fb_resume "$@"
}

subfb_expect() {
  local expected=$1 error_file=$2 rc=0
  shift 2
  "$@" || rc=$?
  if [ "$rc" != "$expected" ]; then
    cat "$TEST_TMP/$error_file" >&2
    fail "expected $1 to exit $expected, got $rc"
  fi
}

subfb_round() {
  local file=$1 id=$2 name=$3
  jq -e --arg id "$id" --arg name "$name" '
    .subscription_id == $id and .account_name == $name
  ' "$file" >/dev/null || fail "round summary has wrong account in $file"
}

subfb_update_settings() {
  local file="$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  (umask 077; jq "$@" "$file" >"$file.tmp")
  mv "$file.tmp" "$file"
}

subfb_run_work_flash() {
  subfb_env
  subfb_wire deepseek@work:low deepseek@personal
  subfb_update_settings '(.subscriptions[] | select(.id == "work") | .models) += ["flash"]'
  SUBFB_WORK_QUOTA_PICK=pro:low subfb_expect 0 err impl_run \
    --pick deepseek@work:pro:low --pick deepseek@work:flash:max --pick deepseek@personal:pro:medium
}

subfb_assert_flash_resume() {
  local stage=$1 sid=${1##*/}
  subfb_resume 0 "$sid" --saved-picks --dry-run --json
  jq -e '.would_run == "deepseek@work:flash:max"
    and [.picks[].pick] == ["deepseek@work:flash:max", "deepseek@personal:pro:medium"]
    and .picks[0].effort.used == "low"
    and .picks[0].session == {resume:true, id:"shared-1-id"}
    and .picks[1].session == {resume:false, id:null}' "$TEST_TMP/out2" >/dev/null ||
    fail "saved resume did not select the active Opus pick and its suffix"
  subfb_resume 0 "$sid" --saved-picks
  assert_eq 'shared-1-id' "$(cat "$stage/round-2/resume")" "continued the previous provider session"
  assert_eq 'stub/flash' "$(cat "$stage/round-2/model")" "continued with the original model"
  assert_eq 'low' "$(cat "$stage/round-2/effort")" "applied the current account cap"
}

test_impl_subscription_fallback_saved_picks_uses_exact_live_pick_after_quota_recovers() {
  local stage
  subfb_run_work_flash
  stage=$(only_stage)
  subfb_assert_flash_resume "$stage"
  assert_eq 'deepseek@work:flash:max' "$(jq -r .requested_pick "$stage/round-1/subscription.json")" "persisted requested, unclamped pick"
}

subfb_remove_round_pick() {
  local account_file="$1/round-1/subscription.json"
  jq 'del(.requested_pick)' "$account_file" >"$account_file.tmp" &&
    mv "$account_file.tmp" "$account_file" || fail "could not create pre-fix account metadata"
}

test_impl_subscription_fallback_saved_picks_reads_pre_fix_summary_requested_pick() {
  local stage
  subfb_run_work_flash
  stage=$(only_stage)
  subfb_remove_round_pick "$stage"
  subfb_assert_flash_resume "$stage"
}

test_impl_subscription_fallback_saved_picks_uses_account_when_pre_fix_pick_is_unknown() {
  local stage summary
  subfb_run_work_flash
  stage=$(only_stage)
  subfb_remove_round_pick "$stage"
  summary="$stage/round-1/summary.json"
  jq '.child_exit = null' "$summary" >"$summary.tmp" &&
    mv "$summary.tmp" "$summary" || fail "could not create reconstructed summary"
  subfb_resume 0 "${stage##*/}" --saved-picks --dry-run --json
  jq -e '.would_run == "deepseek@work:pro:low" and .picks[0].session.resume' "$TEST_TMP/out2" >/dev/null ||
    fail "old named round without requested-pick evidence lost account-level compatibility"
}

test_impl_subscription_fallback_saved_picks_does_not_attach_absent_exact_pick() {
  local stage sid
  subfb_run_work_flash
  stage=$(only_stage)
  sid=${stage##*/}
  STUB_PRECHECK=9 subfb_resume 9 "$sid" --pick deepseek@work:pro:low --pick deepseek@personal:pro:medium
  assert_no_file "$stage/round-2"
  subfb_resume 0 "$sid" --saved-picks --dry-run --json
  jq -e '.would_run == "deepseek@work:pro:low"
    and [.picks[].pick] == ["deepseek@work:pro:low", "deepseek@personal:pro:medium"]
    and all(.picks[]; .session == {resume:false, id:null})' "$TEST_TMP/out2" >/dev/null ||
    fail "saved resume attached an Opus session to a replacement pick"
  subfb_resume 0 "$sid" --saved-picks
  assert_eq '' "$(cat "$stage/round-2/resume")" "replacement pick started fresh"
  assert_eq 'stub/pro' "$(cat "$stage/round-2/model")" "preserved last explicit pick order"
}

test_impl_subscription_fallback_different_effort_fallback_starts_fresh() {
  local stage sid
  subfb_run_work_flash
  stage=$(only_stage)
  sid=${stage##*/}
  STUB_PRECHECK=9 subfb_resume 9 "$sid" \
    --pick deepseek@work:flash:max --pick deepseek@work:flash:high --pick deepseek@personal:pro:medium
  SUBFB_WORK_QUOTA_PICK=flash:max subfb_resume 0 "$sid" --saved-picks
  assert_eq '' "$(cat "$stage/round-2/resume")" "changed requested effort starts fresh on the same account"
  assert_eq 'deepseek@work:flash:high' "$(jq -r .requested_pick "$stage/round-2/subscription.json")"
}

test_impl_subscription_fallback_discards_work_and_separates_equal_provider_sessions() {
  local stage
  subfb_env
  SUBFB_WORK_OUTCOME=quota subfb_run
  stage=$(only_stage)
  assert_no_file "$TEST_TMP/repo/work.txt"
  assert_file "$TEST_TMP/repo/personal.txt"
  assert_file "$stage/round-1/reverted/work.txt"
  assert_eq $'work|\npersonal|' "$(cat "$TEST_TMP/runs")"
  grep -Fx 'fallback: deepseek@work quota -> deepseek@personal' "$TEST_TMP/out" >/dev/null || fail "missing named fallback"
  subfb_round "$stage/round-1/summary.json" work Work
  subfb_round "$stage/round-2/summary.json" personal Personal
  jq -e '([.sessions[] | [.backend, .subscription_id, .session]] ==
        [["deepseek", "work", "shared-1-id"], ["deepseek", "personal", "shared-1-id"]])
      and (.skipped == [{backend:"deepseek", model:"pro", reason:"quota", detail:null, subscription_id:"work", account_name:"Work"}])' \
    "$stage/summary.json" >/dev/null || fail "stage combined provider sessions or lost named skips"
  "$IMPL" status "${stage##*/}" --json |
    jq -e '.stages[0].last_round | .subscription_id == "personal" and .account_name == "Personal"' >/dev/null
}

test_impl_subscription_fallback_saved_picks_resumes_live_account_and_uses_suffix() {
  local stage sid picks
  subfb_env
  SUBFB_WORK_OUTCOME=quota subfb_run
  stage=$(only_stage)
  sid=${stage##*/}
  picks=$(cat "$stage/picks")
  subfb_resume 0 "$sid" --saved-picks --dry-run --json
  jq -e '.would_run == "deepseek@personal:pro:low"
    and (.reference | .subscription_id == "personal" and .session == "shared-1-id")
    and [.picks[] | .subscription_id] == ["personal", "backup"]
    and [.picks[] | .session.resume] == [true, false]' "$TEST_TMP/out2" >/dev/null ||
    fail "saved preview did not begin at the last live account"
  SUBFB_PERSONAL_OUTCOME=quota subfb_resume 0 "$sid" --saved-picks
  assert_eq $'work|\npersonal|\npersonal|shared-1-id\nbackup|' "$(cat "$TEST_TMP/runs")"
  assert_eq "$picks" "$(cat "$stage/picks")" "saved resume retains original order"
  assert_no_file "$TEST_TMP/repo/work.txt"
  assert_file "$TEST_TMP/repo/backup.txt"
  grep -Fx 'fallback: deepseek@personal quota -> deepseek@backup' "$TEST_TMP/out2" >/dev/null ||
    fail "saved account suffix did not fall through after quota"
}

test_impl_subscription_fallback_switch_and_context_drift_start_fresh() {
  local stage sid
  subfb_env
  SUBFB_WORK_OUTCOME=quota subfb_run
  stage=$(only_stage)
  sid=${stage##*/}
  subfb_resume 0 "$sid" --pick deepseek@work:pro:low
  assert_eq 'work|' "$(tail -1 "$TEST_TMP/runs")" "explicit switch starts fresh"
  assert_eq 'deepseek@work:pro:low' "$(cat "$stage/picks")" "explicit resume replaces saved picks"
  subfb_update_settings '(.subscriptions[] | select(.id == "work")) |= (.configDir = "~/drift" | .name = "Work New")'
  subfb_resume 0 "$sid" --saved-picks --dry-run --json
  jq -e '.picks[0].session == {resume:false, id:null}' "$TEST_TMP/out2" >/dev/null ||
    fail "profile drift still advertised a resumed session"
  subfb_resume 0 "$sid" --saved-picks
  assert_eq 'work|' "$(tail -1 "$TEST_TMP/runs")" "context drift starts fresh"
  subfb_resume 0 "$sid" --saved-picks
  assert_eq 'work|shared-1-id' "$(tail -1 "$TEST_TMP/runs")" "unchanged context continues"
  jq -e '[.sessions[] | select(.subscription_id == "work") | .account_name] == ["Work", "Work New"]' \
    "$stage/summary.json" >/dev/null || fail "identical textual IDs across contexts were merged"
}

test_impl_subscription_fallback_unrelated_discard_cannot_taint_matching_session() {
  local stage sid
  subfb_env
  subfb_run
  stage=$(only_stage)
  sid=${stage##*/}
  SUBFB_PERSONAL_OUTCOME=quota subfb_resume 9 "$sid" --pick deepseek@personal:pro:low
  assert_eq 'personal|' "$(tail -1 "$TEST_TMP/runs")"
  # Model a discarded round written by an older producer with an unsafe resume ID.
  printf 'shared-1-id\n' >"$stage/round-2/resume"
  subfb_resume 0 "$sid" --pick deepseek@work:pro:low
  assert_eq 'work|shared-1-id' "$(tail -1 "$TEST_TMP/runs")" "another account cannot taint Work"
  SUBFB_WORK_OUTCOME=quota subfb_resume 9 "$sid" --pick deepseek@work:pro:low
  subfb_resume 0 "$sid" --pick deepseek@work:pro:low
  assert_eq 'work|' "$(tail -1 "$TEST_TMP/runs")" "discarded same-account resume is tainted"
}

test_impl_subscription_fallback_saved_picks_checks_active_accounts_and_preserves_state() {
  local stage sid
  subfb_env
  SUBFB_WORK_OUTCOME=quota subfb_run
  stage=$(only_stage)
  sid=${stage##*/}
  subfb_wire deepseek@personal deepseek@backup
  subfb_update_settings '.subscriptions |= map(select(.id != "work"))'
  subfb_resume 0 "$sid" --saved-picks
  assert_eq 'personal|shared-1-id' "$(tail -1 "$TEST_TMP/runs")" "removed prefix does not block saved resume"
  subfb_update_settings '(.subscriptions[] | select(.id == "personal")).enabled = false'
  subfb_resume 2 "$sid" --saved-picks
  grep -F 'subscription personal is disabled' "$TEST_TMP/err2" >/dev/null || fail "missing selected account error"
  assert_no_file "$stage/round-4"
  assert_eq 3 "$(wc -l <"$TEST_TMP/runs" | tr -d ' ')" "no adapter run on invalid selection"
}

test_impl_subscription_fallback_does_not_retry_an_ordinary_failure() {
  local stage
  subfb_env
  SUBFB_WORK_OUTCOME=failed subfb_run 5
  stage=$(only_stage)
  assert_eq 'work|' "$(cat "$TEST_TMP/runs")"
  assert_no_file "$stage/round-2"
  jq -e '.reason == "child_failed" and .skipped == []' "$stage/summary.json" >/dev/null
}

test_impl_subscription_fallback_workspace_resolution_restores_account_fields() {
  local stage sid
  subfb_env
  STUB_FOREIGN=1 subfb_run 6
  stage=$(only_stage)
  sid=${stage##*/}
  assert_eq retained "$(cat "$stage/round-1/disposition")"
  rm "$stage/round-1/summary.json"
  "$IMPL" workspace "$sid" discard >"$TEST_TMP/out" 2>"$TEST_TMP/err" ||
    fail "could not resolve retained workspace"
  subfb_round "$stage/round-1/summary.json" work Work
  "$IMPL" status "$sid" --json |
    jq -e '.stages[0].last_round | .subscription_id == "work" and .account_name == "Work"' >/dev/null
}

test_impl_subscription_fallback_legacy_round_cannot_attach_to_named_route() {
  local stage sid saved
  subfb_env
  saved=$AI_IMPL_ROUTES_JSON
  unset AI_IMPL_ROUTES_JSON
  export AI_IMPL_CHAIN=deepseek
  subfb_expect 0 err impl_run --pick deepseek:pro:low
  stage=$(only_stage)
  sid=${stage##*/}
  assert_no_file "$stage/round-1/subscription.json"
  export AI_IMPL_ROUTES_JSON=$saved
  subfb_resume 0 "$sid" --pick deepseek@work:pro:low
  assert_eq $'legacy|\nwork|' "$(cat "$TEST_TMP/runs")"
  jq -e '[.sessions[] | .subscription_id] == [null, "work"]' "$stage/summary.json" >/dev/null
}

test_impl_subscription_fallback_snapshot_is_private_and_fixed_before_execution() {
  local stage
  subfb_env
  SUBSCRIPTION_SETTINGS='from-caller' SUBFB_DIAGNOSTICS=1 /bin/bash -ax "$IMPL" run "$TEST_TMP/prompt.md" \
    --repo "$TEST_TMP/repo" --pick deepseek@work:pro:low >"$TEST_TMP/out" 2>"$TEST_TMP/err" ||
    fail "could not run fixture with shell tracing and export enabled"
  stage=$(only_stage)
  assert_no_file "$TEST_TMP/escaped-snapshot"
  if grep -R -F 'fixture secret @@ token' "$stage" "$TEST_TMP/out" "$TEST_TMP/err"; then
    fail "account snapshot secret reached persisted state, output or trace"
  fi
  grep -F '[redacted]' "$TEST_TMP/out" >/dev/null || fail "opaque account secret was not replaced in report"
  SUBFB_EDIT_SETTINGS=1 SUBFB_WORK_OUTCOME=quota subfb_run
  assert_eq 'personal ~/deepseek-personal' "$(tail -1 "$TEST_TMP/binds")" "later bind keeps admission snapshot"
}
