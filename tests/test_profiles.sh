#!/bin/bash

pf_path() { printf '%s\n' "$TEST_TMP/conf/profiles.json"; }

pf_write() {
  mkdir -p "$TEST_TMP/conf"
  printf '%s\n' "$1" >"$(pf_path)"
  chmod 600 "$(pf_path)"
  AI_PROFILES_FILE=$(pf_path)
  export AI_PROFILES_FILE
}

pf_repo_json() {
  local extra=${3:-}
  [ -n "$extra" ] || extra='{}'
  jq -n -c --arg repo "$1" --argjson entry "$2" --argjson extra "$extra" \
    '{schema: 1, repos: {($repo): $entry}} + $extra'
}

pf_dry() {
  TMPDIR="$TEST_TMP/tmp"
  mkdir -p "$TMPDIR"
  export TMPDIR
  AI_DRY_RUN=1 "$REPO/bin/ai" "$@" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

pf_has() {
  grep -qxF -- "$1" "$TEST_TMP/out" || fail "missing [$1] in: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
}

pf_err_has() {
  grep -qF -- "$1" "$TEST_TMP/err" || fail "stderr lacks [$1]: $(cat "$TEST_TMP/err")"
}

pf_fails() {
  local label=$1 rc=0
  shift
  pf_dry "$@" || rc=$?
  assert_eq 2 "$rc" "$label exit"
  assert_eq "" "$(cat "$TEST_TMP/out")" "$label stdout"
}

pf_repo_env() {
  make_repo "$TEST_TMP/repo"
  mkdir -p "$TEST_TMP/repo/sub"
  pf_write "$(pf_repo_json "$TEST_TMP/repo" '{"coordinator":"codex","implementor":"opencode:high,agy"}' "${1:-}")"
}

test_profile_list_reads_named_keys_only() {
  pf_repo_env '{"profiles":{"zeta":{"coordinator":"codex"},"Fast Review":{"implementor":"opencode:high"},"Alpha":{}}}'
  cd "$TEST_TMP" || return 1
  AI_PROFILES_FILE=conf/profiles.json "$REPO/bin/ai" --list-profiles --json >"$TEST_TMP/out" 2>"$TEST_TMP/err"
  jq -e '. == {schema: 1, names: ["Alpha", "Fast Review", "zeta"]}' "$TEST_TMP/out" >/dev/null ||
    fail "profile names: $(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/err")" "listing stderr"

  AI_PROFILES_FILE=conf/missing.json "$REPO/bin/ai" --list-profiles --json >"$TEST_TMP/out"
  jq -e '. == {schema: 1, names: []}' "$TEST_TMP/out" >/dev/null || fail "missing profile file: $(cat "$TEST_TMP/out")"
}

test_profile_list_reuses_file_and_schema_validation() {
  pf_write '{"schema":2,"profiles":{"fast":{}}}'
  pf_fails "list schema" --list-profiles --json
  pf_err_has "schema must be 1"
  pf_write '{"schema":1,"profiles":{"bad\nname":{}}}'
  pf_fails "list invalid name" --list-profiles --json
  pf_err_has "bad profiles name"
  pf_write '{"schema":1} {"schema":1}'
  pf_fails "list multiple inputs" --list-profiles --json
  pf_err_has "profiles file is not valid JSON"
  pf_write '{"schema":1,"profiles":{"fast":{}}}'
  chmod 620 "$(pf_path)"
  pf_fails "list unsafe file" --list-profiles --json
  pf_err_has "profiles file is group or world writable"
  pf_fails "list with coordinator" --list-profiles --json --coordinator codex
  pf_err_has "use ai --list-profiles --json by itself"
}

test_profile_repo_entry_supplies_values() {
  local rc=0
  pf_repo_env
  cd "$TEST_TMP/repo/sub"
  pf_dry -- || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  pf_has "profile: $(pf_path) ($TEST_TMP/repo)"
  pf_has "coordinator: codex (repo profile)"
  pf_has "implementor: opencode:high,agy (repo profile)"
  pf_has "coordinator_model: sol (default)"
  pf_has "coordinator_effort: high (default)"
  pf_has "coordinator_mode: auto (default)"
  pf_has "env AI_COORDINATOR=codex"
  pf_has "env AI_IMPL_CHAIN=opencode,agy"
  pf_has "env AI_IMPL_LIMITS=opencode:high"
  assert_eq "" "$(cat "$TEST_TMP/err")" "stderr"
  assert_eq "" "$(ls -A "$TMPDIR")" "temp files"
}

