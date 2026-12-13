#!/bin/bash
# shellcheck disable=SC2016,SC2153

UR_NEW=2026-03-10T12:00:00Z
UR_OLD=2026-01-10T12:00:00Z

ur_round() {
  local stage=$1 repo=$2 n=$3 backend=$4 session=$5 started=$6 cost=$7 notes=$8 model=${9:-}
  mkdir -p "$STATE/$stage/round-$n"
  printf '%s\n' "$repo" >"$STATE/$stage/repo"
  jq -n \
    --arg stage "$stage" --argjson n "$n" --arg backend "$backend" --arg session "$session" \
    --arg started "$started" --argjson cost "$cost" --argjson notes "$notes" --arg model "$model" \
    '{schema: 1, stage_id: $stage, round: $n, backend: $backend,
      model: {requested: "m", resolved: $model},
      session: (if $session == "" then null else $session end),
      cost: $cost, notes: $notes, started_at: $started, ended_at: $started}' \
    >"$STATE/$stage/round-$n/summary.json"
}

ur_subscription() {
  local stage=$1 round=$2 summary_id=$3 rdir
  rdir="$STATE/$stage/round-$round"
  if [ -n "$summary_id" ]; then
    jq --arg id "$summary_id" '.subscription_id = $id' "$rdir/summary.json" >"$rdir/summary.tmp"
    mv "$rdir/summary.tmp" "$rdir/summary.json"
  fi
  if [ "$#" -eq 5 ]; then
    jq -n --arg id "$4" --arg context "$5" \
      '{schema: 1, subscription_id: $id, account_name: $id, context_key: $context}' >"$rdir/subscription.json"
  fi
}

ur_fixture() {
  local a="$TEST_TMP/repo" b="$TEST_TMP/other"
  impl_env
  make_repo "$a"
  make_repo "$b"
  ur_round st-a1 "$a" 1 opencode ses1 "$UR_NEW" \
    '{"est_go_usage_usd":0.1,"est_go_usage_priced_usd":0.1,"est_go_usage_complete":true}' \
    '["tokens opencode-go/glm: in 100, cache_read 10, cache_write 0, out 20, reasoning 5, est $0.1"]'
  ur_round st-a1 "$a" 2 opencode ses1 "$UR_NEW" \
    '{"est_go_usage_usd":0.25,"est_go_usage_priced_usd":0.25,"est_go_usage_complete":true}' \
    '["tokens opencode-go/glm: in 300, cache_read 30, cache_write 0, out 60, reasoning 15, est $0.25"]'
  ur_round st-a2 "$a" 1 opencode ses2 "$UR_NEW" \
    '{"est_go_usage_usd":null,"est_go_usage_priced_usd":0.05,"est_go_usage_complete":false}' \
    '["tokens opencode-go/glm: in 50, cache_read 5, cache_write 0, out 10, reasoning 0, est $0.05","tokens opencode-go/x: in 10, cache_read 0, cache_write 0, out 2, reasoning 0, est unknown (no price)"]'
  ur_round st-a3 "$a" 1 deepseek ds1 "$UR_NEW" \
    '{"est_deepseek_cost_usd":0.4,"est_deepseek_priced_usd":0.4,"est_deepseek_complete":true}' \
    '["tokens deepseek-v4-pro: in 1000, cache_read 200, out 100, est $0.4"]'
  ur_round st-a4 "$a" 1 claude cl1 "$UR_NEW" \
    '{"api_equivalent_cost_usd":1.5}' \
    '["tokens claude-opus: in 40, cache_read 400, cache_write 4, out 8"]'
  ur_round st-a5 "$a" 1 agy ag1 "$UR_NEW" \
    '{"tokens":"in 7, cache_read 1, out 3, thinking 2"}' \
    '["tokens: in 7, cache_read 1, out 3, thinking 2"]' gemini-x
  ur_round st-a6 "$a" 1 opencode ses6 "$UR_OLD" \
    '{"est_go_usage_usd":9,"est_go_usage_priced_usd":9,"est_go_usage_complete":true}' \
    '["tokens opencode-go/glm: in 5, cache_read 0, cache_write 0, out 1, reasoning 0, est $9"]'
  ur_round st-b1 "$b" 1 deepseek ds2 "$UR_NEW" \
    '{"est_deepseek_cost_usd":0.6,"est_deepseek_priced_usd":0.6,"est_deepseek_complete":true}' \
    '["tokens deepseek-v4-pro: in 1, cache_read 0, out 1, est $0.6"]'
}

