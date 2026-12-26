#!/bin/bash

account_ai_setup() {
  AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/subscriptions"
  ACCOUNT_AI_LAUNCH="$TEST_TMP/launch.json"
  ACCOUNT_AI_PRELAUNCH="$TEST_TMP/pre-launch"
  ACCOUNT_AI_LOGIN="$TEST_TMP/login"
  PATH="$TEST_TMP/tools:$PATH"
  export AI_ORCHESTRATOR_DATA_DIR ACCOUNT_AI_LAUNCH ACCOUNT_AI_PRELAUNCH ACCOUNT_AI_LOGIN PATH
  mkdir -p "$AI_ORCHESTRATOR_DATA_DIR" "$TEST_TMP/tools"
  local settings="$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  cat >"$settings" <<'JSON'
{
  "subscriptions": [
    {
      "id": "work", "name": "DeepSeek · Work", "backend": "deepseek",
      "enabled": true, "isDefault": false, "showQuota": true, "models": ["pro", "flash"],
      "configDir": "~/.work-config",
      "preLaunchCommand": "printf '%s|%s|%s' \"$CLAUDE_CONFIG_DIR\" \"$WORK_TOKEN\" 'prelaunch-fixture-private' > \"$ACCOUNT_AI_PRELAUNCH\"",
      "env": {"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE": "1", "WORK_TOKEN": "account-fixture-private\nsecond line"}
    },
    {
      "id": "personal", "name": "DeepSeek · Personal", "backend": "deepseek",
      "enabled": true, "isDefault": true, "showQuota": true, "models": null,
      "configDir": null, "preLaunchCommand": null, "env": {}
    },
    {
      "id": "inactive", "name": "Inactive", "backend": "deepseek",
      "enabled": false, "isDefault": false, "showQuota": false, "models": null,
      "configDir": null, "preLaunchCommand": null, "env": {}
    },
    {
      "id": "codex", "name": "Codex · ChatGPT", "backend": "codex",
      "enabled": true, "isDefault": true, "showQuota": true, "models": null,
      "configDir": null, "preLaunchCommand": null, "env": {}
    },
    {
      "id": "codex-work", "name": "Codex · Work", "backend": "codex",
      "enabled": true, "isDefault": false, "showQuota": true, "models": null,
      "configDir": null, "preLaunchCommand": null, "env": {
        "CODEX_HOME": "~/.codex work", "OPENAI_API_KEY": "named-codex-fixture-private",
        "CODEX_CONFIG": "{\"forced_login_method\":\"api_key\"}", "CODEX_PATH": "unmanaged-binary"
      }
    },
    {
      "id": "agy", "name": "Antigravity", "backend": "agy",
      "enabled": true, "isDefault": true, "showQuota": true, "models": null,
      "configDir": null, "preLaunchCommand": null, "env": {}
    },
    {
      "id": "agy-work", "name": "Antigravity · Work", "backend": "agy",
      "enabled": true, "isDefault": false, "showQuota": true, "models": ["carbon"],
      "configDir": null,
      "preLaunchCommand": "printf '%s|%s' \"$AI_COORDINATOR_SUBSCRIPTION_ID\" \"$WORK_TOKEN\" > \"$ACCOUNT_AI_PRELAUNCH\"",
      "env": {"WORK_TOKEN": "agy-fixture-private", "CLAUDE_CODE_OAUTH_TOKEN": "ignored-fixture-private"}
    }
  ]
}
JSON
  chmod 600 "$settings"
  cat >"$TEST_TMP/tools/provider" <<'PY'
#!/usr/bin/env python3
import json
import os
import sys

private_keys = ('OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_BASE', 'CODEX_CONFIG', 'CODEX_PATH', 'MODEL_PROVIDER')
api_env = [key for key in private_keys if key in os.environ]
if sys.argv[1:] == ['login', 'status']:
    with open(os.environ['ACCOUNT_AI_LOGIN'], 'w') as probe:
        json.dump({'home': os.environ.get('CODEX_HOME'), 'apiEnv': api_env}, probe)
    homes = [os.path.join(os.environ['HOME'], suffix) for suffix in ('.codex', '.codex work')]
    if os.environ.get('CODEX_HOME') in homes and not api_env:
        print('Logged in using ChatGPT')
        sys.exit(0)
    print('fixture-private login status')
    sys.exit(1)

with open(os.environ['ACCOUNT_AI_LAUNCH'], 'w') as launch:
    json.dump({
        'argv': sys.argv[1:],
        'configDir': os.environ.get('CLAUDE_CONFIG_DIR'),
        'codexHome': os.environ.get('CODEX_HOME'),
        'codeMode': os.environ.get('CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'),
        'workToken': os.environ.get('WORK_TOKEN'),
        'preLaunchRan': os.path.isfile(os.environ['ACCOUNT_AI_PRELAUNCH']),
        'nestedClaude': os.environ.get('CLAUDECODE'),
        'unrelatedClaude': os.environ.get('CLAUDE_CODE_UNRELATED'),
        'hasClaudeCredential': 'CLAUDE_CODE_OAUTH_TOKEN' in os.environ,
        'anthropic': os.environ.get('ANTHROPIC_API_KEY'),
        'apiEnv': api_env,
        'coordinatorAccount': os.environ.get('AI_COORDINATOR_SUBSCRIPTION_ID'),
        'routes': os.environ.get('AI_IMPL_ROUTES_JSON'),
        'chain': os.environ.get('AI_IMPL_CHAIN'),
        'limits': os.environ.get('AI_IMPL_LIMITS'),
        'path': os.environ.get('PATH'),
    }, launch)
PY
  chmod +x "$TEST_TMP/tools/provider"
  local bin
  for bin in codex agy; do ln -s provider "$TEST_TMP/tools/$bin"; done
  CODEX_BIN="$TEST_TMP/tools/codex"
  export CODEX_BIN
}

