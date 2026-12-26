#!/bin/bash

workspace_wait() {
  local i
  for ((i=0; i<200; i++)); do
    [ ! -f "$1" ] || return 0
    sleep 0.02
  done
  fail "timed out waiting for $1"
}

workspace_start_editor() {
  (
    workspace_wait "$TEST_TMP/child-ready"
    "$@"
    : > "$TEST_TMP/editor-done"
  ) &
  WORKSPACE_EDITOR=$!
  export STUB_STUB1_RUN='printf "%s\n" "$PWD" > "$TEST_TMP/child-path"; : > "$TEST_TMP/child-ready"; for ((i=0; i<200; i++)); do [ ! -f "$TEST_TMP/editor-done" ] || break; sleep 0.02; done; test -f "$TEST_TMP/editor-done"'
}

workspace_save_unrelated() {
  printf 'editor save\n' > "$TEST_TMP/editor-tmp"
  mv "$TEST_TMP/editor-tmp" "$TEST_TMP/repo/README"
  printf 'private note\n' > "$TEST_TMP/repo/personal file"
}

workspace_save_and_stage() {
  workspace_save_unrelated
  git -C "$TEST_TMP/repo" add 'personal file'
}

test_workspace_quota_does_not_claim_editor_files() {
  local rc=0 stage head
  fb_env
  head=$(git -C "$TEST_TMP/repo" rev-parse HEAD)
  printf 'staged before\n' > "$TEST_TMP/repo/README"
  git -C "$TEST_TMP/repo" add README
  printf 'dirty before\n' > "$TEST_TMP/repo/README"
  workspace_start_editor workspace_save_and_stage
  STUB_STUB1_RUN='git show :README > "$TEST_TMP/staged-in-child"; git add README; '"$STUB_STUB1_RUN" \
    STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES='README=child;partial.txt=discard' \
    STUB_STUB2_CAPTURE=README STUB_STUB2_WRITES='accepted.txt=yes' fb_run || rc=$?
  wait "$WORKSPACE_EDITOR"
  assert_eq 0 "$rc" "fallback exit"
  stage=$(only_stage)
  assert_eq "$stage/checkout" "$(cat "$TEST_TMP/child-path")" "child directory"
  assert_eq "staged before" "$(cat "$TEST_TMP/staged-in-child")" "staged bytes inside child"
  assert_eq "staged before" "$(git -C "$TEST_TMP/repo" show :README)" "source index"
  assert_eq "private note" "$(git -C "$TEST_TMP/repo" show ':personal file')" "editor's staged file"
  assert_eq "$head" "$(git -C "$TEST_TMP/repo" rev-parse HEAD)" "source HEAD"
  assert_eq 'editor save' "$(cat "$TEST_TMP/repo/README")" "editor save"
  assert_eq 'editor save' "$(cat "$TEST_TMP/capture-stub2-round2")" "fallback sees editor save"
  assert_eq 'private note' "$(cat "$TEST_TMP/repo/personal file")" "editor file"
  assert_eq discarded "$(cat "$stage/round-1/disposition")" "quota disposition"
  assert_file "$stage/round-1/reverted/partial.txt"
  assert_no_file "$stage/round-1/reverted/personal file"
  assert_no_file "$TEST_TMP/repo/partial.txt"
  assert_no_file "$stage/checkout"
  grep -q '^+child$' "$stage/round-1/reverted.patch" || fail 'quota archive is missing child bytes'
  if grep -qE 'editor save|private note|personal file' "$stage/round-1/reverted.patch" "$stage/changes.patch"; then
    fail 'a stage patch claimed editor bytes'
  fi
}

test_workspace_success_publishes_only_child_delta() {
  local rc=0 stage
  fb_env
  workspace_start_editor workspace_save_unrelated
  STUB_STUB1_WRITES='owned.txt=child' fb_run || rc=$?
  wait "$WORKSPACE_EDITOR"
  assert_eq 0 "$rc" "exit"
  stage=$(only_stage)
  assert_eq "$TEST_TMP/repo" "$(jq -r .repo "$stage/summary.json")" "source path"
  assert_eq 'editor save' "$(cat "$TEST_TMP/repo/README")" "source editor save"
  assert_eq 'private note' "$(cat "$TEST_TMP/repo/personal file")" "source editor file"
  assert_eq child "$(cat "$TEST_TMP/repo/owned.txt")" "published file"
  assert_eq published "$(cat "$stage/round-1/disposition")" "publication state"
  grep -q '^+child$' "$stage/changes.patch" || fail 'stage patch is missing the accepted file'
  cp "$stage/changes.patch" "$TEST_TMP/before.patch"
  git -C "$TEST_TMP/repo" checkout -qb later
  printf 'later still\n' > "$TEST_TMP/repo/README"
  "$IMPL" changes "${stage##*/}" > "$TEST_TMP/historical"
  cmp "$TEST_TMP/before.patch" "$stage/changes.patch" || fail 'historical patch changed'
  grep -qx '  owned.txt' "$TEST_TMP/historical" || fail 'historical file is missing'
  if grep -qE 'editor save|personal file|README|later still' "$stage/changes.patch" "$TEST_TMP/historical"; then
    fail 'historical changes include source edits'
  fi
}

test_workspace_live_changes_uses_saved_baselines() {
  local patch
  fb_env
  printf 'pre-stage working copy\n' > "$TEST_TMP/repo/README"
  STUB_STUB1_WRITES='README=published;owned.txt=child' impl_run --pick stub1:a:low
  ws_set_stage
  patch="$WS_STAGE/changes.live.patch"
  cp "$WS_STAGE/changes.patch" "$TEST_TMP/saved.patch"
  cp "$WS_STAGE/accepted.json" "$TEST_TMP/saved.json"
  cp -R "$WS_STAGE/evidence.git" "$TEST_TMP/evidence-before.git"
  "$IMPL" changes "$WS_ID" > "$TEST_TMP/history-before"
  assert_no_file "$patch"

  git -C "$TEST_TMP/repo" checkout -qb later
  printf 'index only\n' > "$TEST_TMP/repo/README"
  git -C "$TEST_TMP/repo" add README
  printf 'live bytes\n' > "$TEST_TMP/repo/README"
  printf 'unrelated\n' > "$TEST_TMP/repo/unrelated.txt"
  rm "$TEST_TMP/repo/owned.txt"
  "$IMPL" changes --live --repo "$TEST_TMP/repo" "$WS_ID" > "$TEST_TMP/live"
  assert_file "$patch"
  grep -qxF '  README' "$TEST_TMP/live" || fail 'README is missing from the live view'
  grep -qxF "patch: $patch" "$TEST_TMP/live" || fail 'live patch path is missing'
  grep -qxF -- '-pre-stage working copy' "$patch" || fail 'live patch used the wrong baseline'
  grep -qxF '+live bytes' "$patch" || fail 'live patch lacks the current bytes'
  if grep -Eq 'index only|unrelated.txt|owned.txt' "$patch" "$TEST_TMP/live"; then
    fail 'live view claimed unrelated, staged or cancelled changes'
  fi
  cmp "$TEST_TMP/saved.patch" "$WS_STAGE/changes.patch" || fail 'historical patch changed'
  cmp "$TEST_TMP/saved.json" "$WS_STAGE/accepted.json" || fail 'accepted state changed'
  diff -rq "$TEST_TMP/evidence-before.git" "$WS_STAGE/evidence.git" || fail 'saved evidence changed'
  "$IMPL" changes "$WS_ID" > "$TEST_TMP/history-after"
  cmp "$TEST_TMP/history-before" "$TEST_TMP/history-after" || fail 'historical output changed'

  printf 'pre-stage working copy\n' > "$TEST_TMP/repo/README"
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live"
  [ ! -s "$patch" ] || fail 'live patch should be empty'
  grep -qxF '(no live changes)' "$TEST_TMP/live" || fail 'missing empty live result'
}

test_workspace_live_changes_binary_symlink_and_special_leaf() {
  local patch rc=0
  fb_env
  GIT_DEFAULT_HASH=sha256 STUB_STUB1_RUN='printf "\000old\377" > owned.bin; ln -s README link' impl_run --pick stub1:a:low
  ws_set_stage
  assert_eq sha256 "$(git --git-dir="$WS_STAGE/evidence.git" rev-parse --show-object-format)" "saved object format"
  patch="$WS_STAGE/changes.live.patch"
  printf '\000new\376' > "$TEST_TMP/repo/owned.bin"
  rm "$TEST_TMP/repo/link"
  printf 'outside bytes\n' > "$TEST_TMP/outside"
  ln -s "$TEST_TMP/outside" "$TEST_TMP/repo/link"
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live"
  grep -qxF 'GIT binary patch' "$patch" || fail 'live binary patch is missing'
  mkdir "$TEST_TMP/apply"
  git -C "$TEST_TMP/apply" init -q --object-format=sha256
  git -C "$TEST_TMP/apply" apply --binary "$patch"
  cmp "$TEST_TMP/repo/owned.bin" "$TEST_TMP/apply/owned.bin" || fail 'binary data differs'
  assert_link "$TEST_TMP/apply/link" "$TEST_TMP/outside"
  cp "$patch" "$TEST_TMP/last-good.patch"
  rm "$TEST_TMP/repo/owned.bin"
  mkfifo "$TEST_TMP/repo/owned.bin"
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live" 2>&1 || rc=$?
  assert_eq 1 "$rc" "special file exit"
  grep -qF "current 'owned.bin' is a special file" "$TEST_TMP/live" || fail "$(cat "$TEST_TMP/live")"
  cmp "$TEST_TMP/last-good.patch" "$patch" || fail 'special file changed the last live patch'
}

test_workspace_live_changes_treats_nonfile_paths_as_absent() {
  fb_env
  mkdir "$TEST_TMP/repo/parent" "$TEST_TMP/outside"
  printf 'nested baseline\n' > "$TEST_TMP/repo/parent/owned"
  printf 'outside bytes\n' > "$TEST_TMP/outside/owned"
  STUB_STUB1_WRITES='README=changed;parent/owned=changed' impl_run --pick stub1:a:low
  ws_set_stage
  mv "$TEST_TMP/repo/parent" "$TEST_TMP/previous-parent"
  ln -s "$TEST_TMP/outside" "$TEST_TMP/repo/parent"
  rm "$TEST_TMP/repo/README"
  mkdir "$TEST_TMP/repo/README"
  printf 'unrelated nested bytes\n' > "$TEST_TMP/repo/README/other"
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live"
  grep -qxF -- '-init' "$WS_STAGE/changes.live.patch" || fail 'directory replacement did not remove the file'
  grep -qxF -- '-nested baseline' "$WS_STAGE/changes.live.patch" || fail 'nested file was not removed'
  if grep -Eq 'outside bytes|unrelated nested bytes' "$WS_STAGE/changes.live.patch"; then
    fail 'live patch read files outside the stage paths'
  fi
}

test_workspace_live_changes_checks_lock_allowlist_repo_and_evidence() {
  local patch rc
  fb_env
  STUB_STUB1_WRITES='README=child' impl_run --pick stub1:a:low
  ws_set_stage
  patch="$WS_STAGE/changes.live.patch"
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live"
  cp "$patch" "$TEST_TMP/last-good.patch"
  printf 'new content\n' > "$TEST_TMP/repo/README"

  ws_write_owner run "$WS_ID"
  rc=0
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live" 2>&1 || rc=$?
  assert_eq 7 "$rc" "locked repo"
  cmp "$TEST_TMP/owner.before" "$TEST_TMP/repo/.git/ai-impl.lock/owner" || fail 'lock owner changed'
  grep -qF 'holds the lock' "$TEST_TMP/live" || fail "$(cat "$TEST_TMP/live")"
  rm -r "$TEST_TMP/repo/.git/ai-impl.lock"

  rc=0
  printf '%s\n' "$HOME" > "$HOME/.config/deepseek-impl/roots"
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live" 2>&1 || rc=$?
  assert_eq 3 "$rc" "revoked allowlist"
  grep -qF 'repo not allowed' "$TEST_TMP/live" || fail "$(cat "$TEST_TMP/live")"
  "$IMPL" changes "$WS_ID" > "$TEST_TMP/historical"
  printf '%s\n' "$TEST_TMP" > "$HOME/.config/deepseek-impl/roots"

  rc=0
  mv "$TEST_TMP/repo" "$TEST_TMP/moved"
  ln -s "$TEST_TMP/moved" "$TEST_TMP/repo"
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live" 2>&1 || rc=$?
  assert_eq 2 "$rc" "moved repo"
  grep -qF 'repo moved or changed' "$TEST_TMP/live" || fail "$(cat "$TEST_TMP/live")"
  rm "$TEST_TMP/repo"
  mv "$TEST_TMP/moved" "$TEST_TMP/repo"

  rc=0
  mkdir -p "$WS_STAGE/round-1/journal"
  printf 'user original\n' > "$WS_STAGE/round-1/journal/1"
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live" 2>&1 || rc=$?
  assert_eq 9 "$rc" "unfinished publish"
  grep -qF "run impl workspace $WS_ID recover first" "$TEST_TMP/live" || fail "$(cat "$TEST_TMP/live")"
  rm -r "$WS_STAGE/round-1/journal"

  rc=0
  printf 'round 1: could not write patch\n' > "$WS_STAGE/changes.patch.incomplete"
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live" 2>&1 || rc=$?
  assert_eq 1 "$rc" "marked incomplete evidence"
  grep -qF 'use impl changes' "$TEST_TMP/live" || fail "$(cat "$TEST_TMP/live")"
  rm "$WS_STAGE/changes.patch.incomplete"

  rc=0
  mv "$WS_STAGE/accepted.json" "$TEST_TMP/published.json"
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live" 2>&1 || rc=$?
  assert_eq 1 "$rc" "no published manifest"
  grep -qF 'published stage evidence is missing, incomplete or invalid' "$TEST_TMP/live" || fail "$(cat "$TEST_TMP/live")"
  cmp "$TEST_TMP/last-good.patch" "$patch" || fail 'a failed request changed the live patch'
}

workspace_save_collision() {
  workspace_save_unrelated
  printf 'editor creation\n' > "$TEST_TMP/repo/zz-new"
}

