#!/bin/bash

ir_env() {
  impl_env
  make_repo "$TEST_TMP/repo"
  export AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/desktop"
  mkdir "$AI_ORCHESTRATOR_DATA_DIR"
  cat >"$AI_ORCHESTRATOR_DATA_DIR/settings.json" <<'JSON'
{
  "subscriptions": [
    {
      "id": "work", "name": "DeepSeek Work", "backend": "deepseek", "enabled": true,
      "isDefault": false, "showQuota": true, "preLaunchCommand": null,
      "models": ["pro", "flash"], "configDir": "~/.deepseek-work",
      "env": {"AUTH_TOKEN": "fixture-private-auth"}
    },
    {
      "id": "personal", "name": "DeepSeek Personal", "backend": "deepseek", "enabled": true,
      "isDefault": true, "showQuota": true, "preLaunchCommand": null,
      "models": ["deepseek-flash[1m]"], "configDir": null, "env": {}
    },
    {
      "id": "chatgpt", "name": "ChatGPT", "backend": "codex", "enabled": true,
      "isDefault": true, "showQuota": true, "preLaunchCommand": null,
      "models": null, "configDir": null, "env": {}
    },
    {"id": "disabled", "name": "Disabled account", "backend": "deepseek", "enabled": false, "env": {}}
  ]
}
JSON
  chmod 600 "$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  cp "$REPO/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/deepseek.sh"
  cp "$REPO/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/codex.sh"
  cat >>"$IMPL_ADAPTER_DIR/deepseek.sh" <<'BASH'

BOUND_SUBSCRIPTION=""

adapter_bind_subscription() {
  BOUND_SUBSCRIPTION=$1
  printf 'bind %s\n' "$BOUND_SUBSCRIPTION" >>"$TEST_TMP/calls"
  if [ "${IR_BIND_FAIL_ID:-}" = "$BOUND_SUBSCRIPTION" ]; then
    echo "fixture-private-auth" >&2
    return 4
  fi
}

adapter_check() {
  [ "$BOUND_SUBSCRIPTION" = "$SUBSCRIPTION_ID" ] || return 2
  printf 'check %s\n' "$BOUND_SUBSCRIPTION" >>"$TEST_TMP/calls"
}
BASH
  cat >>"$IMPL_ADAPTER_DIR/codex.sh" <<'BASH'

adapter_check() {
  echo 'check codex' >>"$TEST_TMP/calls"
}
BASH
}

ir_routes() {
  AI_IMPL_ROUTES_JSON=$(
    IMPL_HOME=$REPO
    # shellcheck source=/dev/null
    . "$IMPL_HOME/lib/subscription-routes.sh"
    subscription_routes_build "$@"
  )
  export AI_IMPL_ROUTES_JSON
}

ir_clean_output() {
  if grep -F 'fixture-private-auth' "$TEST_TMP/out" "$TEST_TMP/err" >/dev/null; then
    fail "private subscription settings reached command output"
  fi
}

ir_reject() {
  local expected=$1 message=$2 rc=0
  shift 2
  impl_run "$@" || rc=$?
  assert_eq "$expected" "$rc" "$message"
  grep -F -- "$message" "$TEST_TMP/err" >/dev/null || fail "missing error [$message]"
  assert_no_file "$TEST_TMP/calls"
  ir_clean_output
}

test_impl_subscription_routes_capability_requires_no_repo() {
  local out
  out=$("$REPO/bin/impl" capabilities --json)
  jq -e '.schema == 1 and .implementerRoutes == 1 and (.version | type == "string" and length > 0) and (.commit == null or (.commit | type == "string" and length > 0))' <<< "$out" >/dev/null ||
    fail "unexpected capabilities: $out"
}

