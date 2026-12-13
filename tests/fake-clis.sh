#!/bin/bash
# shellcheck disable=SC2034

FAKE_CLI_ROOT=$REPO
FAKE_CLI_FIXTURES="$FAKE_CLI_ROOT/tests/fixtures"

fake_scenario_line() {
  # shellcheck disable=SC2016
  printf '%s\n' '[ ! -f "$out/scenario.sh" ] || . "$out/scenario.sh"'
}

ds_fake_tools() {
  local bin="$TEST_TMP/bin"
  FAKE_OUT="$TEST_TMP/fake"
  mkdir -p "$bin" "$FAKE_OUT"
  cat >"$bin/security" <<'EOF'
#!/bin/bash
for a in "$@"; do [ "$a" = -w ] && { echo fake-ds-key-123; exit 0; }; done
exit 0
EOF
  {
    echo '#!/bin/bash'
    printf 'out=%q\n' "$FAKE_OUT"
    cat <<'EOF'
printf '%s\n' "$@" >"$out/argv"
env >"$out/env"
EOF
    git_probe_lines
    cat <<'EOF'
cat >"$out/stdin"
EOF
    fake_scenario_line
    cat <<'EOF'
printf '{"type":"result","subtype":"success","is_error":false,"session_id":"fake-session","result":"done","modelUsage":{"deepseek-flash[1m]":{"inputTokens":1,"outputTokens":1,"cacheReadInputTokens":0}}}\n'
EOF
  } >"$bin/claude"
  chmod +x "$bin/security" "$bin/claude"
  PATH="$bin:$PATH"
  export PATH
}

oc_fake() {
  local bin="$TEST_TMP/bin"
  FAKE_OUT="$TEST_TMP/fake"
  mkdir -p "$bin" "$FAKE_OUT"
  cat >"$FAKE_OUT/models.json" <<'EOF'
{"data":[
  {"providerID":"opencode-go","id":"minimax-m3","variants":[{"id":"low"},{"id":"high"}],"cost":[{"input":0.3,"output":1.2,"cache":{"read":0.03,"write":0}}]},
  {"providerID":"opencode-go","id":"glm-5.3","variants":[]},
  {"providerID":"other","id":"x-model","variants":[]}
]}
EOF
  {
    echo '#!/bin/bash'
    printf 'out=%q\n' "$FAKE_OUT"
    cat <<'EOF'
case $1 in
  auth)
    out="$out/auth"
    mkdir -p "$out"
    env >"$out/env"
EOF
    git_probe_lines
    cat <<'EOF'
    echo "OpenCode oauth stored"
    exit 0
    ;;
  api) [ ! -f "$out/api-fail" ] || exit 1; cat "$out/models.json"; exit 0 ;;
  session) [ ! -f "$out/export.json" ] || { cat "$out/export.json"; exit 0; }; printf '{"messages":[{"type":"assistant","model":{"providerID":"opencode-go","id":"minimax-m3"},"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"cost":0}]}\n'; exit 0 ;;
esac
printf '%s\n' "$@" >"$out/argv"
env >"$out/env"
EOF
    git_probe_lines
    cat <<'EOF'
cat >"$out/stdin"
cp "$OPENCODE_CONFIG" "$out/config.json"
EOF
    fake_scenario_line
    cat <<'EOF'
printf '{"type":"text","sessionID":"ses_1","part":{"messageID":"m1","text":"done"}}\n'
printf '{"type":"step_finish","sessionID":"ses_1","part":{"type":"step-finish","reason":"stop"}}\n'
EOF
  } >"$bin/opencode"
  chmod +x "$bin/opencode"
  PATH="$bin:$PATH"
  export PATH
}

agy_fake() {
  local bin="$TEST_TMP/bin"
  FAKE_OUT="$TEST_TMP/fake"
  mkdir -p "$bin" "$FAKE_OUT"
  cat >"$FAKE_OUT/models" <<'EOF'
Fetching available models...
gemini-4-neon-high	Gemini 4 Neon (High)
gemini-4-neon-xhigh	Gemini 4 Neon (XHigh)
gemini-4-neon-medium	Gemini 4 Neon (Medium)
gemini-4-neon-low	Gemini 4 Neon (Low)
gemini-4-carbon-medium	Gemini 4 Carbon (Medium)
gemini-4-carbon-high	Gemini 4 Carbon (High)
gemini-4-carbon-low	Gemini 4 Carbon (Low)
gemini-pro-orchestrator-neon	Orchestrator (Neon)
gemini-pro-orchestrator	Orchestrator (Carbon)
gemini-3.8-flash-high	Gemini 3.8 Flash (High)
gemini-3.8-flash-medium	Gemini 3.8 Flash (Medium)
gemini-3.8-flash-low	Gemini 3.8 Flash (Low)
claude-opus-5-5-low	Claude Opus 5.5 (Low)
claude-opus-5-5-medium	Claude Opus 5.5 (Medium)
claude-opus-5-5-high	Claude Opus 5.5 (High)
gpt-oss-120b-medium	GPT-OSS 120B (Medium)
EOF
  {
    echo '#!/bin/bash'
    printf 'out=%q\n' "$FAKE_OUT"
    printf 'usage=%q\n' "$FAKE_CLI_FIXTURES/agy/usage.json"
    printf 'ok=%q\n' "$FAKE_CLI_FIXTURES/agy/stream-ok.jsonl"
    cat <<'EOF'
if [ "${1:-}" = models ]; then [ ! -f "$out/models-fail" ] || exit 1; cat "$out/models"; exit 0; fi
if [ "${1:-}" = -p ] && [ "${2:-}" = /usage ]; then
  echo call >>"$out/usage-calls"
  [ ! -f "$out/usage-timeout" ] || exit 124
  if [ -f "$out/usage-auth-stderr" ]; then echo "Error: authentication required" >&2; exit 1; fi
  if [ -f "$out/usage.json" ]; then cat "$out/usage.json"; else cat "$usage"; fi
  exit 0
fi
printf '%s\n' "$@" >"$out/argv"
env >"$out/env"
pwd -P >"$out/pwd"
EOF
    git_probe_lines
    fake_scenario_line
    cat <<'EOF'
cat "$ok"
EOF
  } >"$bin/agy"
  chmod +x "$bin/agy"
  PATH="$bin:$PATH"
  export PATH
}

agy_install_guard() {
  mkdir -p "$HOME/.gemini/config"
  jq -n --arg c "$FAKE_CLI_ROOT/agy/child-guard.sh" \
    '{"ai-impl-child-guard": {PreToolUse: [{matcher: "*", hooks: [{type: "command", command: $c}]}]}}' \
    >"$HOME/.gemini/config/hooks.json"
}
