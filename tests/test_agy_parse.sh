#!/bin/bash
# shellcheck disable=SC2034,SC2153,SC2154

# shellcheck source=/dev/null
. "$REPO/tests/fake-clis.sh"

AGY_ROOT=$REPO
AGY_FIXTURES="$AGY_ROOT/tests/fixtures/agy"

agy_load() {
  local f
  set -uo pipefail
  PROG=impl
  IMPL_HOME=$AGY_ROOT
  for f in lib/core-lib.sh adapters/agy.sh; do
    [ -f "$AGY_ROOT/$f" ] || fail "missing $f"
    # shellcheck source=/dev/null
    . "$AGY_ROOT/$f" || fail "cannot load $f"
  done
  for f in adapter_check adapter_resolve adapter_quota_precheck adapter_run adapter_parse quota_from_failure; do
    declare -F "$f" >/dev/null || fail "$f is not defined"
  done
  O_SESSION="" O_STATUS="" O_MODELS="" O_FOREIGN=0 O_REPORT="" O_NOTES=""
}

agy_parse() {
  local json=$1 rc=$2 err=${3:-}
  RDIR="$TEST_TMP/round-1"
  mkdir -p "$RDIR"
  cp "$json" "$RDIR/child.out"
  if [ -n "$err" ]; then cp "$err" "$RDIR/stderr.log"; else : >"$RDIR/stderr.log"; fi
  agy_load
  CHILD_RC=$rc
  adapter_parse "$RDIR"
}

agy_assert_fake_bin() {
  agy_find
  assert_eq "$TEST_TMP/bin/agy" "$AGY_BIN" "agy binary is the fake"
}

agy_run_setup() {
  agy_fake
  make_repo "$TEST_TMP/repo"
  mkdir -p "$TEST_TMP/repo/docs"
  printf '@docs/rules.md\n' >"$TEST_TMP/repo/CLAUDE.md"
  printf 'Imported project rule.\n' >"$TEST_TMP/repo/docs/rules.md"
  agy_load
  REPO=$(cd "$TEST_TMP/repo" && pwd -P)
  RULES_FILE="$TEST_TMP/rules.md"
  printf 'Rule one.\n' >"$RULES_FILE"
  CHILD_RULES_FILE="$TEST_TMP/child-rules.md"
  printf 'Child rule.\n' >"$CHILD_RULES_FILE"
  EXTRA_ALLOW=("flutter analyze*")
  adapter_resolve flash low
  agy_assert_fake_bin
  RDIR="$TEST_TMP/round-1"
  mkdir -p "$RDIR"
  printf 'Do it.\n' >"$RDIR/prompt.md"
}

agy_edit_result() {
  jq -c --arg r "$2" 'if .event == "result" then .result |= (. + ($r | fromjson)) else . end' "$1"
}

test_agy_usage() {
  local out
  agy_fake
  agy_load
  agy_assert_fake_bin
  out=$(adapter_usage)
  assert_eq "agy: Gemini Models / Weekly Limit Remaining: 62% left, resets 2026-12-02T08:35:06Z
agy: Gemini Models / Five Hour Limit Remaining: 69% left, resets 2026-11-25T18:35:06Z
agy: Claude and GPT models / Weekly Limit Remaining: 50% left, resets 2026-12-02T12:47:01Z
agy: Claude and GPT models / Five Hour Limit Remaining: 0% left, resets 2026-11-25T17:47:01Z" "$out" "usage"
}

test_agy_usage_disabled() {
  local out
  agy_fake
  cp "$AGY_FIXTURES/usage-disabled.json" "$FAKE_OUT/usage.json"
  agy_load
  agy_assert_fake_bin
  out=$(adapter_usage)
  assert_eq "agy: Gemini Models / Weekly Limit Remaining: 70% left, resets 2026-12-03T07:02:51Z
agy: Gemini Models / Five Hour Limit Remaining: 87% left, resets 2026-11-26T22:02:51Z
agy: Claude and GPT models / Weekly Limit Remaining: 0% left, resets 2026-12-02T12:47:01Z
agy: Claude and GPT models / Five Hour Limit Remaining: disabled" "$out" "usage disabled"
}

test_agy_usage_unreadable() {
  local rc=0 out
  agy_fake
  printf 'not json\n' >"$FAKE_OUT/usage.json"
  agy_load
  out=$(adapter_usage) || rc=$?
  assert_eq 2 "$rc" "exit"
  assert_eq "agy: cannot read /usage" "$out" "output"
}

