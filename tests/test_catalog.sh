#!/bin/bash

test_catalog_valid_json() {
  local f="$REPO/config/catalog.json"
  assert_file "$f"
  jq -e '.schema == 1' "$f" >/dev/null || fail "catalog schema is not 1"
  jq -e '(.efforts | type == "array") and (.coordinators | type == "object") and (.implementers | type == "object")' "$f" >/dev/null ||
    fail "catalog missing top-level sections"
}

test_catalog_alias_ids() {
  local lib="$REPO/lib/catalog.sh" pair backend alias want got
  assert_file "$lib"
  # shellcheck disable=SC2034
  IMPL_HOME="$REPO"
  # shellcheck source=/dev/null
  . "$lib"
  for pair in \
    "opencode:light:minimax-m3" \
    "opencode:mid:glm-5.3" \
    "opencode:strong:qwen3.8-max" \
    "opencode:max:kimi-k3" \
    "agy:neon:gemini-4-neon" \
    "agy:hydrogen:gemini-4-hydrogen" \
    "agy:carbon:gemini-4-carbon" \
    "agy:argon:gemini-4-argon" \
    "agy:flash:gemini-3.8-flash" \
    "agy:opus:claude-opus-5-5" \
    "agy:sonnet:claude-sonnet-5-5" \
    "agy:gpt-oss:gpt-oss-120b" \
    "claude:opus:claude-opus-5-5" \
    "claude:sonnet:claude-sonnet-5-5" \
    "claude:haiku:claude-haiku-5-5" \
    "claude:fable:claude-fable-5-2" \
    "deepseek:pro:deepseek-v4-pro[1m]" \
    "deepseek:flash:deepseek-flash[1m]" \
    "codex:sol:gpt-6.2-sol" \
    "codex:astra:gpt-6.2-astra"
  do
    IFS=: read -r backend alias want <<< "$pair"
    got=$(catalog_alias_id "$backend" "$alias")
    assert_eq "$want" "$got" "$backend:$alias"
  done
  assert_eq "" "$(catalog_alias_id opencode glm-5.3)" "opencode full id"
  assert_eq "" "$(catalog_alias_id claude unknown)" "claude unknown alias"
}

test_catalog_ai_lists() {
  local out custom="$TEST_TMP/custom-catalog.json"
  out=$(AI_DRY_RUN=1 "$REPO/bin/ai" --help)
  if grep -q 'claude:' <<< "$out"; then fail "disabled coordinator in catalog help: $out"; fi
  grep -qxF '                           agy:   neon (default), carbon' <<< "$out" || fail "agy models line: $out"
  grep -qxF '                           codex: sol (default), astra' <<< "$out" || fail "codex models line: $out"
  grep -qxF '                           sol, astra: low, medium, high, xhigh, max' <<< "$out" || fail "sol/astra efforts: $out"
  grep -qxF '                           neon:       low, medium, high, xhigh' <<< "$out" || fail "neon efforts: $out"
  grep -qxF '                           carbon:     low, medium, high' <<< "$out" || fail "carbon efforts: $out"

  cat > "$custom" <<'EOF'
{"schema":1,
 "efforts":["low","high"],
 "coordinators":{
   "codex":{"default":"alpha","defaultEffort":"low","defaultMode":"safe","modes":{
     "safe":{"acp":"safe","cli":"safe","label":"Safe","description":"Safe mode"},
     "fast":{"acp":"fast","cli":"fast","label":"Fast","description":"Fast mode"}},
     "models":{
     "alpha":{"id":"gpt-alpha-1","efforts":["low","high"]},
     "beta":{"id":"gpt-beta-1","efforts":["low","high"]}}},
   "agy":{"default":"gamma","defaultEffort":"low","defaultMode":"safe","modes":{
     "safe":{"acp":"safe","cli":null,"label":"Safe","description":"Safe mode"}},
     "models":{
     "gamma":{"id":"gemini-gamma-1","efforts":["low"]}}}},
 "implementers":{}}
EOF
  out=$(CATALOG_FILE="$custom" AI_DRY_RUN=1 "$REPO/bin/ai" --help)
  grep -qxF '                           codex: alpha (default), beta' <<< "$out" || fail "custom codex line: $out"
  grep -qxF '                           agy:   gamma (default)' <<< "$out" || fail "custom agy line: $out"
  grep -qxF '  --coordinator-effort   Coordinator effort. Default: low.' <<< "$out" || fail "custom default effort: $out"
  grep -qxF '                           alpha, beta: low, high' <<< "$out" || fail "custom alpha/beta efforts: $out"
  grep -qxF '                           gamma:       low' <<< "$out" || fail "custom gamma efforts: $out"
  if grep -q 'claude: opus' <<< "$out"; then fail "hard-coded model leaked: $out"; fi
  if grep -q 'opus, fable:' <<< "$out"; then fail "hard-coded efforts leaked: $out"; fi
}