ur_cmd() {
  "$IMPL" usage "$@" >"$TEST_TMP/ur.out" 2>"$TEST_TMP/ur.err"
}

ur_json() {
  local want=$1 expr=$2 got
  got=$(jq -c "$expr" "$TEST_TMP/ur.out") || fail "jq [$expr] failed on: $(cat "$TEST_TMP/ur.out" "$TEST_TMP/ur.err")"
  assert_eq "$want" "$got" "$expr"
}

ur_has() {
  grep -qxF -- "$1" "$TEST_TMP/ur.out" || fail "missing [$1] in: $(cat "$TEST_TMP/ur.out" "$TEST_TMP/ur.err")"
}

ur_backend() { printf '.backends[] | select(.backend == "%s")' "$1"; }

test_usage_report_repo_json() {
  ur_fixture
  ur_cmd --repo "$TEST_TMP/repo" --since 2026-02-01 --json || fail "report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '1' '.schema'
  ur_json "\"$TEST_TMP/repo\"" '.repo'
  ur_json '"2026-02-01"' '.since'
  ur_json '["agy","claude","deepseek","opencode"]' '[.backends[].backend]'
  ur_json '3' "$(ur_backend opencode) | .rounds"
  ur_json '{"estimated_cost_usd":{"usd":0.3,"basis":"estimate_go_cap","complete":false}}' "$(ur_backend opencode) | .cost"
  ur_json '{"in":360,"cache_read":35,"cache_write":0,"out":72,"reasoning":15}' "$(ur_backend opencode) | .tokens"
  ur_json '[{"model":"opencode-go/glm","rounds":3,"in":350},{"model":"opencode-go/x","rounds":1,"in":10}]' \
    "[$(ur_backend opencode) | .models[] | {model, rounds, in: .tokens.in}]"
  ur_json '{"estimated_cost_usd":{"usd":0.4,"basis":"estimate_deepseek_peak","complete":true}}' "$(ur_backend deepseek) | .cost"
  ur_json '{"in":1000,"cache_read":200,"out":100}' "$(ur_backend deepseek) | .tokens"
  ur_json '{"subscription_equivalent_usd":{"usd":1.5,"basis":"api_equivalent_not_billed","complete":true}}' "$(ur_backend claude) | .cost"
  ur_json 'null' "$(ur_backend agy) | .cost"
  ur_json '{"in":7,"cache_read":1,"out":3,"thinking":2}' "$(ur_backend agy) | .tokens"
  ur_json '["gemini-x"]' "[$(ur_backend agy) | .models[].model]"
  ur_json '[["api_equivalent_not_billed",1.5,true],["estimate_deepseek_peak",0.4,true],["estimate_go_cap",0.3,false]]' \
    '[.totals[] | [.basis, .usd, .complete]]'
  ur_json '["agy","claude","deepseek","opencode"]' '[.live[].backend]'
  ur_json '"opencode: no adapter"' '.live[] | select(.backend == "opencode") | .text'
  ur_json 'true' 'all(.live[]; .observed_at | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$"))'
  ur_json '["schema","repo","since","backends","totals","live"]' 'keys_unsorted'
}

test_usage_report_since_filter() {
  ur_fixture
  ur_cmd opencode --repo "$TEST_TMP/repo" --since 2026-01-01 --json || fail "report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '["opencode"]' '[.backends[].backend]'
  ur_json '4' '.backends[0].rounds'
  ur_json '{"usd":9.3,"basis":"estimate_go_cap","complete":false}' '.backends[0].cost.estimated_cost_usd'
  ur_json '["opencode"]' '[.live[].backend]'
  ur_cmd --repo "$TEST_TMP/repo" --since 2026-04-01 --json || fail "late report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '[]' '.backends'
  ur_json '[]' '.totals'
  ur_json '[]' '.live'
}

