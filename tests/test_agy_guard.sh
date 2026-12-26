#!/bin/bash

GUARD="$REPO/agy/child-guard.sh"
COORD_GUARD="$REPO/agy/coordinator-guard.sh"

guard_input() {
  jq -n -c --arg n "$1" '{toolCall: {id: "t1", name: $n, args: {}}, hookEventName: "PreToolUse", conversationId: "c1"}'
}

guard_run() {
  local out rc=0
  out=$(guard_input "$1" | env -u AI_IMPL_CHILD ${2:+AI_IMPL_CHILD=$2} "$GUARD") || rc=$?
  [ "$rc" = 0 ] || fail "guard exit $rc for $1"
  printf '%s\n' "$out"
}

test_guard_silent_without_env() {
  local out
  out=$(guard_run invoke_subagent)
  assert_eq "" "$out" "no env, subagent"
  out=$(guard_run run_command 0)
  assert_eq "" "$out" "env 0, run_command"
  out=$(printf 'not json' | env -u AI_IMPL_CHILD "$GUARD")
  assert_eq "" "$out" "no env, garbage input"
}

test_guard_denies_subagent() {
  local out name
  for name in invoke_subagent define_subagent manage_subagents swarm browser_subagent run_workflow schedule send_message call_mcp_tool read_url_content search_web generate_image ask_question; do
    out=$(guard_run "$name" 1)
    assert_eq "deny" "$(jq -r .decision <<<"$out")" "decision for $name"
    assert_eq "impl child: tool $name is not allowed" "$(jq -r .reason <<<"$out")" "reason for $name"
  done
}

test_guard_allows_edit() {
  local out name
  for name in read_file run_command manage_task update_steps view_file list_dir find_by_name grep_search command_status wait finish; do
    out=$(guard_run "$name" 1)
    assert_eq "" "$out" "allowed $name"
  done
}

guard_ws() {
  WS="$TEST_TMP/ws"
  mkdir -p "$WS/src" "$TEST_TMP/outside"
  printf 'x\n' >"$WS/src/a.cs"
}

guard_write() {
  local name=$1 args=$2 cwd=${3:-$WS} rc=0
  OUT=$(jq -n -c --arg n "$name" --argjson a "$args" --arg cwd "$cwd" --arg ws "$WS" \
    '{toolCall: {id: "t1", name: $n, args: $a}, hookEventName: "PreToolUse", cwd: $cwd, workspacePaths: [$ws]}' |
    (cd / && AI_IMPL_CHILD=1 AI_IMPL_PROTECTED="${GUARD_PROTECTED-$REPO/config/protected-paths}" "$GUARD")) || rc=$?
  assert_eq 0 "$rc" "guard exit for $name $args"
}

guard_path_args() { jq -n -c --arg k "$1" --arg p "$2" '{($k): $p, Content: "x"}'; }

test_guard_allows_workspace_writes() {
  local name key path
  guard_ws
  for name in edit_file write_file write_to_file replace_file_content multi_replace_file_content; do
    for key in Path TargetFile AbsolutePath; do
      for path in "$WS/src/a.cs" "$WS/src/new/deeper/b.cs" "src/a.cs" "./README.md" "$WS/.gitignore" "$WS/.github/workflows/ci.yml"; do
        guard_write "$name" "$(guard_path_args "$key" "$path")"
        assert_eq "" "$OUT" "$name $key $path"
      done
    done
  done
  guard_write write_file "$(guard_path_args Path a.cs)" "$WS/src"
  assert_eq "" "$OUT" "relative to cwd"
}

guard_expect_deny() {
  assert_eq deny "$(jq -r .decision <<<"$OUT")" "$1"
}

