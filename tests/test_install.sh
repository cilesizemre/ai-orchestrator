#!/bin/bash

stub_npm() {
  local log="${1:-}"
  mkdir -p "$TEST_TMP/stub-bin"
  if [ -n "$log" ]; then
    export STUB_NPM_LOG="$log"
    cat <<'EOF' >"$TEST_TMP/stub-bin/npm"
#!/bin/bash
printf '%s\n' "$*" >>"$STUB_NPM_LOG"
EOF
  else
    cat <<'EOF' >"$TEST_TMP/stub-bin/npm"
#!/bin/bash
exit 0
EOF
  fi
  chmod +x "$TEST_TMP/stub-bin/npm"
}

run_install() {
  stub_npm
  PATH="$TEST_TMP/stub-bin:$PATH" "$REPO/install.sh"
}

expect_links() {
  assert_no_file "$HOME/.claude/skills/ai-impl"
  assert_link "$HOME/.gemini/config/skills/ai-impl" "$REPO/skill/ai-impl"
  assert_link "$HOME/.agents/skills/ai-impl" "$REPO/skill/ai-impl"
  assert_link "$HOME/.local/bin/impl" "$REPO/bin/impl"
  assert_link "$HOME/.local/bin/ai" "$REPO/bin/ai"
  assert_no_file "$HOME/.local/bin/ai-ui"
  assert_link "$HOME/.local/bin/ai-orchestrator" "$REPO/bin/ai-orchestrator"
}

test_install_creates_links() {
  local rc=0
  run_install || rc=$?
  assert_eq 0 "$rc" "install exit"
  expect_links
  assert_file "$HOME/.agents/skills/ai-impl/SKILL.md"
  [ -x "$HOME/.local/bin/impl" ] || fail "impl link is not executable"
  [ -x "$HOME/.local/bin/ai" ] || fail "ai link is not executable"
  [ -x "$HOME/.local/bin/ai-orchestrator" ] || fail "ai-orchestrator link is not executable"
}

test_install_removes_old_ai_ui_link() {
  local rc=0
  mkdir -p "$HOME/.local/bin"
  ln -s "$REPO/ui/bin/ai-ui" "$HOME/.local/bin/ai-ui"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 0 "$rc" "install exit"
  assert_eq "" "$(cat "$TEST_TMP/install.err")" "no stderr"
  assert_no_file "$HOME/.local/bin/ai-ui"
  assert_link "$HOME/.local/bin/ai-orchestrator" "$REPO/bin/ai-orchestrator"
}

test_install_leaves_foreign_ai_ui_alone() {
  local rc=0 ui="$HOME/.local/bin/ai-ui" foreign="$TEST_TMP/foreign-ai-ui"
  mkdir -p "$HOME/.local/bin"
  echo "custom tool" >"$ui"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 0 "$rc" "install exit with foreign file"
  assert_eq "" "$(cat "$TEST_TMP/install.err")" "no stderr for foreign file"
  [ ! -L "$ui" ] || fail "foreign ai-ui file turned into a link"
  assert_eq "custom tool" "$(cat "$ui")" "foreign ai-ui file changed"
  assert_link "$HOME/.local/bin/ai-orchestrator" "$REPO/bin/ai-orchestrator"

  rm -f "$ui"
  echo "other" >"$foreign"
  ln -s "$foreign" "$ui"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 0 "$rc" "install exit with foreign link"
  assert_eq "" "$(cat "$TEST_TMP/install.err")" "no stderr for foreign link"
  assert_link "$ui" "$foreign"
}

test_install_is_idempotent() {
  local rc=0 first second
  run_install
  first="$(ls -li "$HOME/.gemini/config/skills" "$HOME/.agents/skills" "$HOME/.local/bin")"
  run_install || rc=$?
  second="$(ls -li "$HOME/.gemini/config/skills" "$HOME/.agents/skills" "$HOME/.local/bin")"
  assert_eq 0 "$rc" "second install exit"
  assert_eq "$first" "$second" "links changed"
  expect_links
}

