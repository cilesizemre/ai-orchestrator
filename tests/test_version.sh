#!/bin/bash

test_version_matches_package_json() {
  local pkg_ver file_ver
  pkg_ver=$(jq -r .version "$REPO/app/package.json")
  file_ver=$(cat "$REPO/VERSION")
  assert_eq "$pkg_ver" "$file_ver" "VERSION matches app/package.json"
}

test_version_flags_in_git_and_plain_copy() {
  local ver commit prog out rc plain="$TEST_TMP/plain"
  ver=$(cat "$REPO/VERSION")
  commit=$(git -C "$REPO" rev-parse --short HEAD)

  for prog in ai impl ai-orchestrator; do
    rc=0
    out=$("$REPO/bin/$prog" --version 2>"$TEST_TMP/err") || rc=$?
    assert_eq 0 "$rc" "$prog --version exit: $(cat "$TEST_TMP/err")"
    assert_eq "$prog $ver ($commit)" "$out" "$prog --version output"
  done

  out=$("$REPO/bin/impl" capabilities --json)
  jq -e --arg v "$ver" --arg c "$commit" \
    '.schema == 1 and .implementerRoutes == 1 and .version == $v and .commit == $c' <<< "$out" >/dev/null ||
    fail "capabilities in git checkout: $out"

  mkdir -p "$plain"
  cp -R "$REPO/bin" "$REPO/lib" "$REPO/VERSION" "$plain/"

  for prog in ai impl ai-orchestrator; do
    rc=0
    out=$("$plain/bin/$prog" --version 2>"$TEST_TMP/err") || rc=$?
    assert_eq 0 "$rc" "$prog --version plain exit: $(cat "$TEST_TMP/err")"
    assert_eq "$prog $ver" "$out" "$prog --version plain output"
  done

  out=$("$plain/bin/impl" capabilities --json)
  jq -e --arg v "$ver" \
    '.schema == 1 and .implementerRoutes == 1 and .version == $v and .commit == null' <<< "$out" >/dev/null ||
    fail "capabilities in plain copy: $out"

  rc=0
  "$REPO/bin/ai" --version --dry-run >/dev/null 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "ai --version rejects extra args"
  rc=0
  "$REPO/bin/impl" --version extra >/dev/null 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "impl --version rejects extra args"
  rc=0
  "$REPO/bin/ai-orchestrator" --browser --version >/dev/null 2>"$TEST_TMP/err" || rc=$?
  assert_eq 2 "$rc" "ai-orchestrator --version rejects --browser"
}
