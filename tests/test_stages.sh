#!/bin/bash

sg_cmd() {
  "$IMPL" "$@" >"$TEST_TMP/sg.out" 2>"$TEST_TMP/sg.err"
}

sg_has() {
  grep -qxF -- "$1" "$TEST_TMP/sg.out" || fail "missing [$1] in: $(cat "$TEST_TMP/sg.out" "$TEST_TMP/sg.err")"
}

sg_lacks() {
  if grep -qF -- "$1" "$TEST_TMP/sg.out"; then fail "unexpected [$1] in: $(cat "$TEST_TMP/sg.out")"; fi
}

sg_line() {
  grep -F -- "$1" "$TEST_TMP/sg.out" | head -n 1
}

sg_json() {
  jq -e "$1" "$TEST_TMP/sg.out" >/dev/null || fail "json check [$1] failed on: $(cat "$TEST_TMP/sg.out" "$TEST_TMP/sg.err")"
}

sg_old() { printf '2020-01-01T00:00:00Z\n'; }

sg_now() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }

sg_fake() {
  local dir="$STATE/$1"
  mkdir -p "$dir/round-1"
  printf '%s\n' "$2" >"$dir/repo"
  printf '{"schema":1,"stage_id":"%s","final_status":"ok","exit_code":0,"reason":"ok","updated_at":"%s"}\n' \
    "$1" "$3" >"$dir/summary.json"
  echo ok >"$dir/round-1/outcome"
  echo published >"$dir/round-1/disposition"
}

sg_age_summary() {
  local file="$STATE/$1/summary.json"
  jq --arg t "$(sg_old)" '.updated_at = $t' "$file" >"$file.new"
  mv "$file.new" "$file"
}

sg_lock() { printf '%s\n' "$TEST_TMP/repo/.git/ai-impl.lock"; }

sg_write_owner() {
  mkdir -p "$(sg_lock)"
  printf 'pid %s\npid_start %s\nhost %s\ncommand resume\nstage %s\nstarted 2026-01-02 03:04:05\n' \
    "$1" "$2" "$(lock_host)" "$3" >"$(sg_lock)/owner"
  cp "$(sg_lock)/owner" "$TEST_TMP/owner.before"
}

sg_start_of() { TZ=UTC LC_ALL=C ps -o lstart= -p "$1"; }

test_stages_lists_repo_stages() {
  local id1 id2 id3 rc=0 line
  impl_env
  make_repo "$TEST_TMP/repo"
  make_repo "$TEST_TMP/other"
  impl_run --pick stub:x:low
  id1=$(summary_value stage_id "$TEST_TMP/out")
  STUB_OUTCOME=failed impl_run --pick stub:x:low || rc=$?
  assert_eq 5 "$rc" "second run exit"
  id2=$(summary_value stage_id "$TEST_TMP/out")
  RUN_REPO="$TEST_TMP/other" impl_run --pick stub:x:low
  id3=$(summary_value stage_id "$TEST_TMP/out")
  (cd "$TEST_TMP/repo" && "$IMPL" stages >"$TEST_TMP/sg.out" 2>"$TEST_TMP/sg.err") || fail "stages failed: $(cat "$TEST_TMP/sg.err")"
  sg_has "repo: $TEST_TMP/repo"
  line=$(sg_line "$id1")
  case $line in "$id1  updated=20"*"  final_status=ok  reason=ok  size="*"K  task=none  repo=$TEST_TMP/repo") ;;
    *) fail "stage line: [$line]" ;; esac
  line=$(sg_line "$id2")
  case $line in *"  final_status=failed  reason=child_failed  size="*) ;; *) fail "failed stage line: [$line]" ;; esac
  sg_lacks "$id3"
  sg_has "stages: 2"
  grep -q '^total: [0-9.]*[KMGT]$' "$TEST_TMP/sg.out" || fail "total line: $(cat "$TEST_TMP/sg.out")"
  sg_has "leftover refs: 0"
  sg_cmd stages --all || fail "stages --all failed: $(cat "$TEST_TMP/sg.err")"
  sg_has "repo: all"
  sg_line "$id1" | grep -q . || fail "id1 missing in --all"
  sg_line "$id3" | grep -q . || fail "id3 missing in --all"
  sg_has "stages: 3"
  sg_lacks "leftover refs"
  sg_cmd stages --repo "$TEST_TMP/repo" --json || fail "stages --json failed: $(cat "$TEST_TMP/sg.err")"
  jq -e --arg repo "$TEST_TMP/repo" --arg id1 "$id1" --arg id2 "$id2" '
    .schema == 1 and .repo == $repo and .count == 2 and .leftover_refs == 0
    and ([.stages[].stage_id] | sort) == ([$id1, $id2] | sort)
    and all(.stages[]; .size_kb > 0 and (.updated_at | type) == "string" and (has("last_updated_at") | not) and .running == false and .workspace_kept == false)
    and .total_kb == (.stages | map(.size_kb) | add)
  ' "$TEST_TMP/sg.out" >/dev/null || fail "stages json: $(cat "$TEST_TMP/sg.out")"
  sg_cmd stages --all --json || fail "stages --all --json failed: $(cat "$TEST_TMP/sg.err")"
  sg_json '.repo == null and .count == 3 and .leftover_refs == null'
}