test_workspace_conflict_preserves_editor_and_candidate() {
  local rc=0 stage
  fb_env
  workspace_start_editor workspace_save_collision
  STUB_STUB1_WRITES='aaa=first;README=child;zz-new=child creation' fb_run || rc=$?
  wait "$WORKSPACE_EDITOR"
  assert_eq 9 "$rc" "conflict exit"
  stage=$(only_stage)
  assert_eq retained "$(cat "$stage/round-1/disposition")" "conflict state"
  grep -qxF '  README' "$TEST_TMP/out" || fail "conflict path missing: $(cat "$TEST_TMP/out")"
  assert_eq 'editor save' "$(cat "$TEST_TMP/repo/README")" "source collision survivor"
  assert_eq 'editor creation' "$(cat "$TEST_TMP/repo/zz-new")" "editor-created collision survivor"
  assert_no_file "$TEST_TMP/repo/aaa"
  assert_eq child "$(cat "$stage/checkout/README")" "candidate collision survivor"
  assert_eq 'child creation' "$(cat "$stage/checkout/zz-new")" "candidate-created collision survivor"
  assert_file "$stage/round-1/changes.patch"
  [ ! -s "$stage/changes.patch" ] || fail 'a refused candidate was recorded as accepted'
  assert_no_file "$stage/round-2"
  printf 'Retry\n' > "$TEST_TMP/feedback.md"
  rc=0
  fb_resume "${stage##*/}" --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "resume with retained checkout"
  assert_no_file "$stage/round-2"
}

test_workspace_resume_keeps_path_and_composes_owned_changes() {
  local rc=0 stage before
  fb_env
  printf 'top\na\nb\nc\nd\ne\nf\ng\nh\nbottom\n' > "$TEST_TMP/repo/README"
  STUB_RUN='pwd > "$TEST_TMP/first-path"; sed s/top/child-one/ README > tmp && mv tmp README' \
    impl_run --pick stub1:a:low
  stage=$(only_stage)
  awk '{ print } NR == 5 { print "editor-intervening" }' "$TEST_TMP/repo/README" > "$TEST_TMP/editing"
  mv "$TEST_TMP/editing" "$TEST_TMP/repo/README"
  printf 'Continue\n' > "$TEST_TMP/feedback.md"
  STUB_RUN='pwd > "$TEST_TMP/next-path"; sed s/bottom/child-two/ README > tmp && mv tmp README' \
    fb_resume "${stage##*/}" --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "ordinary resume"
  assert_eq "$stage/checkout" "$(cat "$TEST_TMP/first-path")" "run checkout"
  assert_eq "$stage/checkout" "$(cat "$TEST_TMP/next-path")" "resumed checkout"
  grep -qx editor-intervening "$TEST_TMP/repo/README" || fail 'editor edit removed'
  grep -q '^+child-one$' "$stage/changes.patch" || fail 'earlier child edit missing'
  grep -q '^+child-two$' "$stage/changes.patch" || fail 'later child edit missing'
  if grep -q editor-intervening "$stage/changes.patch"; then fail 'stage claimed intervening editor edit'; fi
  cp "$stage/changes.patch" "$TEST_TMP/net.patch"
  STUB_RUN='sed s/child-two/bottom/ README > tmp && mv tmp README' fb_resume "${stage##*/}" --pick stub1:a:low
  if grep -q 'child-two\|editor-intervening' "$stage/changes.patch"; then fail 'stage retained cancelled changes or claimed editor edit'; fi
  grep -q '^+child-one$' "$stage/changes.patch" || fail 'stage lost earlier child edit'
}

workspace_has() {
  [ -e "$1" ] || [ -L "$1" ] || fail "missing: $1"
}

workspace_clean_source() {
  local leftovers
  leftovers=$(find "$TEST_TMP/repo" -name '.ai-impl-*' -print)
  assert_eq "" "$leftovers" "publish leftovers in the source"
  assert_eq "" "$(git -C "$TEST_TMP/repo" for-each-ref refs/ai-impl)" "round refs in the source"
}

test_workspace_absolute_symlinks() {
  local rc=0 stage
  fb_env
  printf '.venv/\n' >"$TEST_TMP/repo/.gitignore"
  commit_all "$TEST_TMP/repo" ignore
  mkdir -p "$TEST_TMP/repo/.venv/bin"
  ln -s /usr/bin/python3 "$TEST_TMP/repo/.venv/bin/python"
  STUB_STUB1_OUTCOME=quota STUB_STUB1_RUN='mkdir -p venv/bin && ln -s /usr/bin/python3 venv/bin/python' \
    STUB_STUB2_RUN='ln -s /usr/bin/true .venv/bin/tool' STUB_STUB2_WRITES='a.txt=x' fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  stage=$(only_stage)
  assert_eq discarded "$(cat "$stage/round-1/disposition")" "quota round"
  assert_eq published "$(cat "$stage/round-2/disposition")" "ok round"
  assert_link "$TEST_TMP/repo/.venv/bin/python" /usr/bin/python3
  assert_no_file "$TEST_TMP/repo/.venv/bin/tool"
  assert_no_file "$TEST_TMP/repo/venv"
  assert_eq x "$(cat "$TEST_TMP/repo/a.txt")" "published file"
  rm -rf "$STATE"
  rc=0
  STUB_STUB1_RUN='mkdir -p venv/bin && ln -s /usr/bin/python3 venv/bin/python' impl_run --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "new escaping symlink"
  stage=$(only_stage)
  assert_eq refused "$(cat "$stage/round-1/disposition")" "escaping symlink disposition"
  grep -qF 'new symlink points outside the repo or into .git: venv/bin/python -> /usr/bin/python3' "$TEST_TMP/out" ||
    fail "symlink message missing: $(cat "$TEST_TMP/out")"
  assert_no_file "$TEST_TMP/repo/venv"
}

workspace_socket() {
  python3 -c 'import os, socket, sys; os.chdir(sys.argv[1]); socket.socket(socket.AF_UNIX).bind(sys.argv[2])' "$@"
}

test_workspace_sockets() {
  local rc=0 stage
  fb_env
  printf 'tmp/\n' >"$TEST_TMP/repo/.gitignore"
  commit_all "$TEST_TMP/repo" ignore
  mkdir "$TEST_TMP/repo/tmp"
  workspace_socket "$TEST_TMP/repo/tmp" s.sock
  STUB_STUB1_OUTCOME=quota STUB_STUB1_RUN='python3 -c "import socket; socket.socket(socket.AF_UNIX).bind(\"dev.sock\")"' \
    STUB_STUB2_RUN='python3 -c "import socket; socket.socket(socket.AF_UNIX).bind(\"two.sock\")"' STUB_STUB2_WRITES='a.txt=x' \
    fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  stage=$(only_stage)
  assert_eq published "$(cat "$stage/round-2/disposition")" "ok round"
  [ -S "$TEST_TMP/repo/tmp/s.sock" ] || fail "source socket lost"
  assert_no_file "$TEST_TMP/repo/dev.sock"
  assert_no_file "$TEST_TMP/repo/two.sock"
  assert_eq x "$(cat "$TEST_TMP/repo/a.txt")" "published file"
}

test_workspace_discard_ignores_child_specials() {
  local rc=0 stage
  fb_env
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES='a.txt=A' \
    STUB_STUB1_RUN='mkdir vendor && git -C vendor init -q && mkfifo hold && chmod +a "everyone deny delete" hold && echo y >locked && chflags uchg locked' \
    STUB_STUB2_WRITES='b.txt=B' fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  stage=$(only_stage)
  assert_eq discarded "$(cat "$stage/round-1/disposition")" "quota round"
  assert_no_file "$stage/checkout"
  assert_no_file "$stage/round-1/baseline"
  assert_no_file "$TEST_TMP/repo/vendor"
  assert_no_file "$TEST_TMP/repo/hold"
  assert_eq B "$(cat "$TEST_TMP/repo/b.txt")" "fallback ran"
}

test_workspace_keeps_textedit_xattr() {
  local rc=0
  fb_env
  xattr -w com.apple.TextEncoding 'utf-8;134217984' "$TEST_TMP/repo/README"
  STUB_STUB1_WRITES='README=child' impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq child "$(cat "$TEST_TMP/repo/README")" "published README"
  assert_eq 'utf-8;134217984' "$(xattr -p com.apple.TextEncoding "$TEST_TMP/repo/README")" "xattr kept"
}

test_workspace_case_only_rename() {
  local rc=0 names
  fb_env
  STUB_STUB1_RUN='mv README tmpname && mv tmpname Readme' impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit"
  names=$(ls "$TEST_TMP/repo")
  assert_eq Readme "$names" "renamed file"
  assert_eq init "$(cat "$TEST_TMP/repo/Readme")" "renamed content"
  ws_set_stage
  "$IMPL" changes "$WS_ID" --live > "$TEST_TMP/live"
  cmp "$WS_STAGE/changes.patch" "$WS_STAGE/changes.live.patch" || fail 'live case-only rename differs'
}

test_workspace_keeps_ignored_edits() {
  local rc=0 stage
  fb_env
  printf '.env\n*.local\n' >"$TEST_TMP/repo/.gitignore"
  commit_all "$TEST_TMP/repo" ignore
  printf 'A=1\n' >"$TEST_TMP/repo/.env"
  STUB_STUB1_WRITES='.env=A=2;new.local=x;kept.txt=k' impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit"
  stage=$(only_stage)
  assert_eq 'A=1' "$(cat "$TEST_TMP/repo/.env")" "source .env"
  assert_no_file "$TEST_TMP/repo/new.local"
  assert_eq k "$(cat "$TEST_TMP/repo/kept.txt")" "published file"
  assert_eq 'A=2' "$(cat "$stage/round-1/ignored/.env")" "ignored copy of .env"
  assert_eq x "$(cat "$stage/round-1/ignored/new.local")" "ignored copy of new.local"
  grep -qxF "Changed ignored files (not published, copies in $stage/round-1/ignored):" "$TEST_TMP/out" ||
    fail "ignored section missing: $(cat "$TEST_TMP/out")"
  grep -qxF '  .env' "$TEST_TMP/out" || fail ".env not listed"
}

ws_ignored_env() {
  fb_env
  printf '.env\n' >"$TEST_TMP/repo/.gitignore"
  commit_all "$TEST_TMP/repo" ignore
  printf 'A=1\nSECRET=keep me\n' >"$TEST_TMP/repo/.env"
  cp "$TEST_TMP/repo/.env" "$TEST_TMP/env.orig"
}

test_workspace_deleted_ignored_file_kept_on_success() {
  local rc=0 stage
  ws_ignored_env
  STUB_STUB1_RUN='rm .env' STUB_STUB1_WRITES='kept.txt=k' impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit"
  stage=$(only_stage)
  assert_eq published "$(cat "$stage/round-1/disposition")" "disposition"
  cmp "$TEST_TMP/env.orig" "$TEST_TMP/repo/.env" || fail "the user's .env changed"
  assert_eq k "$(cat "$TEST_TMP/repo/kept.txt")" "published file"
  grep -qxF '.env (deleted)' "$stage/round-1/ignored.changed" || fail "ignored.changed: $(cat "$stage/round-1/ignored.changed")"
  grep -qxF '  .env (deleted)' "$TEST_TMP/out" || fail ".env deletion not listed: $(cat "$TEST_TMP/out")"
  if grep -q '\.env' "$stage/round-1/changes.patch" "$stage/changes.patch"; then fail "a patch claims the ignored deletion"; fi
}

test_workspace_deleted_ignored_file_kept_on_quota() {
  local rc=0 stage
  ws_ignored_env
  STUB_STUB1_OUTCOME=quota STUB_STUB1_RUN='rm .env' STUB_STUB2_CAPTURE=.env STUB_STUB2_WRITES='b.txt=b' fb_run || rc=$?
  assert_eq 0 "$rc" "exit"
  stage=$(only_stage)
  assert_eq discarded "$(cat "$stage/round-1/disposition")" "quota disposition"
  assert_eq published "$(cat "$stage/round-2/disposition")" "fallback disposition"
  cmp "$TEST_TMP/env.orig" "$TEST_TMP/repo/.env" || fail "the user's .env changed"
  cmp "$TEST_TMP/env.orig" "$TEST_TMP/capture-stub2-round2" || fail "the next backend did not see the user's .env"
  grep -qxF '.env (deleted)' "$stage/round-1/ignored.changed" || fail "ignored.changed: $(cat "$stage/round-1/ignored.changed")"
  assert_eq b "$(cat "$TEST_TMP/repo/b.txt")" "fallback file"
}

test_workspace_editor_edit_next_to_child_edit() {
  local rc=0 stage
  fb_env
  printf 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n' >"$TEST_TMP/repo/README"
  commit_all "$TEST_TMP/repo" lines
  STUB_RUN='sed s/^l4$/child-one/ README > tmp && mv tmp README' impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "first round"
  stage=$(only_stage)
  sed 's/^l5$/editor/' "$TEST_TMP/repo/README" >"$TEST_TMP/edit"
  mv "$TEST_TMP/edit" "$TEST_TMP/repo/README"
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  STUB_RUN='sed s/^l6$/child-two/ README > tmp && mv tmp README' fb_resume "${stage##*/}" --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "second round"
  assert_eq published "$(cat "$stage/round-2/disposition")" "disposition"
  assert_eq "$(printf 'l1\nl2\nl3\nchild-one\neditor\nchild-two\nl7\nl8')" "$(cat "$TEST_TMP/repo/README")" "source README"
  grep -q '^+child-two$' "$stage/round-2/changes.patch" || fail "round patch lacks the child edit"
  grep -q '^+child-one$' "$stage/changes.patch" || fail "stage patch lacks the first edit"
}

ws_with_python_fault() {
  local fault=$1 real bin="$TEST_TMP/fault-bin"
  shift
  real=$(command -v python3)
  mkdir -p "$bin"
  cat >"$bin/python3" <<EOF
#!/bin/bash
args=("\$@")
while [ "\${1#-}" != "\$1" ]; do shift; done
case \${1:-} in
  */lib/round_workspace.py) export PYTHONPATH=$(printf '%q' "$fault"); exec $(printf '%q' "$real") -B "\$@" ;;
esac
exec $(printf '%q' "$real") "\${args[@]}"
EOF
  chmod +x "$bin/python3"
  PATH="$bin:$PATH" "$@"
}

