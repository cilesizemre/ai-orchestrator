#!/bin/bash

plan_env() {
  IMPL="$REPO/bin/impl"
  AI_PLAN_FILE="$TEST_TMP/data/sessions/s-1/plan.json"
  export IMPL AI_PLAN_FILE
}

plan() {
  "$IMPL" plan "$@" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

plan_jq() {
  jq -r "$1" "$AI_PLAN_FILE" || fail "jq failed: $1"
}

test_plan_set_writes_file() {
  local rc=0
  plan_env
  plan set "Add parser" "Wire UI" "Ship it" || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_file "$AI_PLAN_FILE"
  assert_eq 1 "$(plan_jq '.schema')" "schema"
  assert_eq '["1","2","3"]' "$(plan_jq '[.tasks[].id] | tojson')" "ids"
  assert_eq '["Add parser","Wire UI","Ship it"]' "$(plan_jq '[.tasks[].title] | tojson')" "titles"
  assert_eq '[false,false,false]' "$(plan_jq '[.tasks[].done] | tojson')" "done"
  assert_eq '["schema","tasks","updated_at"]' "$(plan_jq 'keys_unsorted | tojson')" "keys"
  assert_eq '["id","title","done"]' "$(plan_jq '.tasks[0] | keys_unsorted | tojson')" "task keys"
  plan_jq '.updated_at' | grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$' || fail "updated_at: $(plan_jq '.updated_at')"
  assert_eq "$(printf '[ ] 1 Add parser\n[ ] 2 Wire UI\n[ ] 3 Ship it')" "$(cat "$TEST_TMP/out")" "output"
  assert_eq plan.json "$(ls -A "$(dirname "$AI_PLAN_FILE")")" "no temp files"
}

test_plan_set_keeps_unchanged_done() {
  plan_env
  plan set A B C D
  plan 'done' 1 2 4
  plan set A B2 C D E
  assert_eq '[true,false,false,true,false]' "$(plan_jq '[.tasks[].done] | tojson')" "done after change"
  plan set D A
  assert_eq '[false,false]' "$(plan_jq '[.tasks[].done] | tojson')" "done after reorder"
}

test_plan_set_odd_titles() {
  plan_env
  plan set -- "-r" "--help me" 'say "hi"; a\b' "Şekil 1"
  assert_eq '["-r","--help me","say \"hi\"; a\\b","Şekil 1"]' "$(plan_jq '[.tasks[].title] | tojson')" "titles"
}

test_plan_done() {
  local rc=0
  plan_env
  plan set A B
  plan 'done' 2 || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq '[false,true]' "$(plan_jq '[.tasks[].done] | tojson')" "done"
  assert_eq "$(printf '[ ] 1 A\n[x] 2 B')" "$(cat "$TEST_TMP/out")" "output"
  plan 'done' 2 1
  assert_eq '[true,true]' "$(plan_jq '[.tasks[].done] | tojson')" "done twice"
}

test_plan_done_concurrent() {
  local n=15 i pids=() pid rc
  plan_env
  plan set $(seq 1 "$n")
  for i in $(seq 1 "$n"); do
    "$IMPL" plan 'done' "$i" >"$TEST_TMP/out.$i" 2>"$TEST_TMP/err.$i" &
    pids+=("$!")
  done
  i=0
  for pid in "${pids[@]}"; do
    i=$((i + 1))
    rc=0
    wait "$pid" || rc=$?
    assert_eq 0 "$rc" "exit of done $i: $(cat "$TEST_TMP/err.$i")"
  done
  assert_eq "$n" "$(plan_jq '[.tasks[] | select(.done == true)] | length')" "done count"
  assert_eq plan.json "$(ls -A "$(dirname "$AI_PLAN_FILE")")" "no temp files"
}

test_plan_set_keeps_corrupt_plan() {
  local rc=0 dir backup
  plan_env
  dir=$(dirname "$AI_PLAN_FILE")
  mkdir -p "$dir"
  printf '{"tasks": [broken' >"$AI_PLAN_FILE"
  cp "$AI_PLAN_FILE" "$TEST_TMP/corrupt.json"
  plan set A B || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq '[false,false]' "$(plan_jq '[.tasks[].done] | tojson')" "new plan"
  backup=$(find "$dir" -name 'plan.json.corrupt.*')
  [ -n "$backup" ] || fail "no backup in: $(ls -A "$dir")"
  cmp -s "$TEST_TMP/corrupt.json" "$backup" || fail "backup differs"
  grep -qF "$backup" "$TEST_TMP/err" || fail "warning: $(cat "$TEST_TMP/err")"
}

test_plan_done_unknown_id() {
  local rc=0 id
  plan_env
  plan set A B
  cp "$AI_PLAN_FILE" "$TEST_TMP/before.json"
  plan 'done' 1 3 || rc=$?
  assert_eq 2 "$rc" "exit"
  grep -qF 'task 3 is not in the plan' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  cmp -s "$TEST_TMP/before.json" "$AI_PLAN_FILE" || fail "plan changed"
  for id in ../x "" "a b"; do
    rc=0
    plan 'done' "$id" || rc=$?
    assert_eq 2 "$rc" "exit for [$id]"
  done
  rc=0
  plan 'done' || rc=$?
  assert_eq 2 "$rc" "exit without ids"
  cmp -s "$TEST_TMP/before.json" "$AI_PLAN_FILE" || fail "plan changed"
}

test_plan_done_without_plan() {
  local rc=0
  plan_env
  plan 'done' 1 || rc=$?
  assert_eq 2 "$rc" "exit"
  grep -qF 'no plan recorded' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_no_file "$AI_PLAN_FILE"
}

test_plan_show() {
  local rc=0
  plan_env
  plan show || rc=$?
  assert_eq 0 "$rc" "exit without plan"
  assert_eq "no plan recorded" "$(cat "$TEST_TMP/out")" "output without plan"
  plan set A B
  plan 'done' 1
  plan show
  assert_eq "$(printf '[x] 1 A\n[ ] 2 B')" "$(cat "$TEST_TMP/out")" "output"
  rc=0
  plan show extra || rc=$?
  assert_eq 2 "$rc" "exit with an argument"
}

test_plan_without_env() {
  local rc=0
  plan_env
  unset AI_PLAN_FILE
  plan set A B || rc=$?
  assert_eq 0 "$rc" "set exit"
  assert_eq "plan: not recorded (AI_PLAN_FILE is not set)" "$(cat "$TEST_TMP/out")" "set note"
  plan 'done' 1 || rc=$?
  assert_eq 0 "$rc" "done exit"
  assert_eq "plan: not recorded (AI_PLAN_FILE is not set)" "$(cat "$TEST_TMP/out")" "done note"
  AI_PLAN_FILE="" plan show || rc=$?
  assert_eq 0 "$rc" "show exit"
  assert_eq "no plan recorded" "$(cat "$TEST_TMP/out")" "show output"
  rc=0
  plan set A " " || rc=$?
  assert_eq 2 "$rc" "empty title still refused"
  rc=0
  plan 'done' ../x || rc=$?
  assert_eq 2 "$rc" "bad id still refused"
  assert_no_file "$TEST_TMP/data"
}

test_plan_relative_path() {
  local rc=0
  plan_env
  AI_PLAN_FILE=rel/plan.json plan set A || rc=$?
  assert_eq 2 "$rc" "set exit"
  grep -qF 'AI_PLAN_FILE is not an absolute path' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_no_file "$TEST_TMP/rel"
  rc=0
  AI_PLAN_FILE=rel/plan.json plan show || rc=$?
  assert_eq 2 "$rc" "show exit"
}

test_plan_empty_title() {
  local rc=0 title
  plan_env
  for title in "" " " "$(printf '\t\n')"; do
    rc=0
    plan set A "$title" || rc=$?
    assert_eq 2 "$rc" "exit for [$title]"
  done
  rc=0
  plan set || rc=$?
  assert_eq 2 "$rc" "exit without titles"
  assert_no_file "$AI_PLAN_FILE"
}

test_plan_usage() {
  local rc=0
  plan_env
  plan || rc=$?
  assert_eq 2 "$rc" "bare exit"
  grep -q 'impl plan set' "$TEST_TMP/err" || fail "usage missing"
  rc=0
  plan nope || rc=$?
  assert_eq 2 "$rc" "unknown exit"
  rc=0
  plan --help || rc=$?
  assert_eq 0 "$rc" "help exit"
  grep -q 'impl plan set' "$TEST_TMP/out" || fail "help missing"
  rc=0
  plan set --help || rc=$?
  assert_eq 0 "$rc" "set help exit"
  assert_no_file "$AI_PLAN_FILE"
}

test_plan_needs_no_repo() {
  local rc=0
  plan_env
  mkdir "$TEST_TMP/plain"
  (cd "$TEST_TMP/plain" && AI_IMPL_CHAIN="" "$IMPL" plan set A) >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  assert_file "$AI_PLAN_FILE"
}

test_plan_refuses_option_like_args() {
  local rc=0
  plan_env
  plan set --repo /x a || rc=$?
  assert_eq 2 "$rc" "set exit"
  grep -qF 'unknown option: --repo' "$TEST_TMP/err" || fail "set message: $(cat "$TEST_TMP/err")"
  assert_no_file "$AI_PLAN_FILE"
  plan set A B
  cp "$AI_PLAN_FILE" "$TEST_TMP/plan.before"
  rc=0
  plan 'done' 1 --repo /x || rc=$?
  assert_eq 2 "$rc" "done exit"
  grep -qF 'unknown option: --repo' "$TEST_TMP/err" || fail "done message: $(cat "$TEST_TMP/err")"
  cmp -s "$TEST_TMP/plan.before" "$AI_PLAN_FILE" || fail "plan changed"
  plan 'done' -- 1
  assert_eq '[true,false]' "$(plan_jq '[.tasks[].done] | tojson')" "done after --"
}
