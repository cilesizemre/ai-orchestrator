#!/bin/bash
# shellcheck disable=SC2034

CANARY_HEX=0123456789abcdef0123456789abcdef0123456789abcdef

mode_of() { stat -f %Lp "$1"; }

load_core_lib() {
  PROG=impl
  IMPL_HOME=$REPO
  # shellcheck source=/dev/null
  . "$REPO/lib/core-lib.sh"
}

test_private_state_modes() {
  local rc=0 stage f
  umask 022
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_WRITES='sub/dir/new.txt=hello' STUB_STDERR='child warning' impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "run exit"
  stage=$(only_stage)
  assert_eq 755 "$(mode_of "$HOME/.local/state")" "parent of the state root keeps the user's mode"
  assert_eq 700 "$(mode_of "$STATE")" "state root"
  assert_eq 700 "$(mode_of "$stage")" "stage dir"
  for f in round-1/prompt.md round-1/stderr.log round-1/child.out round-1/summary.json round-1/changes.patch summary.json changes.patch repo; do
    assert_file "$stage/$f"
    assert_eq 600 "$(mode_of "$stage/$f")" "$f"
  done
  assert_eq hello "$(cat "$TEST_TMP/repo/sub/dir/new.txt")" "published file"
  assert_eq 644 "$(mode_of "$TEST_TMP/repo/sub/dir/new.txt")" "published file mode"
  assert_eq 755 "$(mode_of "$TEST_TMP/repo/sub/dir")" "published dir mode"
  assert_eq 755 "$(mode_of "$TEST_TMP/repo/sub")" "published parent dir mode"
}

test_private_state_tightens_existing_dirs() {
  local rc=0 stage
  umask 022
  impl_env
  make_repo "$TEST_TMP/repo"
  mkdir -p "$STATE"
  chmod 755 "$STATE"
  impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "run exit"
  assert_eq 700 "$(mode_of "$STATE")" "existing state root"
  stage=$(only_stage)
  chmod 755 "$STATE" "$stage"
  "$IMPL" changes "${stage##*/}" --live >"$TEST_TMP/out" 2>"$TEST_TMP/err" || fail "changes --live failed: $(cat "$TEST_TMP/err")"
  assert_eq 700 "$(mode_of "$STATE")" "state root on a later command"
  assert_eq 700 "$(mode_of "$stage")" "existing stage dir"
}

test_private_state_changes_only_reads() {
  local rc=0 stage
  umask 022
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "run exit"
  stage=$(only_stage)
  chmod 755 "$STATE" "$stage"
  "$IMPL" changes "${stage##*/}" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || fail "changes failed: $(cat "$TEST_TMP/err")"
  assert_eq 755 "$(mode_of "$STATE")" "state root after changes"
  assert_eq 755 "$(mode_of "$stage")" "stage dir after changes"
  assert_eq "" "$(cat "$TEST_TMP/err")" "changes stderr"
}

test_private_state_workspace_show_only_reads() {
  local rc=0 stage
  umask 022
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "run exit"
  stage=$(only_stage)
  chmod 755 "$STATE" "$stage"
  "$IMPL" workspace "${stage##*/}" show >"$TEST_TMP/out" 2>"$TEST_TMP/err" || fail "workspace show failed: $(cat "$TEST_TMP/err")"
  assert_eq 755 "$(mode_of "$STATE")" "state root after workspace show"
  assert_eq 755 "$(mode_of "$stage")" "stage dir after workspace show"
}