test_profile_flag_overrides_profile_value() {
  local rc=0
  pf_repo_env
  cd "$TEST_TMP/repo"
  pf_dry --coordinator agy --implementor=deepseek || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  pf_has "coordinator: agy (flag)"
  pf_has "implementor: deepseek (flag)"
  pf_has "coordinator_model: neon (default)"
  pf_has "env AI_COORDINATOR=agy"
  pf_has "env AI_IMPL_CHAIN=deepseek"
}

test_profile_name_overrides_repo_entry() {
  local rc=0
  pf_repo_env '{"profiles":{"fast":{"implementor":"deepseek","coordinator_effort":"max"}}}'
  cd "$TEST_TMP/repo"
  pf_dry --profile fast || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  pf_has "profile: $(pf_path) (fast, $TEST_TMP/repo)"
  pf_has "coordinator: codex (repo profile)"
  pf_has "implementor: deepseek (named profile)"
  pf_has "coordinator_effort: max (named profile)"
  pf_has "env AI_IMPL_CHAIN=deepseek"
  pf_has "env AI_COORDINATOR_EFFORT=max"
  rc=0
  pf_dry --profile=fast --implementor agy || rc=$?
  assert_eq 0 "$rc" "exit with a flag: $(cat "$TEST_TMP/err")"
  pf_has "implementor: agy (flag)"
  pf_has "coordinator_effort: max (named profile)"
  pf_fails "unknown name" --profile nope
  pf_err_has "unknown profile: nope (not in $(pf_path))"
  rm "$(pf_path)"
  pf_fails "no file" --profile fast --coordinator codex --implementor agy
  pf_err_has "unknown profile: fast (no profiles file at $(pf_path))"
}

test_profile_longest_parent_key_wins() {
  local rc=0 file
  make_repo "$TEST_TMP/work/app"
  file=$(jq -n -c --arg root "$TEST_TMP" '{schema: 1, repos: {
    ($root): {coordinator: "agy", implementor: "opencode"},
    ($root + "/work/"): {coordinator: "codex"},
    ($root + "/work/ap"): {coordinator: "agy"}}}')
  pf_write "$file"
  cd "$TEST_TMP/work/app"
  pf_dry --implementor codex || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  pf_has "profile: $(pf_path) ($TEST_TMP/work/)"
  pf_has "coordinator: codex (repo profile)"
  pf_has "implementor: codex (flag)"
  pf_has "env AI_COORDINATOR=codex"
  pf_write "$(jq -c --arg repo "$TEST_TMP/work/app" '.repos[$repo] = {coordinator: "agy"}' <<<"$file")"
  rc=0
  pf_dry --implementor codex || rc=$?
  assert_eq 0 "$rc" "exact key exit: $(cat "$TEST_TMP/err")"
  pf_has "profile: $(pf_path) ($TEST_TMP/work/app)"
  pf_has "coordinator: agy (repo profile)"
  cd "$TEST_TMP"
  rc=0
  pf_dry -- || rc=$?
  assert_eq 0 "$rc" "outside a repo exit: $(cat "$TEST_TMP/err")"
  pf_has "profile: $(pf_path) ($TEST_TMP)"
  pf_has "coordinator: agy (repo profile)"
  pf_has "implementor: opencode (repo profile)"
}

