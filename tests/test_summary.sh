#!/bin/bash

assert_jq() {
  local file=$1 expr=$2 want=$3 label=${4:-$2} got
  got=$(jq -r "$expr" "$file") || fail "jq failed on $file ($expr)"
  assert_eq "$want" "$got" "$label"
}

test_summary_ok_round() {
  local rc=0 sdir sid rjson sjson
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  sid=${sdir##*/}
  rjson="$sdir/round-1/summary.json"
  sjson="$sdir/summary.json"
  assert_file "$rjson"
  assert_file "$sjson"
  jq -e '.' "$rjson" >/dev/null || fail "invalid round json"
  jq -e '.' "$sjson" >/dev/null || fail "invalid stage json"
  assert_jq "$rjson" '.schema' '1' "round schema"
  assert_jq "$rjson" '.stage_id' "$sid" "round stage_id"
  assert_jq "$rjson" '.round' '1' "round number"
  assert_jq "$rjson" '.backend' 'stub' "round backend"
  assert_jq "$rjson" '.model.requested' 'x' "model requested"
  assert_jq "$rjson" '.model.resolved' 'stub/x' "model resolved"
  assert_jq "$rjson" '.effort.requested' 'low' "effort requested"
  assert_jq "$rjson" '.effort.applied' 'low' "effort applied"
  assert_jq "$rjson" '.effort.limit == null' 'true' "effort limit null"
  assert_jq "$rjson" '.effort.clamped' 'false' "effort clamped"
  assert_jq "$rjson" '.effort.note' 'stub effort low' "effort note"
  assert_jq "$rjson" '.status' 'ok' "round status"
  assert_jq "$rjson" '.provider_status' 'ok' "round provider_status"
  assert_jq "$rjson" '.child_exit' '0' "child_exit"
  assert_jq "$rjson" '.models' 'stub/model' "models"
  assert_jq "$rjson" '.session' 'stub-session-1' "session"
  assert_jq "$rjson" '.resumed_session == null' 'true' "resumed_session null"
  assert_jq "$rjson" '.notes | length' '1' "notes len"
  assert_jq "$rjson" '.notes[0]' 'stub_note: ok' "notes[0]"
  assert_jq "$rjson" '.fallbacks | length' '0' "fallbacks len"
  assert_jq "$rjson" '.started_at | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")' 'true' "started_at iso"
  assert_jq "$rjson" '.ended_at | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")' 'true' "ended_at iso"
  assert_jq "$sjson" '.schema' '1' "stage schema"
  assert_jq "$sjson" '.stage_id' "$sid" "stage stage_id"
  assert_jq "$sjson" '.repo' "$TEST_TMP/repo" "stage repo"
  assert_jq "$sjson" '.task == null' 'true' "stage task null"
  assert_jq "$sjson" '.rounds | tojson' '[1]' "stage rounds"
  assert_jq "$sjson" '.sessions | length' '1' "stage sessions len"
  assert_jq "$sjson" '.sessions[0].backend' 'stub' "session backend"
  assert_jq "$sjson" '.sessions[0].session' 'stub-session-1' "session id"
  assert_jq "$sjson" '.skipped | length' '0' "skipped len"
  assert_jq "$sjson" '.final_status' 'ok' "stage final_status"
  assert_jq "$sjson" '.exit_code' '0' "stage exit_code"
  assert_jq "$sjson" '.reason' 'ok' "stage reason"
  assert_jq "$sjson" '.updated_at | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")' 'true' "updated_at iso"
}

test_summary_clamp() {
  local rc=0 sdir rjson
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_LIMITS=stub:medium impl_run --pick stub:x:max || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  rjson="$sdir/round-1/summary.json"
  assert_file "$rjson"
  assert_jq "$rjson" '.effort.requested' 'max' "effort requested"
  assert_jq "$rjson" '.effort.applied' 'medium' "effort applied"
  assert_jq "$rjson" '.effort.limit' 'medium' "effort limit"
  assert_jq "$rjson" '.effort.clamped' 'true' "effort clamped"
}

test_summary_cost() {
  local rc=0 sdir rjson sjson notes
  impl_env
  make_repo "$TEST_TMP/repo"
  notes='est_go_usage_usd (session so far, Go list prices): 0.04\nest_deepseek_cost_usd (session so far, peak prices): 0.5\napi_equivalent_cost_usd (not billed on the Pro plan): null\ntokens: in 96426, cache_read 141773, out 1715, thinking 705'
  STUB_NOTES="$notes" impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  rjson="$sdir/round-1/summary.json"
  sjson="$sdir/summary.json"
  assert_file "$rjson"
  assert_jq "$rjson" '.cost.est_go_usage_usd' '0.04' "est_go_usage_usd value"
  assert_jq "$rjson" '.cost.est_go_usage_usd | type' 'number' "est_go_usage_usd number"
  assert_jq "$rjson" '.cost.est_deepseek_cost_usd' '0.5' "est_deepseek_cost_usd value"
  assert_jq "$rjson" '.cost.est_deepseek_cost_usd | type' 'number' "est_deepseek_cost_usd number"
  assert_jq "$rjson" '.cost | has("api_equivalent_cost_usd") and .api_equivalent_cost_usd == null' 'true' "api_equivalent_cost_usd null"
  assert_jq "$rjson" '.cost.tokens' 'in 96426, cache_read 141773, out 1715, thinking 705' "agy tokens"
  assert_jq "$sjson" '.sessions[0].est_go_usage_usd' '0.04' "stage session cost"
}

test_summary_cost_unknown_total() {
  local rc=0 sdir rjson
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_NOTES='est_go_usage_usd (session so far, Go list prices): unknown\nest_go_usage_priced_usd (session so far, Go list prices): 0.3\nest_go_usage_complete: false' \
    impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  rjson="$sdir/round-1/summary.json"
  assert_jq "$rjson" '.cost | has("est_go_usage_usd") and .est_go_usage_usd == null' 'true' "total null"
  assert_jq "$rjson" '.cost.est_go_usage_priced_usd' '0.3' "priced subtotal"
  assert_jq "$rjson" '.cost.est_go_usage_complete' 'false' "complete flag"
  assert_jq "$sdir/summary.json" '.sessions[0].est_go_usage_complete' 'false' "stage session flag"
}

test_summary_quota_round() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_CHAIN=stub1,stub2 STUB_STUB1_OUTCOME=quota STUB_STUB1_SESSION=ses-1 STUB_STUB2_SESSION=ses-2 \
    impl_run --pick stub1:x:low --pick stub2:y:high || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_file "$sdir/round-1/summary.json"
  assert_file "$sdir/round-2/summary.json"
  assert_file "$sdir/summary.json"
  assert_jq "$sdir/round-1/summary.json" '.status' 'quota' "round-1 status"
  assert_jq "$sdir/round-1/summary.json" '.backend' 'stub1' "round-1 backend"
  assert_jq "$sdir/round-2/summary.json" '.status' 'ok' "round-2 status"
  assert_jq "$sdir/round-2/summary.json" '.backend' 'stub2' "round-2 backend"
  assert_jq "$sdir/round-2/summary.json" '.fallbacks[0]' 'fallback: stub1 quota -> stub2' "round-2 fallback"
  assert_jq "$sdir/summary.json" '.rounds | tojson' '[1,2]' "stage rounds"
  assert_jq "$sdir/summary.json" '.final_status' 'ok' "stage final_status"
  assert_jq "$sdir/summary.json" '.exit_code' '0' "stage exit_code"
  assert_jq "$sdir/summary.json" '.sessions | length' '2' "stage sessions len"
}

