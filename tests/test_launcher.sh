#!/bin/bash

hook() {
  printf '{"hookEventName":"SessionStart","conversationId":"c-1"}\n' | "$REPO/bin/impl" mode-text --hook 2>&1
}

test_hook_silent_without_env() {
  local out rc=0
  out=$(hook) || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq "" "$out" "output"
  out=$(AI_COORDINATOR=codex AI_COORDINATOR_MODEL=gpt-6.2-sol AI_IMPL_CHAIN=agy hook) || rc=$?
  assert_eq 0 "$rc" "exit for a Codex coordinator"
  assert_eq "" "$out" "output for a Codex coordinator"
}

test_hook_silent_with_extra_args() {
  local out rc=0
  out=$("$REPO/bin/impl" mode-text --hook extra </dev/null 2>&1) || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq "" "$out" "output"
}

test_hook_injects_for_agy() {
  local out msg
  out=$(AI_COORDINATOR=agy AI_COORDINATOR_MODEL=gemini-4-neon-xhigh AI_IMPL_CHAIN=deepseek,opencode hook)
  jq -e . <<<"$out" >/dev/null || fail "not JSON: $out"
  assert_eq 1 "$(jq '.injectSteps | length' <<<"$out")" "steps"
  assert_eq '["injectSteps"]' "$(jq -c keys <<<"$out")" "keys"
  msg=$(jq -r '.injectSteps[0].systemMessage.systemMessage' <<<"$out")
  grep -q 'coordinator of this session: agy on gemini-4-neon-xhigh' <<<"$msg" || fail "coordinator line: $msg"
  grep -qx 'Implementers, in order: deepseek, opencode.' <<<"$msg" || fail "chain line: $msg"
  grep -q 'impl usage' <<<"$msg" || fail "usage line: $msg"
  grep -q 'Start each impl command with the word impl' <<<"$msg" || fail "prefix line: $msg"
  grep -q 'BypassSandbox set to true' <<<"$msg" || fail "sandbox line: $msg"
  grep -qF 'impl plan set "<stage 1 title>" "<stage 2 title>" ...' <<<"$msg" || fail "plan set line: $msg"
  if grep -q 'Agent tool' <<<"$msg"; then fail "agent tool line for agy: $msg"; fi
}

test_mode_text_codex() {
  local out
  out=$(AI_COORDINATOR=codex AI_COORDINATOR_MODEL=gpt-6.2-sol AI_IMPL_CHAIN="opencode, deepseek" "$REPO/bin/impl" mode-text)
  grep -qx 'You are the coordinator of this session: codex on gpt-6.2-sol.' <<<"$out" || fail "coordinator line: $out"
  grep -qx 'Implementers, in order: opencode, deepseek.' <<<"$out" || fail "chain line: $out"
  grep -q 'impl run <prompt-file> --pick' <<<"$out" || fail "run line: $out"
  grep -qx 'You write no implementation yourself, except few-line fixes.' <<<"$out" || fail "no-implementation line: $out"
  grep -q 'ai-impl skill' <<<"$out" || fail "skill line: $out"
  grep -qx 'Never commit or push unless the user asks.' <<<"$out" || fail "commit line: $out"
  grep -qxF 'Right after the user approves the plan, record its stages with: impl plan set "<stage 1 title>" "<stage 2 title>" ...' <<<"$out" || fail "plan set line: $out"
  grep -qxF 'Pass --task <n> to impl run for stage n.' <<<"$out" || fail "task line: $out"
  grep -qxF 'When a stage is done without impl (by a subagent, or your own few-line fix), run impl plan done <n> after it passes verification.' <<<"$out" || fail "plan done line: $out"
  if grep -q 'points above your own' <<<"$out"; then fail "rank line: $out"; fi
  grep -qx 'Before each delegation, tell the user the backend, model, effort and a one-line reason. After it, report what actually ran and any fallbacks.' <<<"$out" || fail "delegation report line: $out"
}

test_mode_text_empty_without_env() {
  local out rc=0
  out=$(AI_IMPL_CHAIN=opencode "$REPO/bin/impl" mode-text 2>&1) || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq "" "$out" "output"
}

test_mode_text_limits() {
  local out msg
  out=$(AI_COORDINATOR=codex AI_COORDINATOR_MODEL=gpt-6.2-sol AI_IMPL_CHAIN=opencode,deepseek \
    AI_IMPL_LIMITS=opencode:high,deepseek:medium "$REPO/bin/impl" mode-text)
  grep -qxF 'Effort limits: opencode high, deepseek medium. impl lowers a higher effort to the limit, and skips a model whose effort it cannot check (unless +fixed).' <<<"$out" || fail "limits line missing: $out"
  out=$(AI_COORDINATOR=codex AI_COORDINATOR_MODEL=gpt-6.2-sol AI_IMPL_CHAIN=opencode,deepseek "$REPO/bin/impl" mode-text)
  if grep -q '^Effort limits' <<<"$out"; then fail "unexpected limits line: $out"; fi
  out=$(AI_COORDINATOR=agy AI_COORDINATOR_MODEL=gemini-4-neon-high AI_IMPL_CHAIN=opencode,deepseek \
    AI_IMPL_LIMITS=opencode:high,deepseek:medium hook)
  msg=$(jq -r '.injectSteps[0].systemMessage.systemMessage' <<<"$out")
  grep -qxF 'Effort limits: opencode high, deepseek medium. impl lowers a higher effort to the limit, and skips a model whose effort it cannot check (unless +fixed).' <<<"$msg" || fail "hook limits line missing: $msg"
}