test_impl_subscription_routes_dry_run_uses_account_caps_and_model_aliases() {
  ir_env
  ir_routes deepseek@work:high+fixed deepseek@personal:medium
  export AI_COORDINATOR=codex AI_IMPL_LIMITS='irrelevant legacy caps' STUB_KIND=unknown
  impl_run --dry-run --json --pick deepseek@work:deepseek-v4-pro[1m]:max --pick deepseek@personal:flash:max
  jq -e '.would_run == "deepseek@work:deepseek-v4-pro[1m]:max"
    and .limits == ["deepseek@work:high+fixed","deepseek@personal:medium"]
    and .picks[0].subscription_id == "work" and .picks[0].account_name == "DeepSeek Work"
    and .picks[0].effort.used == "high" and .picks[0].effort.fixed_allowed == true
    and .picks[1].subscription_id == "personal" and .picks[1].effort.used == "medium"
    and .picks[1].effort.fixed_allowed == false and .picks[1].reason == "effort_unverifiable"
  ' "$TEST_TMP/out" >/dev/null || fail "dry run did not reflect per-account limits and readiness"
  assert_eq $'bind work\ncheck work\nbind personal\ncheck personal' "$(cat "$TEST_TMP/calls")"
  assert_no_file "$TEST_TMP/stub-resume-arg"
  ir_clean_output
}

test_impl_subscription_routes_rejects_unselected_ambiguous_and_reordered_picks() {
  ir_env
  ir_routes deepseek@work deepseek@personal
  ir_reject 8 'matches multiple subscriptions' --pick deepseek:pro:medium
  ir_reject 8 "route deepseek@other is not in this session's chain" --pick deepseek@other:pro:medium
  ir_reject 8 'must follow the configured chain order' \
    --pick deepseek@personal:flash:medium --pick deepseek@work:pro:medium
  export AI_IMPL_ROUTES_JSON='fixture-private-auth'
  ir_reject 2 'invalid route JSON' --pick stub:m:low
  export AI_IMPL_ROUTES_JSON=''
  ir_reject 2 'invalid route JSON' --pick stub:m:low
  unset AI_IMPL_ROUTES_JSON
  ir_reject 8 'named --pick requires an account-aware session chain' --pick deepseek@work:pro:medium
}

test_impl_subscription_routes_check_requires_the_authoritative_wire() {
  local rc=0
  ir_env
  unset AI_IMPL_ROUTES_JSON
  export AI_IMPL_CHAIN=deepseek@work
  "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "legacy chain cannot activate a named account"
  assert_no_file "$TEST_TMP/calls"
  ir_routes deepseek@work
  "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
  grep -Fx 'limits: (none)' "$TEST_TMP/out" >/dev/null || fail "named route unexpectedly has a cap"
  grep -Fx 'usable: deepseek@work' "$TEST_TMP/out" >/dev/null || fail "named route did not bind"
}

test_impl_subscription_routes_rejects_invalid_account_or_model_before_adapter() {
  ir_env
  ir_routes deepseek@work deepseek@missing
  ir_reject 2 'subscription missing was not found' \
    --pick deepseek@work:pro:low --pick deepseek@missing:pro:low
  ir_routes deepseek@work deepseek@disabled
  ir_reject 2 'subscription disabled is disabled' \
    --pick deepseek@work:pro:low --pick deepseek@disabled:pro:low
  ir_routes deepseek@work codex@work
  ir_reject 2 'subscription work does not belong to codex' \
    --pick deepseek@work:pro:low --pick codex@work:sol:low
  ir_routes deepseek@work deepseek@personal
  ir_reject 8 'model pro is not allowed for deepseek@personal' \
    --pick deepseek@work:pro:low --pick deepseek@personal:pro:low
}

test_impl_subscription_routes_allows_distinct_picks_of_the_same_account() {
  ir_env
  ir_routes deepseek@work
  ir_reject 8 'duplicate --pick for deepseek@work' \
    --pick deepseek:pro:low --pick deepseek@work:pro:low
  impl_run --dry-run --json --pick deepseek@work:pro:low --pick deepseek@work:flash:low
  jq -e '[.picks[].model.requested] == ["pro", "flash"] and all(.picks[]; .usable)' \
    "$TEST_TMP/out" >/dev/null || fail "distinct model picks of the same account were not admitted"
}