test_install_skips_real_file() {
  local rc=0 ai="$HOME/.local/bin/ai"
  mkdir -p "$(dirname "$ai")"
  echo "my ai" >"$ai"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 1 "$rc" "install exit"
  assert_eq "my ai" "$(cat "$ai")" "real file content"
  [ ! -L "$ai" ] || fail "real file was replaced by a link"
  assert_eq "install: skip $ai (real file exists)" "$(cat "$TEST_TMP/install.err")" "skip message"
  assert_no_file "$HOME/.claude/skills/ai-impl"
  assert_link "$HOME/.gemini/config/skills/ai-impl" "$REPO/skill/ai-impl"
  assert_link "$HOME/.local/bin/impl" "$REPO/bin/impl"
  assert_link "$HOME/.local/bin/ai-orchestrator" "$REPO/bin/ai-orchestrator"
}

test_install_preserves_existing_claude_rules_links() {
  local rc=0 rules="$HOME/.config/claude-impl/implementer-rules.md" mine="$TEST_TMP/my-rules.md"
  mkdir -p "$(dirname "$rules")"
  ln -s "$REPO/config/implementer-rules.md" "$rules"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 0 "$rc" "install exit"
  assert_eq "" "$(cat "$TEST_TMP/install.err")" "no stderr"
  assert_link "$rules" "$REPO/config/implementer-rules.md"
  expect_links

  rm "$rules"
  echo "mine" >"$mine"
  ln -s "$mine" "$rules"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 0 "$rc" "install exit with a foreign rules link"
  assert_eq "" "$(cat "$TEST_TMP/install.err")" "no stderr with a foreign rules link"
  assert_link "$rules" "$mine"
}

test_install_skips_foreign_link() {
  local rc=0 ai="$HOME/.local/bin/ai" impl="$HOME/.local/bin/impl" other="$TEST_TMP/other-checkout"
  local orch="$HOME/.local/bin/ai-orchestrator" gone="$TEST_TMP/gone/othertool/bin/ai-orchestrator"
  mkdir -p "$HOME/.local/bin" "$other/bin"
  touch "$other/bin/impl"
  ln -s /elsewhere/ai "$ai"
  ln -s "$other/bin/impl" "$impl"
  ln -s "$gone" "$orch"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 1 "$rc" "install exit"
  assert_link "$ai" /elsewhere/ai
  assert_link "$impl" "$other/bin/impl"
  assert_link "$orch" "$gone"
  assert_eq "install: skip $impl (links to $other/bin/impl)
install: skip $ai (links to /elsewhere/ai)
install: skip $orch (links to $gone)" "$(cat "$TEST_TMP/install.err")" "skip lines"
  assert_no_file "$HOME/.claude/skills/ai-impl"
}

test_install_relinks_missing_checkout() {
  local rc=0 impl="$HOME/.local/bin/impl" old="$TEST_TMP/moved/ai-orchestrator/bin/impl"
  mkdir -p "$HOME/.local/bin"
  ln -s "$old" "$impl"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 0 "$rc" "install exit"
  assert_eq "install: warning: $impl pointed into a missing checkout ($old); relinked it to $REPO/bin/impl" "$(cat "$TEST_TMP/install.err")" "warning"
  expect_links
}

test_install_replaces_own_older_link() {
  local rc=0 ai="$HOME/.local/bin/ai"
  mkdir -p "$HOME/.local/bin"
  ln -s "$REPO/bin/impl" "$ai"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 0 "$rc" "install exit"
  assert_eq "" "$(cat "$TEST_TMP/install.err")" "no stderr"
  expect_links
}

home_files() { (cd "$TEST_TMP" && find . -path ./out -prune -o -path ./err -prune -o -print | sort); }

test_install_preflight_reports_every_problem() {
  local rc=0 before
  mkdir -p "$HOME/.local"
  echo "not a dir" >"$HOME/.local/bin"
  echo "not a dir" >"$HOME/.gemini"
  stub_npm
  before=$(home_files)
  PATH="$TEST_TMP/stub-bin:$PATH" "$REPO/install.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "install exit"
  assert_eq "install: $HOME/.gemini is not a directory
install: $HOME/.local/bin is not a directory
install: fix the problems above and run it again; nothing was written" "$(cat "$TEST_TMP/err")" "problems"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout"
  assert_eq "$before" "$(home_files)" "files created"
}

