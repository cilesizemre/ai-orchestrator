# shellcheck shell=bash

# shellcheck source=/dev/null
. "$IMPL_HOME/lib/limits.sh"
# shellcheck source=/dev/null
. "$IMPL_HOME/lib/routes.sh"

mode_chain() {
  printf '%s' "${AI_IMPL_CHAIN:-}" | tr -d '[:space:]'
}

mode_role_text() {
  local chain limits pick=BACKEND:MODEL:EFFORT routes=${AI_IMPL_ROUTES_JSON:-}
  chain=$(route_targets "$(mode_chain)" "$routes" | paste -sd, -)
  chain=${chain//,/, }
  echo "You are the coordinator of this session: ${AI_COORDINATOR}${AI_COORDINATOR_SUBSCRIPTION_ID:+@${AI_COORDINATOR_SUBSCRIPTION_ID}} on ${AI_COORDINATOR_MODEL:-an unknown model}."
  if [ -n "${AI_COORDINATOR_EFFORT:-}" ]; then echo "Coordinator reasoning effort: $AI_COORDINATOR_EFFORT."; fi
  echo "Implementers, in order: ${chain:-(none)}."
  if [ -n "$routes" ]; then
    pick="BACKEND[@ACCOUNT]:MODEL:EFFORT"
    limits=$(jq -r '[.routes[] | select(.maxEffort != null) |
      .backend + (if .subscriptionId == null then "" else "@" + .subscriptionId end)
      + ":" + .maxEffort + (if .allowFixed then "+fixed" else "" end)] | join(", ")' <<< "$routes")
  elif [ -n "${AI_IMPL_LIMITS:-}" ] && limits_parse "$AI_IMPL_LIMITS" 2>/dev/null; then
    limits=$(limits_format)
  fi
  if [ -n "${limits:-}" ]; then
    echo "Effort limits: $limits. impl lowers a higher effort to the limit, and skips a model whose effort it cannot check (unless +fixed)."
  fi
  route_lines "$(mode_chain)" "$routes"
  echo "You plan, coordinate and review."
  echo "You write no implementation yourself, except few-line fixes."
  echo "Right after the user approves the plan, record its stages with: impl plan set \"<stage 1 title>\" \"<stage 2 title>\" ..."
  echo "Delegate each approved stage with: impl run <prompt-file> --pick $pick [--pick ...]"
  if [ -n "$routes" ]; then
    echo "Use the exact backend@account target shown above for each named account."
  fi
  echo "Pass --task <n> to impl run for stage n."
  echo "When a stage is done without impl (by a subagent, or your own few-line fix), run impl plan done <n> after it passes verification."
  echo "Give the picks in chain order. Quality comes first; choose a model capable of completing the stage correctly."
  echo "Use the strongest reasoning for architecture, investigations, root-cause analysis and reviews. The reviewer's capability must be at least the implementer's."
  echo "Use faster models only for mechanical, clearly specified work whose result is easy to verify."
  echo "Check quota first with: impl usage"
  echo "Before each delegation, tell the user the backend, model, effort and a one-line reason. After it, report what actually ran and any fallbacks."
  if [ "${AI_COORDINATOR}" = agy ]; then
    echo "Start each impl command with the word impl: not after cd or &&, and not by its full path."
    echo "Run every impl command with BypassSandbox set to true. impl needs the network, the Keychain and ~/.local/state."
  fi
  if [ "${AI_COORDINATOR}" = codex ]; then
    echo "Delegate implementation through impl, including codex picks; native Codex subagents are not implementers in this chain."
    echo "impl needs network access and its state directory. If the sandbox blocks it, request approval for the specific impl command."
  fi
  echo "Verify every diff yourself and run the project's checks."
  echo "Use the ai-impl skill for the full workflow."
  echo "Never commit or push unless the user asks."
}

mode_text_hook() {
  local text json
  cat >/dev/null 2>&1
  [ "${AI_COORDINATOR:-}" = agy ] || return 0
  text=$(mode_role_text) || return 0
  json=$(jq -cn --arg t "$text" '{injectSteps: [{systemMessage: {systemMessage: $t}}]}') || return 0
  printf '%s\n' "$json"
}

mode_text_main() {
  if [ "${1:-}" = --hook ]; then
    set +eu
    mode_text_hook 2>/dev/null
    exit 0
  fi
  if [ $# -gt 0 ]; then
    printf 'impl: mode-text takes no argument other than --hook\n' >&2
    exit 2
  fi
  [ -z "${AI_COORDINATOR:-}" ] || mode_role_text
  exit 0
}
