#!/bin/bash
# shellcheck disable=SC2034,SC2088,SC2154

cs_setup() {
  local fixture="$TEST_TMP/tools"
  IMPL_HOME=$REPO
  # shellcheck source=/dev/null
  . "$IMPL_HOME/lib/core-lib.sh"
  REPO="$TEST_TMP/repo"
  STATE=$STATE_ROOT
  make_repo "$REPO"
  mkdir -p "$fixture"
  cat > "$fixture/security" <<'BASH'
#!/bin/bash
while [ "$#" -gt 0 ]; do
  case $1 in
    -s) service=$2; shift 2 ;;
    *) shift ;;
  esac
done
case $service in
  ds-work-keychain) echo 'private-work-credential' ;;
  ds-personal-keychain) echo 'private-personal-credential' ;;
  ds-explicit-keychain) echo 'private-deepseek-credential' ;;
  *) exit 1 ;;
esac
BASH
  {
    echo '#!/usr/bin/env python3'
    printf 'diagnostic = "%s"\n' "$TEST_TMP/provider.json"
    cat <<'PY'
import json
import os
from pathlib import Path
import sys

args = sys.argv[1:]
env = os.environ
config = Path(env['CLAUDE_CONFIG_DIR'])
def after(option):
    return args[args.index(option) + 1]

token = env.get('ANTHROPIC_API_KEY')
token_owner = {
    'private-work-credential': 'work',
    'private-personal-credential': 'personal',
    'private-deepseek-credential': 'deepseek',
}.get(token, 'unexpected')
if Path(diagnostic).with_name('fallback-scenario').exists():
    if token_owner == 'work':
        Path('discarded-work.txt').write_text('should never publish')
        print(json.dumps({
            'type': 'result', 'subtype': 'error_during_execution', 'is_error': True,
            'session_id': 'work-session', 'api_error_status': 429, 'result': 'quota reached',
            'modelUsage': {env['ANTHROPIC_MODEL']: {}},
        }))
        sys.exit(1)
    if token_owner == 'personal':
        Path('published-personal.txt').write_text('personal result')
with open(diagnostic, 'w') as snapshot:
    json.dump({
        'config': str(config),
        'credential': token_owner,
        'scope': env.get('CUSTOM_TOKEN') == 'private-custom-override',
        'codeMode': env.get('CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'),
        'scrub': env.get('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB'),
        'git': env.get('GIT_CONFIG_COUNT') != 'injected',
        'baseUrl': env.get('ANTHROPIC_BASE_URL'),
        'hasParentToken': any(key in env for key in ('OUTER_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN')),
        'hasUnsafeEnv': any(key in env for key in ('BASH_ENV', 'NODE_OPTIONS')),
        'settingSources': after('--setting-sources'),
        'permissionMode': after('--permission-mode'),
        'strictMcp': '--strict-mcp-config' in args,
        'protected': 'Bash(git push*)' in args and 'Edit(./.agent/**)' in args,
        'settings': json.loads(Path(after('--settings')).read_text()),
        'resume': after('--resume') if '--resume' in args else None,
        'stdin': sys.stdin.read(),
        'argv': args,
    }, snapshot)
secret_echo = [value for value in [token, env.get('CUSTOM_TOKEN')] if value]
print(' '.join(secret_echo), file=sys.stderr)
print(json.dumps({
    'type': 'result', 'subtype': 'success', 'is_error': False, 'session_id': 'fixture-session',
    'result': 'report ' + ' '.join(secret_echo),
    'modelUsage': {after('--model') if '--model' in args else env['ANTHROPIC_MODEL']: {}},
}))
PY
  } > "$fixture/claude"
  chmod +x "$fixture/security" "$fixture/claude"
  PATH="$fixture:$PATH"
  export PATH
  PROG=impl
  RULES_FILE="$IMPL_HOME/config/implementer-rules.md"
  CHILD_RULES_FILE="$IMPL_HOME/config/impl-child-rules.md"
  EXTRA_ALLOW=()
  # shellcheck source=/dev/null
  . "$IMPL_HOME/adapters/deepseek.sh"
}

