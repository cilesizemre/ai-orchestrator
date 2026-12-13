#!/bin/bash

line_after() {
  awk -v k="$1" 'found { print; exit } index($0, k) == 1 { found = 1 }' "$2"
}

source_state() {
  git -C "$1" rev-parse HEAD
  git -C "$1" ls-files --stage
  git -C "$1" diff
}

untracked_state() {
  git -C "$1" ls-files --others --exclude-standard -z | (cd "$1" && xargs -0 shasum -a 1 --) | LC_ALL=C sort
}

test_quota_falls_back() {
  local rc=0 sdir
  fb_env
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="a.txt=A" STUB_STUB2_WRITES="b.txt=B" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_file "$TEST_TMP/repo/b.txt"
  assert_eq quota "$(cat "$sdir/round-1/outcome")" "round-1 outcome"
  assert_eq stub1 "$(cat "$sdir/round-1/backend")" "round-1 backend"
  assert_eq stub2 "$(cat "$sdir/round-2/backend")" "round-2 backend"
  assert_eq ok "$(cat "$sdir/round-2/outcome")" "round-2 outcome"
  assert_eq 2 "$(summary_value round "$TEST_TMP/out")" "round"
  assert_eq stub2 "$(summary_value backend "$TEST_TMP/out")" "backend"
  assert_eq ok "$(summary_value status "$TEST_TMP/out")" "status"
  grep -qxF "round 1: stub1 stub/a: quota, discarded (patch: $sdir/round-1/reverted.patch)" "$TEST_TMP/out" ||
    fail "compact quota block missing"
  assert_eq "fallback: stub1 quota -> stub2" "$(line_after models: "$TEST_TMP/out")" "fallback line after models"
  assert_eq "Do the task." "$(cat "$TEST_TMP/prompt-stub2-round2.md")" "stub2 prompt"
  assert_eq "" "$(cat "$TEST_TMP/resume-stub2-round2")" "stub2 resume arg"
  grep -q 'b/b.txt' "$sdir/changes.patch" || fail "patch lacks b.txt"
  if grep -q 'b/a.txt' "$sdir/changes.patch"; then fail "patch still has a.txt"; fi
  assert_eq "" "$(git -C "$TEST_TMP/repo" for-each-ref refs/ai-impl)" "round refs in the source"
}

test_precheck_skips() {
  local rc=0 sdir
  fb_env
  STUB_STUB1_PRECHECK=9 STUB_STUB2_WRITES="b.txt=B" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq stub2 "$(cat "$sdir/round-1/backend")" "round-1 backend"
  assert_no_file "$sdir/round-2"
  assert_no_file "$TEST_TMP/prompt-stub1-round1.md"
  assert_eq 1 "$(summary_value round "$TEST_TMP/out")" "round"
  grep -qxF "fallback: stub1 precheck quota -> next" "$TEST_TMP/out" || fail "precheck fallback line missing"
  assert_eq "  quota: exhausted, resets soon" "$(line_after "fallback: stub1 precheck quota -> next" "$TEST_TMP/out")" "precheck reset line"
}

test_precheck_sees_check_state() {
  local rc=0 sdir
  fb_env
  STUB_PRECHECK_NEEDS_CHECK=1 fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq stub1 "$(cat "$sdir/round-1/backend")" "round-1 backend"
  if grep -q 'precheck failed' "$TEST_TMP/out"; then fail "precheck lost the check state"; fi
}

test_not_ready_skips() {
  local rc=0 sdir
  fb_env
  STUB_STUB1_CHECK_RC=4 fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq stub2 "$(cat "$sdir/round-1/backend")" "round-1 backend"
  assert_no_file "$sdir/round-2"
  assert_no_file "$TEST_TMP/prompt-stub1-round1.md"
  grep -qxF "fallback: stub1 not ready (exit 4) -> next" "$TEST_TMP/out" || fail "not-ready fallback line missing"
}