test_stages_flags_and_empty_state() {
  local rc=0 line
  impl_env
  make_repo "$TEST_TMP/repo"
  sg_cmd stages --repo "$TEST_TMP/repo" || fail "empty stages failed: $(cat "$TEST_TMP/sg.err")"
  sg_has "stages: 0"
  sg_has "total: 0K"
  assert_no_file "$STATE"
  sg_cmd prune --older-than 1d --repo "$TEST_TMP/repo" || fail "empty prune failed: $(cat "$TEST_TMP/sg.err")"
  sg_has "freed: 0K (0 bytes)"
  assert_no_file "$STATE"
  sg_fake st-kept "$TEST_TMP/repo" "$(sg_old)"
  mkdir "$STATE/st-kept/checkout"
  echo retained >"$STATE/st-kept/round-1/disposition"
  sg_fake st-live "$TEST_TMP/repo" "$(sg_old)"
  rm "$STATE/st-live/round-1/outcome"
  sg_write_owner "$$" "$(sg_start_of "$$")" st-live
  sg_cmd stages --repo "$TEST_TMP/repo" || fail "stages failed: $(cat "$TEST_TMP/sg.err")"
  line=$(sg_line st-kept)
  case $line in *"  kept") ;; *) fail "kept flag: [$line]" ;; esac
  line=$(sg_line st-live)
  case $line in *"  running") ;; *) fail "running flag: [$line]" ;; esac
  sg_cmd prune --older-than 1d --repo "$TEST_TMP/repo" || rc=$?
  assert_eq 0 "$rc" "prune exit: $(cat "$TEST_TMP/sg.err")"
  sg_has "kept: st-live (running)"
  sg_has "kept: st-kept (kept workspace: retained)"
  [ -d "$STATE/st-live" ] && [ -d "$STATE/st-kept" ] || fail "protected stages removed"
  cmp -s "$TEST_TMP/owner.before" "$(sg_lock)/owner" || fail "owner file changed"
}

test_prune_dry_run_removes_nothing() {
  local id before
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:low
  id=$(summary_value stage_id "$TEST_TMP/out")
  sg_age_summary "$id"
  before=$(find "$STATE" | LC_ALL=C sort)
  sg_cmd prune --older-than 30d --dry-run --repo "$TEST_TMP/repo" || fail "dry run failed: $(cat "$TEST_TMP/sg.err")"
  sg_line "would remove: $id (" | grep -Eq '[0-9][KMGT]\)$' || fail "dry run line: $(cat "$TEST_TMP/sg.out")"
  grep -q '^would free: [0-9.]*[KMGT] ([1-9][0-9]* bytes)$' "$TEST_TMP/sg.out" || fail "would free: $(cat "$TEST_TMP/sg.out")"
  sg_lacks "removed:"
  assert_eq "$before" "$(find "$STATE" | LC_ALL=C sort)" "dry run changed state"
  assert_no_file "$(sg_lock)"
}