test_private_state_redacts_canaries() {
  local rc=0 stage s secrets
  fb_env
  STUB_STUB1_PRECHECK=9 STUB_STUB1_PRECHECK_OUT="quota: exhausted, retry with --token=abc123SECRET" \
    STUB_STUB2_OUTCOME=failed \
    STUB_STUB2_STDERR="tool --token=abc123SECRET
Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig
key $CANARY_HEX" \
    STUB_STUB2_NOTES="blocked: Bash curl --token=abc123SECRET -H 'Bearer eyJhbGciOiJIUzI1NiJ9.payload' $CANARY_HEX" \
    fb_run || rc=$?
  assert_eq 5 "$rc" "failed run exit"
  stage=$(only_stage)
  secrets=(abc123SECRET eyJhbGciOi "$CANARY_HEX")
  for s in "${secrets[@]}"; do
    if grep -qF -- "$s" "$TEST_TMP/out" "$TEST_TMP/err"; then fail "printed output leaks $s"; fi
    if grep -qF -- "$s" "$stage/summary.json" "$stage/round-1/summary.json"; then fail "summary.json leaks $s"; fi
    grep -qF -- "$s" "$stage/round-1/stderr.log" || fail "raw stderr lost $s"
  done
  grep -qF '[redacted]' "$TEST_TMP/out" || fail "no redaction in the printed summary"
  grep -qF -- "raw stderr: $stage/round-1/stderr.log" "$TEST_TMP/out" || fail "raw stderr path missing"
  grep -qF -- '--- child stderr (last 20 lines) ---' "$TEST_TMP/out" || fail "stderr section missing"
  jq -e '.notes | any(contains("[redacted]"))' "$stage/round-1/summary.json" >/dev/null || fail "notes not redacted"
  jq -e '.fallbacks | any(contains("[redacted]"))' "$stage/round-1/summary.json" >/dev/null || fail "fallbacks not redacted"
  jq -e '.skipped | any(.detail | contains("--token=[redacted]"))' "$stage/summary.json" >/dev/null || fail "skipped detail not redacted"
}

test_private_state_denial_notes_redact_before_cut() {
  local filler cmd json out
  load_core_lib
  filler=$(printf 'x%.0s' $(seq 1 100))
  cmd="$filler $CANARY_HEX"
  json=$(jq -n --arg cmd "$cmd" '{permission_denials: [{tool_name: "Bash", tool_input: {command: $cmd}}]}')
  out=$(denial_notes "$json")
  grep -qF "blocked: Bash $filler [redacted]" <<< "$out" || fail "denial not redacted: $out"
  if grep -qF -- "${CANARY_HEX:0:19}" <<< "$out"; then fail "a cut secret leaked: $out"; fi
}

test_private_state_redaction_keeps_ordinary_text() {
  local text
  load_core_lib
  text='ERROR: child output is not valid JSON (/Users/example/fixture-repo/state/st-20261128T101010-ab12/round-1/child.out)
model: claude-opus-4-5-20251101, opencode-go/minimax-m3, gpt-5.1-codex-max
commit 90f9a0e1b2c3 session 0193a2b4-5c6d-7e8f-9a0b-1c2d3e4f5a6b
tokens claude-opus-4-5: in 1200, cache_read 300, cache_write 0, out 450
est_deepseek_cost_usd (session so far, peak prices): 0.0123
fallback: stub1 precheck quota -> next
auth: missing (run agy once interactively)
tokens: 1234 in, 55 out
https://github.com/foo/bar'
  assert_eq "$text" "$(printf '%s\n' "$text" | redact_text)" "ordinary text changed"
}

test_private_state_redacts_colon_and_url_secrets() {
  local out s yaml_value=abcd1234efgh header_value=AbCdEf123456
  load_core_lib
  out=$(printf '%s\n' '{"password": "hunter2-very"}' "api_key: $yaml_value" "x-api-key: $header_value" \
    'postgres://user:s3cretpw@db.example.com/x' | redact_text)
  for s in hunter2-very "$yaml_value" "$header_value" s3cretpw; do
    if grep -qF -- "$s" <<<"$out"; then fail "leaks $s: $out"; fi
  done
  grep -qxF '{"password": "[redacted]"}' <<<"$out" || fail "json form: $out"
  grep -qxF 'api_key: [redacted]' <<<"$out" || fail "yaml form: $out"
  grep -qxF 'x-api-key: [redacted]' <<<"$out" || fail "header form: $out"
  grep -qxF 'postgres://[redacted]@db.example.com/x' <<<"$out" || fail "url form: $out"
}
