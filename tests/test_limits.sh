#!/bin/bash

test_limit_clamps() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_LIMITS=stub:medium impl_run --pick stub:x:max || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq medium "$(cat "$sdir/round-1/effort")" "round-1 effort"
  assert_eq "max -> medium (limit) (stub effort medium)" "$(summary_value effort "$TEST_TMP/out")" "effort line"
  assert_eq medium "$(summary_value limit "$TEST_TMP/out")" "limit line"
}

test_limit_not_needed() {
  local rc=0 sdir eff
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_LIMITS=stub:high impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq low "$(cat "$sdir/round-1/effort")" "round-1 effort"
  eff=$(summary_value effort "$TEST_TMP/out")
  assert_eq "low (stub effort low)" "$eff" "effort line"
  case $eff in *'->'*) fail "unexpected arrow in effort: $eff" ;; esac
  assert_eq high "$(summary_value limit "$TEST_TMP/out")" "limit line"
}

test_limit_other_backend() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_CHAIN=stub1,stub2 AI_IMPL_LIMITS=stub2:low impl_run --pick stub1:x:max || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq max "$(cat "$sdir/round-1/effort")" "round-1 effort"
  assert_eq "max (stub effort max)" "$(summary_value effort "$TEST_TMP/out")" "effort line"
  if grep -q '^limit: ' "$TEST_TMP/out"; then fail "unexpected limit line: $(cat "$TEST_TMP/out")"; fi
}

test_limit_variant_steps_down() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_VARIANTS="low max" AI_IMPL_LIMITS=stub:high impl_run --pick stub:x:high || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq low "$(cat "$sdir/round-1/effort")" "round-1 effort"
  assert_eq "high -> low (limit) (stub effort low)" "$(summary_value effort "$TEST_TMP/out")" "effort line"
  assert_eq high "$(summary_value limit "$TEST_TMP/out")" "limit line"
}

test_limit_no_variant_within_limit_skips() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_VARIANTS="max" AI_IMPL_LIMITS=stub:high impl_run --pick stub:x:high || rc=$?
  assert_eq 2 "$rc" "exit"
  assert_eq "not ready" "$(summary_value status "$TEST_TMP/out")" "status"
  grep -qxF 'fallback: stub stub/x has no variant within limit high -> next' "$TEST_TMP/out" ||
    fail "fallback line missing: $(cat "$TEST_TMP/out")"
  assert_no_file "$STATE"
}

test_limit_model_with_own_variant() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_CHAIN=stub1,stub2 AI_IMPL_LIMITS=stub1:high,stub2:high STUB_STUB1_APPLIED=xhigh \
    impl_run --pick stub1:x:high --pick stub2:y:high || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq stub2 "$(cat "$sdir/round-1/backend")" "round-1 backend"
  assert_eq high "$(cat "$sdir/round-1/effort")" "round-1 effort"
  grep -qxF 'fallback: stub1 stub/x has no variant within limit high -> next' "$TEST_TMP/out" ||
    fail "fallback line missing: $(cat "$TEST_TMP/out")"
}

