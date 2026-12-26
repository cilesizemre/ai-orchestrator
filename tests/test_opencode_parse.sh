#!/bin/bash
# shellcheck disable=SC2034,SC2153,SC2154

# shellcheck source=/dev/null
. "$REPO/tests/fake-clis.sh"

OC_ROOT=$REPO

oc_load() {
  local f
  set -uo pipefail
  PROG=impl
  IMPL_HOME=$OC_ROOT
  for f in lib/core-lib.sh adapters/opencode.sh; do
    [ -f "$OC_ROOT/$f" ] || fail "missing $f"
    # shellcheck source=/dev/null
    . "$OC_ROOT/$f" || fail "cannot load $f"
  done
  for f in adapter_check adapter_resolve adapter_quota_precheck adapter_run adapter_parse; do
    declare -F "$f" >/dev/null || fail "$f is not defined"
  done
  O_SESSION="" O_STATUS="" O_MODELS="" O_FOREIGN=0 O_REPORT="" O_NOTES=""
  EXTRA_ALLOW=()
}

oc_parse_events() {
  RDIR="$TEST_TMP/round-1"
  mkdir -p "$RDIR"
  printf '%s\n' "$1" >"$RDIR/child.out"
  printf '%s\n' "${3:-}" >"$RDIR/stderr.log"
  oc_load
  OC_BIN=/usr/bin/false
  CHILD_RC=$2
  adapter_parse "$RDIR"
}

OC_TEXT='{"type":"text","part":{"messageID":"m1","text":"report"}}'
OC_STEP='{"type":"step_start","part":{"type":"step-start"}}'
OC_DONE='{"type":"step_finish","part":{"type":"step-finish","reason":"stop"}}'

oc_error_event() {
  jq -n -c --arg name "$1" --arg msg "$2" --argjson status "${3:-null}" \
    '{type: "error", error: {name: $name, data: ({message: $msg} + (if $status then {statusCode: $status} else {} end))}}'
}

test_opencode_ok() {
  oc_parse_events "$OC_STEP"$'\n'"$OC_TEXT"$'\n'"$OC_DONE" 0
  assert_eq ok "$O_STATUS" "status"
  assert_eq report "$O_REPORT" "report"
}

test_opencode_without_finish_is_incomplete() {
  oc_parse_events "$OC_STEP"$'\n'"$OC_TEXT" 0
  assert_eq failed "$O_STATUS" "status"
  assert_eq report "$O_REPORT" "report"
  grep -q '^ERROR: child output is incomplete: the last step did not finish with reason stop' <<<"$O_NOTES" || fail "notes: $O_NOTES"
}

test_opencode_unfinished_last_step_fails() {
  local reason
  for reason in tool-calls length error; do
    oc_parse_events "$OC_STEP"$'\n'"$OC_TEXT"$'\n'"${OC_DONE/stop/$reason}" 0
    assert_eq failed "$O_STATUS" "status for [$reason]"
  done
  oc_parse_events "$OC_STEP"$'\n'"$OC_DONE"$'\n'"$OC_STEP"$'\n'"$OC_TEXT" 0
  assert_eq failed "$O_STATUS" "status after a new step"
}

test_opencode_quota_status_429() {
  oc_parse_events "$OC_TEXT"$'\n'"$(oc_error_event APIError "Too Many Requests" 429)" 1
  assert_eq quota "$O_STATUS" "status"
  grep -q '^child_error: APIError: Too Many Requests (status 429)$' <<<"$O_NOTES" || fail "notes: $O_NOTES"
}

test_opencode_quota_messages() {
  local msg
  for msg in "Rate limit exceeded" "Monthly usage limit reached" "Insufficient balance" "insufficient_quota: You exceeded your quota" "HTTP 429 from upstream"; do
    oc_parse_events "$(oc_error_event APIError "$msg")" 1
    assert_eq quota "$O_STATUS" "status for [$msg]"
  done
}

test_opencode_stderr_is_not_quota() {
  oc_parse_events "$OC_TEXT" 1 "rate limit 429 quota exceeded"
  assert_eq failed "$O_STATUS" "status"
}

test_opencode_unrelated_error_not_quota() {
  oc_parse_events "$(oc_error_event UnknownError "build.sh line 429: syntax error")" 1 "API 429"
  assert_eq failed "$O_STATUS" "status"
}