test_prune_removes_old_and_keeps_protected() {
  local id rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  make_repo "$TEST_TMP/other"
  impl_run --pick stub:x:low
  id=$(summary_value stage_id "$TEST_TMP/out")
  sg_age_summary "$id"
  sg_fake st-old "$TEST_TMP/repo" "$(sg_old)"
  sg_fake st-recent "$TEST_TMP/repo" "$(sg_now)"
  sg_fake st-kept "$TEST_TMP/repo" "$(sg_old)"
  mkdir "$STATE/st-kept/checkout"
  echo retained >"$STATE/st-kept/round-1/disposition"
  sg_fake st-intr "$TEST_TMP/repo" "$(sg_old)"
  rm "$STATE/st-intr/round-1/outcome" "$STATE/st-intr/round-1/disposition"
  mkdir "$STATE/st-intr/checkout"
  sg_fake st-leak "$TEST_TMP/repo" "$(sg_old)"
  rm "$STATE/st-leak/round-1/outcome" "$STATE/st-leak/round-1/disposition"
  sg_fake st-mtime "$TEST_TMP/repo" "$(sg_old)"
  rm "$STATE/st-mtime/summary.json"
  touch -t 202001010000 "$STATE/st-mtime"
  sg_fake st-fresh-dir "$TEST_TMP/repo" "$(sg_old)"
  rm "$STATE/st-fresh-dir/summary.json"
  sg_fake st-other "$TEST_TMP/other" "$(sg_old)"
  sg_cmd prune --older-than 30d --repo "$TEST_TMP/repo" || rc=$?
  assert_eq 0 "$rc" "prune exit: $(cat "$TEST_TMP/sg.err")"
  sg_line "removed: $id (" | grep -q . || fail "real stage not removed: $(cat "$TEST_TMP/sg.out")"
  sg_line "removed: st-old (" | grep -q . || fail "st-old not removed: $(cat "$TEST_TMP/sg.out")"
  sg_line "removed: st-mtime (" | grep -q . || fail "st-mtime not removed: $(cat "$TEST_TMP/sg.out")"
  sg_line "removed: st-leak (" | grep -q . || fail "st-leak not removed: $(cat "$TEST_TMP/sg.out")"
  sg_has "kept: st-kept (kept workspace: retained)"
  sg_has "kept: st-intr (kept workspace: interrupted)"
  sg_lacks "st-recent"
  sg_lacks "st-fresh-dir"
  sg_lacks "st-other"
  grep -q '^freed: [0-9.]*[KMGT] ([1-9][0-9]* bytes)$' "$TEST_TMP/sg.out" || fail "freed: $(cat "$TEST_TMP/sg.out")"
  assert_no_file "$STATE/$id"
  assert_no_file "$STATE/st-old"
  assert_no_file "$STATE/st-mtime"
  assert_no_file "$STATE/st-leak"
  [ -d "$STATE/st-recent" ] && [ -d "$STATE/st-kept/checkout" ] && [ -d "$STATE/st-intr" ] &&
    [ -d "$STATE/st-fresh-dir" ] && [ -d "$STATE/st-other" ] || fail "kept stages removed"
  assert_no_file "$(sg_lock)"
  sg_fake st-gone "$TEST_TMP/missing-repo" "$(sg_old)"
  sg_cmd prune --older-than 30d --all || fail "prune --all failed: $(cat "$TEST_TMP/sg.err")"
  sg_has "repo: all"
  sg_line "removed: st-other (" | grep -q . || fail "st-other not removed: $(cat "$TEST_TMP/sg.out")"
  sg_line "removed: st-gone (" | grep -q . || fail "st-gone not removed: $(cat "$TEST_TMP/sg.out")"
  sg_lacks "leftover refs"
  assert_no_file "$STATE/st-other"
  assert_no_file "$STATE/st-gone"
  [ -d "$STATE/st-kept" ] && [ -d "$STATE/st-intr" ] && [ -d "$STATE/st-recent" ] || fail "--all removed a kept stage"
}