test_guard_denies_writes_outside_workspace() {
  local path
  guard_ws
  ln -s "$TEST_TMP/outside" "$WS/out-link"
  ln -s "$TEST_TMP/outside/f.txt" "$WS/file-link"
  for path in /etc/hosts "$TEST_TMP/outside/x.txt" ../outside/x.txt "$WS/../outside/x.txt" "src/../../outside/x" \
      "$WS/out-link/x.txt" "$WS/out-link/new/x.txt" "$WS/file-link" "$HOME/x.txt" "$TEST_TMP/ws2/x.txt"; do
    guard_write write_file "$(guard_path_args Path "$path")"
    guard_expect_deny "path [$path]"
  done
  guard_write write_file '{"Content":"x"}'
  guard_expect_deny "no path"
  guard_write write_file '{"Path":["a"]}'
  guard_expect_deny "array path"
  guard_write write_file "$(jq -n -c --arg p "$WS/a"$'\n'"/etc/x" '{Path: $p}')"
  guard_expect_deny "newline path"
  guard_write edit_file "$(jq -n -c --arg a "$WS/src/a.cs" --arg b /etc/hosts '{Path: $a, TargetFile: $b}')"
  guard_expect_deny "second path outside"
  OUT=$(jq -n -c '{toolCall: {name: "write_file", args: {Path: "/tmp/x"}}}' | AI_IMPL_CHILD=1 "$GUARD")
  guard_expect_deny "no workspace"
}

test_guard_denies_protected_dirs() {
  local path
  guard_ws
  for path in .git/config .GIT/config "$WS/.git/hooks/pre-commit" .git .claude/settings.json .Claude/settings.local.json \
      .agents/workflows/x.md .agent/rules.md _agents/x _agent/x .gemini/settings.json .opencode/opencode.json .codex/config.toml sub/.codex/hooks.json \
      src/.git/config sub/.claude/x .aws/credentials .AWS/config .CLAUDE/settings.json pkg/.Codex/config.toml pkg/_Agents/x \
      .mcp.json pkg/.MCP.json opencode.json sub/opencode.jsonc .cursor/rules/x.mdc; do
    guard_write write_file "$(guard_path_args Path "$path")"
    guard_expect_deny "path [$path]"
  done
  case $(jq -r .reason <<<"$OUT") in *"protected paths"*".aws"*) ;; *) fail "reason: $OUT" ;; esac
  for path in src/claude.txt src/aws/x src/.claudex/y src/mcp.json opencode.json.bak; do
    guard_write write_file "$(guard_path_args Path "$path")"
    assert_eq "" "$OUT" "allowed path [$path]"
  done
}

test_guard_write_needs_protected_list() {
  local n=0
  guard_ws
  GUARD_PROTECTED=""
  guard_write write_file "$(guard_path_args Path src/a.cs)"
  guard_expect_deny "no list"
  assert_eq "impl child: cannot read the protected path list" "$(jq -r .reason <<<"$OUT")" "no list reason"
  n=$((n + 1))
  GUARD_PROTECTED="$TEST_TMP/missing-list"
  guard_write write_file "$(guard_path_args Path src/a.cs)"
  guard_expect_deny "missing list"
  n=$((n + 1))
  printf '\n\n' >"$TEST_TMP/empty-list"
  GUARD_PROTECTED="$TEST_TMP/empty-list"
  guard_write write_file "$(guard_path_args Path src/a.cs)"
  guard_expect_deny "empty list"
  n=$((n + 1))
  unset GUARD_PROTECTED
  guard_write write_file "$(guard_path_args Path src/a.cs)"
  assert_eq "" "$OUT" "list restored"
  assert_eq 3 "$n" "denials checked"
}

test_guard_denies_chained_command() {
  local c out
  for c in "git status && touch x" "git status; touch x" "git status | sh" "git log > x" "cat < /etc/hosts" \
      "git log \$(touch x)" "git log \`touch x\`" "git status & touch x" "git status
touch x" "git status"$'\r'"touch x"; do
    out=$(guard_command "$c")
    assert_eq deny "$(jq -r .decision <<<"$out")" "decision for [$c]"
  done
}

test_guard_denies_risky_git() {
  local c out
  for c in "git difftool -y -x touch x" "git difftool" "git -c core.pager=touch log" "git -C /tmp status" \
      "git config core.pager x" "git config --list" "git submodule foreach touch x" "git submodule --quiet foreach touch x" \
      "git --no-pager -c x=y diff" "git --git-dir=/tmp/x status" "git --work-tree /tmp status" "/usr/bin/git -c a=b log" \
      "'git' difftool -x x" "GIT_EXTERNAL_DIFF=touch git diff" "git --config-env=a=b log"; do
    out=$(guard_command "$c")
    assert_eq deny "$(jq -r .decision <<<"$out")" "decision for [$c]"
  done
}