test_workspace_cleanup_failure_after_publish() {
  local rc=0 stage
  fb_env
  STUB_STUB1_WRITES='a.txt=x' ws_with_python_fault "$REPO/tests/fixtures/workspace" impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit"
  stage=$(only_stage)
  assert_eq published "$(cat "$stage/round-1/disposition")" "disposition"
  assert_eq x "$(cat "$TEST_TMP/repo/a.txt")" "published file"
  grep -qF 'WARNING: published, but could not remove the private workspace' "$TEST_TMP/out" ||
    fail "warning missing: $(cat "$TEST_TMP/out")"
  workspace_has "$stage/checkout"
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  rc=0
  STUB_STUB1_WRITES='b.txt=y' fb_resume "${stage##*/}" --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "resume after a leftover checkout"
  assert_eq y "$(cat "$TEST_TMP/repo/b.txt")" "second round published"
}

test_workspace_helpers_ignore_pythonpath_modules() {
  local rc=0 planted="$TEST_TMP/planted"
  impl_env
  make_repo "$TEST_TMP/repo"
  plant_python_modules "$planted" uuid sitecustomize
  PYTHONPATH="$planted" STUB_WRITES='a.txt=A' impl_run --pick stub:a:low || rc=$?
  assert_eq 0 "$rc" "round exit: $(tail -n 3 "$TEST_TMP/err")"
  assert_eq published "$(cat "$(only_stage)/round-1/disposition")" "disposition"
  assert_eq A "$(cat "$TEST_TMP/repo/a.txt")" "published file"
  rc=0
  PYTHONPATH="$planted" "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/check.out" 2>&1 || rc=$?
  assert_eq 0 "$rc" "check exit: $(cat "$TEST_TMP/check.out")"
  assert_no_file "$planted/uuid.py.ran"
  assert_no_file "$planted/sitecustomize.py.ran"
}

test_workspace_old_stage_resume() {
  local rc=0 stage
  fb_env
  stage="$STATE/st-20260101T000000-abcd"
  mkdir -p "$stage/round-1"
  printf '%s\n' "$TEST_TMP/repo" >"$stage/repo"
  git -C "$TEST_TMP/repo" rev-parse HEAD >"$stage/base"
  printf 'Do it.\n' >"$stage/round-1/prompt.md"
  printf 'quota\n' >"$stage/round-1/outcome"
  printf 'diff --git a/old.txt b/old.txt\nnew file mode 100644\n--- /dev/null\n+++ b/old.txt\n@@ -0,0 +1 @@\n+old\n' >"$stage/changes.patch"
  cp "$stage/changes.patch" "$TEST_TMP/old.patch"
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  fb_resume "${stage##*/}" --pick stub1:a:low || rc=$?
  assert_eq 2 "$rc" "resume exit"
  grep -qF 'predates private workspaces' "$TEST_TMP/err2" || fail "message missing: $(cat "$TEST_TMP/err2")"
  assert_no_file "$stage/round-2"
  rc=0
  "$IMPL" changes "${stage##*/}" >"$TEST_TMP/changes" 2>&1 || rc=$?
  assert_eq 0 "$rc" "changes exit"
  grep -q 'old.txt' "$TEST_TMP/changes" || fail "changes lacks the stored patch: $(cat "$TEST_TMP/changes")"
  cmp "$TEST_TMP/old.patch" "$stage/changes.patch" || fail "stored patch changed"
}

test_workspace_publish_cleans_up() {
  local rc=0 stage
  fb_env
  mkdir -p "$TEST_TMP/repo/d/e"
  echo 1 >"$TEST_TMP/repo/d/e/a"
  echo 2 >"$TEST_TMP/repo/d/b"
  commit_all "$TEST_TMP/repo" d
  STUB_STUB1_RUN='rm -rf d' STUB_STUB1_WRITES='README=child' impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit"
  stage=$(only_stage)
  assert_no_file "$TEST_TMP/repo/d"
  assert_no_file "$stage/checkout"
  assert_no_file "$stage/round-1/baseline"
  assert_no_file "$stage/round-1/journal"
  workspace_clean_source
  grep -qF "in $stage/checkout, round 1" "$TEST_TMP/err" || fail "running line: $(cat "$TEST_TMP/err")"
  assert_eq published "$(jq -r .disposition "$stage/round-1/summary.json")" "summary disposition"
}

test_workspace_foreign_round_is_held() {
  local rc=0 stage
  fb_env
  STUB_STUB1_OUTCOME=foreign STUB_STUB1_WRITES='a.txt=x' impl_run --pick stub1:a:low || rc=$?
  assert_eq 6 "$rc" "exit"
  stage=$(only_stage)
  assert_eq retained "$(cat "$stage/round-1/disposition")" "disposition"
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_eq x "$(cat "$stage/checkout/a.txt")" "retained candidate"
  if grep -q 'quota' "$TEST_TMP/out"; then fail "hold printed quota text: $(cat "$TEST_TMP/out")"; fi
  printf 'Retry\n' >"$TEST_TMP/feedback.md"
  rc=0
  fb_resume "${stage##*/}" --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "resume with a retained checkout"
}

test_workspace_child_sees_generated_dirs() {
  local rc=0
  fb_env
  printf 'node_modules/\n' >"$TEST_TMP/repo/.gitignore"
  commit_all "$TEST_TMP/repo" ignore
  mkdir -p "$TEST_TMP/repo/node_modules/dep"
  echo dep >"$TEST_TMP/repo/node_modules/dep/index.js"
  touch -t 202001010000 "$TEST_TMP/repo/README"
  STUB_STUB1_RUN='cat node_modules/dep/index.js >"$TEST_TMP/dep"; stat -f %m README >"$TEST_TMP/mtime"; git status --porcelain >"$TEST_TMP/status"' \
    impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq dep "$(cat "$TEST_TMP/dep")" "node_modules in the checkout"
  assert_eq "$(stat -f %m "$TEST_TMP/repo/README")" "$(cat "$TEST_TMP/mtime")" "mtime kept"
  assert_eq "" "$(cat "$TEST_TMP/status")" "clean git status in the checkout"
}

test_workspace_type_changes() {
  local rc=0
  fb_env
  mkdir -p "$TEST_TMP/repo/d"
  echo 1 >"$TEST_TMP/repo/d/a"
  commit_all "$TEST_TMP/repo" d
  STUB_STUB1_RUN='rm README && mkdir README && echo x >README/inner && rm -rf d && echo f >d' impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq x "$(cat "$TEST_TMP/repo/README/inner")" "file became a dir"
  assert_eq f "$(cat "$TEST_TMP/repo/d")" "dir became a file"
  workspace_clean_source
}

test_workspace_immutable_target_refuses() {
  local rc=0 stage
  fb_env
  STUB_STUB1_WRITES='README=child;a.txt=A' STUB_STUB1_RUN='chflags uchg "$TEST_TMP/repo/README"' impl_run --pick stub1:a:low || rc=$?
  chflags nouchg "$TEST_TMP/repo/README"
  assert_eq 9 "$rc" "exit"
  stage=$(only_stage)
  assert_eq refused "$(cat "$stage/round-1/disposition")" "disposition"
  grep -qF 'these files are immutable or have an ACL: README' "$TEST_TMP/out" || fail "message missing: $(cat "$TEST_TMP/out")"
  assert_eq init "$(cat "$TEST_TMP/repo/README")" "source README"
  assert_no_file "$TEST_TMP/repo/a.txt"
}

test_workspace_failed_install_rolls_back() {
  local rc=0 stage
  fb_env
  mkdir "$TEST_TMP/repo/d"
  echo 1 >"$TEST_TMP/repo/d/a"
  commit_all "$TEST_TMP/repo" d
  STUB_STUB1_WRITES='README=child;d/new.txt=x' STUB_STUB1_RUN='chflags uchg "$TEST_TMP/repo/d"' impl_run --pick stub1:a:low || rc=$?
  chflags nouchg "$TEST_TMP/repo/d"
  assert_eq 9 "$rc" "exit"
  stage=$(only_stage)
  assert_eq refused "$(cat "$stage/round-1/disposition")" "disposition"
  assert_eq init "$(cat "$TEST_TMP/repo/README")" "README restored"
  assert_no_file "$TEST_TMP/repo/d/new.txt"
  workspace_clean_source
  assert_eq child "$(cat "$stage/checkout/README")" "candidate kept"
}

test_workspace_other_flags_publish() {
  local rc=0 stage
  fb_env
  chflags hidden "$TEST_TMP/repo/README"
  STUB_STUB1_WRITES='README=child' impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit"
  stage=$(only_stage)
  assert_eq published "$(cat "$stage/round-1/disposition")" "disposition"
  assert_eq child "$(cat "$TEST_TMP/repo/README")" "published README"
}

ws_cmd() {
  "$IMPL" workspace "$WS_ID" "$1" >"$TEST_TMP/ws.out" 2>"$TEST_TMP/ws.err"
}

ws_has() {
  grep -qxF -- "$1" "$TEST_TMP/ws.out" || fail "missing [$1] in: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
}

