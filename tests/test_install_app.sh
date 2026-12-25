#!/bin/bash

make_fake_bundle() {
  local dir="$1" version="$2"
  mkdir -p "$dir/Contents/MacOS" "$dir/Contents/Resources"
  printf '<plist><string>%s</string></plist>\n' "$version" >"$dir/Contents/Info.plist"
  printf '#!/bin/sh\necho %s\n' "$version" >"$dir/Contents/MacOS/ai-orchestrator"
  chmod +x "$dir/Contents/MacOS/ai-orchestrator"
}

make_tool_stub() {
  local path="$1" log="$2" code="${3:-0}"
  cat <<EOF >"$path"
#!/bin/bash
printf '%s\n' "\$*" >>"$log"
exit $code
EOF
  chmod +x "$path"
}

assert_no_tmp_bundles() {
  local leftover
  leftover=$(find "$HOME/Applications" -maxdepth 1 -name '.ai-orchestrator.app.tmp-*')
  assert_eq "" "$leftover" "leftover temp bundle"
}

test_install_app_first_install() {
  local rc=0 src="$TEST_TMP/src/ai-orchestrator.app" dest="$HOME/Applications/ai-orchestrator.app"
  local ls_stub="$TEST_TMP/lsregister" md_stub="$TEST_TMP/mdimport"
  local ls_log="$TEST_TMP/ls.log" md_log="$TEST_TMP/md.log"
  make_fake_bundle "$src" "1.0.0"
  make_tool_stub "$ls_stub" "$ls_log" 0
  make_tool_stub "$md_stub" "$md_log" 0

  AIO_LSREGISTER="$ls_stub" AIO_MDIMPORT="$md_stub" \
    bash "$REPO/app/scripts/install-app.sh" "$src" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "install-app exit"
  assert_eq "" "$(cat "$TEST_TMP/out")" "no stdout notes when tools succeed"
  assert_eq "" "$(cat "$TEST_TMP/err")" "no stderr"
  [ -d "$dest" ] || fail "installed bundle missing"
  [ ! -L "$dest" ] || fail "installed bundle must be a copy, not a symlink"
  assert_file "$dest/Contents/Info.plist"
  cmp -s "$src/Contents/Info.plist" "$dest/Contents/Info.plist" || fail "Info.plist differs"
  cmp -s "$src/Contents/MacOS/ai-orchestrator" "$dest/Contents/MacOS/ai-orchestrator" || fail "executable differs"
  assert_no_tmp_bundles
  assert_eq "-f $dest" "$(cat "$ls_log")" "lsregister args"
  assert_eq "$dest" "$(cat "$md_log")" "mdimport args"
}

test_install_app_replaces_existing_bundle() {
  local rc=0 src1="$TEST_TMP/v1/ai-orchestrator.app" src2="$TEST_TMP/v2/ai-orchestrator.app"
  local dest="$HOME/Applications/ai-orchestrator.app"
  local ls_stub="$TEST_TMP/lsregister" md_stub="$TEST_TMP/mdimport"
  make_fake_bundle "$src1" "1.0.0"
  printf 'old\n' >"$src1/Contents/Resources/old.txt"
  make_fake_bundle "$src2" "2.0.0"
  printf 'new\n' >"$src2/Contents/Resources/new.txt"
  make_tool_stub "$ls_stub" "$TEST_TMP/ls.log" 0
  make_tool_stub "$md_stub" "$TEST_TMP/md.log" 0

  AIO_LSREGISTER="$ls_stub" AIO_MDIMPORT="$md_stub" \
    bash "$REPO/app/scripts/install-app.sh" "$src1"
  assert_file "$dest/Contents/Resources/old.txt"

  AIO_LSREGISTER="$ls_stub" AIO_MDIMPORT="$md_stub" \
    bash "$REPO/app/scripts/install-app.sh" "$src2" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "replace exit"
  assert_eq "" "$(cat "$TEST_TMP/err")" "no stderr on replace"
  [ -d "$dest" ] && [ ! -L "$dest" ] || fail "replaced bundle is not a real directory"
  assert_file "$dest/Contents/Resources/new.txt"
  assert_no_file "$dest/Contents/Resources/old.txt"
  cmp -s "$src2/Contents/Info.plist" "$dest/Contents/Info.plist" || fail "Info.plist not updated"
  assert_no_tmp_bundles
}