account_ai() { "$REPO/bin/ai" "$@" >"$TEST_TMP/out" 2>"$TEST_TMP/err"; }

account_ai_no_disclosure() {
  if grep -F -- 'fixture-private' "$TEST_TMP/out" "$TEST_TMP/err" >/dev/null; then fail "private settings reached launcher output"; fi
}

test_account_ai_preserves_named_codex_login_and_policy() {
  account_ai_setup
  local args=(--coordinator codex --coordinator-subscription codex-work --coordinator-mode default
    --implementor deepseek@work:medium)
  account_ai "${args[@]}" --dry-run --json
  account_ai_no_disclosure
  assert_no_file "$ACCOUNT_AI_LOGIN"
  CODEX_HOME="$HOME/.wrong-codex" OPENAI_API_KEY=outer MODEL_PROVIDER=wrong \
    account_ai "${args[@]}" -- resume existing-session
  account_ai_no_disclosure
  jq -e --arg home "$HOME/.codex work" '.home == $home and .apiEnv == []' "$ACCOUNT_AI_LOGIN" >/dev/null ||
    fail "Codex auth status used wrong environment"
  jq -e --arg home "$HOME/.codex work" --arg data "$AI_ORCHESTRATOR_DATA_DIR" '
    .codexHome == $home and .apiEnv == [] and .coordinatorAccount == "codex-work"
    and (.argv | index("forced_login_method=\"chatgpt\"") != null and index("model_provider=\"openai\"") != null)
    and (.argv | index("read-only") != null and index("on-request") != null)
    and (.argv | any(startswith("shell_environment_policy.set=") and contains("AI_IMPL_ROUTES_JSON=") and contains($data)))
    and (.argv[-2:] == ["resume","existing-session"])
  ' "$ACCOUNT_AI_LAUNCH" >/dev/null || fail "named Codex launch changed policy"
}

test_account_ai_named_codex_uses_default_home_instead_of_ambient() {
  account_ai_setup
  CODEX_HOME="$HOME/ambient" account_ai --coordinator codex --coordinator-subscription codex --implementor opencode
  jq -e --arg home "$HOME/.codex" '.home == $home and .apiEnv == []' "$ACCOUNT_AI_LOGIN" >/dev/null ||
    fail "named default Codex login used the ambient account"
  jq -e --arg home "$HOME/.codex" '.codexHome == $home and .coordinatorAccount == "codex"' "$ACCOUNT_AI_LAUNCH" >/dev/null ||
    fail "named default Codex launch used the ambient account"
}