test_guard_allows_git_reads() {
  local c out
  for c in "git log -c" "git diff -c HEAD" "git status --short" "git --no-pager log -5" "git submodule status" \
      "git show HEAD:config/x.json" "git log -- config"; do
    out=$(guard_command "$c")
    assert_eq "" "$out" "output for [$c]"
  done
}

test_guard_denies_garbage() {
  local out
  out=$(printf 'not json' | AI_IMPL_CHILD=1 "$GUARD")
  assert_eq deny "$(jq -r .decision <<<"$out")" "garbage input"
  out=$(guard_input 'x"y' | AI_IMPL_CHILD=1 "$GUARD")
  assert_eq deny "$(jq -r .decision <<<"$out")" "odd name"
}

guard_command() {
  local out rc=0
  out=$(jq -n -c --arg c "$1" '{toolCall: {id: "t1", name: "run_command", args: {CommandLine: $c}}, hookEventName: "PreToolUse"}' |
    AI_IMPL_CHILD=1 "$GUARD") || rc=$?
  [ "$rc" = 0 ] || fail "guard exit $rc for [$1]"
  printf '%s\n' "$out"
}

test_guard_denies_risky_command() {
  local c out
  for c in "git diff --output=.git/x" "git log -1 --format=x '--output=/tmp/x'" "git show HEAD --output /tmp/x" \
      "rg --pre cat init ." "rg --pre=sh x" "rg --pre-glob '*' x" "find . -name x -exec rm {} ;" "ls && find . -delete" \
      "find . -fprint /tmp/x" 'git diff \-\-output=x'; do
    out=$(guard_command "$c")
    assert_eq deny "$(jq -r .decision <<<"$out")" "decision for [$c]"
  done
}

test_guard_allows_plain_command() {
  local c out
  for c in "git status" "git log --oneline -5" "git log --pretty=format:%s" "git diff --stat" "rg -n pattern src" \
      "find . -name '*.cs'" "ls -la" "flutter analyze"; do
    out=$(guard_command "$c")
    assert_eq "" "$out" "output for [$c]"
  done
}

guard_write_settings() {
  local path=${1:-$TEST_TMP/agy-settings.json}
  jq -n '{
    permissions: {
      allow: [
        "command(git status)", "command(git diff)", "command(git log)", "command(git show)",
        "command(ls)", "command(cat)", "command(head)", "command(tail)", "command(wc)",
        "command(rg)", "command(grep)", "command(find)", "command(mkdir)",
        "command(flutter analyze)"
      ],
      deny: [
        "command(git commit)", "command(git add)", "command(git checkout)",
        "command(rm)", "command(mv)", "command(sudo)", "command(security)",
        "command(git -c)", "command(git -C)"
      ]
    }
  }' >"$path"
  printf '%s\n' "$path"
}

guard_command_settings() {
  local cmd=$1 settings=${2:-} out rc=0
  out=$(jq -n -c --arg c "$cmd" '{toolCall: {id: "t1", name: "run_command", args: {CommandLine: $c}}, hookEventName: "PreToolUse"}' |
    AI_IMPL_CHILD=1 AI_IMPL_SETTINGS="$settings" "$GUARD") || rc=$?
  [ "$rc" = 0 ] || fail "guard exit $rc for [$cmd]"
  printf '%s\n' "$out"
}

test_guard_allows_chained_command() {
  local settings c out
  settings=$(guard_write_settings)
  for c in "ls | wc -l" "git status && git diff --stat" "git log --oneline -5; git status" \
      "grep -q foo bar || ls -la" "rg 'foo|bar' src | head -n 5" "rg 'a && b' src | wc -l" \
      "find . -name '*.cs' | wc -l" "git status && flutter analyze lib" "ls && git status | head -n 10" \
      "rg 'foo|bar' src"; do
    out=$(guard_command_settings "$c" "$settings")
    assert_eq "" "$out" "output for [$c]"
  done
}

