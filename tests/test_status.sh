#!/bin/bash

st_cmd() {
  "$IMPL" status "$@" >"$TEST_TMP/st.out" 2>"$TEST_TMP/st.err"
}

st_has() {
  grep -qxF -- "$1" "$TEST_TMP/st.out" || fail "missing [$1] in: $(cat "$TEST_TMP/st.out" "$TEST_TMP/st.err")"
}

st_json() {
  jq -e "$1" "$TEST_TMP/st.out" >/dev/null || fail "json check [$1] failed on: $(cat "$TEST_TMP/st.out" "$TEST_TMP/st.err")"
}

st_stage_id() {
  summary_value stage_id "$TEST_TMP/out"
}

st_tree() {
  find "$STATE" | LC_ALL=C sort
}

st_lock() { printf '%s\n' "$TEST_TMP/repo/.git/ai-impl.lock"; }

st_start_of() { TZ=UTC LC_ALL=C ps -o lstart= -p "$1"; }

st_write_owner() {
  mkdir -p "$(st_lock)"
  printf 'pid %s\npid_start %s\nhost %s\ncommand resume\nstage %s\nstarted 2026-01-02 03:04:05\n' \
    "$1" "$2" "$(lock_host)" "$3" >"$(st_lock)/owner"
  cp "$(st_lock)/owner" "$TEST_TMP/owner.before"
}

st_assert_lock_kept() {
  cmp -s "$TEST_TMP/owner.before" "$(st_lock)/owner" || fail "owner file changed"
  assert_no_file "$(st_lock).reclaim"
}

st_minutes_ago() {
  date -v-"$1"M +%Y%m%d%H%M.%S 2>/dev/null || date -d "-$1 minutes" +%Y%m%d%H%M.%S
}