test_limit_applies_to_resume() {
  local rc=0 sdir sid
  impl_env
  make_repo "$TEST_TMP/repo"
  impl_run --pick stub:x:high || rc=$?
  assert_eq 0 "$rc" "initial run exit"
  sdir=$(only_stage)
  sid=${sdir##*/}
  assert_eq high "$(cat "$sdir/round-1/effort")" "round-1 effort"
  printf 'Fix it.\n' >"$TEST_TMP/fb.md"
  rc=0
  AI_IMPL_LIMITS=stub:low "$IMPL" resume "$sid" "$TEST_TMP/fb.md" --pick stub:x:high >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" || rc=$?
  assert_eq 0 "$rc" "resume exit"
  assert_eq low "$(cat "$sdir/round-2/effort")" "round-2 effort"
  assert_eq "high -> low (limit) (stub effort low)" "$(summary_value effort "$TEST_TMP/out2")" "resume effort line"
  assert_eq low "$(summary_value limit "$TEST_TMP/out2")" "resume limit line"
}

test_limits_malformed_env() {
  local rc val bad
  impl_env
  make_repo "$TEST_TMP/repo"
  for val in "stub:huge" "stub" ":high" "stub:high,stub:low"; do
    rc=0
    AI_IMPL_LIMITS="$val" impl_run --pick stub:x:low || rc=$?
    assert_eq 2 "$rc" "exit for [$val]"
    bad=$val
    if [ "$val" = "stub:high,stub:low" ]; then bad="stub:low"; fi
    grep -qF "bad AI_IMPL_LIMITS item: $bad" "$TEST_TMP/err" ||
      fail "stderr for [$val]: $(cat "$TEST_TMP/err")"
    assert_no_file "$STATE"
  done
}

test_limit_score_uses_applied() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_MODEL=claude-opus-5-5 STUB_VARIANTS="low high" impl_run --pick stub:opus:medium || rc=$?
  assert_eq 0 "$rc" "exit for applied variant"
  assert_eq 52 "$(summary_value score "$TEST_TMP/out")" "score uses applied high (52), not medium (48)"
  rc=0
  STUB_MODEL=claude-opus-5-5 AI_IMPL_LIMITS=stub:low impl_run --pick stub:opus:max || rc=$?
  assert_eq 0 "$rc" "exit for clamped"
  assert_eq 35 "$(summary_value score "$TEST_TMP/out")" "score uses clamped low (35)"
}

test_limits_adapters_applied() {
  local bin="$TEST_TMP/bin"
  mkdir -p "$bin"
  cat >"$bin/claude" <<'EOF'
#!/bin/bash
exit 0
EOF
  cat >"$bin/agy" <<'EOF'
#!/bin/bash
cat <<'OUT'
gemini-4-neon-xhigh	Gemini 4 Neon (XHigh)
gemini-4-carbon-low	Gemini 4 Carbon (Low)
plain-model	Plain Model
OUT
EOF
  cat >"$bin/opencode" <<'EOF'
#!/bin/bash
printf '{"data":[{"providerID":"opencode-go","id":"minimax-m3","variants":[{"id":"low"},{"id":"high"}]},{"providerID":"opencode-go","id":"glm-5.3","variants":[]}]}\n'
EOF
  chmod +x "$bin/claude" "$bin/agy" "$bin/opencode"
  make_repo "$TEST_TMP/repo"
  printf 'Rule.\n' >"$TEST_TMP/rules.md"
  (
    set -euo pipefail
    PATH="$bin:$PATH"
    # shellcheck disable=SC2034
    PROG=impl IMPL_HOME="$REPO" REPO="$TEST_TMP/repo" RULES_FILE="$TEST_TMP/rules.md" CHILD_RULES_FILE="$TEST_TMP/rules.md"
    # shellcheck disable=SC2034
    EXTRA_ALLOW=()
    # shellcheck source=/dev/null
    . "$IMPL_HOME/lib/core-lib.sh"

    # shellcheck source=/dev/null
    . "$IMPL_HOME/adapters/deepseek.sh"
    adapter_resolve pro xhigh
    assert_eq max "${A_EFFORT_APPLIED:-}" "deepseek xhigh applied"
    adapter_resolve pro medium
    assert_eq medium "${A_EFFORT_APPLIED:-}" "deepseek medium applied"
    assert_eq known "${A_EFFORT_KIND:-}" "deepseek kind"

    # shellcheck source=/dev/null
    . "$IMPL_HOME/adapters/agy.sh"
    adapter_resolve neon max
    assert_eq xhigh "${A_EFFORT_APPLIED:-}" "agy nearest applied"
    assert_eq known "${A_EFFORT_KIND:-}" "agy nearest kind"
    adapter_resolve gemini-4-carbon-low high
    assert_eq low "${A_EFFORT_APPLIED:-}" "agy full id suffix applied"
    assert_eq known "${A_EFFORT_KIND:-}" "agy full id suffix kind"
    adapter_resolve plain-model high
    assert_eq "" "${A_EFFORT_APPLIED:-}" "agy full id without variant applied"
    assert_eq fixed "${A_EFFORT_KIND:-}" "agy full id without variant kind"

    # shellcheck source=/dev/null
    . "$IMPL_HOME/adapters/opencode.sh"
    adapter_resolve light medium
    assert_eq high "${A_EFFORT_APPLIED:-}" "opencode variant applied"
    assert_eq known "${A_EFFORT_KIND:-}" "opencode variant kind"
    adapter_resolve glm-5.3 low
    assert_eq "" "${A_EFFORT_APPLIED:-}" "opencode no variant applied"
    assert_eq fixed "${A_EFFORT_KIND:-}" "opencode no variant kind"
    echo reached >"$TEST_TMP/applied-done"
  )
  assert_eq reached "$(cat "$TEST_TMP/applied-done")" "applied test reached its end"
}