ws_set_stage() {
  WS_STAGE=$(only_stage)
  WS_ID=${WS_STAGE##*/}
}

ws_conflict_run() {
  local rc=0
  STUB_STUB1_WRITES='README=child;new.txt=fresh' STUB_STUB1_RUN='printf "user\n" > "$TEST_TMP/repo/README"' \
    impl_run --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "conflict exit"
  ws_set_stage
}

ws_conflict_resume() {
  local rc=0
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  STUB_STUB1_WRITES='README=child;new.txt=fresh' STUB_STUB1_RUN='printf "user\n" > "$TEST_TMP/repo/README"' \
    fb_resume "$WS_ID" --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "conflict exit"
}

test_workspace_cmd_show_and_publish_after_resolving() {
  local rc=0
  fb_env
  ws_conflict_run
  grep -qF "impl workspace $WS_ID show" "$TEST_TMP/out" || fail "summary does not point to impl workspace: $(cat "$TEST_TMP/out")"
  ws_cmd show || fail "show failed: $(cat "$TEST_TMP/ws.err")"
  ws_has "stage_id: $WS_ID"
  ws_has "round: 1"
  ws_has "backend: stub1"
  ws_has "state: retained"
  ws_has "outcome: ok"
  ws_has "foreign model: no"
  ws_has "checkout: $WS_STAGE/checkout"
  ws_has "baseline: $WS_STAGE/round-1/baseline"
  ws_has "  impl workspace $WS_ID publish"
  ws_has "  impl workspace $WS_ID discard"
  sed -n '/^conflicts:$/,/^checkout:/p' "$TEST_TMP/ws.out" | grep -qxF '  README' || fail "conflicts: $(cat "$TEST_TMP/ws.out")"
  sed -n '/^changes:$/,/^next:/p' "$TEST_TMP/ws.out" | grep -qxF '  new.txt (new)' || fail "changes: $(cat "$TEST_TMP/ws.out")"
  assert_eq retained "$(cat "$WS_STAGE/round-1/disposition")" "show changes nothing"
  printf 'init\n' >"$TEST_TMP/repo/README"
  ws_cmd publish || rc=$?
  assert_eq 0 "$rc" "publish exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_eq published "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_no_file "$WS_STAGE/checkout"
  assert_eq child "$(cat "$TEST_TMP/repo/README")" "published README"
  assert_eq fresh "$(cat "$TEST_TMP/repo/new.txt")" "published new file"
  grep -q '^+child$' "$WS_STAGE/changes.patch" || fail "stage patch lacks the published change"
  assert_eq 'workspace publish' "$(cat "$WS_STAGE/round-1/resolved")" "resolved file"
  assert_eq 'workspace publish' "$(jq -r .resolved "$WS_STAGE/round-1/summary.json")" "round resolved"
  assert_eq published "$(jq -r .disposition "$WS_STAGE/round-1/summary.json")" "round disposition"
  assert_eq ok "$(jq -r .status "$WS_STAGE/round-1/summary.json")" "round status kept"
  assert_eq ok "$(jq -r .final_status "$WS_STAGE/summary.json")" "stage status"
  assert_eq 0 "$(jq -r .exit_code "$WS_STAGE/summary.json")" "stage exit"
  assert_eq ok "$(jq -r .reason "$WS_STAGE/summary.json")" "stage reason"
  assert_eq published "$(jq -r .disposition "$WS_STAGE/summary.json")" "stage disposition"
  assert_eq 'workspace publish' "$(jq -r .resolved "$WS_STAGE/summary.json")" "stage resolved"
  ws_cmd show || fail "show after publish failed"
  ws_has "stage $WS_ID: no kept workspace"
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  rc=0
  STUB_STUB1_WRITES='later.txt=more' fb_resume "$WS_ID" --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "resume after publish: $(cat "$TEST_TMP/err2")"
  assert_eq more "$(cat "$TEST_TMP/repo/later.txt")" "resumed round published"
  assert_eq stub-session-1 "$(cat "$TEST_TMP/resume-stub1-round2")" "resume continues the published session"
}

test_workspace_cmd_publish_with_conflict_left() {
  local rc=0
  fb_env
  ws_conflict_run
  ws_cmd publish || rc=$?
  assert_eq 9 "$rc" "publish exit"
  ws_has '  README'
  assert_eq retained "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  grep -qxF '  README' "$WS_STAGE/round-1/conflicts" || fail "conflicts not refreshed"
  assert_eq user "$(cat "$TEST_TMP/repo/README")" "user file untouched"
  assert_no_file "$TEST_TMP/repo/new.txt"
  assert_eq child "$(cat "$WS_STAGE/checkout/README")" "candidate kept"
  assert_no_file "$WS_STAGE/round-1/resolved"
  printf 'Retry\n' >"$TEST_TMP/feedback.md"
  rc=0
  fb_resume "$WS_ID" --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "resume still refused"
}

test_workspace_cmd_discard_retained() {
  local rc=0
  fb_env
  ws_conflict_run
  ws_cmd discard || rc=$?
  assert_eq 0 "$rc" "discard exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_eq discarded "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_no_file "$WS_STAGE/checkout"
  assert_eq user "$(cat "$TEST_TMP/repo/README")" "user file untouched"
  assert_no_file "$TEST_TMP/repo/new.txt"
  assert_eq fresh "$(cat "$WS_STAGE/round-1/reverted/new.txt")" "discarded copy"
  grep -q '^+child$' "$WS_STAGE/round-1/reverted.patch" || fail "reverted patch lacks the child change"
  assert_eq 'workspace discard' "$(jq -r .resolved "$WS_STAGE/round-1/summary.json")" "round resolved"
  assert_eq discarded "$(jq -r .disposition "$WS_STAGE/round-1/summary.json")" "round disposition"
  assert_eq discarded "$(jq -r .final_status "$WS_STAGE/summary.json")" "stage status"
  assert_eq 9 "$(jq -r .exit_code "$WS_STAGE/summary.json")" "stage exit unchanged"
  assert_eq workspace_discarded "$(jq -r .reason "$WS_STAGE/summary.json")" "stage reason"
  assert_eq false "$(jq -r .published "$WS_STAGE/summary.json")" "stage published"
  assert_eq discarded "$(jq -r .disposition "$WS_STAGE/summary.json")" "stage disposition"
  printf 'Again\n' >"$TEST_TMP/feedback.md"
  rc=0
  STUB_STUB1_WRITES='other.txt=o' fb_resume "$WS_ID" --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "resume after discard: $(cat "$TEST_TMP/err2")"
  assert_eq o "$(cat "$TEST_TMP/repo/other.txt")" "resumed round published"
  assert_eq "" "$(cat "$TEST_TMP/resume-stub1-round2")" "discarded session not continued"
  grep -qF 'Do the task.' "$TEST_TMP/prompt-stub1-round2.md" || fail "resume prompt lacks the round-1 prompt"
  if grep -qF 'Previous rounds' "$TEST_TMP/prompt-stub1-round2.md"; then fail "note about a dropped round"; fi
}

test_workspace_cmd_discard_refused() {
  local rc=0
  fb_env
  STUB_STUB1_WRITES='a.txt=A' STUB_STUB1_RUN='ln -s /usr/bin/true esc' impl_run --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "refused exit"
  ws_set_stage
  assert_eq refused "$(cat "$WS_STAGE/round-1/disposition")" "refused"
  ws_cmd show || fail "show failed"
  ws_has "state: refused"
  rc=0
  ws_cmd discard || rc=$?
  assert_eq 0 "$rc" "discard exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_eq discarded "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_no_file "$WS_STAGE/checkout"
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_no_file "$TEST_TMP/repo/esc"
  assert_eq init "$(cat "$TEST_TMP/repo/README")" "repo unchanged"
  printf 'Again\n' >"$TEST_TMP/feedback.md"
  rc=0
  STUB_STUB1_WRITES='b.txt=B' fb_resume "$WS_ID" --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "resume after discard: $(cat "$TEST_TMP/err2")"
  assert_eq B "$(cat "$TEST_TMP/repo/b.txt")" "resumed round published"
}

test_workspace_cmd_interrupted_round() {
  local rc=0 r2
  fb_env
  STUB_STUB1_WRITES='first.txt=1' impl_run --pick stub1:a:low
  ws_set_stage
  ws_conflict_resume
  r2="$WS_STAGE/round-2"
  rm "$r2/disposition" "$r2/summary.json" "$r2/outcome" "$r2/exit-code" "$r2/foreign"
  rc=0
  fb_resume "$WS_ID" --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "resume refused"
  grep -qF "impl workspace $WS_ID show" "$TEST_TMP/err2" || fail "refusal does not name impl workspace: $(cat "$TEST_TMP/err2")"
  grep -qF 'round 2 (interrupted)' "$TEST_TMP/err2" || fail "refusal does not name the state: $(cat "$TEST_TMP/err2")"
  assert_no_file "$WS_STAGE/round-3"
  rc=0
  python3 "$REPO/lib/round_workspace.py" seed "$TEST_TMP/repo" "$WS_STAGE/round-3" 2>"$TEST_TMP/seed.err" || rc=$?
  [ "$rc" != 0 ] || fail "seed took over an interrupted round's checkout"
  grep -qF 'a previous round still owns' "$TEST_TMP/seed.err" || fail "seed error: $(cat "$TEST_TMP/seed.err")"
  assert_eq child "$(cat "$WS_STAGE/checkout/README")" "kept checkout"
  ws_cmd show || fail "show failed"
  ws_has "round: 2"
  ws_has "state: interrupted"
  ws_has "outcome: unknown"
  ws_has "foreign model: not recorded"
  assert_no_file "$r2/disposition"
  printf 'init\n' >"$TEST_TMP/repo/README"
  rc=0
  ws_cmd publish || rc=$?
  assert_eq 0 "$rc" "publish exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  grep -q '^WARNING: round 2 was interrupted' "$TEST_TMP/ws.out" || fail "no interrupted warning: $(cat "$TEST_TMP/ws.out")"
  assert_eq published "$(cat "$r2/disposition")" "disposition"
  assert_eq child "$(cat "$TEST_TMP/repo/README")" "published README"
  assert_eq published "$(jq -r .disposition "$r2/summary.json")" "rebuilt round summary"
  assert_eq failed "$(jq -r .status "$r2/summary.json")" "unknown outcome counts as failed"
  assert_eq stub1 "$(jq -r .backend "$r2/summary.json")" "rebuilt summary backend"
  assert_eq failed "$(jq -r .final_status "$WS_STAGE/summary.json")" "stage status"
  assert_eq 5 "$(jq -r .exit_code "$WS_STAGE/summary.json")" "stage exit"
  assert_eq interrupted "$(jq -r .reason "$WS_STAGE/summary.json")" "stage reason"
  assert_eq interrupted "$(jq -r .reason "$r2/summary.json")" "round reason"
}

test_workspace_cmd_foreign_round() {
  local rc=0
  fb_env
  STUB_STUB1_OUTCOME=foreign STUB_STUB1_WRITES='a.txt=x' impl_run --pick stub1:a:low || rc=$?
  assert_eq 6 "$rc" "foreign exit"
  ws_set_stage
  ws_cmd show || fail "show failed"
  ws_has "state: retained"
  ws_has "outcome: foreign"
  ws_has "foreign model: yes"
  rc=0
  ws_cmd publish || rc=$?
  assert_eq 0 "$rc" "publish exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  grep -q "^WARNING: round 1 ran a model that is not the backend's" "$TEST_TMP/ws.out" || fail "no foreign warning: $(cat "$TEST_TMP/ws.out")"
  assert_eq x "$(cat "$TEST_TMP/repo/a.txt")" "published file"
  assert_eq 6 "$(jq -r .exit_code "$WS_STAGE/summary.json")" "stage exit keeps the foreign code"
  assert_eq foreign "$(jq -r .final_status "$WS_STAGE/summary.json")" "stage status keeps foreign"
  assert_eq foreign_model "$(jq -r .reason "$WS_STAGE/summary.json")" "stage reason keeps foreign_model"
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  rc=0
  fb_resume "$WS_ID" --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "resume after a published foreign round: $(cat "$TEST_TMP/err2")"
  assert_eq "" "$(cat "$TEST_TMP/resume-stub1-round2")" "the foreign session is not resumed"
}

test_workspace_published_foreign_round_blocks_older_session() {
  local rc=0 prompt
  fb_env
  STUB_STUB1_SESSION=sess-A STUB_STUB1_WRITES='a.txt=one' impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "round 1 exit"
  ws_set_stage
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  rc=0
  STUB_STUB2_OUTCOME=foreign STUB_STUB2_SESSION=sess-F STUB_STUB2_WRITES='b.txt=two' fb_resume "$WS_ID" --pick stub2:b:low || rc=$?
  assert_eq 6 "$rc" "foreign round exit"
  rc=0
  ws_cmd publish || rc=$?
  assert_eq 0 "$rc" "publish exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_eq two "$(cat "$TEST_TMP/repo/b.txt")" "published foreign change"
  printf 'More\n' >"$TEST_TMP/feedback.md"
  rc=0
  fb_resume "$WS_ID" --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "resume exit: $(cat "$TEST_TMP/err2")"
  assert_eq "" "$(cat "$TEST_TMP/resume-stub1-round3")" "no session resumed"
  assert_eq "" "$(cat "$WS_STAGE/round-3/resume")" "round 3 resume record"
  prompt="$TEST_TMP/prompt-stub1-round3.md"
  grep -qxF 'Do the task.' "$prompt" || fail "round-1 prompt missing: $(cat "$prompt")"
  grep -qxF '## Previous rounds' "$prompt" || fail "previous rounds note missing: $(cat "$prompt")"
  grep -qxF 'More' "$prompt" || fail "feedback missing: $(cat "$prompt")"
}

test_workspace_discarded_foreign_round_is_dropped() {
  local rc=0
  fb_env
  STUB_STUB1_SESSION=sess-A impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "round 1 exit"
  ws_set_stage
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  rc=0
  STUB_STUB2_OUTCOME=foreign STUB_STUB2_WRITES='b.txt=two' fb_resume "$WS_ID" --pick stub2:b:low || rc=$?
  assert_eq 6 "$rc" "foreign round exit"
  rc=0
  ws_cmd discard || rc=$?
  assert_eq 0 "$rc" "discard exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  rc=0
  fb_resume "$WS_ID" --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "resume exit: $(cat "$TEST_TMP/err2")"
  assert_eq sess-A "$(cat "$TEST_TMP/resume-stub1-round3")" "round 1 session resumed"
}

test_workspace_old_foreign_record_counts_as_foreign() {
  local rc=0
  fb_env
  STUB_STUB1_OUTCOME=foreign STUB_STUB1_WRITES='a.txt=x' impl_run --pick stub1:a:low || rc=$?
  assert_eq 6 "$rc" "foreign exit"
  ws_set_stage
  printf 'ok\n' >"$WS_STAGE/round-1/outcome"
  rm "$WS_STAGE/round-1/provider-status" "$WS_STAGE/round-1/summary.json" "$WS_STAGE/round-1/exit-code"
  ws_cmd show || fail "show failed"
  ws_has "outcome: foreign"
  rc=0
  ws_cmd publish || rc=$?
  assert_eq 0 "$rc" "publish exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  grep -q "^WARNING: round 1 ran a model that is not the backend's" "$TEST_TMP/ws.out" || fail "no foreign warning: $(cat "$TEST_TMP/ws.out")"
  assert_eq foreign "$(jq -r .status "$WS_STAGE/round-1/summary.json")" "rebuilt round status"
  assert_eq ok "$(jq -r .provider_status "$WS_STAGE/round-1/summary.json")" "rebuilt provider_status"
  assert_eq foreign "$(jq -r .final_status "$WS_STAGE/summary.json")" "stage status"
  assert_eq 6 "$(jq -r .exit_code "$WS_STAGE/summary.json")" "stage exit"
  assert_eq foreign_model "$(jq -r .reason "$WS_STAGE/summary.json")" "stage reason"
}

test_workspace_cmd_without_kept_workspace() {
  local rc=0
  fb_env
  STUB_STUB1_WRITES='a.txt=x' impl_run --pick stub1:a:low
  ws_set_stage
  ws_cmd show || rc=$?
  assert_eq 0 "$rc" "show exit"
  ws_has "stage $WS_ID: no kept workspace"
  rc=0
  ws_cmd publish || rc=$?
  assert_eq 2 "$rc" "publish exit"
  grep -qF "stage $WS_ID: no kept workspace" "$TEST_TMP/ws.err" || fail "publish message: $(cat "$TEST_TMP/ws.err")"
  rc=0
  ws_cmd discard || rc=$?
  assert_eq 2 "$rc" "discard exit"
  rc=0
  ws_cmd bogus || rc=$?
  assert_eq 2 "$rc" "bad action exit"
  assert_eq published "$(cat "$WS_STAGE/round-1/disposition")" "disposition untouched"
}

test_workspace_cmd_refuses_open_journal() {
  local rc=0
  fb_env
  ws_conflict_run
  mkdir "$WS_STAGE/round-1/journal"
  printf 'user original\n' >"$WS_STAGE/round-1/journal/1"
  ws_cmd show || fail "show failed"
  ws_has "WARNING: round 1 has an unfinished publish. The user's files may be missing from the repo."
  ws_has "  impl workspace $WS_ID recover"
  ws_cmd discard || rc=$?
  assert_eq 9 "$rc" "discard exit"
  ws_has "Run impl workspace $WS_ID recover first. It puts the user's files back."
  assert_eq 'user original' "$(cat "$WS_STAGE/round-1/journal/1")" "journal kept"
  assert_eq retained "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_eq child "$(cat "$WS_STAGE/checkout/README")" "checkout kept"
  rm "$WS_STAGE/round-1/journal/1"
  printf 'init\n' >"$TEST_TMP/repo/README"
  rc=0
  ws_cmd publish || rc=$?
  assert_eq 0 "$rc" "publish with an empty journal: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_no_file "$WS_STAGE/round-1/journal"
}

ws_killed_run() {
  STUB_STUB1_WRITES='a.txt=A' STUB_STUB1_RUN=': > "$TEST_TMP/child-ready"; sleep 60' \
    python3 -c 'import os, sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' \
    "$IMPL" run "$TEST_TMP/prompt.md" --repo "$TEST_TMP/repo" --pick stub1:a:low >"$TEST_TMP/out" 2>"$TEST_TMP/err" &
  WS_KILLED=$!
  workspace_wait "$TEST_TMP/child-ready"
  kill -9 -- "-$WS_KILLED"
  wait "$WS_KILLED" 2>/dev/null || true
  ws_set_stage
  grep -qx "pid $WS_KILLED" "$TEST_TMP/repo/.git/ai-impl.lock/owner" || fail "owner pid: $(cat "$TEST_TMP/repo/.git/ai-impl.lock/owner")"
  grep -qx 'command run' "$TEST_TMP/repo/.git/ai-impl.lock/owner" || fail "owner command"
  grep -qx "stage $WS_ID" "$TEST_TMP/repo/.git/ai-impl.lock/owner" || fail "owner stage"
  assert_no_file "$WS_STAGE/round-1/disposition"
}

ws_assert_reclaimed() {
  grep -qF "WARNING: removed a stale lock from pid $WS_KILLED (started " "$TEST_TMP/ws.err" ||
    fail "no stale warning: $(cat "$TEST_TMP/ws.err")"
  assert_no_file "$TEST_TMP/repo/.git/ai-impl.lock"
}

test_workspace_cmd_publish_after_sigkill() {
  local rc=0
  fb_env
  ws_killed_run
  ws_cmd publish || rc=$?
  assert_eq 0 "$rc" "publish exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  ws_assert_reclaimed
  assert_eq published "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_eq A "$(cat "$TEST_TMP/repo/a.txt")" "published file"
  assert_no_file "$WS_STAGE/checkout"
}

test_workspace_cmd_discard_after_sigkill() {
  local rc=0
  fb_env
  ws_killed_run
  ws_cmd discard || rc=$?
  assert_eq 0 "$rc" "discard exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  ws_assert_reclaimed
  assert_eq discarded "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_no_file "$WS_STAGE/checkout"
}

test_workspace_hold_marks_incomplete_evidence() {
  local rc=0
  fb_env
  STUB_STUB1_OUTCOME=foreign STUB_STUB1_WRITES='a.txt=x;b.txt=y' STUB_STUB1_RUN='chmod 000 a.txt' \
    impl_run --pick stub1:a:low || rc=$?
  ws_set_stage
  chmod 600 "$WS_STAGE/checkout/a.txt"
  assert_eq 6 "$rc" "exit"
  assert_eq retained "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  grep -qxF "WARNING: $WS_STAGE/round-1/changes.patch is incomplete: cannot read a.txt" "$TEST_TMP/out" ||
    fail "warning missing: $(cat "$TEST_TMP/out")"
  jq -r '.notes[]' "$WS_STAGE/round-1/summary.json" | grep -qF 'changes.patch is incomplete: cannot read a.txt' ||
    fail "summary notes lack the warning"
  assert_eq 'cannot read a.txt' "$(cat "$WS_STAGE/round-1/evidence-incomplete")" "evidence-incomplete"
  assert_no_file "$WS_STAGE/round-1/changes.patch"
  assert_no_file "$WS_STAGE/round-1/changes.patch.tmp"
  assert_eq x "$(cat "$WS_STAGE/checkout/a.txt")" "checkout kept"
  rc=0
  ws_cmd publish || rc=$?
  assert_eq 0 "$rc" "publish exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_no_file "$WS_STAGE/round-1/evidence-incomplete"
  grep -q '^+x$' "$WS_STAGE/round-1/changes.patch" || fail "round patch lacks a.txt"
  assert_eq x "$(cat "$TEST_TMP/repo/a.txt")" "published file"
}

test_workspace_publish_refuses_without_patch() {
  local rc=0
  fb_env
  STUB_STUB1_WRITES='README=child;a.txt=A' STUB_STUB1_RUN='mkdir ../round-1/changes.patch.tmp' \
    impl_run --pick stub1:a:low || rc=$?
  ws_set_stage
  assert_eq 9 "$rc" "exit"
  assert_eq refused "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_eq workspace_kept "$(jq -r .reason "$WS_STAGE/summary.json")" "stage reason"
  grep -qF 'could not write changes.patch: Is a directory' "$TEST_TMP/out" || fail "error missing: $(cat "$TEST_TMP/out")"
  assert_no_file "$WS_STAGE/round-1/changes.patch"
  assert_eq init "$(cat "$TEST_TMP/repo/README")" "source README"
  assert_no_file "$TEST_TMP/repo/a.txt"
  assert_eq "" "$(git -C "$TEST_TMP/repo" status --porcelain)" "source status"
  workspace_clean_source
  assert_eq child "$(cat "$WS_STAGE/checkout/README")" "candidate kept"
}

test_workspace_stage_patch_marked_incomplete() {
  local rc=0
  fb_env
  STUB_STUB1_WRITES='a.txt=A' STUB_STUB1_RUN='printf "{}" > ../accepted.json && chmod 000 ../accepted.json' \
    impl_run --pick stub1:a:low || rc=$?
  ws_set_stage
  chmod 600 "$WS_STAGE/accepted.json"
  assert_eq 0 "$rc" "exit"
  assert_eq published "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_eq A "$(cat "$TEST_TMP/repo/a.txt")" "published file"
  grep -qF "WARNING: could not update $WS_STAGE/changes.patch; the round patches are the record: Permission denied" "$TEST_TMP/out" ||
    fail "warning missing: $(cat "$TEST_TMP/out")"
  grep -qF 'round 1: Permission denied' "$WS_STAGE/changes.patch.incomplete" ||
    fail "marker: $(cat "$WS_STAGE/changes.patch.incomplete")"
  grep -q '^+A$' "$WS_STAGE/round-1/changes.patch" || fail "round patch lacks a.txt"
  rc=0
  "$IMPL" changes "$WS_ID" >"$TEST_TMP/changes" 2>&1 || rc=$?
  assert_eq 0 "$rc" "changes exit"
  grep -q '^WARNING: the stage patch is incomplete: round 1: Permission denied .*; use the round patches$' "$TEST_TMP/changes" ||
    fail "changes warning missing: $(cat "$TEST_TMP/changes")"
}

test_workspace_rerecord_replaces_ignored_copies() {
  local rc=0
  fb_env
  printf '*.log\n' >"$TEST_TMP/repo/.gitignore"
  commit_all "$TEST_TMP/repo" ignore
  STUB_STUB1_WRITES='README=child;x.log=one' STUB_STUB1_RUN='printf "user\n" > "$TEST_TMP/repo/README"' \
    impl_run --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "conflict exit"
  ws_set_stage
  assert_eq one "$(cat "$WS_STAGE/round-1/ignored/x.log")" "first ignored copy"
  printf 'two\n' >"$WS_STAGE/checkout/x.log"
  rc=0
  ws_cmd discard || rc=$?
  assert_eq 0 "$rc" "discard exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_eq discarded "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_eq two "$(cat "$WS_STAGE/round-1/ignored/x.log")" "newer ignored copy"
  assert_no_file "$WS_STAGE/round-1/.ignored.tmp"
  assert_no_file "$WS_STAGE/round-1/.ignored.old"
  assert_no_file "$WS_STAGE/round-1/evidence-incomplete"
}

test_workspace_hold_refuses_unreadable_dir() {
  local rc=0
  fb_env
  STUB_STUB1_OUTCOME=foreign STUB_STUB1_RUN='mkdir d && echo x > d/f && chmod 000 d' impl_run --pick stub1:a:low || rc=$?
  ws_set_stage
  chmod 700 "$WS_STAGE/checkout/d"
  assert_eq 6 "$rc" "exit"
  assert_eq retained "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  grep -qF "Permission denied ($WS_STAGE/checkout/d)" "$WS_STAGE/round-1/evidence-incomplete" ||
    fail "evidence-incomplete: $(cat "$WS_STAGE/round-1/evidence-incomplete")"
  grep -qF "WARNING: $WS_STAGE/round-1/changes.patch is incomplete: Permission denied" "$TEST_TMP/out" ||
    fail "warning missing: $(cat "$TEST_TMP/out")"
  assert_no_file "$WS_STAGE/round-1/changes.patch"
  assert_eq x "$(cat "$WS_STAGE/checkout/d/f")" "checkout kept"
}

ws_child_runs() {
  find "$TEST_TMP" -maxdepth 1 -name 'prompt-stub*-round*.md' | wc -l | tr -d ' '
}

ws_snapshot() {
  (
    cd "$1" || exit 1
    find . -print | LC_ALL=C sort
    find . -type f -exec shasum {} + | LC_ALL=C sort
  )
}

ws_assert_kept_next() {
  local kept=$1 next_round=$2 rc=0 runs
  runs=$(ws_child_runs)
  ws_snapshot "$WS_STAGE/checkout" >"$TEST_TMP/snap-before"
  "$IMPL" status "$WS_ID" >"$TEST_TMP/status.out" 2>"$TEST_TMP/status.err" || rc=$?
  assert_eq 0 "$rc" "status exit: $(cat "$TEST_TMP/status.err")"
  grep -qxF "workspace: $kept (kept)" "$TEST_TMP/status.out" || fail "status state: $(cat "$TEST_TMP/status.out")"
  grep -qxF "next: impl workspace $WS_ID show" "$TEST_TMP/status.out" || fail "status next: $(cat "$TEST_TMP/status.out")"
  printf 'Retry\n' >"$TEST_TMP/feedback.md"
  rc=0
  fb_resume "$WS_ID" --pick stub1:a:low --pick stub2:b:low || rc=$?
  assert_eq 9 "$rc" "resume exit"
  grep -qF "impl workspace $WS_ID show" "$TEST_TMP/err2" || fail "refusal does not name impl workspace: $(cat "$TEST_TMP/err2")"
  grep -qF "($kept)" "$TEST_TMP/err2" || fail "refusal does not name the state: $(cat "$TEST_TMP/err2")"
  assert_no_file "$WS_STAGE/round-$next_round"
  assert_eq "$runs" "$(ws_child_runs)" "child runs"
  ws_snapshot "$WS_STAGE/checkout" >"$TEST_TMP/snap-after"
  cmp "$TEST_TMP/snap-before" "$TEST_TMP/snap-after" || fail "the kept checkout changed"
}

test_workspace_next_command_after_sigkill() {
  fb_env
  ws_killed_run
  assert_eq A "$(cat "$WS_STAGE/checkout/a.txt")" "kept child file"
  ws_assert_kept_next interrupted 2
  grep -qF "WARNING: removed a stale lock from pid $WS_KILLED" "$TEST_TMP/err2" || fail "no stale warning: $(cat "$TEST_TMP/err2")"
  assert_no_file "$TEST_TMP/repo/a.txt"
}

test_workspace_next_command_after_refused_discard() {
  local rc=0
  fb_env
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES='a.txt=A' STUB_STUB1_RUN='chmod 000 a.txt' fb_run || rc=$?
  ws_set_stage
  chmod 600 "$WS_STAGE/checkout/a.txt"
  assert_eq 9 "$rc" "refused discard exit"
  assert_eq refused "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_eq workspace_kept "$(jq -r .reason "$WS_STAGE/summary.json")" "stage reason"
  assert_no_file "$WS_STAGE/round-2"
  ws_assert_kept_next refused 2
  assert_no_file "$TEST_TMP/repo/a.txt"
}

test_workspace_next_command_after_incomplete_hold() {
  local rc=0
  fb_env
  STUB_STUB1_OUTCOME=foreign STUB_STUB1_WRITES='a.txt=x;b.txt=y' STUB_STUB1_RUN='chmod 000 a.txt' \
    impl_run --pick stub1:a:low || rc=$?
  ws_set_stage
  chmod 600 "$WS_STAGE/checkout/a.txt"
  assert_eq 6 "$rc" "exit"
  assert_eq retained "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_file "$WS_STAGE/round-1/evidence-incomplete"
  ws_assert_kept_next retained 2
  assert_file "$WS_STAGE/round-1/evidence-incomplete"
  assert_no_file "$TEST_TMP/repo/a.txt"
}

ws_seed_with_clone_error() {
  cat >"$TEST_TMP/clone_fail.py" <<'EOF'
import errno, os, sys
sys.path.insert(0, sys.argv[1])
import round_workspace as rw
code, name, real = getattr(errno, sys.argv[2]), sys.argv[3], rw.clone
rw.clone = lambda source, dest: code if os.path.basename(source) == name else real(source, dest)
sys.argv = ['round_workspace.py', 'seed', *sys.argv[4:]]
rw.main()
EOF
  rm -rf "$TEST_TMP/state"
  mkdir -p "$TEST_TMP/state/st-x/round-1"
  python3 "$TEST_TMP/clone_fail.py" "$REPO/lib" "$1" a.txt "$TEST_TMP/repo" "$TEST_TMP/state/st-x/round-1" \
    >"$TEST_TMP/seed.out" 2>"$TEST_TMP/seed.err"
}

test_workspace_seed_fails_on_disk_errors() {
  local rc=0 code
  make_repo "$TEST_TMP/repo"
  printf 'a\n' >"$TEST_TMP/repo/a.txt"
  for code in ENOSPC EDQUOT EIO ENOTSUP; do
    rc=0
    ws_seed_with_clone_error "$code" || rc=$?
    [ "$rc" != 0 ] || fail "seed went on after $code: $(cat "$TEST_TMP/seed.out")"
    grep -qF 'a.txt' "$TEST_TMP/seed.err" || fail "seed error for $code: $(cat "$TEST_TMP/seed.err")"
    assert_no_file "$TEST_TMP/state/st-x/checkout"
    assert_no_file "$TEST_TMP/state/st-x/round-1/baseline"
  done
  for code in EACCES EPERM; do
    rc=0
    ws_seed_with_clone_error "$code" || rc=$?
    assert_eq 0 "$rc" "seed with $code: $(cat "$TEST_TMP/seed.err")"
    grep -qxF 'WARNING: not copied into the private workspace (unreadable or special): a.txt' "$TEST_TMP/seed.out" ||
      fail "no skip warning for $code: $(cat "$TEST_TMP/seed.out")"
    assert_no_file "$TEST_TMP/state/st-x/checkout/a.txt"
    assert_eq init "$(cat "$TEST_TMP/state/st-x/checkout/README")" "other files copied with $code"
  done
}

ws_quota_kept_round() {
  local rc=0
  impl_env
  AI_IMPL_CHAIN=stub1
  export AI_IMPL_CHAIN
  make_repo "$TEST_TMP/repo"
  printf 'a\n' >"$TEST_TMP/repo/a.txt"
  printf 'b\n' >"$TEST_TMP/repo/b.txt"
  commit_all "$TEST_TMP/repo" files
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES='x.txt=X' STUB_STUB1_RUN='chmod 000 x.txt' impl_run --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "refused discard exit"
  ws_set_stage
  chmod 600 "$WS_STAGE/checkout/x.txt"
  assert_eq quota "$(cat "$WS_STAGE/round-1/outcome")" "quota outcome"
}

test_workspace_publish_refuses_quota_round() {
  local rc=0
  ws_quota_kept_round
  rm "$WS_STAGE/round-1/disposition" "$WS_STAGE/checkout/a.txt"
  ws_cmd publish || rc=$?
  assert_eq 9 "$rc" "publish exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  ws_has "Run impl workspace $WS_ID discard. Use impl workspace $WS_ID publish --force only after you checked $WS_STAGE/checkout."
  assert_eq a "$(cat "$TEST_TMP/repo/a.txt")" "user file kept"
  assert_no_file "$TEST_TMP/repo/x.txt"
  assert_no_file "$WS_STAGE/round-1/disposition"
  rc=0
  "$IMPL" workspace "$WS_ID" publish --force >"$TEST_TMP/ws.out" 2>"$TEST_TMP/ws.err" || rc=$?
  assert_eq 0 "$rc" "forced publish exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  grep -q '^WARNING: round 1 hit its quota' "$TEST_TMP/ws.out" || fail "no quota warning: $(cat "$TEST_TMP/ws.out")"
  assert_eq published "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_eq X "$(cat "$TEST_TMP/repo/x.txt")" "forced publish"
  assert_no_file "$TEST_TMP/repo/a.txt"
}

test_workspace_discard_sets_checkout_aside_first() {
  local rc=0 aside
  ws_quota_kept_round
  cat >"$TEST_TMP/kill_discard.py" <<'EOF'
import os, signal, sys
sys.path.insert(0, sys.argv[1])
import round_workspace as rw
real = rw.remove_tree
def remove_tree(path):
    name = os.path.basename(path)
    if name == 'checkout' or name.startswith(rw.DISCARDING_PREFIX):
        os.unlink(os.path.join(path, 'a.txt'))
        os.kill(os.getpid(), signal.SIGKILL)
    real(path)
rw.remove_tree = remove_tree
sys.argv = ['round_workspace.py', *sys.argv[2:]]
rw.main()
EOF
  python3 "$TEST_TMP/kill_discard.py" "$REPO/lib" discard "$TEST_TMP/repo" "$WS_STAGE/round-1" >/dev/null 2>&1 || rc=$?
  assert_eq 137 "$rc" "discard killed"
  assert_no_file "$WS_STAGE/checkout"
  assert_eq discarded "$(cat "$WS_STAGE/round-1/disposition")" "disposition set before the delete"
  aside=$(ls -d "$WS_STAGE"/checkout.discarding-*)
  assert_no_file "$aside/a.txt"
  rc=0
  ws_cmd publish || rc=$?
  assert_eq 2 "$rc" "publish of a discarded round"
  grep -qF "stage $WS_ID: no kept workspace" "$TEST_TMP/ws.err" || fail "publish message: $(cat "$TEST_TMP/ws.err")"
  assert_eq a "$(cat "$TEST_TMP/repo/a.txt")" "user file kept"
  "$IMPL" prune --older-than 30d --repo "$TEST_TMP/repo" >"$TEST_TMP/prune.out" 2>&1 || fail "prune: $(cat "$TEST_TMP/prune.out")"
  assert_no_file "$aside"
  assert_file "$WS_STAGE/repo"
}

test_workspace_discard_clears_old_leftovers() {
  local rc=0
  ws_quota_kept_round
  mkdir "$WS_STAGE/checkout.discarding-old"
  printf 'x\n' >"$WS_STAGE/checkout.discarding-old/file"
  ws_cmd discard || rc=$?
  assert_eq 0 "$rc" "discard exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_no_file "$WS_STAGE/checkout.discarding-old"
  [ -z "$(ls -d "$WS_STAGE"/checkout.discarding-* 2>/dev/null)" ] || fail "leftover after discard: $(ls "$WS_STAGE")"
  assert_eq discarded "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
}

test_workspace_published_interrupted_round_record() {
  local rc=0 started
  fb_env
  ws_killed_run
  started=$(cat "$WS_STAGE/round-1/started_at")
  ws_cmd publish || rc=$?
  assert_eq 0 "$rc" "publish exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  [[ "$started" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || fail "started_at file: $started"
  assert_eq "$started" "$(jq -r .started_at "$WS_STAGE/round-1/summary.json")" "round started_at"
  assert_eq null "$(jq -c .ended_at "$WS_STAGE/round-1/summary.json")" "unknown ended_at"
  assert_eq interrupted "$(jq -r .reason "$WS_STAGE/round-1/summary.json")" "round reason"
  assert_eq failed "$(jq -r .status "$WS_STAGE/round-1/summary.json")" "round status"
  assert_eq failed "$(jq -r .final_status "$WS_STAGE/summary.json")" "stage status"
  assert_eq interrupted "$(jq -r .reason "$WS_STAGE/summary.json")" "stage reason"
  assert_eq 5 "$(jq -r .exit_code "$WS_STAGE/summary.json")" "stage exit"
  "$IMPL" usage --repo "$TEST_TMP/repo" --json >"$TEST_TMP/usage.json" 2>"$TEST_TMP/usage.err" ||
    fail "usage: $(cat "$TEST_TMP/usage.err")"
  assert_eq 1 "$(jq '[.backends[] | select(.backend == "stub1") | .rounds] | add' "$TEST_TMP/usage.json")" "usage counts the round"
  "$IMPL" logs "$WS_ID" >"$TEST_TMP/logs.out" 2>&1 || fail "logs: $(cat "$TEST_TMP/logs.out")"
  grep -qxF "started_at: $started" "$TEST_TMP/logs.out" || fail "logs started_at: $(cat "$TEST_TMP/logs.out")"
  grep -qxF 'ended_at: unknown' "$TEST_TMP/logs.out" || fail "logs ended_at: $(cat "$TEST_TMP/logs.out")"
}

ws_publish_with_kill() {
  cat >"$TEST_TMP/kill_publish.py" <<'EOF'
import os, signal, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import round_workspace as rw
target, signum, when = sys.argv[2], getattr(signal, sys.argv[3]), int(sys.argv[4])
target, _, stage_filename = target.partition(':')
owner, name = target.split('.')
holder = getattr(rw, owner) if owner != 'rw' else rw
real, count = getattr(holder, name), [0]
def hooked(*args, **kwargs):
    if stage_filename and args[0] != Path(sys.argv[-1]).parent / stage_filename:
        return real(*args, **kwargs)
    count[0] += 1
    if count[0] == when:
        os.kill(os.getpid(), signum)
    return real(*args, **kwargs)
setattr(holder, name, hooked)
sys.argv = ['round_workspace.py', 'publish', *sys.argv[5:]]
rw.main()
EOF
  WS_PUBLISH_RC=0
  python3 "$TEST_TMP/kill_publish.py" "$REPO/lib" "$@" "$TEST_TMP/repo" "$WS_STAGE/round-1" >"$TEST_TMP/kill.out" 2>&1 ||
    WS_PUBLISH_RC=$?
}

ws_retained_round() {
  local rc=0
  fb_env
  printf 'a\n' >"$TEST_TMP/repo/a.txt"
  printf 'b\n' >"$TEST_TMP/repo/b.txt"
  commit_all "$TEST_TMP/repo" files
  STUB_STUB1_WRITES='README=child;a.txt=A2;b.txt=B2;new/dir/n.txt=N' STUB_STUB1_RUN='printf "user\n" > "$TEST_TMP/repo/README"' \
    impl_run --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "conflict exit"
  ws_set_stage
  printf 'init\n' >"$TEST_TMP/repo/README"
}

ws_repo_text() {
  local f
  for f in README a.txt b.txt; do printf '%s=%s ' "$f" "$(cat "$TEST_TMP/repo/$f" 2>/dev/null || echo MISSING)"; done
  if [ -e "$TEST_TMP/repo/new" ]; then printf 'new=present'; fi
}

ws_assert_baseline_repo() {
  assert_eq "README=init a.txt=a b.txt=b " "$(ws_repo_text)" "$1"
  assert_eq "" "$(git -C "$TEST_TMP/repo" status --porcelain)" "$1: git status"
  workspace_clean_source
}

ws_assert_manifest_names_journal() {
  local entry spots
  spots=$(jq -r 'select(.spot != null) | .spot' "$WS_STAGE/round-1/journal/manifest")
  for entry in "$WS_STAGE"/round-1/journal/*; do
    case ${entry##*/} in manifest|stage-projection) continue ;; esac
    grep -qxF "$entry" <<<"$spots" || fail "manifest does not name $entry: $spots"
  done
}