test_profile_bad_value_exits_2() {
  local repo
  make_repo "$TEST_TMP/repo"
  repo=$TEST_TMP/repo
  cd "$repo"
  pf_write "$(pf_repo_json "$repo" '{"coordinator":"codex","implementor":"opencode,foo"}')"
  pf_fails "unknown backend" --
  pf_err_has "$(pf_path): bad value: repo \"$repo\", key implementor, value \"opencode,foo\": unknown implementor: foo"
  pf_write "$(pf_repo_json "$repo" '{"implementor":"agy","coordinator_mode":"bypassPermissions"}')"
  pf_fails "bypass mode" --coordinator codex
  pf_err_has "$(pf_path): bad value: repo \"$repo\", key coordinator_mode, value \"bypassPermissions\": unknown coordinator mode for codex"
  pf_write "$(pf_repo_json "$repo" '{"coordinator":"agy","coordinator_model":"neon"}')"
  pf_dry --coordinator codex --implementor agy || fail "model for another coordinator: $(cat "$TEST_TMP/err")"
  pf_has "coordinator_model: sol (default)"
  pf_has "coordinator_model: neon (ignored: profile is for agy)"
  pf_write "$(pf_repo_json "$repo" '{"coordinator_model":"neon"}' '{"profiles":{"x":{"coordinator_effort":"turbo"}}}')"
  pf_fails "model with no coordinator in the entry" --coordinator codex --implementor agy
  pf_err_has "$(pf_path): bad value: repo \"$repo\", key coordinator_model, value \"neon\": unknown coordinator model for codex"
  pf_fails "named profile effort" --profile x --coordinator agy --implementor agy
  pf_err_has "$(pf_path): bad value: profile \"x\", key coordinator_effort, value \"turbo\": effort turbo is not available for neon"
  pf_write "$(pf_repo_json "$repo" '{"coordinator":3}')"
  pf_fails "number value" --implementor agy
  pf_err_has "$(pf_path): bad value: repo \"$repo\", key coordinator, value 3: must be a non-empty string"
  pf_write "$(pf_repo_json "$repo" '{"coordinator":""}')"
  pf_fails "empty value" --implementor agy
  pf_err_has "key coordinator, value \"\": must be a non-empty string"
}

test_profile_unknown_key_exits_2() {
  local repo
  make_repo "$TEST_TMP/repo"
  repo=$TEST_TMP/repo
  cd "$repo"
  pf_write "$(pf_repo_json "$repo" '{"coordinator":"codex","allow":"Bash(*)"}')"
  pf_fails "unknown entry key" --implementor agy
  pf_err_has "$(pf_path): unknown key: repo \"$repo\", key \"allow\", value \"Bash(*)\""
  pf_write "$(pf_repo_json "$repo" '{}' '{"roots":["/"]}')"
  pf_fails "unknown top key" --coordinator codex --implementor agy
  pf_err_has "$(pf_path): unknown key: \"roots\""
  pf_write '{"schema":2}'
  pf_fails "schema" --coordinator codex --implementor agy
  pf_err_has "$(pf_path): schema must be 1"
  pf_write '{"schema":1,"repos":{"relative/path":{}}}'
  pf_fails "relative key" --coordinator codex --implementor agy
  pf_err_has "$(pf_path): repo path is not absolute: \"relative/path\""
  pf_write '{"schema":1,'
  pf_fails "bad json" --coordinator codex --implementor agy
  pf_err_has "profiles file is not valid JSON: $(pf_path)"
  pf_write ''
  pf_fails "empty file" --coordinator codex --implementor agy
  pf_err_has "profiles file is not valid JSON: $(pf_path)"
  pf_write '{"schema":1} {"schema":1}'
  pf_fails "two values" --coordinator codex --implementor agy
  pf_err_has "profiles file is not valid JSON: $(pf_path)"
}

