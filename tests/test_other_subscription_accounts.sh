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
printf '%s\n' "${HTTPS_PROXY:-unset}" >>"$calls-proxy"
[ -z "${HTTPS_PROXY:-}" ] || echo "proxy $HTTPS_PROXY" >&2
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

account_prelaunch() {
  local settings="$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  jq --arg command "$1" '.subscriptions[0].preLaunchCommand = $command' "$settings" >"$TEST_TMP/changed.json"
  cat "$TEST_TMP/changed.json" >"$settings"
}

account_no_secret() {
  if grep -RF -e 'fixture-private-proxy' -e 'fixture-private-prelaunch' "$@"; then
    fail "account env value or pre-launch output reached stage or CLI output"
  fi
}

account_fallback() {
  local target=$1 pick=$2 fallback=$3 stage rc=0
  cp "$REPO/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/$fallback.sh"
  AI_IMPL_ROUTES_JSON=$(
    IMPL_HOME=$REPO
    . "$IMPL_HOME/lib/subscription-routes.sh"
    subscription_routes_build "$target" "$fallback"
  )
  export AI_IMPL_ROUTES_JSON
  account_prelaunch 'echo fixture-private-prelaunch-output; echo fixture-private-prelaunch-error >&2; echo pre >>"$PRELAUNCH_LOG"; exit 3'
  rm -rf "$STATE"
  : >"$PRELAUNCH_LOG"
  impl_run --pick "$pick" --pick "$fallback:m:low" || rc=$?
  assert_eq 0 "$rc" "fallback after a failed pre-launch: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  assert_eq pre "$(cat "$PRELAUNCH_LOG")" "pre-launch ran before any provider call"
  grep -F "pre-launch command for $target failed (exit 3)" "$TEST_TMP/err" >/dev/null ||
    fail "missing pre-launch failure: $(cat "$TEST_TMP/err")"
  grep -F "fallback: $target not ready (exit 2) -> next" "$TEST_TMP/out" "$TEST_TMP/err" >/dev/null ||
    fail "missing fallback line: $(cat "$TEST_TMP/out")"
  stage=$(only_stage)
  assert_eq "$fallback" "$(cat "$stage/round-1/backend")" "fallback pick ran"
  account_no_secret "$TEST_TMP/out" "$TEST_TMP/err" "$stage"
}

test_other_subscription_accounts_codex_runs_prelaunch_and_passes_account_env() {
  local stage
  named_native_fixture codex codex-work \
    '{"CODEX_HOME":"~/private-codex-profile","HTTPS_PROXY":"http://fixture-private-proxy.test","OPENAI_API_KEY":"fixture-private-codex-token"}'
  named_native_codex_fixture
  export PRELAUNCH_LOG="$TEST_TMP/codex-calls"
  account_prelaunch 'printf "pre|%s|%s\n" "$CODEX_HOME" "$HTTPS_PROXY" >>"$PRELAUNCH_LOG"'
  named_native_check 0
  grep -Fx 'pre-launch: configured; check and dry runs do not run it' "$TEST_TMP/out" >/dev/null ||
    fail "check did not report the pre-launch command: $(cat "$TEST_TMP/out")"
  grep -Fx 'account env: not passed to the implementer: OPENAI_API_KEY' "$TEST_TMP/out" >/dev/null ||
    fail "check did not report the managed key: $(cat "$TEST_TMP/out")"
  if grep -F 'pre|' "$TEST_TMP/codex-calls"; then fail "check ran the pre-launch command"; fi
  : >"$TEST_TMP/codex-calls"
  : >"$TEST_TMP/codex-calls-proxy"
  impl_run --pick codex@codex-work:gpt-test:high || fail "named run: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  assert_eq "pre|$HOME/private-codex-profile|http://fixture-private-proxy.test" "$(head -n 1 "$TEST_TMP/codex-calls")" \
    "pre-launch ran first with the account env"
  assert_eq "$HOME/private-codex-profile" "$(sed 1d "$TEST_TMP/codex-calls" | sort -u)" "provider CODEX_HOME"
  assert_eq "http://fixture-private-proxy.test" "$(sort -u "$TEST_TMP/codex-calls-proxy")" "provider account env"
  grep -Fx 'WARNING: account env: not passed to the implementer: OPENAI_API_KEY' "$TEST_TMP/out" >/dev/null ||
    fail "run summary did not report the managed key: $(cat "$TEST_TMP/out")"
  stage=$(only_stage)
  grep -F 'proxy ***' "$stage/round-1/stderr.log" >/dev/null || fail "provider stderr was not redacted at the source"
  account_no_secret "$TEST_TMP/out" "$TEST_TMP/err" "$stage"
  account_fallback codex@codex-work codex@codex-work:gpt-test:high opencode
}

