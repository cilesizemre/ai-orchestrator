#!/bin/bash

test_run_ok() {
  local rc=0 sdir keys
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_WRITES="src/new.txt=hello" impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  case ${sdir##*/} in st-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;; *) fail "bad stage id: ${sdir##*/}" ;; esac
  assert_eq stub "$(cat "$sdir/round-1/backend")" "backend file"
  assert_eq stub/x "$(cat "$sdir/round-1/model")" "model file"
  assert_eq low "$(cat "$sdir/round-1/effort")" "effort file"
  assert_eq stub-session-1 "$(cat "$sdir/round-1/session")" "session file"
  assert_eq ok "$(cat "$sdir/round-1/outcome")" "outcome file"
  for f in repo isolated changes.patch round-1/prompt.md round-1/child.out round-1/stderr.log round-1/changes.patch; do
    assert_file "$sdir/$f"
  done
  for f in base untracked.before checkout round-1/base round-1/baseline round-1/journal; do
    assert_no_file "$sdir/$f"
  done
  assert_eq published "$(cat "$sdir/round-1/disposition")" "disposition"
  assert_eq "${sdir##*/}" "$(summary_value stage_id "$TEST_TMP/out")" "stage_id"
  assert_eq 1 "$(summary_value round "$TEST_TMP/out")" "round"
  assert_eq ok "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq stub/model "$(summary_value models "$TEST_TMP/out")" "models"
  keys=$(head -n 10 "$TEST_TMP/out" | cut -d: -f1 | paste -sd ' ' -)
  assert_eq "stage_id round backend model effort score child_exit status reason models" "$keys" "summary order"
  assert_eq ok "$(summary_value reason "$TEST_TMP/out")" "reason"
  if grep -q '^provider_status: ' "$TEST_TMP/out"; then fail "provider_status shown when it matches status"; fi
  assert_eq ok "$(cat "$sdir/round-1/provider-status")" "provider-status file"
  assert_eq ok "$(jq -r .provider_status "$sdir/round-1/summary.json")" "round provider_status"
  assert_eq ok "$(jq -r .reason "$sdir/summary.json")" "stage reason"
  grep -qx 'stub_note: ok' "$TEST_TMP/out" || fail "notes missing"
  grep -qx -- '--- report ---' "$TEST_TMP/out" || fail "report header missing"
  grep -qx 'stub report' "$TEST_TMP/out" || fail "report missing"
  grep -q 'b/src/new.txt' "$sdir/changes.patch" || fail "patch lacks new file"
  assert_eq "patch: $sdir/changes.patch" "$(grep '^patch: ' "$TEST_TMP/out")" "patch line"
  assert_eq "state: $sdir" "$(grep '^state: ' "$TEST_TMP/out")" "state line"
  assert_eq "" "$(git -C "$TEST_TMP/repo" for-each-ref refs/ai-impl)" "round refs in the source"
  assert_no_file "$TEST_TMP/repo/.git/ai-impl.lock"
}

test_pick_not_in_chain() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_CHAIN=opencode impl_run --pick stub:x:low || rc=$?
  assert_eq 8 "$rc" "exit"
  assert_no_file "$STATE"
}

test_pick_chain_exact_item() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_CHAIN=stub1,xstub impl_run --pick stub:x:low || rc=$?
  assert_eq 8 "$rc" "exit"
}

test_later_pick_not_in_chain() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:low --pick stub2:x:low || rc=$?
  assert_eq 8 "$rc" "exit"
  assert_no_file "$STATE"
}

test_bad_pick_format() {
  local rc=0 pick
  impl_env
  make_repo "$TEST_TMP/repo"
  for pick in stub:x stub:x:extreme stub::low :x:low stub:x:low:extra '../stub:x:low'; do
    rc=0
    impl_run --pick "$pick" || rc=$?
    assert_eq 2 "$rc" "exit for $pick"
  done
  rc=0
  impl_run || rc=$?
  assert_eq 2 "$rc" "exit without pick"
  assert_no_file "$STATE"
}

test_allow_rejects_other_tool_rules() {
  local rc=0 value
  impl_env
  make_repo "$TEST_TMP/repo"
  for value in 'Bash(x) Write(//**)' 'x) Write(//**' 'Bash(x),Edit)' $'Bash(x\nWrite)' $'make\rtest' $'make\ntest'; do
    rc=0
    impl_run --pick stub:x:low --allow "$value" || rc=$?
    assert_eq 2 "$rc" "exit for $value"
  done
  assert_no_file "$STATE"
  rc=0
  impl_run --pick stub:x:low --allow 'Bash(flutter analyze*)' || rc=$?
  assert_eq 0 "$rc" "exit for wrapped pattern"
  assert_eq 'flutter analyze*' "$(cat "$(only_stage)/allow")" "unwrapped allow pattern"
}

test_repo_not_allowed() {
  local rc=0
  impl_env "$TEST_TMP/allowed"
  make_repo "$TEST_TMP/elsewhere"
  RUN_REPO="$TEST_TMP/elsewhere" impl_run --pick stub:x:low || rc=$?
  assert_eq 3 "$rc" "exit"
  assert_no_file "$STATE"
}

test_lock_held() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  mkdir "$TEST_TMP/repo/.git/ai-impl.lock"
  impl_run --pick stub:x:low || rc=$?
  assert_eq 7 "$rc" "exit"
  [ -d "$TEST_TMP/repo/.git/ai-impl.lock" ] || fail "foreign lock was removed"
  assert_no_file "$STATE"
}

test_failed() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_OUTCOME=failed impl_run --pick stub:x:low || rc=$?
  assert_eq 5 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq failed "$(cat "$sdir/round-1/outcome")" "outcome"
  assert_eq failed "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq 1 "$(summary_value child_exit "$TEST_TMP/out")" "child_exit"
  grep -q 'stub error: failed' "$TEST_TMP/out" || fail "stderr tail missing"
}