test_no_pick_left_codes() {
  local vars code status reason rc
  fb_env
  while IFS='|' read -r vars code status reason; do
    rc=0
    (eval "export $vars"; fb_run) || rc=$?
    assert_eq "$code" "$rc" "exit for [$vars]"
    assert_eq "$status" "$(summary_value status "$TEST_TMP/out")" "status for [$vars]"
    assert_eq "$reason" "$(summary_value reason "$TEST_TMP/out")" "reason for [$vars]"
    assert_no_file "$STATE"
  done <<'CASES'
STUB_CHECK_RC=4|4|not ready|credentials_missing
STUB_STUB1_CHECK_RC=3 STUB_STUB2_CHECK_RC=4|4|not ready|no_usable_pick
STUB_CHECK_RC=2|2|not ready|no_usable_pick
STUB_PRECHECK=9|9|quota|all_quota
STUB_STUB1_CHECK_RC=2 STUB_STUB2_PRECHECK=9|2|not ready|no_usable_pick
STUB_STUB1_CHECK_RC=4 STUB_STUB2_PRECHECK=9|4|not ready|no_usable_pick
STUB_STUB1_PRECHECK=9 STUB_STUB2_RESOLVE_RC=2|2|not ready|no_usable_pick
CASES
  STUB_STUB1_CHECK_RC=2 STUB_STUB2_PRECHECK=9 fb_run || true
  grep -qxF "fallback: stub1 not ready (exit 2) -> next" "$TEST_TMP/out" || fail "not-ready line missing"
  grep -qxF "fallback: stub2 precheck quota -> next" "$TEST_TMP/out" || fail "precheck line missing"
}

test_quota_round_then_no_credentials() {
  local rc=0 sdir
  fb_env
  STUB_STUB1_OUTCOME=quota STUB_STUB2_CHECK_RC=4 fb_run || rc=$?
  assert_eq 4 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq "not ready" "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq no_usable_pick "$(summary_value reason "$TEST_TMP/out")" "reason"
  assert_eq "not ready" "$(jq -r .final_status "$sdir/summary.json")" "stage final_status"
  assert_eq 4 "$(jq -r .exit_code "$sdir/summary.json")" "stage exit_code"
  assert_eq no_usable_pick "$(jq -r .reason "$sdir/summary.json")" "stage reason"
  assert_eq '[1]' "$(jq -c .rounds "$sdir/summary.json")" "rounds"
  assert_eq '[["stub1","a","quota"],["stub2","b","credentials_missing"]]' \
    "$(jq -c '[.skipped[] | [.backend, .model, .reason]]' "$sdir/summary.json")" "skipped"
}

test_foreign_quota_does_not_fall_back() {
  local rc=0 sdir
  fb_env
  STUB_STUB1_OUTCOME=quota STUB_STUB1_FOREIGN=1 STUB_STUB1_WRITES="a.txt=A" STUB_STUB2_WRITES="b.txt=B" fb_run || rc=$?
  assert_eq 6 "$rc" "exit"
  sdir=$(only_stage)
  assert_no_file "$sdir/round-2"
  assert_no_file "$TEST_TMP/prompt-stub2-round2.md"
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_no_file "$TEST_TMP/repo/b.txt"
  assert_eq foreign "$(cat "$sdir/round-1/outcome")" "outcome"
  assert_eq quota "$(cat "$sdir/round-1/provider-status")" "provider-status"
  assert_eq retained "$(cat "$sdir/round-1/disposition")" "disposition"
  assert_eq foreign "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq quota "$(summary_value provider_status "$TEST_TMP/out")" "provider_status"
  assert_eq foreign_model "$(summary_value reason "$TEST_TMP/out")" "reason"
  assert_eq foreign "$(jq -r .final_status "$sdir/summary.json")" "stage final_status"
  assert_eq foreign_model "$(jq -r .reason "$sdir/summary.json")" "stage reason"
  assert_eq quota "$(jq -r .provider_status "$sdir/round-1/summary.json")" "round provider_status"
  if grep -q '^fallback: ' "$TEST_TMP/out"; then fail "foreign round fell back: $(cat "$TEST_TMP/out")"; fi
}

test_all_quota() {
  local rc=0 sdir before tracked
  fb_env
  echo user >"$TEST_TMP/repo/README"
  echo mine >"$TEST_TMP/repo/u.txt"
  before=$(untracked_state "$TEST_TMP/repo")
  tracked=$(source_state "$TEST_TMP/repo")
  STUB_OUTCOME=quota STUB_STUB1_WRITES="README=one;a.txt=A" STUB_STUB2_WRITES="README=two;b/c.txt=C" fb_run || rc=$?
  assert_eq 9 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq "$tracked" "$(source_state "$TEST_TMP/repo")" "HEAD, index and tracked files"
  assert_eq "$before" "$(untracked_state "$TEST_TMP/repo")" "untracked files"
  assert_eq user "$(cat "$TEST_TMP/repo/README")" "README"
  assert_eq quota "$(cat "$sdir/round-1/outcome")" "round-1 outcome"
  assert_eq quota "$(cat "$sdir/round-2/outcome")" "round-2 outcome"
  assert_eq quota "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq all_quota "$(summary_value reason "$TEST_TMP/out")" "reason"
  assert_eq quota "$(jq -r .final_status "$sdir/summary.json")" "stage final_status"
  assert_eq 9 "$(jq -r .exit_code "$sdir/summary.json")" "stage exit_code"
  assert_eq all_quota "$(jq -r .reason "$sdir/summary.json")" "stage reason"
  assert_eq '[["stub1","quota"],["stub2","quota"]]' "$(jq -c '[.skipped[] | [.backend, .reason]]' "$sdir/summary.json")" "skipped"
  grep -qxF "fallback: stub1 quota -> stub2" "$TEST_TMP/out" || fail "stub1 fallback line missing"
  grep -qxF "fallback: stub2 quota -> none" "$TEST_TMP/out" || fail "stub2 fallback line missing"
  assert_file "$sdir/round-2/reverted/b/c.txt"
}

