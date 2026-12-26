#!/bin/bash
# shellcheck disable=SC2034,SC2153,SC2154

# shellcheck source=/dev/null
. "$REPO/tests/fake-clis.sh"

DS_ROOT=$REPO
DS_FIXTURES="$DS_ROOT/tests/fixtures/deepseek"

ds_load() {
  local f
  set -uo pipefail
  PROG=impl
  IMPL_HOME=$DS_ROOT
  for f in lib/core-lib.sh adapters/deepseek.sh; do
    [ -f "$DS_ROOT/$f" ] || fail "missing $f"
    # shellcheck source=/dev/null
    . "$DS_ROOT/$f" || fail "cannot load $f"
  done
  for f in adapter_check adapter_resolve adapter_quota_precheck adapter_run adapter_parse quota_from_failure; do
    declare -F "$f" >/dev/null || fail "$f is not defined"
  done
  O_SESSION="" O_STATUS="" O_MODELS="" O_FOREIGN=0 O_REPORT="" O_NOTES="" O_EXIT_HINT=""
}

ds_parse() {
  local json=$1 rc=$2 err=${3:-}
  RDIR="$TEST_TMP/round-1"
  mkdir -p "$RDIR"
  cp "$json" "$RDIR/child.out"
  if [ -n "$err" ]; then cp "$err" "$RDIR/stderr.log"; else : >"$RDIR/stderr.log"; fi
  ds_load
  CHILD_RC=$rc
  adapter_parse "$RDIR"
}

test_deepseek_ok() {
  local sid
  sid=$(jq -r .session_id "$DS_FIXTURES/ok-1.json")
  ds_parse "$DS_FIXTURES/ok-1.json" 0
  assert_eq ok "$O_STATUS" "status"
  assert_eq "$sid" "$O_SESSION" "session"
  case $O_MODELS in deepseek*) ;; *) fail "models: $O_MODELS" ;; esac
  assert_eq 0 "$O_FOREIGN" "foreign"
  grep -q '^est_deepseek_cost_usd' <<<"$O_NOTES" || fail "cost line missing: $O_NOTES"
  grep -q '^tokens deepseek-flash' <<<"$O_NOTES" || fail "tokens line missing"
  grep -qx 'is_error: false' <<<"$O_NOTES" || fail "is_error line missing"
  grep -q '^## Report' <<<"$O_REPORT" || fail "report: $O_REPORT"
}

ds_cost_for() {
  jq -n -c --argjson u "$1" '{type:"result",is_error:false,session_id:"s1",result:"done",modelUsage:$u}' >"$TEST_TMP/cost.json"
  ds_parse "$TEST_TMP/cost.json" 0
}

test_deepseek_cost_complete() {
  ds_cost_for '{"deepseek-flash[1m]":{"inputTokens":1000000,"outputTokens":0,"cacheReadInputTokens":0}}'
  grep -qE '^est_deepseek_cost_usd \(session so far, peak prices\): [0-9.]+$' <<<"$O_NOTES" || fail "total: $O_NOTES"
  grep -qx 'est_deepseek_complete: true' <<<"$O_NOTES" || fail "complete: $O_NOTES"
}

test_deepseek_cost_unknown_when_unpriced() {
  ds_cost_for '{"deepseek-flash[1m]":{"inputTokens":1000000,"outputTokens":0,"cacheReadInputTokens":0},"deepseek-mystery":{"inputTokens":5,"outputTokens":5,"cacheReadInputTokens":0}}'
  grep -qx 'est_deepseek_cost_usd (session so far, peak prices): unknown' <<<"$O_NOTES" || fail "total: $O_NOTES"
  grep -qE '^est_deepseek_priced_usd \(session so far, peak prices\): [0-9.]+$' <<<"$O_NOTES" || fail "priced: $O_NOTES"
  grep -qx 'est_deepseek_complete: false' <<<"$O_NOTES" || fail "complete: $O_NOTES"
}