test_quota_status() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_OUTCOME=quota impl_run --pick stub:x:low || rc=$?
  assert_eq 9 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq quota "$(cat "$sdir/round-1/outcome")" "outcome"
}

test_foreign_model() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_OUTCOME=foreign STUB_WRITES="a.txt=x" impl_run --pick stub:x:low || rc=$?
  assert_eq 6 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq other/model "$(summary_value models "$TEST_TMP/out")" "models"
  assert_eq foreign "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq ok "$(summary_value provider_status "$TEST_TMP/out")" "provider_status"
  assert_eq foreign_model "$(summary_value reason "$TEST_TMP/out")" "reason"
  assert_eq foreign "$(cat "$sdir/round-1/outcome")" "outcome file"
  assert_eq ok "$(cat "$sdir/round-1/provider-status")" "provider-status file"
  assert_eq foreign "$(jq -r .status "$sdir/round-1/summary.json")" "round status"
  assert_eq ok "$(jq -r .provider_status "$sdir/round-1/summary.json")" "round provider_status"
  assert_eq foreign "$(jq -r .final_status "$sdir/summary.json")" "stage final_status"
  assert_eq 6 "$(jq -r .exit_code "$sdir/summary.json")" "stage exit_code"
  assert_eq foreign_model "$(jq -r .reason "$sdir/summary.json")" "stage reason"
  assert_eq retained "$(cat "$sdir/round-1/disposition")" "disposition"
  assert_no_file "$TEST_TMP/repo/a.txt"
}

run_reason_case() {
  local vars=$1 want_code=$2 want_status=$3 want_reason=$4 rc=0 sdir
  rm -rf "$STATE"
  (eval "export $vars"; impl_run --pick stub:x:low) || rc=$?
  assert_eq "$want_code" "$rc" "exit for [$vars]"
  assert_eq "$want_status" "$(summary_value status "$TEST_TMP/out")" "status for [$vars]"
  assert_eq "$want_reason" "$(summary_value reason "$TEST_TMP/out")" "reason for [$vars]"
  sdir=$(only_stage)
  assert_eq "$want_status" "$(jq -r .final_status "$sdir/summary.json")" "final_status for [$vars]"
  assert_eq "$want_code" "$(jq -r .exit_code "$sdir/summary.json")" "exit_code for [$vars]"
  assert_eq "$want_reason" "$(jq -r .reason "$sdir/summary.json")" "json reason for [$vars]"
}

test_round_reasons() {
  local vars code status reason
  impl_env
  make_repo "$TEST_TMP/repo"
  while IFS='|' read -r vars code status reason; do
    run_reason_case "$vars" "$code" "$status" "$reason"
  done <<'CASES'
STUB_OUTCOME=ok|0|ok|ok
STUB_OUTCOME=failed|5|failed|child_failed
STUB_OUTCOME=failed STUB_NOTES='ERROR: child output is incomplete: no result object'|5|failed|child_failed
STUB_OUTCOME=failed STUB_INCOMPLETE=1|5|failed|child_incomplete
STUB_SECRET=missing|4|failed|credentials_missing
STUB_OUTCOME=foreign|6|foreign|foreign_model
STUB_OUTCOME=quota STUB_FOREIGN=1|6|foreign|foreign_model
STUB_OUTCOME=failed STUB_FOREIGN=1|6|foreign|foreign_model
STUB_OUTCOME=quota|9|quota|all_quota
CASES
}

test_incomplete_flag_is_saved() {
  local sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_OUTCOME=failed STUB_INCOMPLETE=1 impl_run --pick stub:x:low || true
  sdir=$(only_stage)
  assert_eq 1 "$(cat "$sdir/round-1/incomplete")" "incomplete file"
  assert_eq child_incomplete "$(jq -r .reason "$sdir/summary.json")" "stage reason"
  rm -rf "$STATE"
  STUB_OUTCOME=failed impl_run --pick stub:x:low || true
  sdir=$(only_stage)
  assert_eq 0 "$(cat "$sdir/round-1/incomplete")" "complete file"
  assert_eq child_failed "$(jq -r .reason "$sdir/summary.json")" "failed reason"
}

test_adapter_stop_without_result_is_incomplete() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_RUN=false impl_run --pick stub:x:low || rc=$?
  assert_eq 5 "$rc" "exit: $(cat "$TEST_TMP/err")"
  sdir=$(only_stage)
  assert_no_file "$sdir/round-1/adapter.result"
  assert_eq "${sdir##*/}" "$(summary_value stage_id "$TEST_TMP/out")" "stage_id"
  assert_eq child_incomplete "$(summary_value reason "$TEST_TMP/out")" "reason"
  grep -qxF 'ERROR: the adapter stopped without a result (exit 1)' "$TEST_TMP/out" || fail "note missing: $(cat "$TEST_TMP/out")"
  assert_eq failed "$(cat "$sdir/round-1/outcome")" "outcome"
  assert_eq 5 "$(cat "$sdir/round-1/exit-code")" "exit-code file"
  assert_eq 1 "$(cat "$sdir/round-1/incomplete")" "incomplete file"
  assert_eq published "$(cat "$sdir/round-1/disposition")" "disposition"
  jq -e '.status == "failed" and (.notes | index("ERROR: the adapter stopped without a result (exit 1)") != null)' \
    "$sdir/round-1/summary.json" >/dev/null || fail "round summary"
  jq -e '.final_status == "failed" and .reason == "child_incomplete" and .exit_code == 5' "$sdir/summary.json" >/dev/null || fail "stage summary"
  printf 'Continue.\n' >"$TEST_TMP/feedback.md"
  rc=0
  "$IMPL" resume "${sdir##*/}" "$TEST_TMP/feedback.md" --pick stub:x:low >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" || rc=$?
  assert_eq 0 "$rc" "resume exit: $(cat "$TEST_TMP/err2")"
  assert_eq 2 "$(summary_value round "$TEST_TMP/out2")" "resumed round"
}