test_agy_ok() {
  agy_parse "$AGY_FIXTURES/stream-ok.jsonl" 0
  assert_eq ok "$O_STATUS" "status"
  assert_eq 11111111-1111-4111-8111-111111111111 "$O_SESSION" "session"
  assert_eq gemini-3.8-flash-low "$O_MODELS" "models"
  assert_eq 0 "$O_FOREIGN" "foreign"
  case $O_REPORT in "Created [hello.txt]"*) ;; *) fail "report: $O_REPORT" ;; esac
  grep -qx 'agy_status: SUCCESS' <<<"$O_NOTES" || fail "status note: $O_NOTES"
  grep -qx 'duration_s: 6.141883' <<<"$O_NOTES" || fail "duration note: $O_NOTES"
  grep -qx 'tokens: in 20944, cache_read 16721, out 77, thinking 0' <<<"$O_NOTES" || fail "tokens note: $O_NOTES"
  if grep -q '^blocked: \|^WARNING' <<<"$O_NOTES"; then fail "unexpected notes: $O_NOTES"; fi
}

test_agy_resume_ok() {
  agy_parse "$AGY_FIXTURES/stream-resume-ok.jsonl" 0
  assert_eq ok "$O_STATUS" "status"
  assert_eq 11111111-1111-4111-8111-111111111111 "$O_SESSION" "session"
  case $O_REPORT in "Appended \`bye\`"*) ;; *) fail "report: $O_REPORT" ;; esac
}

test_agy_denied_is_failed() {
  agy_parse "$AGY_FIXTURES/stream-denied-command.jsonl" 0 "$AGY_FIXTURES/stream-denied-command.err"
  assert_eq failed "$O_STATUS" "status"
  grep -qx 'denied: command (Bash)' <<<"$O_NOTES" || fail "denied note: $O_NOTES"
  grep -q '^blocked: run_command touch made.txt: permission check failed' <<<"$O_NOTES" || fail "blocked note: $O_NOTES"
  if grep -q '^WARNING: the child hit denied actions' <<<"$O_NOTES"; then fail "warning on failed round"; fi
}

test_agy_outside_write_is_failed() {
  agy_parse "$AGY_FIXTURES/stream-denied-write.jsonl" 0 "$AGY_FIXTURES/stream-denied-write.err"
  assert_eq failed "$O_STATUS" "status"
  grep -qx 'denied: write_file (Edit)' <<<"$O_NOTES" || fail "denied note: $O_NOTES"
  grep -q '^blocked: write_file /Users/example/agy-escape.txt: permission check failed' <<<"$O_NOTES" || fail "blocked note: $O_NOTES"
}

test_agy_spike_stream_denied() {
  agy_parse "$AGY_FIXTURES/stream-denied.jsonl" 0 "$AGY_FIXTURES/stream-denied.err"
  assert_eq failed "$O_STATUS" "status"
  grep -q '^denied: ' <<<"$O_NOTES" || fail "denied note: $O_NOTES"
  grep -q '^blocked: ' <<<"$O_NOTES" || fail "blocked note: $O_NOTES"
}

test_agy_denied_with_report_warns() {
  agy_edit_result "$AGY_FIXTURES/stream-denied-command.jsonl" '{"response": "Done, but touch was denied."}' >"$TEST_TMP/denied-report.jsonl"
  agy_parse "$TEST_TMP/denied-report.jsonl" 0
  assert_eq ok "$O_STATUS" "status"
  grep -qx 'denied: command (Bash)' <<<"$O_NOTES" || fail "denied note: $O_NOTES"
  grep -qx 'WARNING: the child hit denied actions; check its report' <<<"$O_NOTES" || fail "warning: $O_NOTES"
}

test_agy_blocked_notes() {
  local n
  agy_parse "$AGY_FIXTURES/stream-blocked.jsonl" 0
  assert_eq ok "$O_STATUS" "status"
  grep -q '^blocked: run_command git add -A && git commit -m x: permission check failed .*Matches user-config' <<<"$O_NOTES" ||
    fail "deny-rule block note: $O_NOTES"
  grep -qx 'blocked: invoke_subagent: (no error message)' <<<"$O_NOTES" || fail "guard block note: $O_NOTES"
  grep -qx 'WARNING: the child hit blocked actions; review them' <<<"$O_NOTES" || fail "warning: $O_NOTES"
  n=$(grep -c '^blocked: ' <<<"$O_NOTES")
  assert_eq 2 "$n" "blocked note count"
  if grep -q '^denied: ' <<<"$O_NOTES"; then fail "hard blocks reported as soft denies"; fi
}