test_prune_skips_busy_lock() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  sg_fake st-old "$TEST_TMP/repo" "$(sg_old)"
  sg_write_owner "$$" "$(sg_start_of "$$")" st-other
  sg_cmd prune --older-than 1d --repo "$TEST_TMP/repo" || rc=$?
  assert_eq 0 "$rc" "prune exit: $(cat "$TEST_TMP/sg.err")"
  sg_has "skipped: st-old (repo lock busy)"
  sg_has "freed: 0K (0 bytes)"
  grep -qF "another impl run holds the lock" "$TEST_TMP/sg.err" || fail "lock note: $(cat "$TEST_TMP/sg.err")"
  [ -d "$STATE/st-old" ] || fail "stage removed under a busy lock"
  cmp -s "$TEST_TMP/owner.before" "$(sg_lock)/owner" || fail "owner file changed"
  assert_no_file "$(sg_lock).reclaim"
}

test_prune_reclaims_stale_lock() {
  local dead dead_start
  impl_env
  make_repo "$TEST_TMP/repo"
  sg_fake st-old "$TEST_TMP/repo" "$(sg_old)"
  sleep 30 &
  dead=$!
  dead_start=$(sg_start_of "$dead")
  kill "$dead"
  wait "$dead" 2>/dev/null || true
  [ -n "$dead_start" ] || fail "no start time for pid $dead"
  sg_write_owner "$dead" "$dead_start" st-other
  sg_cmd prune --older-than 1d --repo "$TEST_TMP/repo" || fail "prune failed: $(cat "$TEST_TMP/sg.err")"
  sg_line "removed: st-old (" | grep -q . || fail "st-old not removed: $(cat "$TEST_TMP/sg.out")"
  grep -qF "WARNING: removed a stale lock from pid $dead" "$TEST_TMP/sg.err" || fail "stale warning: $(cat "$TEST_TMP/sg.err")"
  assert_no_file "$STATE/st-old"
  assert_no_file "$(sg_lock)"
}

test_prune_refs() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  git -C "$TEST_TMP/repo" update-ref refs/ai-impl/x HEAD
  git -C "$TEST_TMP/repo" update-ref refs/ai-impl/a/b HEAD
  sg_cmd stages --repo "$TEST_TMP/repo" || fail "stages failed: $(cat "$TEST_TMP/sg.err")"
  sg_has "leftover refs: 2"
  sg_cmd prune --older-than 1d --repo "$TEST_TMP/repo" || fail "prune failed: $(cat "$TEST_TMP/sg.err")"
  sg_has "leftover refs: 2"
  sg_has "ref: refs/ai-impl/x"
  sg_has "ref: refs/ai-impl/a/b"
  sg_lacks "deleted ref"
  git -C "$TEST_TMP/repo" show-ref --verify -q refs/ai-impl/x || fail "ref deleted without --refs"
  sg_cmd prune --older-than 1d --repo "$TEST_TMP/repo" --refs --dry-run || fail "refs dry run failed: $(cat "$TEST_TMP/sg.err")"
  sg_has "would delete ref: refs/ai-impl/x"
  git -C "$TEST_TMP/repo" show-ref --verify -q refs/ai-impl/x || fail "ref deleted by a dry run"
  sg_cmd prune --older-than 1d --repo "$TEST_TMP/repo" --refs || rc=$?
  assert_eq 0 "$rc" "prune --refs exit: $(cat "$TEST_TMP/sg.err")"
  sg_has "deleted ref: refs/ai-impl/x"
  sg_has "deleted ref: refs/ai-impl/a/b"
  if git -C "$TEST_TMP/repo" show-ref --verify -q refs/ai-impl/x; then fail "ref kept with --refs"; fi
  if git -C "$TEST_TMP/repo" show-ref --verify -q refs/ai-impl/a/b; then fail "nested ref kept with --refs"; fi
  git -C "$TEST_TMP/repo" show-ref --verify -q refs/heads/main || fail "main branch lost"
  assert_no_file "$(sg_lock)"
  sg_cmd prune --older-than 1d --repo "$TEST_TMP/repo" --refs || fail "second prune failed: $(cat "$TEST_TMP/sg.err")"
  sg_has "leftover refs: 0"
}