test_limit_unknown_effort_skips() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_KIND=unknown AI_IMPL_LIMITS=stub:high impl_run --pick stub:x:high || rc=$?
  assert_eq 2 "$rc" "exit"
  assert_eq "not ready" "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq no_usable_pick "$(summary_value reason "$TEST_TMP/out")" "reason"
  grep -qxF 'fallback: stub stub/x effort cannot be checked against limit high -> next' "$TEST_TMP/out" ||
    fail "fallback line missing: $(cat "$TEST_TMP/out")"
  assert_no_file "$STATE"
}

test_limit_unknown_effort_next_pick() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_CHAIN=stub1,stub2 AI_IMPL_LIMITS=stub1:high STUB_STUB1_KIND=unknown \
    impl_run --pick stub1:x:high --pick stub2:y:high || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq stub2 "$(cat "$sdir/round-1/backend")" "round-1 backend"
  grep -qxF 'fallback: stub1 stub/x effort cannot be checked against limit high -> next' "$TEST_TMP/out" ||
    fail "fallback line missing: $(cat "$TEST_TMP/out")"
  assert_eq stub1 "$(jq -r '.skipped[0].backend' "$sdir/summary.json")" "skipped backend"
  assert_eq effort_unverifiable "$(jq -r '.skipped[0].reason' "$sdir/summary.json")" "skipped reason"
  assert_eq known "$(jq -r '.effort.kind' "$sdir/round-1/summary.json")" "round-1 kind"
  assert_eq false "$(jq -r '.effort.fixed_allowed' "$sdir/round-1/summary.json")" "round-1 fixed_allowed"
}

test_limit_unknown_effort_allowed() {
  local rc=0 sdir rjson
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_KIND=unknown AI_IMPL_LIMITS=stub:high+fixed impl_run --pick stub:x:max || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  rjson="$sdir/round-1/summary.json"
  assert_eq high "$(summary_value limit "$TEST_TMP/out")" "limit line"
  grep -qxF 'effort: not checked against limit high (fixed effort allowed)' "$TEST_TMP/out" ||
    fail "note missing: $(cat "$TEST_TMP/out")"
  if grep -q '^fallback: ' "$TEST_TMP/out"; then fail "unexpected fallback: $(cat "$TEST_TMP/out")"; fi
  assert_eq unknown "$(jq -r '.effort.kind' "$rjson")" "kind"
  assert_eq true "$(jq -r '.effort.fixed_allowed' "$rjson")" "fixed_allowed"
  assert_eq high "$(jq -r '.effort.limit' "$rjson")" "limit"
  assert_eq null "$(jq -r '.effort.applied' "$rjson")" "applied"
  assert_eq true "$(jq '.notes | index("effort: not checked against limit high (fixed effort allowed)") != null' "$rjson")" "json note"
  assert_eq 0 "$(jq '.skipped | length' "$sdir/summary.json")" "no skips"
}