test_usage_report_subtracts_pre_window_session_snapshots() {
  local repo="$TEST_TMP/repo"
  impl_env
  make_repo "$repo"
  ur_round st-claude "$repo" 1 claude session "$UR_OLD" '{"api_equivalent_cost_usd":0.8}' \
    '["tokens claude-opus: in 50, out 20"]'
  ur_round st-claude "$repo" 2 claude session 2026-01-28T12:00:00Z '{"api_equivalent_cost_usd":1.25}' \
    '["tokens claude-opus: in 100, out 40"]'
  ur_round st-claude "$repo" 3 claude session "$UR_NEW" '{"api_equivalent_cost_usd":1.8}' \
    '["tokens claude-opus: in 145, out 48", "tokens claude-sonnet: in 4, out 1"]'
  ur_round st-claude "$repo" 4 claude session 2026-03-20T12:00:00Z '{"api_equivalent_cost_usd":2.75}' \
    '["tokens claude-opus: in 180, out 52", "tokens claude-sonnet: in 10, out 7"]'
  ur_round st-oc "$repo" 1 opencode session "$UR_OLD" '{"est_go_usage_usd":0.1}' \
    '["tokens opencode-go/glm: in 100, out 20"]'
  ur_round st-oc "$repo" 2 opencode session "$UR_NEW" '{"est_go_usage_usd":0.5}' \
    '["tokens opencode-go/glm: in 130, out 25"]'
  ur_round st-ds "$repo" 1 deepseek session "$UR_OLD" '{"est_deepseek_cost_usd":0.4}' \
    '["tokens deepseek-v4-pro: in 120, out 15"]'
  ur_round st-ds "$repo" 2 deepseek session "$UR_NEW" '{"est_deepseek_cost_usd":0.62}' \
    '["tokens deepseek-v4-pro: in 150, out 20"]'
  ur_round st-codex "$repo" 1 codex session "$UR_OLD" '{"tokens":"in 50"}' '[]' codex-test
  ur_round st-codex "$repo" 2 codex session "$UR_NEW" '{"tokens":"in 8"}' '[]' codex-test

  ur_cmd --repo "$repo" --since 2026-02-01 --json || fail "report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '[2,{"in":90,"out":19},null]' "$(ur_backend claude) | [.rounds,.tokens,.tokens_complete]"
  ur_json '[["claude-opus",2,{"in":80,"out":12}],["claude-sonnet",2,{"in":10,"out":7}]]' \
    "$(ur_backend claude) | [.models[] | [.model,.rounds,.tokens]]"
  ur_json '[1,{"in":30,"out":5},null]' "$(ur_backend deepseek) | [.rounds,.tokens,.tokens_complete]"
  ur_json '[1,{"in":30,"out":5},null]' "$(ur_backend opencode) | [.rounds,.tokens,.tokens_complete]"
  ur_json '[1,{"in":8},null]' "$(ur_backend codex) | [.rounds,.tokens,.tokens_complete]"
  ur_json '[["api_equivalent_not_billed",1.5,true],["estimate_deepseek_peak",0.22,true],["estimate_go_cap",0.4,true]]' \
    '[.totals[] | [.basis,.usd,.complete]]'
}

test_usage_report_separates_named_sessions_and_credential_contexts() {
  local repo="$TEST_TMP/repo"
  impl_env
  make_repo "$repo"
  ur_round st-shared "$repo" 1 claude shared "$UR_NEW" '{"api_equivalent_cost_usd":0.2}' '["tokens claude-opus: in 20"]'
  ur_subscription st-shared 1 work work usage-credential-a
  ur_round st-shared "$repo" 2 claude shared "$UR_NEW" '{"api_equivalent_cost_usd":0.4}' '["tokens claude-opus: in 40"]'
  ur_subscription st-shared 2 '' work usage-credential-a
  ur_round st-shared "$repo" 3 claude shared "$UR_NEW" '{"api_equivalent_cost_usd":0.5}' '["tokens claude-opus: in 50"]'
  ur_subscription st-shared 3 personal personal usage-credential-a
  ur_round st-shared "$repo" 4 claude shared "$UR_NEW" '{"api_equivalent_cost_usd":0.25}' '["tokens claude-opus: in 25"]'
  ur_subscription st-shared 4 work work usage-credential-b
  ur_round st-shared "$repo" 5 claude shared "$UR_NEW" '{"api_equivalent_cost_usd":0.2}' '["tokens claude-opus: in 20"]'
  ur_subscription st-shared 5 personal
  ur_round st-shared "$repo" 6 claude shared "$UR_NEW" '{"api_equivalent_cost_usd":0.1}' '["tokens claude-opus: in 10"]'
  ur_round st-shared "$repo" 7 claude shared "$UR_NEW" '{"api_equivalent_cost_usd":0.3}' '["tokens claude-opus: in 30"]'
  ur_subscription st-shared 7 personal work usage-credential-a
  ur_round st-shared "$repo" 8 claude shared "$UR_NEW" '{"api_equivalent_cost_usd":0.35}' '["tokens claude-opus: in 35"]'
  ur_subscription st-shared 8 personal personal 'invalid context'

  ur_cmd --repo "$repo" --since 2026-02-01 --json || fail "report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '[8,{"in":160},null]' '(.backends[0] | [.rounds,.tokens,.tokens_complete])'
  ur_json '[{"basis":"api_equivalent_not_billed","usd":1.6,"complete":true}]' '.totals'
  if grep -qF 'usage-credential-' "$TEST_TMP/ur.out"; then fail 'report exposed a credential context'; fi
}