test_account_ai_profile_account_follows_flag_named_repo_precedence() {
  account_ai_setup
  make_repo "$TEST_TMP/repo"
  AI_PROFILES_FILE="$TEST_TMP/profiles.json"
  export AI_PROFILES_FILE
  jq -n --arg repo "$TEST_TMP/repo" '{
    schema:1,repos:{($repo):{coordinator:"agy",coordinator_subscription:"agy",implementor:"opencode"}},
    profiles:{work:{coordinator:"agy",coordinator_subscription:"agy-work",implementor:"deepseek@work:high"}}
  }' >"$AI_PROFILES_FILE"
  chmod 600 "$AI_PROFILES_FILE"
  cd "$TEST_TMP/repo" || return
  account_ai --dry-run --json
  jq -e '.coordinator_subscription_id == "agy" and .sources.coordinator_subscription == "repo profile"' "$TEST_TMP/out" >/dev/null ||
    fail "repo coordinator account missing"
  account_ai --dry-run --json --profile work
  jq -e '.coordinator_subscription_id == "agy-work" and .sources.coordinator_subscription == "named profile"
    and .implementer_routes[0].subscriptionId == "work"' "$TEST_TMP/out" >/dev/null ||
    fail "named profile account missing"
  account_ai --dry-run --json --profile work --coordinator-subscription=agy --implementer deepseek
  jq -e '.coordinator_subscription_id == "agy" and .sources.coordinator_subscription == "flag"
    and (has("implementer_routes") | not) and (.routes[0].transport | startswith("impl rounds."))' "$TEST_TMP/out" >/dev/null ||
    fail "flag did not override named defaults"
  account_ai --dry-run --json --profile work --coordinator=codex
  jq -e '(has("coordinator_subscription_id") | not) and (.ignored | any(.key == "coordinator_subscription"))' "$TEST_TMP/out" >/dev/null ||
    fail "cross-provider account setting was not ignored"
}

account_ai_rejects() {
  local want=$1 rc=0
  shift
  account_ai "$@" || rc=$?
  assert_eq 2 "$rc" "exit for invalid account selection"
  grep -F -- "$want" "$TEST_TMP/err" >/dev/null || fail "missing error: $want"
  account_ai_no_disclosure
}

test_account_ai_rejects_invalid_account_targets_and_disallowed_model() {
  account_ai_setup
  local args=(--dry-run --json --coordinator agy)
  account_ai_rejects 'was not found' "${args[@]}" --implementor deepseek@missing
  account_ai_rejects 'is disabled' "${args[@]}" --implementor deepseek@inactive
  account_ai_rejects 'does not belong to opencode' "${args[@]}" --implementor opencode@work
  account_ai_rejects 'duplicate implementer route' "${args[@]}" --implementor deepseek@work,deepseek@work
  account_ai_rejects 'cannot mix bare and named' "${args[@]}" --implementor deepseek@work,deepseek
  account_ai_rejects 'invalid route target' "${args[@]}" --implementor 'deepseek@wo rk'
  account_ai_rejects 'subscription agy-gone was not found' \
    --dry-run --json --coordinator agy --coordinator-subscription agy-gone --implementor opencode
  account_ai_rejects 'subscription work does not belong to agy' \
    --coordinator agy --coordinator-subscription work --implementor opencode
  account_ai_rejects 'model neon is not allowed for agy@agy-work' \
    --coordinator agy --coordinator-subscription agy-work --coordinator-model neon --implementor opencode
  local settings="$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  jq '(.subscriptions[] | select(.id == "agy-work")).enabled = false' "$settings" >"$TEST_TMP/changed.json"
  cat "$TEST_TMP/changed.json" >"$settings"
  account_ai_rejects 'subscription agy-work is disabled' \
    --dry-run --json --coordinator agy --coordinator-subscription agy-work --implementor opencode
  assert_no_file "$ACCOUNT_AI_PRELAUNCH"
  assert_no_file "$ACCOUNT_AI_LAUNCH"
}

test_account_ai_legacy_launch_ignores_inherited_account_selection() {
  account_ai_setup
  AI_IMPL_ROUTES_JSON=stale AI_COORDINATOR_SUBSCRIPTION_ID=stale \
    account_ai --coordinator agy --implementor deepseek:medium
  jq -e '
    .routes == null and .coordinatorAccount == null
    and .chain == "deepseek" and .limits == "deepseek:medium"
  ' "$ACCOUNT_AI_LAUNCH" >/dev/null || fail "legacy launch picked inherited account"
}

