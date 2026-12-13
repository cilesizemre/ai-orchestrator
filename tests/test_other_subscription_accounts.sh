#!/bin/bash

# shellcheck source=/dev/null
. "$REPO/tests/fake-clis.sh"

named_native_fixture() {
  local backend=$1 id=$2 overrides=$3
  impl_env
  make_repo "$TEST_TMP/repo"
  export AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/desktop"
  mkdir -p "$AI_ORCHESTRATOR_DATA_DIR" "$TEST_TMP/bin"
  jq -n --arg backend "$backend" --arg id "$id" --argjson env "$overrides" '
    {subscriptions: [{id: $id, name: "Named account", backend: $backend, enabled: true,
      isDefault: false, showQuota: true, configDir: null, keychainService: null,
      preLaunchCommand: null, env: $env, models: null}]}' >"$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  chmod 600 "$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  cp "$REPO/adapters/$backend.sh" "$IMPL_ADAPTER_DIR/$backend.sh"
  export AI_IMPL_CHAIN="$backend"
  AI_IMPL_ROUTES_JSON=$(
    IMPL_HOME=$REPO
    # shellcheck source=/dev/null
    . "$IMPL_HOME/lib/subscription-routes.sh"
    subscription_routes_build "$backend@$id"
  )
  export AI_IMPL_ROUTES_JSON
}

named_native_check() {
  local expected=$1 rc=0
  "$IMPL" check --repo "$TEST_TMP/repo" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq "$expected" "$rc" "$(cat "$TEST_TMP/out" "$TEST_TMP/err")"
}

named_native_codex_fixture() {
  local fake="$TEST_TMP/bin/codex-fixture"
  export CODEX_BIN="$TEST_TMP/bin/codex" CODEX_HOME="$HOME/coordinator-home"
  cp "$REPO/tests/fixtures/codex/fake_codex.py" "$fake"
  chmod +x "$fake"
  {
    printf '#!/bin/bash\ncalls=%q\nfake=%q\n' "$TEST_TMP/codex-calls" "$fake"
    cat <<'BASH'
if [ -n "${OPENAI_API_KEY+x}${CODEX_API_KEY+x}${MODEL_PROVIDER+x}" ]; then
  echo 'unmanaged environment in Codex app server' >&2
  exit 2
fi
printf '%s\n' "${CODEX_HOME:-unset}" >>"$calls"
exec "$fake" "$@"
BASH
  } >"$CODEX_BIN"
  chmod +x "$CODEX_BIN"
}

test_other_subscription_accounts_codex_uses_selected_home_for_every_provider_call() {
  local stage rc=0
  named_native_fixture codex codex-work \
    '{"CODEX_HOME":"~/private-codex-profile","OPENAI_API_KEY":"fixture-private-codex-token","MODEL_PROVIDER":"unexpected"}'
  named_native_codex_fixture
  named_native_check 0
  /bin/bash -x "$IMPL" run "$TEST_TMP/prompt.md" --repo "$TEST_TMP/repo" \
    --pick codex@codex-work:gpt-test:high >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "named run: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  stage=$(only_stage)
  assert_eq thread-test "$(cat "$stage/round-1/session")" "named provider session"
  assert_eq "$HOME/private-codex-profile" "$(sort -u "$TEST_TMP/codex-calls")" "provider CODEX_HOME"
  assert_eq "$HOME/coordinator-home" "$CODEX_HOME" "caller CODEX_HOME"
  if grep -RF -e 'fixture-private-codex-token' -e 'private-codex-profile' "$stage" "$TEST_TMP/out" "$TEST_TMP/err"; then
    fail "raw Codex account settings in stage, CLI output or trace"
  fi
}

test_other_subscription_accounts_codex_canonical_and_bare_homes_are_independent() {
  named_native_fixture codex codex '{}'
  named_native_codex_fixture
  named_native_check 0
  assert_eq "$HOME/.codex" "$(sort -u "$TEST_TMP/codex-calls")" "canonical named profile"
  : >"$TEST_TMP/codex-calls"
  unset AI_IMPL_ROUTES_JSON
  named_native_check 0
  assert_eq "$CODEX_HOME" "$(sort -u "$TEST_TMP/codex-calls")" "legacy profile"
}

test_other_subscription_accounts_codex_refuses_missing_or_relative_custom_home() {
  local settings
  named_native_fixture codex codex-work '{}'
  named_native_codex_fixture
  named_native_check 2
  grep -Fq 'CODEX_HOME' "$TEST_TMP/out" || fail "missing Codex profile guidance"
  assert_no_file "$TEST_TMP/codex-calls"
  settings="$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  jq '.subscriptions[0].env.CODEX_HOME = "relative-fixture-private-path"' \
    "$settings" >"$TEST_TMP/changed.json"
  cat "$TEST_TMP/changed.json" >"$settings"
  named_native_check 2
  assert_no_file "$TEST_TMP/codex-calls"
  if grep -F 'relative-fixture-private-path' "$TEST_TMP/out" "$TEST_TMP/err"; then
    fail "invalid Codex account path leaked"
  fi
}