test_opencode_quota_status_402() {
  oc_parse_events "$(oc_error_event APIError "Payment Required" 402)" 1
  assert_eq quota "$O_STATUS" "status"
}

test_opencode_local_disk_quota_not_quota() {
  local name
  for name in UnknownError IOError; do
    oc_parse_events "$OC_TEXT"$'\n'"$(oc_error_event "$name" "IOError: [Errno 122] Disk quota exceeded")" 1
    assert_eq failed "$O_STATUS" "status for [$name]"
  done
}

test_opencode_quota_text_needs_api_error() {
  oc_parse_events "$(oc_error_event UnknownError "Rate limit exceeded")" 1
  assert_eq failed "$O_STATUS" "status"
}

test_opencode_api_error_other_status_not_quota() {
  oc_parse_events "$(oc_error_event APIError "Rate limit service unavailable" 503)" 1
  assert_eq failed "$O_STATUS" "status"
}

oc_cost_notes() {
  local msgs=$1
  oc_fake
  make_repo "$TEST_TMP/repo"
  RDIR="$TEST_TMP/round-1"
  mkdir -p "$RDIR"
  printf '{"messages":[%s]}\n' "$msgs" >"$FAKE_OUT/export.json"
  printf '%s\n' '[{"id":"minimax-m3","cost":{"input":0.3,"output":1.2,"cache":{"read":0.03,"write":0}}},{"id":"glm-5.3"}]' >"$RDIR/go-models.json"
  printf '%s\n' "$OC_TEXT" '{"type":"text","sessionID":"ses_1","part":{"messageID":"m1","text":"x"}}' >"$RDIR/child.out"
  : >"$RDIR/stderr.log"
  oc_load
  REPO="$TEST_TMP/repo"
  OC_BIN="$TEST_TMP/bin/opencode"
  CHILD_RC=0
  adapter_parse "$RDIR"
}

OC_MSG_PRICED='{"type":"assistant","model":{"providerID":"opencode-go","id":"minimax-m3"},"tokens":{"input":1000000,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"cost":0}'
OC_MSG_UNPRICED='{"type":"assistant","model":{"providerID":"opencode-go","id":"glm-5.3"},"tokens":{"input":1000000,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"cost":0}'

test_opencode_cost_complete() {
  oc_cost_notes "$OC_MSG_PRICED"
  grep -qx 'est_go_usage_usd (session so far, Go list prices): 0.3' <<<"$O_NOTES" || fail "total: $O_NOTES"
  grep -qx 'est_go_usage_complete: true' <<<"$O_NOTES" || fail "complete: $O_NOTES"
}

test_opencode_cost_unknown_when_unpriced() {
  oc_cost_notes "$OC_MSG_PRICED,$OC_MSG_UNPRICED"
  grep -qx 'est_go_usage_usd (session so far, Go list prices): unknown' <<<"$O_NOTES" || fail "total: $O_NOTES"
  grep -qx 'est_go_usage_priced_usd (session so far, Go list prices): 0.3' <<<"$O_NOTES" || fail "priced: $O_NOTES"
  grep -qx 'est_go_usage_complete: false' <<<"$O_NOTES" || fail "complete: $O_NOTES"
}

test_opencode_error_with_zero_exit_fails() {
  oc_parse_events "$OC_TEXT"$'\n'"$(oc_error_event UnknownError "boom")" 0
  assert_eq failed "$O_STATUS" "status"
}

oc_resolve_fails() {
  local rc=0
  : >"$TEST_TMP/resolve.err"
  adapter_resolve "$1" "$2" 2>"$TEST_TMP/resolve.err" || rc=$?
  assert_eq 2 "$rc" "resolve rc for [$1 $2]"
  grep -q "^impl: " "$TEST_TMP/resolve.err" || fail "no reason for [$1 $2]: $(cat "$TEST_TMP/resolve.err")"
}

test_opencode_resolve() {
  oc_fake
  make_repo "$TEST_TMP/repo"
  oc_load
  REPO="$TEST_TMP/repo"
  RULES_FILE="$TEST_TMP/rules.md"
  printf 'Rule one.\n' >"$RULES_FILE"
  CHILD_RULES_FILE="$TEST_TMP/child-rules.md"
  printf 'Child rule.\n' >"$CHILD_RULES_FILE"
  adapter_resolve light medium
  assert_eq opencode-go/minimax-m3 "$A_MODEL" "light"
  assert_eq "variant high" "$A_EFFORT_NOTE" "light note"
  adapter_resolve glm-5.3 low
  assert_eq opencode-go/glm-5.3 "$A_MODEL" "full name"
}