test_install_preflight_refuses_non_file_copy() {
  local rc=0 before
  mkdir -p "$HOME/.gemini/config/hooks.json"
  stub_npm
  before=$(home_files)
  PATH="$TEST_TMP/stub-bin:$PATH" "$REPO/install.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "install exit"
  assert_eq "install: $HOME/.gemini/config/hooks.json is not a regular file" "$(head -n 1 "$TEST_TMP/err")" "problem"
  assert_eq "$before" "$(home_files)" "files created"
}

test_install_preflight_refuses_read_only_dir() {
  local rc=0 before
  mkdir -p "$HOME/.local/bin"
  chmod 555 "$HOME/.local/bin"
  stub_npm
  before=$(home_files)
  PATH="$TEST_TMP/stub-bin:$PATH" "$REPO/install.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  chmod 755 "$HOME/.local/bin"
  assert_eq 2 "$rc" "install exit"
  assert_eq "install: cannot write to $HOME/.local/bin" "$(head -n 1 "$TEST_TMP/err")" "problem"
  assert_eq "$before" "$(home_files)" "files created"
}

home_snapshot() { (cd "$HOME" && find . ! -type d | sort); }

test_uninstall_restores_home() {
  local rc=0 before
  before=$(home_snapshot)
  run_install
  [ -n "$(home_snapshot)" ] || fail "install wrote nothing"
  "$REPO/install.sh" --uninstall >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "uninstall exit"
  assert_eq "" "$(cat "$TEST_TMP/err")" "no stderr"
  grep -qxF "uninstall: removed $HOME/.local/bin/impl" "$TEST_TMP/out" || fail "no removed line: $(cat "$TEST_TMP/out")"
  assert_eq "$before" "$(home_snapshot)" "files left"
  assert_no_file "$(agy_share)"
  assert_no_file "$HOME/.local/share/ai-impl"
}

test_uninstall_keeps_edited_and_foreign() {
  local rc=0 guard hooks ai="$HOME/.local/bin/ai"
  run_install
  guard="$(agy_share)/child-guard.sh"
  hooks=$(agy_hooks_file)
  printf 'exit 1
' >"$guard"
  jq -c '."ai-impl-role" = {} | . + {"my-hook": {}}' "$hooks" >"$TEST_TMP/hooks.json"
  cp "$TEST_TMP/hooks.json" "$hooks"
  rm "$ai"
  ln -s /elsewhere/ai "$ai"
  "$REPO/install.sh" --uninstall >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 1 "$rc" "uninstall exit"
  assert_eq "exit 1" "$(cat "$guard")" "edited copy"
  assert_link "$ai" /elsewhere/ai
  assert_eq "$(cat "$TEST_TMP/hooks.json")" "$(cat "$hooks")" "hooks.json"
  assert_eq "uninstall: keep $ai (links to /elsewhere/ai)
uninstall: keep $guard (edited or not installed by this script)
uninstall: keep $hooks (edited or not installed by this script)
uninstall: remove these keys from it by hand: ai-impl-child-guard, ai-impl-coordinator-guard, ai-impl-role" "$(cat "$TEST_TMP/err")" "keep lines"
  assert_no_file "$HOME/.local/bin/impl"
  assert_no_file "$(agy_share)/role-hook.sh"
  assert_no_file "$(agy_share)/manifest"
}

test_uninstall_app_needs_flag() {
  local rc=0 app="$HOME/Applications/ai-orchestrator.app"
  mkdir -p "$app/Contents/MacOS"
  "$REPO/install.sh" --uninstall >/dev/null 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "uninstall exit"
  [ -d "$app" ] || fail "app removed without --app"
  "$REPO/install.sh" --uninstall --app >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "uninstall --app exit"
  assert_no_file "$app"
  assert_eq "uninstall: removed $app" "$(cat "$TEST_TMP/out")" "removed line"
}