test_other_subscription_accounts_opencode_runs_prelaunch_and_passes_account_env() {
  local stage
  named_native_fixture opencode go-work \
    '{"XDG_DATA_HOME":"~/private-go-profile","HTTPS_PROXY":"http://fixture-private-proxy.test","OPENCODE_CONFIG_CONTENT":"fixture-private-open-code-config","FIXTURE_MODE":"stop"}'
  named_native_opencode_fixture
  export XDG_DATA_HOME="$HOME/unselected-go-profile" PRELAUNCH_LOG="$FAKE_OUT/named-calls"
  account_prelaunch 'printf "pre|%s|%s\n" "$XDG_DATA_HOME" "$HTTPS_PROXY" >>"$PRELAUNCH_LOG"'
  printf '%s\n' 'echo "proxy $HTTPS_PROXY" >&2' >"$FAKE_OUT/scenario.sh"
  impl_run --dry-run --pick opencode@go-work:light:high || fail "dry run: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  grep -F 'pre-launch: configured; check and dry runs do not run it' "$TEST_TMP/out" >/dev/null ||
    fail "dry run did not report the pre-launch command: $(cat "$TEST_TMP/out")"
  grep -F 'account env: not passed to the implementer: OPENCODE_CONFIG_CONTENT' "$TEST_TMP/out" >/dev/null ||
    fail "dry run did not report the managed key: $(cat "$TEST_TMP/out")"
  if grep -F 'pre|' "$FAKE_OUT/named-calls"; then fail "dry run ran the pre-launch command"; fi
  : >"$FAKE_OUT/named-calls"
  impl_run --pick opencode@go-work:light:high || fail "OpenCode run: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  assert_eq "pre|$HOME/private-go-profile|http://fixture-private-proxy.test
auth|$HOME/private-go-profile|1
api|$HOME/private-go-profile|1
run|$HOME/private-go-profile|1
session|$HOME/private-go-profile|1" "$(cat "$FAKE_OUT/named-calls")" "pre-launch before every provider call"
  grep -qxF 'HTTPS_PROXY=http://fixture-private-proxy.test' "$FAKE_OUT/env" || fail "account env missing in child env"
  grep -qxF 'OPENCODE_DISABLE_PROJECT_CONFIG=1' "$FAKE_OUT/env" || fail "project config protection lost"
  grep -qxF 'FIXTURE_MODE=stop' "$FAKE_OUT/env" || fail "short account env value missing in child env"
  stage=$(only_stage)
  assert_eq ok "$(cat "$stage/round-1/outcome")" "a short account value did not corrupt the provider stream"
  grep -F 'proxy ***' "$stage/round-1/stderr.log" >/dev/null || fail "provider stderr was not redacted at the source"
  account_no_secret "$TEST_TMP/out" "$TEST_TMP/err" "$stage"
  account_fallback opencode@go-work opencode@go-work:light:high deepseek
}

test_other_subscription_accounts_agy_runs_prelaunch_and_passes_account_env() {
  local stage
  named_native_fixture agy agy '{"HTTPS_PROXY":"http://fixture-private-proxy.test","GEMINI_CLI_HOME":"~/fixture-private-gemini"}'
  agy_fake
  agy_install_guard
  export PRELAUNCH_LOG="$FAKE_OUT/usage-calls"
  account_prelaunch 'printf "pre|%s\n" "$HTTPS_PROXY" >>"$PRELAUNCH_LOG"'
  printf '%s\n' 'echo "proxy $HTTPS_PROXY" >&2' >"$FAKE_OUT/scenario.sh"
  named_native_check 0
  assert_eq call "$(cat "$FAKE_OUT/usage-calls")" "check probes usage without the pre-launch command"
  grep -Fx 'account env: not passed to the implementer: GEMINI_CLI_HOME' "$TEST_TMP/out" >/dev/null ||
    fail "check did not report the managed key: $(cat "$TEST_TMP/out")"
  : >"$FAKE_OUT/usage-calls"
  impl_run --pick agy@agy:flash:low || fail "agy run: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  assert_eq "pre|http://fixture-private-proxy.test" "$(head -n 1 "$FAKE_OUT/usage-calls")" "pre-launch ran first"
  grep -qxF 'HTTPS_PROXY=http://fixture-private-proxy.test' "$FAKE_OUT/env" || fail "account env missing in child env"
  grep -qxF 'AI_IMPL_CHILD=1' "$FAKE_OUT/env" || fail "child guard env lost"
  if grep -F 'GEMINI_CLI_HOME' "$FAKE_OUT/env"; then fail "managed agy key reached the child"; fi
  stage=$(only_stage)
  grep -F 'proxy ***' "$stage/round-1/stderr.log" >/dev/null || fail "provider stderr was not redacted at the source"
  account_no_secret "$TEST_TMP/out" "$TEST_TMP/err" "$stage"
  account_fallback agy@agy agy@agy:flash:low opencode
}

test_other_subscription_accounts_usage_named_target_requires_account_aware_chain() {
  local rc=0
  impl_env
  cp "$REPO/adapters/codex.sh" "$IMPL_ADAPTER_DIR/codex.sh"
  unset AI_IMPL_ROUTES_JSON
  "$IMPL" usage codex@work >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 8 "$rc" "$(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  grep -qF 'named usage target requires an account-aware session chain' "$TEST_TMP/err" ||
    fail "unclear error: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
}

test_other_subscription_accounts_allows_node_extra_ca_certs() {
  named_native_fixture agy agy '{"NODE_EXTRA_CA_CERTS":"/tmp/corp-ca.pem"}'
  agy_fake
  agy_install_guard
  named_native_check 0
  if grep -qF 'NODE_EXTRA_CA_CERTS' "$TEST_TMP/out"; then
    fail "NODE_EXTRA_CA_CERTS was dropped: $(cat "$TEST_TMP/out")"
  fi
  impl_run --pick agy@agy:flash:low || fail "agy run: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  grep -qxF 'NODE_EXTRA_CA_CERTS=/tmp/corp-ca.pem' "$FAKE_OUT/env" || fail "NODE_EXTRA_CA_CERTS missing in child env"
}