test_usage_report_period_baselines_stay_with_each_named_account() {
  local repo="$TEST_TMP/repo"
  impl_env
  make_repo "$repo"
  ur_round st-cutover "$repo" 1 claude shared "$UR_OLD" '{"api_equivalent_cost_usd":1}' '["tokens claude-opus: in 100"]'
  ur_subscription st-cutover 1 work work usage-credential-a
  ur_round st-cutover "$repo" 2 claude shared "$UR_NEW" '{"api_equivalent_cost_usd":0.25}' '["tokens claude-opus: in 20"]'
  ur_subscription st-cutover 2 personal personal usage-credential-a
  ur_round st-cutover "$repo" 3 claude shared "$UR_NEW" '{"api_equivalent_cost_usd":1.5}' '["tokens claude-opus: in 150"]'
  ur_subscription st-cutover 3 work work usage-credential-a

  ur_cmd --repo "$repo" --since 2026-02-01 --json || fail "report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '[2,{"in":70},null]' '(.backends[0] | [.rounds,.tokens,.tokens_complete])'
  ur_json '[{"basis":"api_equivalent_not_billed","usd":0.75,"complete":true}]' '.totals'
}

test_usage_report_limits_uncertain_session_deltas() {
  local repo="$TEST_TMP/repo" summary
  impl_env
  make_repo "$repo"
  ur_round st-claude "$repo" 2 claude session "$UR_NEW" '{"api_equivalent_cost_usd":2}' \
    '["tokens claude-opus: in 120, out 20"]'
  summary="$STATE/st-claude/round-2/summary.json"
  jq '.resumed_session = .session' "$summary" >"$summary.tmp"
  mv "$summary.tmp" "$summary"
  ur_round st-oc "$repo" 1 opencode session "$UR_OLD" '{"est_go_usage_priced_usd":0.1}' \
    '["tokens opencode-go/glm: in 100, out 10"]'
  ur_round st-oc "$repo" 2 opencode session "$UR_NEW" '{"est_go_usage_usd":0.5}' \
    '["tokens opencode-go/glm: in 150, out 8"]'
  ur_round st-ds "$repo" 1 deepseek session "$UR_OLD" '{"est_deepseek_cost_usd":0.4}' '[]' deepseek-v4-pro
  ur_round st-ds "$repo" 2 deepseek session "$UR_NEW" '{"est_deepseek_priced_usd":0.65}' \
    '["tokens deepseek-v4-pro: in 130, out 30"]'
  ur_round st-ds-history "$repo" 1 deepseek dropped "$UR_OLD" '{"est_deepseek_cost_usd":0.5}' \
    '["tokens deepseek-v4-pro: in 150, out 20", "tokens deepseek-flash: in 30, out 10"]'
  ur_round st-ds-history "$repo" 2 deepseek dropped 2026-01-28T12:00:00Z '{"est_deepseek_cost_usd":0.4}' \
    '["tokens deepseek-v4-pro: in 100, out 30"]'
  ur_round st-ds-history "$repo" 3 deepseek dropped "$UR_NEW" '{"est_deepseek_cost_usd":0.9}' \
    '["tokens deepseek-v4-pro: in 180, out 50", "tokens deepseek-flash: in 40, out 12"]'
  ur_round st-undated "$repo" 1 claude dated '' '{"api_equivalent_cost_usd":1}' \
    '["tokens claude-opus: in 105, out 10"]'
  ur_round st-undated "$repo" 2 claude dated "$UR_NEW" '{"api_equivalent_cost_usd":3}' \
    '["tokens claude-opus: in 150, out 30"]'
  ur_round st-oc-reset "$repo" 1 opencode reset "$UR_OLD" '{"est_go_usage_usd":0.4}' \
    '["tokens opencode-go/glm: in 10, out 8"]'
  ur_round st-oc-reset "$repo" 2 opencode reset "$UR_NEW" '{"est_go_usage_usd":0.1}' \
    '["tokens opencode-go/glm: in 20, out 10"]'

  ur_cmd --repo "$repo" --since 2026-02-01 --json || fail "report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '[2,{},false]' "$(ur_backend claude) | [.rounds,.tokens,.tokens_complete]"
  ur_json '[2,{"out":20},false]' "$(ur_backend deepseek) | [.rounds,.tokens,.tokens_complete]"
  ur_json '[2,{"in":60,"out":2},false]' "$(ur_backend opencode) | [.rounds,.tokens,.tokens_complete]"
  ur_json '[["api_equivalent_not_billed",0,false],["estimate_deepseek_peak",0.25,false],["estimate_go_cap",0,false]]' \
    '[.totals[] | [.basis,.usd,.complete]]'
  ur_cmd --repo "$repo" --since 2026-02-01 || fail "report failed: $(cat "$TEST_TMP/ur.err")"
  ur_has "  Some token counts could not be determined for this period."
}