test_revert_keeps_user_edits() {
  local rc=0
  fb_env
  printf 'orig\n' >"$TEST_TMP/repo/x.txt"
  printf 'orig\n' >"$TEST_TMP/repo/y.txt"
  commit_all "$TEST_TMP/repo" "add x y"
  printf 'user\n' >"$TEST_TMP/repo/x.txt"
  printf 'staged\n' >"$TEST_TMP/repo/y.txt"
  git -C "$TEST_TMP/repo" add y.txt
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="x.txt=stub;y.txt=stub" STUB_STUB2_CAPTURE=x.txt fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq user "$(cat "$TEST_TMP/capture-stub2-round2")" "x.txt when stub2 started"
  assert_eq user "$(cat "$TEST_TMP/repo/x.txt")" "x.txt"
  assert_eq staged "$(cat "$TEST_TMP/repo/y.txt")" "y.txt"
  assert_eq y.txt "$(git -C "$TEST_TMP/repo" diff --cached --name-only)" "index"
  assert_eq staged "$(git -C "$TEST_TMP/repo" show :y.txt)" "staged content"
}

test_quota_keeps_changed_untracked() {
  local rc=0 sdir
  fb_env
  echo mine >"$TEST_TMP/repo/u.txt"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="u.txt=theirs;n.txt=new" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq mine "$(cat "$TEST_TMP/repo/u.txt")" "user's untracked bytes"
  assert_no_file "$TEST_TMP/repo/n.txt"
  assert_eq theirs "$(cat "$sdir/round-1/reverted/u.txt")" "child's bytes kept"
  assert_eq ok "$(cat "$sdir/round-2/outcome")" "round 2 ran"
}

test_revert_keeps_copy() {
  local rc=0 sdir
  fb_env
  printf 'orig\n' >"$TEST_TMP/repo/x.txt"
  commit_all "$TEST_TMP/repo" "add x"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="x.txt=changed;dir/new.txt=n" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  grep -q '^+changed$' "$sdir/round-1/reverted.patch" || fail "patch lacks tracked change"
  grep -q 'b/x.txt' "$sdir/round-1/reverted.patch" || fail "patch lacks x.txt"
  grep -q 'b/dir/new.txt' "$sdir/round-1/reverted.patch" || fail "patch lacks new file"
  assert_eq n "$(cat "$sdir/round-1/reverted/dir/new.txt")" "moved new file"
  assert_no_file "$TEST_TMP/repo/dir/new.txt"
  assert_eq orig "$(cat "$TEST_TMP/repo/x.txt")" "x.txt restored"
  git -C "$TEST_TMP/repo" apply --check "$sdir/round-1/reverted.patch" || fail "reverted patch does not apply"
}

test_ok_round_mentioning_quota_stays_ok() {
  local rc=0 sdir pat='429|rate.?limit|quota|usage limit|insufficient'
  (
    # shellcheck disable=SC2034
    PROG="test"
    # shellcheck source=/dev/null
    . "$REPO/lib/core-lib.sh"
    if quota_from_failure 0 "implemented 429 rate limit retry" "$pat"; then fail "ok text matched quota"; fi
    quota_from_failure 1 "RESOURCE_EXHAUSTED (code 429)" "$pat" || fail "failed 429 not quota"
  )
  fb_env
  STUB_STUB1_REPORT="Added 429 rate limit retry and Firebase quota handling" STUB_STUB1_STDERR="warning: rate limit 429" \
    STUB_STUB1_WRITES="retry.txt=kept" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq ok "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq ok "$(cat "$sdir/round-1/outcome")" "outcome"
  assert_eq kept "$(cat "$TEST_TMP/repo/retry.txt")" "file kept"
  assert_no_file "$sdir/round-1/reverted.patch"
  assert_no_file "$sdir/round-2"
  if grep -q '^fallback: ' "$TEST_TMP/out"; then fail "unexpected fallback"; fi
}