test_agy_blocked_message_is_cut() {
  local long line
  long=$(printf 'x%.0s' $(seq 1 300))
  jq -c -n --arg c "$long" --arg m "$long" '
    {event: "step_update", step_update: {step_index: 2, state: "ERROR", step_type: "tool", tool_name: "run_command",
      tool_info: {name: "run_command", parameters: {CommandLine: $c}, error: {type: "TOOL_ERROR", message: ("a\nb" + $m)}}}},
    {event: "result", result: {conversation_id: "c1", status: "SUCCESS", response: "done"}}' >"$TEST_TMP/long.jsonl"
  agy_parse "$TEST_TMP/long.jsonl" 0
  line=$(grep '^blocked: ' <<<"$O_NOTES")
  assert_eq "blocked: run_command ${long:0:120}: a b${long:0:157}" "$line" "cut note"
}

test_agy_quota() {
  agy_parse "$AGY_FIXTURES/stream-quota.jsonl" 0 "$AGY_FIXTURES/stream-quota.err"
  assert_eq quota "$O_STATUS" "status"
  grep -qx 'quota_reset: Resets in 2h6m5s' <<<"$O_NOTES" || fail "reset note: $O_NOTES"
  grep -qx 'agy_status: ERROR' <<<"$O_NOTES" || fail "status note: $O_NOTES"
  grep -q '^child_error: Third-party quota reached' <<<"$O_NOTES" || fail "error note: $O_NOTES"
  grep -q '^AGY_ERROR: ' <<<"$O_NOTES" || fail "AGY_ERROR note: $O_NOTES"
}

test_agy_quota_from_result_only() {
  agy_parse "$AGY_FIXTURES/stream-quota.jsonl" 0
  assert_eq quota "$O_STATUS" "status"
}

test_agy_ok_mentioning_quota_stays_ok() {
  agy_edit_result "$AGY_FIXTURES/stream-ok.jsonl" '{"response": "Handled RESOURCE_EXHAUSTED and code 429 when quota reached."}' >"$TEST_TMP/ok-quota.jsonl"
  agy_parse "$TEST_TMP/ok-quota.jsonl" 0 "$AGY_FIXTURES/stream-quota.err"
  assert_eq ok "$O_STATUS" "status"
}

test_agy_error_not_quota() {
  agy_edit_result "$AGY_FIXTURES/stream-ok.jsonl" '{"status": "ERROR", "error": "something broke"}' >"$TEST_TMP/err.jsonl"
  agy_parse "$TEST_TMP/err.jsonl" 0
  assert_eq failed "$O_STATUS" "status"
  grep -qx 'child_error: something broke' <<<"$O_NOTES" || fail "error note: $O_NOTES"
}

test_agy_nonzero_exit_fails() {
  agy_parse "$AGY_FIXTURES/stream-ok.jsonl" 1
  assert_eq failed "$O_STATUS" "status"
}

test_agy_blank_response_warns() {
  agy_edit_result "$AGY_FIXTURES/stream-ok.jsonl" '{"response": "  \n"}' >"$TEST_TMP/blank.jsonl"
  agy_parse "$TEST_TMP/blank.jsonl" 0
  assert_eq ok "$O_STATUS" "status"
  grep -qxF 'WARNING: the child finished with an empty report' <<<"$O_NOTES" || fail "warning: $O_NOTES"
}

test_agy_denied_without_report_names_why() {
  agy_parse "$AGY_FIXTURES/stream-denied-write.jsonl" 0
  assert_eq failed "$O_STATUS" "status"
  grep -qxF 'ERROR: the child stopped at a denied action and gave no report' <<<"$O_NOTES" || fail "error note: $O_NOTES"
  if grep -q 'empty report' <<<"$O_NOTES"; then fail "empty report warning on a failed round: $O_NOTES"; fi
}