test_install_rejects_bad_options() {
  local rc=0
  "$REPO/install.sh" --app --no-app >/dev/null 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "conflict exit"
  assert_eq "install: --app and --no-app cannot be used together" "$(head -n 1 "$TEST_TMP/err")" "conflict message"
  rc=0
  "$REPO/install.sh" --bogus >/dev/null 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "unknown exit"
  assert_eq "install: unknown option: --bogus" "$(head -n 1 "$TEST_TMP/err")" "unknown message"
  assert_eq "" "$(home_snapshot)" "files written"
}

agy_hooks_file() { printf '%s\n' "$HOME/.gemini/config/hooks.json"; }

agy_share() { printf '%s\n' "$HOME/.local/share/ai-impl/agy"; }

expect_agy_copies() {
  local f share
  share=$(agy_share)
  for f in child-guard.sh coordinator-guard.sh role-hook.sh; do
    assert_file "$share/$f"
    [ ! -L "$share/$f" ] || fail "$f is a link"
    assert_eq 755 "$(python3 -c 'import os, stat, sys; print(format(stat.S_IMODE(os.stat(sys.argv[1]).st_mode), "o"))' "$share/$f")" "$f mode"
  done
  cmp -s "$REPO/agy/child-guard.sh" "$share/child-guard.sh" || fail "child guard copy differs"
  cmp -s "$REPO/agy/coordinator-guard.sh" "$share/coordinator-guard.sh" || fail "coordinator guard copy differs"
  grep -qF "IMPL='$REPO/bin/impl'" "$share/role-hook.sh" || fail "impl path not baked in: $(cat "$share/role-hook.sh")"
  if grep -q '@[A-Z_]*@' "$share/role-hook.sh"; then fail "placeholder left in role-hook.sh"; fi
}

test_install_copies_agy_scripts() {
  local rc=0 hooks first
  hooks=$(agy_hooks_file)
  run_install || rc=$?
  assert_eq 0 "$rc" "install exit"
  expect_agy_copies
  first=$(cat "$hooks")
  chmod 600 "$(agy_share)/role-hook.sh"
  run_install || rc=$?
  assert_eq 0 "$rc" "second install exit"
  expect_agy_copies
  assert_eq "$first" "$(cat "$hooks")" "hooks.json changed"
}

test_install_agy_script_upgrade_and_conflict() {
  local rc=0 guard
  guard="$(agy_share)/child-guard.sh"
  run_install
  printf '#!/bin/bash\nold\n' >"$guard"
  chmod 755 "$guard"
  sed -i.bak "s|^\(child-guard.sh\) .*|\1 $(shasum -a 256 <"$guard" | cut -d' ' -f1)|" "$(agy_share)/manifest"
  run_install || rc=$?
  assert_eq 0 "$rc" "upgrade of unedited copy exit"
  expect_agy_copies

  printf 'exit 1\n' >"$guard"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 1 "$rc" "conflict exit"
  assert_eq "exit 1" "$(cat "$guard")" "edited copy overwritten"
  grep -qF "install: skip $guard" "$TEST_TMP/install.err" || fail "no conflict message: $(cat "$TEST_TMP/install.err")"
  cmp -s "$REPO/agy/coordinator-guard.sh" "$(agy_share)/coordinator-guard.sh" || fail "other scripts not installed"
}

role_hook() {
  printf '{"hookEventName":"SessionStart"}\n' | "$1"
}

test_role_hook() {
  local out rc=0 hook
  run_install
  hook="$(agy_share)/role-hook.sh"
  out=$(env -u AI_COORDINATOR "$hook" </dev/null) || rc=$?
  assert_eq 0 "$rc" "exit without env"
  assert_eq "" "$out" "output without env"
  out=$(AI_COORDINATOR=agy AI_COORDINATOR_MODEL=gemini-4-neon-xhigh AI_IMPL_CHAIN=codex role_hook "$hook") || rc=$?
  assert_eq 0 "$rc" "exit for agy"
  assert_eq 1 "$(jq '.injectSteps | length' <<<"$out")" "inject steps"
}