test_impl_subscription_routes_canonicalizes_saved_picks_and_checks_current_chain() {
  local stage rc=0
  ir_env
  ir_routes deepseek@work
  impl_run --pick deepseek:pro:medium
  stage=$(only_stage)
  assert_eq 'deepseek@work:pro:medium' "$(cat "$stage/picks")"
  printf 'Try again.\n' >"$TEST_TMP/feedback.md"
  "$IMPL" resume "${stage##*/}" "$TEST_TMP/feedback.md" --saved-picks --dry-run --json >"$TEST_TMP/out" 2>"$TEST_TMP/err"
  jq -e '.would_run == "deepseek@work:pro:medium" and .picks[0].account_name == "DeepSeek Work"' \
    "$TEST_TMP/out" >/dev/null || fail "saved picks preview did not retain the subscription"
  ir_routes deepseek@personal
  "$IMPL" resume "${stage##*/}" "$TEST_TMP/feedback.md" --saved-picks --dry-run --json >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 8 "$rc" "saved pick rejected by current chain"
  grep -F "route deepseek@work is not in this session's chain" "$TEST_TMP/err" >/dev/null ||
    fail "resume did not explain rejected saved pick"
  ir_clean_output
}

test_impl_subscription_routes_never_reuses_another_adapters_binding_hook() {
  local rc=0
  ir_env
  ir_routes deepseek@work codex@chatgpt
  impl_run --dry-run --json --pick deepseek@work:pro:low --pick codex@chatgpt:sol:low
  jq -e '.picks[1].reason == "not_ready"
    and .picks[1].check.exit == 2
    and .picks[1].check.output == ["codex@chatgpt: adapter does not support named subscriptions"]
  ' "$TEST_TMP/out" >/dev/null || fail "dry run did not fail closed for an unbound adapter"
  assert_eq $'bind work\ncheck work' "$(cat "$TEST_TMP/calls")"
  rm "$TEST_TMP/calls"
  impl_run --pick codex@chatgpt:sol:low || rc=$?
  assert_eq 2 "$rc" "named real run requires binding"
  assert_no_file "$TEST_TMP/calls"
  assert_no_file "$TEST_TMP/stub-resume-arg"
}

test_impl_subscription_routes_check_reports_account_readiness_and_masks_bind_output() {
  local rc=0
  ir_env
  ir_routes deepseek@work:high deepseek@personal
  export AI_COORDINATOR=codex IR_BIND_FAIL_ID=work
  "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 4 "$rc" "account-specific credentials are missing"
  grep -Fx 'chain: deepseek@work,deepseek@personal' "$TEST_TMP/out" >/dev/null || fail "wrong chain"
  grep -Fx 'limits: deepseek@work:high' "$TEST_TMP/out" >/dev/null || fail "wrong limits"
  grep -Fx 'account: DeepSeek Work (work)' "$TEST_TMP/out" >/dev/null || fail "missing account label"
  grep -Fx 'usable: deepseek@personal' "$TEST_TMP/out" >/dev/null || fail "wrong usable routes"
  grep -F 'transport: impl rounds.' "$TEST_TMP/out" >/dev/null || fail "wrong named route transport"
  assert_eq $'bind work\nbind personal\ncheck personal' "$(cat "$TEST_TMP/calls")"
  ir_clean_output
}

iu_env() {
  impl_env
  make_repo "$TEST_TMP/repo"
  export AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/desktop"
  mkdir "$AI_ORCHESTRATOR_DATA_DIR"
  jq -n '{subscriptions: ([["work", {CODEX_HOME: "~/work-codex", AUTH_TOKEN: "fixture-private-auth"}], ["broken", {}]]
    | map({id: .[0], name: ("Codex " + .[0]), backend: "codex", enabled: true, isDefault: false, showQuota: true,
      configDir: null, keychainService: null, preLaunchCommand: null, models: null, env: .[1]}))}' \
    >"$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  chmod 600 "$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  cp "$REPO/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/codex.sh"
  cp "$REPO/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/opencode.sh"
  cat >>"$IMPL_ADAPTER_DIR/codex.sh" <<'BASH'