named_native_opencode_fixture() {
  local executable="$TEST_TMP/bin/opencode"
  oc_fake
  mv "$executable" "$TEST_TMP/bin/opencode-fixture"
  {
    printf '#!/bin/bash\nout=%q\nfake=%q\n' "$FAKE_OUT" "$TEST_TMP/bin/opencode-fixture"
    cat <<'BASH'
[ -z "${OPENCODE_API_KEY+x}${OPENCODE_CONFIG_CONTENT+x}${GIT_DIR+x}" ] || exit 2
if [ "$*" = 'api --standalone GET /api/provider' ]; then
  printf 'providers|%s|%s\n' "$XDG_DATA_HOME" "$OPENCODE_DISABLE_PROJECT_CONFIG" >>"$out/named-calls"
  [ -f "$OPENCODE_CONFIG_DIR/opencode.json" ] || exit 2
  [ "$(cat "$out/auth-config-dir")" = "$OPENCODE_CONFIG_DIR" ] || exit 2
  cat "$out/providers.json"
  exit
fi
printf '%s|%s|%s\n' "$1" "$XDG_DATA_HOME" "$OPENCODE_DISABLE_PROJECT_CONFIG" >>"$out/named-calls"
if [ "$1" = auth ]; then
  [ "$*" = 'auth list --standalone --format json' ] || exit 2
  [ -f "$OPENCODE_CONFIG_DIR/opencode.json" ] || exit 2
  printf '%s\n' "$OPENCODE_CONFIG_DIR" >"$out/auth-config-dir"
  cat "$out/credentials.json"
  exit
fi
exec "$fake" "$@"
BASH
  } >"$executable"
  chmod +x "$executable"
  printf '%s\n' '[{"id":"opencode-go","connections":[{"type":"credential","id":"private-native-id"}]}]' \
    >"$FAKE_OUT/credentials.json"
}

test_other_subscription_accounts_opencode_uses_selected_native_go_profile() {
  local stage
  named_native_fixture opencode go-work \
    '{"XDG_DATA_HOME":"~/private-go-profile","OPENCODE_DISABLE_PROJECT_CONFIG":"0","OPENCODE_CONFIG_CONTENT":"fixture-private-open-code-config"}'
  named_native_opencode_fixture
  export XDG_DATA_HOME="$HOME/unselected-go-profile" OPENCODE_API_KEY="fixture-private-inherited-key"
  impl_run --pick opencode@go-work:light:high || fail "OpenCode run: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  assert_eq "auth|$HOME/private-go-profile|1
api|$HOME/private-go-profile|1
run|$HOME/private-go-profile|1
session|$HOME/private-go-profile|1" "$(cat "$FAKE_OUT/named-calls")" "Go profile in every subprocess"
  grep -qxF "XDG_DATA_HOME=$HOME/private-go-profile" "$FAKE_OUT/env" || fail "named profile missing in child env"
  grep -qxF 'OPENCODE_DISABLE_PROJECT_CONFIG=1' "$FAKE_OUT/env" || fail "project config protection lost"
  stage=$(only_stage)
  assert_eq ses_1 "$(cat "$stage/round-1/session")" "named Go session"
  if grep -RF -e 'fixture-private-open-code-config' -e 'private-native-id' -e 'private-go-profile' \
    "$TEST_TMP/out" "$TEST_TMP/err" "$stage"; then
    fail "raw OpenCode account settings or credential record in stage or CLI output"
  fi
}

test_other_subscription_accounts_opencode_uses_shared_integration_for_go() {
  local stage
  named_native_fixture opencode go-work '{"XDG_DATA_HOME":"~/private-go-profile"}'
  named_native_opencode_fixture
  export XDG_DATA_HOME="$HOME/unselected-go-profile" OPENCODE_API_KEY="fixture-private-inherited-key"
  printf '%s\n' '[{"id":"opencode","connections":[{"type":"credential","id":"private-native-id","status":null}]}]' \
    >"$FAKE_OUT/credentials.json"
  printf '%s\n' '{"data":[{"id":"opencode-go","integrationID":"opencode","activation":"enabled"}]}' \
    >"$FAKE_OUT/providers.json"
  impl_run --pick opencode@go-work:light:high || fail "OpenCode run: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  assert_eq "auth|$HOME/private-go-profile|1
providers|$HOME/private-go-profile|1
api|$HOME/private-go-profile|1
run|$HOME/private-go-profile|1
session|$HOME/private-go-profile|1" "$(cat "$FAKE_OUT/named-calls")" "Go profile in every subprocess"
  stage=$(only_stage)
  assert_eq ses_1 "$(cat "$stage/round-1/session")" "shared Go session"
  if grep -RF -e 'fixture-private-inherited-key' -e 'private-native-id' -e 'private-go-profile' \
    "$TEST_TMP/out" "$TEST_TMP/err" "$stage"; then
    fail "raw OpenCode account settings or credential record in stage or CLI output"
  fi
}

