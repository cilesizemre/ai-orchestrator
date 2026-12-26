#!/bin/bash

# shellcheck source=/dev/null
. "$REPO/tests/fake-clis.sh"

AC_FIXTURES="$REPO/tests/fixtures"
AC_EDIT=child.txt
AC_CASES=8
AC_RAN=0

ac_table() {
  cat <<'EOF'
deepseek|success|0|ok|ok|ok|0|ok|ok|published|yes|no
deepseek|startup_only|5|failed|child_incomplete|failed|5|failed|failed|published|yes|no
deepseek|malformed_tail|5|failed|child_incomplete|failed|5|failed|failed|published|yes|no
deepseek|finished_junk|5|failed|child_failed|failed|5|failed|failed|published|yes|no
deepseek|app_429|5|failed|child_failed|failed|5|failed|failed|published|yes|no
deepseek|local_enospc|5|failed|child_failed|failed|5|failed|failed|published|yes|no
deepseek|provider_quota|0|ok|ok|ok|0|quota|quota|discarded|no|yes
deepseek|foreign_quota|6|foreign|foreign_model|foreign|6|foreign|quota|retained|no|no
opencode|success|0|ok|ok|ok|0|ok|ok|published|yes|no
opencode|startup_only|5|failed|child_incomplete|failed|5|failed|failed|published|yes|no
opencode|malformed_tail|5|failed|child_incomplete|failed|5|failed|failed|published|yes|no
opencode|finished_junk|5|failed|child_failed|failed|5|failed|failed|published|yes|no
opencode|app_429|5|failed|child_failed|failed|5|failed|failed|published|yes|no
opencode|local_enospc|5|failed|child_failed|failed|5|failed|failed|published|yes|no
opencode|provider_quota|0|ok|ok|ok|0|quota|quota|discarded|no|yes
opencode|foreign_quota|6|foreign|foreign_model|foreign|6|foreign|quota|retained|no|no
agy|success|0|ok|ok|ok|0|ok|ok|published|yes|no
agy|startup_only|5|failed|child_incomplete|failed|5|failed|failed|published|yes|no
agy|malformed_tail|5|failed|child_incomplete|failed|5|failed|failed|published|yes|no
agy|finished_junk|5|failed|child_failed|failed|5|failed|failed|published|yes|no
agy|app_429|5|failed|child_failed|failed|5|failed|failed|published|yes|no
agy|local_enospc|5|failed|child_failed|failed|5|failed|failed|published|yes|no
agy|provider_quota|0|ok|ok|ok|0|quota|quota|discarded|no|yes
agy|foreign_quota|6|foreign|foreign_model|foreign|6|foreign|quota|retained|no|no
codex|success|0|ok|ok|ok|0|ok|ok|published|yes|no
codex|startup_only|5|failed|child_incomplete|failed|5|failed|failed|published|yes|no
codex|malformed_tail|5|failed|child_incomplete|failed|5|failed|failed|published|yes|no
codex|finished_junk|n/a|the helper writes one JSON result; the fake app-server cannot add lines to it
codex|app_429|5|failed|child_failed|failed|5|failed|failed|published|yes|no
codex|local_enospc|5|failed|child_failed|failed|5|failed|failed|published|yes|no
codex|provider_quota|0|ok|ok|ok|0|quota|quota|discarded|no|yes
codex|foreign_quota|6|foreign|foreign_model|foreign|6|foreign|failed|retained|no|no
EOF
}

ac_pick() {
  case $1 in
    deepseek) echo deepseek:flash:low ;;
    opencode) echo opencode:minimax-m3:low ;;
    agy) echo agy:flash:low ;;
    codex) echo codex:gpt-test:high ;;
  esac
}

ac_scenario_script() {
  cat >"$FAKE_OUT/scenario.sh" <<EOF
printf 'child edit\n' > $AC_EDIT
cat "\$out/stream"
cat "\$out/stderr" >&2
exit "\$(cat "\$out/rc")"
EOF
}