test_role_hook_fails_quietly() {
  local out rc=0 hook="$TEST_TMP/role-hook.sh" impl
  for impl in "$TEST_TMP/missing/impl" "$TEST_TMP/broken-impl"; do
    printf '#!/bin/sh\necho partial\necho oops >&2\nexit 3\n' >"$TEST_TMP/broken-impl"
    chmod +x "$TEST_TMP/broken-impl"
    sed "s|@IMPL_BIN@|$impl|" "$REPO/agy/role-hook.sh" >"$hook"
    chmod +x "$hook"
    out=$(AI_COORDINATOR=agy role_hook "$hook" 2>&1) || rc=$?
    assert_eq 0 "$rc" "exit for $impl"
    assert_eq "" "$out" "output for $impl"
  done
}

test_install_writes_agy_hooks() {
  local rc=0 hooks
  hooks=$(agy_hooks_file)
  run_install || rc=$?
  assert_eq 0 "$rc" "install exit"
  assert_file "$hooks"
  [ ! -L "$hooks" ] || fail "hooks.json is a link"
  assert_eq '["ai-impl-child-guard","ai-impl-coordinator-guard","ai-impl-role"]' "$(jq -c keys "$hooks")" "keys"
  assert_eq "*" "$(jq -r '."ai-impl-child-guard".PreToolUse[0].matcher' "$hooks")" "matcher"
  assert_eq "$(agy_share)/child-guard.sh" "$(jq -r '."ai-impl-child-guard".PreToolUse[0].hooks[0].command' "$hooks")" "command"
  assert_eq "*" "$(jq -r '."ai-impl-coordinator-guard".PreToolUse[0].matcher' "$hooks")" "coordinator guard matcher"
  assert_eq "$(agy_share)/coordinator-guard.sh" "$(jq -r '."ai-impl-coordinator-guard".PreToolUse[0].hooks[0].command' "$hooks")" "coordinator guard command"
  assert_eq "$(agy_share)/role-hook.sh" "$(jq -r '."ai-impl-role".SessionStart[0].command' "$hooks")" "role command"
  if grep -qF "$REPO" "$hooks"; then fail "hooks.json points into the repo"; fi
  assert_eq 1 "$(jq '."ai-impl-role".SessionStart | length' "$hooks")" "role handlers"
  if grep -q '@[A-Z_]*@' "$hooks"; then fail "placeholder left in hooks.json"; fi
}

test_install_agy_hooks_idempotent() {
  local rc=0 hooks first second
  hooks=$(agy_hooks_file)
  run_install
  first=$(ls -li "$hooks"; cat "$hooks")
  sleep 1
  run_install || rc=$?
  second=$(ls -li "$hooks"; cat "$hooks")
  assert_eq 0 "$rc" "second install exit"
  assert_eq "$first" "$second" "hooks.json changed"
}

test_install_agy_hooks_replaces_own_unedited_file() {
  local rc=0 hooks
  hooks=$(agy_hooks_file)
  run_install
  jq -c '. + {"ai-impl-old": {}}' "$hooks" >"$TEST_TMP/old.json"
  cp "$TEST_TMP/old.json" "$hooks"
  sed -i.bak "s|^\(hooks.json\) .*|\1 $(shasum -a 256 <"$hooks" | cut -d' ' -f1)|" "$(agy_share)/manifest"
  run_install || rc=$?
  assert_eq 0 "$rc" "install exit"
  assert_eq '["ai-impl-child-guard","ai-impl-coordinator-guard","ai-impl-role"]' "$(jq -c keys "$hooks")" "keys"
}

test_install_agy_hooks_keeps_unrecorded_file() {
  local rc=0 hooks
  hooks=$(agy_hooks_file)
  mkdir -p "$(dirname "$hooks")"
  printf '{"ai-impl-old": {}}\n' >"$hooks"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 1 "$rc" "install exit"
  assert_eq '{"ai-impl-old": {}}' "$(cat "$hooks")" "unrecorded hooks.json changed"
  grep -qF "install: skip $hooks" "$TEST_TMP/install.err" || fail "no conflict message"
}

test_install_agy_hooks_refuses_foreign_keys() {
  local rc=0 hooks before
  hooks=$(agy_hooks_file)
  mkdir -p "$(dirname "$hooks")"
  printf '{"ai-impl-child-guard": {}, "my-hook": {"PreToolUse": []}}\n' >"$hooks"
  before=$(cat "$hooks")
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 1 "$rc" "install exit"
  assert_eq "$before" "$(cat "$hooks")" "foreign hooks.json changed"
  grep -qF "install: skip $hooks" "$TEST_TMP/install.err" || fail "no conflict message: $(cat "$TEST_TMP/install.err")"
  expect_links
}