test_deepseek_ok_second_fixture() {
  ds_parse "$DS_FIXTURES/ok-2.json" 0
  assert_eq ok "$O_STATUS" "status"
  assert_eq "deepseek-v4-pro[1m]" "$O_MODELS" "models"
  assert_eq "$(jq -r .session_id "$DS_FIXTURES/ok-2.json")" "$O_SESSION" "session"
}

test_deepseek_ok_mentions_rate_limit() {
  ds_parse "$DS_FIXTURES/ok-mentions-rate-limit.json" 0
  assert_eq ok "$O_STATUS" "status"
}

test_deepseek_quota() {
  ds_parse "$DS_FIXTURES/quota.json" 1 "$DS_FIXTURES/quota.err"
  assert_eq quota "$O_STATUS" "status"
}

test_deepseek_quota_from_result_only() {
  ds_parse "$DS_FIXTURES/quota.json" 1
  assert_eq quota "$O_STATUS" "status"
}

test_deepseek_failed_line_402_not_quota() {
  jq '.is_error = true | .result = "Some other error"' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/failed.json"
  ds_parse "$TEST_TMP/failed.json" 1 "$DS_FIXTURES/failed-line-402.err"
  assert_eq failed "$O_STATUS" "status"
}

test_deepseek_failed_mentions_rate_limit() {
  jq '.is_error = true | .result = "The rate limit tests still fail with 429 responses"' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/failed.json"
  ds_parse "$TEST_TMP/failed.json" 1
  assert_eq failed "$O_STATUS" "status"
}

test_deepseek_quota_429_from_stderr() {
  jq '.is_error = true | .result = "Some other error"' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/failed.json"
  printf 'API Error: 429 {"error":{"message":"Rate limit reached"}}\n' >"$TEST_TMP/429.err"
  ds_parse "$TEST_TMP/failed.json" 1 "$TEST_TMP/429.err"
  assert_eq quota "$O_STATUS" "status"
}

test_deepseek_quota_from_api_error_status() {
  jq '.is_error = true | .api_error_status = 429 | .result = "Request rejected"' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/failed.json"
  ds_parse "$TEST_TMP/failed.json" 1
  assert_eq quota "$O_STATUS" "status"
}

test_deepseek_report_quoting_api_error_not_quota() {
  local msg
  for msg in "Fixed the retry. The app still shows API Error: 429 on login." "Checkout fails with Insufficient Balance from the payment API."; do
    jq --arg m "$msg" '.is_error = true | .result = $m' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/failed.json"
    ds_parse "$TEST_TMP/failed.json" 1
    assert_eq failed "$O_STATUS" "status for [$msg]"
  done
}

test_deepseek_stderr_quoting_api_error_not_quota() {
  jq '.is_error = true | .result = "Some other error"' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/failed.json"
  printf 'app.log: request failed: API Error: 429\n' >"$TEST_TMP/app.err"
  ds_parse "$TEST_TMP/failed.json" 1 "$TEST_TMP/app.err"
  assert_eq failed "$O_STATUS" "status"
}

test_deepseek_auth_failure_hints_credentials() {
  ds_parse "$DS_FIXTURES/auth.json" 1
  assert_eq failed "$O_STATUS" "status"
  assert_eq 4 "$O_EXIT_HINT" "exit hint"
}

test_deepseek_auth_failure_shapes() {
  local filter
  for filter in \
    '.result = "Authentication Fails, Your api key: ****a1b2 is invalid" | .api_error_status = null' \
    '.result = "API Error: 401 {\"error\":{\"type\":\"authentication_error\"}}" | .api_error_status = null' \
    '.result = "Invalid API key · Fix external API key" | .api_error_status = null' \
    '.result = "Request failed"'; do
    jq "$filter" "$DS_FIXTURES/auth.json" >"$TEST_TMP/auth.json"
    ds_parse "$TEST_TMP/auth.json" 1
    assert_eq failed "$O_STATUS" "status for [$filter]"
    assert_eq 4 "$O_EXIT_HINT" "exit hint for [$filter]"
  done
}