test_status_ok_run() {
  local id before rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:low
  id=$(st_stage_id)
  assert_eq stub:x:low "$(cat "$STATE/$id/picks")" "recorded picks"
  assert_eq true "$(jq -r .published "$STATE/$id/summary.json")" "stage published"
  before=$(st_tree)
  (cd / && "$IMPL" status "$id" >"$TEST_TMP/st.out" 2>"$TEST_TMP/st.err") || rc=$?
  assert_eq 0 "$rc" "status exit: $(cat "$TEST_TMP/st.err")"
  st_has "repo: $TEST_TMP/repo"
  st_has "lock: free"
  st_has "stage_id: $id"
  st_has "rounds: 1"
  st_has "round: 1"
  st_has "backend: stub"
  st_has "model: stub/x"
  st_has "effort: low"
  st_has "status: ok"
  st_has "disposition: published"
  st_has "final_status: ok"
  st_has "exit_code: 0"
  st_has "reason: ok"
  st_has "workspace: none"
  st_has "running: no"
  st_has "next: review: impl changes $id"
  if grep -q '^provider_status:' "$TEST_TMP/st.out"; then fail "provider_status shown though it matches"; fi
  st_cmd "$id" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  st_json '.schema == 1'
  jq -e --arg repo "$TEST_TMP/repo" --arg id "$id" '
    .repo == $repo and .lock.held == false and .lock.stale == false and .lock.owner == null
    and (.stages | length) == 1
    and (.stages[0] | keys) == (["allow", "created_at", "exit_code", "final_status", "last_round", "next_action", "picks",
      "reason", "repo", "rounds", "running", "stage_id", "task", "unfinished_publish", "updated_at", "workspace_kept", "workspace_state"])
    and (.stages[0].last_round | keys) == (["backend", "disposition", "effort", "model", "provider_status", "resolved", "round", "status"])
    and .stages[0].stage_id == $id and .stages[0].repo == $repo and .stages[0].task == null
    and .stages[0].rounds == 1 and .stages[0].final_status == "ok" and .stages[0].exit_code == 0
    and .stages[0].reason == "ok" and .stages[0].running == false
    and .stages[0].workspace_kept == false and .stages[0].workspace_state == null
    and .stages[0].picks == ["stub:x:low"] and .stages[0].allow == []
    and .stages[0].last_round.status == "ok" and .stages[0].last_round.provider_status == "ok"
    and .stages[0].last_round.disposition == "published" and .stages[0].last_round.resolved == null
    and (.stages[0].created_at | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$"))
    and (.stages[0].updated_at | type) == "string"
    and .stages[0].next_action == ("review: impl changes " + $id)
  ' "$TEST_TMP/st.out" >/dev/null || fail "json fields: $(cat "$TEST_TMP/st.out")"
  assert_eq "$before" "$(st_tree)" "state changed"
  assert_no_file "$(st_lock)"
}

test_status_failed_run_records_picks() {
  local id rc=0
  fb_env
  STUB_STUB1_OUTCOME=failed fb_run || rc=$?
  assert_eq 5 "$rc" "failed run exit"
  id=$(st_stage_id)
  assert_eq "stub1:a:low stub2:b:low" "$(paste -sd ' ' "$STATE/$id/picks")" "recorded picks"
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "status: failed"
  st_has "final_status: failed"
  st_has "exit_code: 5"
  st_has "reason: child_failed"
  st_has "next: impl resume $id <feedback-file> --pick stub1:a:low --pick stub2:b:low"
  printf 'Again\n' >"$TEST_TMP/feedback.md"
  rc=0
  STUB_STUB2_OUTCOME=failed fb_resume "$id" --pick stub2:b:low || rc=$?
  assert_eq 5 "$rc" "failed resume exit"
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "rounds: 2"
  st_has "round: 2"
  st_has "backend: stub2"
  st_has "next: impl resume $id <feedback-file> --pick stub2:b:low"
  rm "$STATE/$id/picks"
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "next: impl resume $id <feedback-file> --pick ..."
  st_cmd "$id" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  st_json '.stages[0].picks == null'
  st_json '.stages[0].exit_code == 5'
}

test_status_kept_workspace() {
  local id rc=0
  fb_env
  STUB_STUB1_OUTCOME=foreign STUB_STUB1_WRITES='a.txt=x' impl_run --pick stub1:a:low || rc=$?
  assert_eq 6 "$rc" "foreign run exit"
  id=$(st_stage_id)
  printf 'Again\n' >"$TEST_TMP/feedback.md"
  rc=0
  fb_resume "$id" --pick stub2:b:low || rc=$?
  assert_eq 9 "$rc" "resume refused"
  assert_eq stub1:a:low "$(cat "$STATE/$id/picks")" "a refused resume keeps the picks"
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "status: foreign"
  st_has "disposition: retained"
  st_has "workspace: retained (kept)"
  st_has "running: no"
  st_has "next: impl workspace $id show"
  st_cmd "$id" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  st_json '.stages[0].workspace_kept == true and .stages[0].workspace_state == "retained"'
  st_json '.stages[0].last_round.status == "foreign" and .stages[0].final_status == "foreign"'
}

test_status_lists_repo_stages_newest_first() {
  local id1 id2 id3 rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  make_repo "$TEST_TMP/other"
  impl_run --pick stub:x:low
  id1=$(st_stage_id)
  touch -t "$(st_minutes_ago 5)" "$STATE/$id1/repo"
  STUB_OUTCOME=failed impl_run --pick stub:x:low || rc=$?
  assert_eq 5 "$rc" "second run exit"
  id2=$(st_stage_id)
  RUN_REPO="$TEST_TMP/other" impl_run --pick stub:x:low
  id3=$(st_stage_id)
  (cd "$TEST_TMP/repo" && "$IMPL" status >"$TEST_TMP/st.out" 2>"$TEST_TMP/st.err") || fail "status failed: $(cat "$TEST_TMP/st.err")"
  assert_eq "$id2 $id1" "$(summary_value_all stage_id)" "stage order"
  st_has "repo: $TEST_TMP/repo"
  st_has "lock: free"
  st_cmd --repo "$TEST_TMP/repo" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  assert_eq "$id2 $id1" "$(jq -r '[.stages[].stage_id] | join(" ")' "$TEST_TMP/st.out")" "json stage order"
  st_cmd --repo "$TEST_TMP/other" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  assert_eq "$id3" "$(summary_value_all stage_id)" "other repo stages"
  rc=0
  st_cmd "$id1" --repo "$TEST_TMP/other" || rc=$?
  assert_eq 2 "$rc" "stage of another repo"
  grep -qF "stage $id1 belongs to $TEST_TMP/repo, not $TEST_TMP/other" "$TEST_TMP/st.err" ||
    fail "mismatch message: $(cat "$TEST_TMP/st.err")"
  st_cmd "$id1" --repo "$TEST_TMP/repo" || fail "matching --repo failed: $(cat "$TEST_TMP/st.err")"
  st_has "stage_id: $id1"
}

summary_value_all() {
  awk -v k="$1: " 'index($0, k) == 1 { print substr($0, length(k) + 1) }' "$TEST_TMP/st.out" | paste -sd ' ' -
}

test_status_caps_at_ten_stages() {
  local n id expected
  impl_env
  make_repo "$TEST_TMP/repo"
  for n in 01 02 03 04 05 06 07 08 09 10 11 12; do
    mkdir -p "$STATE/st-fake-$n"
    printf '%s\n' "$TEST_TMP/repo" >"$STATE/st-fake-$n/repo"
    touch -t "$(st_minutes_ago $((20 - 10#$n)))" "$STATE/st-fake-$n/repo"
  done
  st_cmd --repo "$TEST_TMP/repo" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  expected=""
  for n in 12 11 10 09 08 07 06 05 04 03; do expected="$expected st-fake-$n"; done
  assert_eq "${expected# }" "$(jq -r '[.stages[].stage_id] | join(" ")' "$TEST_TMP/st.out")" "ten newest"
  st_json '.stages[0] | .rounds == 0 and .last_round == null and .final_status == null and .exit_code == null
    and .updated_at == null and .picks == null and .workspace_kept == false'
  id=st-fake-12
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "rounds: 0"
  st_has "round: none"
  st_has "final_status: unknown"
  st_has "next: impl run <prompt-file> --repo $(printf '%q' "$TEST_TMP/repo") --pick ..."
}

test_status_live_lock_running() {
  local id
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:low
  id=$(st_stage_id)
  st_write_owner "$$" "$(st_start_of "$$")" "$id"
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "lock: held by resume stage $id, pid $$, started 2026-01-02 03:04:05"
  st_has "running: yes"
  st_has "next: wait; impl status $id"
  st_cmd --repo "$TEST_TMP/repo" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  jq -e --arg id "$id" --argjson pid "$$" '
    .lock.held == true and .lock.stale == false and .lock.owner.pid == $pid
    and .lock.owner.stage == $id and .lock.owner.command == "resume"
    and .lock.owner.started == "2026-01-02 03:04:05"
    and .stages[0].running == true and .stages[0].next_action == ("wait; impl status " + $id)
  ' "$TEST_TMP/st.out" >/dev/null || fail "json lock: $(cat "$TEST_TMP/st.out")"
  st_assert_lock_kept
  st_write_owner "$$" "$(st_start_of "$$")" st-other
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "lock: held by resume stage st-other, pid $$, started 2026-01-02 03:04:05"
  st_has "running: no"
  st_has "next: review: impl changes $id"
  st_assert_lock_kept
}

test_status_stale_lock() {
  local id dead dead_start
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:low
  id=$(st_stage_id)
  sleep 30 &
  dead=$!
  dead_start=$(st_start_of "$dead")
  kill "$dead"
  wait "$dead" 2>/dev/null || true
  [ -n "$dead_start" ] || fail "no start time for pid $dead"
  st_write_owner "$dead" "$dead_start" "$id"
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "lock: held by resume stage $id, pid $dead, started 2026-01-02 03:04:05 (stale)"
  st_has "running: no"
  st_has "next: review: impl changes $id"
  st_cmd "$id" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  st_json '.lock.held == true and .lock.stale == true and .stages[0].running == false'
  st_assert_lock_kept
}

test_status_unknown_stage() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  st_cmd st-nope || rc=$?
  assert_eq 2 "$rc" "unknown stage exit"
  grep -qF "no impl state for stage st-nope" "$TEST_TMP/st.err" || fail "unknown stage message: $(cat "$TEST_TMP/st.err")"
  rc=0
  st_cmd ../x || rc=$?
  assert_eq 2 "$rc" "bad stage id exit"
  grep -qF "bad stage id: ../x" "$TEST_TMP/st.err" || fail "bad id message: $(cat "$TEST_TMP/st.err")"
  assert_no_file "$STATE"
}