test_summary_no_round() {
  local rc=0 sdir sid
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_PRECHECK=9 impl_run --pick stub:x:low || rc=$?
  assert_eq 9 "$rc" "precheck run exit"
  assert_no_file "$STATE"

  rc=0
  impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "initial run exit"
  sdir=$(only_stage)
  sid=${sdir##*/}
  printf 'Fix it.\n' >"$TEST_TMP/fb.md"
  rc=0
  STUB_PRECHECK=9 "$IMPL" resume "$sid" "$TEST_TMP/fb.md" --pick stub:x:low >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" || rc=$?
  assert_eq 9 "$rc" "resume precheck exit"
  assert_file "$sdir/summary.json"
  assert_jq "$sdir/summary.json" '.final_status' 'quota' "stage final_status"
  assert_jq "$sdir/summary.json" '.exit_code' '9' "stage exit_code"
  assert_jq "$sdir/summary.json" '.rounds | tojson' '[1]' "stage rounds"
  assert_jq "$sdir/summary.json" '.skipped[0].backend' 'stub' "skipped backend"
  assert_jq "$sdir/summary.json" '.skipped[0].model' 'x' "skipped model"
  assert_jq "$sdir/summary.json" '.skipped[0].reason' 'precheck_quota' "skipped reason"
  assert_jq "$sdir/summary.json" '.reason' 'all_quota' "stage reason"
  assert_jq "$sdir/summary.json" '.skipped[0].detail' 'quota: exhausted, resets soon' "skipped detail"
}

test_summary_precheck_unknown_note() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_PRECHECK_OUT='quota: unknown (cannot read usage)' impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  grep -qxF 'WARNING: quota: unknown (cannot read usage)' "$TEST_TMP/out" || fail "unknown quota note missing: $(cat "$TEST_TMP/out")"
  assert_jq "$sdir/round-1/summary.json" '.notes | index("WARNING: quota: unknown (cannot read usage)") != null' 'true' "round note"
}