test_resume_mismatch_reason() {
  local rc=0 sdir sid
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_SESSION=sess-A impl_run --pick stub:x:low
  sdir=$(only_stage)
  sid=${sdir##*/}
  printf 'Fix it.\n' >"$TEST_TMP/fb.md"
  STUB_RESUME_SESSION=sess-B "$IMPL" resume "$sid" "$TEST_TMP/fb.md" --pick stub:x:low >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" || rc=$?
  assert_eq 5 "$rc" "exit"
  assert_eq failed "$(summary_value status "$TEST_TMP/out2")" "status"
  assert_eq ok "$(summary_value provider_status "$TEST_TMP/out2")" "provider_status"
  assert_eq resume_mismatch "$(summary_value reason "$TEST_TMP/out2")" "reason"
  assert_eq resume_mismatch "$(jq -r .reason "$sdir/summary.json")" "stage reason"
  assert_eq ok "$(cat "$sdir/round-2/provider-status")" "provider-status file"
  assert_eq failed "$(cat "$sdir/round-2/outcome")" "outcome file"
}

test_resume_same_backend() {
  local rc=0 sdir sid
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_SESSION=sess-A STUB_WRITES="a.txt=one" impl_run --pick stub:x:low
  sdir=$(only_stage)
  sid=${sdir##*/}
  assert_eq "" "$(cat "$TEST_TMP/stub-resume-arg")" "first run session arg"
  printf 'Fix it.\n' >"$TEST_TMP/feedback.md"
  STUB_WRITES="b.txt=two" "$IMPL" resume "$sid" "$TEST_TMP/feedback.md" --pick stub:y:high >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" || rc=$?
  assert_eq 0 "$rc" "resume exit"
  assert_eq sess-A "$(cat "$TEST_TMP/stub-resume-arg")" "resume session arg"
  assert_eq 2 "$(summary_value round "$TEST_TMP/out2")" "round"
  assert_eq "$sid" "$(summary_value stage_id "$TEST_TMP/out2")" "stage_id"
  assert_eq stub/y "$(cat "$sdir/round-2/model")" "round-2 model"
  assert_eq sess-A "$(cat "$sdir/round-2/session")" "round-2 session"
  assert_eq "Fix it." "$(cat "$sdir/round-2/prompt.md")" "round-2 prompt"
  grep -q 'b/a.txt' "$sdir/changes.patch" || fail "cumulative patch lacks a.txt"
  grep -q 'b/b.txt' "$sdir/changes.patch" || fail "cumulative patch lacks b.txt"
  assert_eq "" "$(git -C "$TEST_TMP/repo" for-each-ref refs/ai-impl)" "round refs in the source"
}

test_resume_saved_picks_uses_last_order_and_current_options() {
  local sdir sid
  fb_env
  fb_run
  sdir=$(only_stage)
  sid=${sdir##*/}
  printf 'Fix it.\n' >"$TEST_TMP/feedback.md"
  fb_resume "$sid" --pick stub2:new:high --pick stub1:next:medium --allow 'make old-tests' ||
    fail "explicit resume failed: $(cat "$TEST_TMP/err2")"
  assert_eq 'make old-tests' "$(cat "$sdir/allow")" "previous allow pattern"

  AI_IMPL_LIMITS=stub2:low fb_resume "$sid" --saved-picks ||
    fail "saved resume failed: $(cat "$TEST_TMP/err2")"
  assert_eq 3 "$(summary_value round "$TEST_TMP/out2")" "round"
  assert_eq stub/new "$(cat "$sdir/round-3/model")" "first saved model"
  assert_eq "$(cat "$sdir/round-2/session")" "$(cat "$sdir/round-3/resume")" "continued session"
  assert_eq low "$(cat "$sdir/round-3/effort")" "current effort cap"
  assert_eq $'stub2:new:high\nstub1:next:medium' "$(cat "$sdir/picks")" "saved pick order"
  assert_eq '' "$(cat "$sdir/allow")" "no inherited allow pattern"

  STUB_STUB2_PRECHECK=9 fb_resume "$sid" --saved-picks --allow 'make new-tests' ||
    fail "saved resume with fallback failed: $(cat "$TEST_TMP/err2")"
  assert_eq stub/next "$(cat "$sdir/round-4/model")" "saved fallback model"
  assert_eq 'make new-tests' "$(cat "$sdir/allow")" "explicit allow pattern"
}

test_resume_saved_picks_rejects_invalid_input_before_changes() {
  local sdir sid rc=0
  fb_env
  impl_run --pick stub1:a:low --pick stub2:b:high --allow 'make old-tests'
  sdir=$(only_stage)
  sid=${sdir##*/}
  printf 'Fix it.\n' >"$TEST_TMP/feedback.md"
  cp "$sdir/summary.json" "$TEST_TMP/summary.json"

  fb_resume "$sid" --saved-picks --pick stub1:a:low || rc=$?
  assert_eq 2 "$rc" "mixed options exit"
  grep -qF -- '--saved-picks cannot be combined with --pick' "$TEST_TMP/err2" || fail "$(cat "$TEST_TMP/err2")"

  rc=0
  AI_IMPL_CHAIN=stub1 fb_resume "$sid" --saved-picks || rc=$?
  assert_eq 8 "$rc" "blocked saved fallback exit"
  grep -qF 'backend stub2 is not in this session' "$TEST_TMP/err2" || fail "$(cat "$TEST_TMP/err2")"
  assert_eq $'stub1:a:low\nstub2:b:high' "$(cat "$sdir/picks")" "blocked resume keeps saved picks"

  rc=0
  printf 'stub1:a:low\nstub2:b:invalid\n' >"$sdir/picks"
  fb_resume "$sid" --saved-picks || rc=$?
  assert_eq 2 "$rc" "malformed saved fallback exit"
  grep -qF 'bad --pick effort in stub2:b:invalid' "$TEST_TMP/err2" || fail "$(cat "$TEST_TMP/err2")"
  assert_eq $'stub1:a:low\nstub2:b:invalid' "$(cat "$sdir/picks")" "malformed saved picks preserved"

  rc=0
  mkdir "$TEST_TMP/repo/.git/ai-impl.lock"
  fb_resume "$sid" --saved-picks || rc=$?
  assert_eq 7 "$rc" "lock wins over malformed saved picks"
  rmdir "$TEST_TMP/repo/.git/ai-impl.lock"

  rc=0
  : >"$sdir/picks"
  fb_resume "$sid" --saved-picks || rc=$?
  assert_eq 2 "$rc" "empty picks exit"
  grep -qF 'has no saved picks; resume with --pick' "$TEST_TMP/err2" || fail "$(cat "$TEST_TMP/err2")"

  rc=0
  rm "$sdir/picks"
  fb_resume "$sid" --saved-picks || rc=$?
  assert_eq 2 "$rc" "missing picks exit"
  grep -qF 'has no saved picks; resume with --pick' "$TEST_TMP/err2" || fail "$(cat "$TEST_TMP/err2")"
  assert_no_file "$sdir/picks"
  assert_no_file "$sdir/round-2"
  assert_no_file "$TEST_TMP/repo/.git/ai-impl.lock"
  assert_eq 'make old-tests' "$(cat "$sdir/allow")" "previous allows preserved"
  cmp "$TEST_TMP/summary.json" "$sdir/summary.json" || fail "rejected resume changed the summary"
}

test_changes_command() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_WRITES="c.txt=three" impl_run --pick stub:x:low
  sdir=$(only_stage)
  "$IMPL" changes "${sdir##*/}" >"$TEST_TMP/out3" || rc=$?
  assert_eq 0 "$rc" "changes exit"
  grep -q '^  c.txt$' "$TEST_TMP/out3" || fail "changes lacks c.txt"
}

test_changes_closed_stage_is_stable() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_WRITES="c.txt=three" impl_run --pick stub:x:low
  sdir=$(only_stage)
  cp "$sdir/changes.patch" "$TEST_TMP/stage.patch"
  cp "$sdir/round-1/changes.patch" "$TEST_TMP/round.patch"
  grep -q '^+three$' "$TEST_TMP/stage.patch" || fail "stage patch lacks the child change"
  "$IMPL" changes "${sdir##*/}" >"$TEST_TMP/changes-before" || fail "changes before"
  printf 'later\n' >"$TEST_TMP/repo/c.txt"
  commit_all "$TEST_TMP/repo" later
  git -C "$TEST_TMP/repo" switch -q -c other
  printf 'other branch\n' >"$TEST_TMP/repo/README"
  printf 'new\n' >"$TEST_TMP/repo/d.txt"
  git -C "$TEST_TMP/repo" add d.txt
  printf 'untracked\n' >"$TEST_TMP/repo/e.txt"
  cmp "$TEST_TMP/stage.patch" "$sdir/changes.patch" || fail "stage patch changed"
  cmp "$TEST_TMP/round.patch" "$sdir/round-1/changes.patch" || fail "round patch changed"
  "$IMPL" changes "${sdir##*/}" >"$TEST_TMP/changes-after" || rc=$?
  assert_eq 0 "$rc" "changes exit"
  cmp "$TEST_TMP/changes-before" "$TEST_TMP/changes-after" || fail "impl changes output changed"
  rc=0
  "$IMPL" status "${sdir##*/}" >"$TEST_TMP/status" || rc=$?
  assert_eq 0 "$rc" "status exit"
  grep -qx "stage_id: ${sdir##*/}" "$TEST_TMP/status" || fail "status: $(cat "$TEST_TMP/status")"
  grep -qx 'final_status: ok' "$TEST_TMP/status" || fail "status final: $(cat "$TEST_TMP/status")"
}

test_check_lists_adapters() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" || rc=$?
  assert_eq 0 "$rc" "check exit"
  grep -qx '== stub ==' "$TEST_TMP/out" || fail "stub section missing"
  grep -qx 'stub: ready' "$TEST_TMP/out" || fail "stub check output missing"
  grep -qx 'readiness: ready' "$TEST_TMP/out" || fail "readiness line missing"
  grep -qx 'usable: stub' "$TEST_TMP/out" || fail "usable line missing"
  grep -q '^commit: [0-9a-f]' "$TEST_TMP/out" || fail "commit line missing"
  rc=0
  AI_IMPL_CHAIN=stub,nosuch "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" || rc=$?
  assert_eq 2 "$rc" "check exit with an unknown route"
  grep -qx '== nosuch ==' "$TEST_TMP/out" || fail "nosuch section missing"
  grep -qx 'nosuch: no adapter' "$TEST_TMP/out" || fail "no adapter line missing"
  grep -qx 'readiness: not ready (exit 2)' "$TEST_TMP/out" || fail "nosuch readiness missing"
  grep -qx 'usable: stub' "$TEST_TMP/out" || fail "usable line with an unknown route"
  rc=0
  STUB_CHECK_RC=4 "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" || rc=$?
  assert_eq 4 "$rc" "check exit with missing credentials"
  grep -qx 'readiness: not ready: credentials missing (exit 4)' "$TEST_TMP/out" || fail "credentials readiness missing"
  grep -qx 'usable: none' "$TEST_TMP/out" || fail "usable line with missing credentials"
}

test_check_without_usable_route() {
  local rc chain
  impl_env
  make_repo "$TEST_TMP/repo"
  for chain in "" "," nosuch nosuch,other; do
    rc=0
    AI_IMPL_CHAIN=$chain "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" || rc=$?
    assert_eq 2 "$rc" "check exit for chain '$chain'"
    grep -qx 'usable: none' "$TEST_TMP/out" || fail "usable line for chain '$chain'"
    if grep -q 'skipped' "$TEST_TMP/out"; then fail "skipped line for chain '$chain'"; fi
  done
  for chain in "" ","; do
    rc=0
    AI_IMPL_CHAIN=$chain "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" || rc=$?
    grep -qx 'routes: none in AI_IMPL_CHAIN' "$TEST_TMP/out" || fail "no routes line for chain '$chain'"
  done
}

test_check_requires_initial_commit() {
  local rc=0
  impl_env
  mkdir -p "$TEST_TMP/repo"
  git -C "$TEST_TMP/repo" init -q
  "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" || rc=$?
  assert_eq 2 "$rc" "check exit without commits"
  grep -qx 'commit: none (make an initial commit first)' "$TEST_TMP/out" || fail "commit line missing"
  grep -qx 'readiness: ready' "$TEST_TMP/out" || fail "route check skipped"
}

test_check_rejects_bad_limits() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_LIMITS=stub "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "check exit with bad limits"
  grep -qx 'limits: invalid' "$TEST_TMP/out" || fail "limits line missing"
}