. "$IMPL_HOME/adapters/lib/subscription-directory.sh"
IU_HOME=""

adapter_bind_subscription() {
  subscription_directory CODEX_HOME "$HOME/.codex" "$1" codex || return "$?"
  IU_HOME=$SUBSCRIPTION_DIRECTORY
}

adapter_usage() { echo "codex: home ${IU_HOME:-${CODEX_HOME:-default}}"; }
BASH
  cat >>"$IMPL_ADAPTER_DIR/opencode.sh" <<'BASH'

adapter_usage() {
  echo "opencode: data ${XDG_DATA_HOME:-default}"
  echo "second line"
}
BASH
  export CODEX_HOME="$HOME/outer-codex" XDG_DATA_HOME="$HOME/outer-data"
  ir_routes codex@work codex@broken codex@missing opencode
}

iu_usage() {
  "$IMPL" usage "$@" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

test_impl_subscription_routes_usage_binds_each_route_account() {
  local rc=0
  iu_env
  iu_usage || rc=$?
  assert_eq 2 "$rc" "a failed route makes usage fail"
  assert_eq "codex@work: home $HOME/work-codex
codex@broken: set CODEX_HOME on this subscription and sign in with codex login using that directory
codex@missing: subscriptions: subscription missing was not found
opencode: data $HOME/outer-data
opencode: second line" "$(cat "$TEST_TMP/out")" "usage by route"
  ir_clean_output
}

test_impl_subscription_routes_usage_accepts_a_route_or_backend_argument() {
  local rc=0
  iu_env
  iu_usage codex@work || fail "exact route: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  assert_eq "codex@work: home $HOME/work-codex" "$(cat "$TEST_TMP/out")" "exact route"
  iu_usage codex || rc=$?
  assert_eq 2 "$rc" "backend argument includes the broken route"
  assert_eq "codex@work: home $HOME/work-codex
codex@broken: set CODEX_HOME on this subscription and sign in with codex login using that directory
codex@missing: subscriptions: subscription missing was not found" "$(cat "$TEST_TMP/out")" "backend routes"
  rc=0
  iu_usage codex@other || rc=$?
  assert_eq 8 "$rc" "route outside the chain"
  grep -F "route codex@other is not in this session's chain" "$TEST_TMP/err" >/dev/null || fail "missing route error"
  iu_usage stub || fail "backend outside the chain: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  assert_eq "stub: no quota API (quota is detected when a run fails)" "$(cat "$TEST_TMP/out")" "default backend"
  unset AI_IMPL_ROUTES_JSON
  AI_IMPL_CHAIN=codex iu_usage || fail "legacy usage: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  assert_eq "codex: home $HOME/outer-codex" "$(cat "$TEST_TMP/out")" "legacy usage"
}

test_impl_subscription_routes_usage_report_reads_route_accounts() {
  iu_env
  "$IMPL" usage --repo "$TEST_TMP/repo" --json >"$TEST_TMP/out" 2>"$TEST_TMP/err" ||
    fail "usage report: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  jq -e --arg home "$HOME" '[.live[] | {backend, route, text}] == [
    {backend: "codex", route: "codex@work", text: "codex@work: home \($home)/work-codex"},
    {backend: "codex", route: "codex@broken",
     text: "codex@broken: set CODEX_HOME on this subscription and sign in with codex login using that directory"},
    {backend: "codex", route: "codex@missing", text: "codex@missing: subscriptions: subscription missing was not found"},
    {backend: "opencode", route: "opencode", text: "opencode: data \($home)/outer-data\nopencode: second line"}]
  ' "$TEST_TMP/out" >/dev/null || fail "report live quota is not per route: $(jq -c .live "$TEST_TMP/out")"
  "$IMPL" usage codex --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || fail "text report failed"
  grep -F "  codex@work: home $HOME/work-codex" "$TEST_TMP/out" >/dev/null || fail "text report: $(cat "$TEST_TMP/out")"
  if grep -F "opencode:" "$TEST_TMP/out" >/dev/null; then fail "backend filter ignored in report"; fi
  ir_clean_output
}
