#!/bin/bash

codex_dry() {
  AI_DRY_RUN=1 "$REPO/bin/ai" --coordinator codex --implementor codex,agy "$@" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

codex_stub() {
  mkdir -p "$TEST_TMP/stub bin"
  CODEX_BIN="$TEST_TMP/stub bin/codex"
  export CODEX_BIN
  cat > "$CODEX_BIN" <<'PY'
#!/usr/bin/env python3
import json
import os
import sys

if sys.argv[1:] == ['login', 'status']:
    if os.environ.get('STUB_CODEX_CALLS'):
        with open(os.environ['STUB_CODEX_CALLS'], 'a') as calls:
            calls.write('login status\n')
    print(os.environ.get('STUB_CODEX_AUTH', 'Logged in using ChatGPT'))
    sys.exit(int(os.environ.get('STUB_CODEX_AUTH_EXIT', '0')))

with open(os.environ['STUB_CODEX_LOG'], 'w') as output:
    json.dump({
        'args': sys.argv[1:],
        'home': os.environ.get('HOME'),
        'codexHome': os.environ.get('CODEX_HOME'),
        'path': os.environ.get('PATH'),
        'chain': os.environ.get('AI_IMPL_CHAIN'),
        'limits': os.environ.get('AI_IMPL_LIMITS'),
        'model': os.environ.get('AI_COORDINATOR_MODEL'),
        'effort': os.environ.get('AI_COORDINATOR_EFFORT'),
        'apiKeyPresent': any(key in os.environ for key in [
            'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL',
            'CODEX_CONFIG', 'MODEL_PROVIDER', 'DEFAULT_AUTH_REQUEST',
        ]),
    }, output)
PY
  chmod +x "$CODEX_BIN"
  STUB_CODEX_LOG="$TEST_TMP/codex.json"
  export STUB_CODEX_LOG
}

test_codex_launcher_model_effort_and_modes() {
  codex_stub
  "$REPO/bin/ai" --coordinator codex --implementor codex:high,agy --coordinator-model astra --coordinator-effort max -- "explain this repository"
  jq -e '.args[0] == "--no-daemon" and (.args | index("--model")) as $i | .args[$i + 1] == "gpt-6.2-astra"' "$STUB_CODEX_LOG" >/dev/null || fail "base model must be passed separately"
  jq -e '.args | index("model_reasoning_effort=\"max\"") != null' "$STUB_CODEX_LOG" >/dev/null || fail "reasoning effort missing"
  jq -e '.args | index("--approve-for-me") != null' "$STUB_CODEX_LOG" >/dev/null || fail "auto review missing"
  assert_eq gpt-6.2-astra "$(jq -r .model "$STUB_CODEX_LOG")" "structured model"
  assert_eq max "$(jq -r .effort "$STUB_CODEX_LOG")" "structured effort"
  assert_eq codex,agy "$(jq -r .chain "$STUB_CODEX_LOG")" "chain"
  assert_eq codex:high "$(jq -r .limits "$STUB_CODEX_LOG")" "limits"
  jq -e '.args | last == "explain this repository"' "$STUB_CODEX_LOG" >/dev/null || fail "prompt changed"

  "$REPO/bin/ai" --coordinator codex --implementor codex --coordinator-mode accept-edits
  jq -e '(.args | index("--sandbox")) as $i | .args[$i + 1] == "workspace-write"' "$STUB_CODEX_LOG" >/dev/null || fail "workspace sandbox missing"
  jq -e '(.args | index("--ask-for-approval")) as $i | .args[$i + 1] == "on-request"' "$STUB_CODEX_LOG" >/dev/null || fail "approvals missing"
  "$REPO/bin/ai" --coordinator codex --implementor codex --coordinator-mode default
  jq -e '(.args | index("--sandbox")) as $i | .args[$i + 1] == "read-only"' "$STUB_CODEX_LOG" >/dev/null || fail "read-only sandbox missing"
}

test_codex_launcher_preserves_chatgpt_home_and_removes_api_routing() {
  codex_stub
  CODEX_HOME="$TEST_TMP/existing codex home" OPENAI_API_KEY=test-key CODEX_API_KEY=test-key OPENAI_BASE_URL=https://invalid.example \
    CODEX_CONFIG=invalid MODEL_PROVIDER=custom DEFAULT_AUTH_REQUEST=invalid \
    "$REPO/bin/ai" --coordinator codex --implementor codex
  assert_eq "$HOME" "$(jq -r .home "$STUB_CODEX_LOG")" "existing HOME"
  assert_eq "$TEST_TMP/existing codex home" "$(jq -r .codexHome "$STUB_CODEX_LOG")" "existing Codex home"
  assert_eq false "$(jq -r .apiKeyPresent "$STUB_CODEX_LOG")" "API credentials removed"
  jq -e '.args | index("forced_login_method=\"chatgpt\"") != null' "$STUB_CODEX_LOG" >/dev/null || fail "ChatGPT auth not enforced"
  jq -e '.args | index("model_provider=\"openai\"") != null' "$STUB_CODEX_LOG" >/dev/null || fail "OpenAI routing not enforced"
  jq -e --arg prefix "$REPO/bin:" '.path | startswith($prefix)' "$STUB_CODEX_LOG" >/dev/null || fail "worktree impl is not first on PATH"
  assert_no_file "$TEST_TMP/existing codex home"
}

test_codex_launcher_injects_role_and_tool_environment_on_resume() {
  codex_stub
  AI_ORCHESTRATOR_STATE_ROOT="$TEST_TMP/isolated stages" AI_ORCHESTRATOR_ROOTS_FILE="$TEST_TMP/isolated roots" \
    "$REPO/bin/ai" --coordinator codex --implementor codex:medium,opencode -- resume saved-session
  jq -e '.args | any(startswith("developer_instructions=") and contains("You plan, coordinate and review.") and contains("Implementers, in order: codex, opencode.") and contains("codex medium"))' "$STUB_CODEX_LOG" >/dev/null || fail "coordinator role missing"
  jq -e '.args | any(startswith("shell_environment_policy.set=") and contains("AI_IMPL_CHAIN=\"codex,opencode\"") and contains("AI_IMPL_LIMITS=\"codex:medium\""))' "$STUB_CODEX_LOG" >/dev/null || fail "tool environment missing"
  jq -e --arg state "$TEST_TMP/isolated stages" --arg roots "$TEST_TMP/isolated roots" '.args | any(startswith("shell_environment_policy.set=") and contains("AI_ORCHESTRATOR_STATE_ROOT=" + ($state|tojson)) and contains("AI_ORCHESTRATOR_ROOTS_FILE=" + ($roots|tojson)))' "$STUB_CODEX_LOG" >/dev/null || fail "isolated state/roots missing"
  jq -e '.args[-2:] == ["resume", "saved-session"]' "$STUB_CODEX_LOG" >/dev/null || fail "resume arguments changed"
}

test_codex_launcher_refuses_other_auth_without_modifying_login() {
  local rc=0
  codex_stub
  STUB_CODEX_AUTH='Logged in using an API key' "$REPO/bin/ai" --coordinator codex --implementor codex >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 4 "$rc" "API login refused"
  assert_no_file "$STUB_CODEX_LOG"
  grep -q 'existing ChatGPT login' "$TEST_TMP/err" || fail "login fix missing"
  rc=0
  STUB_CODEX_AUTH='Not logged in' STUB_CODEX_AUTH_EXIT=1 "$REPO/bin/ai" --coordinator codex --implementor codex >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 4 "$rc" "missing login refused"
  assert_no_file "$STUB_CODEX_LOG"
}

passthrough_refused() {
  local dry=$1 want=$2 rc=0
  shift 2
  "$dry" -- "$@" || rc=$?
  assert_eq 2 "$rc" "exit for [$*]"
  grep -qF -- "$want" "$TEST_TMP/err" || fail "message for [$*]: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "stdout for [$*]"
}

test_codex_launcher_rejects_routing_and_permission_overrides() {
  local flag
  for flag in --config=model_provider=custom --profile=custom --oss --model=other -mother --sandbox=danger-full-access \
    --dangerously-bypass-approvals-and-sandbox --approve-for-me --yolo --not-so-yolo -c; do
    passthrough_refused codex_dry "Codex override is managed by ai: $flag (use --coordinator-" "$flag"
  done
  passthrough_refused codex_dry "Codex override is managed by ai: --yolo (use --coordinator-mode)" --yolo
  passthrough_refused codex_dry "Codex override is managed by ai: --model=other (use --coordinator-model)" --model=other
  for flag in --remote=ws://localhost:9000 --add-dir=/ --cd=/ --enable=x --disable=x --search --worktree --; do
    passthrough_refused codex_dry "Codex argument is not allowed after --: $flag (allowed: prompt words, resume, fork," "$flag"
  done
  passthrough_refused codex_dry "Codex argument is not allowed after --: -C" -C /
  passthrough_refused codex_dry "Codex override is managed by ai: --yolo" -i --yolo
  passthrough_refused codex_dry "Codex argument is not allowed after --: --all" resume --all
  for flag in login logout features apply exec e mcp plugin sandbox cloud delete help; do
    passthrough_refused codex_dry "Codex subcommand is not allowed after --: $flag" "$flag"
  done
}

test_codex_launcher_allows_prompt_resume_and_fork() {
  local rc form args=()
  set -- "fix the tests" \
    "resume --last" \
    "resume saved-session" \
    "fork --last" \
    "fork saved-session" \
    "-i shot.png" \
    "--image=shot.png" \
    "--no-alt-screen"
  for form in "$@"; do
    rc=0
    if [ "$form" = "fix the tests" ]; then codex_dry -- "$form" || rc=$?; else read -r -a args <<<"$form"; codex_dry -- "${args[@]}" || rc=$?; fi
    assert_eq 0 "$rc" "exit for [$form]: $(cat "$TEST_TMP/err")"
    grep -q '^arg ' "$TEST_TMP/out" || fail "no plan for [$form]"
  done
  codex_dry -- resume --last
  assert_eq "resume
--last" "$(sed -n 's/^arg //p' "$TEST_TMP/out" | tail -n 2)" "resume args kept"
}

test_codex_launcher_unsupported_effort_and_plan_fail_before_launch() {
  local rc=0
  codex_dry --coordinator-effort ultra || rc=$?
  assert_eq 2 "$rc" "global effort range"
  rc=0
  codex_dry --coordinator-mode plan || rc=$?
  assert_eq 2 "$rc" "unsupported plan mode"
  grep -q 'valid: auto, accept-edits, default' "$TEST_TMP/err" || fail "supported modes missing"
}

test_codex_dry_run_warns_about_login() {
  local rc=0 calls="$TEST_TMP/codex.calls" warn='warning: Codex is not logged in with ChatGPT (the launch would exit 4)'
  codex_stub
  CODEX_HOME="$HOME/.codex"
  STUB_CODEX_CALLS=$calls
  export CODEX_HOME STUB_CODEX_CALLS
  mkdir -p "$CODEX_HOME"
  codex_dry || rc=$?
  assert_eq 0 "$rc" "logged in exit: $(cat "$TEST_TMP/err")"
  if grep -q '^warning: ' "$TEST_TMP/out"; then fail "warning while logged in: $(cat "$TEST_TMP/out")"; fi
  assert_eq "login status" "$(cat "$calls")" "login checked"
  STUB_CODEX_AUTH='Not logged in' STUB_CODEX_AUTH_EXIT=1 codex_dry || rc=$?
  assert_eq 0 "$rc" "logged out exit"
  assert_eq "$warn" "$(grep '^warning: ' "$TEST_TMP/out")" "logged out warning"
  STUB_CODEX_AUTH='Logged in using an API key' codex_dry || rc=$?
  assert_eq 0 "$rc" "API key exit"
  assert_eq "$warn" "$(grep '^warning: ' "$TEST_TMP/out")" "API key warning"
  STUB_CODEX_AUTH='Logged in using an API key' AI_DRY_RUN=1 "$REPO/bin/ai" --json --coordinator codex --implementor codex >"$TEST_TMP/out"
  jq -e --arg w "${warn#warning: }" '.warnings == [$w]' "$TEST_TMP/out" >/dev/null || fail "json warnings: $(cat "$TEST_TMP/out")"
  rm -rf "$CODEX_HOME" "$calls"
  codex_dry || rc=$?
  assert_eq 0 "$rc" "no codex home exit"
  assert_eq "$warn" "$(grep '^warning: ' "$TEST_TMP/out")" "no codex home warning"
  assert_no_file "$calls"
  assert_no_file "$CODEX_HOME"
  CODEX_BIN="$TEST_TMP/missing/codex" codex_dry || rc=$?
  assert_eq 0 "$rc" "missing binary exit"
  assert_eq "warning: codex CLI not found: $TEST_TMP/missing/codex (the launch would exit 2)" "$(grep '^warning: ' "$TEST_TMP/out")" "missing binary warning"
  assert_eq "" "$(cat "$TEST_TMP/err")" "stderr"
}