test_agy_no_result_event() {
  head -n 3 "$AGY_FIXTURES/stream-blocked.jsonl" >"$TEST_TMP/cut.jsonl"
  printf '{"event":"step_upd' >>"$TEST_TMP/cut.jsonl"
  agy_parse "$TEST_TMP/cut.jsonl" 0
  assert_eq failed "$O_STATUS" "status"
  assert_eq "" "$O_REPORT" "report"
  assert_eq gemini-3.8-flash-low "$O_MODELS" "models"
  assert_eq 22222222-2222-4222-8222-222222222222 "$O_SESSION" "session from init"
  assert_eq 1 "$O_INCOMPLETE" "cut stream is incomplete"
  grep -qx 'ERROR: no result event' <<<"$O_NOTES" || fail "notes: $O_NOTES"
  grep -qxF 'ERROR: 1 unparsable lines in child.out (first: {"event":"step_upd)' <<<"$O_NOTES" || fail "bad line note: $O_NOTES"
  printf 'not json at all\n' >"$TEST_TMP/bad.jsonl"
  agy_parse "$TEST_TMP/bad.jsonl" 0
  assert_eq failed "$O_STATUS" "status"
  assert_eq 0 "$O_INCOMPLETE" "no event means not started"
  grep -qx 'ERROR: no result event' <<<"$O_NOTES" || fail "notes: $O_NOTES"
  : >"$TEST_TMP/empty.jsonl"
  agy_parse "$TEST_TMP/empty.jsonl" 0
  assert_eq failed "$O_STATUS" "empty status"
  assert_eq 0 "$O_INCOMPLETE" "empty output is not incomplete"
  assert_eq "" "$O_SESSION" "empty output has no session"
}

test_agy_junk_after_result_fails() {
  local long
  long=$(printf 'x%.0s' $(seq 1 200))
  { cat "$AGY_FIXTURES/stream-ok.jsonl"; printf 'warning: %s\n' "$long"; printf '{"event":"step_upd\n'; } >"$TEST_TMP/junk.jsonl"
  agy_parse "$TEST_TMP/junk.jsonl" 0
  assert_eq failed "$O_STATUS" "status"
  assert_eq 0 "$O_INCOMPLETE" "a result was read, so not incomplete"
  grep -qxF "ERROR: 2 unparsable lines in child.out (first: $(printf 'warning: %s' "$long" | cut -c1-120))" <<<"$O_NOTES" ||
    fail "bad line note: $O_NOTES"
}

test_agy_model_check() {
  agy_edit_result "$AGY_FIXTURES/stream-ok.jsonl" '{}' >"$TEST_TMP/ok.jsonl"
  A_MODEL=gemini-3.8-flash-high
  agy_parse "$TEST_TMP/ok.jsonl" 0
  assert_eq ok "$O_STATUS" "same base id, other effort"
  assert_eq 0 "$O_FOREIGN" "same base id is not foreign"
  A_MODEL=gemini-3.8-flash
  agy_parse "$TEST_TMP/ok.jsonl" 0
  assert_eq 0 "$O_FOREIGN" "a pick without an effort suffix is not foreign"
  A_MODEL=gemini-4-neon-high
  agy_parse "$TEST_TMP/ok.jsonl" 0
  assert_eq 1 "$O_FOREIGN" "other base id is foreign"
  assert_eq gemini-3.8-flash-low "$O_MODELS" "models"
  grep -qxF 'ERROR: agy ran model gemini-3.8-flash-low, not gemini-4-neon-high' <<<"$O_NOTES" || fail "foreign note: $O_NOTES"
  grep -v '"event":"init"' "$AGY_FIXTURES/stream-ok.jsonl" >"$TEST_TMP/no-init.jsonl"
  agy_parse "$TEST_TMP/no-init.jsonl" 0
  assert_eq ok "$O_STATUS" "no init status"
  assert_eq unconfirmed "$O_MODELS" "no init models"
  assert_eq 0 "$O_FOREIGN" "no init is not foreign"
  grep -qxF 'WARNING: agy did not report its model; cannot confirm it' <<<"$O_NOTES" || fail "unconfirmed warning: $O_NOTES"
  unset A_MODEL
}

test_agy_precheck() {
  local rc out
  agy_fake
  agy_load
  A_MODEL=claude-opus-5-5-high
  rc=0
  out=$(adapter_quota_precheck) || rc=$?
  agy_assert_fake_bin
  assert_eq 9 "$rc" "claude precheck"
  assert_eq "quota: exhausted (Claude and GPT models, Five Hour Limit Remaining), resets 2026-11-25T17:47:01Z" "$out" "claude message"
  A_MODEL=gemini-4-neon-high
  rc=0
  out=$(adapter_quota_precheck) || rc=$?
  assert_eq 0 "$rc" "gemini precheck"
  assert_eq "" "$out" "gemini message"
}