test_workspace_recover_after_killed_publish() {
  local rc=0 action
  ws_retained_round
  ws_publish_with_kill Install.place_file SIGKILL 4
  assert_eq 137 "$WS_PUBLISH_RC" "killed publish: $(cat "$TEST_TMP/kill.out")"
  assert_eq "README=child a.txt=A2 b.txt=B2 new=present" "$(ws_repo_text)" "repo after the kill"
  ws_assert_manifest_names_journal
  "$IMPL" status "$WS_ID" --json >"$TEST_TMP/status.json"
  assert_eq true "$(jq -r '.stages[0].unfinished_publish' "$TEST_TMP/status.json")" "status journal"
  assert_eq "impl workspace $WS_ID recover" "$(jq -r '.stages[0].next_action' "$TEST_TMP/status.json")" "status next"
  ws_cmd show || fail "show failed"
  ws_has "journal: unfinished publish in $WS_STAGE/round-1/journal"
  ws_has "  impl workspace $WS_ID recover"
  for action in publish discard; do
    rc=0
    ws_cmd "$action" || rc=$?
    assert_eq 9 "$rc" "$action refused"
    ws_has "Run impl workspace $WS_ID recover first. It puts the user's files back."
  done
  assert_eq retained "$(cat "$WS_STAGE/round-1/disposition")" "disposition kept"
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  rc=0
  fb_resume "$WS_ID" --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "resume refused"
  grep -qF "run impl workspace $WS_ID recover first" "$TEST_TMP/err2" || fail "resume refusal: $(cat "$TEST_TMP/err2")"
  rc=0
  ws_cmd recover || rc=$?
  assert_eq 0 "$rc" "recover exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  ws_has "stage $WS_ID round 1: recovered"
  ws_has "The workspace stays at $WS_STAGE/checkout (state: retained)."
  ws_assert_baseline_repo "recovered repo"
  assert_no_file "$WS_STAGE/round-1/journal"
  rc=0
  ws_cmd publish || rc=$?
  assert_eq 0 "$rc" "publish after recover: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_eq "README=child a.txt=A2 b.txt=B2 new=present" "$(ws_repo_text)" "published repo"
}