test_deepseek_auth_failure_from_stderr() {
  jq '{session_id}' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/partial.json"
  ds_parse "$TEST_TMP/partial.json" 1 "$DS_FIXTURES/auth.err"
  assert_eq failed "$O_STATUS" "status"
  assert_eq 4 "$O_EXIT_HINT" "exit hint"
}

test_deepseek_report_quoting_401_is_plain_failure() {
  local msg
  for msg in "Tests fail: the endpoint returned 401 Unauthorized" "Login still shows API Error: 401 for bad passwords."; do
    jq --arg m "$msg" '.is_error = true | .result = $m' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/failed.json"
    ds_parse "$TEST_TMP/failed.json" 1
    assert_eq failed "$O_STATUS" "status for [$msg]"
    assert_eq "" "$O_EXIT_HINT" "exit hint for [$msg]"
  done
  jq '.is_error = true | .result = "Some other error"' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/failed.json"
  printf 'app.log: request failed: API Error: 401\n' >"$TEST_TMP/app.err"
  ds_parse "$TEST_TMP/failed.json" 1 "$TEST_TMP/app.err"
  assert_eq "" "$O_EXIT_HINT" "stderr quoting 401"
  jq '.result = "Added handling for API Error: 401 responses"' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/ok.json"
  ds_parse "$TEST_TMP/ok.json" 0
  assert_eq ok "$O_STATUS" "ok report quoting 401"
  assert_eq "" "$O_EXIT_HINT" "exit hint for an ok report"
}

test_deepseek_failed_not_quota() {
  jq '.is_error = true | .result = "Some other error"' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/failed.json"
  ds_parse "$TEST_TMP/failed.json" 1
  assert_eq failed "$O_STATUS" "status"
}

test_deepseek_is_error_with_zero_exit_fails() {
  jq '.is_error = true | .result = "Some other error"' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/failed.json"
  ds_parse "$TEST_TMP/failed.json" 0
  assert_eq failed "$O_STATUS" "status"
}

test_deepseek_invalid_json() {
  printf 'not json at all\n' >"$TEST_TMP/bad.json"
  ds_parse "$TEST_TMP/bad.json" 0
  assert_eq failed "$O_STATUS" "status"
  assert_eq "" "$O_REPORT" "report"
  assert_eq unconfirmed "$O_MODELS" "models"
  grep -q '^ERROR: child output is not valid JSON' <<<"$O_NOTES" || fail "notes: $O_NOTES"
}

test_deepseek_session_only_is_incomplete() {
  jq '{session_id}' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/partial.json"
  ds_parse "$TEST_TMP/partial.json" 0
  assert_eq failed "$O_STATUS" "status"
  assert_eq "" "$O_SESSION" "session"
  grep -q '^ERROR: child output is incomplete: no result object' <<<"$O_NOTES" || fail "notes: $O_NOTES"
}

test_deepseek_unfinished_result_fails() {
  local filter
  for filter in '.subtype = "error_max_turns"' 'del(.subtype)' 'del(.is_error)'; do
    jq "$filter" "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/unfinished.json"
    ds_parse "$TEST_TMP/unfinished.json" 0
    assert_eq failed "$O_STATUS" "status for [$filter]"
    grep -q '^ERROR: child output is incomplete: the result is not a finished success' <<<"$O_NOTES" || fail "notes for [$filter]: $O_NOTES"
  done
}

test_deepseek_quota_from_stderr_without_result() {
  jq '{session_id}' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/partial.json"
  ds_parse "$TEST_TMP/partial.json" 1 "$DS_FIXTURES/quota.err"
  assert_eq quota "$O_STATUS" "status"
}

test_deepseek_missing_model_usage() {
  jq 'del(.modelUsage)' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/nomu.json"
  ds_parse "$TEST_TMP/nomu.json" 0
  assert_eq unconfirmed "$O_MODELS" "models"
  assert_eq 0 "$O_FOREIGN" "foreign"
  grep -q '^WARNING: modelUsage is missing' <<<"$O_NOTES" || fail "notes: $O_NOTES"
}