test_profile_unsafe_file_refused() {
  local repo
  make_repo "$TEST_TMP/repo"
  repo=$TEST_TMP/repo
  pf_write "$(pf_repo_json "$repo" '{"coordinator":"codex"}')"
  chmod 620 "$(pf_path)"
  pf_fails "group writable" --implementor agy
  pf_err_has "profiles file is group or world writable, refusing it: $(pf_path)"
  chmod 602 "$(pf_path)"
  pf_fails "world writable" --implementor agy
  pf_err_has "profiles file is group or world writable, refusing it: $(pf_path)"
  mkdir -p "$TEST_TMP/elsewhere"
  cp "$(pf_path)" "$TEST_TMP/elsewhere/profiles.json"
  chmod 600 "$TEST_TMP/elsewhere/profiles.json"
  rm "$(pf_path)"
  ln -s "$TEST_TMP/elsewhere/profiles.json" "$(pf_path)"
  pf_fails "symlink" --implementor agy
  pf_err_has "profiles file is a symlink, refusing it: $(pf_path)"
  rm "$TEST_TMP/elsewhere/profiles.json"
  pf_fails "dangling symlink" --coordinator codex --implementor agy
  pf_err_has "profiles file is a symlink, refusing it: $(pf_path)"
  rm "$(pf_path)"
  mkdir "$(pf_path)"
  pf_fails "directory" --coordinator codex --implementor agy
  pf_err_has "profiles file is not a regular file: $(pf_path)"
  printf '%s\n' "$(pf_repo_json "$repo" '{"coordinator":"codex"}')" >"$repo/profiles.json"
  chmod 600 "$repo/profiles.json"
  AI_PROFILES_FILE=$repo/profiles.json
  pf_fails "inside a repo" --implementor agy
  pf_err_has "profiles file is inside a git repository, refusing it: $repo/profiles.json"
  AI_PROFILES_FILE=$repo/.git/profiles.json
  printf '{"schema":1}\n' >"$AI_PROFILES_FILE"
  chmod 600 "$AI_PROFILES_FILE"
  pf_fails "inside a git dir" --coordinator codex --implementor agy
  pf_err_has "profiles file is inside a git repository, refusing it: $AI_PROFILES_FILE"
}

test_profile_no_file_keeps_output() {
  local c base rc=0 no_match="profile: $(pf_path) (no repo entry matches $TEST_TMP)"
  for c in codex agy; do
    unset AI_PROFILES_FILE
    pf_dry --coordinator "$c" --implementor opencode:high,agy -- fix tests
    base=$(cat "$TEST_TMP/out")
    if grep -qE '^(profile|coordinator|implementor|coordinator_model|coordinator_effort|coordinator_mode): ' "$TEST_TMP/out"; then
      fail "$c profile lines without a file: $base"
    fi
    AI_PROFILES_FILE=$TEST_TMP/missing/profiles.json
    export AI_PROFILES_FILE
    pf_dry --coordinator "$c" --implementor opencode:high,agy -- fix tests
    assert_eq "$base" "$(cat "$TEST_TMP/out")" "$c output with a missing file"
    pf_write "$(pf_repo_json /no/such/repo '{"coordinator":"agy"}')"
    pf_dry --coordinator "$c" --implementor opencode:high,agy -- fix tests
    assert_eq 1 "$(grep -cxF "$no_match" "$TEST_TMP/out")" "$c no match line"
    assert_eq "$base" "$(grep -vxF "$no_match" "$TEST_TMP/out")" "$c output with no matching entry"
    rm "$(pf_path)"
    rc=0
    pf_dry --dry-run --json --coordinator "$c" --implementor opencode:high,agy || rc=$?
    assert_eq 0 "$rc" "$c json exit: $(cat "$TEST_TMP/err")"
    jq -e 'has("profile") or has("sources") | not' "$TEST_TMP/out" >/dev/null || fail "$c json keys: $(cat "$TEST_TMP/out")"
  done
}

test_profile_json_shows_sources() {
  local rc=0
  pf_repo_env '{"profiles":{"fast":{"coordinator_effort":"max"}}}'
  cd "$TEST_TMP/repo"
  pf_dry --json --coordinator-model astra || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  jq -e --arg file "$(pf_path)" --arg repo "$TEST_TMP/repo" '
    .profile == {file: $file, repo: $repo, name: null, top: $repo}
    and .sources == {coordinator: "repo profile", implementor: "repo profile", coordinator_model: "flag",
      coordinator_effort: "default", coordinator_mode: "default"}
    and .coordinator == "codex" and .model_alias == "astra" and .chain == ["opencode", "agy"]
    and .schema == 1 and .dry_run == true' "$TEST_TMP/out" >/dev/null || fail "json: $(cat "$TEST_TMP/out")"
  rc=0
  pf_dry --json --profile fast || rc=$?
  assert_eq 0 "$rc" "named exit: $(cat "$TEST_TMP/err")"
  jq -e --arg repo "$TEST_TMP/repo" '
    .profile.repo == $repo and .profile.name == "fast"
    and .sources.coordinator_effort == "named profile" and .effort == "max"' "$TEST_TMP/out" >/dev/null ||
    fail "named json: $(cat "$TEST_TMP/out")"
}