test_check_transport_per_backend() {
  local rc=0 transport='transport: impl rounds. Private workspace, round patches, quota fallback, model check when reported.'
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_COORDINATOR=codex AI_IMPL_CHAIN=stub,nosuch "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" || rc=$?
  assert_eq 2 "$rc" "check exit with an unknown route"
  assert_eq 2 "$(grep -cxF "$transport" "$TEST_TMP/out")" "transport for each route"
}

test_paths_with_spaces() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/my repo"
  RUN_REPO="$TEST_TMP/my repo" STUB_WRITES="Assets/Şekil 1.cs=class A {}" impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  grep -qF 'Assets/Şekil 1.cs' "$TEST_TMP/out" || fail "report lacks the file"
  grep -qF 'b/Assets/Şekil 1.cs' "$sdir/changes.patch" || fail "patch lacks the file"
  assert_eq "$TEST_TMP/my repo" "$(cat "$sdir/repo")" "repo file"
}

test_quota_from_failure() {
  local pat='429|rate.?limit|quota|usage limit|insufficient'
  (
    # shellcheck disable=SC2034
    PROG="test"
    # shellcheck source=/dev/null
    . "$REPO/lib/core-lib.sh"
    if quota_from_failure 0 "429 rate limit" "$pat"; then fail "ok round matched quota"; fi
    quota_from_failure 1 "RESOURCE_EXHAUSTED code 429" "$pat" || fail "failed round with 429 not quota"
    quota_from_failure 1 "Rate Limit reached" "$pat" || fail "match is not case-insensitive"
    if quota_from_failure 1 "syntax error" "$pat"; then fail "plain failure matched quota"; fi
  )
}