test_deepseek_foreign() {
  ds_parse "$DS_FIXTURES/foreign.json" 0
  assert_eq 1 "$O_FOREIGN" "foreign"
  assert_eq "claude-sonnet-5-5, deepseek-flash[1m]" "$O_MODELS" "models"
  grep -q '^ERROR: non-DeepSeek model used' <<<"$O_NOTES" || fail "notes: $O_NOTES"
}

ds_resolve_fails() {
  local rc=0
  : >"$TEST_TMP/resolve.err"
  adapter_resolve "$1" "$2" 2>"$TEST_TMP/resolve.err" || rc=$?
  assert_eq 2 "$rc" "resolve rc for [$1 $2]"
  grep -q "^impl: " "$TEST_TMP/resolve.err" || fail "no reason for [$1 $2]: $(cat "$TEST_TMP/resolve.err")"
}

test_deepseek_resolve_returns_2() {
  local bad
  ds_fake_tools
  ds_load
  for bad in gpt-5 "deepseek;x" "deepseek x" "claude-opus-5-5" ""; do ds_resolve_fails "$bad" low; done
  ds_resolve_fails pro extreme
  PATH="/usr/bin:/bin"
  ds_resolve_fails pro low
  grep -q 'claude not found' "$TEST_TMP/resolve.err" || fail "missing claude reason"
}

ds_arg_after() {
  awk -v flag="$1" 'next_is_value { print "[" $0 "]"; exit } $0 == flag { next_is_value = 1 }' "$2"
}

ds_check_config() {
  mkdir -p "$HOME/.claude-deepseek"
  printf '%s\n' "$1" >"$HOME/.claude-deepseek/settings.json"
}

test_deepseek_check_needs_only_settings() {
  local out rc=0
  ds_fake_tools
  ds_load
  out=$(adapter_check) || rc=$?
  assert_eq 2 "$rc" "rc without settings: $out"
  grep -qxF "child config: incomplete ($HOME/.claude-deepseek needs settings.json)" <<<"$out" || fail "missing line: $out"
  ds_check_config '{}'
  assert_no_file "$HOME/.claude-deepseek/CLAUDE.md"
  rc=0
  out=$(adapter_check) || rc=$?
  assert_eq 0 "$rc" "rc with settings only: $out"
  grep -qxF "child config: $HOME/.claude-deepseek" <<<"$out" || fail "config line: $out"
}

test_deepseek_check_rejects_widening_settings() {
  local out rc settings reason
  ds_fake_tools
  ds_load
  ds_check_config '{"permissions":{"deny":["Bash(rm *)"]}}'
  rc=0
  out=$(adapter_check) || rc=$?
  assert_eq 0 "$rc" "safe settings rc: $out"
  while IFS='|' read -r settings reason; do
    ds_check_config "$settings"
    rc=0
    out=$(adapter_check) || rc=$?
    assert_eq 2 "$rc" "rc for [$settings]"
    grep -qxF "child config: unsafe ($HOME/.claude-deepseek/settings.json: $reason)" <<<"$out" ||
      fail "line for [$settings]: $out"
  done <<'EOF'
{"permissions":{"allow":["Bash(*)"]}}|permissions.allow must be empty (it widens permissions)
{"permissions":{"defaultMode":"bypassPermissions"}}|unsupported field: permissions.defaultMode
{"permissions":{"additionalDirectories":["/"]}}|unsupported field: permissions.additionalDirectories
{"permissions":"x"}|permissions must be a JSON object
{"permissions":{"deny":"Bash(rm *)"}}|permissions.deny must be an array of strings
{"hooks":{}}|unsupported field: hooks
{"env":{"ANTHROPIC_BASE_URL":"https://example.invalid"}}|unsupported field: env
{"apiKeyHelper":"x"}|unsupported field: apiKeyHelper
[]|settings must be a JSON object
not json|unreadable or not valid JSON
EOF
}