test_install_and_uninstall_merges_with_foreign_agy_hooks() {
  local rc=0 hooks old_hash
  hooks=$(agy_hooks_file)
  mkdir -p "$(dirname "$hooks")"
  printf '{"my-hook":{"PreToolUse":[{"matcher":"x"}]}}\n' >"$hooks"

  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 0 "$rc" "merge install exit: $(cat "$TEST_TMP/install.err")"
  assert_eq '["ai-impl-child-guard","ai-impl-coordinator-guard","ai-impl-role","my-hook"]' "$(jq -c 'keys | sort' "$hooks")" "merged keys"
  assert_eq '[{"matcher":"x"}]' "$(jq -c '."my-hook".PreToolUse' "$hooks")" "foreign hook preserved"

  jq -c '."my-hook" = {"PreToolUse": [{"matcher": "y"}]} | ."ai-impl-old" = {}' "$hooks" >"$TEST_TMP/old.json"
  cp "$TEST_TMP/old.json" "$hooks"
  old_hash=$(jq -S -c 'with_entries(select(.key | startswith("ai-impl-")))' "$hooks" | shasum -a 256 | cut -d' ' -f1)
  sed -i.bak "s|^\(hooks.json\) .*|\1 $old_hash|" "$(agy_share)/manifest"
  run_install 2>"$TEST_TMP/install.err" || rc=$?
  assert_eq 0 "$rc" "upgrade merge exit: $(cat "$TEST_TMP/install.err")"
  assert_eq '["ai-impl-child-guard","ai-impl-coordinator-guard","ai-impl-role","my-hook"]' "$(jq -c 'keys | sort' "$hooks")" "upgraded merged keys"
  assert_eq '[{"matcher":"y"}]' "$(jq -c '."my-hook".PreToolUse' "$hooks")" "edited foreign hook preserved"

  "$REPO/install.sh" --uninstall >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "uninstall exit: $(cat "$TEST_TMP/err")"
  assert_eq '{"my-hook":{"PreToolUse":[{"matcher":"y"}]}}' "$(jq -c . "$hooks")" "foreign hook kept after uninstall"
  grep -qxF "uninstall: removed ai-impl hooks from $hooks" "$TEST_TMP/out" || fail "missing partial uninstall message: $(cat "$TEST_TMP/out")"
}

test_install_agy_hooks_refuses_invalid_json() {
  local rc=0 hooks
  hooks=$(agy_hooks_file)
  mkdir -p "$(dirname "$hooks")"
  printf 'not json\n' >"$hooks"
  run_install 2>/dev/null || rc=$?
  assert_eq 1 "$rc" "install exit"
  assert_eq "not json" "$(cat "$hooks")" "invalid hooks.json changed"
}

make_fake_repo_for_install() {
  local fake_repo="$1"
  mkdir -p "$fake_repo/app"
  cp "$REPO/install.sh" "$fake_repo/install.sh"
  chmod +x "$fake_repo/install.sh"
  ln -s "$REPO/agy" "$fake_repo/agy"
}

test_install_runs_desktop_app_when_node_modules_exists() {
  local rc=0 fake_repo="$TEST_TMP/repo" npm_log="$TEST_TMP/npm.log" expected
  make_fake_repo_for_install "$fake_repo"
  mkdir -p "$fake_repo/app/node_modules"
  stub_npm "$npm_log"

  PATH="$TEST_TMP/stub-bin:$PATH" "$fake_repo/install.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "install exit with node_modules"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no skip line when node_modules exists"
  assert_eq "" "$(cat "$TEST_TMP/err")" "no stderr with node_modules"
  expected=$(printf -- '--prefix %s/app run package\n--prefix %s/app run install-app' "$fake_repo" "$fake_repo")
  assert_eq "$expected" "$(cat "$npm_log")" "npm calls"
}