test_install_app_missing_and_failing_tools() {
  local rc=0 src="$TEST_TMP/src/ai-orchestrator.app" dest="$HOME/Applications/ai-orchestrator.app"
  local ls_fail="$TEST_TMP/ls-fail" md_fail="$TEST_TMP/md-fail" out
  make_fake_bundle "$src" "1.0.0"

  AIO_LSREGISTER="$TEST_TMP/missing-lsregister" AIO_MDIMPORT="$TEST_TMP/missing-mdimport" \
    bash "$REPO/app/scripts/install-app.sh" "$src" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "missing tools exit"
  assert_eq "" "$(cat "$TEST_TMP/err")" "missing tools stderr"
  out=$(cat "$TEST_TMP/out")
  grep -qF "lsregister" <<<"$out" || fail "missing lsregister note not printed: $out"
  grep -qF "mdimport" <<<"$out" || fail "missing mdimport note not printed: $out"
  assert_file "$dest/Contents/Info.plist"
  assert_no_tmp_bundles

  make_tool_stub "$ls_fail" "$TEST_TMP/ls.log" 1
  make_tool_stub "$md_fail" "$TEST_TMP/md.log" 1
  rc=0
  AIO_LSREGISTER="$ls_fail" AIO_MDIMPORT="$md_fail" \
    bash "$REPO/app/scripts/install-app.sh" "$src" >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" || rc=$?
  assert_eq 0 "$rc" "failing tools exit"
  assert_eq "" "$(cat "$TEST_TMP/err2")" "failing tools stderr"
  out=$(cat "$TEST_TMP/out2")
  grep -qF "lsregister" <<<"$out" || fail "failing lsregister note not printed: $out"
  grep -qF "mdimport" <<<"$out" || fail "failing mdimport note not printed: $out"
  assert_no_tmp_bundles
}

test_install_app_missing_source_preserves_existing() {
  local rc=0 src="$TEST_TMP/src/ai-orchestrator.app" dest="$HOME/Applications/ai-orchestrator.app"
  local ls_stub="$TEST_TMP/lsregister" md_stub="$TEST_TMP/mdimport"
  make_fake_bundle "$src" "1.0.0"
  make_tool_stub "$ls_stub" "$TEST_TMP/ls.log" 0
  make_tool_stub "$md_stub" "$TEST_TMP/md.log" 0

  AIO_LSREGISTER="$ls_stub" AIO_MDIMPORT="$md_stub" \
    bash "$REPO/app/scripts/install-app.sh" "$src"

  AIO_LSREGISTER="$ls_stub" AIO_MDIMPORT="$md_stub" \
    bash "$REPO/app/scripts/install-app.sh" "$TEST_TMP/does-not-exist.app" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 1 "$rc" "missing source exit"
  cmp -s "$src/Contents/Info.plist" "$dest/Contents/Info.plist" || fail "existing bundle changed"
  assert_no_tmp_bundles
}

test_install_app_atomic_failure_preserves_existing() {
  local rc=0 src="$TEST_TMP/v2/ai-orchestrator.app" dest="$HOME/Applications/ai-orchestrator.app"
  local stub_bin="$TEST_TMP/stub-bin" register_log="$TEST_TMP/register.log"
  make_fake_bundle "$dest" "1.0.0"
  make_fake_bundle "$src" "2.0.0"
  mkdir "$stub_bin"
  cat >"$stub_bin/python3" <<'EOF'
#!/bin/bash
set -eu
[[ $("$4/Contents/MacOS/ai-orchestrator") == '2.0.0' ]]
[[ $("$5/Contents/MacOS/ai-orchestrator") == '1.0.0' ]]
echo 'simulated atomic placement failure' >&2
exit 31
EOF
  chmod +x "$stub_bin/python3"
  make_tool_stub "$stub_bin/register" "$register_log"

  PATH="$stub_bin:$PATH" AIO_LSREGISTER="$stub_bin/register" AIO_MDIMPORT="$stub_bin/register" \
    bash "$REPO/app/scripts/install-app.sh" "$src" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 31 "$rc" "replacement failure exit"
  grep -qxF 'simulated atomic placement failure' "$TEST_TMP/err" || fail 'missing replacement failure'
  assert_eq '1.0.0' "$("$dest/Contents/MacOS/ai-orchestrator")" "original bundle still runs"
  assert_no_file "$register_log"
  assert_no_tmp_bundles
}