test_prune_refuses_symlinked_stage() {
  local target="$TEST_TMP/elsewhere/st-link"
  impl_env
  make_repo "$TEST_TMP/repo"
  mkdir -p "$STATE" "$target/round-1"
  printf '%s\n' "$TEST_TMP/repo" >"$target/repo"
  printf '{"updated_at":"%s"}\n' "$(sg_old)" >"$target/summary.json"
  echo ok >"$target/round-1/outcome"
  ln -s "$target" "$STATE/st-link"
  sg_fake manual "$TEST_TMP/repo" "$(sg_old)"
  sg_cmd prune --older-than 1d --all || fail "prune failed: $(cat "$TEST_TMP/sg.err")"
  sg_has "kept: st-link (symlink)"
  sg_has "kept: manual (not a stage dir)"
  sg_lacks "removed:"
  assert_link "$STATE/st-link" "$target"
  assert_file "$target/repo"
  assert_file "$target/round-1/outcome"
  [ -d "$STATE/manual" ] || fail "non-stage dir removed"
  sg_cmd prune --older-than 1d --repo "$TEST_TMP/repo" || fail "repo prune failed: $(cat "$TEST_TMP/sg.err")"
  sg_has "kept: st-link (symlink)"
  assert_link "$STATE/st-link" "$target"
  assert_file "$target/repo"
}

test_prune_usage_errors() {
  local rc args
  impl_env
  make_repo "$TEST_TMP/repo"
  for args in \
    "prune" \
    "prune --older-than" \
    "prune --older-than 5" \
    "prune --older-than -1d" \
    "prune --older-than d" \
    "prune --older-than 5w" \
    "prune --older-than 1d --repo $TEST_TMP/repo --all" \
    "prune --older-than 1d --all --refs" \
    "prune --older-than 1d --bogus" \
    "prune --older-than 1d extra" \
    "stages --repo $TEST_TMP/repo --all" \
    "stages --bogus"; do
    rc=0
    "$IMPL" $args >"$TEST_TMP/sg.out" 2>"$TEST_TMP/sg.err" || rc=$?
    assert_eq 2 "$rc" "exit for [$args]: $(cat "$TEST_TMP/sg.err")"
  done
  "$IMPL" prune --older-than 5 --repo "$TEST_TMP/repo" >"$TEST_TMP/sg.out" 2>"$TEST_TMP/sg.err" || true
  grep -qF -- "--older-than takes <N>d" "$TEST_TMP/sg.err" || fail "format message: $(cat "$TEST_TMP/sg.err")"
  "$IMPL" prune --repo "$TEST_TMP/repo" >"$TEST_TMP/sg.out" 2>"$TEST_TMP/sg.err" || true
  grep -qF -- "--older-than is required" "$TEST_TMP/sg.err" || fail "required message: $(cat "$TEST_TMP/sg.err")"
  sg_cmd prune --older-than 08d --repo "$TEST_TMP/repo" || fail "leading zero refused: $(cat "$TEST_TMP/sg.err")"
  sg_cmd prune --older-than 0d --repo "$TEST_TMP/repo" --dry-run || fail "0d refused: $(cat "$TEST_TMP/sg.err")"
}

test_prune_refs_needs_allowed_repo() {
  local rc=0
  impl_env "$TEST_TMP/elsewhere"
  make_repo "$TEST_TMP/repo"
  git -C "$TEST_TMP/repo" update-ref refs/ai-impl/x HEAD
  sg_cmd prune --older-than 1d --repo "$TEST_TMP/repo" --refs || rc=$?
  assert_eq 3 "$rc" "exit"
  git -C "$TEST_TMP/repo" rev-parse -q --verify refs/ai-impl/x >/dev/null || fail "ref deleted outside the roots"
  rc=0
  sg_cmd prune --older-than 1d --repo "$TEST_TMP/repo" --refs --dry-run || rc=$?
  assert_eq 0 "$rc" "dry run exit"
  echo reached >"$TEST_TMP/refs-allowed-done"
  assert_eq reached "$(cat "$TEST_TMP/refs-allowed-done")" "test reached its end"
}