ai_dry() {
  TMPDIR="$TEST_TMP/tmp"
  mkdir -p "$TMPDIR"
  export TMPDIR
  AI_DRY_RUN=1 "$REPO/bin/ai" "$@" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

dry_env() { sed -n "s/^env $1=//p" "$TEST_TMP/out"; }

dry_args() { sed -n 's/^arg //p' "$TEST_TMP/out"; }

test_ai_rejects_unknown_backend() {
  local rc=0
  ai_dry --coordinator codex --implementor opencode,foo || rc=$?
  assert_eq 2 "$rc" "exit for implementor foo"
  grep -q 'unknown implementor: foo (valid: codex, opencode, agy, deepseek)' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  rc=0
  ai_dry --coordinator opencode --implementor deepseek || rc=$?
  assert_eq 2 "$rc" "exit for coordinator opencode"
  grep -q 'unknown coordinator: opencode (valid: codex, agy)' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  rc=0
  ai_dry --coordinator codex --implementor opencode,,agy || rc=$?
  assert_eq 2 "$rc" "exit for an empty name"
  rc=0
  ai_dry --coordinator codex --implementor agy,agy || rc=$?
  assert_eq 2 "$rc" "exit for a duplicate"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no output"
}

test_ai_requires_implementor() {
  local rc=0
  ai_dry --coordinator codex || rc=$?
  assert_eq 2 "$rc" "exit"
  grep -q -- '--implementor is required' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  grep -qx "Run 'ai --help' for usage." "$TEST_TMP/err" || fail "usage hint: $(cat "$TEST_TMP/err")"
  rc=0
  ai_dry --implementor deepseek || rc=$?
  assert_eq 2 "$rc" "exit without coordinator"
}

test_ai_no_args_prints_help() {
  local rc=0
  ai_dry || rc=$?
  assert_eq 0 "$rc" "exit"
  grep -q '^Usage:' "$TEST_TMP/out" || fail "usage line: $(cat "$TEST_TMP/out")"
  grep -q -- '--implementor' "$TEST_TMP/out" || fail "implementor line: $(cat "$TEST_TMP/out")"
  grep -q 'deepseek' "$TEST_TMP/out" || fail "deepseek line: $(cat "$TEST_TMP/out")"
  assert_eq "" "$(cat "$TEST_TMP/err")" "stderr"
}

test_ai_help_flag_matches_no_args() {
  local rc=0 no_args
  ai_dry || rc=$?
  assert_eq 0 "$rc" "exit for no args"
  no_args=$(cat "$TEST_TMP/out")
  rc=0
  ai_dry -h || rc=$?
  assert_eq 0 "$rc" "exit for -h"
  assert_eq "$no_args" "$(cat "$TEST_TMP/out")" "-h output"
  rc=0
  ai_dry --help || rc=$?
  assert_eq 0 "$rc" "exit for --help"
  assert_eq "$no_args" "$(cat "$TEST_TMP/out")" "--help output"
}

test_ai_agy_exec_line() {
  local rc=0 args settings
  ai_dry --coordinator agy --implementor deepseek,opencode -- -i hi || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq agy "$(dry_env AI_COORDINATOR)" "coordinator"
  assert_eq gemini-4-neon-high "$(dry_env AI_COORDINATOR_MODEL)" "model"
  assert_eq deepseek,opencode "$(dry_env AI_IMPL_CHAIN)" "chain"
  args=$(dry_args)
  settings=$(sed -n 7p <<<"$args")
  assert_eq "agy --model gemini-4-neon-high --mode auto --settings $settings -i hi" "$(paste -sd ' ' - <<<"$args")" "argv"
  if grep -qx -- '--effort' <<<"$args"; then fail "--effort for agy"; fi
  assert_eq "$HOME/.local/state/ai-impl/agy-coordinator-settings.json" "$settings" "settings path"
  assert_eq "$REPO/bin:$PATH" "$(dry_env PATH)" "tool PATH"
  assert_eq "write $settings {\"permissions\":{\"allow\":[\"command(impl)\"]}}" "$(head -n 1 "$TEST_TMP/out")" "settings preview"
  assert_no_file "$settings"
  assert_eq "" "$(find "$TMPDIR" -name 'ai-agy-settings-*')" "no per-launch file in TMPDIR"
}

fake_agy() {
  mkdir -p "$TEST_TMP/bin"
  cat >"$TEST_TMP/bin/agy" <<'SH'
#!/bin/bash
printf '%s\n' "$@" >"$TEST_TMP/agy.args"
printf '%s\n' "$PATH" >"$TEST_TMP/agy.path"
SH
  chmod +x "$TEST_TMP/bin/agy"
}

test_ai_agy_launch_writes_settings() {
  local settings="$HOME/.local/state/ai-impl/agy-coordinator-settings.json"
  fake_agy
  PATH="$TEST_TMP/bin:$PATH" "$REPO/bin/ai" --coordinator agy --implementor deepseek -- -i hi >/dev/null
  assert_eq "--model gemini-4-neon-high --mode auto --settings $settings -i hi" "$(paste -sd ' ' - <"$TEST_TMP/agy.args")" "argv"
  assert_eq "$REPO/bin:$TEST_TMP/bin:$PATH" "$(cat "$TEST_TMP/agy.path")" "tool PATH"
  assert_file "$settings"
  assert_eq '{"permissions":{"allow":["command(impl)"]}}' "$(jq -c . "$settings")" "settings content"
  if jq -e '.toolPermission == "always-proceed"' "$settings" >/dev/null; then fail "always-proceed in settings"; fi
  printf 'stale\n' >"$settings"
  PATH="$TEST_TMP/bin:$PATH" "$REPO/bin/ai" --coordinator agy --implementor deepseek >/dev/null
  assert_eq '{"permissions":{"allow":["command(impl)"]}}' "$(jq -c . "$settings")" "settings rewritten"
}

test_ai_agy_settings_follow_state_root() {
  local settings="$TEST_TMP/custom-state/agy-coordinator-settings.json"
  AI_ORCHESTRATOR_STATE_ROOT="$TEST_TMP/custom-state"
  export AI_ORCHESTRATOR_STATE_ROOT
  ai_dry --coordinator agy --implementor deepseek
  assert_eq "write $settings {\"permissions\":{\"allow\":[\"command(impl)\"]}}" "$(head -n 1 "$TEST_TMP/out")" "settings preview"
  grep -qxF "arg $settings" "$TEST_TMP/out" || fail "settings arg: $(cat "$TEST_TMP/out")"
  assert_no_file "$settings"
  fake_agy
  PATH="$TEST_TMP/bin:$PATH" "$REPO/bin/ai" --coordinator agy --implementor deepseek >/dev/null
  assert_eq "--model gemini-4-neon-high --mode auto --settings $settings" "$(paste -sd ' ' - <"$TEST_TMP/agy.args")" "argv"
  assert_eq '{"permissions":{"allow":["command(impl)"]}}' "$(jq -c . "$settings")" "settings content"
  assert_no_file "$HOME/.local/state/ai-impl/agy-coordinator-settings.json"
}

test_ai_dry_run_common_exports_and_no_files() {
  local c name before
  before=$(cd "$HOME" && find . | sort)
  for c in codex agy; do
    ai_dry --coordinator "$c" --implementor opencode:high,agy
    for name in AI_COORDINATOR AI_COORDINATOR_MODEL AI_COORDINATOR_EFFORT AI_IMPL_CHAIN AI_IMPL_LIMITS; do
      assert_eq 1 "$(grep -c "^env $name=" "$TEST_TMP/out")" "$c $name lines"
    done
    assert_eq "$c" "$(dry_env AI_COORDINATOR)" "$c coordinator"
    assert_eq high "$(dry_env AI_COORDINATOR_EFFORT)" "$c effort"
    assert_eq opencode,agy "$(dry_env AI_IMPL_CHAIN)" "$c chain"
    assert_eq opencode:high "$(dry_env AI_IMPL_LIMITS)" "$c limits"
  done
  assert_eq "$before" "$(cd "$HOME" && find . | sort)" "files under HOME"
}

test_ai_coordinator_model_and_effort() {
  ai_dry --coordinator codex --implementor agy,deepseek --coordinator-model astra --coordinator-effort max
  assert_eq gpt-6.2-astra "$(dry_env AI_COORDINATOR_MODEL)" "Codex model"
  assert_eq max "$(dry_env AI_COORDINATOR_EFFORT)" "Codex effort"
  grep -qxF gpt-6.2-astra < <(dry_args) || fail "missing Codex model argument"
  ai_dry --coordinator agy --implementor agy --coordinator-model=carbon --coordinator-effort=low
  assert_eq gemini-4-carbon-low "$(dry_env AI_COORDINATOR_MODEL)" "agy model"
  assert_eq "agy --model gemini-4-carbon-low" "$(dry_args | head -n 3 | paste -sd ' ' -)" "agy argv"
}

test_ai_coordinator_option_errors() {
  local rc=0
  ai_dry --coordinator codex --implementor opencode --coordinator-model neon || rc=$?
  assert_eq 2 "$rc" "exit for a bad Codex model"
  grep -q 'unknown coordinator model for codex: neon (valid: sol, astra)' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no output"
  rc=0
  ai_dry --coordinator agy --implementor opencode --coordinator-model opus || rc=$?
  assert_eq 2 "$rc" "exit for a bad agy model"
  grep -q 'unknown coordinator model for agy: opus (valid: neon, carbon)' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no output"
  rc=0
  ai_dry --coordinator agy --implementor opencode --coordinator-model carbon --coordinator-effort xhigh || rc=$?
  assert_eq 2 "$rc" "exit for an effort carbon does not have"
  grep -q 'effort xhigh is not available for carbon (valid: low, medium, high)' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no output"
  rc=0
  ai_dry --coordinator codex --implementor opencode --coordinator-effort min || rc=$?
  assert_eq 2 "$rc" "exit for a bad effort"
  grep -q 'effort min is not available for sol (valid: low, medium, high, xhigh, max)' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no output"
  rc=0
  ai_dry --coordinator codex --implementor opencode --model fable || rc=$?
  assert_eq 2 "$rc" "exit for the removed --model option"
  grep -q 'unknown option: --model' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no output"
  rc=0
  ai_dry --coordinator codex --implementor opencode --coordinator-effort || rc=$?
  assert_eq 2 "$rc" "exit for a missing effort value"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no output"
}

test_ai_limits_exported() {
  local rc=0
  ai_dry --coordinator codex --implementor "opencode:high, agy:medium,deepseek" || rc=$?
  assert_eq 0 "$rc" "exit for Codex"
  assert_eq opencode,agy,deepseek "$(dry_env AI_IMPL_CHAIN)" "Codex chain"
  assert_eq opencode:high,agy:medium "$(dry_env AI_IMPL_LIMITS)" "Codex limits"
  rc=0
  ai_dry --coordinator agy --implementor "opencode:high,agy:high" || rc=$?
  assert_eq 0 "$rc" "exit for agy"
  assert_eq opencode,agy "$(dry_env AI_IMPL_CHAIN)" "agy chain"
  assert_eq opencode:high,agy:high "$(dry_env AI_IMPL_LIMITS)" "agy limits"
}

test_ai_no_limits() {
  local rc=0
  ai_dry --coordinator codex --implementor opencode,agy || rc=$?
  assert_eq 0 "$rc" "exit for Codex"
  grep -qx 'env AI_IMPL_LIMITS=' "$TEST_TMP/out" || fail "missing empty AI_IMPL_LIMITS line: $(cat "$TEST_TMP/out")"
  assert_eq "" "$(dry_env AI_IMPL_LIMITS)" "Codex limits empty"
  rc=0
  ai_dry --coordinator agy --implementor opencode,agy || rc=$?
  assert_eq 0 "$rc" "exit for agy"
  grep -qx 'env AI_IMPL_LIMITS=' "$TEST_TMP/out" || fail "missing empty AI_IMPL_LIMITS line for agy: $(cat "$TEST_TMP/out")"
  assert_eq "" "$(dry_env AI_IMPL_LIMITS)" "agy limits empty"
}

test_ai_bad_limit() {
  local rc=0
  ai_dry --coordinator codex --implementor opencode:huge || rc=$?
  assert_eq 2 "$rc" "exit for huge"
  grep -qF 'unknown effort for opencode: huge (valid: low, medium, high, xhigh, max)' "$TEST_TMP/err" ||
    fail "message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout for huge"
  rc=0
  ai_dry --coordinator codex --implementor opencode: || rc=$?
  assert_eq 2 "$rc" "exit for empty effort"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout for empty effort"
}

test_ai_limit_duplicate_backend() {
  local rc=0
  ai_dry --coordinator codex --implementor opencode:high,opencode:low || rc=$?
  assert_eq 2 "$rc" "exit"
  grep -qF 'implementor listed twice: opencode' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout"
}

test_ai_coordinator_mode_agy() {
  local args settings
  ai_dry --coordinator agy --implementor deepseek --coordinator-mode default
  args=$(dry_args)
  if grep -qx -- '--mode' <<<"$args"; then fail "unexpected --mode for agy default: $args"; fi
  settings=$(sed -n 5p <<<"$args")
  assert_eq "agy --model gemini-4-neon-high --settings $settings" "$(paste -sd ' ' - <<<"$args")" "agy default argv"

  ai_dry --coordinator agy --implementor deepseek --coordinator-mode accept-edits
  args=$(dry_args)
  assert_eq --mode "$(sed -n 4p <<<"$args")" "agy accept-edits flag"
  assert_eq accept-edits "$(sed -n 5p <<<"$args")" "agy accept-edits value"
}

test_ai_coordinator_mode_errors() {
  local rc=0
  ai_dry --coordinator codex --implementor opencode --coordinator-mode bypassPermissions || rc=$?
  assert_eq 2 "$rc" "exit for Codex bypassPermissions"
  grep -qF 'unknown coordinator mode for codex: bypassPermissions (valid: auto, accept-edits, default)' "$TEST_TMP/err" ||
    fail "Codex message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout for Codex bypassPermissions"

  rc=0
  ai_dry --coordinator agy --implementor deepseek --coordinator-mode bypassPermissions || rc=$?
  assert_eq 2 "$rc" "exit for agy bypassPermissions"
  grep -qF 'unknown coordinator mode for agy: bypassPermissions (valid: auto, accept-edits, default, plan)' "$TEST_TMP/err" ||
    fail "agy bypassPermissions message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout for agy bypassPermissions"

  rc=0
  ai_dry --coordinator agy --implementor deepseek --coordinator-mode acceptEdits || rc=$?
  assert_eq 2 "$rc" "exit for agy acceptEdits"
  grep -qF 'unknown coordinator mode for agy: acceptEdits (valid: auto, accept-edits, default, plan)' "$TEST_TMP/err" ||
    fail "agy acceptEdits message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout for agy acceptEdits"
}

test_ai_help_mentions_coordinator_mode() {
  local rc=0
  ai_dry --help || rc=$?
  assert_eq 0 "$rc" "exit"
  grep -q -- '--coordinator-mode' "$TEST_TMP/out" || fail "missing --coordinator-mode in help: $(cat "$TEST_TMP/out")"
  grep -qxF '  --coordinator-mode     Coordinator permission mode. Default: auto.' "$TEST_TMP/out" ||
    fail "missing option line: $(cat "$TEST_TMP/out")"
  grep -qxF '                           codex: auto (default), accept-edits, default' "$TEST_TMP/out" ||
    fail "missing Codex modes line: $(cat "$TEST_TMP/out")"
  grep -qxF '                           agy:   auto (default), accept-edits, default, plan' "$TEST_TMP/out" ||
    fail "missing agy modes line: $(cat "$TEST_TMP/out")"
}

test_mode_text_limits_fixed() {
  local out
  out=$(AI_COORDINATOR=codex AI_COORDINATOR_MODEL=gpt-6.2-sol AI_IMPL_CHAIN=opencode,agy \
    AI_IMPL_LIMITS=opencode:high+fixed,agy:medium "$REPO/bin/impl" mode-text)
  grep -qxF 'Effort limits: opencode high (fixed-effort models allowed), agy medium. impl lowers a higher effort to the limit, and skips a model whose effort it cannot check (unless +fixed).' <<<"$out" ||
    fail "limits line missing: $out"
}

test_ai_limit_fixed() {
  local rc=0 c
  for c in codex agy; do
    rc=0
    ai_dry --coordinator "$c" --implementor opencode:high+fixed,agy:medium || rc=$?
    assert_eq 0 "$rc" "$c exit"
    assert_eq opencode,agy "$(dry_env AI_IMPL_CHAIN)" "$c chain"
    assert_eq opencode:high+fixed,agy:medium "$(dry_env AI_IMPL_LIMITS)" "$c limits"
    grep -qxF 'limits opencode high (fixed-effort models allowed), agy medium' "$TEST_TMP/out" ||
      fail "$c limits line: $(cat "$TEST_TMP/out")"
  done
}

test_ai_no_limits_line_without_limits() {
  ai_dry --coordinator codex --implementor opencode,agy
  if grep -q '^limits ' "$TEST_TMP/out"; then fail "unexpected limits line: $(cat "$TEST_TMP/out")"; fi
}

test_ai_bad_fixed_limit() {
  local rc val
  for val in opencode:high+x opencode:+fixed opencode:high+fixed+fixed; do
    rc=0
    ai_dry --coordinator codex --implementor "$val" || rc=$?
    assert_eq 2 "$rc" "exit for $val"
    grep -qF "unknown effort for opencode: ${val#opencode:} (valid: low, medium, high, xhigh, max), optionally with +fixed" "$TEST_TMP/err" ||
      fail "message for $val: $(cat "$TEST_TMP/err")"
    assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout for $val"
  done
}

test_ai_implementer_alias() {
  local rc=0 want form args
  ai_dry --coordinator codex --implementor deepseek
  want=$(cat "$TEST_TMP/out")
  assert_eq deepseek "$(dry_env AI_IMPL_CHAIN)" "chain for --implementor"
  for form in "--implementer deepseek" "--implementer=deepseek" "--implementor=deepseek"; do
    rc=0
    read -r -a args <<<"$form"
    ai_dry --coordinator codex "${args[@]}" || rc=$?
    assert_eq 0 "$rc" "exit for $form"
    assert_eq "$want" "$(cat "$TEST_TMP/out")" "output for $form"
  done
  rc=0
  ai_dry --coordinator codex --implementer= || rc=$?
  assert_eq 2 "$rc" "exit for an empty --implementer="
  grep -qF -- '--implementer needs a value' "$TEST_TMP/err" || fail "empty value message: $(cat "$TEST_TMP/err")"
  rc=0
  ai_dry --coordinator codex --implementer ,agy || rc=$?
  assert_eq 2 "$rc" "exit for an empty name"
  grep -qF -- '--implementer has an empty name: ,agy' "$TEST_TMP/err" || fail "empty name message: $(cat "$TEST_TMP/err")"
}

ai_refused() {
  local want=$1 rc=0
  shift
  ai_dry "$@" || rc=$?
  assert_eq 2 "$rc" "exit for [$*]"
  grep -qF -- "$want" "$TEST_TMP/err" || fail "message for [$*]: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "stdout for [$*]"
}

test_ai_agy_rejects_overrides() {
  local flag agy=(--coordinator agy --implementor opencode --)
  ai_refused "agy override is managed by ai: --model (use --coordinator-model)" "${agy[@]}" --model gemini-4-carbon-low
  ai_refused "agy override is managed by ai: --mode=plan (use --coordinator-mode)" "${agy[@]}" --mode=plan
  ai_refused "agy override is managed by ai: --effort (use --coordinator-effort)" "${agy[@]}" --effort low
  ai_refused "agy override is managed by ai: --dangerously-skip-permissions (use --coordinator-mode)" "${agy[@]}" --dangerously-skip-permissions
  for flag in --settings --add-dir --sandbox --agent --log-file -model -p --print --prompt; do
    ai_refused "agy argument is not allowed after --: $flag (allowed: prompt words, -c, --continue," "${agy[@]}" "$flag" x
  done
  for flag in mcp plugin models update install acp; do
    ai_refused "agy subcommand is not allowed after --: $flag" "${agy[@]}" "$flag"
  done
}

test_ai_passthrough_allows_resume_and_prompts() {
  local form args=() rc
  for form in "-c" "--continue" "-r saved" "--resume=saved" "fix"; do
    read -r -a args <<<"$form"
    rc=0
    ai_dry --coordinator agy --implementor opencode -- "${args[@]}" || rc=$?
    assert_eq 0 "$rc" "agy exit for [$form]: $(cat "$TEST_TMP/err")"
    assert_eq "$form" "$(dry_args | tail -n "${#args[@]}" | paste -sd ' ' -)" "agy args for [$form]"
  done
  for form in "--conversation saved" "--conversation=saved" "-i fix" "--prompt-interactive=fix"; do
    read -r -a args <<<"$form"
    rc=0
    ai_dry --coordinator agy --implementor opencode -- "${args[@]}" || rc=$?
    assert_eq 0 "$rc" "agy exit for [$form]: $(cat "$TEST_TMP/err")"
  done
  ai_dry --coordinator codex --implementor opencode -- "fix the tests"
  assert_eq 'fix\ the\ tests' "$(dry_args | tail -n 1)" "quoted prompt"
}

test_ai_passthrough_without_catalog_rules() {
  local custom="$TEST_TMP/catalog.json" rc=0
  jq 'del(.coordinators.codex.passthrough)' "$REPO/config/catalog.json" >"$custom"
  CATALOG_FILE=$custom ai_dry --coordinator codex --implementor opencode || rc=$?
  assert_eq 0 "$rc" "exit without arguments: $(cat "$TEST_TMP/err")"
  CATALOG_FILE=$custom ai_refused "the catalog has no passthrough rules for codex" --coordinator codex --implementor opencode -- fix
}

test_ai_bare_word_before_double_dash() {
  local rc=0
  ai_refused "put coordinator arguments after --: fix" --coordinator codex --implementor opencode fix
  ai_refused "put coordinator arguments after --: fix" --coordinator codex fix --implementor opencode
  stub_codex_cli
  PATH="$TEST_TMP/bin:$PATH" "$REPO/bin/ai" --coordinator codex --implementor opencode fix --dry-run \
    >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "exit with --dry-run after the word"
  grep -qF -- "put coordinator arguments after --: fix" "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_no_file "$TEST_TMP/codex.ran"
  rc=0
  PATH="$TEST_TMP/bin:$PATH" "$REPO/bin/ai" --coordinator codex --implementor opencode -- fix \
    >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "exit with the word after --"
  assert_file "$TEST_TMP/codex.ran"
}

test_ai_help_usage_and_profile_rules() {
  ai_dry --help
  grep -qxF '  ai [--profile NAME] [--coordinator C] [--implementor LIST] [options] [--dry-run [--json]] [-- ARGS...]' "$TEST_TMP/out" ||
    fail "usage line: $(cat "$TEST_TMP/out")"
  grep -qxF '  The file must be yours, not a symlink, and not group or world writable.' "$TEST_TMP/out" || fail "owner rule: $(cat "$TEST_TMP/out")"
  grep -qxF '  It must also be a regular file outside any git repo.' "$TEST_TMP/out" || fail "file rule: $(cat "$TEST_TMP/out")"
  grep -qxF '                         Only prompt words, session resume and a few safe flags pass.' "$TEST_TMP/out" ||
    fail "passthrough line: $(cat "$TEST_TMP/out")"
  if grep -q 'Codex routing' "$TEST_TMP/out"; then fail "old passthrough line: $(cat "$TEST_TMP/out")"; fi
}

test_ai_help_mentions_implementer_alias() {
  ai_dry --help
  grep -qF -- '--implementor          Who writes the code (also --implementer):' "$TEST_TMP/out" || fail "alias line: $(cat "$TEST_TMP/out")"
  grep -qxF '  A pick outside the chain exits 8.' "$TEST_TMP/out" || fail "chain and picks section: $(cat "$TEST_TMP/out")"
}

help_example_accounts() {
  AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/data"
  export AI_ORCHESTRATOR_DATA_DIR
  mkdir -p "$AI_ORCHESTRATOR_DATA_DIR"
  jq -n '
    def account($id; $backend): {id: $id, name: $id, backend: $backend, enabled: true, isDefault: true,
      showQuota: true, models: null, configDir: null, preLaunchCommand: null, env: {}};
    {subscriptions: [account("codex"; "codex"), account("go"; "opencode")]}
  ' >"$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  chmod 600 "$AI_ORCHESTRATOR_DATA_DIR/settings.json"
}

test_ai_help_examples_pass_dry_run() {
  local examples line args rc
  ai_dry --help
  examples=$(sed -n 's/^ *ai \(--coordinator .*\)/\1/p' "$TEST_TMP/out")
  [ -n "$examples" ] || fail "no ai examples in help: $(cat "$TEST_TMP/out")"
  help_example_accounts
  while IFS= read -r line; do
    eval "args=($line)"
    rc=0
    ai_dry "${args[@]}" || rc=$?
    assert_eq 0 "$rc" "exit for [ai $line]: $(cat "$TEST_TMP/err")"
  done <<<"$examples"
}

stub_codex_cli() {
  mkdir -p "$TEST_TMP/bin" "$HOME/.codex"
  cat >"$TEST_TMP/bin/codex" <<'SH'
#!/bin/bash
if [ "${1:-}" = login ]; then echo 'Logged in using ChatGPT'; exit 0; fi
touch "$TEST_TMP/codex.ran"
SH
  chmod +x "$TEST_TMP/bin/codex"
}

impl_route_text='impl rounds. Private workspace, round patches, quota fallback, model check when reported.'

dry_routes() { sed -n '/^routes:$/,/^arg /p' "$TEST_TMP/out" | grep -v '^arg '; }

test_ai_dry_run_routes() {
  ai_dry --coordinator agy --implementor deepseek
  assert_eq "routes:
  deepseek: $impl_route_text" "$(dry_routes)" "agy routes block"
  ai_dry --coordinator codex --implementor codex:high,deepseek
  assert_eq "routes:
  codex: $impl_route_text
  deepseek: $impl_route_text" "$(dry_routes)" "codex routes block"
}

test_mode_text_routes() {
  local out msg
  out=$(AI_COORDINATOR=codex AI_COORDINATOR_MODEL=gpt-6.2-sol AI_IMPL_CHAIN='opencode, deepseek' "$REPO/bin/impl" mode-text)
  grep -qxF "opencode: $impl_route_text" <<<"$out" || fail "opencode route line: $out"
  grep -qxF "deepseek: $impl_route_text" <<<"$out" || fail "deepseek route line: $out"
  assert_eq 2 "$(grep -cE '^(opencode|deepseek): ' <<<"$out")" "route line count"
  out=$(AI_COORDINATOR=agy AI_COORDINATOR_MODEL=gemini-4-neon-high AI_IMPL_CHAIN=deepseek,opencode hook)
  msg=$(jq -r '.injectSteps[0].systemMessage.systemMessage' <<<"$out")
  grep -qxF "deepseek: $impl_route_text" <<<"$msg" || fail "agy deepseek route line: $msg"
  grep -qxF "opencode: $impl_route_text" <<<"$msg" || fail "agy opencode route line: $msg"
}

ai_flag_dry() {
  "$REPO/bin/ai" "$@" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

test_ai_dry_run_flag_matches_env() {
  local c env_out rc=0
  for c in codex agy; do
    ai_dry --coordinator "$c" --implementor opencode:high,agy -- fix tests
    env_out=$(cat "$TEST_TMP/out")
    rc=0
    ai_flag_dry --dry-run --coordinator "$c" --implementor opencode:high,agy -- fix tests || rc=$?
    assert_eq 0 "$rc" "$c exit: $(cat "$TEST_TMP/err")"
    assert_eq "$env_out" "$(cat "$TEST_TMP/out")" "$c output"
  done
}

test_ai_dry_run_json() {
  local c before model rc=0
  TMPDIR="$TEST_TMP/tmp"
  mkdir -p "$TMPDIR"
  export TMPDIR
  before=$(cd "$HOME" && find . | sort)
  for c in codex agy; do
    ai_dry --coordinator "$c" --implementor opencode:high,agy -- fix tests
    model=$(dry_env AI_COORDINATOR_MODEL)
    rc=0
    ai_flag_dry --dry-run --json --coordinator "$c" --implementor opencode:high,agy -- fix tests || rc=$?
    assert_eq 0 "$rc" "$c exit: $(cat "$TEST_TMP/err")"
    assert_eq 1 "$(jq -s length "$TEST_TMP/out")" "$c one JSON object"
    jq -e --arg c "$c" --arg model "$model" --arg route "$impl_route_text" '
      .schema == 1 and .dry_run == true and .coordinator == $c and .model == $model
      and .effort == "high" and .mode == "auto"
      and .chain == ["opencode", "agy"] and .limits == ["opencode:high"]
      and .routes == [{backend: "opencode", transport: $route}, {backend: "agy", transport: $route}]
      and .exports.AI_COORDINATOR == $c and .exports.AI_COORDINATOR_MODEL == $model
      and .exports.AI_IMPL_CHAIN == "opencode,agy" and .exports.AI_IMPL_LIMITS == "opencode:high"
      and .command[-2:] == ["fix", "tests"]' "$TEST_TMP/out" >/dev/null || fail "$c json: $(cat "$TEST_TMP/out")"
  done
  AI_DRY_RUN=1 ai_flag_dry --json --coordinator agy --implementor deepseek
  jq -e --arg home "$HOME" --arg bin "$REPO/bin" '
    .command[0] == "agy" and .sync == null and (.exports.PATH | startswith("\($bin):"))
    and .files == [{path: "\($home)/.local/state/ai-impl/agy-coordinator-settings.json", content: {permissions: {allow: ["command(impl)"]}}}]' \
    "$TEST_TMP/out" >/dev/null || fail "agy json: $(cat "$TEST_TMP/out")"
  ai_flag_dry --dry-run --json --coordinator codex --implementor codex
  jq -e --arg bin "$REPO/bin" '
    (.unset | index("OPENAI_API_KEY")) != null and (.exports.PATH | startswith("\($bin):"))
    and .command[1] == "--no-daemon"' "$TEST_TMP/out" >/dev/null || fail "codex json: $(cat "$TEST_TMP/out")"
  assert_eq "$before" "$(cd "$HOME" && find . | sort)" "files under HOME"
  assert_eq "" "$(ls -A "$TMPDIR")" "temp files"
}

test_ai_json_needs_dry_run() {
  local rc=0
  mkdir -p "$TEST_TMP/bin"
  printf '#!/bin/bash\nexit 97\n' >"$TEST_TMP/bin/codex"
  chmod +x "$TEST_TMP/bin/codex"
  PATH="$TEST_TMP/bin:$PATH" ai_flag_dry --json --coordinator codex --implementor opencode || rc=$?
  assert_eq 2 "$rc" "exit"
  grep -qF -- '--json needs --dry-run' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout"
}

test_ai_dry_run_warns_what_the_launch_would_refuse() {
  local rc=0 tools="$TEST_TMP/tools" repo="$TEST_TMP/repo" roots="$TEST_TMP/roots"
  mkdir -p "$tools" "$TEST_TMP/bin"
  ln -s "$(command -v jq)" "$tools/jq"
  ln -s "$(command -v git)" "$tools/git"
  rc=0
  PATH="$tools:/usr/bin:/bin" ai_dry --coordinator agy --implementor opencode || rc=$?
  assert_eq 0 "$rc" "agy exit"
  grep -qxF "warning: agy CLI not found on PATH (the launch would fail)" "$TEST_TMP/out" || fail "agy warning: $(cat "$TEST_TMP/out")"
  grep -qxF "warning: not inside a git repository: $PWD (impl would exit 3)" "$TEST_TMP/out" || fail "git warning: $(cat "$TEST_TMP/out")"

  mkdir -p "$repo"
  git -C "$repo" init -b main >/dev/null 2>&1
  printf '#!/bin/bash\nexit 0\n' >"$TEST_TMP/bin/agy"
  chmod +x "$TEST_TMP/bin/agy"
  (cd "$repo" && AI_ORCHESTRATOR_ROOTS_FILE="$roots" PATH="$TEST_TMP/bin:$tools:/usr/bin:/bin" ai_dry --coordinator agy --implementor opencode)
  grep -qxF "warning: allowlist missing: $roots (impl would exit 3)" "$TEST_TMP/out" || fail "allowlist warning: $(cat "$TEST_TMP/out")"
  grep -qxF "warning: repo has no commits; make an initial commit first (impl would exit 2)" "$TEST_TMP/out" || fail "commit warning: $(cat "$TEST_TMP/out")"

  printf '%s\n' "$TEST_TMP/other" >"$roots"
  (cd "$repo" && AI_ORCHESTRATOR_ROOTS_FILE="$roots" PATH="$TEST_TMP/bin:$tools:/usr/bin:/bin" ai_dry --coordinator agy --implementor opencode)
  grep -qxF "warning: repo not allowed: $repo is not under any root in $roots (impl would exit 3)" "$TEST_TMP/out" || fail "not allowed warning: $(cat "$TEST_TMP/out")"

  make_repo "$repo"
  printf '%s\n' "$TEST_TMP" >"$roots"
  (cd "$repo" && AI_ORCHESTRATOR_ROOTS_FILE="$roots" PATH="$TEST_TMP/bin:$tools:/usr/bin:/bin" ai_dry --coordinator agy --implementor opencode)
  if grep -q '^warning: ' "$TEST_TMP/out"; then fail "unexpected warning in allowed repo: $(cat "$TEST_TMP/out")"; fi
}

test_ai_check_reports_ready_and_failure_codes() {
  local rc=0 repo="$TEST_TMP/repo" roots="$TEST_TMP/roots" state="$TEST_TMP/state"
  mkdir -p "$TEST_TMP/bin" "$HOME/.codex" "$HOME/.claude-deepseek"
  make_repo "$repo"
  printf '{}\n' >"$HOME/.claude-deepseek/settings.json"
  cat >"$TEST_TMP/bin/codex" <<'SH'
#!/bin/bash
if [ "${1:-}" = login ]; then
  if [ -f "$HOME/.codex/logged-out" ]; then echo 'Not logged in'; exit 1; fi
  echo 'Logged in using ChatGPT'
  exit 0
fi
exit 0
SH
  cat >"$TEST_TMP/bin/security" <<'SH'
#!/bin/bash
for a in "$@"; do [ "$a" = -w ] && { echo fake-ds-key; exit 0; }; done
exit 0
SH
  cat >"$TEST_TMP/bin/claude" <<'SH'
#!/bin/bash
echo 1.0.0
SH
  chmod +x "$TEST_TMP/bin/codex" "$TEST_TMP/bin/security" "$TEST_TMP/bin/claude"

  rc=0
  (cd "$repo" && AI_ORCHESTRATOR_ROOTS_FILE="$roots" AI_ORCHESTRATOR_STATE_ROOT="$state" PATH="$TEST_TMP/bin:$PATH" \
    "$REPO/bin/ai" --coordinator codex --implementor deepseek --check >"$TEST_TMP/out" 2>"$TEST_TMP/err") || rc=$?
  assert_eq 3 "$rc" "missing allowlist exit: $(cat "$TEST_TMP/out") $(cat "$TEST_TMP/err")"

  printf '%s\n' "$TEST_TMP" >"$roots"
  rc=0
  (cd "$repo" && AI_ORCHESTRATOR_ROOTS_FILE="$roots" AI_ORCHESTRATOR_STATE_ROOT="$state" PATH="$TEST_TMP/bin:$PATH" \
    "$REPO/bin/ai" --coordinator codex --implementor deepseek --check >"$TEST_TMP/out" 2>"$TEST_TMP/err") || rc=$?
  assert_eq 0 "$rc" "ready exit: $(cat "$TEST_TMP/out") $(cat "$TEST_TMP/err")"
  grep -qF '== coordinator: codex ==' "$TEST_TMP/out" || fail "missing coordinator heading"
  grep -qF 'usable: deepseek' "$TEST_TMP/out" || fail "missing usable line"

  : >"$HOME/.codex/logged-out"
  rc=0
  (cd "$repo" && AI_ORCHESTRATOR_ROOTS_FILE="$roots" AI_ORCHESTRATOR_STATE_ROOT="$state" PATH="$TEST_TMP/bin:$PATH" \
    "$REPO/bin/ai" --coordinator codex --implementor deepseek --check >"$TEST_TMP/out" 2>"$TEST_TMP/err") || rc=$?
  assert_eq 4 "$rc" "logged out exit"
  grep -qF 'auth: missing' "$TEST_TMP/out" || fail "missing auth failure line"
  rm -f "$HOME/.codex/logged-out"

  rc=0
  "$REPO/bin/ai" --coordinator codex --implementor deepseek --check --dry-run >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "--check with --dry-run"
}