test_workspace_publish_signal_rolls_back() {
  local sig code
  for sig in SIGTERM:143 SIGHUP:129; do
    code=${sig#*:}
    sig=${sig%:*}
    ws_retained_round
    ws_publish_with_kill Install.place_file "$sig" 4
    assert_eq "$code" "$WS_PUBLISH_RC" "$sig publish: $(cat "$TEST_TMP/kill.out")"
    grep -qF "round workspace: publish stopped by signal" "$TEST_TMP/kill.out" || fail "no stop message: $(cat "$TEST_TMP/kill.out")"
    ws_assert_baseline_repo "$sig rollback"
    [ -z "$(ls -A "$WS_STAGE/round-1/journal" 2>/dev/null)" ] || fail "journal left: $(ls "$WS_STAGE/round-1/journal")"
    assert_eq retained "$(cat "$WS_STAGE/round-1/disposition")" "$sig disposition"
    rm -rf "$TEST_TMP/repo" "$STATE"
  done
}

ws_rollback_preserves_editor_change() {
  local change=$1 expected=$2 rc=0 journal original
  ws_retained_round
  cat >"$TEST_TMP/edit_during_publish.py" <<'EOF'
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import round_workspace as rw

change, repo = sys.argv[2], Path(sys.argv[3])
a = repo / 'a.txt'
displace, rename = rw.Install.displace, getattr(rw, 'rename_exclusive', None)

def late_conflict(install, path):
    if path == 'b.txt':
        if change == 'edit':
            a.write_text('editor save\n')
        elif change == 'chmod':
            a.chmod(0o755)
        elif change == 'xattr':
            subprocess.run(['xattr', '-w', 'com.ai-orchestrator.fixture', 'editor metadata', a], check=True)
        elif change == 'acl':
            subprocess.run(['chmod', '+a', 'everyone allow read', a], check=True)
        (repo / path).write_text('other editor save\n')
    return displace(install, path)

def replace_during_rollback(source, dest):
    if change == 'replace' and source == a and dest.name.endswith('-undo'):
        replacement = a.with_name('replacement')
        replacement.write_bytes(a.read_bytes())
        os.replace(replacement, a)
    rename(source, dest)

rw.Install.displace = late_conflict
if rename:
    rw.rename_exclusive = replace_during_rollback
sys.argv = ['round_workspace.py', 'publish', *sys.argv[3:]]
rw.main()
EOF
  python3 "$TEST_TMP/edit_during_publish.py" "$REPO/lib" "$change" "$TEST_TMP/repo" "$WS_STAGE/round-1" \
    >"$TEST_TMP/ws.out" 2>"$TEST_TMP/ws.err" || fail "publish: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_eq retained "$(cat "$WS_STAGE/round-1/disposition")" "publish retained"
  assert_eq init "$(cat "$TEST_TMP/repo/README")" "unchanged published file rolled back"
  assert_eq "$expected" "$(cat "$TEST_TMP/repo/a.txt")" "editor's copy retained"
  case "$change" in
    chmod) assert_eq 755 "$(stat -f '%Lp' "$TEST_TMP/repo/a.txt")" "editor's mode retained" ;;
    xattr) assert_eq 'editor metadata' "$(xattr -p com.ai-orchestrator.fixture "$TEST_TMP/repo/a.txt")" "editor's xattr retained" ;;
    acl) ls -le "$TEST_TMP/repo/a.txt" | grep -qF 'everyone allow read' || fail "editor's ACL lost" ;;
  esac
  assert_eq 'other editor save' "$(cat "$TEST_TMP/repo/b.txt")" "later conflict kept"
  journal="$WS_STAGE/round-1/journal"
  original=$(jq -r 'select(.action == "displaced" and .path == "a.txt") | .spot' "$journal/manifest")
  assert_eq a "$(cat "$original")" "original kept in journal"
  ws_cmd recover || rc=$?
  assert_eq 9 "$rc" "recover refuses to delete the editor's copy"
  ws_has "ERROR: recover stopped at a.txt: it changed after the publish stopped. It changed nothing more."
  mv "$TEST_TMP/repo/a.txt" "$TEST_TMP/saved-a.txt"
  ws_cmd recover || fail "second recover: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_eq 'README=init a.txt=a b.txt=other editor save ' "$(ws_repo_text)" "recover leaves the later edit intact"
  assert_eq "$expected" "$(cat "$TEST_TMP/saved-a.txt")" "saved editor copy"
  assert_no_file "$journal"
}

test_workspace_publish_rollback_keeps_in_place_edit() {
  ws_rollback_preserves_editor_change edit 'editor save'
}