test_summary_score_null() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_MODEL=stub/unranked-model impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "unranked exit"
  sdir=$(only_stage)
  assert_jq "$sdir/round-1/summary.json" 'has("score") and .score == null' 'true' "unranked score null"
}

test_summary_score_ranked() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_MODEL=opencode-go/glm-5.3 impl_run --pick stub:mid:high || rc=$?
  assert_eq 0 "$rc" "ranked exit"
  sdir=$(only_stage)
  assert_jq "$sdir/round-1/summary.json" '.score' '32' "ranked score value"
  assert_jq "$sdir/round-1/summary.json" '.score | type' 'number' "ranked score number"
}

test_summary_discard_refused() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_OUTCOME=quota STUB_WRITES='a.txt=A' STUB_RUN='chmod 000 a.txt' impl_run --pick stub:x:low || rc=$?
  assert_eq 9 "$rc" "discard refused exit"
  sdir=$(only_stage)
  assert_file "$sdir/round-1/summary.json"
  assert_file "$sdir/summary.json"
  assert_jq "$sdir/round-1/summary.json" '.status' 'quota' "round status"
  assert_jq "$sdir/round-1/summary.json" '.disposition' 'refused' "round disposition"
  assert_jq "$sdir/round-1/summary.json" '.fallbacks | any(startswith("fallback: stub quota -> stopped, could not discard"))' 'true' "stopped fallback"
  assert_jq "$sdir/summary.json" '.final_status' 'kept' "stage final_status"
  assert_jq "$sdir/summary.json" '.published' 'false' "stage published"
  assert_jq "$sdir/summary.json" '.exit_code' '9' "stage exit_code"
  assert_jq "$sdir/summary.json" '.reason' 'workspace_kept' "stage reason"
  assert_jq "$sdir/summary.json" '.skipped | length' '0' "no skip for the final round"
  assert_eq workspace_kept "$(summary_value reason "$TEST_TMP/out")" "text reason"
  assert_no_file "$TEST_TMP/repo/a.txt"
}