ac_setup_deepseek() {
  ds_fake_tools
  mkdir -p "$HOME/.claude-deepseek"
  printf '{}\n' >"$HOME/.claude-deepseek/settings.json"
}

ac_setup_opencode() { oc_fake; }

ac_setup_agy() {
  agy_fake
  agy_install_guard
}

ac_setup_codex() {
  mkdir -p "$TEST_TMP/bin"
  CODEX_BIN="$TEST_TMP/bin/codex"
  cp "$AC_FIXTURES/codex/fake_codex.py" "$CODEX_BIN"
  chmod +x "$CODEX_BIN"
  export CODEX_BIN
}

ac_setup() {
  impl_env
  "ac_setup_$1"
  if [ "$1" != codex ]; then ac_scenario_script; fi
  cp "$REPO/adapters/$1.sh" "$IMPL_ADAPTER_DIR/$1.sh"
  AI_IMPL_CHAIN="$1,stub"
  export AI_IMPL_CHAIN
}

ac_child() {
  printf '%s\n' "$1" >"$FAKE_OUT/stream"
  printf '%s\n' "${3:-}" >"$FAKE_OUT/stderr"
  printf '%s\n' "$2" >"$FAKE_OUT/rc"
}

ac_deepseek_json() { jq -c "$1" "$AC_FIXTURES/deepseek/$2"; }

ac_case_deepseek() {
  local init='{"type":"system","subtype":"init","session_id":"a8811b5c-ffdf-470c-aaac-015da751c0ed"}'
  case $1 in
    success) ac_child "$(ac_deepseek_json . ok-1.json)" 0 ;;
    startup_only) ac_child "$init" 0 ;;
    malformed_tail) ac_child "$init"$'\n''{"type":"result","subtype":"success","is_er' 0 ;;
    finished_junk) ac_child "$(ac_deepseek_json . ok-1.json)"$'\n''warning: something' 0 ;;
    app_429) ac_child "$(ac_deepseek_json '.is_error = true | .result = "Tests fail.\nAPI Error: 429 Too Many Requests from the payments sandbox."' ok-1.json)" 1 ;;
    local_enospc) ac_child "$(ac_deepseek_json '.is_error = true | .result = "Build failed: ENOSPC: no space left on device, write"' ok-1.json)" 1 \
      $'Error: ENOSPC: no space left on device, write\nDisk quota exceeded' ;;
    provider_quota) ac_child "$(ac_deepseek_json . quota.json)" 1 "$(cat "$AC_FIXTURES/deepseek/quota.err")" ;;
    foreign_quota) ac_child "$(ac_deepseek_json '.is_error = true | .result = "Insufficient Balance"' foreign.json)" 1 \
      "$(cat "$AC_FIXTURES/deepseek/quota.err")" ;;
  esac
}

ac_oc_tool() {
  jq -n -c --arg out "$1" '{type: "tool_use", sessionID: "ses_1", part: {tool: "bash", state: {status: "completed", input: {command: "npm test"}, output: $out}}}'
}

ac_oc_error() {
  jq -n -c --arg name "$1" --arg msg "$2" --argjson status "${3:-null}" \
    '{type: "error", sessionID: "ses_1", error: {name: $name, data: ({message: $msg} + (if $status then {statusCode: $status} else {} end))}}'
}