test_status_without_state() {
  impl_env
  make_repo "$TEST_TMP/repo"
  st_cmd --repo "$TEST_TMP/repo" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "lock: free"
  st_has "stages: none"
  st_cmd --repo "$TEST_TMP/repo" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  st_json '.stages == [] and .lock.held == false'
  assert_no_file "$STATE"
}

test_status_live_round_is_not_interrupted() {
  local id rc=0 r1
  fb_env
  STUB_STUB1_OUTCOME=foreign STUB_STUB1_WRITES='a.txt=x' impl_run --pick stub1:a:low || rc=$?
  assert_eq 6 "$rc" "foreign run exit"
  id=$(st_stage_id)
  r1="$STATE/$id/round-1"
  rm "$r1/disposition" "$r1/outcome" "$r1/exit-code" "$r1/foreign"
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "status: unknown"
  st_has "workspace: interrupted (kept)"
  st_has "running: no"
  st_has "next: impl workspace $id show"
  st_write_owner "$$" "$(st_start_of "$$")" "$id"
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "workspace: none"
  st_has "running: yes"
  st_has "next: wait; impl status $id"
  st_assert_lock_kept
}

test_status_repo_gone() {
  local id rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:low
  id=$(st_stage_id)
  rm -rf "$TEST_TMP/repo"
  (cd / && "$IMPL" status "$id" >"$TEST_TMP/st.out" 2>"$TEST_TMP/st.err") || rc=$?
  assert_eq 0 "$rc" "status exit: $(cat "$TEST_TMP/st.err")"
  st_has "lock: unknown"
  st_has "running: no"
  st_has "next: review: impl changes $id"
  st_cmd "$id" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  st_json '.lock.held == null and .lock.stale == null and .lock.path == null and .lock.owner == null'
}