test_agy_precheck_disabled() {
  local rc out
  agy_fake
  cp "$AGY_FIXTURES/usage-disabled.json" "$FAKE_OUT/usage.json"
  agy_load
  A_MODEL=claude-opus-5-5-high
  rc=0
  out=$(adapter_quota_precheck) || rc=$?
  agy_assert_fake_bin
  assert_eq 9 "$rc" "claude disabled precheck"
  assert_eq "quota: exhausted (Claude and GPT models, Weekly Limit Remaining), resets 2026-12-02T12:47:01Z" "$out" "claude disabled message"
  A_MODEL=gemini-4-neon-high
  rc=0
  out=$(adapter_quota_precheck) || rc=$?
  assert_eq 0 "$rc" "gemini disabled precheck"
  assert_eq "" "$out" "gemini disabled message"
  jq '.command.data.groups[1].buckets |= reverse' "$AGY_FIXTURES/usage-disabled.json" >"$FAKE_OUT/usage.json"
  A_MODEL=claude-opus-5-5-high
  rc=0
  out=$(adapter_quota_precheck) || rc=$?
  assert_eq 9 "$rc" "disabled first precheck"
  assert_eq "quota: exhausted (Claude and GPT models, Five Hour Limit Remaining), resets 2026-12-02T12:47:01Z" "$out" "disabled first message"
  jq '.command.data.groups[1].buckets[0].remaining_fraction = 0.5' "$AGY_FIXTURES/usage-disabled.json" >"$FAKE_OUT/usage.json"
  A_MODEL=claude-opus-5-5-high
  rc=0
  out=$(adapter_quota_precheck) || rc=$?
  assert_eq 9 "$rc" "disabled with active weekly precheck"
  assert_eq "quota: exhausted (Claude and GPT models, Five Hour Limit Remaining), resets unknown" "$out" "disabled unknown reset"
}

test_agy_precheck_unparseable() {
  local rc out
  agy_fake
  agy_load
  printf 'garbage\n' >"$FAKE_OUT/usage.json"
  A_MODEL=claude-opus-5-5-high
  rc=0
  out=$(adapter_quota_precheck) || rc=$?
  assert_eq 0 "$rc" "unparseable precheck"
  assert_eq "quota: unknown (cannot read agy /usage)" "$out" "unparseable message"
}

test_agy_precheck_missing_group() {
  local rc out
  agy_fake
  agy_load
  jq '.command.data.groups |= map(select(.name != "Claude and GPT models"))' "$AGY_FIXTURES/usage.json" >"$FAKE_OUT/usage.json"
  A_MODEL=claude-opus-5-5-high
  rc=0
  out=$(adapter_quota_precheck) || rc=$?
  assert_eq 0 "$rc" "missing group precheck"
  assert_eq "quota: unknown (no Claude and GPT models group in agy /usage)" "$out" "missing group message"
}

agy_usage_calls() {
  if [ -f "$FAKE_OUT/usage-calls" ]; then wc -l <"$FAKE_OUT/usage-calls" | tr -d ' '; else echo 0; fi
}

test_agy_probe_reused() {
  local rc
  agy_fake
  agy_load
  agy_install_guard
  adapter_check >"$TEST_TMP/check.out"
  grep -qx 'auth: ok' "$TEST_TMP/check.out" || fail "auth line: $(cat "$TEST_TMP/check.out")"
  A_MODEL=claude-opus-5-5-high
  rc=0
  adapter_quota_precheck >"$TEST_TMP/precheck.out" || rc=$?
  assert_eq 9 "$rc" "precheck after check"
  agy_load
  A_MODEL=gemini-4-neon-high
  adapter_quota_precheck >"$TEST_TMP/precheck.out"
  assert_eq 1 "$(agy_usage_calls)" "usage calls"
}

test_agy_run_clears_probe() {
  agy_run_setup
  adapter_quota_precheck >"$TEST_TMP/precheck.out"
  adapter_run "$RDIR" ""
  adapter_quota_precheck >"$TEST_TMP/precheck.out"
  assert_eq 2 "$(agy_usage_calls)" "usage calls"
}

agy_assert_quota_unknown() {
  local rc out
  rc=0
  out=$(adapter_check) || rc=$?
  assert_eq 0 "$rc" "check rc ($1)"
  grep -qx 'quota: unknown (cannot read agy /usage; auth not confirmed)' <<<"$out" || fail "quota line ($1): $out"
  if grep -q '^auth: missing' <<<"$out"; then fail "auth reported missing ($1): $out"; fi
  A_MODEL=claude-opus-5-5-high
  rc=0
  out=$(adapter_quota_precheck) || rc=$?
  assert_eq 0 "$rc" "precheck rc ($1)"
  assert_eq "quota: unknown (cannot read agy /usage)" "$out" "precheck message ($1)"
}

test_agy_usage_unreadable_is_not_auth() {
  agy_fake
  agy_load
  agy_install_guard
  touch "$FAKE_OUT/usage-timeout"
  agy_assert_quota_unknown timeout
  rm "$FAKE_OUT/usage-timeout"
  printf 'garbage\n' >"$FAKE_OUT/usage.json"
  agy_assert_quota_unknown garbage
  printf '{"conversation_id":"","status":"ERROR","response":"","error":"deadline exceeded"}\n' >"$FAKE_OUT/usage.json"
  agy_assert_quota_unknown error
}