test_opencode_resolve_returns_2() {
  local bad
  oc_fake
  make_repo "$TEST_TMP/repo"
  oc_load
  REPO="$TEST_TMP/repo"
  RULES_FILE="$TEST_TMP/rules.md"
  printf 'Rule one.\n' >"$RULES_FILE"
  CHILD_RULES_FILE="$TEST_TMP/child-rules.md"
  printf 'Child rule.\n' >"$CHILD_RULES_FILE"
  for bad in other/x-model ".hidden" "x;y" "a b" x-model; do oc_resolve_fails "$bad" low; done
  touch "$FAKE_OUT/api-fail"
  oc_resolve_fails light low
  grep -q 'cannot list OpenCode Go models' "$TEST_TMP/resolve.err" || fail "list reason: $(cat "$TEST_TMP/resolve.err")"
  # shellcheck disable=SC2329
  oc_find() { return 1; }
  oc_resolve_fails light low
  grep -q 'opencode not found' "$TEST_TMP/resolve.err" || fail "missing reason: $(cat "$TEST_TMP/resolve.err")"
}

oc_any_allows() {
  local cmd=$1 pat
  while IFS= read -r pat; do
    # shellcheck disable=SC2053
    [[ $cmd == $pat ]] && return 0
  done <<<"$2"
  return 1
}

test_opencode_permissions() {
  local cfg allow paths cmd d
  oc_load
  RULES_FILE="$TEST_TMP/rules.md"
  printf 'Rule one.\n' >"$RULES_FILE"
  CHILD_RULES_FILE="$TEST_TMP/child-rules.md"
  printf 'Child rule.\n' >"$CHILD_RULES_FILE"
  oc_write_config "$TEST_TMP/cfg"
  cfg="$TEST_TMP/cfg/opencode.json"
  allow=$(jq -r '.permissions[] | select(.action == "shell" and .effect == "allow") | .resource' "$cfg")
  for cmd in "git difftool -x" "git difftool -y -x touch x" "git diffx" "git logx" "git show-ref"; do
    if oc_any_allows "$cmd" "$allow"; then fail "allowed: $cmd"; fi
  done
  for cmd in "git status" "git status --short" "git diff" "git diff --stat" "git log --oneline -5" "git show HEAD"; do
    oc_any_allows "$cmd" "$allow" || fail "not allowed: $cmd"
  done
  for d in .git .claude .codex .gemini .opencode .agents .agent _agents _agent .aws .mcp.json opencode.json opencode.jsonc .cursor; do
    for a in edit write; do
      paths=$(jq -r --arg a "$a" '.permissions[] | select(.action == $a and .effect == "deny") | .resource' "$cfg")
      for cmd in "$d" "$d/config" "sub/$d" "sub/$d/x"; do
        oc_any_allows "$cmd" "$paths" || fail "$a not denied: $cmd"
      done
    done
  done
  assert_eq "[\"$RULES_FILE\",\"$CHILD_RULES_FILE\"]" "$(jq -c .instructions "$cfg")" "instructions without project rules"
}

test_opencode_run_uses_project_rules() {
  local cfg
  oc_fake
  make_repo "$TEST_TMP/repo"
  printf '@docs/rules.md\n' >"$TEST_TMP/repo/CLAUDE.md"
  printf 'agents rule\n' >"$TEST_TMP/repo/AGENTS.md"
  mkdir -p "$TEST_TMP/repo/docs"
  printf 'imported rule\n' >"$TEST_TMP/repo/docs/rules.md"
  oc_load
  REPO=$(cd "$TEST_TMP/repo" && pwd -P)
  RULES_FILE="$TEST_TMP/rules.md"
  printf 'Rule one.\n' >"$RULES_FILE"
  CHILD_RULES_FILE="$TEST_TMP/child-rules.md"
  printf 'Child rule.\n' >"$CHILD_RULES_FILE"
  adapter_resolve light low
  RDIR="$TEST_TMP/round-1"
  mkdir -p "$RDIR"
  printf 'Do it.\n' >"$RDIR/prompt.md"
  GIT_DIR=/tmp/x adapter_run "$RDIR" ""
  assert_eq 0 "$CHILD_RC" "child rc"
  assert_child_git_env "$FAKE_OUT"
  cfg="$FAKE_OUT/config.json"
  assert_eq "[\"$RULES_FILE\",\"$CHILD_RULES_FILE\",\"$RDIR/project-rules.md\"]" "$(jq -c .instructions "$cfg")" "instructions"
  grep -qx 'imported rule' "$RDIR/project-rules.md" || fail "import not expanded: $(cat "$RDIR/project-rules.md")"
  grep -qx 'agents rule' "$RDIR/project-rules.md" || fail "agents rules missing"
  assert_eq "Do it." "$(cat "$FAKE_OUT/stdin")" "prompt on stdin"
}