test_summary_disposition() {
  local rc=0 sdir
  impl_env
  AI_IMPL_CHAIN=stub1,stub2
  make_repo "$TEST_TMP/repo"
  STUB_STUB1_OUTCOME=quota STUB_STUB2_WRITES='b.txt=B' impl_run --pick stub1:x:low --pick stub2:y:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_jq "$sdir/round-1/summary.json" '.disposition' 'discarded' "quota round"
  assert_jq "$sdir/round-2/summary.json" '.disposition' 'published' "ok round"
}

test_summary_skips_and_resume_session() {
  local rc=0 sdir sid
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_CHAIN=stub1,stub2,stub AI_IMPL_LIMITS=stub1:high \
    STUB_STUB1_VARIANTS=max STUB_STUB2_CHECK_RC=4 \
    STUB_STUB_SESSION=ses-shared \
    STUB_STUB_NOTES='est_go_usage_usd (session so far, Go list prices): 0.04' \
    impl_run --pick stub1:m1:high --pick stub2:m2:low --pick stub:m3:low || rc=$?
  assert_eq 0 "$rc" "run exit"
  sdir=$(only_stage)
  sid=${sdir##*/}
  assert_jq "$sdir/summary.json" '.skipped | length' '2' "two skips"
  assert_jq "$sdir/summary.json" '.skipped[0].reason' 'no_variant_within_limit' "skip 0 reason"
  assert_jq "$sdir/summary.json" '.skipped[0].model' 'm1' "skip 0 model"
  assert_jq "$sdir/summary.json" '.skipped[1].reason' 'credentials_missing' "skip 1 reason"
  assert_jq "$sdir/summary.json" '.skipped[1].model' 'm2' "skip 1 model"

  printf 'More work.\n' >"$TEST_TMP/fb.md"
  rc=0
  STUB_NOTES='est_go_usage_usd (session so far, Go list prices): 0.12' \
    "$IMPL" resume "$sid" "$TEST_TMP/fb.md" --pick stub:m3:low >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" || rc=$?
  assert_eq 0 "$rc" "resume exit"
  assert_jq "$sdir/round-2/summary.json" '.resumed_session' 'ses-shared' "resumed_session"
  assert_jq "$sdir/summary.json" '.rounds | tojson' '[1,2]' "stage rounds"
  assert_jq "$sdir/summary.json" '.sessions | length' '1' "deduped session count"
  assert_jq "$sdir/summary.json" '.sessions[0].est_go_usage_usd' '0.12' "latest session cost"
}

test_summary_write_failure_still_prints() {
  local rc=0 realjq sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  mkdir -p "$TEST_TMP/bin"
  realjq=$(command -v jq)
  printf '#!/bin/bash\nfor a in "$@"; do [ "$a" = model_req ] && exit 2; done\nexec %q "$@"\n' "$realjq" >"$TEST_TMP/bin/jq"
  chmod +x "$TEST_TMP/bin/jq"
  STUB_WRITES='new.txt=hello' PATH="$TEST_TMP/bin:$PATH" impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  sdir=$(only_stage)
  assert_eq "${sdir##*/}" "$(summary_value stage_id "$TEST_TMP/out")" "stage_id line"
  grep -qxF "impl: WARNING: could not write $sdir/round-1/summary.json" "$TEST_TMP/err" || fail "warning: $(cat "$TEST_TMP/err")"
  assert_eq hello "$(cat "$TEST_TMP/repo/new.txt")" "published file"
  assert_jq "$sdir/summary.json" '.final_status' 'ok' "stage final_status"
  assert_file "$sdir/round-1/journal/stage-projection/applied"
  "$IMPL" workspace "${sdir##*/}" recover >"$TEST_TMP/recover.out" 2>"$TEST_TMP/recover.err" ||
    fail "recover: $(cat "$TEST_TMP/recover.out" "$TEST_TMP/recover.err")"
  assert_no_file "$sdir/round-1/journal"
  assert_no_file "$sdir/round-1/resolved"
  assert_jq "$sdir/round-1/summary.json" '.child_exit' '0' "recorded provider exit kept"
  assert_jq "$sdir/round-1/summary.json" '.cost | length' '0' "unavailable provider details stay unknown"
}