test_account_ai_named_chain_shows_every_effort_limit() {
  account_ai_setup
  local args=(--coordinator agy --implementor 'deepseek@work:high+fixed,deepseek@personal:medium,codex@codex-work:medium,agy:low')
  account_ai "${args[@]}" --dry-run
  grep -qxF 'limits deepseek@work high (fixed-effort models allowed), deepseek@personal medium, codex@codex-work medium, agy low' "$TEST_TMP/out" ||
    fail "named chain limits line: $(cat "$TEST_TMP/out")"
  grep -qx 'env AI_IMPL_LIMITS=agy:low' "$TEST_TMP/out" || fail "named chain lost bare route limits: $(cat "$TEST_TMP/out")"
  account_ai "${args[@]}" --dry-run --json
  jq -e '
    .limits == ["deepseek@work:high+fixed","deepseek@personal:medium","codex@codex-work:medium","agy:low"]
    and .exports.AI_IMPL_LIMITS == "agy:low"
  ' "$TEST_TMP/out" >/dev/null || fail "named chain JSON limits: $(jq -c '{limits, exports}' "$TEST_TMP/out")"

  args=(--coordinator agy --implementor 'deepseek@work,agy')
  account_ai "${args[@]}" --dry-run
  if grep -q '^limits ' "$TEST_TMP/out"; then fail "unexpected limits line: $(cat "$TEST_TMP/out")"; fi
  account_ai "${args[@]}" --dry-run --json
  jq -e '.limits == [] and .exports.AI_IMPL_LIMITS == ""' "$TEST_TMP/out" >/dev/null || fail "uncapped named chain JSON limits"
}

test_account_ai_prelaunch_failure_hides_private_output_and_stops() {
  account_ai_setup
  local file="$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  jq '(.subscriptions[] | select(.id == "agy-work")).preLaunchCommand = "echo prelaunch-fixture-private; echo prelaunch-fixture-private >&2; exit 9"' "$file" >"$TEST_TMP/changed.json"
  cat "$TEST_TMP/changed.json" >"$file"
  account_ai_rejects 'pre-launch command for agy@agy-work failed (exit 9)' \
    --coordinator agy --coordinator-subscription agy-work --implementor opencode
  assert_no_file "$ACCOUNT_AI_LAUNCH"
}

test_account_ai_uses_custom_agy_coordinator_profile_with_current_login() {
  account_ai_setup
  local args=(--coordinator agy --coordinator-subscription agy-work --implementor deepseek@work --coordinator-mode plan)
  account_ai "${args[@]}" --dry-run --json
  account_ai_no_disclosure
  mv "$TEST_TMP/out" "$TEST_TMP/dry.json"
  jq -e '
    .coordinator == "agy" and .coordinator_subscription_id == "agy-work" and .model_alias == "carbon"
    and .chain == ["deepseek"] and .routes[0].accountName == "DeepSeek · Work"
    and .command[0] == "agy" and .files[0].content.permissions.allow == ["command(impl)"]
  ' "$TEST_TMP/dry.json" >/dev/null || fail "preview is missing custom Agy profile or managed permissions"
  local settings
  settings=$(jq -r '.files[0].path' "$TEST_TMP/dry.json")
  assert_no_file "$settings"
  assert_no_file "$ACCOUNT_AI_PRELAUNCH"
  assert_no_file "$ACCOUNT_AI_LAUNCH"

  CLAUDE_CODE_OAUTH_TOKEN=parent-fixture-private account_ai "${args[@]}"
  account_ai_no_disclosure
  jq -e --slurpfile dry "$TEST_TMP/dry.json" '
    .coordinatorAccount == "agy-work" and .workToken == "agy-fixture-private" and .preLaunchRan
    and .argv == $dry[0].command[1:] and (.hasClaudeCredential | not) and .path == $dry[0].exports.PATH
  ' "$ACCOUNT_AI_LAUNCH" >/dev/null || fail "custom Agy profile lost its environment, pre-launch or managed CLI args"
  assert_eq 'agy-work|agy-fixture-private' "$(cat "$ACCOUNT_AI_PRELAUNCH")" "pre-launch account and env"
  assert_file "$settings"
  assert_no_file "$ACCOUNT_AI_LOGIN"
}