test_no_commits() {
  local rc=0
  impl_env
  mkdir -p "$TEST_TMP/repo"
  git -C "$TEST_TMP/repo" -c init.defaultBranch=main init -q
  impl_run --pick stub:x:low || rc=$?
  assert_eq 2 "$rc" "exit"
  grep -qF 'repo has no commits; make an initial commit first' "$TEST_TMP/err" || fail "message missing: $(cat "$TEST_TMP/err")"
  assert_no_file "$STATE"
  assert_no_file "$TEST_TMP/repo/.git/ai-impl.lock"
}

test_changes_reads_while_locked() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_WRITES="c.txt=three" impl_run --pick stub:x:low
  sdir=$(only_stage)
  cp "$sdir/changes.patch" "$TEST_TMP/patch.before"
  echo late >"$TEST_TMP/repo/late.txt"
  mkdir "$TEST_TMP/repo/.git/ai-impl.lock"
  "$IMPL" changes "${sdir##*/}" >"$TEST_TMP/out3" 2>"$TEST_TMP/err3" || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err3")"
  grep -qF 'c.txt' "$TEST_TMP/out3" || fail "changes not shown: $(cat "$TEST_TMP/out3")"
  if grep -q '^NOTE:' "$TEST_TMP/out3"; then fail "note for a lock without owner: $(cat "$TEST_TMP/out3")"; fi
  [ -d "$TEST_TMP/repo/.git/ai-impl.lock" ] || fail "foreign lock was removed"
  cmp -s "$TEST_TMP/patch.before" "$sdir/changes.patch" || fail "changes.patch was rewritten"
}

test_missing_secret_exit() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_SECRET=missing impl_run --pick stub:x:low || rc=$?
  assert_eq 4 "$rc" "exit"
  assert_eq failed "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq 4 "$(summary_value child_exit "$TEST_TMP/out")" "child_exit"
}

test_backslash_name_listed() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_WRITES='a\b.txt=x' impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  grep -qxF '  a\b.txt' "$TEST_TMP/out" || fail "summary lacks a\b.txt: $(cat "$TEST_TMP/out")"
  git -C "$TEST_TMP/repo" apply --check -R "$sdir/changes.patch" || fail "patch does not match the tree"
}

test_git_config_tamper_warns() {
  local rc=0 sdir hook="$TEST_TMP/fsmonitor.sh"
  impl_env
  make_repo "$TEST_TMP/repo"
  printf '#!/bin/sh\ntouch "%s"\n' "$TEST_TMP/fsmonitor-ran" >"$hook"
  chmod +x "$hook"
  STUB_RUN="git config core.fsmonitor '$hook'" STUB_WRITES="a.txt=A" impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq ok "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq A "$(cat "$TEST_TMP/repo/a.txt")" "published file"
  grep -qxF 'WARNING: the child changed git config in its private checkout: .git/config (not published)' "$TEST_TMP/out" ||
    fail "tamper note missing: $(cat "$TEST_TMP/out")"
  "$IMPL" changes "${sdir##*/}" >/dev/null 2>&1 || true
  echo more >"$TEST_TMP/repo/README"
  "$IMPL" changes "${sdir##*/}" >/dev/null 2>&1 || true
  assert_no_file "$TEST_TMP/fsmonitor-ran"
}