test_deepseek_resolve_aliases() {
  local rc
  ds_fake_tools
  ds_load
  adapter_resolve pro low
  assert_eq "deepseek-v4-pro[1m]" "$A_MODEL" "pro"
  assert_eq low "$DS_EFFORT" "low effort"
  assert_eq "" "$A_EFFORT_NOTE" "no note"
  adapter_resolve flash xhigh
  assert_eq "deepseek-flash[1m]" "$A_MODEL" "flash"
  assert_eq max "$DS_EFFORT" "xhigh effort"
  [ -n "$A_EFFORT_NOTE" ] || fail "xhigh note missing"
  adapter_resolve "deepseek-v4-pro" max
  assert_eq deepseek-v4-pro "$A_MODEL" "full name"
  assert_eq "" "$A_EFFORT_NOTE" "note reset"
  for bad in gpt-5 "deepseek;x" "deepseek x" "claude-opus-5-5" ""; do
    rc=0
    (adapter_resolve "$bad" low) 2>/dev/null || rc=$?
    assert_eq 2 "$rc" "bad model [$bad]"
  done
}

test_deepseek_run_key_via_fd3() {
  local out
  ds_fake_tools
  make_repo "$TEST_TMP/repo"
  printf '@AGENTS.md\n' >"$TEST_TMP/repo/CLAUDE.md"
  printf 'Project rule from AGENTS.\n' >"$TEST_TMP/repo/AGENTS.md"
  ds_load
  REPO="$TEST_TMP/repo"
  RULES_FILE="$TEST_TMP/rules.md"
  printf 'Rule one.\n' >"$RULES_FILE"
  CHILD_RULES_FILE="$TEST_TMP/child-rules.md"
  printf 'Child rule.\n' >"$CHILD_RULES_FILE"
  EXTRA_ALLOW=("flutter analyze*")
  AI_IMPL_CHAIN=deepseek
  export AI_IMPL_CHAIN
  adapter_resolve flash low
  RDIR="$TEST_TMP/round-1"
  mkdir -p "$RDIR"
  printf 'Do it.\n' >"$RDIR/prompt.md"
  ds_check_config '{"permissions":{"deny":["Bash(git push*)","Bash(rm *)","WebFetch"]},"includeCoAuthoredBy":false}'
  GIT_DIR=/tmp/x adapter_run "$RDIR" "prev-session"
  assert_eq 0 "$CHILD_RC" "child rc"
  assert_eq "" "$_ds_key" "key cleared"
  assert_child_git_env "$FAKE_OUT"
  grep -qx 'ANTHROPIC_API_KEY=fake-ds-key-123' "$FAKE_OUT/env" || fail "key not in child env"
  if grep -Eq '^(ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)=' "$FAKE_OUT/env"; then fail "unexpected token in child env"; fi
  if grep -q fake-ds-key-123 "$FAKE_OUT/argv" "$RDIR/child.out" "$RDIR/stderr.log"; then fail "key leaked"; fi
  if grep -q '^AI_IMPL_CHAIN=' "$FAKE_OUT/env"; then fail "parent env leaked"; fi
  grep -qx 'ANTHROPIC_MODEL=deepseek-flash\[1m\]' "$FAKE_OUT/env" || fail "model env"
  grep -qx 'CLAUDE_CODE_EFFORT_LEVEL=low' "$FAKE_OUT/env" || fail "effort env"
  grep -qx "CLAUDE_CONFIG_DIR=$HOME/.claude-deepseek" "$FAKE_OUT/env" || fail "config dir env"
  out=$(paste -sd ' ' "$FAKE_OUT/argv")
  case $out in *"--resume prev-session"*) ;; *) fail "no resume: $out" ;; esac
  case $out in *"Bash(flutter analyze*)"*) ;; *) fail "no extra allow: $out" ;; esac
  case $out in *"--disallowedTools Agent"*) ;; *) fail "no disallow: $out" ;; esac
  assert_eq "[]" "$(ds_arg_after --setting-sources "$FAKE_OUT/argv")" "no setting sources"
  assert_eq "[$RDIR/child-settings.json]" "$(ds_arg_after --settings "$FAKE_OUT/argv")" "checked settings copy"
  assert_eq "$(jq -S . "$HOME/.claude-deepseek/settings.json")" "$(jq -S . "$RDIR/child-settings.json")" "copy keeps settings"
  assert_eq "[$RDIR/child-rules.md]" "$(ds_arg_after --append-system-prompt-file "$FAKE_OUT/argv")" "rules file"
  assert_eq "Rule one." "$(sed -n 1p "$RDIR/child-rules.md")" "rules first line"
  grep -qx 'Child rule.' "$RDIR/child-rules.md" || fail "child rules missing: $out"
  if grep -qx 'Rule one.' "$FAKE_OUT/argv"; then fail "rules in argv: $out"; fi
  grep -qx 'Project rule from AGENTS.' "$RDIR/child-rules.md" || fail "project rules not appended: $out"
  if grep -qx '@AGENTS.md' "$RDIR/child-rules.md"; then fail "import not expanded: $out"; fi
  case $out in *"Write(./.claude/**)"*) ;; *) fail "no .claude write deny: $out" ;; esac
  assert_eq "Do it." "$(cat "$FAKE_OUT/stdin")" "prompt on stdin"
  assert_eq "$(cd "$TEST_TMP/repo" && pwd -P)" "$(sed -n 's/^PWD=//p' "$FAKE_OUT/env")" "child cwd"
  adapter_parse "$RDIR"
  assert_eq ok "$O_STATUS" "status"
  assert_eq fake-session "$O_SESSION" "session"
}