test_guard_denies_chained_command_with_settings() {
  local settings c out
  settings=$(guard_write_settings)
  for c in "echo x && git commit -am m" "git status && git commit -am m" "ls && touch x" "ls | sh" \
      "ls && rm -rf x" "ls && /bin/rm -rf x" "ls && 'git' commit -am m" "ls && git --no-pager commit -am m" \
      "ls && git -C /tmp status" "ls && find . -delete" "ls && FOO=1 git status" \
      "ls && (git status)" "ls && { git status; }" "ls && " "; ls" "ls ;; wc -l" \
      "ls &&& wc -l" "ls ||| wc -l" "ls |& wc -l" "ls & wc -l" \
      "ls | wc -l > out.txt" "cat < a.txt | wc -l" "ls && git log \$(cat x)" "ls && git log \`cat x\`" \
      "ls && 'wc -l" "ls && git status\\" 'ls && "foo\"' 'ls && "a\\"; rm -rf x'; do
    out=$(guard_command_settings "$c" "$settings")
    assert_eq deny "$(jq -r .decision <<<"$out")" "decision for [$c]"
  done
}

test_guard_chained_requires_valid_settings() {
  local bad out
  out=$(guard_command "ls | wc -l")
  assert_eq deny "$(jq -r .decision <<<"$out")" "unset settings chained"

  out=$(guard_command_settings "ls | wc -l" "$TEST_TMP/missing.json")
  assert_eq deny "$(jq -r .decision <<<"$out")" "missing settings chained"

  bad="$TEST_TMP/bad.json"
  printf 'not json\n' >"$bad"
  out=$(guard_command_settings "ls | wc -l" "$bad")
  assert_eq deny "$(jq -r .decision <<<"$out")" "invalid json settings chained"

  out=$(guard_command_settings "ls" "$TEST_TMP/missing.json")
  assert_eq deny "$(jq -r .decision <<<"$out")" "missing settings single"

  out=$(guard_command_settings "ls" "$bad")
  assert_eq deny "$(jq -r .decision <<<"$out")" "invalid json settings single"
}

test_guard_deny_overrides_allow_in_chain() {
  local settings c out
  settings="$TEST_TMP/override-settings.json"
  jq -n '{
    permissions: {
      allow: ["command(ls)", "command(git)"],
      deny: ["command(git commit)"]
    }
  }' >"$settings"

  out=$(guard_command_settings "ls && git status" "$settings")
  assert_eq "" "$out" "allowed git subcommand"

  for c in "ls && git commit -am m" "ls && git --no-pager commit -am m" "ls && /usr/bin/git commit -am m"; do
    out=$(guard_command_settings "$c" "$settings")
    assert_eq deny "$(jq -r .decision <<<"$out")" "deny override for [$c]"
  done
}

coord_raw() {
  local bin="$TEST_TMP/nojq-bin"
  mkdir -p "$bin"
  ln -sf "$(command -v cat)" "$bin/cat"
  local out rc=0
  out=$(printf '%s' "$1" | env -i PATH="$bin" AI_COORDINATOR=agy /bin/bash "$COORD_GUARD") || rc=$?
  [ "$rc" = 0 ] || fail "coordinator guard exit $rc for [$1]"
  printf '%s\n' "$out"
}

test_coord_guard_denies_without_jq() {
  local c out
  [ ! -e "$TEST_TMP/nojq-bin/jq" ] || fail "jq in the no-jq bin"
  # shellcheck disable=SC2016
  for c in '{"toolCall":{"name":"run_command","args":{"CommandLine":"impl check \u0026\u0026 touch x"}}}' \
      '{"toolCall":{"name":"run_command","args":{"CommandLine":"impl check && touch x"}}}' \
      '{"toolCall":{"name":"run_command","args":{"CommandLine": "impl check; touch x"}}}' \
      '{"toolCall":{"name":"run_command","args":{"CommandLine":"impl check \u003e x"}}}' \
      '{"toolCall":{"name":"run_command","args":{"CommandLine":"impl check\ntouch x"}}}' \
      '{"toolCall":{"name":"run_command","args":{"CommandLine":"/Users/x/.local/bin/impl check | sh"}}}' \
      '{"toolCall":{"name":"run_command","args":{"CommandLine":"impl run \"$(cat p)\""}}}'; do
    out=$(coord_raw "$c")
    assert_eq '{"decision":"deny","reason":"run impl as one plain command, with nothing chained or redirected"}' "$out" "output for [$c]"
  done
  for c in '{"toolCall":{"name":"run_command","args":{"CommandLine":"impl check --repo /tmp/r"}}}' \
      '{"toolCall":{"name":"run_command","args":{"CommandLine":"touch x \u0026\u0026 echo"}}}' \
      '{"toolCall":{"name":"view_file","args":{"AbsolutePath":"/tmp/x"}}}' 'not json'; do
    out=$(coord_raw "$c")
    assert_eq "" "$out" "output for [$c]"
  done
}