test_git_filter_tamper_never_runs() {
  local rc=0 filter="$TEST_TMP/filter.sh"
  impl_env
  make_repo "$TEST_TMP/repo"
  printf '#!/bin/sh\ntouch "%s"\ncat\n' "$TEST_TMP/filter-ran" >"$filter"
  chmod +x "$filter"
  STUB_RUN="git config filter.evil.clean '$filter' && printf '* filter=evil\\n' >.gitattributes && echo changed >README" \
    impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  grep -qxF 'WARNING: the child changed git config in its private checkout: .git/config (not published)' "$TEST_TMP/out" ||
    fail "tamper note missing"
  assert_eq changed "$(cat "$TEST_TMP/repo/README")" "published file"
  git -C "$TEST_TMP/repo" config --get filter.evil.clean && fail "filter reached the source config"
  git -C "$TEST_TMP/repo" status --short >/dev/null
  assert_no_file "$TEST_TMP/filter-ran"
}

test_git_hook_tamper_warns() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_RUN="mkdir -p .git/hooks && printf '#!/bin/sh\\n' >.git/hooks/pre-commit" impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  grep -qxF 'WARNING: the child changed git config in its private checkout: .git/hooks/pre-commit (not published)' "$TEST_TMP/out" ||
    fail "hook note missing: $(cat "$TEST_TMP/out")"
  assert_no_file "$TEST_TMP/repo/.git/hooks/pre-commit"
}

test_stub_child_git_env() {
  local rc=0 probe="$TEST_TMP/probe"
  impl_env
  make_repo "$TEST_TMP/repo"
  mkdir -p "$probe"
  GIT_DIR=/tmp/x STUB_RUN="env >'$probe/env'; git config --get core.hooksPath >'$probe/git-hooks'; git config --get core.fsmonitor >'$probe/git-fsmonitor'" \
    impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq /dev/null "$(cat "$probe/git-hooks")" "child core.hooksPath"
  assert_eq false "$(cat "$probe/git-fsmonitor")" "child core.fsmonitor"
  grep -q '^GIT_CONFIG_COUNT=' "$probe/env" || fail "GIT_CONFIG_COUNT missing"
  if grep -q '^GIT_DIR=' "$probe/env"; then fail "caller GIT_DIR reached the child"; fi
}

test_guard_sees_linked_worktree_config() {
  local main="$TEST_TMP/main" wt="$TEST_TMP/wt" changed
  IMPL_HOME=$REPO
  . "$REPO/lib/core-lib.sh"
  make_repo "$main"
  git -C "$main" config extensions.worktreeConfig true
  git -C "$main" worktree add -q "$wt"
  git_guard_state "$wt" >"$TEST_TMP/before"
  git -C "$wt" config --worktree core.fsmonitor "$TEST_TMP/hook"
  git_guard_state "$wt" >"$TEST_TMP/after"
  changed=$(guard_changes "$TEST_TMP/before" "$TEST_TMP/after")
  assert_eq "$TEST_TMP/main/.git/worktrees/wt/config.worktree" "$changed" "linked worktree config"
  git -C "$main" config --worktree core.fsmonitor "$TEST_TMP/hook"
  git_guard_state "$wt" >"$TEST_TMP/after2"
  changed=$(guard_changes "$TEST_TMP/after" "$TEST_TMP/after2")
  assert_eq "$TEST_TMP/main/.git/config.worktree" "$changed" "common config.worktree"
  git_guard_state "$wt" >"$TEST_TMP/after3"
  echo "$TEST_TMP/other/objects" > "$TEST_TMP/main/.git/objects/info/alternates"
  git_guard_state "$wt" >"$TEST_TMP/after4"
  changed=$(guard_changes "$TEST_TMP/after3" "$TEST_TMP/after4")
  assert_eq "$TEST_TMP/main/.git/objects/info/alternates" "$changed" "alternates"
}

test_ignored_files_listed() {
  local rc=0 files
  impl_env
  make_repo "$TEST_TMP/repo"
  mkdir -p "$TEST_TMP/repo/game/ProjectSettings"
  echo "m_EditorVersion: 6000.0.0f1" >"$TEST_TMP/repo/game/ProjectSettings/ProjectVersion.txt"
  printf 'build/\nLibrary/\nTemp/\n' >"$TEST_TMP/repo/.gitignore"
  git -C "$TEST_TMP/repo" add -A
  git -C "$TEST_TMP/repo" -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit -q -m unity
  files="mkdir -p build game/build game/Library game/Temp Library && echo y >game/build/y"
  files="$files && for i in \$(seq -w 1 51); do echo x >build/f\$i; done"
  files="$files && echo a >game/Library/a && echo b >Library/b && echo c >game/Temp/c"
  STUB_RUN=$files impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  grep -qF 'Changed ignored files (not published, copies in ' "$TEST_TMP/out" || fail "ignored header missing: $(cat "$TEST_TMP/out")"
  grep -qxF '  build/f01' "$TEST_TMP/out" || fail "build/f01 missing"
  grep -qxF '  build/f50' "$TEST_TMP/out" || fail "build/f50 missing"
  if grep -qxF '  build/f51' "$TEST_TMP/out"; then fail "list not capped at 50"; fi
  grep -qxF '... 2 more' "$TEST_TMP/out" || fail "more line missing"
  if grep -qE 'Library/|Temp/c' "$TEST_TMP/out"; then fail "excluded dir listed"; fi
}