test_install_skips_desktop_app_without_node_modules() {
  local rc=0 fake_repo="$TEST_TMP/repo" npm_log="$TEST_TMP/npm.log"
  make_fake_repo_for_install "$fake_repo"
  stub_npm "$npm_log"

  PATH="$TEST_TMP/stub-bin:$PATH" "$fake_repo/install.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "install exit without node_modules"
  assert_eq "install: skipped the desktop app (run npm --prefix app ci first)" "$(cat "$TEST_TMP/out")" "skip message"
  assert_eq "" "$(cat "$TEST_TMP/err")" "no stderr without node_modules"
  assert_no_file "$npm_log"
}

make_fake_asar() {
  mkdir -p "$1/Contents/Resources"
  python3 - "$1/Contents/Resources/app.asar" "$2" <<'EOF'
import json
import struct
import sys

path, commit = sys.argv[1], sys.argv[2]
other = b"console.log(1)\n"
info = json.dumps({"commit": commit, "builtAt": "2026-01-01T00:00:00Z"}).encode()
files = {"main.js": {"size": len(other), "offset": "0"},
         "build-info.json": {"size": len(info), "offset": str(len(other))}}
header = json.dumps({"files": {"dist": {"files": files}}}).encode()
payload = struct.pack("<I", len(header)) + header + b"\0" * ((4 - len(header) % 4) % 4)
pickle = struct.pack("<I", len(payload)) + payload
with open(path, "wb") as f:
    f.write(struct.pack("<II", 4, len(pickle)) + pickle + other + info)
EOF
}

make_git_repo_for_app() {
  local fake_repo="$1"
  make_repo "$fake_repo"
  make_fake_repo_for_install "$fake_repo"
  mkdir -p "$fake_repo/app/node_modules"
}

test_install_skips_current_desktop_app() {
  local rc=0 fake_repo="$TEST_TMP/repo" npm_log="$TEST_TMP/npm.log" app="$HOME/Applications/ai-orchestrator.app" expected
  make_git_repo_for_app "$fake_repo"
  make_fake_asar "$app" "$(git -C "$fake_repo" rev-parse HEAD)"
  stub_npm "$npm_log"
  PATH="$TEST_TMP/stub-bin:$PATH" "$fake_repo/install.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "install exit"
  assert_eq "install: the desktop app is up to date (use --app to rebuild it)" "$(cat "$TEST_TMP/out")" "up to date line"
  assert_no_file "$npm_log"

  PATH="$TEST_TMP/stub-bin:$PATH" "$fake_repo/install.sh" --app >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "install --app exit"
  expected=$(printf -- '--prefix %s/app run package
--prefix %s/app run install-app' "$fake_repo" "$fake_repo")
  assert_eq "$expected" "$(cat "$npm_log")" "npm calls with --app"

  rm -f "$npm_log"
  make_fake_asar "$app" 0000000000000000000000000000000000000000
  PATH="$TEST_TMP/stub-bin:$PATH" "$fake_repo/install.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "install exit with an old app"
  assert_eq "$expected" "$(cat "$npm_log")" "npm calls for an old app"

  rm -f "$npm_log"
  PATH="$TEST_TMP/stub-bin:$PATH" "$fake_repo/install.sh" --no-app >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "install --no-app exit"
  assert_eq "install: skipped the desktop app (--no-app)" "$(cat "$TEST_TMP/out")" "no-app line"
  assert_no_file "$npm_log"
}

test_install_refuses_running_app() {
  local rc=0 fake_repo="$TEST_TMP/repo" npm_log="$TEST_TMP/npm.log" app="$HOME/Applications/ai-orchestrator.app"
  make_git_repo_for_app "$fake_repo"
  make_fake_asar "$app" 0000000000000000000000000000000000000000
  stub_npm "$npm_log"
  printf '#!/bin/bash
echo "/sbin/launchd"
echo "%s/Contents/MacOS/ai-orchestrator --flag"
' "$app" >"$TEST_TMP/stub-bin/ps"
  chmod +x "$TEST_TMP/stub-bin/ps"
  PATH="$TEST_TMP/stub-bin:$PATH" "$fake_repo/install.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 1 "$rc" "install exit"
  assert_eq "install: skip the desktop app; it is running from $app
install: quit it (Cmd-Q in the app), then run ./install.sh again" "$(cat "$TEST_TMP/err")" "running message"
  assert_no_file "$npm_log"
  assert_link "$HOME/.local/bin/impl" "$fake_repo/bin/impl"
  assert_file "$app/Contents/Resources/app.asar"
}

make_linked_repo_for_install() {
  local fake_repo="$1" entry
  mkdir -p "$fake_repo"
  for entry in "$REPO"/*; do
    case ${entry##*/} in install.sh|app) continue ;; esac
    ln -s "$entry" "$fake_repo/${entry##*/}"
  done
  mkdir -p "$fake_repo/app"
  cp "$REPO/install.sh" "$fake_repo/install.sh"
  chmod +x "$fake_repo/install.sh"
}