test_usage_report_all_and_repo_filter() {
  ur_fixture
  ur_cmd --repo "$TEST_TMP/other" --since 2026-02-01 --json || fail "other report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '["deepseek"]' '[.backends[].backend]'
  ur_json '0.6' '.backends[0].cost.estimated_cost_usd.usd'
  ur_cmd deepseek --all --since 2026-02-01 --json || fail "all report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json 'null' '.repo'
  ur_json '["deepseek"]' '[.backends[].backend]'
  ur_json '2' '.backends[0].rounds'
  ur_json '{"usd":1,"basis":"estimate_deepseek_peak","complete":true}' '.backends[0].cost.estimated_cost_usd'
  ur_json '[["estimate_deepseek_peak",1]]' '[.totals[] | [.basis, .usd]]'
  (cd "$TEST_TMP/other" && "$IMPL" usage --since 2026-02-01 --json >"$TEST_TMP/ur.out" 2>"$TEST_TMP/ur.err") ||
    fail "cwd report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json "\"$TEST_TMP/other\"" '.repo'
  ur_json '["deepseek"]' '[.backends[].backend]'
}

test_usage_report_includes_registered_and_recorded_worktrees_only_when_requested() {
  local main="$TEST_TMP/repo" linked="$TEST_TMP/linked checkout" removed="$TEST_TMP/retired checkout"
  local reused="$TEST_TMP/reused checkout" stage
  impl_env
  make_repo "$main"
  git -C "$main" worktree add -q -b linked "$linked"
  git -C "$main" worktree add -q -b retired "$removed"
  RUN_REPO="$removed" impl_run --pick stub:m:low || fail "worktree run failed: $(cat "$TEST_TMP/err")"
  stage=$(only_stage)
  assert_eq "$main/.git" "$(cat "$stage/repo-common-dir")" 'durable Git identity from a real stage'
  git -C "$main" worktree remove "$removed"

  make_repo "$TEST_TMP/other"
  make_repo "$main/nested"
  git -C "$main" worktree add -q -b reused "$reused"
  mv "$reused" "$TEST_TMP/misplaced checkout"
  make_repo "$reused"
  ur_round st-main "$main" 1 claude main "$UR_NEW" '{"api_equivalent_cost_usd":0.1}' '["tokens claude-opus: in 10"]'
  ur_round st-linked "$linked" 1 claude linked "$UR_OLD" '{"api_equivalent_cost_usd":0.5}' '["tokens claude-opus: in 40"]'
  ur_round st-linked "$linked" 2 claude linked "$UR_NEW" '{"api_equivalent_cost_usd":0.9}' '["tokens claude-opus: in 75"]'
  ur_round "${stage##*/}" "$removed" 1 claude retired "$UR_NEW" '{"api_equivalent_cost_usd":0.2}' '["tokens claude-opus: in 20"]'
  ur_round st-other "$TEST_TMP/other" 1 claude other "$UR_NEW" '{"api_equivalent_cost_usd":0.8}' '["tokens claude-opus: in 80"]'
  ur_round st-nested "$main/nested" 1 claude nested "$UR_NEW" '{"api_equivalent_cost_usd":0.3}' '["tokens claude-opus: in 30"]'
  ur_round st-reused "$reused" 1 claude reused "$UR_NEW" '{"api_equivalent_cost_usd":0.6}' '["tokens claude-opus: in 60"]'
  ur_round st-unregistered "$removed" 1 claude legacy "$UR_NEW" '{"api_equivalent_cost_usd":0.7}' '["tokens claude-opus: in 70"]'

  ur_cmd --repo "$main" --since 2026-02-01 --json || fail "exact report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '[1,10,0.1]' '.backends[0] | [.rounds, .tokens.in, .cost.subscription_equivalent_usd.usd]'
  ur_cmd --repo "$main" --include-worktrees --since 2026-02-01 --json || fail "grouped report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json "\"$main\"" '.repo'
  ur_json '[3,65,0.7]' '.backends[0] | [.rounds, .tokens.in, .cost.subscription_equivalent_usd.usd]'
  ur_cmd --repo "$linked" --include-worktrees --since 2026-02-01 --json || fail "linked report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json "\"$linked\"" '.repo'
  ur_json '[3,65,0.7]' '.backends[0] | [.rounds, .tokens.in, .cost.subscription_equivalent_usd.usd]'
  ur_cmd --all --since 2026-02-01 --json || fail "all report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '[7,305,3.1]' '.backends[0] | [.rounds, .tokens.in, .cost.subscription_equivalent_usd.usd]'
}