ac_case_opencode() {
  local start='{"type":"step_start","sessionID":"ses_1","part":{"type":"step-start"}}'
  local text='{"type":"text","sessionID":"ses_1","part":{"messageID":"m1","text":"done"}}'
  local finish='{"type":"step_finish","sessionID":"ses_1","part":{"type":"step-finish","reason":"stop"}}'
  local nl=$'\n'
  case $1 in
    success) ac_child "$start$nl$text$nl$finish" 0 ;;
    startup_only) ac_child "$start" 0 ;;
    malformed_tail) ac_child "$start$nl$text$nl"'{"type":"step_finish","sessionID":"ses_1","part":{"ty' 0 ;;
    finished_junk) ac_child "$start$nl$text$nl$finish$nl"'{"type":"error","sessionID":"ses_1","error":{"name":"APIError","data":{"message":"Too Many Requ' 0 ;;
    app_429) ac_child "$start$nl$(ac_oc_tool 'HTTP 429 Too Many Requests: rate limit exceeded')$nl${text/done/Tests fail: the payments API returns 429 rate limit.}$nl$finish" 1 ;;
    local_enospc) ac_child "$start$nl$(ac_oc_tool 'ENOSPC: no space left on device, write')$nl$(ac_oc_error UnknownError 'ENOSPC: no space left on device, write')" 1 \
      $'Error: ENOSPC: no space left on device, write\nDisk quota exceeded' ;;
    provider_quota) ac_child "$start$nl$(ac_oc_error APIError 'Too Many Requests' 429)" 1 ;;
    foreign_quota)
      printf '{"messages":[{"type":"assistant","model":{"providerID":"other","id":"x-model"},"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"cost":0}]}\n' >"$FAKE_OUT/export.json"
      ac_child "$start$nl$(ac_oc_error APIError 'Too Many Requests' 429)" 1
      ;;
  esac
}

ac_agy_result() {
  jq -n -c --argjson r "$1" '{event: "result", result: ({conversation_id: "conv-1", duration_seconds: 1, num_turns: 1, usage: {}} + $r)}'
}

ac_case_agy() {
  local init='{"event":"init","conversation_id":"conv-1","init":{"model":"gemini-3.8-flash-low","permission_mode":"request-review"}}'
  local step='{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":0,"state":"DONE","step_type":"user_input"}}'
  local tool='{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":1,"state":"ERROR","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"npm test"},"error":{"message":"HTTP 429 Too Many Requests: rate limit"}}}}'
  local nl=$'\n'
  case $1 in
    success) ac_child "$(cat "$AC_FIXTURES/agy/stream-ok.jsonl")" 0 ;;
    startup_only) ac_child "$init$nl$step" 0 ;;
    malformed_tail) ac_child "$init$nl$step$nl"'{"event":"result","result":{"conversation_id":"conv-1","status":"SUCC' 0 ;;
    finished_junk) ac_child "$(cat "$AC_FIXTURES/agy/stream-ok.jsonl")$nl"'{"event":"step_update","step_upd' 0 ;;
    app_429) ac_child "$init$nl$step$nl$tool$nl$(ac_agy_result '{"status":"ERROR","response":"Tests fail: the payments API returns 429 rate limit.","error":"the task did not finish"}')" 1 ;;
    local_enospc) ac_child "$init$nl$step$nl$(ac_agy_result '{"status":"ERROR","response":"Build failed.","error":"write failed: ENOSPC: no space left on device"}')" 1 \
      'Error: ENOSPC: no space left on device, write' ;;
    provider_quota) ac_child "$(jq -c 'if .event == "init" then .init.model = "gemini-3.8-flash-low" else . end' "$AC_FIXTURES/agy/stream-quota.jsonl")" 1 \
      "$(cat "$AC_FIXTURES/agy/stream-quota.err")" ;;
    foreign_quota) ac_child "$(cat "$AC_FIXTURES/agy/stream-quota.jsonl")" 1 "$(cat "$AC_FIXTURES/agy/stream-quota.err")" ;;
  esac
}