test_install_paths_with_spaces_and_quotes() {
  local rc=0 fake_repo="$TEST_TMP/it's my repo" hooks cmd out
  HOME="$TEST_TMP/my home's dir"
  mkdir -p "$HOME"
  export HOME
  make_linked_repo_for_install "$fake_repo"
  stub_npm
  PATH="$TEST_TMP/stub-bin:$PATH" "$fake_repo/install.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "install exit: $(cat "$TEST_TMP/err")"
  assert_link "$HOME/.local/bin/impl" "$fake_repo/bin/impl"
  hooks=$(agy_hooks_file)
  grep -qF "IMPL='$(printf '%s' "$fake_repo" | sed "s/'/'\\\\''/g")/bin/impl'" "$(agy_share)/role-hook.sh" ||
    fail "impl path not quoted in role-hook.sh: $(cat "$(agy_share)/role-hook.sh")"

  cmd=$(jq -r '."ai-impl-child-guard".PreToolUse[0].hooks[0].command' "$hooks")
  [ "$cmd" != "$(agy_share)/child-guard.sh" ] || fail "child guard command not quoted: $cmd"
  out=$(jq -n -c '{toolCall: {id: "t1", name: "invoke_subagent", args: {}}, hookEventName: "PreToolUse"}' |
    AI_IMPL_CHILD=1 bash -c "$cmd") || fail "child guard command failed: $cmd"
  assert_eq deny "$(jq -r .decision <<<"$out")" "child guard ran"

  cmd=$(jq -r '."ai-impl-coordinator-guard".PreToolUse[0].hooks[0].command' "$hooks")
  out=$(printf '%s' '{"toolCall":{"name":"run_command","args":{"CommandLine":"impl check; touch x"}}}' |
    AI_COORDINATOR=agy bash -c "$cmd") || fail "coordinator guard command failed: $cmd"
  assert_eq deny "$(jq -r .decision <<<"$out")" "coordinator guard ran"

  cmd=$(jq -r '."ai-impl-role".SessionStart[0].command' "$hooks")
  out=$(printf '{"hookEventName":"SessionStart"}\n' |
    AI_COORDINATOR=agy AI_COORDINATOR_MODEL=gemini-4-neon-high AI_IMPL_CHAIN=codex bash -c "$cmd") ||
    fail "role hook command failed: $cmd"
  assert_eq 1 "$(jq '.injectSteps | length' <<<"$out")" "role hook found impl"

  rc=0
  PATH="$TEST_TMP/stub-bin:$PATH" "$fake_repo/install.sh" >/dev/null 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "second install exit: $(cat "$TEST_TMP/err")"
}

test_install_refuses_newline_path() {
  local rc=0 before
  HOME="$TEST_TMP/bad"$'\n'"home"
  mkdir -p "$HOME"
  export HOME
  stub_npm
  before=$(cd "$TEST_TMP" && find . | sort)
  PATH="$TEST_TMP/stub-bin:$PATH" "$REPO/install.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "install exit"
  grep -qF "install: cannot use a path with a newline: $(printf '%q' "$HOME")" "$TEST_TMP/err" ||
    fail "message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout"
  assert_eq "$before" "$(cd "$TEST_TMP" && find . -path ./out -prune -o -path ./err -prune -o -print | sort)" "files created"
}