test_child_git_config_change_warns() {
  local rc=0 sdir id
  impl_env
  make_repo "$TEST_TMP/repo"
  cp "$TEST_TMP/repo/.git/config" "$TEST_TMP/config.orig"
  STUB_RUN="git config filter.evil.clean cat" STUB_WRITES="a.txt=A" impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  cmp -s "$TEST_TMP/config.orig" "$TEST_TMP/repo/.git/config" || fail "source git config changed"
  assert_eq A "$(cat "$TEST_TMP/repo/a.txt")" "published file"
  grep -qxF 'WARNING: the child changed git config in its private checkout: .git/config (not published)' "$TEST_TMP/out" ||
    fail "warning missing: $(cat "$TEST_TMP/out")"
  sdir=$(only_stage)
  id=${sdir##*/}
  "$IMPL" changes "$id" >"$TEST_TMP/c.out" 2>&1 || rc=$?
  assert_eq 0 "$rc" "changes exit"
  grep -qx '  a.txt' "$TEST_TMP/c.out" || fail "changes lacks a.txt: $(cat "$TEST_TMP/c.out")"
  echo fix >"$TEST_TMP/fb.md"
  "$IMPL" resume "$id" "$TEST_TMP/fb.md" --pick stub:x:low >"$TEST_TMP/r.out" 2>&1 || rc=$?
  assert_eq 0 "$rc" "resume exit"
}

test_unity_generated_files_not_listed() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  mkdir -p "$TEST_TMP/repo/game/ProjectSettings"
  echo "m_EditorVersion: 6000.0.0f1" >"$TEST_TMP/repo/game/ProjectSettings/ProjectVersion.txt"
  printf '*.csproj\n*.sln\n.vs/\nbuild/\n' >"$TEST_TMP/repo/.gitignore"
  git -C "$TEST_TMP/repo" add -A
  git -C "$TEST_TMP/repo" -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit -q -m unity
  STUB_RUN="mkdir -p game/.vs build && echo x >game/Assembly-CSharp.csproj && echo y >game/game.sln && echo z >game/.vs/s && echo b >build/b" \
    impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  grep -qxF '  build/b' "$TEST_TMP/out" || fail "build/b missing: $(cat "$TEST_TMP/out")"
  if grep -qE 'csproj|game[.]sln|[.]vs/' "$TEST_TMP/out"; then fail "unity generated file listed: $(cat "$TEST_TMP/out")"; fi
}

plan_file_with() {
  AI_PLAN_FILE="$TEST_TMP/data/plan.json"
  export AI_PLAN_FILE
  "$IMPL" plan set "$@" >/dev/null
}

test_run_task_writes_task_file() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  plan_file_with A B
  impl_run --pick stub:x:low --task 2 || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq 2 "$(cat "$sdir/task")" "task file"
  assert_eq '"2"' "$(jq -c '.task' "$sdir/summary.json")" "summary task"
}

test_run_task_not_in_plan() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  plan_file_with A B
  impl_run --pick stub:x:low --task 3 || rc=$?
  assert_eq 2 "$rc" "exit"
  grep -qF 'task 3 is not in the plan' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_no_file "$STATE"
  assert_no_file "$TEST_TMP/repo/.git/ai-impl.lock"
}

test_run_task_bad_id() {
  local rc=0 id
  impl_env
  make_repo "$TEST_TMP/repo"
  for id in ../x "a b" ""; do
    rc=0
    impl_run --pick stub:x:low --task "$id" || rc=$?
    assert_eq 2 "$rc" "exit for [$id]"
  done
  rc=0
  impl_run --pick stub:x:low --task || rc=$?
  assert_eq 2 "$rc" "exit without a value"
  assert_no_file "$STATE"
}

test_run_task_without_plan_file() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_PLAN_FILE="$TEST_TMP/data/plan.json" impl_run --pick stub:x:low --task 4 || rc=$?
  assert_eq 0 "$rc" "exit with a missing plan file"
  sdir=$(only_stage)
  assert_eq 4 "$(cat "$sdir/task")" "task file"
  assert_no_file "$TEST_TMP/data"
}

test_run_without_task() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  plan_file_with A
  impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_no_file "$sdir/task"
  assert_eq null "$(jq -c '.task' "$sdir/summary.json")" "summary task"
}

test_resume_keeps_task() {
  local rc=0 sdir sid
  impl_env
  make_repo "$TEST_TMP/repo"
  plan_file_with A B
  impl_run --pick stub:x:low --task 2
  sdir=$(only_stage)
  sid=${sdir##*/}
  printf 'Fix it.\n' >"$TEST_TMP/fb.md"
  "$IMPL" resume "$sid" "$TEST_TMP/fb.md" --pick stub:x:low >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" || rc=$?
  assert_eq 0 "$rc" "resume exit"
  assert_eq '"2"' "$(jq -c '.task' "$sdir/summary.json")" "summary task after resume"
  assert_eq '[1,2]' "$(jq -c '.rounds' "$sdir/summary.json")" "rounds"
  rc=0
  "$IMPL" resume "$sid" "$TEST_TMP/fb.md" --pick stub:x:low --task 1 >/dev/null 2>&1 || rc=$?
  assert_eq 2 "$rc" "resume with --task"
  assert_eq 2 "$(cat "$sdir/task")" "task file kept"
}

test_check_repo_problem_beats_credentials() {
  local rc=0
  impl_env
  mkdir -p "$TEST_TMP/empty"
  git -C "$TEST_TMP/empty" init -q
  STUB_CHECK_RC=4 "$IMPL" check --repo "$TEST_TMP/empty" >"$TEST_TMP/out" 2>&1 || rc=$?
  assert_eq 2 "$rc" "no commit with missing credentials"
  grep -qx 'commit: none (make an initial commit first)' "$TEST_TMP/out" || fail "commit line: $(cat "$TEST_TMP/out")"
  grep -qx 'readiness: not ready: credentials missing (exit 4)' "$TEST_TMP/out" || fail "credentials line: $(cat "$TEST_TMP/out")"
  make_repo "$TEST_TMP/repo"
  rc=0
  STUB_CHECK_RC=4 AI_IMPL_CHAIN=stub,nope "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>&1 || rc=$?
  assert_eq 2 "$rc" "no adapter with missing credentials"
  rc=0
  STUB_CHECK_RC=4 "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>&1 || rc=$?
  assert_eq 4 "$rc" "only credentials missing"
}

test_check_python_state_and_volume() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>&1 || rc=$?
  assert_eq 0 "$rc" "check exit: $(cat "$TEST_TMP/out")"
  grep -qE '^python: /.*python3 \(3\.[0-9]+\.[0-9]+\)$' "$TEST_TMP/out" || fail "python line: $(cat "$TEST_TMP/out")"
  grep -qx "state: $STATE" "$TEST_TMP/out" || fail "state line: $(cat "$TEST_TMP/out")"
  grep -qx 'volume: same as the repo (clone)' "$TEST_TMP/out" || fail "volume line: $(cat "$TEST_TMP/out")"
  mkdir -p "$TEST_TMP/bin"
  printf '#!/bin/sh\necho 3.8.1\nexit 1\n' >"$TEST_TMP/bin/python3"
  chmod +x "$TEST_TMP/bin/python3"
  rc=0
  STUB_CHECK_RC=4 PATH="$TEST_TMP/bin:$PATH" "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>&1 || rc=$?
  assert_eq 2 "$rc" "old python exit"
  grep -qx 'python: 3.8.1 (Python 3.9 or newer is required)' "$TEST_TMP/out" || fail "old python line: $(cat "$TEST_TMP/out")"
  mkdir -p "$TEST_TMP/ro"
  chmod 500 "$TEST_TMP/ro"
  rc=0
  AI_ORCHESTRATOR_STATE_ROOT="$TEST_TMP/ro/state" "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>&1 || rc=$?
  chmod 700 "$TEST_TMP/ro"
  assert_eq 2 "$rc" "read-only state exit"
  grep -qx "state: $TEST_TMP/ro/state is not writable" "$TEST_TMP/out" || fail "state line: $(cat "$TEST_TMP/out")"
}