test_opencode_auth_probe_git_env() {
  oc_fake
  oc_load
  oc_find
  GIT_DIR=/tmp/x oc_auth_present || fail "auth not detected"
  assert_child_git_env "$FAKE_OUT/auth"
}

test_opencode_blocked_notes() {
  oc_parse_events "$(cat "$OC_ROOT/tests/fixtures/opencode/blocked.jsonl")" 0
  assert_eq ok "$O_STATUS" "status"
  grep -q '^blocked: bash rm README: Permission denied: shell' <<<"$O_NOTES" || grep -q '^blocked: [a-z]* rm README: Permission denied' <<<"$O_NOTES" || fail "rm not listed: $O_NOTES"
  grep -q 'blocked: .*touch /tmp/fixture-blocked.txt' <<<"$O_NOTES" || fail "touch not listed: $O_NOTES"
  grep -q 'external_directory' <<<"$O_NOTES" || fail "external write not listed: $O_NOTES"
  grep -qxF 'WARNING: the child hit blocked actions; review them' <<<"$O_NOTES" || fail "warning missing: $O_NOTES"
}

test_opencode_no_blocked_notes_when_clean() {
  oc_parse_events "$OC_TEXT" 0
  if grep -q 'blocked' <<<"$O_NOTES"; then fail "unexpected blocked note: $O_NOTES"; fi
}

test_opencode_junk_after_finish_fails() {
  oc_parse_events "$OC_STEP"$'\n'"$OC_TEXT"$'\n'"$OC_DONE"$'\n''{"type":"error","error":{"name":"APIError","data":{"message":"Too Many Requ' 0
  assert_eq failed "$O_STATUS" "status"
  assert_eq 0 "$O_INCOMPLETE" "finished stream is not incomplete"
  grep -qxF 'ERROR: 1 unparsable lines in child.out (first: {"type":"error","error":{"name":"APIError","data":{"message":"Too Many Requ)' <<<"$O_NOTES" ||
    fail "bad line note: $O_NOTES"
}

test_opencode_incomplete_vs_failed() {
  oc_parse_events "$OC_STEP"$'\n''{"type":"step_fin' 0
  assert_eq 1 "$O_INCOMPLETE" "cut tail"
  oc_parse_events '{"type":"step_fin' 0
  assert_eq 1 "$O_INCOMPLETE" "cut first line"
  oc_parse_events 'opencode: config error' 1
  assert_eq failed "$O_STATUS" "never started status"
  assert_eq 0 "$O_INCOMPLETE" "never started"
  grep -q '^ERROR: child printed no JSON events' <<<"$O_NOTES" || fail "no events note: $O_NOTES"
  oc_parse_events "$OC_STEP"$'\n'"$(oc_error_event UnknownError 'ENOSPC: no space left on device')" 1
  assert_eq failed "$O_STATUS" "error event status"
  assert_eq 0 "$O_INCOMPLETE" "an error event is a terminal failure"
}

test_opencode_export_failure_is_not_foreign() {
  oc_parse_events '{"type":"step_start","sessionID":"ses_1","part":{"type":"step-start"}}'$'\n'"$OC_TEXT"$'\n'"$OC_DONE" 0
  assert_eq ok "$O_STATUS" "status"
  assert_eq 0 "$O_FOREIGN" "foreign"
  assert_eq unconfirmed "$O_MODELS" "models"
  grep -qxF 'WARNING: cannot confirm models (session export failed for ses_1)' <<<"$O_NOTES" || fail "warning: $O_NOTES"
}

test_opencode_empty_report_warns() {
  oc_parse_events "$OC_STEP"$'\n'"$OC_DONE" 0
  assert_eq ok "$O_STATUS" "status"
  assert_eq "" "$O_REPORT" "report"
  grep -qxF 'WARNING: the child finished with an empty report' <<<"$O_NOTES" || fail "warning: $O_NOTES"
}
