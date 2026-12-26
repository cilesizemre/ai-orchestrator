#!/bin/bash

run_roots() {
  AI_ORCHESTRATOR_ROOTS_FILE="$TEST_TMP/roots" "$REPO/bin/ai" roots "$@" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

test_roots_list_add_remove() {
  local rc=0 dir="$TEST_TMP/my projects" link="$TEST_TMP/projects-link" gone="$TEST_TMP/gone"
  mkdir -p "$dir" "$gone"
  ln -s "$dir" "$link"

  run_roots list || rc=$?
  assert_eq 0 "$rc" "empty list exit"
  assert_eq "" "$(cat "$TEST_TMP/out")" "empty list output"

  run_roots add "$link" || rc=$?
  assert_eq 0 "$rc" "add symlink exit: $(cat "$TEST_TMP/err")"
  assert_eq "$dir" "$(cat "$TEST_TMP/out")" "add prints physical path"
  assert_eq "$dir" "$(cat "$TEST_TMP/roots")" "roots file stores physical path"

  (cd "$dir" && run_roots add .) || rc=$?
  assert_eq 0 "$rc" "duplicate add exit"
  assert_eq 1 "$(wc -l <"$TEST_TMP/roots" | tr -d ' ')" "no duplicate line"

  printf '# keep comment\n' >>"$TEST_TMP/roots"
  run_roots add "$gone" || rc=$?
  assert_eq 0 "$rc" "add second root"
  assert_eq "$dir
$gone" "$(AI_ORCHESTRATOR_ROOTS_FILE="$TEST_TMP/roots" "$REPO/bin/ai" roots)" "list prints both roots"

  run_roots remove "$link" || rc=$?
  assert_eq 0 "$rc" "remove symlink exit"
  assert_eq "$gone" "$(AI_ORCHESTRATOR_ROOTS_FILE="$TEST_TMP/roots" "$REPO/bin/ai" roots list)" "first root removed"
  grep -qxF '# keep comment' "$TEST_TMP/roots" || fail "comment lost: $(cat "$TEST_TMP/roots")"

  rmdir "$gone"
  run_roots remove "$gone" || rc=$?
  assert_eq 0 "$rc" "remove missing dir exit"
  assert_eq "" "$(AI_ORCHESTRATOR_ROOTS_FILE="$TEST_TMP/roots" "$REPO/bin/ai" roots list)" "all roots removed"
}

test_roots_refuses_unsafe_targets_and_coordinator() {
  local rc=0 real="$TEST_TMP/real-roots" link="$TEST_TMP/link-roots"
  rc=0
  run_roots add / || rc=$?
  assert_eq 2 "$rc" "refuse slash"
  rc=0
  run_roots add "$TEST_TMP/does-not-exist" || rc=$?
  assert_eq 2 "$rc" "refuse missing dir"
  rc=0
  run_roots remove / || rc=$?
  assert_eq 2 "$rc" "refuse removing slash"

  mkdir -p "$TEST_TMP/proj"
  : >"$real"
  ln -s "$real" "$link"
  rc=0
  AI_ORCHESTRATOR_ROOTS_FILE="$link" "$REPO/bin/ai" roots add "$TEST_TMP/proj" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "refuse symlink roots file"

  rc=0
  AI_COORDINATOR=agy AI_ORCHESTRATOR_ROOTS_FILE="$TEST_TMP/roots" "$REPO/bin/ai" roots add "$TEST_TMP/proj" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "refuse inside coordinator session"
  grep -qF 'cannot run inside a coordinator session' "$TEST_TMP/err" || fail "coordinator error: $(cat "$TEST_TMP/err")"
}

test_roots_exit_3_names_ai_roots_add() {
  local rc=0 repo="$TEST_TMP/repo" roots="$TEST_TMP/roots"
  make_repo "$repo"
  AI_ORCHESTRATOR_ROOTS_FILE="$roots" AI_IMPL_CHAIN=codex "$REPO/bin/impl" check --repo "$repo" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 3 "$rc" "missing allowlist exit"
  grep -qF 'ai roots add' "$TEST_TMP/err" || fail "missing hint: $(cat "$TEST_TMP/err")"

  printf '%s\n' "$TEST_TMP/other" >"$roots"
  rc=0
  AI_ORCHESTRATOR_ROOTS_FILE="$roots" AI_IMPL_CHAIN=codex "$REPO/bin/impl" check --repo "$repo" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 3 "$rc" "not allowed exit"
  grep -qF "ai roots add $repo" "$TEST_TMP/err" || fail "missing repo hint: $(cat "$TEST_TMP/err")"
}
