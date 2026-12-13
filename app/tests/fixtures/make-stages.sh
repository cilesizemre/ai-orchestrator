#!/usr/bin/env bash
set -euo pipefail
unset CDPATH

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
REPO_ROOT=$(cd "$SCRIPT_DIR/../../.." && pwd -P)
FIXTURES_DIR="$REPO_ROOT/app/tests/fixtures/stages"
IMPL="$REPO_ROOT/bin/impl"

RAW_WORK=$(mktemp -d "${TMPDIR:-/tmp}/make-stages.XXXXXX")
WORK=$(cd "$RAW_WORK" && pwd -P)
trap 'rm -rf "$WORK"' EXIT

HOME="$WORK/home"
TEST_TMP="$WORK/tmp"
IMPL_ADAPTER_DIR="$WORK/adapters"
STATE="$HOME/.local/state/ai-impl"
export HOME TEST_TMP IMPL_ADAPTER_DIR

mkdir -p "$HOME/.config/deepseek-impl" "$TEST_TMP" "$IMPL_ADAPTER_DIR"
cp "$REPO_ROOT/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/stub.sh"
cp "$REPO_ROOT/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/stub1.sh"
cp "$REPO_ROOT/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/stub2.sh"
printf '%s\n' "$WORK" >"$HOME/.config/deepseek-impl/roots"

make_repo() {
  local dir=$1
  mkdir -p "$dir"
  git -C "$dir" -c init.defaultBranch=main init -q
  printf 'init\n' >"$dir/README"
  printf 'legacy\n' >"$dir/old.txt"
  git -C "$dir" add README old.txt
  git -C "$dir" -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false \
    commit -q -m init
}

rewrite_paths() {
  local dir=$1 repo_path=$2 file tmp
  while IFS= read -r -d '' file; do
    if grep -Iq . "$file" 2>/dev/null; then
      tmp="${file}.rewrite"
      sed "s|${repo_path}|/tmp/fixture-repo|g" "$file" >"$tmp"
      mv "$tmp" "$file"
    fi
  done < <(find "$dir" -type f -print0)
}

only_stage() {
  local dirs=() d
  for d in "$STATE"/*; do
    [ -d "$d" ] || continue
    dirs+=("$d")
  done
  if [ "${#dirs[@]}" -ne 1 ]; then
    printf 'expected one stage dir, found %s\n' "${#dirs[@]}" >&2
    exit 1
  fi
  printf '%s\n' "${dirs[0]}"
}

collect_stage() {
  local name=$1 repo_path=$2 sdir dest
  sdir=$(only_stage)
  dest="$WORK/out/$name"
  mkdir -p "$WORK/out"
  cp -R "$sdir" "$dest"
  rewrite_paths "$dest" "$repo_path"
  rm -rf "$STATE"
}

mkdir -p "$WORK/out"

make_repo "$WORK/repo-ok"
printf '# Add greeting helper\n\nImplement a greeting helper.\n' >"$WORK/prompt-ok.md"
AI_IMPL_CHAIN=stub \
  STUB_MODEL=opencode-go/glm-5.3 \
  STUB_WRITES='README=updated;src/greet.ts=export const greet = () => "hi";' \
  STUB_RUN='rm -f old.txt' \
  STUB_NOTES='est_go_usage_usd (session so far, Go list prices): 0.04' \
  "$IMPL" run "$WORK/prompt-ok.md" --repo "$WORK/repo-ok" --pick stub:mid:high >"$TEST_TMP/out-ok" 2>"$TEST_TMP/err-ok"
collect_stage ok "$WORK/repo-ok"

make_repo "$WORK/repo-quota"
printf '# Implement retry logic\n\nAdd retry with backoff.\n' >"$WORK/prompt-quota.md"
AI_IMPL_CHAIN=stub1,stub2 \
  STUB_STUB1_OUTCOME=quota \
  STUB_STUB1_WRITES='partial.txt=wip' \
  STUB_STUB1_SESSION=ses-q1 \
  STUB_STUB2_OUTCOME=ok \
  STUB_STUB2_WRITES='src/retry.ts=export const retry = 3;' \
  STUB_STUB2_SESSION=ses-q2 \
  STUB_STUB2_NOTES='tokens: in 12000, out 850' \
  "$IMPL" run "$WORK/prompt-quota.md" --repo "$WORK/repo-quota" --pick stub1:mid:high --pick stub2:neon:high >"$TEST_TMP/out-quota" 2>"$TEST_TMP/err-quota"
collect_stage quota-then-ok "$WORK/repo-quota"

make_repo "$WORK/repo-clamped"
printf '# Refactor parser\n\nSimplify token scanning.\n' >"$WORK/prompt-clamped.md"
AI_IMPL_CHAIN=stub \
  AI_IMPL_LIMITS=stub:medium \
  STUB_WRITES='src/parser.ts=export const parse = () => [];' \
  "$IMPL" run "$WORK/prompt-clamped.md" --repo "$WORK/repo-clamped" --pick stub:x:max >"$TEST_TMP/out-clamped" 2>"$TEST_TMP/err-clamped"
collect_stage clamped "$WORK/repo-clamped"

make_repo "$WORK/repo-failed"
printf '# Fix build script\n\nRepair failing build.\n' >"$WORK/prompt-failed.md"
rc=0
AI_IMPL_CHAIN=stub \
  STUB_OUTCOME=failed \
  STUB_WRITES='src/broken.ts=broken' \
  "$IMPL" run "$WORK/prompt-failed.md" --repo "$WORK/repo-failed" --pick stub:x:high >"$TEST_TMP/out-failed" 2>"$TEST_TMP/err-failed" || rc=$?
if [ "$rc" -ne 5 ]; then
  printf 'expected failed stage exit 5, got %s\n' "$rc" >&2
  exit 1
fi
collect_stage failed "$WORK/repo-failed"

make_repo "$WORK/repo-skipped"
printf '# Update docs\n\nRefresh documentation.\n' >"$WORK/prompt-skipped.md"
AI_IMPL_CHAIN=stub \
  STUB_WRITES='README=round1' \
  "$IMPL" run "$WORK/prompt-skipped.md" --repo "$WORK/repo-skipped" --pick stub:x:low >"$TEST_TMP/out-skip1" 2>"$TEST_TMP/err-skip1"
skip_sdir=$(only_stage)
skip_sid=${skip_sdir##*/}
printf 'Add examples section.\n' >"$WORK/feedback-skipped.md"
rc=0
AI_IMPL_CHAIN=stub,stub1,stub2 \
  STUB_STUB1_PRECHECK=9 \
  STUB_STUB2_PRECHECK=9 \
  "$IMPL" resume "$skip_sid" "$WORK/feedback-skipped.md" --pick stub1:m1:high --pick stub2:m2:low >"$TEST_TMP/out-skip2" 2>"$TEST_TMP/err-skip2" || rc=$?
if [ "$rc" -ne 9 ]; then
  printf 'expected skipped resume exit 9, got %s\n' "$rc" >&2
  exit 1
fi
collect_stage skipped "$WORK/repo-skipped"

rm -rf "$FIXTURES_DIR"
mv "$WORK/out" "$FIXTURES_DIR"