test_workspace_publish_rollback_keeps_mode_change() {
  ws_rollback_preserves_editor_change chmod A2
}

test_workspace_publish_rollback_keeps_xattr_change() {
  ws_rollback_preserves_editor_change xattr A2
}

test_workspace_publish_rollback_keeps_acl_change() {
  ws_rollback_preserves_editor_change acl A2
}

test_workspace_publish_rollback_keeps_identical_replacement() {
  ws_rollback_preserves_editor_change replace A2
}

test_workspace_recover_stops_on_changed_copy() {
  local rc=0
  ws_retained_round
  ws_publish_with_kill Install.place_file SIGKILL 4
  assert_eq 137 "$WS_PUBLISH_RC" "killed publish"
  printf 'user edit\n' >"$TEST_TMP/repo/b.txt"
  ws_cmd recover || rc=$?
  assert_eq 9 "$rc" "recover refused"
  ws_has "ERROR: recover stopped at b.txt: it changed after the publish stopped. It changed nothing more."
  ws_has "  b.txt (the published copy is still in the repo)"
  ws_has "  a.txt (the original is in $WS_STAGE/round-1/journal/3)"
  ws_has "  README (the original is in $WS_STAGE/round-1/journal/1)"
  assert_eq "README=child a.txt=A2 b.txt=user edit " "$(ws_repo_text)" "repo untouched after the stop"
  assert_file "$WS_STAGE/round-1/journal/manifest"
  rm "$TEST_TMP/repo/b.txt"
  rc=0
  ws_cmd recover || rc=$?
  assert_eq 0 "$rc" "second recover: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  ws_assert_baseline_repo "repo after the second recover"
}

test_workspace_recover_stops_on_taken_path() {
  local rc=0
  ws_retained_round
  ws_publish_with_kill Install.place_file SIGKILL 2
  assert_eq 137 "$WS_PUBLISH_RC" "killed publish"
  assert_eq "README=child a.txt=MISSING b.txt=b " "$(ws_repo_text)" "repo after the kill"
  printf 'user a\n' >"$TEST_TMP/repo/a.txt"
  ws_cmd recover || rc=$?
  assert_eq 9 "$rc" "recover refused"
  ws_has "ERROR: recover stopped at a.txt: the repo path is in use. It changed nothing more."
  ws_has "  README (the published copy is still in the repo)"
  assert_eq "README=child a.txt=user a b.txt=b " "$(ws_repo_text)" "repo untouched"
  assert_eq a "$(cat "$WS_STAGE/round-1/journal/3")" "original kept in the journal"
}

test_workspace_recover_refuses_journal_without_manifest() {
  local rc=0
  ws_retained_round
  mkdir "$WS_STAGE/round-1/journal"
  printf 'lost\n' >"$WS_STAGE/round-1/journal/1"
  ws_cmd recover || rc=$?
  assert_eq 9 "$rc" "recover refused"
  ws_has "ERROR: $WS_STAGE/round-1/journal has no manifest. An older impl made it, so impl cannot tell where its files belong."
  ws_has "  $WS_STAGE/round-1/journal/1"
  assert_eq lost "$(cat "$WS_STAGE/round-1/journal/1")" "journal kept"
  rc=0
  ws_cmd publish || rc=$?
  assert_eq 9 "$rc" "publish refused"
  ws_has "Run impl workspace $WS_ID recover first. It puts the user's files back."
}

test_workspace_recover_after_finished_publish() {
  local rc=0
  ws_retained_round
  ws_publish_with_kill Install.cleanup SIGKILL 1
  assert_eq 137 "$WS_PUBLISH_RC" "killed publish"
  assert_eq published "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  "$IMPL" status "$WS_ID" --json >"$TEST_TMP/status.json"
  assert_eq "impl workspace $WS_ID recover" "$(jq -r '.stages[0].next_action' "$TEST_TMP/status.json")" "status next"
  assert_eq true "$(jq -r '.stages[0].stage_patch_incomplete' "$TEST_TMP/status.json")" "pending history can be incomplete"
  "$IMPL" changes "$WS_ID" > "$TEST_TMP/changes"
  grep -qF 'published stage records may be incomplete' "$TEST_TMP/changes" || fail 'changes needs a pending history warning'
  ws_cmd show || fail "show failed"
  ws_has "stage $WS_ID: no kept workspace"
  ws_has "  impl workspace $WS_ID recover"
  ws_cmd recover || rc=$?
  assert_eq 0 "$rc" "recover exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  ws_has "round 1 was already published; removed what its publish left behind"
  assert_eq "README=child a.txt=A2 b.txt=B2 new=present" "$(ws_repo_text)" "publish kept"
  cmp "$WS_STAGE/round-1/changes.patch" "$WS_STAGE/changes.patch" || fail 'stage patch not recovered'
  cmp "$WS_STAGE/round-1/changes.txt" "$WS_STAGE/changes.txt" || fail 'stage paths not recovered'
  jq -e '.final_status == "ok" and .disposition == "published" and .resolved == "workspace publish"' \
    "$WS_STAGE/summary.json" >/dev/null || fail 'stage summary not recovered'
  jq -e '.disposition == "published" and .resolved == "workspace publish"' \
    "$WS_STAGE/round-1/summary.json" >/dev/null || fail 'round summary not recovered'
  assert_no_file "$WS_STAGE/round-1/journal"
}

test_workspace_recover_retries_partial_publish_records() {
  local rc=0
  ws_retained_round
  ws_publish_with_kill rw.put:changes.txt SIGKILL 1
  assert_eq 137 "$WS_PUBLISH_RC" "killed after stage patch write"
  assert_eq published "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  cmp "$WS_STAGE/round-1/changes.patch" "$WS_STAGE/changes.patch" || fail 'fixture should have installed the patch'
  [ ! -s "$WS_STAGE/changes.txt" ] || fail 'fixture should not have replaced the stage paths'
  mv "$WS_STAGE/summary.json" "$TEST_TMP/stage-summary.json"
  mkdir "$WS_STAGE/summary.json"
  ws_cmd recover || rc=$?
  assert_eq 9 "$rc" "failed stage summary is recoverable"
  assert_file "$WS_STAGE/round-1/journal/stage-projection/applied"
  cmp "$WS_STAGE/round-1/changes.txt" "$WS_STAGE/changes.txt" || fail 'recover should have installed the paths'
  "$IMPL" status "$WS_ID" --json > "$TEST_TMP/status.json"
  assert_eq true "$(jq -r '.stages[0].unfinished_publish' "$TEST_TMP/status.json")" "journal remains observable"
  printf 'Continue\n' > "$TEST_TMP/feedback.md"
  rc=0
  fb_resume "$WS_ID" --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "resume refused while stage summary is pending"
  touch -t 200001010000 "$WS_STAGE"
  "$IMPL" prune --older-than 1d --repo "$TEST_TMP/repo" > "$TEST_TMP/prune.out"
  grep -qF "kept: $WS_ID (unfinished publish)" "$TEST_TMP/prune.out" || fail 'prune should retain pending records'
  rmdir "$WS_STAGE/summary.json"
  mv "$TEST_TMP/stage-summary.json" "$WS_STAGE/summary.json"
  printf 'published then edited\n' > "$TEST_TMP/repo/a.txt"
  ws_cmd recover || fail "retry: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_eq 'published then edited' "$(cat "$TEST_TMP/repo/a.txt")" "recovery leaves new user edits alone"
  cmp "$WS_STAGE/round-1/changes.patch" "$WS_STAGE/changes.patch" || fail 'records must preserve exact published contents'
  assert_no_file "$WS_STAGE/round-1/journal"
  cp "$WS_STAGE/summary.json" "$TEST_TMP/stage-summary.json"
  ws_cmd recover || fail "repeated recover: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  ws_has "stage $WS_ID round 1: no unfinished publish to recover"
  cmp "$TEST_TMP/stage-summary.json" "$WS_STAGE/summary.json" || fail 'repeated recover mutated summary'
}

test_workspace_recover_first_automatic_publish_keeps_provider_summary() {
  local rc=0 projection
  fb_env
  mkdir "$TEST_TMP/inject"
  cat > "$TEST_TMP/inject/sitecustomize.py" <<'EOF'
import os
import signal
import sys

def kill_before_projecting(frame, event, _):
    if (event == 'call' and frame.f_code.co_name == 'apply_stage_projection'
            and frame.f_code.co_filename.endswith('/lib/round_workspace.py')
            and sys.argv[1] == 'publish' and '--automatic' in sys.argv):
        os.kill(os.getppid(), signal.SIGKILL)
        os.kill(os.getpid(), signal.SIGKILL)

sys.setprofile(kill_before_projecting)
EOF
  STUB_WRITES='a.txt=A' STUB_SESSION='session-fixture' STUB_NOTES='api_equivalent_cost_usd: 0.25' \
    ws_with_python_fault "$TEST_TMP/inject" impl_run --pick stub1:a:low || rc=$?
  assert_eq 137 "$rc" "killed automatic publish"
  ws_set_stage
  assert_eq A "$(cat "$TEST_TMP/repo/a.txt")" "repo publish committed"
  assert_no_file "$WS_STAGE/summary.json"
  assert_no_file "$WS_STAGE/round-1/summary.json"
  projection="$WS_STAGE/round-1/journal/stage-projection"
  assert_file "$projection/round-summary.json"
  cp "$projection/round-summary.json" "$TEST_TMP/round-preview.json"
  ws_cmd recover || fail "recover: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_no_file "$WS_STAGE/round-1/resolved"
  jq -e --slurpfile preview "$TEST_TMP/round-preview.json" \
    '. == ($preview[0] | .disposition = "published" | .resolved = null) and .cost.api_equivalent_cost_usd == 0.25
      and .session == "session-fixture" and .child_exit == 0' "$WS_STAGE/round-1/summary.json" >/dev/null ||
    fail 'round summary must preserve the original provider evidence'
  jq -e '.final_status == "ok" and .disposition == "published" and .resolved == null
    and .sessions[0].api_equivalent_cost_usd == 0.25' "$WS_STAGE/summary.json" >/dev/null ||
    fail 'stage summary must preserve the published round evidence'
  cmp "$WS_STAGE/round-1/changes.patch" "$WS_STAGE/changes.patch" || fail 'stage patch not recovered'
  assert_no_file "$WS_STAGE/round-1/journal"
}

test_workspace_recover_spots_beside_the_file() {
  local rc=0 journal
  ws_retained_round
  journal="$WS_STAGE/round-1/journal"
  mkdir "$journal"
  mv "$TEST_TMP/repo/a.txt" "$TEST_TMP/repo/.ai-impl-tok-1"
  printf 'partial\n' >"$TEST_TMP/repo/.ai-impl-tok-2"
  jq -nc --arg a "$TEST_TMP/repo/.ai-impl-tok-1" --arg b "$TEST_TMP/repo/.ai-impl-tok-2" \
    '{action: "displaced", path: "a.txt", spot: $a}, {action: "temp", path: "b.txt", spot: $b}' >"$journal/manifest"
  ws_cmd recover || rc=$?
  assert_eq 0 "$rc" "recover exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  ws_has "restored: a.txt"
  ws_assert_baseline_repo "beside spots"
  mkdir "$journal"
  jq -nc --arg a "$TEST_TMP/repo/b.txt" '{action: "displaced", path: "a.txt", spot: $a}' >"$journal/manifest"
  rc=0
  ws_cmd recover || rc=$?
  assert_eq 9 "$rc" "bad spot refused"
  ws_has "ERROR: recover stopped at a.txt: the manifest entry is not valid. It changed nothing more."
  ws_assert_baseline_repo "bad spot"
}

test_workspace_state_dir_and_repo_must_not_nest() {
  local rc=0 inner
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_ORCHESTRATOR_STATE_ROOT="$TEST_TMP/repo/.state" impl_run --pick stub:a:low || rc=$?
  assert_eq 2 "$rc" "state inside the repo"
  grep -qF "the state dir $TEST_TMP/repo/.state is inside the repo $TEST_TMP/repo" "$TEST_TMP/err" || fail "run message: $(cat "$TEST_TMP/err")"
  assert_no_file "$TEST_TMP/repo/.state"
  rc=0
  AI_ORCHESTRATOR_STATE_ROOT="$TEST_TMP/repo/.state" "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/check.out" 2>&1 || rc=$?
  assert_eq 2 "$rc" "check exit: $(cat "$TEST_TMP/check.out")"
  grep -qxF "state: the state dir $TEST_TMP/repo/.state is inside the repo $TEST_TMP/repo (set AI_ORCHESTRATOR_STATE_ROOT so neither holds the other)" "$TEST_TMP/check.out" ||
    fail "check line: $(cat "$TEST_TMP/check.out")"
  rc=0
  AI_ORCHESTRATOR_STATE_ROOT="$TEST_TMP" impl_run --pick stub:a:low || rc=$?
  assert_eq 2 "$rc" "repo inside the state dir"
  grep -qF "the repo $TEST_TMP/repo is inside the state dir $TEST_TMP" "$TEST_TMP/err" || fail "nested repo message: $(cat "$TEST_TMP/err")"
  rc=0
  "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/check.out" 2>&1 || rc=$?
  assert_eq 0 "$rc" "check exit: $(cat "$TEST_TMP/check.out")"
  grep -qxF "state: $STATE" "$TEST_TMP/check.out" || fail "check state line: $(cat "$TEST_TMP/check.out")"
  inner="$STATE/inner"
  make_repo "$inner"
  mkdir -p "$STATE/st-nested"
  printf '%s\n' "$inner" >"$STATE/st-nested/repo"
  : >"$STATE/st-nested/isolated"
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  rc=0
  fb_resume st-nested --pick stub:a:low || rc=$?
  assert_eq 2 "$rc" "resume exit: $(cat "$TEST_TMP/err2")"
  grep -qF "the repo $inner is inside the state dir $STATE" "$TEST_TMP/err2" || fail "resume message: $(cat "$TEST_TMP/err2")"
  assert_no_file "$STATE/st-nested/round-1"
  assert_no_file "$inner/.git/ai-impl.lock"
}

ws_failing_seed_run() {
  mkdir -p "$TEST_TMP/pyfix"
  cat >"$TEST_TMP/pyfix/sitecustomize.py" <<'EOF'
import errno
import shutil


def full_disk(*args, **kwargs):
    raise OSError(errno.ENOSPC, 'No space left on device (test fixture)', str(args[0]))


shutil.copyfile = full_disk
EOF
  ws_with_python_fault "$TEST_TMP/pyfix" impl_run --pick stub:a:low
}