test_profile_launch_notice() {
  local rc=0
  pf_repo_env '{"profiles":{"fast":{"coordinator_effort":"max"}}}'
  mkdir -p "$TEST_TMP/bin"
  mkdir -p "$HOME/.codex"
  cat >"$TEST_TMP/bin/codex" <<'SH'
#!/bin/bash
if [ "${1:-}" = login ]; then echo 'Logged in using ChatGPT'; else echo launched; fi
SH
  chmod +x "$TEST_TMP/bin/codex"
  cd "$TEST_TMP/repo"
  PATH="$TEST_TMP/bin:$PATH" "$REPO/bin/ai" -- >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  assert_eq launched "$(cat "$TEST_TMP/out")" "stub output"
  assert_eq "ai: using profile $TEST_TMP/repo" "$(cat "$TEST_TMP/err")" "notice"
  rc=0
  PATH="$TEST_TMP/bin:$PATH" "$REPO/bin/ai" --profile fast --implementor agy \
    >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "named exit: $(cat "$TEST_TMP/err")"
  assert_eq "ai: using profile fast, $TEST_TMP/repo" "$(cat "$TEST_TMP/err")" "named notice"
  rc=0
  PATH="$TEST_TMP/bin:$PATH" "$REPO/bin/ai" --coordinator codex --implementor agy \
    >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "flags exit: $(cat "$TEST_TMP/err")"
  assert_eq "" "$(cat "$TEST_TMP/err")" "no notice when flags win"
  pf_dry --
  assert_eq "" "$(cat "$TEST_TMP/err")" "no notice in a dry run"
}

test_profile_ignores_values_for_another_coordinator() {
  local rc=0 repo
  make_repo "$TEST_TMP/repo"
  repo=$TEST_TMP/repo
  cd "$repo"
  pf_write "$(pf_repo_json "$repo" '{"coordinator":"agy","implementor":"agy","coordinator_model":"carbon","coordinator_mode":"plan"}' \
    '{"profiles":{"cheap":{"coordinator_effort":"medium"},"deep":{"coordinator":"agy","coordinator_effort":"xhigh"}}}')"
  pf_dry --coordinator codex || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  pf_has "coordinator: codex (flag)"
  pf_has "implementor: agy (repo profile)"
  pf_has "coordinator_model: sol (default)"
  pf_has "coordinator_mode: auto (default)"
  pf_has "coordinator_model: carbon (ignored: profile is for agy)"
  pf_has "coordinator_mode: plan (ignored: profile is for agy)"
  pf_has "env AI_COORDINATOR_MODEL=gpt-6.2-sol"
  pf_dry --json --coordinator codex
  jq -e '.ignored == [
      {key: "coordinator_model", value: "carbon", source: "repo profile", coordinator: "agy"},
      {key: "coordinator_mode", value: "plan", source: "repo profile", coordinator: "agy"}]
    and .sources.coordinator_model == "default" and .model_alias == "sol"' "$TEST_TMP/out" >/dev/null ||
    fail "json: $(cat "$TEST_TMP/out")"
  pf_dry --coordinator agy
  pf_has "coordinator_model: carbon (repo profile)"
  pf_has "coordinator_mode: plan (repo profile)"
  if grep -q 'ignored' "$TEST_TMP/out"; then fail "ignored with the same coordinator: $(cat "$TEST_TMP/out")"; fi
  pf_dry --coordinator codex --profile cheap
  pf_has "coordinator_effort: medium (named profile)"
  pf_dry --coordinator codex --profile deep
  pf_has "coordinator_effort: high (default)"
  pf_has "coordinator_effort: xhigh (ignored: profile is for agy)"
  pf_dry --coordinator codex --coordinator-model astra
  pf_has "coordinator_model: astra (flag)"
  if grep -q 'coordinator_model: carbon (ignored' "$TEST_TMP/out"; then fail "a flag value shows an ignored line: $(cat "$TEST_TMP/out")"; fi
  pf_has "coordinator_mode: plan (ignored: profile is for agy)"
}