test_install_app_incomplete_bundle_preserves_existing() {
  local rc=0 src="$TEST_TMP/v2/ai-orchestrator.app" dest="$HOME/Applications/ai-orchestrator.app"
  make_fake_bundle "$dest" "1.0.0"
  make_fake_bundle "$src" "2.0.0"
  chmod -x "$src/Contents/MacOS/ai-orchestrator"

  AIO_LSREGISTER='' AIO_MDIMPORT='' \
    bash "$REPO/app/scripts/install-app.sh" "$src" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 1 "$rc" "incomplete bundle exit"
  grep -qxF "install-app: incomplete bundle: $src" "$TEST_TMP/err" || fail 'missing incomplete bundle error'
  assert_eq '1.0.0' "$("$dest/Contents/MacOS/ai-orchestrator")" "original bundle still runs"
  assert_no_tmp_bundles
}

test_bin_ai_orchestrator_prefers_installed_app() {
  local rc=0 fake_repo="$TEST_TMP/repo" stub_bin="$TEST_TMP/stub-bin"
  local open_log="$TEST_TMP/open.log" npm_log="$TEST_TMP/npm.log"
  local installed="$HOME/Applications/ai-orchestrator.app"
  local repo_bundle="$fake_repo/app/release/mac-arm64/ai-orchestrator.app"
  mkdir -p "$fake_repo/bin" "$stub_bin"
  cp "$REPO/bin/ai-orchestrator" "$fake_repo/bin/ai-orchestrator"
  chmod +x "$fake_repo/bin/ai-orchestrator"
  make_tool_stub "$stub_bin/open" "$open_log" 0
  make_tool_stub "$stub_bin/npm" "$npm_log" 0

  mkdir -p "$installed" "$repo_bundle"
  PATH="$stub_bin:$PATH" "$fake_repo/bin/ai-orchestrator" || rc=$?
  assert_eq 0 "$rc" "installed app exit"
  assert_eq "-a $installed" "$(cat "$open_log")" "prefers installed app"
  assert_no_file "$npm_log"

  rm -rf "$installed" "$open_log"
  PATH="$stub_bin:$PATH" "$fake_repo/bin/ai-orchestrator" || rc=$?
  assert_eq 0 "$rc" "repo bundle exit"
  assert_eq "-a $repo_bundle" "$(cat "$open_log")" "falls back to repo bundle"
  assert_no_file "$npm_log"

  rm -rf "$repo_bundle" "$open_log"
  PATH="$stub_bin:$PATH" "$fake_repo/bin/ai-orchestrator" || rc=$?
  assert_eq 0 "$rc" "dev start exit"
  assert_no_file "$open_log"
  assert_eq "--prefix $fake_repo/app run start" "$(cat "$npm_log")" "falls back to dev start"
}

test_install_app_keeps_default_build() {
  local rc=0 fake_repo="$TEST_TMP/repo" dest="$HOME/Applications/ai-orchestrator.app"
  local build="$TEST_TMP/repo/app/release/mac-arm64/ai-orchestrator.app"
  local ls_stub="$TEST_TMP/lsregister" md_stub="$TEST_TMP/mdimport" ls_log="$TEST_TMP/ls.log"
  mkdir -p "$fake_repo/app/scripts"
  cp "$REPO/app/scripts/install-app.sh" "$fake_repo/app/scripts/install-app.sh"
  make_fake_bundle "$build" "3.0.0"
  make_tool_stub "$ls_stub" "$ls_log" 0
  make_tool_stub "$md_stub" "$TEST_TMP/md.log" 0

  AIO_LSREGISTER="$ls_stub" AIO_MDIMPORT="$md_stub" \
    bash "$fake_repo/app/scripts/install-app.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "install-app exit"
  assert_file "$dest/Contents/Info.plist"
  assert_file "$build/Contents/Info.plist"
  assert_eq "-f $dest
-u $build" "$(cat "$ls_log")" "lsregister registers the install and unregisters the build copy"
}

copy_install_script() {
  mkdir -p "$1/app/scripts"
  cp "$REPO/app/scripts/install-app.sh" "$1/app/scripts/install-app.sh"
}