agy_resolve_fails() {
  local rc=0
  : >"$TEST_TMP/resolve.err"
  adapter_resolve "$1" "$2" 2>"$TEST_TMP/resolve.err" || rc=$?
  assert_eq 2 "$rc" "resolve rc for [$1 $2]"
  grep -q "^impl: " "$TEST_TMP/resolve.err" || fail "no reason for [$1 $2]: $(cat "$TEST_TMP/resolve.err")"
}

test_agy_resolve_returns_2() {
  local bad
  agy_fake
  agy_load
  for bad in gemini-pro-orchestrator gemini-pro-orchestrator-neon unknown sonnet "neon;x" "neon x" ""; do
    agy_resolve_fails "$bad" low
  done
  agy_resolve_fails neon extreme
  touch "$FAKE_OUT/models-fail"
  agy_resolve_fails neon low
  grep -q 'cannot list agy models' "$TEST_TMP/resolve.err" || fail "list reason: $(cat "$TEST_TMP/resolve.err")"
  # shellcheck disable=SC2329
  agy_find() { return 1; }
  agy_resolve_fails neon low
  grep -q 'agy not found' "$TEST_TMP/resolve.err" || fail "missing reason: $(cat "$TEST_TMP/resolve.err")"
}

test_agy_run_without_agy() {
  agy_run_setup
  # shellcheck disable=SC2329
  agy_find() { return 1; }
  adapter_run "$RDIR" ""
  assert_eq 2 "$CHILD_RC" "child rc"
  assert_no_file "$FAKE_OUT/argv"
}

test_agy_check_outdated_guard() {
  local rc out
  agy_fake
  agy_load
  agy_install_guard
  cp "$AGY_ROOT/agy/child-guard.sh" "$TEST_TMP/old-guard.sh"
  printf '\n' >>"$TEST_TMP/old-guard.sh"
  jq --arg c "$TEST_TMP/old-guard.sh" '."ai-impl-child-guard".PreToolUse[0].hooks[0].command = $c' \
    "$HOME/.gemini/config/hooks.json" >"$TEST_TMP/hooks.json"
  mv "$TEST_TMP/hooks.json" "$HOME/.gemini/config/hooks.json"
  rc=0
  out=$(adapter_check) || rc=$?
  assert_eq 2 "$rc" "check with outdated guard"
  grep -qx 'child guard: outdated (run install.sh)' <<<"$out" || fail "guard line: $out"
}

test_agy_resolve() {
  local rc bad
  agy_fake
  agy_load
  adapter_resolve neon high
  agy_assert_fake_bin
  assert_eq gemini-4-neon-high "$A_MODEL" "neon high"
  assert_eq "" "$A_EFFORT_NOTE" "neon high note"
  adapter_resolve neon max
  assert_eq gemini-4-neon-xhigh "$A_MODEL" "neon max"
  assert_eq "variant xhigh" "$A_EFFORT_NOTE" "neon max note"
  adapter_resolve flash xhigh
  assert_eq gemini-3.8-flash-high "$A_MODEL" "flash xhigh"
  assert_eq "variant high" "$A_EFFORT_NOTE" "flash xhigh note"
  adapter_resolve carbon max
  assert_eq gemini-4-carbon-high "$A_MODEL" "carbon max"
  adapter_resolve opus low
  assert_eq claude-opus-5-5-low "$A_MODEL" "opus low"
  adapter_resolve gpt-oss low
  assert_eq gpt-oss-120b-medium "$A_MODEL" "gpt-oss low"
  assert_eq "variant medium" "$A_EFFORT_NOTE" "gpt-oss note"
  adapter_resolve gemini-4-carbon-low high
  assert_eq gemini-4-carbon-low "$A_MODEL" "full id"
  assert_eq "variant low" "$A_EFFORT_NOTE" "full id note"
  for bad in gemini-pro-orchestrator gemini-pro-orchestrator-neon orchestrator unknown sonnet "neon;x" "neon x" "gemini-4-neon-high*" ""; do
    rc=0
    (adapter_resolve "$bad" low) 2>/dev/null || rc=$?
    assert_eq 2 "$rc" "bad model [$bad]"
  done
}