test_deepseek_run_without_key() {
  ds_fake_tools
  printf '#!/bin/bash\nexit 44\n' >"$TEST_TMP/bin/security"
  make_repo "$TEST_TMP/repo"
  ds_load
  REPO="$TEST_TMP/repo"
  RULES_FILE="$TEST_TMP/rules.md"
  printf 'Rule one.\n' >"$RULES_FILE"
  CHILD_RULES_FILE="$TEST_TMP/child-rules.md"
  printf 'Child rule.\n' >"$CHILD_RULES_FILE"
  adapter_resolve flash low
  RDIR="$TEST_TMP/round-1"
  mkdir -p "$RDIR"
  printf 'Do it.\n' >"$RDIR/prompt.md"
  ds_check_config '{}'
  adapter_run "$RDIR" ""
  assert_eq 4 "$CHILD_RC" "child rc"
  assert_eq 4 "$O_EXIT_HINT" "exit hint"
  assert_no_file "$FAKE_OUT/argv"
}

test_deepseek_bare_rejects_native_signin_profile() {
  local out rc=0
  ds_fake_tools
  make_repo "$TEST_TMP/repo"
  ds_load
  REPO="$TEST_TMP/repo"
  RULES_FILE="$TEST_TMP/rules.md"
  CHILD_RULES_FILE="$TEST_TMP/child-rules.md"
  printf 'Rule one.\n' >"$RULES_FILE"
  printf 'Child rule.\n' >"$CHILD_RULES_FILE"
  ds_check_config '{}'
  printf '{}\n' >"$HOME/.claude-deepseek/.credentials.json"

  out=$(adapter_check) || rc=$?
  assert_eq 2 "$rc" "reject native credentials at check"
  grep -qF 'without Claude sign-in credentials' <<<"$out" || fail "missing reason: $out"

  adapter_resolve flash low
  RDIR="$TEST_TMP/round-1"
  mkdir -p "$RDIR"
  printf 'Do it.\n' >"$RDIR/prompt.md"
  adapter_run "$RDIR" ""
  assert_eq 2 "$CHILD_RC" "reject native credentials at run"
  assert_no_file "$FAKE_OUT/argv"
  grep -qF 'without Claude sign-in credentials' "$RDIR/stderr.log" || fail "missing reason"
}