test_limit_fixed_effort_above_limit_skips() {
  local rc=0 limits
  impl_env
  make_repo "$TEST_TMP/repo"
  for limits in stub:high stub:high+fixed; do
    rc=0
    STUB_KIND=fixed STUB_APPLIED=max AI_IMPL_LIMITS=$limits impl_run --pick stub:x:low || rc=$?
    assert_eq 2 "$rc" "exit for $limits"
    grep -qxF 'fallback: stub stub/x runs fixed effort max, above limit high -> next' "$TEST_TMP/out" ||
      fail "fallback line missing for $limits: $(cat "$TEST_TMP/out")"
    assert_no_file "$STATE"
  done
}

test_limit_fixed_effort_above_limit_reason() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  AI_IMPL_CHAIN=stub1,stub2 AI_IMPL_LIMITS=stub1:high STUB_STUB1_KIND=fixed STUB_STUB1_APPLIED=max \
    impl_run --pick stub1:x:high --pick stub2:y:high || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq stub2 "$(cat "$sdir/round-1/backend")" "round-1 backend"
  assert_eq no_variant_within_limit "$(jq -r '.skipped[0].reason' "$sdir/summary.json")" "skipped reason"
}

test_limit_fixed_effort_within_limit_runs() {
  local rc=0 sdir rjson
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_KIND=fixed STUB_APPLIED=low AI_IMPL_LIMITS=stub:high impl_run --pick stub:x:high || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  rjson="$sdir/round-1/summary.json"
  assert_eq fixed "$(jq -r '.effort.kind' "$rjson")" "kind"
  assert_eq low "$(jq -r '.effort.applied' "$rjson")" "applied"
  assert_eq false "$(jq -r '.effort.fixed_allowed' "$rjson")" "fixed_allowed"
  if grep -q 'not checked against limit' "$TEST_TMP/out"; then fail "unexpected note: $(cat "$TEST_TMP/out")"; fi
}

test_limit_kind_recorded_without_limit() {
  local rc=0 sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_KIND=unknown impl_run --pick stub:x:max || rc=$?
  assert_eq 0 "$rc" "exit"
  sdir=$(only_stage)
  assert_eq unknown "$(jq -r '.effort.kind' "$sdir/round-1/summary.json")" "kind"
  assert_eq null "$(jq -r '.effort.limit' "$sdir/round-1/summary.json")" "limit"
  assert_eq false "$(jq -r '.effort.fixed_allowed' "$sdir/round-1/summary.json")" "fixed_allowed"
  if grep -q 'not checked against limit' "$TEST_TMP/out"; then fail "unexpected note: $(cat "$TEST_TMP/out")"; fi
}

test_limits_parse_fixed() {
  (
    set -euo pipefail
    # shellcheck source=/dev/null
    . "$REPO/lib/limits.sh"
    limits_parse "a:high+fixed, b:low"
    assert_eq high "$(limit_for a)" "limit a"
    assert_eq low "$(limit_for b)" "limit b"
    assert_eq "" "$(limit_for c)" "limit c"
    limit_allows_fixed a || fail "a should allow fixed"
    if limit_allows_fixed b; then fail "b should not allow fixed"; fi
    if limit_allows_fixed c; then fail "c should not allow fixed"; fi
    assert_eq "a high (fixed-effort models allowed), b low" "$(limits_format)" "format"
    local val rc
    for val in "a:high+x" "a:+fixed" "a:high+fixed+fixed" "a:fixed" "a:high+FIXED"; do
      rc=0
      limits_parse "$val" 2>"$TEST_TMP/parse-err" || rc=$?
      assert_eq 2 "$rc" "exit for [$val]"
      grep -qF "bad AI_IMPL_LIMITS item: $val" "$TEST_TMP/parse-err" || fail "stderr for [$val]: $(cat "$TEST_TMP/parse-err")"
      assert_eq "" "$(limits_format)" "entries cleared for [$val]"
    done
    echo reached >"$TEST_TMP/parse-done"
  )
  assert_eq reached "$(cat "$TEST_TMP/parse-done")" "parse test reached its end"
}