test_usage_report_text() {
  ur_fixture
  ur_cmd --repo "$TEST_TMP/repo" --since 2026-02-01 || fail "text report failed: $(cat "$TEST_TMP/ur.err")"
  ur_has "repo: $TEST_TMP/repo"
  ur_has "since: 2026-02-01"
  ur_has "opencode"
  ur_has "  rounds: 3"
  ur_has "  tokens: in 360, cache_read 35, cache_write 0, out 72, reasoning 15"
  ur_has "  model opencode-go/x: rounds 1, tokens in 10, cache_read 0, cache_write 0, out 2, reasoning 0"
  ur_has "  estimated_cost_usd: 0.30 (lower bound) [estimate_go_cap]"
  ur_has "  estimated_cost_usd: 0.40 [estimate_deepseek_peak]"
  ur_has "  subscription_equivalent_usd: 1.50 [api_equivalent_not_billed]"
  ur_has "  cost: none (subscription quota)"
  ur_has "totals:"
  ur_has "  estimate_go_cap: 0.30 (lower bound)"
  ur_has "  estimate_deepseek_peak: 0.40"
  ur_has "  api_equivalent_not_billed: 1.50"
  ur_has "live quota:"
  ur_has "  opencode: no adapter"
  grep -q '^opencode (observed_at [0-9T:-]*Z)$' "$TEST_TMP/ur.out" || fail "observed_at line: $(cat "$TEST_TMP/ur.out")"
  if grep -q '2\.20\|2\.2[0-9]' "$TEST_TMP/ur.out"; then fail "bases were added: $(cat "$TEST_TMP/ur.out")"; fi
}

test_usage_report_default_since() {
  local now
  now=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
  impl_env
  make_repo "$TEST_TMP/repo"
  ur_round st-new "$TEST_TMP/repo" 1 claude c1 "$now" '{"api_equivalent_cost_usd":2}' '[]'
  ur_round st-old "$TEST_TMP/repo" 1 claude c2 2020-01-01T00:00:00Z '{"api_equivalent_cost_usd":5}' '[]'
  ur_cmd --repo "$TEST_TMP/repo" --json || fail "report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json "\"$(date -v-7d '+%Y-%m-%d' 2>/dev/null || date -d '7 days ago' '+%Y-%m-%d')\"" '.since'
  ur_json '1' '.backends[0].rounds'
  ur_json '2' '.backends[0].cost.subscription_equivalent_usd.usd'
  ur_json '["m"]' '[.backends[0].models[].model]'
}