test_coord_guard_denies_unparseable_input() {
  local out
  out=$(printf '%s' '{"toolCall":{"name":"run_command","args":{"CommandLine":"impl check; touch x"}' | AI_COORDINATOR=agy "$COORD_GUARD")
  assert_eq deny "$(jq -r .decision <<<"$out")" "truncated JSON"
}

coord_command() {
  local out rc=0
  out=$(jq -n -c --arg c "$1" '{toolCall: {id: "t1", name: "run_command", args: {CommandLine: $c}}, hookEventName: "PreToolUse"}' |
    env -u AI_COORDINATOR ${2:+AI_COORDINATOR=$2} "$COORD_GUARD") || rc=$?
  [ "$rc" = 0 ] || fail "coordinator guard exit $rc for [$1]"
  printf '%s\n' "$out"
}

test_coord_guard_silent_without_env() {
  local out
  out=$(coord_command "impl check && touch x")
  assert_eq "" "$out" "no env"
  out=$(coord_command "impl check && touch x" claude)
  assert_eq "" "$out" "claude coordinator"
  out=$(printf 'not json' | env -u AI_COORDINATOR "$COORD_GUARD")
  assert_eq "" "$out" "no env, garbage input"
  out=$(printf 'not json' | AI_COORDINATOR=agy "$COORD_GUARD")
  assert_eq "" "$out" "garbage input"
}

test_coord_guard_denies_chained_impl() {
  local c out
  for c in "impl --help >/dev/null && touch ~/x && echo hi" "impl check; touch x" "impl check | tee x" \
      "impl check > x" "impl run \$(cat p) --pick agy:flash:low" "impl run \`cat p\`" "impl check || touch x" \
      "impl check < x" "impl check & touch x" "impl&&touch x" "impl check
touch x" "  impl check;touch x" "/Users/example/.local/bin/impl check && touch x" \
      "$REPO/bin/impl check; touch x" "'impl' check && touch x" '"impl" check | sh' "\\impl check > x"; do
    out=$(coord_command "$c" agy)
    assert_eq deny "$(jq -r .decision <<<"$out")" "decision for [$c]"
    assert_eq "run impl as one plain command, with nothing chained or redirected" "$(jq -r .reason <<<"$out")" "reason for [$c]"
  done
}

test_coord_guard_allows_plain_impl() {
  local c out
  for c in "impl check --repo /tmp/r" "impl run /tmp/p.md --pick agy:flash:low --pick opencode:light:low --repo /tmp/r" \
      "impl usage" "/Users/example/.local/bin/impl changes st-1" "impl run '/tmp/my prompt.md' --pick agy:flash:low"; do
    out=$(coord_command "$c" agy)
    assert_eq "" "$out" "output for [$c]"
  done
}

test_coord_guard_ignores_other_commands() {
  local c out
  for c in "touch ~/x && echo hi" "ls | wc -l" "cd /tmp && impl check" "git status; git log" "implx check && touch x" "echo impl && touch x"; do
    out=$(coord_command "$c" agy)
    assert_eq "" "$out" "output for [$c]"
  done
  out=$(jq -n -c '{toolCall: {id: "t1", name: "write_to_file", args: {TargetFile: "/tmp/x"}}}' | AI_COORDINATOR=agy "$COORD_GUARD")
  assert_eq "" "$out" "other tool"
}