test_catalog_missing() {
  local rc=0 bad="$TEST_TMP/bad.json" wrong="$TEST_TMP/wrong.json"
  CATALOG_FILE=/nope AI_DRY_RUN=1 "$REPO/bin/ai" --help >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "exit for missing catalog (--help)"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout for missing catalog"
  grep -qF 'catalog missing or invalid: /nope' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"

  rc=0
  CATALOG_FILE=/nope AI_DRY_RUN=1 "$REPO/bin/ai" --coordinator codex --implementor opencode >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "exit for missing catalog (run)"
  grep -qF 'catalog missing or invalid: /nope' "$TEST_TMP/err" || fail "run message: $(cat "$TEST_TMP/err")"

  printf '{bad\n' > "$bad"
  rc=0
  CATALOG_FILE="$bad" AI_DRY_RUN=1 "$REPO/bin/ai" --help >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "exit for invalid json"
  grep -qF "catalog missing or invalid: $bad" "$TEST_TMP/err" || fail "invalid json message: $(cat "$TEST_TMP/err")"

  printf '{"schema":2}\n' > "$wrong"
  rc=0
  CATALOG_FILE="$wrong" AI_DRY_RUN=1 "$REPO/bin/ai" --help >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "exit for wrong schema"
  grep -qF "catalog missing or invalid: $wrong" "$TEST_TMP/err" || fail "wrong schema message: $(cat "$TEST_TMP/err")"
}

test_catalog_modes() {
  local f="$REPO/config/catalog.json" c
  for c in claude agy; do
    # shellcheck disable=SC2016
    assert_eq "auto accept-edits default plan" \
      "$(jq -r --arg c "$c" '.coordinators[$c].modes | keys_unsorted | join(" ")' "$f")" \
      "$c modes order"
    # shellcheck disable=SC2016
    assert_eq "auto" \
      "$(jq -r --arg c "$c" '.coordinators[$c].defaultMode' "$f")" \
      "$c defaultMode"
    # shellcheck disable=SC2016
    if jq -e --arg c "$c" '.coordinators[$c].modes | has("bypassPermissions")' "$f" >/dev/null; then
      fail "$c must not have bypassPermissions"
    fi
  done
  assert_eq "acceptEdits" "$(jq -r '.coordinators.claude.modes["accept-edits"].acp' "$f")" "claude accept-edits acp"
  assert_eq "acceptEdits" "$(jq -r '.coordinators.claude.modes["accept-edits"].cli' "$f")" "claude accept-edits cli"
  assert_eq "manual" "$(jq -r '.coordinators.claude.modes.default.cli' "$f")" "claude default cli"
  jq -e '.coordinators.agy.modes.default.cli == null' "$f" >/dev/null || fail "agy default cli is not null"
  assert_eq "auto accept-edits default" "$(jq -r '.coordinators.codex.modes | keys_unsorted | join(" ")' "$f")" "codex supported modes"
  assert_eq agent "$(jq -r '.coordinators.codex.modes.auto.acp' "$f")" "codex auto review mode"
  assert_eq workspace-write "$(jq -r '.coordinators.codex.modes["accept-edits"].acp' "$f")" "codex workspace mode"
  assert_eq read-only "$(jq -r '.coordinators.codex.modes.default.acp' "$f")" "codex read-only mode"
}

test_catalog_check_modes_validation() {
  local f="$REPO/config/catalog.json" lib="$REPO/lib/catalog.sh"
  local bad_default="$TEST_TMP/bad-default-mode.json" bad_acp="$TEST_TMP/bad-acp.json" rc=0
  # shellcheck source=/dev/null
  . "$lib"

  jq '.coordinators.claude.defaultMode = "nope"' "$f" > "$bad_default"
  catalog_check "$bad_default" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "exit for unknown defaultMode"
  grep -qF "catalog missing or invalid: $bad_default" "$TEST_TMP/err" || fail "bad defaultMode message: $(cat "$TEST_TMP/err")"

  jq 'del(.coordinators.agy.modes.plan.acp)' "$f" > "$bad_acp"
  rc=0
  catalog_check "$bad_acp" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "exit for missing acp"
  grep -qF "catalog missing or invalid: $bad_acp" "$TEST_TMP/err" || fail "missing acp message: $(cat "$TEST_TMP/err")"
}