test_limits_env_rejects_bad_fixed() {
  local rc val
  impl_env
  make_repo "$TEST_TMP/repo"
  for val in "stub:high+x" "stub:+fixed"; do
    rc=0
    AI_IMPL_LIMITS="$val" impl_run --pick stub:x:low || rc=$?
    assert_eq 2 "$rc" "exit for [$val]"
    grep -qF "bad AI_IMPL_LIMITS item: $val" "$TEST_TMP/err" || fail "stderr for [$val]: $(cat "$TEST_TMP/err")"
    assert_no_file "$STATE"
  done
}

test_limits_opencode_effort_kinds() {
  local bin="$TEST_TMP/bin"
  mkdir -p "$bin"
  cat >"$bin/opencode" <<'EOF2'
#!/bin/bash
printf '{"data":[{"providerID":"opencode-go","id":"minimax-m3","variants":[]},{"providerID":"opencode-go","id":"kimi-k3","variants":[]},{"providerID":"opencode-go","id":"glm-5.3","variants":[{"id":"low"},{"id":"high"},{"id":"max"}]}]}\n'
EOF2
  chmod +x "$bin/opencode"
  make_repo "$TEST_TMP/repo"
  printf 'Rule.\n' >"$TEST_TMP/rules.md"
  (
    set -euo pipefail
    PATH="$bin:$PATH"
    # shellcheck disable=SC2034
    PROG=impl IMPL_HOME="$REPO" REPO="$TEST_TMP/repo" RULES_FILE="$TEST_TMP/rules.md" CHILD_RULES_FILE="$TEST_TMP/rules.md"
    # shellcheck disable=SC2034
    EXTRA_ALLOW=()
    # shellcheck source=/dev/null
    . "$IMPL_HOME/lib/core-lib.sh"
    # shellcheck source=/dev/null
    . "$IMPL_HOME/adapters/opencode.sh"
    A_EFFORT_KIND="" A_EFFORT_APPLIED=""
    adapter_resolve light high
    assert_eq opencode-go/minimax-m3 "$A_MODEL" "light model"
    assert_eq fixed "$A_EFFORT_KIND" "light kind"
    assert_eq "" "$A_EFFORT_APPLIED" "light applied"
    A_EFFORT_KIND="" A_EFFORT_APPLIED=""
    adapter_resolve minimax-m3 low
    assert_eq fixed "$A_EFFORT_KIND" "minimax-m3 id kind"
    assert_eq "" "$A_EFFORT_APPLIED" "minimax-m3 id applied"
    A_EFFORT_KIND="" A_EFFORT_APPLIED=""
    adapter_resolve max low
    assert_eq opencode-go/kimi-k3 "$A_MODEL" "max model"
    assert_eq fixed "$A_EFFORT_KIND" "max kind"
    assert_eq max "$A_EFFORT_APPLIED" "max applied"
    assert_eq "" "$OC_VARIANT" "max sends no variant"
    A_EFFORT_KIND="" A_EFFORT_APPLIED=""
    adapter_resolve kimi-k3 high
    assert_eq fixed "$A_EFFORT_KIND" "kimi-k3 id kind"
    assert_eq max "$A_EFFORT_APPLIED" "kimi-k3 id applied"
    A_EFFORT_KIND="" A_EFFORT_APPLIED=""
    adapter_resolve mid medium
    assert_eq known "$A_EFFORT_KIND" "mid kind"
    assert_eq high "$A_EFFORT_APPLIED" "mid applied"
    echo reached >"$TEST_TMP/kinds-done"
  )
  assert_eq reached "$(cat "$TEST_TMP/kinds-done")" "kinds test reached its end"
}
