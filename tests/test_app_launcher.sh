#!/bin/bash

app_env() {
  APP_REPO="$TEST_TMP/repo"
  APP_STUBS="$TEST_TMP/stubs"
  mkdir -p "$APP_REPO/bin" "$APP_REPO/app/server" "$APP_REPO/app/web" "$APP_REPO/app/shared" "$APP_STUBS"
  cp "$REPO/bin/ai-orchestrator" "$APP_REPO/bin/ai-orchestrator"
  chmod +x "$APP_REPO/bin/ai-orchestrator"
  touch -t 202501010000 "$APP_REPO/app/server/index.ts" "$APP_REPO/app/web/main.tsx" "$APP_REPO/app/shared/types.ts"
  cat >"$APP_STUBS/npm" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >>"$TEST_TMP/npm.log"
case $* in
  *' run build')
    mkdir -p "$2/dist/server"
    touch "$2/dist/server/serve.js"
    exit "${STUB_BUILD_RC:-0}"
    ;;
  *' run --silent serve')
    case ${STUB_SERVE:-url} in
      url) echo 'ai-orchestrator: http://127.0.0.1:4321/'; echo 'serving' ;;
      other) echo 'Error: port 4321 is in use'; exec sleep 10 ;;
      silent) exit 3 ;;
      hang) exec sleep 10 ;;
    esac
    ;;
esac
SH
  printf '#!/bin/bash\nprintf "%%s\\n" "$*" >>"$TEST_TMP/open.log"\n' >"$APP_STUBS/open"
  chmod +x "$APP_STUBS/npm" "$APP_STUBS/open"
}

app_dist() {
  mkdir -p "$APP_REPO/app/dist/server"
  touch -t "$1" "$APP_REPO/app/dist/server/serve.js"
}

app_browser() {
  PATH="$APP_STUBS:$PATH" "$APP_REPO/bin/ai-orchestrator" --browser >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

test_app_browser_builds_when_dist_is_missing() {
  local rc=0
  app_env
  app_browser || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  assert_eq "--prefix $APP_REPO/app run build
--prefix $APP_REPO/app run --silent serve" "$(cat "$TEST_TMP/npm.log")" "npm calls"
  grep -qF 'building the app (dist is missing or older than the source)' "$TEST_TMP/err" || fail "build note: $(cat "$TEST_TMP/err")"
  assert_eq "http://127.0.0.1:4321/" "$(cat "$TEST_TMP/open.log")" "opened url"
  assert_eq "ai-orchestrator: http://127.0.0.1:4321/
serving" "$(cat "$TEST_TMP/out")" "server output"
}

test_app_browser_skips_a_fresh_build() {
  local rc=0
  app_env
  app_dist 202601010000
  app_browser || rc=$?
  assert_eq 0 "$rc" "exit: $(cat "$TEST_TMP/err")"
  assert_eq "--prefix $APP_REPO/app run --silent serve" "$(cat "$TEST_TMP/npm.log")" "npm calls"
  assert_eq "" "$(cat "$TEST_TMP/err")" "stderr"
}

test_app_browser_rebuilds_a_stale_build() {
  local dir rc
  app_env
  for dir in server web shared; do
    rm -f "$TEST_TMP/npm.log"
    app_dist 202601010000
    touch -t 202602010000 "$APP_REPO/app/$dir/new-file.ts"
    rc=0
    app_browser || rc=$?
    assert_eq 0 "$rc" "$dir exit: $(cat "$TEST_TMP/err")"
    assert_eq "--prefix $APP_REPO/app run build" "$(head -n 1 "$TEST_TMP/npm.log")" "$dir build"
    rm "$APP_REPO/app/$dir/new-file.ts"
  done
}

test_app_browser_build_failure_stops() {
  local rc=0
  app_env
  STUB_BUILD_RC=1 app_browser || rc=$?
  assert_eq 1 "$rc" "exit"
  grep -qF 'ai-orchestrator: build failed' "$TEST_TMP/err" || fail "message: $(cat "$TEST_TMP/err")"
  assert_eq "--prefix $APP_REPO/app run build" "$(cat "$TEST_TMP/npm.log")" "no serve after a failed build"
}

test_app_browser_first_line_not_url() {
  local rc=0
  app_env
  app_dist 202601010000
  STUB_SERVE=other app_browser || rc=$?
  assert_eq 1 "$rc" "exit"
  assert_eq "Error: port 4321 is in use" "$(cat "$TEST_TMP/out")" "server line shown"
  grep -qF 'the first server line is not its URL, so no browser was opened' "$TEST_TMP/err" || fail "note: $(cat "$TEST_TMP/err")"
  assert_no_file "$TEST_TMP/open.log"
}

test_app_browser_server_stops_without_url() {
  local rc=0
  app_env
  app_dist 202601010000
  STUB_SERVE=silent app_browser || rc=$?
  assert_eq 1 "$rc" "exit"
  grep -qF 'the server stopped before it printed its URL' "$TEST_TMP/err" || fail "note: $(cat "$TEST_TMP/err")"
  assert_no_file "$TEST_TMP/open.log"
}

test_app_browser_url_timeout() {
  local rc=0 start
  app_env
  app_dist 202601010000
  sed 's/^URL_WAIT=30$/URL_WAIT=1/' "$REPO/bin/ai-orchestrator" >"$APP_REPO/bin/ai-orchestrator"
  grep -qx 'URL_WAIT=1' "$APP_REPO/bin/ai-orchestrator" || fail "wait setting not found"
  start=$(date +%s)
  STUB_SERVE=hang app_browser || rc=$?
  assert_eq 1 "$rc" "exit"
  grep -qF 'the server printed no URL within 1 s, so no browser was opened' "$TEST_TMP/err" || fail "note: $(cat "$TEST_TMP/err")"
  [ $(( $(date +%s) - start )) -lt 8 ] || fail "did not stop the hung server in time"
  assert_no_file "$TEST_TMP/open.log"
}

test_app_opens_any_mac_release_bundle() {
  local rc=0 bundle
  app_env
  bundle="$APP_REPO/app/release/mac-universal/ai-orchestrator.app"
  mkdir -p "$bundle"
  PATH="$APP_STUBS:$PATH" "$APP_REPO/bin/ai-orchestrator" || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq "-a $bundle" "$(cat "$TEST_TMP/open.log")" "opened bundle"
  assert_no_file "$TEST_TMP/npm.log"
}