test_agy_settings_json() {
  local s
  agy_run_setup
  adapter_run "$RDIR" ""
  s="$RDIR/agy-settings.json"
  assert_file "$s"
  assert_eq request-review "$(jq -r .toolPermission "$s")" "toolPermission"
  assert_eq false "$(jq -r .allowNonWorkspaceAccess "$s")" "allowNonWorkspaceAccess"
  assert_eq false "$(jq -r .useG1Credits "$s")" "useG1Credits"
  for rule in "command(git commit)" "command(git add)" "command(rm)" "command(git -C)" "write_file(.git/)" "write_file(.agents/)" \
      "write_file(.claude/)" "write_file(.gemini/)" "write_file(.opencode/)" "mcp(*)" "read_url(*)"; do
    jq -e --arg r "$rule" '.permissions.deny | index($r)' "$s" >/dev/null || fail "deny missing $rule"
  done
  for rule in "command(git status)" "command(rg)" "command(flutter analyze)"; do
    jq -e --arg r "$rule" '.permissions.allow | index($r)' "$s" >/dev/null || fail "allow missing $rule"
  done
  if jq -e '.. | strings | select(test("always-proceed"))' "$s" >/dev/null; then fail "always-proceed in settings"; fi
}

test_agy_child_env() {
  local argv
  agy_run_setup
  AI_COORDINATOR=codex AI_IMPL_CHAIN=agy AI_COORDINATOR_MODEL=x
  export AI_COORDINATOR AI_IMPL_CHAIN AI_COORDINATOR_MODEL
  GIT_DIR=/tmp/x adapter_run "$RDIR" "prev-conv"
  assert_eq 0 "$CHILD_RC" "child rc"
  assert_child_git_env "$FAKE_OUT"
  grep -qx 'AI_IMPL_CHILD=1' "$FAKE_OUT/env" || fail "AI_IMPL_CHILD missing"
  grep -qx "AI_IMPL_SETTINGS=$RDIR/impl-settings.json" "$FAKE_OUT/env" || fail "AI_IMPL_SETTINGS missing"
  grep -qx "AI_IMPL_PROTECTED=$AGY_ROOT/config/protected-paths" "$FAKE_OUT/env" || fail "AI_IMPL_PROTECTED missing"
  grep -qx 'TERM=dumb' "$FAKE_OUT/env" || fail "TERM not dumb"
  if grep -q '^AI_COORDINATOR' "$FAKE_OUT/env"; then fail "AI_COORDINATOR leaked"; fi
  if grep -q '^AI_IMPL_CHAIN=' "$FAKE_OUT/env"; then fail "AI_IMPL_CHAIN leaked"; fi
  assert_eq "$REPO" "$(cat "$FAKE_OUT/pwd")" "child cwd"
  argv=$(paste -sd ' ' "$FAKE_OUT/argv")
  for want in "--disable-slash-commands" "--settings $RDIR/agy-settings.json" "--model gemini-3.8-flash-low" \
      "--mode accept-edits" "--output-format stream-json" "--print-timeout 120m" "--conversation prev-conv"; do
    case $argv in *"$want"*) ;; *) fail "argv lacks [$want]: $argv" ;; esac
  done
  assert_eq 1 "$(grep -cx -- '--mode' "$FAKE_OUT/argv")" "mode flag count"
  case $argv in *"--mode auto"*|*"--mode=auto"*) fail "auto passed as mode: $argv" ;; esac
  if grep -qxF 'auto' "$FAKE_OUT/argv"; then fail "auto passed as argument: $argv"; fi
  case $argv in *dangerously*) fail "dangerous flag: $argv" ;; esac
  assert_eq "-p" "$(sed -n 1p "$FAKE_OUT/argv")" "first arg"
  assert_eq "Rule one.
Child rule.

# Project instructions

## CLAUDE.md

Imported project rule.

# Task

Do it." "$(sed -n '2,/^Do it\.$/p' "$FAKE_OUT/argv")" "prompt text"
  adapter_parse "$RDIR"
  assert_eq ok "$O_STATUS" "status"
}

test_agy_run_without_session() {
  agy_run_setup
  IMPL_ROUND_TIMEOUT=61 adapter_run "$RDIR" ""
  if grep -qx -- '--conversation' "$FAKE_OUT/argv"; then fail "conversation flag without session"; fi
  assert_eq 2m "$(sed -n '/^--print-timeout$/{n;p;}' "$FAKE_OUT/argv")" "timeout rounded up to minutes"
}