test_status_kept_then_discarded_stage() {
  local rc=0 id summary
  fb_env
  STUB_STUB1_WRITES='README=child' STUB_STUB1_RUN='printf "user\n" > "$TEST_TMP/repo/README"' impl_run --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "conflict exit"
  id=$(st_stage_id)
  summary="$STATE/$id/summary.json"
  assert_eq kept "$(jq -r .final_status "$summary")" "kept final_status"
  assert_eq workspace_kept "$(jq -r .reason "$summary")" "kept reason"
  assert_eq false "$(jq -r .published "$summary")" "kept published"
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "final_status: kept"
  st_has "next: impl workspace $id show"
  "$IMPL" workspace "$id" discard >"$TEST_TMP/ws.out" 2>"$TEST_TMP/ws.err" || fail "discard failed: $(cat "$TEST_TMP/ws.err")"
  assert_eq discarded "$(jq -r .final_status "$summary")" "discarded final_status"
  assert_eq workspace_discarded "$(jq -r .reason "$summary")" "discarded reason"
  assert_eq 9 "$(jq -r .exit_code "$summary")" "discarded exit_code"
  assert_eq false "$(jq -r .published "$summary")" "discarded published"
  st_cmd "$id" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  st_json '.stages[0].final_status == "discarded" and .stages[0].reason == "workspace_discarded"
    and (.stages[0].next_action | startswith("impl run "))'
}