test_install_app_finds_intel_build() {
  local rc=0 fake_repo="$TEST_TMP/repo" dest="$HOME/Applications/ai-orchestrator.app"
  local build="$TEST_TMP/repo/app/release/mac/ai-orchestrator.app"
  local ls_stub="$TEST_TMP/lsregister" md_stub="$TEST_TMP/mdimport" ls_log="$TEST_TMP/ls.log"
  copy_install_script "$fake_repo"
  make_fake_bundle "$build" "3.0.0"
  make_tool_stub "$ls_stub" "$ls_log" 0
  make_tool_stub "$md_stub" "$TEST_TMP/md.log" 0

  AIO_LSREGISTER="$ls_stub" AIO_MDIMPORT="$md_stub" \
    bash "$fake_repo/app/scripts/install-app.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "install-app exit"
  assert_eq "" "$(cat "$TEST_TMP/err")" "no stderr"
  assert_eq '3.0.0' "$("$dest/Contents/MacOS/ai-orchestrator")" "installs the Intel build"
  assert_eq "-f $dest
-u $build" "$(cat "$ls_log")" "lsregister registers the install and unregisters the build copy"
}

test_install_app_without_build_fails() {
  local rc=0 fake_repo="$TEST_TMP/repo"
  copy_install_script "$fake_repo"

  AIO_LSREGISTER='' AIO_MDIMPORT='' \
    bash "$fake_repo/app/scripts/install-app.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 1 "$rc" "no build exit"
  assert_eq "install-app: bundle not found: $fake_repo/app/release/mac*/ai-orchestrator.app" "$(cat "$TEST_TMP/err")" "no build error"
  assert_no_file "$HOME/Applications/ai-orchestrator.app"
}

test_install_app_refuses_several_builds() {
  local rc=0 fake_repo="$TEST_TMP/repo" dest="$HOME/Applications/ai-orchestrator.app"
  local arm="$TEST_TMP/repo/app/release/mac-arm64/ai-orchestrator.app"
  local intel="$TEST_TMP/repo/app/release/mac/ai-orchestrator.app"
  copy_install_script "$fake_repo"
  make_fake_bundle "$dest" "1.0.0"
  make_fake_bundle "$arm" "2.0.0"
  make_fake_bundle "$intel" "3.0.0"

  AIO_LSREGISTER='' AIO_MDIMPORT='' \
    bash "$fake_repo/app/scripts/install-app.sh" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 1 "$rc" "several builds exit"
  assert_eq "install-app: more than one bundle found; pass the one to install as an argument:" "$(head -n 1 "$TEST_TMP/err")" "several builds error"
  assert_eq 3 "$(wc -l <"$TEST_TMP/err" | tr -d ' ')" "several builds error lines"
  grep -qxF "  $arm" "$TEST_TMP/err" || fail "arm64 build not listed"
  grep -qxF "  $intel" "$TEST_TMP/err" || fail "Intel build not listed"
  assert_eq '1.0.0' "$("$dest/Contents/MacOS/ai-orchestrator")" "original bundle still runs"
  assert_no_tmp_bundles
}

test_install_app_explicit_build_with_several_builds() {
  local rc=0 fake_repo="$TEST_TMP/repo" dest="$HOME/Applications/ai-orchestrator.app"
  local arm="$TEST_TMP/repo/app/release/mac-arm64/ai-orchestrator.app"
  local intel="$TEST_TMP/repo/app/release/mac/ai-orchestrator.app"
  local ls_stub="$TEST_TMP/lsregister" md_stub="$TEST_TMP/mdimport" ls_log="$TEST_TMP/ls.log"
  copy_install_script "$fake_repo"
  make_fake_bundle "$arm" "2.0.0"
  make_fake_bundle "$intel" "3.0.0"
  make_tool_stub "$ls_stub" "$ls_log" 0
  make_tool_stub "$md_stub" "$TEST_TMP/md.log" 0

  AIO_LSREGISTER="$ls_stub" AIO_MDIMPORT="$md_stub" \
    bash "$fake_repo/app/scripts/install-app.sh" "$arm" >"$TEST_TMP/out" 2>"$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "explicit build exit"
  assert_eq "" "$(cat "$TEST_TMP/err")" "no stderr"
  assert_eq '2.0.0' "$("$dest/Contents/MacOS/ai-orchestrator")" "installs the named build"
  assert_eq "-f $dest
-u $arm" "$(cat "$ls_log")" "lsregister unregisters the named build copy"
}
