#!/bin/bash

lock_path() { printf '%s\n' "$TEST_TMP/repo/.git/ai-impl.lock"; }

lock_start_of() { TZ=UTC LC_ALL=C ps -o lstart= -p "$1"; }

lock_write_owner() {
  local dir
  dir=$(lock_path)
  mkdir "$dir"
  printf 'pid %s\npid_start %s\nhost %s\ncommand resume\nstage st-old\nstarted 2026-01-02 03:04:05\n' \
    "$1" "$2" "$3" >"$dir/owner"
}

lock_dead_pid() {
  sleep 30 &
  DEAD_PID=$!
  DEAD_START=$(lock_start_of "$DEAD_PID")
  kill "$DEAD_PID"
  wait "$DEAD_PID" 2>/dev/null || true
  [ -n "$DEAD_START" ] || fail "no start time for pid $DEAD_PID"
}

lock_minute_ago() {
  date -v-60S +%Y%m%d%H%M.%S 2>/dev/null || date -d '-60 seconds' +%Y%m%d%H%M.%S
}

lock_leftovers() {
  local f
  for f in "$TEST_TMP/repo/.git"/ai-impl.lock*; do
    if [ -e "$f" ]; then echo "${f##*/}"; fi
  done
}

lock_assert_reclaimed() {
  assert_eq "" "$(lock_leftovers)" "lock leftovers"
  only_stage >/dev/null
}

test_lock_stale_dead_pid() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  lock_dead_pid
  lock_write_owner "$DEAD_PID" "$DEAD_START" "$(lock_host)"
  impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  grep -qxF "WARNING: removed a stale lock from pid $DEAD_PID (started 2026-01-02 03:04:05)" "$TEST_TMP/err" ||
    fail "no stale warning: $(cat "$TEST_TMP/err")"
  lock_assert_reclaimed
}

test_lock_live_owner() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  lock_write_owner "$$" "$(lock_start_of "$$")" "$(lock_host)"
  cp "$(lock_path)/owner" "$TEST_TMP/owner.before"
  impl_run --pick stub:x:low || rc=$?
  assert_eq 7 "$rc" "exit"
  grep -qxF "impl: another impl run holds the lock: resume stage st-old, pid $$, started 2026-01-02 03:04:05" "$TEST_TMP/err" ||
    fail "busy message: $(cat "$TEST_TMP/err")"
  cmp -s "$TEST_TMP/owner.before" "$(lock_path)/owner" || fail "owner file changed"
  assert_no_file "$STATE"
}

test_lock_pid_reuse() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  lock_write_owner "$$" "Mon Jan  1 00:00:00 2001" "$(lock_host)"
  impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  grep -qxF "WARNING: removed a stale lock from pid $$ (started 2026-01-02 03:04:05)" "$TEST_TMP/err" ||
    fail "no stale warning: $(cat "$TEST_TMP/err")"
  lock_assert_reclaimed
}

test_lock_other_host() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  lock_dead_pid
  lock_write_owner "$DEAD_PID" "$DEAD_START" other-host.example
  impl_run --pick stub:x:low || rc=$?
  assert_eq 7 "$rc" "exit"
  grep -qF "another impl run on host other-host.example holds the lock: resume stage st-old, pid $DEAD_PID" "$TEST_TMP/err" ||
    fail "host message: $(cat "$TEST_TMP/err")"
  assert_file "$(lock_path)/owner"
  assert_no_file "$STATE"
}

test_lock_fresh_without_owner() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  mkdir "$(lock_path)"
  impl_run --pick stub:x:low || rc=$?
  assert_eq 7 "$rc" "exit"
  grep -qF "another impl run holds the lock: $(lock_path) (no owner file)" "$TEST_TMP/err" ||
    fail "busy message: $(cat "$TEST_TMP/err")"
  [ -d "$(lock_path)" ] || fail "fresh lock was removed"
  assert_no_file "$STATE"
}

test_lock_old_without_owner() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  mkdir "$(lock_path)"
  touch -t "$(lock_minute_ago)" "$(lock_path)"
  impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  grep -qxF "WARNING: removed a stale lock with no owner file: $(lock_path)" "$TEST_TMP/err" ||
    fail "no stale warning: $(cat "$TEST_TMP/err")"
  lock_assert_reclaimed
}

test_lock_heals_stuck_reclaim() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  lock_dead_pid
  lock_write_owner "$DEAD_PID" "$DEAD_START" "$(lock_host)"
  mkdir "$(lock_path).reclaim"
  touch -t "$(lock_minute_ago)" "$(lock_path).reclaim"
  impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  grep -qF "WARNING: removed a stale lock from pid $DEAD_PID" "$TEST_TMP/err" ||
    fail "no stale warning: $(cat "$TEST_TMP/err")"
  lock_assert_reclaimed
}

test_lock_parent_not_writable() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  chmod 555 "$TEST_TMP/repo/.git"
  impl_run --pick stub:x:low || rc=$?
  chmod 755 "$TEST_TMP/repo/.git"
  assert_eq 2 "$rc" "exit: $(cat "$TEST_TMP/err")"
  grep -qF "impl: cannot create the lock $(lock_path): Permission denied" "$TEST_TMP/err" ||
    fail "filesystem message: $(cat "$TEST_TMP/err")"
  if grep -qF 'holds the lock' "$TEST_TMP/err"; then fail "filesystem error reported as a held lock"; fi
  assert_eq "" "$(lock_leftovers)" "lock leftovers"
  assert_no_file "$STATE"
}

lock_resume() {
  local rc=0
  "$IMPL" resume "$1" "$TEST_TMP/feedback.md" --pick stub1:a:low >"$TEST_TMP/out-$2" 2>"$TEST_TMP/err-$2" || rc=$?
  echo "$rc" >"$TEST_TMP/rc-$2.tmp"
  mv "$TEST_TMP/rc-$2.tmp" "$TEST_TMP/rc-$2"
}

lock_wait_first() {
  local i
  for ((i=0; i<1500; i++)); do
    if [ -f "$TEST_TMP/rc-a" ] || [ -f "$TEST_TMP/rc-b" ]; then return 0; fi
    sleep 0.02
  done
  fail "no resume finished"
}

test_lock_parallel_resumes() {
  local sdir id codes loser
  fb_env
  impl_run --pick stub1:a:low
  sdir=$(only_stage)
  id=${sdir##*/}
  printf 'Again\n' >"$TEST_TMP/feedback.md"
  export STUB_STUB1_RUN='for i in $(seq 1500); do [ ! -f "$TEST_TMP/release" ] || break; sleep 0.02; done'
  lock_resume "$id" a &
  lock_resume "$id" b &
  lock_wait_first
  : >"$TEST_TMP/release"
  wait
  codes=$(cat "$TEST_TMP/rc-a" "$TEST_TMP/rc-b" | sort | paste -sd ' ' -)
  assert_eq "0 7" "$codes" "exit codes"
  loser=a
  if [ "$(cat "$TEST_TMP/rc-b")" = 7 ]; then loser=b; fi
  grep -qF 'another impl run holds the lock' "$TEST_TMP/err-$loser" || fail "loser message: $(cat "$TEST_TMP/err-$loser")"
  assert_eq ok "$(cat "$sdir/round-2/outcome")" "round 2 outcome"
  assert_no_file "$sdir/round-3"
  assert_eq "" "$(lock_leftovers)" "lock leftovers"
}