test_workspace_seed_failure_records_not_started() {
  local rc=0 sdir r1 id
  impl_env
  make_repo "$TEST_TMP/repo"
  ws_failing_seed_run || rc=$?
  assert_eq 2 "$rc" "seed failure exit"
  sdir=$(only_stage)
  id=${sdir##*/}
  r1="$sdir/round-1"
  grep -qF 'No space left on device (test fixture)' "$TEST_TMP/err" || fail "seed error: $(cat "$TEST_TMP/err")"
  assert_eq "$id" "$(summary_value stage_id "$TEST_TMP/out")" "stage id printed"
  assert_eq workspace_setup_failed "$(summary_value reason "$TEST_TMP/out")" "printed reason"
  assert_eq not_started "$(cat "$r1/outcome")" "round outcome"
  assert_no_file "$sdir/checkout"
  assert_eq failed "$(jq -r .status "$r1/summary.json")" "round status"
  assert_eq workspace_setup_failed "$(jq -r .reason "$r1/summary.json")" "round reason"
  assert_eq null "$(jq -c .started_at "$r1/summary.json")" "round started_at"
  jq -r '.notes[]' "$r1/summary.json" | grep -qF 'ERROR: could not prepare the private workspace: round workspace:' ||
    fail "round notes: $(jq -c .notes "$r1/summary.json")"
  assert_eq failed "$(jq -r .final_status "$sdir/summary.json")" "stage status"
  assert_eq 2 "$(jq -r .exit_code "$sdir/summary.json")" "stage exit"
  assert_eq workspace_setup_failed "$(jq -r .reason "$sdir/summary.json")" "stage reason"
  "$IMPL" status "$id" --json >"$TEST_TMP/status.json"
  case $(jq -r '.stages[0].next_action' "$TEST_TMP/status.json") in
    "impl run "*) ;;
    *) fail "status next: $(jq -r '.stages[0].next_action' "$TEST_TMP/status.json")" ;;
  esac
  jq '.updated_at = "2020-01-01T00:00:00Z"' "$sdir/summary.json" >"$TEST_TMP/old.json"
  mv "$TEST_TMP/old.json" "$sdir/summary.json"
  "$IMPL" prune --older-than 1d --repo "$TEST_TMP/repo" >"$TEST_TMP/prune.out" 2>&1 || fail "prune: $(cat "$TEST_TMP/prune.out")"
  grep -q "^removed: $id " "$TEST_TMP/prune.out" || fail "prune kept it: $(cat "$TEST_TMP/prune.out")"
  assert_no_file "$sdir"
}

test_workspace_prune_removes_leaked_seed_stage() {
  local rc=0 sdir id
  impl_env
  make_repo "$TEST_TMP/repo"
  ws_failing_seed_run || rc=$?
  assert_eq 2 "$rc" "seed failure exit"
  sdir=$(only_stage)
  id=${sdir##*/}
  rm "$sdir/summary.json" "$sdir/round-1/summary.json" "$sdir/round-1/outcome" "$sdir/round-1/exit-code"
  touch -t 202001010000 "$sdir"
  "$IMPL" status "$id" --json >"$TEST_TMP/status.json"
  case $(jq -r '.stages[0].next_action' "$TEST_TMP/status.json") in
    "impl run "*) ;;
    *) fail "status next: $(jq -r '.stages[0].next_action' "$TEST_TMP/status.json")" ;;
  esac
  "$IMPL" prune --older-than 1d --repo "$TEST_TMP/repo" >"$TEST_TMP/prune.out" 2>&1 || fail "prune: $(cat "$TEST_TMP/prune.out")"
  grep -q "^removed: $id " "$TEST_TMP/prune.out" || fail "prune kept it: $(cat "$TEST_TMP/prune.out")"
  assert_no_file "$sdir"
}

ws_seed_with_ditto_error() {
  mkdir -p "$TEST_TMP/bin"
  cat >"$TEST_TMP/bin/ditto" <<EOF
#!/bin/sh
case "\$1" in */a.txt) echo "ditto: \$1: $1" >&2; exit 1 ;; esac
exec /usr/bin/ditto "\$@"
EOF
  chmod +x "$TEST_TMP/bin/ditto"
  cat >"$TEST_TMP/cross_device.py" <<'EOF'
import errno, sys
sys.path.insert(0, sys.argv[1])
import round_workspace as rw
rw.clone = lambda source, dest: errno.EXDEV
sys.argv = ['round_workspace.py', 'seed', *sys.argv[2:]]
rw.main()
EOF
  rm -rf "$TEST_TMP/state"
  mkdir -p "$TEST_TMP/state/st-x/round-1"
  PATH="$TEST_TMP/bin:$PATH" python3 "$TEST_TMP/cross_device.py" "$REPO/lib" "$TEST_TMP/repo" "$TEST_TMP/state/st-x/round-1" \
    >"$TEST_TMP/seed.out" 2>"$TEST_TMP/seed.err"
}

test_workspace_seed_copy_fallback_fails_on_disk_errors() {
  local rc=0
  make_repo "$TEST_TMP/repo"
  printf 'a\n' >"$TEST_TMP/repo/a.txt"
  ws_seed_with_ditto_error 'No space left on device' || rc=$?
  [ "$rc" != 0 ] || fail "seed went on after a ditto disk error: $(cat "$TEST_TMP/seed.out")"
  grep -qF "could not copy $TEST_TMP/repo/a.txt: ditto: $TEST_TMP/repo/a.txt: No space left on device" "$TEST_TMP/seed.err" ||
    fail "seed error: $(cat "$TEST_TMP/seed.err")"
  assert_no_file "$TEST_TMP/state/st-x/checkout"
  rc=0
  ws_seed_with_ditto_error 'Permission denied' || rc=$?
  assert_eq 0 "$rc" "seed with a permission error: $(cat "$TEST_TMP/seed.err")"
  grep -qF "WARNING: not copied into the private workspace (unreadable or special): ditto: $TEST_TMP/repo/a.txt: Permission denied" "$TEST_TMP/seed.out" ||
    fail "no skip warning: $(cat "$TEST_TMP/seed.out")"
  assert_eq init "$(cat "$TEST_TMP/state/st-x/checkout/README")" "other files copied"
}

ws_age_stage() {
  local file="$WS_STAGE/summary.json"
  jq '.updated_at = "2020-01-01T00:00:00Z"' "$file" >"$file.new"
  mv "$file.new" "$file"
}

test_workspace_discard_after_repo_gone() {
  local rc=0
  fb_env
  ws_conflict_run
  rm -rf "$TEST_TMP/repo"
  "$IMPL" status "$WS_ID" >"$TEST_TMP/status.out" 2>&1 || fail "status failed: $(cat "$TEST_TMP/status.out")"
  grep -qxF "next: repo gone: impl workspace $WS_ID discard" "$TEST_TMP/status.out" || fail "status next: $(cat "$TEST_TMP/status.out")"
  ws_cmd discard || rc=$?
  assert_eq 0 "$rc" "discard exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  ws_has "NOTE: repo no longer exists: $TEST_TMP/repo; discarding without the repo lock."
  assert_eq discarded "$(cat "$WS_STAGE/round-1/disposition")" "disposition"
  assert_no_file "$WS_STAGE/checkout"
  assert_eq discarded "$(jq -r .final_status "$WS_STAGE/summary.json")" "stage final_status"
}

test_workspace_repo_gone_publish_show_and_prune() {
  local rc action
  fb_env
  ws_conflict_run
  rm -rf "$TEST_TMP/repo"
  for action in show publish recover; do
    rc=0
    ws_cmd "$action" || rc=$?
    assert_eq 2 "$rc" "$action exit"
    grep -qF "repo no longer exists: $TEST_TMP/repo" "$TEST_TMP/ws.err" || fail "$action message: $(cat "$TEST_TMP/ws.err")"
  done
  assert_file "$WS_STAGE/checkout/README"
  ws_age_stage
  "$IMPL" prune --older-than 1d --all --dry-run >"$TEST_TMP/prune.out" 2>&1 || fail "prune dry run: $(cat "$TEST_TMP/prune.out")"
  grep -qE "^would remove: $WS_ID \(.*, repo no longer exists\)$" "$TEST_TMP/prune.out" || fail "dry run line: $(cat "$TEST_TMP/prune.out")"
  "$IMPL" prune --older-than 1d --all >"$TEST_TMP/prune.out" 2>&1 || fail "prune: $(cat "$TEST_TMP/prune.out")"
  grep -qE "^removed: $WS_ID \(.*, repo no longer exists\)$" "$TEST_TMP/prune.out" || fail "prune line: $(cat "$TEST_TMP/prune.out")"
  assert_no_file "$WS_STAGE"
}

ws_write_owner() {
  local lock="$TEST_TMP/repo/.git/ai-impl.lock"
  mkdir -p "$lock"
  printf 'pid %s\npid_start %s\nhost %s\ncommand %s\nstage %s\nstarted 2026-01-02 03:04:05\n' \
    "$$" "$(TZ=UTC LC_ALL=C ps -o lstart= -p "$$")" "$(lock_host)" "$1" "$2" >"$lock/owner"
  cp "$lock/owner" "$TEST_TMP/owner.before"
}

ws_read_cmds() {
  local rc=0
  ws_cmd show || rc=$?
  assert_eq 0 "$rc" "show exit: $(cat "$TEST_TMP/ws.err")"
  "$IMPL" changes "$WS_ID" >"$TEST_TMP/ch.out" 2>"$TEST_TMP/ch.err" || rc=$?
  assert_eq 0 "$rc" "changes exit: $(cat "$TEST_TMP/ch.err")"
  cmp -s "$TEST_TMP/owner.before" "$TEST_TMP/repo/.git/ai-impl.lock/owner" || fail "owner file changed"
}

test_workspace_show_and_changes_read_while_locked() {
  local note
  fb_env
  ws_conflict_run
  note="NOTE: stage $WS_ID is changing now"
  ws_write_owner run st-20260101T000000-beef
  ws_read_cmds
  grep -qF 'README' "$TEST_TMP/ws.out" || fail "show output: $(cat "$TEST_TMP/ws.out")"
  if grep -qF "$note" "$TEST_TMP/ws.out" "$TEST_TMP/ch.out"; then fail "note for another stage"; fi
  ws_write_owner workspace "$WS_ID"
  ws_read_cmds
  grep -qF "$note" "$TEST_TMP/ws.out" || fail "show note: $(cat "$TEST_TMP/ws.out")"
  grep -qF "$note" "$TEST_TMP/ch.out" || fail "changes note: $(cat "$TEST_TMP/ch.out")"
}

test_workspace_holds_protected_paths() {
  local rc=0 stage
  fb_env
  STUB_STUB1_WRITES='.CLAUDE/settings.json=hooks;pkg/.claude/x=y;.Codex/config.toml=z;.aws/credentials=k;ok.txt=fine' impl_run --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "exit"
  stage=$(only_stage)
  assert_eq refused "$(cat "$stage/round-1/disposition")" "disposition"
  assert_eq workspace_kept "$(jq -r .reason "$stage/summary.json")" "stage reason"
  grep -qF 'the child changed protected agent config paths, so nothing was published: .CLAUDE/settings.json, .Codex/config.toml, .aws/credentials, pkg/.claude/x.' "$TEST_TMP/out" ||
    fail "held paths not named: $(cat "$TEST_TMP/out")"
  assert_no_file "$TEST_TMP/repo/.CLAUDE"
  assert_no_file "$TEST_TMP/repo/.claude"
  assert_no_file "$TEST_TMP/repo/pkg"
  assert_no_file "$TEST_TMP/repo/.aws"
  assert_no_file "$TEST_TMP/repo/ok.txt"
  assert_eq hooks "$(cat "$stage/checkout/.CLAUDE/settings.json")" "kept in the checkout"
  rc=0
  "$IMPL" workspace "$(basename "$stage")" publish >"$TEST_TMP/ws.out" 2>"$TEST_TMP/ws.err" || rc=$?
  assert_eq 9 "$rc" "manual publish is refused too"
  assert_no_file "$TEST_TMP/repo/.CLAUDE"
  assert_no_file "$TEST_TMP/repo/ok.txt"
  rc=0
  "$IMPL" workspace "$(basename "$stage")" discard >"$TEST_TMP/ws.out" 2>"$TEST_TMP/ws.err" || rc=$?
  assert_eq 0 "$rc" "discard exit: $(cat "$TEST_TMP/ws.out" "$TEST_TMP/ws.err")"
  assert_eq discarded "$(cat "$stage/round-1/disposition")" "discarded"
}

test_workspace_holds_protected_config_files() {
  local rc=0 stage
  fb_env
  STUB_STUB1_WRITES='.mcp.json=servers;pkg/opencode.json=a;opencode.jsonc=b;.cursor/rules/x.mdc=c;ok.txt=fine' impl_run --pick stub1:a:low || rc=$?
  assert_eq 9 "$rc" "exit"
  stage=$(only_stage)
  assert_eq refused "$(cat "$stage/round-1/disposition")" "disposition"
  grep -qF 'the child changed protected agent config paths, so nothing was published: .cursor/rules/x.mdc, .mcp.json, opencode.jsonc, pkg/opencode.json.' "$TEST_TMP/out" ||
    fail "held paths not named: $(cat "$TEST_TMP/out")"
  assert_no_file "$TEST_TMP/repo/.mcp.json"
  assert_no_file "$TEST_TMP/repo/pkg"
  assert_no_file "$TEST_TMP/repo/opencode.jsonc"
  assert_no_file "$TEST_TMP/repo/.cursor"
  assert_no_file "$TEST_TMP/repo/ok.txt"
}

test_workspace_publishes_lookalike_names() {
  local rc=0
  fb_env
  STUB_STUB1_WRITES='src/claude/x=1;docs/.claudex=2;my.aws=3' impl_run --pick stub1:a:low || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  assert_eq 1 "$(cat "$TEST_TMP/repo/src/claude/x")" "src/claude"
  assert_eq 2 "$(cat "$TEST_TMP/repo/docs/.claudex")" ".claudex"
  assert_eq 3 "$(cat "$TEST_TMP/repo/my.aws")" "my.aws"
}