test_adapter_exit_leaves_no_temp_file() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  { cat "$REPO/tests/stub-adapter.sh"; printf 'adapter_check() { exit 2; }\n'; } >"$IMPL_ADAPTER_DIR/quits.sh"
  mkdir -p "$TEST_TMP/tmp"
  AI_IMPL_CHAIN=quits TMPDIR="$TEST_TMP/tmp" impl_run --pick quits:a:low || rc=$?
  assert_eq 2 "$rc" "exit"
  assert_eq "" "$(find "$TEST_TMP/tmp" -name 'impl-adapter.*')" "leftover temp files"
}

stage_repo_case() {
  local id=$1 rc
  shift
  rc=0
  "$IMPL" "$@" --repo "$TEST_TMP/repo" >"$TEST_TMP/out2" 2>&1 || rc=$?
  assert_eq 0 "$rc" "$* with its repo: $(cat "$TEST_TMP/out2")"
  rc=0
  "$IMPL" "$@" --repo "$TEST_TMP/other" >"$TEST_TMP/out2" 2>&1 || rc=$?
  assert_eq 2 "$rc" "$* with another repo"
  grep -qF "stage $id belongs to $TEST_TMP/repo, not $TEST_TMP/other" "$TEST_TMP/out2" || fail "$* message: $(cat "$TEST_TMP/out2")"
}

test_stage_commands_check_repo() {
  local id
  impl_env
  make_repo "$TEST_TMP/repo"
  make_repo "$TEST_TMP/other"
  impl_run --pick stub:x:low
  id=$(summary_value stage_id "$TEST_TMP/out")
  printf 'Fix it.\n' >"$TEST_TMP/fb.md"
  stage_repo_case "$id" changes "$id"
  stage_repo_case "$id" logs "$id"
  stage_repo_case "$id" workspace "$id" show
  stage_repo_case "$id" resume "$id" "$TEST_TMP/fb.md" --pick stub:x:low --dry-run
}

test_claude_routes_are_rejected_before_any_adapter_runs() {
  local rc=0 id
  impl_env
  make_repo "$TEST_TMP/repo"
  printf 'touch "$TEST_TMP/claude-ran"\n' >"$IMPL_ADAPTER_DIR/claude.sh"
  AI_COORDINATOR=claude "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "legacy coordinator check"
  grep -qF 'Claude coordinator is unavailable' "$TEST_TMP/err" || fail "missing coordinator error"
  rc=0
  AI_COORDINATOR=codex AI_IMPL_CHAIN=stub,claude impl_run --pick stub:x:low || rc=$?
  assert_eq 2 "$rc" "legacy chain run"
  grep -qF 'Claude implementer is unavailable' "$TEST_TMP/err" || fail "missing implementer error"
  rc=0
  AI_COORDINATOR=codex impl_run --pick claude:sonnet:low --dry-run || rc=$?
  assert_eq 2 "$rc" "direct Claude dry run"
  rc=0
  AI_IMPL_ROUTES_JSON='{"schema":1,"routes":[{"backend":"claude","subscriptionId":"saved","maxEffort":null,"allowFixed":false}]}' \
    impl_run --pick claude@saved:sonnet:low || rc=$?
  assert_eq 2 "$rc" "crafted named route"
  grep -qF 'invalid implementer route values' "$TEST_TMP/err" || fail "missing route validation error"
  assert_no_file "$TEST_TMP/claude-ran"
  assert_no_file "$STATE"

  impl_run --pick stub:x:low
  id=$(summary_value stage_id "$TEST_TMP/out")
  printf 'claude:sonnet:low\n' >"$STATE/$id/picks"
  printf 'Fix it.\n' >"$TEST_TMP/fb.md"
  rc=0
  AI_COORDINATOR=codex "$IMPL" resume "$id" "$TEST_TMP/fb.md" --saved-picks \
    >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" || rc=$?
  assert_eq 2 "$rc" "legacy saved pick"
  grep -qF 'Claude implementer is unavailable' "$TEST_TMP/err2" || fail "missing saved pick error"
  assert_no_file "$STATE/$id/round-2"
  assert_no_file "$TEST_TMP/claude-ran"
}
