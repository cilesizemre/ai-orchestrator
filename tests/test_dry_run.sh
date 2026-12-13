#!/bin/bash

dr_env() {
  fb_env
  TMPDIR="$TEST_TMP/tmp"
  mkdir -p "$TMPDIR"
  export TMPDIR
}

dr_snapshot() {
  local dir f
  for dir in "$@"; do
    if [ ! -e "$dir" ]; then
      echo "absent $dir"
      continue
    fi
    (cd "$dir" && find . | LC_ALL=C sort | while IFS= read -r f; do
      stat -f '%N %p %z %m' "$f" 2>/dev/null || stat -c '%n %a %s %Y' "$f"
      if [ -f "$f" ] && [ ! -L "$f" ]; then shasum "$f"; fi
    done)
  done
}

dr_run() {
  "$IMPL" run "$TEST_TMP/prompt.md" --repo "$TEST_TMP/repo" "$@" --dry-run >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

dr_resume() {
  "$IMPL" resume "$1" "$TEST_TMP/feedback.md" "${@:2}" --dry-run >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

dr_has() {
  grep -qxF -- "$1" "$TEST_TMP/out" || fail "missing [$1] in: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
}

dr_pick_has() {
  awk -v head="pick $1: " 'index($0, head) == 1 { on = 1; next } on && $0 == "" { exit } on' "$TEST_TMP/out" |
    grep -qxF -- "$2" || fail "pick $1 lacks [$2] in: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
}

dr_json() {
  jq -e "$@" "$TEST_TMP/out" >/dev/null || fail "json check [$*] failed on: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
}

dr_untouched() {
  assert_eq "$1" "$(dr_snapshot "$HOME" "$TEST_TMP/repo")" "files changed by the dry run"
  assert_no_file "$TEST_TMP/repo/.git/ai-impl.lock"
  assert_eq "" "$(ls -A "$TMPDIR")" "temp files left"
}

dr_same_as_real() {
  local label=$1 code=$2 reason=$3 rc=0 real=0
  dr_run --pick stub1:a:low --pick stub2:b:low || rc=$?
  cp "$TEST_TMP/out" "$TEST_TMP/dry.out"
  impl_run --pick stub1:a:low --pick stub2:b:low || real=$?
  assert_eq "$code" "$real" "$label real exit"
  assert_eq "$reason" "$(summary_value reason "$TEST_TMP/out")" "$label real reason"
  assert_eq "$real" "$rc" "$label dry exit"
  assert_eq "$reason" "$(summary_value reason "$TEST_TMP/dry.out")" "$label dry reason"
  assert_eq "no pick would run" "$(summary_value result "$TEST_TMP/dry.out")" "$label result"
  assert_no_file "$STATE"
  cp "$TEST_TMP/dry.out" "$TEST_TMP/out"
}

dr_first_stage() {
  local rc=0
  impl_run --pick stub1:a:low || rc=$?
  DR_ID=$(summary_value stage_id "$TEST_TMP/out")
  DR_RC=$rc
  printf 'Fix it.\n' >"$TEST_TMP/feedback.md"
}

test_dry_run_first_pick_would_run() {
  local rc=0 before
  dr_env
  before=$(dr_snapshot "$HOME" "$TEST_TMP/repo")
  dr_run --pick stub1:a:low --pick stub2:b:low || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  dr_has "dry_run: run"
  dr_has "repo: $TEST_TMP/repo"
  dr_has "task: none"
  dr_has "lock: free"
  dr_has "limits: none"
  dr_pick_has 1 "  backend: stub1"
  dr_pick_has 1 "  model: stub/a"
  dr_pick_has 1 "  effort: low (stub effort low)"
  dr_pick_has 1 "  effort_kind: known, applied low"
  dr_pick_has 1 "  limit: none"
  dr_pick_has 1 "  score: unranked"
  dr_pick_has 1 "  readiness: ready"
  dr_pick_has 1 "  check: stub: ready"
  dr_pick_has 1 "  quota: unknown until the round runs"
  dr_pick_has 1 "  decision: would run"
  dr_pick_has 2 "  model: stub/b"
  dr_pick_has 2 "  decision: fallback only"
  if grep -q '^  session:' "$TEST_TMP/out"; then fail "run shows a session line: $(cat "$TEST_TMP/out")"; fi
  dr_has "result: would run stub1:a:low"
  dr_has "exit_code: 0"
  dr_has "reason: ok"
  assert_no_file "$STATE"
  dr_untouched "$before"
}

test_dry_run_skips_a_pick_that_is_not_ready() {
  local rc=0 before
  dr_env
  before=$(dr_snapshot "$HOME" "$TEST_TMP/repo")
  STUB_STUB1_CHECK_RC=2 dr_run --pick stub1:a:low --pick stub2:b:low || rc=$?
  assert_eq 0 "$rc" "exit"
  dr_pick_has 1 "  readiness: not ready (exit 2)"
  dr_pick_has 1 "  model: unresolved (requested a)"
  dr_pick_has 1 "  effort_kind: not resolved"
  dr_pick_has 1 "  quota: not checked"
  dr_pick_has 1 "  decision: would skip: not_ready"
  dr_pick_has 2 "  decision: would run"
  dr_has "result: would run stub2:b:low"
  rc=0
  STUB_STUB2_CHECK_RC=4 dr_run --pick stub1:a:low --pick stub2:b:low || rc=$?
  assert_eq 0 "$rc" "exit with a later pick not ready"
  dr_pick_has 2 "  readiness: not ready: credentials missing (exit 4)"
  dr_pick_has 2 "  decision: fallback only (would skip: credentials_missing)"
  dr_untouched "$before"
}

test_dry_run_no_usable_pick_exits_like_a_real_run() {
  dr_env
  (
    export STUB_CHECK_RC=4
    dr_same_as_real credentials 4 credentials_missing
    dr_pick_has 1 "  decision: would skip: credentials_missing"
    dr_pick_has 2 "  decision: would skip: credentials_missing"
  )
  (
    export STUB_PRECHECK=9
    dr_same_as_real quota 9 all_quota
    dr_pick_has 1 "  quota: exhausted"
    dr_pick_has 1 "  precheck: quota: exhausted, resets soon"
    dr_pick_has 1 "  decision: would skip: precheck_quota"
  )
  (
    export STUB_STUB1_RESOLVE_RC=2 STUB_STUB2_PRECHECK=3
    dr_same_as_real resolve 2 no_usable_pick
    dr_pick_has 1 "  model: unresolved (requested a)"
    dr_pick_has 1 "  decision: would skip: resolve_failed"
    dr_pick_has 2 "  quota: precheck failed (exit 3)"
    dr_pick_has 2 "  decision: would skip: precheck_failed"
  )
  (
    export STUB_STUB1_CHECK_RC=4 STUB_STUB2_PRECHECK=9
    dr_same_as_real mixed 4 no_usable_pick
  )
}

test_dry_run_effort_limits() {
  local rc=0
  dr_env
  export AI_IMPL_LIMITS=stub1:low,stub2:low
  (
    export STUB_STUB1_VARIANTS=high STUB_STUB2_KIND=unknown
    dr_same_as_real limits 2 no_usable_pick
    dr_has "limits: stub1:low,stub2:low"
    dr_pick_has 1 "  effort: low (stub effort low)"
    dr_pick_has 1 "  effort_kind: known, applied high"
    dr_pick_has 1 "  limit: low"
    dr_pick_has 1 "  decision: would skip: no_variant_within_limit"
    dr_pick_has 2 "  effort_kind: unknown"
    dr_pick_has 2 "  decision: would skip: effort_unverifiable"
  )
  STUB_STUB1_VARIANTS=high AI_IMPL_LIMITS=stub1:medium,stub2:low+fixed STUB_STUB2_KIND=unknown \
    dr_run --pick stub1:a:high --pick stub2:b:high || rc=$?
  assert_eq 0 "$rc" "exit with fixed effort allowed"
  dr_pick_has 1 "  effort: high -> low (limit) (stub effort low)"
  dr_pick_has 1 "  decision: would skip: no_variant_within_limit"
  dr_pick_has 2 "  limit: low (fixed-effort models allowed)"
  dr_pick_has 2 "  decision: would run"
}

test_dry_run_live_quota() {
  local rc=0
  dr_env
  STUB_PRECHECK_LIVE=1 STUB_STUB2_PRECHECK_OUT="quota: unknown (no usage data)" \
    dr_run --pick stub1:a:low --pick stub2:b:low || rc=$?
  assert_eq 0 "$rc" "exit"
  dr_pick_has 1 "  quota: ok"
  dr_pick_has 2 "  quota: unknown (see precheck)"
  dr_pick_has 2 "  precheck: quota: unknown (no usage data)"
}

test_dry_run_leaves_a_held_lock_alone() {
  local rc=0
  dr_env
  mkdir "$TEST_TMP/repo/.git/ai-impl.lock"
  dr_run --pick stub1:a:low || rc=$?
  assert_eq 7 "$rc" "exit"
  dr_has "lock: held, owner unknown"
  dr_has "result: blocked by the lock"
  dr_has "exit_code: 7"
  dr_has "reason: lock_held"
  [ -d "$TEST_TMP/repo/.git/ai-impl.lock" ] || fail "the held lock was removed"
  assert_no_file "$STATE"
}

test_dry_run_resume_shows_round_and_reference() {
  local rc=0 before
  dr_env
  dr_first_stage
  assert_eq 0 "$DR_RC" "first run"
  before=$(dr_snapshot "$HOME" "$TEST_TMP/repo")
  dr_resume "$DR_ID" --pick stub1:a:low --pick stub2:b:low || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  dr_has "dry_run: resume"
  dr_has "stage_id: $DR_ID"
  dr_has "next_round: 2"
  dr_has "reference: stub1 stub-session-1"
  dr_has "workspace: none"
  dr_pick_has 1 "  session: resume stub-session-1"
  dr_pick_has 1 "  decision: would run"
  dr_pick_has 2 "  session: new session"
  dr_pick_has 2 "  decision: fallback only"
  dr_has "result: would run stub1:a:low"
  rc=0
  dr_resume "$DR_ID" --pick stub2:b:low || rc=$?
  assert_eq 0 "$rc" "exit for another backend"
  dr_pick_has 1 "  session: new session"
  dr_untouched "$before"
  assert_no_file "$STATE/$DR_ID/round-2"
}

test_dry_run_resume_saved_picks_matches_explicit_picks() {
  local id before tmp_entries
  dr_env
  impl_run --pick stub1:a:high --pick stub2:b:medium --allow 'make old-tests'
  id=$(summary_value stage_id "$TEST_TMP/out")
  printf 'Fix it.\n' >"$TEST_TMP/feedback.md"
  before=$(dr_snapshot "$HOME" "$TEST_TMP/repo")
  tmp_entries=$(ls -A "$TMPDIR")
  export AI_IMPL_LIMITS=stub1:low
  dr_resume "$id" --pick stub1:a:high --pick stub2:b:medium --json ||
    fail "explicit dry run failed: $(cat "$TEST_TMP/err")"
  cp "$TEST_TMP/out" "$TEST_TMP/explicit.json"
  dr_resume "$id" --saved-picks --json || fail "saved-pick dry run failed: $(cat "$TEST_TMP/err")"
  cmp "$TEST_TMP/explicit.json" "$TEST_TMP/out" || fail "saved-pick and explicit previews differ"
  dr_json '.next_round == 2 and .picks[0].effort.used == "low" and .picks[0].session.resume'
  assert_eq "$before" "$(dr_snapshot "$HOME" "$TEST_TMP/repo")" "files changed by the dry run"
  assert_no_file "$TEST_TMP/repo/.git/ai-impl.lock"
  assert_eq "$tmp_entries" "$(ls -A "$TMPDIR")" "temp files left"
}

test_dry_run_resume_blocked_by_kept_workspace() {
  local rc=0 before real=0 stage
  dr_env
  STUB_STUB1_OUTCOME=foreign dr_first_stage
  assert_eq 6 "$DR_RC" "first run"
  stage="$STATE/$DR_ID"
  assert_eq retained "$(cat "$stage/round-1/disposition")" "disposition"
  before=$(dr_snapshot "$HOME" "$TEST_TMP/repo")
  dr_resume "$DR_ID" --pick stub1:a:low --pick stub2:b:low || rc=$?
  assert_eq 9 "$rc" "exit"
  dr_has "next_round: 2"
  dr_has "reference: stub1, no session (new session)"
  dr_has "workspace: retained at $stage/checkout (blocks resume)"
  dr_pick_has 1 "  session: new session"
  dr_has "result: blocked by the kept workspace"
  dr_has "exit_code: 9"
  dr_has "reason: workspace_kept"
  dr_untouched "$before"
  fb_resume "$DR_ID" --pick stub1:a:low || real=$?
  assert_eq 9 "$real" "real resume exit"
}

test_dry_run_json() {
  local rc=0
  dr_env
  dr_run --pick stub1:a:low --pick stub2:b:low --json || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq 1 "$(jq -s length "$TEST_TMP/out")" "one JSON object"
  dr_json --arg repo "$TEST_TMP/repo" '
    .schema == 1 and .dry_run == true and .command == "run" and .repo == $repo
    and .stage_id == null and .lock.held == false and .limits == [] and .next_round == 1
    and .reference == null and .workspace == null
    and (.picks | length) == 2
    and .picks[0].pick == "stub1:a:low" and .picks[0].backend == "stub1"
    and .picks[0].model == {requested: "a", resolved: "stub/a"}
    and .picks[0].effort.requested == "low" and .picks[0].effort.used == "low"
    and .picks[0].effort.applied == "low" and .picks[0].effort.kind == "known"
    and .picks[0].check.ready == true and .picks[0].check.output == ["stub: ready"]
    and .picks[0].quota.state == "unknown_until_run" and .picks[0].quota.precheck_exit == 0
    and .picks[0].session == null and .picks[0].decision == "would_run" and .picks[0].reason == null
    and .picks[1].decision == "fallback_only" and .picks[1].usable == true
    and .would_run == "stub1:a:low" and .exit_code == 0 and .reason == "ok"'
  rc=0
  STUB_CHECK_RC=4 dr_run --pick stub1:a:low --pick stub2:b:low --json || rc=$?
  assert_eq 4 "$rc" "exit without a usable pick"
  dr_json '.would_run == null and .exit_code == 4 and .reason == "credentials_missing"
    and ([.picks[].reason] == ["credentials_missing", "credentials_missing"])
    and ([.picks[].decision] == ["would_skip", "would_skip"])
    and .picks[0].check.exit == 4 and .picks[0].model.resolved == null'
  assert_no_file "$STATE"
  dr_first_stage
  rc=0
  dr_resume "$DR_ID" --pick stub1:a:low --pick stub2:b:low --json || rc=$?
  assert_eq 0 "$rc" "resume exit"
  dr_json --arg id "$DR_ID" '
    .command == "resume" and .stage_id == $id and .next_round == 2
    and .reference == {backend: "stub1", session: "stub-session-1"}
    and .picks[0].session == {resume: true, id: "stub-session-1"}
    and .picks[1].session == {resume: false, id: null}'
}

test_dry_run_json_needs_dry_run() {
  local rc=0
  dr_env
  impl_run --pick stub1:a:low --json || rc=$?
  assert_eq 2 "$rc" "run exit"
  grep -qF -- '--json needs --dry-run' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_no_file "$STATE"
  dr_first_stage
  rc=0
  fb_resume "$DR_ID" --pick stub1:a:low --json || rc=$?
  assert_eq 2 "$rc" "resume exit"
  grep -qF -- '--json needs --dry-run' "$TEST_TMP/err2" || fail "message: $(cat "$TEST_TMP/err2")"
  assert_no_file "$STATE/$DR_ID/round-2"
}

test_dry_run_live_lock_json() {
  local rc=0 lock="$TEST_TMP/repo/.git/ai-impl.lock"
  dr_env
  mkdir -p "$lock"
  printf 'pid %s\npid_start %s\nhost %s\ncommand run\nstarted 2026-01-02 03:04:05\n' \
    "$$" "$(TZ=UTC LC_ALL=C ps -o lstart= -p "$$")" "$(lock_host)" >"$lock/owner"
  cp "$lock/owner" "$TEST_TMP/owner.before"
  dr_run --pick stub1:a:low --json || rc=$?
  assert_eq 7 "$rc" "exit"
  jq -e '.exit_code == 7 and .reason == "lock_held" and .lock.held == true and .would_run == "stub1:a:low"' "$TEST_TMP/out" >/dev/null ||
    fail "json: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  cmp -s "$TEST_TMP/owner.before" "$lock/owner" || fail "owner file changed"
  assert_no_file "$STATE"
}