test_agy_check_requires_guard() {
  local rc out
  agy_fake
  agy_load
  rc=0
  out=$(adapter_check) || rc=$?
  agy_assert_fake_bin
  assert_eq 2 "$rc" "check without guard"
  grep -qx 'auth: ok' <<<"$out" || fail "auth line: $out"
  grep -qx 'child guard: missing (run install.sh)' <<<"$out" || fail "guard line: $out"
  agy_install_guard
  rc=0
  out=$(adapter_check) || rc=$?
  assert_eq 0 "$rc" "check with guard"
  grep -qx 'child guard: installed' <<<"$out" || fail "guard line: $out"
}

test_agy_check_auth_missing() {
  local rc out
  agy_fake
  agy_load
  agy_install_guard
  printf '{"conversation_id":"","status":"ERROR","response":"","error":"authentication required"}\n' >"$FAKE_OUT/usage.json"
  rc=0
  out=$(adapter_check) || rc=$?
  assert_eq 4 "$rc" "check without auth"
  grep -qx 'auth: missing (run agy once interactively)' <<<"$out" || fail "auth line: $out"
  rc=0
  out=$(adapter_usage) || rc=$?
  assert_eq 2 "$rc" "usage without auth"
  assert_eq "agy: auth missing (run agy once interactively)" "$out" "usage auth line"
}

test_agy_check_auth_missing_on_stderr() {
  local rc out
  agy_fake
  agy_load
  agy_install_guard
  touch "$FAKE_OUT/usage-auth-stderr"
  rc=0
  out=$(adapter_check) || rc=$?
  assert_eq 4 "$rc" "check with auth error on stderr"
  grep -qx 'auth: missing (run agy once interactively)' <<<"$out" || fail "auth line: $out"
}

test_agy_check_quoted_guard() {
  local rc out dir="$TEST_TMP/it's a dir"
  agy_fake
  agy_load
  mkdir -p "$dir" "$HOME/.gemini/config"
  cp "$AGY_ROOT/agy/child-guard.sh" "$dir/child-guard.sh"
  jq -n --arg c "'$TEST_TMP/it'\\''s a dir/child-guard.sh'" \
    '{"ai-impl-child-guard": {PreToolUse: [{matcher: "*", hooks: [{type: "command", command: $c}]}]}}' \
    >"$HOME/.gemini/config/hooks.json"
  rc=0
  out=$(adapter_check) || rc=$?
  assert_eq 0 "$rc" "check with a quoted guard"
  grep -qx 'child guard: installed' <<<"$out" || fail "guard line: $out"
}

test_agy_impl_settings_keep_exact_patterns() {
  local s
  agy_run_setup
  EXTRA_ALLOW=("flutter analyze*" "make lint")
  adapter_run "$RDIR" ""
  s="$RDIR/impl-settings.json"
  assert_eq '["flutter analyze*","make lint"]' "$(jq -c .allowPatterns "$s")" "patterns kept as given"
  jq -e '.permissions.allow | index("command(flutter analyze)")' "$s" >/dev/null || fail "prefix rule missing: $(cat "$s")"
  if jq -e '.permissions.allow | index("command(make lint)")' "$s" >/dev/null; then fail "exact pattern in the prefix rules: $(cat "$s")"; fi
  jq -e '.permissions.allow | index("command(make lint)")' "$RDIR/agy-settings.json" >/dev/null || fail "agy settings lack make lint"
  assert_eq null "$(jq -c .allowPatterns "$RDIR/agy-settings.json")" "agy settings have only agy keys"
  assert_eq "$(jq -c .permissions.deny "$RDIR/agy-settings.json")" "$(jq -c .permissions.deny "$s")" "same deny rules"
  for d in .git .claude .codex .gemini .opencode .agents .agent _agents _agent .aws .mcp.json opencode.json opencode.jsonc .cursor; do
    jq -e --arg r "write_file($d/)" '.permissions.deny | index($r)' "$s" >/dev/null || fail "deny missing write_file($d/)"
  done
}

test_agy_prompt_too_large_fails_before_exec() {
  local big
  agy_run_setup
  big="$TEST_TMP/big.md"
  head -c 1153434 /dev/zero | tr '\0' 'a' >"$big"
  cat "$big" >>"$RDIR/prompt.md"
  adapter_run "$RDIR" ""
  assert_eq 2 "$CHILD_RC" "child rc"
  assert_no_file "$FAKE_OUT/argv"
  CHILD_RC=2
  adapter_parse "$RDIR"
  assert_eq failed "$O_STATUS" "status"
  assert_eq 0 "$O_INCOMPLETE" "never started"
  grep -qE '^ERROR: the agy prompt is too large: argv and env are [0-9]+ bytes, over the limit of 921600 bytes \(900 KiB\)\.' <<<"$O_NOTES" ||
    fail "size note: $O_NOTES"
}