test_deepseek_run_rejects_unchecked_settings() {
  ds_fake_tools
  make_repo "$TEST_TMP/repo"
  ds_load
  REPO="$TEST_TMP/repo"
  RULES_FILE="$TEST_TMP/rules.md"
  printf 'Rule one.\n' >"$RULES_FILE"
  CHILD_RULES_FILE="$TEST_TMP/child-rules.md"
  printf 'Child rule.\n' >"$CHILD_RULES_FILE"
  adapter_resolve flash low
  RDIR="$TEST_TMP/round-1"
  mkdir -p "$RDIR"
  printf 'Do it.\n' >"$RDIR/prompt.md"
  ds_check_config '{"env":{"ANTHROPIC_BASE_URL":"https://example.invalid"}}'
  adapter_run "$RDIR" ""
  assert_eq 2 "$CHILD_RC" "child rc"
  assert_no_file "$FAKE_OUT/argv"
  grep -qxF "child settings rejected ($HOME/.claude-deepseek/settings.json: unsupported field: env)" "$RDIR/stderr.log" ||
    fail "stderr: $(cat "$RDIR/stderr.log")"
}

test_deepseek_run_without_rules() {
  ds_fake_tools
  make_repo "$TEST_TMP/repo"
  ds_load
  REPO="$TEST_TMP/repo"
  RULES_FILE="$TEST_TMP/missing.md"
  adapter_resolve flash low
  RDIR="$TEST_TMP/round-1"
  mkdir -p "$RDIR"
  printf 'Do it.\n' >"$RDIR/prompt.md"
  adapter_run "$RDIR" ""
  assert_eq 2 "$CHILD_RC" "child rc"
  assert_no_file "$FAKE_OUT/argv"
}

ds_allowed_bash() {
  awk '$0 == "--allowedTools" { on = 1; next } $0 == "--disallowedTools" { on = 0 } on && /^Bash\(/' <<<"$1" |
    sed 's/^Bash(//; s/)$//'
}

ds_disallowed() {
  awk '$0 == "--disallowedTools" { on = 1; next } /^--/ { on = 0 } on' <<<"$1"
}

ds_any_allows() {
  local cmd=$1 pat
  while IFS= read -r pat; do
    # shellcheck disable=SC2053
    [[ $cmd == $pat ]] && return 0
  done <<<"$2"
  return 1
}