test_status_all_quota_suggests_run() {
  local rc=0 id prompt
  fb_env
  STUB_OUTCOME=quota fb_run || rc=$?
  assert_eq 9 "$rc" "all quota exit"
  id=$(basename "$(only_stage)")
  st_cmd "$id" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  st_json '.stages[0].reason == "all_quota" and (.stages[0].next_action | startswith("impl run "))'
  printf 'Fix it.\n' >"$TEST_TMP/feedback.md"
  rc=0
  fb_resume "$id" --pick stub2:b:low || rc=$?
  assert_eq 0 "$rc" "resume exit: $(cat "$TEST_TMP/err2")"
  prompt="$TEST_TMP/prompt-stub2-round3.md"
  assert_file "$prompt"
  grep -qxF 'Do the task.' "$prompt" || fail "round-1 prompt missing: $(cat "$prompt")"
  grep -qxF 'Fix it.' "$prompt" || fail "feedback missing: $(cat "$prompt")"
  if grep -qF 'Previous rounds' "$prompt"; then fail "note about dropped rounds: $(cat "$prompt")"; fi
}

test_status_empty_stage_summary() {
  local id
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:low
  id=$(st_stage_id)
  : >"$STATE/$id/summary.json"
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "final_status: unknown"
  st_cmd --repo "$TEST_TMP/repo" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  st_json '.stages[0].final_status == null and .stages[0].stage_id != null'
  "$IMPL" stages --repo "$TEST_TMP/repo" >"$TEST_TMP/sg.out" 2>&1 || fail "stages failed: $(cat "$TEST_TMP/sg.out")"
  grep -qF "$id  " "$TEST_TMP/sg.out" || fail "stage missing: $(cat "$TEST_TMP/sg.out")"
  grep -qF "final_status=unknown" "$TEST_TMP/sg.out" || fail "stages line: $(cat "$TEST_TMP/sg.out")"
  "$IMPL" logs "$id" >"$TEST_TMP/lg.out" 2>&1 || fail "logs failed: $(cat "$TEST_TMP/lg.out")"
  grep -qxF "final_status: unknown" "$TEST_TMP/lg.out" || fail "logs final: $(cat "$TEST_TMP/lg.out")"
  chmod 000 "$STATE/$id/summary.json"
  st_cmd "$id" || fail "status on unreadable summary failed: $(cat "$TEST_TMP/st.err")"
  st_has "final_status: unknown"
  chmod 600 "$STATE/$id/summary.json"
}

st_write_stageless_owner() {
  mkdir -p "$(st_lock)"
  printf 'pid %s\npid_start %s\nhost %s\ncommand %s\nstarted 2026-01-02 03:04:05\n' \
    "$$" "$(st_start_of "$$")" "$(lock_host)" "$1" >"$(st_lock)/owner"
}

test_status_lock_without_stage() {
  local id
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:low
  id=$(st_stage_id)
  rm "$STATE/$id/round-1/outcome"
  st_write_stageless_owner prune
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "running: no"
  st_write_stageless_owner run
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "running: no"
  st_write_stageless_owner resume
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "running: yes"
}

test_status_resume_keeps_allow() {
  local rc=0 id
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_OUTCOME=failed impl_run --pick stub:x:low --allow "flutter analyze*" --allow "Bash(make test)" || rc=$?
  assert_eq 5 "$rc" "failed run exit"
  id=$(st_stage_id)
  assert_eq "$(printf 'flutter analyze*\nmake test')" "$(cat "$STATE/$id/allow")" "recorded allow"
  st_cmd "$id" || fail "status failed: $(cat "$TEST_TMP/st.err")"
  st_has "next: impl resume $id <feedback-file> --pick stub:x:low --allow flutter\\ analyze\\* --allow make\\ test"
  st_cmd "$id" --json || fail "json status failed: $(cat "$TEST_TMP/st.err")"
  st_json '.stages[0].allow == ["flutter analyze*", "make test"]'
}