test_account_ai_rejects_subscription_overrides_of_managed_environment() {
  account_ai_setup
  local file="$AI_ORCHESTRATOR_DATA_DIR/settings.json" key
  for key in AI_IMPL_ROUTES_JSON AI_COORDINATOR_SUBSCRIPTION_ID PATH CLAUDE_CONFIG_DIR; do
    jq --arg key "$key" '(.subscriptions[] | select(.id == "agy-work")).env[$key] = "override-fixture-private"' "$file" >"$TEST_TMP/changed.json"
    cat "$TEST_TMP/changed.json" >"$file"
    account_ai_rejects 'subscription agy-work has invalid settings' \
      --coordinator agy --coordinator-subscription agy-work --implementor opencode
    assert_no_file "$ACCOUNT_AI_LAUNCH"
    jq --arg key "$key" 'del((.subscriptions[] | select(.id == "agy-work")).env[$key])' "$file" >"$TEST_TMP/changed.json"
    cat "$TEST_TMP/changed.json" >"$file"
  done
}

test_account_ai_check_does_not_run_prelaunch() {
  account_ai_setup
  local repo="$TEST_TMP/repo" roots="$TEST_TMP/roots" state="$TEST_TMP/state" rc=0
  make_repo "$repo"
  printf '%s\n' "$TEST_TMP" >"$roots"
  mkdir -p "$HOME/.work-config"
  printf '{}\n' >"$HOME/.work-config/settings.json"
  jq '(.subscriptions[] | select(.id == "work")).keychainService = "deepseek-work-key"' \
    "$AI_ORCHESTRATOR_DATA_DIR/settings.json" >"$TEST_TMP/work-settings.json"
  cat "$TEST_TMP/work-settings.json" >"$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  printf '#!/bin/bash\nfor a in "$@"; do [ "$a" = -w ] && { echo fake-ds-key; exit 0; }; done\nexit 0\n' >"$TEST_TMP/tools/security"
  printf '#!/bin/bash\necho 1.0.0\n' >"$TEST_TMP/tools/claude"
  chmod +x "$TEST_TMP/tools/security" "$TEST_TMP/tools/claude"
  (cd "$repo" && AI_ORCHESTRATOR_ROOTS_FILE="$roots" AI_ORCHESTRATOR_STATE_ROOT="$state" \
    account_ai --coordinator codex --coordinator-subscription codex-work --implementor deepseek@work --check) || rc=$?
  account_ai_no_disclosure
  assert_no_file "$ACCOUNT_AI_PRELAUNCH"
  assert_no_file "$ACCOUNT_AI_LAUNCH"
  assert_eq 0 "$rc" "check exit: $(cat "$TEST_TMP/out") $(cat "$TEST_TMP/err")"
  grep -qF '== coordinator: codex@codex-work ==' "$TEST_TMP/out" || fail "missing coordinator heading: $(cat "$TEST_TMP/out")"
  grep -qF 'auth: ok' "$TEST_TMP/out" || fail "missing auth ok: $(cat "$TEST_TMP/out")"
  grep -qF 'pre-launch: configured; check and dry runs do not run it' "$TEST_TMP/out" || fail "missing impl pre-launch note: $(cat "$TEST_TMP/out")"

  rm -f "$TEST_TMP/tools/agy"
  cat >"$TEST_TMP/tools/agy" <<'SH'
#!/bin/bash
if [ "${1:-}" = -p ] && [ "${2:-}" = /usage ]; then
  printf '{"status":"SUCCESS"}\n'
  exit 0
fi
printf '%s\n' "$@" >"$ACCOUNT_AI_LAUNCH"
exit 1
SH
  chmod +x "$TEST_TMP/tools/agy"
  (cd "$repo" && AI_ORCHESTRATOR_ROOTS_FILE="$roots" AI_ORCHESTRATOR_STATE_ROOT="$state" \
    account_ai --coordinator agy --coordinator-subscription agy-work --implementor deepseek@work --check) || rc=$?
  account_ai_no_disclosure
  assert_no_file "$ACCOUNT_AI_PRELAUNCH"
  assert_no_file "$ACCOUNT_AI_LAUNCH"
  assert_eq 0 "$rc" "agy check exit: $(cat "$TEST_TMP/out") $(cat "$TEST_TMP/err")"
  grep -qF '== coordinator: agy@agy-work ==' "$TEST_TMP/out" || fail "missing agy heading: $(cat "$TEST_TMP/out")"
  grep -qF 'pre-launch: configured; check does not run it' "$TEST_TMP/out" || fail "missing coord pre-launch note: $(cat "$TEST_TMP/out")"
}