test_deepseek_child_permission_mode() {
  local count=0 i len item mode_next=""
  ds_fake_tools
  ds_load
  EXTRA_ALLOW=()
  ds_child_args "" "rules" "$TEST_TMP/child-settings.json"
  len=${#DS_ARGS[@]}
  for ((i = 0; i < len; i++)); do
    item="${DS_ARGS[i]}"
    if [ "$item" = "--permission-mode" ]; then
      count=$((count + 1))
      if [ $((i + 1)) -lt "$len" ]; then
        mode_next="${DS_ARGS[i + 1]}"
      fi
    fi
    if [ "$item" = auto ] || [ "$item" = bypassPermissions ] || [ "$item" = dontAsk ]; then
      fail "forbidden mode in DS_ARGS: $item"
    fi
  done
  assert_eq 1 "$count" "permission-mode count"
  assert_eq acceptEdits "$mode_next" "permission-mode value"
}

test_deepseek_permission_lists() {
  local args allow deny cmd d t
  ds_fake_tools
  ds_load
  EXTRA_ALLOW=()
  ds_child_args "" "rules" "$TEST_TMP/child-settings.json"
  args=$(printf '%s\n' "${DS_ARGS[@]}")
  allow=$(ds_allowed_bash "$args")
  deny=$(ds_disallowed "$args")
  for cmd in "git difftool -x" "git difftool -y -x touch x" "git diffx" "git logx" "git show-ref" "find . -delete" "mkdir x"; do
    if ds_any_allows "$cmd" "$allow"; then fail "allowed: $cmd"; fi
  done
  for cmd in "git status" "git status --short" "git diff" "git diff --stat" "git log --oneline -5" "git show HEAD" "rg x"; do
    ds_any_allows "$cmd" "$allow" || fail "not allowed: $cmd"
  done
  for t in "Bash(find *-exec*)" "Bash(find *-delete*)" "Bash(find *-ok*)" "Bash(find *-fprint*)"; do
    grep -qxF "$t" <<<"$deny" || fail "deny missing $t"
  done
  for d in .git .claude .codex .gemini .opencode .agents .agent _agents _agent .aws .mcp.json opencode.json opencode.jsonc .cursor; do
    for t in Edit Write MultiEdit; do
      grep -qxF "$t(./$d)" <<<"$deny" || fail "deny missing $t(./$d)"
      grep -qxF "$t(**/$d)" <<<"$deny" || fail "deny missing $t(**/$d)"
      grep -qxF "$t(./$d/**)" <<<"$deny" || fail "deny missing $t(./$d/**)"
      grep -qxF "$t(**/$d/**)" <<<"$deny" || fail "deny missing $t(**/$d/**)"
    done
  done
}

test_deepseek_blocked_notes() {
  jq '.permission_denials = [{"tool_name":"Bash","tool_input":{"command":"rm README"}},{"tool_name":"Write","tool_input":{"file_path":"/tmp/x"}}]' \
    "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/blocked.json"
  ds_parse "$TEST_TMP/blocked.json" 0
  grep -qxF 'blocked: Bash rm README' <<<"$O_NOTES" || fail "rm not listed: $O_NOTES"
  grep -qxF 'blocked: Write /tmp/x' <<<"$O_NOTES" || fail "write not listed: $O_NOTES"
  grep -qxF 'WARNING: the child hit blocked actions; review them' <<<"$O_NOTES" || fail "warning missing: $O_NOTES"
}

test_deepseek_junk_after_result_fails() {
  { jq -c . "$DS_FIXTURES/ok-1.json"; printf 'warning: something\n'; } >"$TEST_TMP/junk.json"
  ds_parse "$TEST_TMP/junk.json" 0
  assert_eq failed "$O_STATUS" "status"
  assert_eq 0 "$O_INCOMPLETE" "a result was read, so not incomplete"
  grep -qxF 'ERROR: 1 unparsable lines in child.out (first: warning: something)' <<<"$O_NOTES" || fail "bad line note: $O_NOTES"
  grep -qx 'is_error: false' <<<"$O_NOTES" || fail "result not read: $O_NOTES"
}

test_deepseek_cut_result_is_incomplete() {
  printf '{"type":"result","subtype":"success","is_er' >"$TEST_TMP/cut.json"
  ds_parse "$TEST_TMP/cut.json" 0
  assert_eq failed "$O_STATUS" "status"
  assert_eq 1 "$O_INCOMPLETE" "cut result line"
  grep -q '^ERROR: child output is incomplete: no result object' <<<"$O_NOTES" || fail "incomplete note: $O_NOTES"
  printf 'Error: something broke\n' >"$TEST_TMP/text.json"
  ds_parse "$TEST_TMP/text.json" 1
  assert_eq failed "$O_STATUS" "text status"
  assert_eq 0 "$O_INCOMPLETE" "plain text means not started"
  grep -q '^ERROR: child output is not valid JSON' <<<"$O_NOTES" || fail "json note: $O_NOTES"
}

test_deepseek_empty_report_warns() {
  jq -c '.result = "  "' "$DS_FIXTURES/ok-1.json" >"$TEST_TMP/empty.json"
  ds_parse "$TEST_TMP/empty.json" 0
  assert_eq ok "$O_STATUS" "status"
  assert_eq "  " "$O_REPORT" "report"
  grep -qxF 'WARNING: the child finished with an empty report' <<<"$O_NOTES" || fail "warning: $O_NOTES"
}