test_guard_exact_allow_pattern() {
  local settings c out
  settings="$TEST_TMP/exact-settings.json"
  jq -n '{
    permissions: {
      allow: ["command(ls)", "command(git status)", "command(npm test)"],
      deny: ["command(rm)"]
    },
    allowPatterns: ["make lint", "npm test*"]
  }' >"$settings"
  for c in "make lint" "ls && make lint" "make lint && ls -la" "make 'lint'" "npm test" "npm test --watch" "ls && npm test -- -t x"; do
    out=$(guard_command_settings "$c" "$settings")
    assert_eq "" "$out" "allowed [$c]"
  done
  for c in "make lint -f x.mk" "ls && make lint -f x.mk" "make lint -f x && ls -la" "git status; make lint x"; do
    out=$(guard_command_settings "$c" "$settings")
    assert_eq deny "$(jq -r .decision <<<"$out")" "decision for [$c]"
  done
  assert_eq "impl child: run_command must match an exact --allow pattern exactly" "$(jq -r .reason <<<"$out")" "reason"
  out=$(guard_command_settings "make test" "$settings")
  assert_eq "" "$out" "other single command is left to agy"
}

guard_expect_reason() {
  local reason=$1 settings=${2:-} c out
  while IFS= read -r c; do
    out=$(guard_command_settings "$c" "$settings")
    assert_eq deny "$(jq -r .decision <<<"$out")" "decision for [$c]"
    assert_eq "impl child: $reason" "$(jq -r .reason <<<"$out")" "reason for [$c]"
  done
}

guard_expect_allowed() {
  local c out
  while IFS= read -r c; do
    out=$(guard_command "$c")
    assert_eq "" "$out" "output for [$c]"
  done
}

test_guard_denies_ansi_c_and_locale_quoting() {
  guard_expect_reason "run_command with a dollar sign expansion is not allowed (put a literal dollar sign in single quotes)" <<'EOF'
cat $'\'' ; rm -f victim ; echo $'\'' #'
cat $"x" ; rm -f victim ; echo $"x"
rg $'a' src
rg $"a" src
rg "a$'" src
EOF
}

test_guard_denies_dollar_expansion() {
  guard_expect_reason "run_command with a dollar sign expansion is not allowed (put a literal dollar sign in single quotes)" <<'EOF'
cat "${x:-"'"}" ; rm -f victim ; echo \'
find . -delete$x
find . -del${x}ete
rg --pr${x}e=sh p
git $x -c a=b log
cat "$HOME"
cat $1
cat $@
cat "$*"
cat $$
cat $[1]
ls $=x
ls $~x
ls ${x}
EOF
}

test_guard_denies_brace_expansion() {
  guard_expect_reason "run_command with brace expansion or a brace group is not allowed (quote the braces)" <<'EOF'
find . -{print,delete}
rg --{pre,x}=sh p
cat {a,b}
ls {1..3}
{ rm -rf x }
git log HEAD@{1}..{a,b}
EOF
}

test_guard_allows_quoted_and_safe_syntax() {
  guard_expect_allowed <<'EOF'
cat 'a b'
rg "x" src
git status
rg 'a{2,3}' src
rg '$foo' src
rg "\$foo" src
rg x$ src
rg 'end$' src
grep "end$" f
git show HEAD@{1}
git log @{u}
git log @{-1}..HEAD
rg "a\"; rm -rf x" src
rg a\;rm src
rg 'a\b' src
git status #note
find . -name x -print
git diff --no-ext-diff
git log --no-textconv
EOF
}

test_guard_reads_quotes_and_escapes_like_the_shell() {
  local settings
  settings=$(guard_write_settings)
  guard_expect_reason "run_command chained part is not in the allow list" "$settings" <<'EOF'
rg 'a\' ; touch x
echo \' ; touch x
git status #; touch x
rg "a\\" ; touch x
EOF
  guard_expect_reason "git difftool, config, submodule foreach and -c/-C style options are not allowed" <<'EOF'
g\it -c a=b log
"g"'i't -c a=b log
"git" -c a=b log
EOF
}

test_guard_denies_program_running_flags() {
  guard_expect_reason "run_command with --output, --pre, --hostname-bin, --ext-diff, --textconv or a find -exec/-delete/-fprint action is not allowed" <<'EOF'
rg --hostname-bin ./evil --hyperlink-format '{host}' x .
rg --hostname-bin=./evil x
rg --hostname-bin ./evil x && ls
git diff --ext-diff
git log --textconv -p
git show --ext-diff=x
EOF
}
