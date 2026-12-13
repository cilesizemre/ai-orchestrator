#!/bin/bash

sr_source() {
  IMPL_HOME=$REPO
  unset AI_ORCHESTRATOR_DATA_DIR
  # shellcheck source=/dev/null
  . "$IMPL_HOME/lib/subscription-routes.sh"
}

sr_rejected() {
  local message=$1 rc=0
  shift
  "$@" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "subscription error status"
  assert_eq "" "$(cat "$TEST_TMP/out")" "subscription error stdout"
  grep -F -- "$message" "$TEST_TMP/err" >/dev/null || fail "missing error [$message]"
  if grep -F -- 'fixture-credential' "$TEST_TMP/err" >/dev/null; then fail "settings secret leaked"; fi
}

sr_settings() {
  mkdir -p "$1"
  cat >"$1/settings.json" <<'JSON'
{
  "subscriptions": [
    {
      "id": "work", "name": "DeepSeek · Work", "backend": "deepseek", "enabled": true,
      "isDefault": false, "showQuota": true, "preLaunchCommand": null,
      "models": ["pro"], "configDir": "~/.deepseek-work", "keychainService": "deepseek-work",
      "env": {"WORK_TOKEN": "fixture-credential", "MULTILINE": "line one\nline two"}
    },
    {"id": "inactive", "name": "Disabled account", "backend": "deepseek", "enabled": false, "env": {}}
  ]
}
JSON
  chmod 600 "$1/settings.json"
}

test_subscription_routes_parse_named_and_legacy_targets() {
  sr_source
  subscription_route_parse deepseek@work-account
  assert_eq deepseek "$ROUTE_BACKEND"
  assert_eq work-account "$ROUTE_SUBSCRIPTION_ID"
  subscription_route_parse codex
  assert_eq codex "$ROUTE_BACKEND"
  assert_eq "" "$ROUTE_SUBSCRIPTION_ID"
  local invalid rc
  for invalid in deepseek@ deepseek@bad@id deepseek@BAD 'deepseek@../x' deepseek:high unknown; do
    rc=0
    subscription_route_parse "$invalid" || rc=$?
    assert_eq 2 "$rc" "invalid route target"
    assert_eq "" "$ROUTE_BACKEND"
    assert_eq "" "$ROUTE_SUBSCRIPTION_ID"
  done
}

test_subscription_routes_build_and_lookup_in_order() {
  sr_source
  AI_ORCHESTRATOR_DATA_DIR=unreadable-relative-path
  export AI_ORCHESTRATOR_DATA_DIR
  local routes
  routes=$(subscription_routes_build deepseek@work:high+fixed codex deepseek@personal:medium)
  assert_eq '{"schema":1,"routes":[{"backend":"deepseek","subscriptionId":"work","maxEffort":"high","allowFixed":true},{"backend":"codex","subscriptionId":null,"maxEffort":null,"allowFixed":false},{"backend":"deepseek","subscriptionId":"personal","maxEffort":"medium","allowFixed":false}]}' "$routes"
  assert_eq "$routes" "$(subscription_routes_validate "$routes")" "wire round-trip"
  assert_eq '{"schema":1,"routes":[]}' "$(subscription_routes_build)" "empty wire"
  assert_eq '{"backend":"deepseek","subscriptionId":"personal","maxEffort":"medium","allowFixed":false,"index":2}' \
    "$(subscription_route_lookup "$routes" deepseek@personal)"
  sr_rejected 'not in the configured chain' subscription_route_lookup "$routes" deepseek
}

test_subscription_routes_reject_malformed_wire_and_conflicting_targets() {
  sr_source
  sr_rejected 'duplicate implementer route' subscription_routes_build deepseek@work:high deepseek@work:medium
  sr_rejected 'cannot mix bare and named' subscription_routes_build deepseek deepseek@work
  sr_rejected 'cannot mix bare and named' subscription_routes_build deepseek@work deepseek
  sr_rejected 'invalid implementer route values' subscription_routes_build deepseek@work:+fixed
  sr_rejected 'invalid AI_IMPL_ROUTES_JSON' subscription_routes_validate '{"schema":true,"routes":[]}'
  sr_rejected 'invalid route JSON' subscription_routes_validate 'fixture-credential'
  sr_rejected 'invalid implementer route fields' subscription_routes_validate \
    '{"schema":1,"routes":[{"backend":"deepseek","subscriptionId":"work","maxEffort":null,"allowFixed":false,"env":{"TOKEN":"fixture-credential"}}]}'
  sr_rejected 'invalid implementer route values' subscription_routes_validate \
    '{"schema":1,"routes":[{"backend":"deepseek","subscriptionId":"work","maxEffort":null,"allowFixed":true}]}'
}