test_resume_falls_back_to_new_session() {
  local rc=0 sdir sid
  fb_env
  STUB_SESSION=sess-A STUB_WRITES="a.txt=one" impl_run --pick stub1:a:low
  sdir=$(only_stage)
  sid=${sdir##*/}
  printf 'Fix it.\nSecond line.\n' >"$TEST_TMP/feedback.md"
  printf '%s\n' "Do the task." "" "## Previous rounds" \
    "Earlier rounds of this task ran on another implementer. Check the saved stage patch and the current branch and working tree to see which earlier changes are present." \
    "" "## Feedback" "Fix it." "Second line." >"$TEST_TMP/expected.md"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="q.txt=Q" STUB_STUB2_SESSION=sess-B fb_resume "$sid" \
    --pick stub1:a:low --pick stub2:b:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq sess-A "$(cat "$TEST_TMP/resume-stub1-round2")" "stub1 resumed its session"
  assert_eq quota "$(cat "$sdir/round-2/outcome")" "round-2 outcome"
  assert_eq stub2 "$(cat "$sdir/round-3/backend")" "round-3 backend"
  assert_eq "" "$(cat "$TEST_TMP/resume-stub2-round3")" "stub2 resume arg"
  cmp -s "$TEST_TMP/expected.md" "$TEST_TMP/prompt-stub2-round3.md" || fail "stub2 prompt layout differs"
  cmp -s "$TEST_TMP/expected.md" "$sdir/round-3/prompt.md" || fail "round-3 prompt.md differs"
  assert_eq sess-B "$(cat "$sdir/round-3/session")" "round-3 session"
  assert_eq 3 "$(summary_value round "$TEST_TMP/out2")" "round"
  assert_eq "fallback: stub1 quota -> stub2" "$(line_after models: "$TEST_TMP/out2")" "fallback line"
  assert_eq one "$(cat "$TEST_TMP/repo/a.txt")" "earlier round kept"
  assert_no_file "$TEST_TMP/repo/q.txt"
}

test_resume_other_backend_first() {
  local rc=0 sdir sid
  fb_env
  STUB_SESSION=sess-A impl_run --pick stub1:a:low
  sdir=$(only_stage)
  sid=${sdir##*/}
  printf 'Fix it.' >"$TEST_TMP/feedback.md"
  printf '%s\n' "Do the task." "" "## Previous rounds" \
    "Earlier rounds of this task ran on another implementer. Check the saved stage patch and the current branch and working tree to see which earlier changes are present." \
    "" "## Feedback" >"$TEST_TMP/expected.md"
  printf 'Fix it.' >>"$TEST_TMP/expected.md"
  fb_resume "$sid" --pick stub2:b:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq "" "$(cat "$TEST_TMP/resume-stub2-round2")" "stub2 resume arg"
  cmp -s "$TEST_TMP/expected.md" "$sdir/round-2/prompt.md" || fail "switch prompt differs"
}

test_resume_same_backend_still_resumes() {
  local rc=0 sdir sid
  fb_env
  STUB_SESSION=sess-A impl_run --pick stub1:a:low
  sdir=$(only_stage)
  sid=${sdir##*/}
  printf 'Fix it.\n' >"$TEST_TMP/feedback.md"
  fb_resume "$sid" --pick stub1:a:high --pick stub2:b:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq sess-A "$(cat "$TEST_TMP/resume-stub1-round2")" "stub1 resume arg"
  assert_eq "Fix it." "$(cat "$sdir/round-2/prompt.md")" "round-2 prompt"
  assert_no_file "$sdir/round-3"
  rc=0
  STUB_STUB2_OUTCOME=quota fb_resume "$sid" --pick stub2:b:low --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit after stub2 quota"
  assert_eq "" "$(cat "$TEST_TMP/resume-stub2-round3")" "stub2 started fresh"
  assert_eq sess-A "$(cat "$TEST_TMP/resume-stub1-round4")" "stub1 resumed after stub2 quota"
  assert_eq "Fix it." "$(cat "$sdir/round-4/prompt.md")" "round-4 prompt"
}

test_resume_same_backend_without_session() {
  local rc=0 sdir sid
  fb_env
  STUB_STUB1_SESSION="" impl_run --pick stub1:a:low
  sdir=$(only_stage)
  sid=${sdir##*/}
  assert_eq "" "$(cat "$sdir/round-1/session")" "round-1 session"
  printf 'Fix it.\n' >"$TEST_TMP/feedback.md"
  fb_resume "$sid" --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq "" "$(cat "$TEST_TMP/resume-stub1-round2")" "no session to resume"
  grep -q '^## Feedback$' "$sdir/round-2/prompt.md" || fail "round-2 lacks the switch prompt"
  grep -qxF "Earlier rounds of this task ran in another session. Check the saved stage patch and the current branch and working tree to see which earlier changes are present." \
    "$sdir/round-2/prompt.md" || fail "same-backend note: $(cat "$sdir/round-2/prompt.md")"
}

test_resume_skips_reverted_session() {
  local rc=0 sdir sid
  fb_env
  STUB_SESSION=sess-A impl_run --pick stub1:a:low
  sdir=$(only_stage)
  sid=${sdir##*/}
  printf 'Fix it.\n' >"$TEST_TMP/feedback.md"
  STUB_STUB1_OUTCOME=quota fb_resume "$sid" --pick stub1:a:high --pick stub1:b:low || rc=$?
  assert_eq 9 "$rc" "exit"
  assert_eq sess-A "$(cat "$TEST_TMP/resume-stub1-round2")" "first quota round resumes"
  assert_eq "" "$(cat "$TEST_TMP/resume-stub1-round3")" "session of a reverted round is not reused"
  grep -q '^## Feedback$' "$sdir/round-3/prompt.md" || fail "round-3 lacks the switch prompt"
}

test_revert_restores_earlier_round_file() {
  local rc=0 sdir sid
  fb_env
  STUB_SESSION=sess-A STUB_WRITES="f.txt=v1" impl_run --pick stub1:a:low
  sdir=$(only_stage)
  sid=${sdir##*/}
  printf 'Fix it.\n' >"$TEST_TMP/feedback.md"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="f.txt=v2;g.txt=g" STUB_STUB2_CAPTURE=f.txt \
    fb_resume "$sid" --pick stub1:a:low --pick stub2:b:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq v1 "$(cat "$TEST_TMP/capture-stub2-round3")" "f.txt when stub2 started"
  assert_eq v1 "$(cat "$TEST_TMP/repo/f.txt")" "f.txt"
  assert_eq v2 "$(cat "$sdir/round-2/reverted/f.txt")" "changed copy kept"
  assert_eq g "$(cat "$sdir/round-2/reverted/g.txt")" "new file kept"
  assert_no_file "$TEST_TMP/repo/g.txt"
}

test_revert_paths_with_spaces() {
  local rc=0 sdir dir="$TEST_TMP/my repo"
  fb_env "$dir"
  mkdir -p "$dir/Assets"
  printf 'orig\n' >"$dir/Assets/My File.cs"
  printf 'orig\n' >"$dir/Assets/[a].cs"
  printf 'orig\n' >"$dir/Assets/a.cs"
  commit_all "$dir" "add assets"
  printf 'user\n' >"$dir/Assets/a.cs"
  RUN_REPO="$dir" STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="Assets/Şekil 1.cs=new;Assets/My File.cs=edited;Assets/[a].cs=edited" \
    fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_no_file "$dir/Assets/Şekil 1.cs"
  assert_eq new "$(cat "$sdir/round-1/reverted/Assets/Şekil 1.cs")" "moved new file"
  assert_eq orig "$(cat "$dir/Assets/My File.cs")" "tracked file with a space"
  assert_eq orig "$(cat "$dir/Assets/[a].cs")" "tracked file with brackets"
  assert_eq user "$(cat "$dir/Assets/a.cs")" "glob-like name left a.cs alone"
  grep -qF 'b/Assets/Şekil 1.cs' "$sdir/round-1/reverted.patch" || fail "patch lacks the new file"
  grep -qF 'b/Assets/My File.cs' "$sdir/round-1/reverted.patch" || fail "patch lacks the tracked file"
}

test_fallback_then_failed() {
  local rc=0 sdir
  fb_env
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="a.txt=A" STUB_STUB2_OUTCOME=failed fb_run || rc=$?
  assert_eq 5 "$rc" "exit"
  sdir=$(only_stage)
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_eq failed "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq "fallback: stub1 quota -> stub2" "$(line_after models: "$TEST_TMP/out")" "fallback line"
  assert_eq failed "$(cat "$sdir/round-2/outcome")" "round-2 outcome"
}

test_quota_discards_gitignore_change() {
  local rc=0 sdir
  fb_env
  printf 'secret.txt\n' >"$TEST_TMP/repo/.gitignore"
  commit_all "$TEST_TMP/repo" "ignore secret"
  echo hidden >"$TEST_TMP/repo/secret.txt"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES=".gitignore=other.txt" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq secret.txt "$(cat "$TEST_TMP/repo/.gitignore")" "source .gitignore"
  assert_eq hidden "$(cat "$TEST_TMP/repo/secret.txt")" "ignored user file stays"
  grep -q '^+other.txt$' "$sdir/round-1/reverted.patch" || fail "reverted.patch lacks the .gitignore change"
  if grep -q '^diff --git a/secret.txt' "$sdir/round-1/reverted.patch"; then fail "reverted.patch has secret.txt"; fi
}

test_resolve_failure_skips_pick() {
  local rc=0 sdir
  fb_env
  STUB_STUB1_RESOLVE_RC=2 fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq stub2 "$(cat "$sdir/round-1/backend")" "round-1 backend"
  assert_no_file "$sdir/round-2"
  grep -qxF "fallback: stub1 resolve failed (exit 2) -> next" "$TEST_TMP/out" || fail "resolve fallback line missing"
  rm -rf "$STATE"
  rc=0
  STUB_RESOLVE_RC=2 fb_run || rc=$?
  assert_eq 2 "$rc" "exit when no pick resolves"
  assert_no_file "$STATE"
}

test_resolve_failure_after_quota_round() {
  local rc=0 sdir
  fb_env
  AI_IMPL_CHAIN=stub1,stub2,stub STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="a.txt=A" STUB_STUB2_RESOLVE_RC=2 \
    impl_run --pick stub1:a:low --pick stub2:b:low --pick stub:c:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq quota "$(cat "$sdir/round-1/outcome")" "round-1 outcome"
  assert_eq stub "$(cat "$sdir/round-2/backend")" "round-2 backend"
  assert_no_file "$TEST_TMP/repo/a.txt"
  grep -qxF "fallback: stub2 resolve failed (exit 2) -> next" "$TEST_TMP/out" || fail "resolve fallback line missing"
}

test_resume_skips_session_tainted_earlier() {
  local rc=0 sdir sid
  fb_env
  STUB_SESSION=sess-A impl_run --pick stub1:a:low
  sdir=$(only_stage)
  sid=${sdir##*/}
  printf 'Fix it.\n' >"$TEST_TMP/feedback.md"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="q.txt=Q" fb_resume "$sid" --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "quota resume exit"
  assert_eq sess-A "$(cat "$TEST_TMP/resume-stub1-round2")" "round 2 resumed the session"
  assert_eq sess-A "$(cat "$sdir/round-2/resume")" "round-2 resume file"
  assert_eq "" "$(cat "$sdir/round-1/resume")" "round-1 resume file"
  rc=0
  fb_resume "$sid" --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq "" "$(cat "$TEST_TMP/resume-stub1-round3")" "tainted session not resumed"
  grep -q '^## Feedback$' "$sdir/round-3/prompt.md" || fail "round-3 lacks the switch prompt"
}

test_revert_backslash_name() {
  local rc=0 sdir
  fb_env
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES='a\b.txt=x' fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_no_file "$TEST_TMP/repo/a\b.txt"
  assert_eq x "$(cat "$sdir/round-1/reverted/a\b.txt")" "moved file"
}

test_revert_symlinks() {
  local rc=0 sdir
  fb_env
  ln -s README "$TEST_TMP/repo/user-link"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_RUN="ln -s nowhere dangling && ln -s README good" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_no_file "$TEST_TMP/repo/dangling"
  assert_no_file "$TEST_TMP/repo/good"
  assert_link "$sdir/round-1/reverted/dangling" nowhere
  assert_link "$sdir/round-1/reverted/good" README
  assert_link "$TEST_TMP/repo/user-link" README
}

test_unreadable_file_is_protected() {
  local rc=0 rc2=0 sdir
  fb_env
  echo secret >"$TEST_TMP/repo/secret.bin"
  chmod 000 "$TEST_TMP/repo/secret.bin"
  STUB_STUB1_WRITES="a.txt=A" impl_run --pick stub1:a:low || rc=$?
  sdir=$(only_stage)
  printf 'Again\n' >"$TEST_TMP/feedback.md"
  STUB_STUB1_WRITES="secret.bin=child" fb_resume "${sdir##*/}" --pick stub1:a:low || rc2=$?
  chmod 600 "$TEST_TMP/repo/secret.bin"
  assert_eq 0 "$rc" "exit"
  grep -qF 'WARNING: not copied into the private workspace (unreadable or special): secret.bin' "$TEST_TMP/out" ||
    fail "warning missing: $(cat "$TEST_TMP/out")"
  assert_eq A "$(cat "$TEST_TMP/repo/a.txt")" "published file"
  assert_eq 9 "$rc2" "exit when the child writes over it"
  assert_eq retained "$(cat "$sdir/round-2/disposition")" "disposition"
  assert_eq secret "$(cat "$TEST_TMP/repo/secret.bin")" "protected file"
  rm -rf "$sdir/checkout"
}

test_quota_archives_ignored_change() {
  local rc=0 sdir
  fb_env
  printf 'build/\n' >"$TEST_TMP/repo/.gitignore"
  commit_all "$TEST_TMP/repo" "ignore build"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="build/x=1;a.txt=A" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_no_file "$TEST_TMP/repo/build/x"
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_eq build/x "$(cat "$sdir/round-1/ignored.changed")" "ignored.changed"
  assert_eq 1 "$(cat "$sdir/round-1/ignored/build/x")" "archived ignored copy"
  if grep -q 'build/x' "$sdir/round-1/reverted.patch"; then fail "reverted.patch has the ignored file"; fi
}

test_revert_skips_node_modules_cache() {
  local rc=0 sdir
  fb_env
  printf 'node_modules/\n' >"$TEST_TMP/repo/.gitignore"
  commit_all "$TEST_TMP/repo" "ignore node_modules"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="node_modules/.vite/x.json=1;app/node_modules/.vitest-cache/m.json=2;a.txt=A" \
    STUB_STUB2_WRITES="b.txt=B" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_file "$sdir/round-2/outcome"
  assert_eq ok "$(cat "$sdir/round-2/outcome")" "round-2 outcome"
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_file "$TEST_TMP/repo/b.txt"
  if grep -q 'unsafe revert' "$TEST_TMP/out"; then fail "unexpected unsafe revert: $(cat "$TEST_TMP/out")"; fi
}

test_quota_discards_git_config_change() {
  local rc=0 sdir
  fb_env
  cp "$TEST_TMP/repo/.git/config" "$TEST_TMP/config.orig"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="a.txt=A" STUB_STUB1_RUN="git config core.editor vi" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  cmp -s "$TEST_TMP/config.orig" "$TEST_TMP/repo/.git/config" || fail "source git config changed"
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_eq ok "$(cat "$sdir/round-2/outcome")" "round 2 ran"
}

add_submodule() {
  make_repo "$TEST_TMP/subsrc"
  git -C "$TEST_TMP/repo" -c protocol.file.allow=always submodule add -q "$TEST_TMP/subsrc" sub
  commit_all "$TEST_TMP/repo" "add sub"
}

test_revert_ignores_dirty_submodule() {
  local rc=0 sdir
  fb_env
  add_submodule
  echo user >"$TEST_TMP/repo/sub/README"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="a.txt=A" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_eq user "$(cat "$TEST_TMP/repo/sub/README")" "user edit inside the submodule"
  if grep -q 'Subproject' "$sdir/round-1/reverted.patch"; then fail "reverted.patch has the dirty submodule"; fi
  git -C "$TEST_TMP/repo" apply --check "$sdir/round-1/reverted.patch" || fail "reverted patch does not apply"
}

SUBMODULE_COMMIT="cd sub && echo c >c.txt && git add c.txt && git -c user.name=t -c user.email=t@e -c commit.gpgsign=false commit -q -m c"

test_submodule_commit_is_not_published() {
  local rc=0 sdir head
  fb_env
  add_submodule
  head=$(git -C "$TEST_TMP/repo/sub" rev-parse HEAD)
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="a.txt=A" STUB_STUB1_RUN="$SUBMODULE_COMMIT" fb_run || rc=$?
  assert_eq 0 "$rc" "quota exit"
  assert_eq "$head" "$(git -C "$TEST_TMP/repo/sub" rev-parse HEAD)" "source submodule HEAD after quota"
  assert_no_file "$TEST_TMP/repo/a.txt"
  rm -rf "$STATE"
  rc=0
  STUB_STUB1_WRITES="a.txt=A" STUB_STUB1_RUN="$SUBMODULE_COMMIT" impl_run --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "publish exit"
  sdir=$(only_stage)
  assert_eq refused "$(cat "$sdir/round-1/disposition")" "disposition"
  grep -qF 'a submodule commit cannot be published' "$TEST_TMP/out" || fail "message missing: $(cat "$TEST_TMP/out")"
  assert_eq "$head" "$(git -C "$TEST_TMP/repo/sub" rev-parse HEAD)" "source submodule HEAD after publish"
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_no_file "$TEST_TMP/repo/sub/c.txt"
}

test_discard_survives_locked_files() {
  local rc=0 sdir
  fb_env
  mkdir "$TEST_TMP/repo/d"
  printf 'orig\n' >"$TEST_TMP/repo/d/x.txt"
  commit_all "$TEST_TMP/repo" "add d"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES="d/x.txt=changed;n.txt=new" \
    STUB_STUB1_RUN="chmod a-w d && echo y >locked && chflags uchg locked" fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq discarded "$(cat "$sdir/round-1/disposition")" "disposition"
  assert_eq ok "$(cat "$sdir/round-2/outcome")" "round 2 ran"
  assert_no_file "$sdir/checkout"
  assert_eq orig "$(cat "$TEST_TMP/repo/d/x.txt")" "source d/x.txt"
  assert_no_file "$TEST_TMP/repo/n.txt"
  assert_no_file "$TEST_TMP/repo/locked"
  assert_eq y "$(cat "$sdir/round-1/reverted/locked")" "archived locked file"
  assert_eq new "$(cat "$sdir/round-1/reverted/n.txt")" "archived new file"
}
test_quota_discard_keeps_unsaved_work() {
  local rc=0 sdir id
  fb_env
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES='a.txt=A;b.txt=B' STUB_STUB1_RUN='chmod 000 a.txt' \
    STUB_STUB2_WRITES='c.txt=C' fb_run || rc=$?
  assert_eq 9 "$rc" "exit"
  sdir=$(only_stage)
  id=${sdir##*/}
  assert_eq refused "$(cat "$sdir/round-1/disposition")" "disposition"
  assert_eq workspace_kept "$(jq -r .reason "$sdir/summary.json")" "stage reason"
  grep -qxF 'fallback: stub1 quota -> stopped, could not discard the private workspace' "$TEST_TMP/out" ||
    fail "fallback line missing: $(cat "$TEST_TMP/out")"
  grep -qF 'ERROR: could not save the discarded changes of round 1: could not copy a.txt into reverted/: Permission denied' "$TEST_TMP/out" ||
    fail "error missing: $(cat "$TEST_TMP/out")"
  grep -qF '; the workspace is kept' "$TEST_TMP/out" || fail "kept note missing: $(cat "$TEST_TMP/out")"
  assert_file "$sdir/checkout/a.txt"
  assert_eq B "$(cat "$sdir/checkout/b.txt")" "checkout kept"
  assert_no_file "$sdir/round-1/reverted.patch"
  assert_no_file "$sdir/round-1/reverted.patch.tmp"
  assert_no_file "$sdir/round-1/reverted"
  assert_no_file "$sdir/round-1/.reverted.tmp"
  assert_no_file "$sdir/round-2"
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_no_file "$TEST_TMP/repo/c.txt"
  rc=0
  "$IMPL" workspace "$id" discard >"$TEST_TMP/ws.out" 2>&1 || rc=$?
  assert_eq 9 "$rc" "workspace discard exit"
  grep -qF 'ERROR: could not save the discarded changes of round 1:' "$TEST_TMP/ws.out" ||
    fail "discard error missing: $(cat "$TEST_TMP/ws.out")"
  assert_eq refused "$(cat "$sdir/round-1/disposition")" "disposition after discard"
  assert_eq B "$(cat "$sdir/checkout/b.txt")" "checkout kept after discard"
  rc=0
  "$IMPL" workspace "$id" publish >"$TEST_TMP/ws.out" 2>&1 || rc=$?
  assert_eq 9 "$rc" "publish exit"
  grep -qxF 'ERROR: round 1 hit its quota, so impl does not publish it.' "$TEST_TMP/ws.out" || fail "quota refusal: $(cat "$TEST_TMP/ws.out")"
  rc=0
  "$IMPL" workspace "$id" publish --force >"$TEST_TMP/ws.out" 2>&1 || rc=$?
  assert_eq 9 "$rc" "publish --force exit"
  assert_file "$sdir/checkout/b.txt"
  assert_no_file "$TEST_TMP/repo/b.txt"
  rc=0
  "$IMPL" workspace "$id" discard --force >"$TEST_TMP/ws.out" 2>&1 || rc=$?
  assert_eq 0 "$rc" "discard --force exit: $(cat "$TEST_TMP/ws.out")"
  grep -qF 'WARNING: discarded round 1 without saving reverted/, reverted.patch, changes.txt: could not copy a.txt into reverted/' "$TEST_TMP/ws.out" ||
    fail "force warning missing: $(cat "$TEST_TMP/ws.out")"
  assert_eq discarded "$(cat "$sdir/round-1/disposition")" "disposition after force"
  assert_no_file "$sdir/checkout"
  grep -qF 'not saved: reverted/, reverted.patch, changes.txt' "$sdir/round-1/evidence-incomplete" ||
    fail "evidence-incomplete: $(cat "$sdir/round-1/evidence-incomplete")"
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_no_file "$TEST_TMP/repo/b.txt"
}