test_profile_named_coordinator_overrides_repo_values() {
  local repo
  make_repo "$TEST_TMP/repo"
  repo=$TEST_TMP/repo
  cd "$repo"
  pf_write "$(pf_repo_json "$repo" '{"coordinator":"codex","implementor":"codex","coordinator_model":"astra"}' \
    '{"profiles":{"c":{"coordinator":"agy","coordinator_model":"carbon"}}}')"
  pf_dry --profile c
  pf_has "coordinator: agy (named profile)"
  pf_has "coordinator_model: carbon (named profile)"
  pf_dry --profile c --coordinator codex
  pf_has "coordinator_model: astra (repo profile)"
  pf_has "coordinator_model: carbon (ignored: profile is for agy)"
}

test_profile_symlinked_key_matches() {
  local rc=0 lower
  make_repo "$TEST_TMP/Repo"
  ln -s "$TEST_TMP/Repo" "$TEST_TMP/link"
  pf_write "$(pf_repo_json "$TEST_TMP/link" '{"coordinator":"agy","implementor":"opencode"}')"
  cd "$TEST_TMP/Repo"
  pf_dry -- || rc=$?
  assert_eq 0 "$rc" "symlink exit: $(cat "$TEST_TMP/err")"
  pf_has "profile: $(pf_path) ($TEST_TMP/link)"
  pf_has "coordinator: agy (repo profile)"
  pf_write "$(pf_repo_json "$TEST_TMP/link/" '{"coordinator":"agy","implementor":"opencode"}')"
  pf_dry --
  pf_has "profile: $(pf_path) ($TEST_TMP/link/)"
  lower=$TEST_TMP/repo
  if [ -d "$lower" ]; then
    pf_write "$(pf_repo_json "$lower" '{"coordinator":"codex","implementor":"opencode"}')"
    rc=0
    pf_dry -- || rc=$?
    assert_eq 0 "$rc" "case exit: $(cat "$TEST_TMP/err")"
    pf_has "profile: $(pf_path) ($lower)"
    pf_has "coordinator: codex (repo profile)"
    cd "$lower"
    rc=0
    pf_dry -- || rc=$?
    assert_eq 0 "$rc" "lower-case cwd exit: $(cat "$TEST_TMP/err")"
    pf_has "coordinator: codex (repo profile)"
  fi
}

test_profile_no_repo_entry_line() {
  local rc=0
  make_repo "$TEST_TMP/repo"
  pf_write "$(pf_repo_json "$TEST_TMP/other" '{"coordinator":"agy"}' '{"profiles":{"p":{"implementor":"opencode"}}}')"
  cd "$TEST_TMP/repo"
  pf_dry --coordinator codex --implementor agy || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  pf_has "profile: $(pf_path) (no repo entry matches $TEST_TMP/repo)"
  if grep -q '^coordinator: ' "$TEST_TMP/out"; then fail "source lines without a match: $(cat "$TEST_TMP/out")"; fi
  pf_dry --json --coordinator codex --implementor agy
  jq -e --arg file "$(pf_path)" --arg top "$TEST_TMP/repo" '
    .profile == {file: $file, repo: null, name: null, top: $top} and (has("sources") | not)' "$TEST_TMP/out" >/dev/null ||
    fail "json: $(cat "$TEST_TMP/out")"
  pf_dry --profile p --coordinator codex
  pf_has "profile: $(pf_path) (no repo entry matches $TEST_TMP/repo)"
  pf_has "profile: $(pf_path) (p)"
  pf_has "implementor: opencode (named profile)"
}

test_profile_rejects_unavailable_claude_routes() {
  make_repo "$TEST_TMP/repo"
  cd "$TEST_TMP/repo" || return
  pf_write "$(pf_repo_json "$TEST_TMP/repo" '{"coordinator":"claude","implementor":"codex"}')"
  pf_fails "legacy Claude coordinator profile" --json
  pf_err_has "unknown coordinator: claude"
  pf_write "$(pf_repo_json "$TEST_TMP/repo" '{"coordinator":"codex","implementor":"claude"}')"
  pf_fails "legacy bare Claude profile" --json
  pf_err_has "unknown implementor: claude"
  pf_write "$(pf_repo_json "$TEST_TMP/repo" '{"coordinator":"codex","implementor":"claude@old"}')"
  pf_fails "legacy named Claude profile" --json
  pf_err_has "invalid route target"
}