test_other_subscription_accounts_opencode_requires_active_go_provider_for_shared_integration() {
  local reply
  named_native_fixture opencode go-work '{"XDG_DATA_HOME":"~/go-work-profile"}'
  named_native_opencode_fixture
  printf '%s\n' '[{"id":"opencode","connections":[{"type":"credential"}]}]' >"$FAKE_OUT/credentials.json"
  named_native_check 4
  for reply in \
    '{"data":[{"id":"opencode","integrationID":"opencode","activation":"enabled"}]}' \
    '{"data":[{"id":"opencode-go","integrationID":"opencode","activation":"disabled"}]}' \
    '{"data":[{"id":"opencode-go","integrationID":"other","activation":"enabled"}]}' \
    '{"data":{"id":"opencode-go","integrationID":"opencode","activation":"enabled"}}' \
    'not json'; do
    printf '%s\n' "$reply" >"$FAKE_OUT/providers.json"
    named_native_check 4
  done
  printf '%s\n' '[{"id":"opencode","connections":[{"type":"credential","status":{"status":"needs_auth"}}]}]' \
    >"$FAKE_OUT/credentials.json"
  printf '%s\n' '{"data":[{"id":"opencode-go","integrationID":"opencode","activation":"enabled"}]}' \
    >"$FAKE_OUT/providers.json"
  : >"$FAKE_OUT/named-calls"
  named_native_check 4
  assert_eq "auth|$HOME/go-work-profile|1" "$(cat "$FAKE_OUT/named-calls")" "no provider probe without native auth"
}

test_other_subscription_accounts_opencode_requires_go_native_credentials() {
  local settings mode
  named_native_fixture opencode go-work '{"XDG_DATA_HOME":"~/go-work-profile"}'
  named_native_opencode_fixture
  printf '%s\n' '[{"id":"opencode","connections":[{"type":"credential"}]},{"id":"opencode-go","connections":[{"type":"env","name":"OPENCODE_API_KEY"}]}]' \
    >"$FAKE_OUT/credentials.json"
  named_native_check 4
  grep -Fxq 'go credentials: missing (run: opencode auth login for OpenCode Go with the selected XDG_DATA_HOME)' "$TEST_TMP/out" ||
    fail "OpenCode did not reject Zen and ambient key credentials"
  settings="$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  for mode in with-path key-only; do
    jq --arg mode "$mode" '
      .subscriptions[0].env |= ((if $mode == "key-only" then {} else . end)
        + {OPENCODE_API_KEY:"fixture-private-go-token"})' "$settings" >"$TEST_TMP/changed.json"
    cat "$TEST_TMP/changed.json" >"$settings"
    : >"$FAKE_OUT/named-calls"
    named_native_check 2
    grep -Fq 'OPENCODE_API_KEY' "$TEST_TMP/out" || fail "missing OpenCode key-conflict guidance"
    assert_eq "" "$(cat "$FAKE_OUT/named-calls")" "no profile probe with ambiguous auth sources"
    if grep -Fq 'fixture-private-go-token' "$TEST_TMP/out" "$TEST_TMP/err"; then
      fail "named OpenCode key leaked"
    fi
  done
}

test_other_subscription_accounts_agy_binds_only_current_native_login() {
  local agent_settings
  named_native_fixture agy agy '{}'
  agy_fake
  agy_install_guard
  named_native_check 0
  grep -Fxq 'auth: ok' "$TEST_TMP/out" || fail "canonical Agy login not probed"
  grep -Fxq 'child guard: installed' "$TEST_TMP/out" || fail "Agy guard check missing"
  agent_settings="$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  jq '.subscriptions[0].id = "agy-work"' "$agent_settings" >"$TEST_TMP/changed.json"
  cat "$TEST_TMP/changed.json" >"$agent_settings"
  export AI_IMPL_ROUTES_JSON='{"schema":1,"routes":[{"backend":"agy","subscriptionId":"agy-work","maxEffort":null,"allowFixed":false}]}'
  : >"$FAKE_OUT/usage-calls"
  named_native_check 2
  grep -Fiq 'current' "$TEST_TMP/out" || fail "missing native Agy login guidance"
  assert_eq "" "$(cat "$FAKE_OUT/usage-calls")" "custom Agy ID cannot probe current credentials"
}

test_other_subscription_accounts_agy_binding_invalidates_cached_usage() {
  IMPL_HOME=$REPO
  agy_fake
  agy_install_guard
  # shellcheck source=/dev/null
  . "$IMPL_HOME/lib/core-lib.sh"
  # shellcheck source=/dev/null
  . "$IMPL_HOME/adapters/agy.sh"
  adapter_bind_subscription agy
  adapter_check
  assert_eq call "$(cat "$FAKE_OUT/usage-calls")" "usage fetched once"
  adapter_bind_subscription agy
  adapter_check
  assert_eq $'call\ncall' "$(cat "$FAKE_OUT/usage-calls")" "usage refetched after binding"
}