test_subscription_routes_read_public_metadata_and_private_settings_separately() {
  sr_source
  sr_settings "$HOME/Library/Application Support/ai-orchestrator"
  subscription_route_account deepseek work | jq -e \
    '. == {backend:"deepseek",subscriptionId:"work",name:"DeepSeek · Work",models:["pro"]}' >/dev/null
  subscription_route_account_settings deepseek work | jq -e \
    '.configDir == "~/.deepseek-work" and .keychainService == "deepseek-work" and .env.WORK_TOKEN == "fixture-credential" and .env.MULTILINE == "line one\nline two"' >/dev/null

  AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/custom settings"
  export AI_ORCHESTRATOR_DATA_DIR
  sr_settings "$AI_ORCHESTRATOR_DATA_DIR"
  subscription_route_account deepseek work | jq -e '.subscriptionId == "work"' >/dev/null
  sr_rejected 'does not belong to codex' subscription_route_account codex work
  sr_rejected 'is disabled' subscription_route_account deepseek inactive
  sr_rejected 'was not found' subscription_route_account deepseek missing
}

test_subscription_routes_reject_bad_selected_settings_without_disclosure() {
  sr_source
  AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/account"
  export AI_ORCHESTRATOR_DATA_DIR
  sr_settings "$AI_ORCHESTRATOR_DATA_DIR"
  local file="$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  jq '.subscriptions[0].env.AI_IMPL_ROUTES_JSON = "fixture-credential"' "$file" >"$TEST_TMP/invalid.json"
  cat "$TEST_TMP/invalid.json" >"$file"
  sr_rejected 'has invalid settings' subscription_route_account deepseek work
  sr_settings "$AI_ORCHESTRATOR_DATA_DIR"
  jq '.subscriptions += [.subscriptions[0]]' "$file" >"$TEST_TMP/invalid.json"
  cat "$TEST_TMP/invalid.json" >"$file"
  sr_rejected 'defined more than once' subscription_route_account deepseek work
  sr_settings "$AI_ORCHESTRATOR_DATA_DIR"
  jq 'del(.subscriptions[0].showQuota)' "$file" >"$TEST_TMP/invalid.json"
  cat "$TEST_TMP/invalid.json" >"$file"
  sr_rejected 'has invalid settings' subscription_route_account deepseek work
  printf '%s\n' '{"secret":"fixture-credential"' >"$file"
  sr_rejected 'check the JSON' subscription_route_account deepseek work
}

test_subscription_routes_reject_unsafe_settings_locations() {
  sr_source
  AI_ORCHESTRATOR_DATA_DIR=relative-account
  export AI_ORCHESTRATOR_DATA_DIR
  sr_rejected 'must be an absolute path' subscription_route_account deepseek work

  AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/account"
  sr_settings "$AI_ORCHESTRATOR_DATA_DIR"
  chmod 640 "$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  sr_rejected 'private regular file' subscription_route_account deepseek work
  chmod 600 "$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  ln -s "$AI_ORCHESTRATOR_DATA_DIR" "$TEST_TMP/linked-account"
  AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/linked-account"
  sr_rejected 'path for symlinks' subscription_route_account deepseek work
  mkdir "$TEST_TMP/linked-file"
  ln -s "$TEST_TMP/account/settings.json" "$TEST_TMP/linked-file/settings.json"
  AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/linked-file"
  sr_rejected 'path for symlinks' subscription_route_account deepseek work

  make_repo "$TEST_TMP/repo"
  AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/repo/account"
  sr_settings "$AI_ORCHESTRATOR_DATA_DIR"
  sr_rejected 'outside any Git repository' subscription_route_account deepseek work

  git init --bare -q "$TEST_TMP/bare"
  AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/bare/account"
  sr_settings "$AI_ORCHESTRATOR_DATA_DIR"
  sr_rejected 'outside any Git repository' subscription_route_account deepseek work
}