ac_case_codex() {
  local scenario
  case $1 in
    success) scenario='{}' ;;
    startup_only) scenario='{"partial":true}' ;;
    malformed_tail) scenario='{"truncate":true}' ;;
    app_429) scenario='{"status":"failed","report":"Tests fail: the payments API returns HTTP 429 Too Many Requests (rate limit)."}' ;;
    local_enospc) scenario='{"status":"failed","error":{"codexErrorInfo":"other","message":"No space left on device (os error 28)"},"stderr":"ENOSPC: no space left on device, write"}' ;;
    provider_quota) scenario='{"status":"quota"}' ;;
    foreign_quota) scenario='{"status":"quota","model":"gpt-other"}' ;;
  esac
  jq -c --arg edit "$AC_EDIT" '. + {edit: $edit}' <<<"$scenario" >"$TEST_TMP/repo/scenario.json"
}

ac_fresh() {
  rm -rf "$STATE" "$TEST_TMP/repo"
  rm -f "$TEST_TMP"/prompt-stub-* "${FAKE_OUT:-$TEST_TMP/fake}/export.json"
  make_repo "$TEST_TMP/repo"
}

ac_json() { jq -r "$1" "$2"; }

ac_row() {
  local backend=$1 name=$2 exit=$3 status=$4 reason=$5 final=$6 stage_exit=$7 round=$8 provider=$9
  local disposition=${10} edit=${11} fallback=${12} label="$1 $2" rc=0 stage
  ac_fresh
  "ac_case_$backend" "$name"
  impl_run --pick "$(ac_pick "$backend")" --pick stub:x:low || rc=$?
  assert_eq "$exit" "$rc" "$label: impl exit ($(tail -n 3 "$TEST_TMP/err"))"
  assert_eq "$status" "$(summary_value status "$TEST_TMP/out")" "$label: console status"
  assert_eq "$reason" "$(summary_value reason "$TEST_TMP/out")" "$label: console reason"
  stage=$(only_stage)
  assert_eq "$final" "$(ac_json .final_status "$stage/summary.json")" "$label: stage final_status"
  assert_eq "$reason" "$(ac_json .reason "$stage/summary.json")" "$label: stage reason"
  assert_eq "$stage_exit" "$(ac_json .exit_code "$stage/summary.json")" "$label: stage exit_code"
  assert_eq "$backend" "$(ac_json .backend "$stage/round-1/summary.json")" "$label: round 1 backend"
  assert_eq "$round" "$(ac_json .status "$stage/round-1/summary.json")" "$label: round 1 status"
  assert_eq "$provider" "$(ac_json .provider_status "$stage/round-1/summary.json")" "$label: round 1 provider_status"
  assert_eq "$disposition" "$(ac_json .disposition "$stage/round-1/summary.json")" "$label: round 1 disposition"
  assert_eq "$disposition" "$(cat "$stage/round-1/disposition")" "$label: round 1 disposition file"
  if [ "$edit" = yes ]; then
    assert_eq 'child edit' "$(cat "$TEST_TMP/repo/$AC_EDIT")" "$label: child edit in the repo"
  else
    assert_no_file "$TEST_TMP/repo/$AC_EDIT"
  fi
  if [ "$disposition" = retained ]; then
    assert_eq 'child edit' "$(cat "$stage/checkout/$AC_EDIT")" "$label: child edit kept in the checkout"
  fi
  if [ "$fallback" = yes ]; then
    assert_file "$TEST_TMP/prompt-stub-round2.md"
    assert_eq stub "$(ac_json .backend "$stage/round-2/summary.json")" "$label: round 2 backend"
    assert_eq published "$(cat "$stage/round-2/disposition")" "$label: round 2 disposition"
  else
    assert_no_file "$TEST_TMP/prompt-stub-round2.md"
    assert_no_file "$stage/round-2"
  fi
  AC_RAN=$((AC_RAN + 1))
}

ac_contract() {
  local backend=$1 line rows=() fields=() skipped=0
  ac_setup "$backend"
  while IFS= read -r line; do rows+=("$line"); done < <(ac_table | grep "^$backend|")
  assert_eq "$AC_CASES" "${#rows[@]}" "$backend: table rows"
  for line in "${rows[@]}"; do
    IFS='|' read -r -a fields <<<"$line"
    if [ "${fields[2]}" = n/a ]; then
      skipped=$((skipped + 1))
      continue
    fi
    ac_row "${fields[@]}"
  done
  assert_eq "$AC_CASES" "$((AC_RAN + skipped))" "$backend: rows checked"
}