test_usage_report_live_adapter() {
  ur_fixture
  printf 'adapter_usage() { echo "stub2: 40%% left"; }\n' >>"$IMPL_ADAPTER_DIR/stub2.sh"
  ur_cmd stub2 --all --json || fail "report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '[]' '.backends'
  ur_json '[{"backend":"stub2","text":"stub2: 40% left"}]' '[.live[] | {backend, text}]'
  ur_cmd stub1 --all || fail "text report failed: $(cat "$TEST_TMP/ur.err")"
  ur_has "  stub1: no quota API (quota is detected when a run fails)"
  ur_has "backends: none"
  ur_has "  none"
  cp "$REPO/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/deepseek.sh"
  cp "$REPO/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/opencode.sh"
  printf 'adapter_usage() { cat >/dev/null; echo "deepseek: read stdin"; }\n' >>"$IMPL_ADAPTER_DIR/deepseek.sh"
  ur_cmd --all --since 2026-02-01 --json || fail "chain report failed: $(cat "$TEST_TMP/ur.err")"
  ur_json '["deepseek: read stdin","opencode: no quota API (quota is detected when a run fails)"]' \
    '[.live[] | select(.backend == "deepseek" or .backend == "opencode") | .text]'
}

test_usage_report_bad_args() {
  local rc arg
  ur_fixture
  for arg in 2026-02-30 2026-2-01 20260201 yesterday ""; do
    rc=0
    ur_cmd --repo "$TEST_TMP/repo" --since "$arg" || rc=$?
    assert_eq 2 "$rc" "exit for since [$arg]"
    grep -q "bad date" "$TEST_TMP/ur.err" || fail "since [$arg] message: $(cat "$TEST_TMP/ur.err")"
  done
  rc=0
  ur_cmd --repo "$TEST_TMP/repo" --all || rc=$?
  assert_eq 2 "$rc" "exit for --repo with --all"
  rc=0
  ur_cmd --json --bogus || rc=$?
  assert_eq 2 "$rc" "exit for unknown option"
  rc=0
  ur_cmd opencode deepseek --all || rc=$?
  assert_eq 2 "$rc" "exit for two backends"
  rc=0
  ur_cmd --all --since || rc=$?
  assert_eq 2 "$rc" "exit for --since without a value"
  rc=0
  ur_cmd 'Bad/x' --all || rc=$?
  assert_eq 2 "$rc" "exit for a bad backend"
}

test_usage_report_reads_only() {
  local before after
  ur_fixture
  before=$(cd "$STATE" && find . -print | sort && find . -type f -exec cksum {} + | sort && ls -lRT .)
  ur_cmd --all --since 2026-01-01 --json || fail "report failed: $(cat "$TEST_TMP/ur.err")"
  after=$(cd "$STATE" && find . -print | sort && find . -type f -exec cksum {} + | sort && ls -lRT .)
  assert_eq "$before" "$after" "state tree"
  assert_no_file "$TEST_TMP/repo/.git/ai-impl.lock"
  assert_no_file "$TEST_TMP/other/.git/ai-impl.lock"
}

test_usage_report_plain_unchanged() {
  local rc=0 out
  ur_fixture
  out=$("$IMPL" usage stub) || rc=$?
  assert_eq 0 "$rc" "plain exit"
  assert_eq "stub: no quota API (quota is detected when a run fails)" "$out" "plain output"
  out=$(cd "$TEST_TMP/repo" && AI_IMPL_CHAIN="stub1, stub2" "$IMPL" usage) || rc=$?
  assert_eq 0 "$rc" "chain exit"
  assert_eq "stub1: no quota API (quota is detected when a run fails)
stub2: no quota API (quota is detected when a run fails)" "$out" "chain output"
  rc=0
  "$IMPL" usage nosuch >"$TEST_TMP/ur.out" 2>&1 || rc=$?
  assert_eq 2 "$rc" "unknown backend exit"
  assert_eq "nosuch: no adapter" "$(cat "$TEST_TMP/ur.out")" "unknown backend output"
  rc=0
  "$IMPL" usage --bogus >"$TEST_TMP/ur.out" 2>&1 || rc=$?
  assert_eq 2 "$rc" "unknown option exit"
  assert_eq "impl: unknown option: --bogus" "$(cat "$TEST_TMP/ur.out")" "unknown option output"
}