cs_select() {
  local backend=$1 id=$2 profile=$3 service=$4
  SUBSCRIPTION_ID=$id
  SUBSCRIPTION_CONTEXT_KEY=""
  SUBSCRIPTION_BIND_PROBLEM=""
  SUBSCRIPTION_SETTINGS=$(jq -cn --arg backend "$backend" --arg id "$id" --arg dir "$profile" --arg service "$service" '
    {backend:$backend, subscriptionId:$id, configDir:($dir | select(length>0) // null),
     keychainService:($service | select(length>0) // null), preLaunchCommand:null, models:null, name:$id,
     env:{CUSTOM_TOKEN:"private-custom-override", CLAUDE_CODE_EXPERIMENTAL_CODE_MODE:"1",
       CLAUDE_CODE_SUBPROCESS_ENV_SCRUB:"0", GIT_CONFIG_COUNT:"injected",
       BASH_ENV:"private-unsafe-shell", NODE_OPTIONS:"private-unsafe-node",
       ANTHROPIC_BASE_URL:"https://wrong.example.invalid", ANTHROPIC_API_KEY:"private-wrong-api",
       CLAUDE_CODE_OAUTH_TOKEN:"private-wrong-oauth"}}
  ')
}

cs_round() {
  local round=$1 model=$2 session=${3:-}
  RDIR="$TEST_TMP/$round"
  mkdir "$RDIR"
  printf 'Run a fixture.\n' > "$RDIR/prompt.md"
  adapter_resolve "$model" medium
  adapter_run "$RDIR" "$session"
}

cs_no_secrets() {
  if grep -E -q 'private-(work|personal|deepseek|custom|unsafe|wrong|probe|parent)' "$@"; then
    fail "private account data escaped into output"
  fi
}

test_deepseek_named_work_and_personal_use_selected_keychains() {
  local expected context last_rule
  cs_setup
  mkdir -p "$HOME/work profile"
  printf '%s\n' '{"permissions":{"deny":["Bash(rm *)"]}}' > "$HOME/work profile/settings.json"
  export CLAUDE_CODE_OAUTH_TOKEN=private-parent-credential OUTER_TOKEN=private-parent-token
  cs_select deepseek work '~/work profile' ds-work-keychain
  {
    set -x
    adapter_bind_subscription work
    adapter_check
    cs_round work pro prior-work-session
    set +x
  } > "$TEST_TMP/check" 2> "$TEST_TMP/trace"
  assert_eq 0 "$CHILD_RC" "work run"
  jq -e --arg config "$HOME/work profile" '
    .config == $config and .credential == "work" and .scope and .codeMode == "1"
    and .scrub == "1" and .git and .baseUrl == "https://api.deepseek.com/anthropic" and (.hasParentToken or .hasUnsafeEnv | not)
    and .settingSources == "" and .permissionMode == "acceptEdits" and .strictMcp and .protected
    and .settings.permissions.deny == ["Bash(rm *)"] and .resume == "prior-work-session"
    and .stdin == "Run a fixture.\n"
  ' "$TEST_TMP/provider.json" >/dev/null || fail "work account, permissions, or stdin not preserved"
  last_rule="MultiEdit(**/$(protected_names | tail -n 1)/**)"
  jq -e --arg last "$last_rule" '
    .argv[0] == "-p" and .argv[-1] == $last and (.argv | index("Bash(rg *--hostname-bin*)") != null)
    and (.argv | index("Bash(git *--ext-diff*)") != null) and (.argv | index("Bash(git *--textconv*)") != null)
  ' "$TEST_TMP/provider.json" >/dev/null || fail "claude argv was not passed through exactly: $(jq -c '[.argv[0], .argv[-1]]' "$TEST_TMP/provider.json")"
  cs_no_secrets "$TEST_TMP/check" "$TEST_TMP/trace" "$RDIR/child.out" "$RDIR/stderr.log"
  grep -qF 'report *** ***' "$RDIR/child.out" || fail "named report was not redacted"
  expected=$SUBSCRIPTION_CONTEXT_KEY

  # Reload like core does on a different pick of the same backend.
  # shellcheck source=/dev/null
  . "$IMPL_HOME/adapters/deepseek.sh"
  cs_select deepseek personal "" ds-personal-keychain
  adapter_bind_subscription personal
  adapter_check
  cs_round personal flash
  context=$SUBSCRIPTION_CONTEXT_KEY
  [ "$context" != "$expected" ] || fail "work and personal share the same credential context"
  assert_eq 0 "$CHILD_RC" "personal run"
  jq -e --arg config "$HOME/.claude-impl-accounts/deepseek/personal" '
    .config == $config and .credential == "personal" and .resume == null and .settings == {}
  ' "$TEST_TMP/provider.json" >/dev/null || fail "personal account did not have its own context"
  cs_no_secrets "$RDIR/child.out" "$RDIR/stderr.log"
}

test_deepseek_named_keychain_keeps_managed_endpoint() {
  cs_setup
  cs_select deepseek regional '~/regional-ds' ds-explicit-keychain
  adapter_bind_subscription regional
  adapter_check
  assert_no_file "$HOME/regional-ds"
  cs_round named-ds pro
  assert_eq 0 "$CHILD_RC" "DeepSeek run"
  jq -e --arg config "$HOME/regional-ds" '
    .config == $config and .credential == "deepseek" and .scope and .codeMode == "1" and .scrub == "1"
    and .baseUrl == "https://api.deepseek.com/anthropic" and .strictMcp and .settings == {}
  ' "$TEST_TMP/provider.json" >/dev/null || fail "DeepSeek account did not preserve its standard endpoint"
  cs_no_secrets "$RDIR/child.out" "$RDIR/stderr.log"
}

test_deepseek_named_custom_account_requires_an_explicit_credential_source() {
  local rc=0
  cs_setup
  cs_select deepseek no-source '~/.cfg' ""
  adapter_bind_subscription no-source || rc=$?
  assert_eq 4 "$rc"
  assert_eq keychain_required "$SUBSCRIPTION_BIND_PROBLEM"
  assert_no_file "$TEST_TMP/provider.json"
}

test_deepseek_named_profile_path_change_never_runs_under_new_context() {
  cs_setup
  mkdir "$HOME/first" "$HOME/second"
  ln -s "$HOME/first" "$HOME/active"
  cs_select deepseek work '~/active' ds-work-keychain
  adapter_bind_subscription work
  adapter_check
  ln -sfn "$HOME/second" "$HOME/active"
  cs_round changed pro
  assert_eq 2 "$CHILD_RC" "a changed config path must not continue the prior binding"
  assert_no_file "$TEST_TMP/provider.json"
}

test_deepseek_named_real_adapter_falls_back_from_work_to_personal_with_boolean_env_settings() {
  local stage
  cs_setup
  export AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/settings" AI_ORCHESTRATOR_ROOTS_FILE="$TEST_TMP/roots"
  AI_IMPL_ROUTES_JSON=$(cat <<'JSON'
{"schema":1,"routes":[
    {"backend":"deepseek","subscriptionId":"work","maxEffort":"high","allowFixed":false},
    {"backend":"deepseek","subscriptionId":"personal","maxEffort":"medium","allowFixed":false}]}
JSON
  )
  export AI_IMPL_ROUTES_JSON
  printf '%s\n' "$TEST_TMP" > "$AI_ORCHESTRATOR_ROOTS_FILE"
  mkdir "$AI_ORCHESTRATOR_DATA_DIR"
  jq -n '{
    subscriptions: (["work", "personal"] | map({
      backend:"deepseek", id:., name:., enabled:true, isDefault:false, showQuota:true,
      configDir:null, models:["pro"], preLaunchCommand:null, keychainService:("ds-" + . + "-keychain"),
      env:{CUSTOM_TOKEN:"private-custom-override", CI:(if . == "work" then "true" else "false" end)}
    }))
  }' > "$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  chmod 600 "$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  touch "$TEST_TMP/fallback-scenario"
  printf 'Run fixture fallback.\n' > "$TEST_TMP/prompt.md"
  /bin/bash -x "$IMPL_HOME/bin/impl" run "$TEST_TMP/prompt.md" --repo "$REPO" \
    --pick deepseek@work:pro:high --pick deepseek@personal:pro:high > "$TEST_TMP/run" 2> "$TEST_TMP/trace"
  stage=$(only_stage)
  assert_no_file "$REPO/discarded-work.txt"
  assert_file "$REPO/published-personal.txt"
  jq -e '.is_error == true and .api_error_status == 429' "$stage/round-1/child.out" >/dev/null ||
    fail "Work quota response was not preserved"
  jq -e '.is_error == false and .subtype == "success"' "$stage/round-2/child.out" >/dev/null ||
    fail "Personal success response was not preserved"
  grep -qF 'fallback: deepseek@work quota -> deepseek@personal' "$TEST_TMP/run" || fail "missing exact account fallback"
  jq -e '.credential == "personal" and .resume == null' "$TEST_TMP/provider.json" >/dev/null ||
    fail "fallback did not start a fresh Personal session"
  cs_no_secrets "$TEST_TMP/run" "$TEST_TMP/trace" "$stage/round-1/child.out" "$stage/round-2/child.out" \
    "$stage/round-1/stderr.log" "$stage/round-2/stderr.log" "$stage/summary.json"
}

test_deepseek_named_rejects_the_personal_claude_profile() {
  local rc=0
  cs_setup
  mkdir "$HOME/.claude"
  ln -s "$HOME/.claude" "$HOME/shortcut"
  cs_select deepseek personal '~/shortcut' ds-personal-keychain
  adapter_bind_subscription personal || rc=$?
  assert_eq 2 "$rc"
  assert_eq invalid_profile "$SUBSCRIPTION_BIND_PROBLEM"
  assert_no_file "$TEST_TMP/provider.json"
}

test_deepseek_named_rejects_native_credentials_before_launch() {
  local rc=0
  cs_setup
  mkdir "$HOME/dedicated"
  cs_select deepseek work '~/dedicated' ds-work-keychain
  adapter_bind_subscription work
  adapter_check

  ln -s "$HOME/missing-credentials" "$HOME/dedicated/.credentials.json"
  cs_round changed pro
  assert_eq 2 "$CHILD_RC" "a credentials entry added after binding must stop the launch"
  assert_no_file "$TEST_TMP/provider.json"

  adapter_bind_subscription work || rc=$?
  assert_eq 2 "$rc" "a configuration with native credentials must not bind"
  assert_eq invalid_profile "$SUBSCRIPTION_BIND_PROBLEM"
}

test_deepseek_named_runs_prelaunch_before_the_round() {
  local stage rc=0
  cs_setup
  export AI_ORCHESTRATOR_DATA_DIR="$TEST_TMP/settings" AI_ORCHESTRATOR_ROOTS_FILE="$TEST_TMP/roots"
  export PRELAUNCH_LOG="$TEST_TMP/prelaunch.log" AI_IMPL_ROUTES_JSON='{"schema":1,"routes":[
    {"backend":"deepseek","subscriptionId":"work","maxEffort":null,"allowFixed":false},
    {"backend":"deepseek","subscriptionId":"personal","maxEffort":null,"allowFixed":false}]}'
  printf '%s\n' "$TEST_TMP" > "$AI_ORCHESTRATOR_ROOTS_FILE"
  mkdir "$AI_ORCHESTRATOR_DATA_DIR"
  printf 'Run fixture pre-launch.\n' > "$TEST_TMP/prompt.md"
  cs_prelaunch_settings 'printf "pre|%s|%s\n" "$CLAUDE_CONFIG_DIR" "$CUSTOM_TOKEN" >>"$PRELAUNCH_LOG"'
  "$IMPL_HOME/bin/impl" run "$TEST_TMP/prompt.md" --repo "$REPO" --pick deepseek@work:pro:high \
    > "$TEST_TMP/run" 2> "$TEST_TMP/trace" || fail "work run: $(cat "$TEST_TMP/run" "$TEST_TMP/trace")"
  assert_eq "pre|$HOME/.claude-impl-accounts/deepseek/work|private-custom-override" "$(cat "$PRELAUNCH_LOG")" \
    "pre-launch env"
  jq -e '.credential == "work" and .scope' "$TEST_TMP/provider.json" >/dev/null || fail "work account did not run"
  cs_no_secrets "$TEST_TMP/run" "$TEST_TMP/trace"
  rm -rf "$STATE" "$TEST_TMP/provider.json"
  : > "$PRELAUNCH_LOG"
  cs_prelaunch_settings 'echo pre >>"$PRELAUNCH_LOG"; exit 3'
  "$IMPL_HOME/bin/impl" run "$TEST_TMP/prompt.md" --repo "$REPO" \
    --pick deepseek@work:pro:high --pick deepseek@personal:pro:high > "$TEST_TMP/run" 2> "$TEST_TMP/trace" || rc=$?
  assert_eq 0 "$rc" "fallback run: $(cat "$TEST_TMP/run" "$TEST_TMP/trace")"
  assert_eq pre "$(cat "$PRELAUNCH_LOG")" "failed pre-launch ran once"
  grep -F 'pre-launch command for deepseek@work failed (exit 3)' "$TEST_TMP/trace" >/dev/null ||
    fail "missing pre-launch failure: $(cat "$TEST_TMP/trace")"
  jq -e '.credential == "personal"' "$TEST_TMP/provider.json" >/dev/null || fail "fallback did not run Personal"
  stage=$(only_stage)
  assert_eq 1 "$(ls -d "$stage"/round-* | wc -l | tr -d ' ')" "the failed pre-launch started no round"
  cs_no_secrets "$TEST_TMP/run" "$TEST_TMP/trace" "$stage/round-1/child.out" "$stage/round-1/stderr.log"
}

cs_prelaunch_settings() {
  jq -n --arg command "$1" '{
    subscriptions: (["work", "personal"] | map({
      backend:"deepseek", id:., name:., enabled:true, isDefault:false, showQuota:true,
      configDir:null, models:["pro"], keychainService:("ds-" + . + "-keychain"),
      preLaunchCommand:(if . == "work" then $command else null end),
      env:{CUSTOM_TOKEN:"private-custom-override"}
    }))
  }' > "$AI_ORCHESTRATOR_DATA_DIR/settings.json"
  chmod 600 "$AI_ORCHESTRATOR_DATA_DIR/settings.json"
}