test_adapter_contract_deepseek() { ac_contract deepseek; }

test_adapter_contract_opencode() { ac_contract opencode; }

test_adapter_contract_agy() { ac_contract agy; }

test_adapter_contract_codex() { ac_contract codex; }

test_adapter_contract_codex_ignores_pythonpath_modules() {
  local rc=0 planted="$TEST_TMP/planted"
  ac_setup codex
  ac_fresh
  ac_case_codex success
  plant_python_modules "$planted" secrets
  PYTHONPATH="$planted" impl_run --pick "$(ac_pick codex)" --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "impl exit ($(tail -n 3 "$TEST_TMP/err"))"
  assert_eq 'child edit' "$(cat "$TEST_TMP/repo/$AC_EDIT")" "child edit in the repo"
  assert_no_file "$planted/secrets.py.ran"
}

test_adapter_contract_passes_network_env_and_reports_in_check() {
  local backend env_file rc=0
  for backend in deepseek opencode agy codex; do
    ac_setup "$backend"
    ac_fresh
    if [ "$backend" = codex ]; then
      printf '{"git_probe":true,"edit":"child.txt"}\n' >"$TEST_TMP/repo/scenario.json"
      env_file="$TEST_TMP/repo/git-probe/env"
    else
      "ac_case_$backend" success
      env_file="$FAKE_OUT/env"
    fi
    HTTPS_PROXY=http://proxy.example:8443 \
    NO_PROXY=localhost,127.0.0.1 \
    SSL_CERT_FILE=/tmp/ca.pem \
    NODE_EXTRA_CA_CERTS=/tmp/node-ca.pem \
    UNRELATED_SECRET=drop-me \
      impl_run --pick "$(ac_pick "$backend")" || rc=$?
    assert_eq 0 "$rc" "$backend network env run: $(tail -n 5 "$TEST_TMP/err")"
    grep -qxF 'HTTPS_PROXY=http://proxy.example:8443' "$env_file" || fail "$backend missing HTTPS_PROXY"
    grep -qxF 'NO_PROXY=localhost,127.0.0.1' "$env_file" || fail "$backend missing NO_PROXY"
    grep -qxF 'SSL_CERT_FILE=/tmp/ca.pem' "$env_file" || fail "$backend missing SSL_CERT_FILE"
    grep -qxF 'NODE_EXTRA_CA_CERTS=/tmp/node-ca.pem' "$env_file" || fail "$backend missing NODE_EXTRA_CA_CERTS"
    if grep -qF 'UNRELATED_SECRET=' "$env_file"; then fail "$backend leaked UNRELATED_SECRET"; fi

    if [ "$backend" = opencode ]; then
      grep -qxF 'HTTPS_PROXY=http://proxy.example:8443' "$FAKE_OUT/auth/env" || fail "opencode auth missing HTTPS_PROXY"
    fi
    rm -f "$env_file"
  done

  rc=0
  HTTPS_PROXY=http://user:secret-pass@proxy.example:8443 \
  NO_PROXY=localhost,127.0.0.1 \
  SSL_CERT_FILE=/tmp/ca.pem \
  NODE_EXTRA_CA_CERTS=/tmp/node-ca.pem \
    "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  grep -qxF 'network env: HTTPS_PROXY, NO_PROXY, SSL_CERT_FILE, NODE_EXTRA_CA_CERTS' "$TEST_TMP/out" ||
    fail "missing network env line: $(cat "$TEST_TMP/out")"
  if grep -qF 'secret-pass' "$TEST_TMP/out" "$TEST_TMP/err"; then fail "check printed proxy value"; fi
}
