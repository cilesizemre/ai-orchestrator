#!/bin/bash

CODEX_POLICY_PY="$REPO/tests/codex/test_implementer.py"

codex_policy_python() {
  IMPL_HOME=$REPO
  . "$IMPL_HOME/lib/core-lib.sh"
  git_trusted_env
  env "${GIT_TRUSTED_ENV[@]}" PYTHONPYCACHEPREFIX="$TEST_TMP/pycache" python3 "$@"
}

codex_policy_cases() {
  awk '/^class [A-Za-z_][A-Za-z0-9_]*\(/ { c = $2; sub(/\(.*/, "", c) }
    /^    def test_[A-Za-z0-9_]*\(/ { n = $2; sub(/\(.*/, "", n); print c "." n }' "$CODEX_POLICY_PY"
}

codex_policy_case() {
  local out reason
  out=$(codex_policy_python "$CODEX_POLICY_PY" -v "$1" 2>&1) || {
    printf '%s\n' "$out" >&2
    reason=$(grep -E '^[A-Za-z.]*(Error|Exception)' <<<"$out" | tail -n 1)
    fail "$1: ${reason:-failed}"
  }
  grep -qE '^Ran 1 test in ' <<<"$out" || fail "$1: did not run: $(tail -n 1 <<<"$out")"
  grep -qx 'OK' <<<"$out" || fail "$1: not OK: $(tail -n 1 <<<"$out")"
}

test_codex_policy_runs_every_case() {
  local expected loaded
  expected=$(codex_policy_cases | sort -u | wc -l | tr -d ' ')
  [ "$expected" -gt 0 ] || fail "no test cases found in $CODEX_POLICY_PY"
  loaded=$(codex_policy_python - "$CODEX_POLICY_PY" <<'EOF'
import importlib.util
import sys
import unittest

spec = importlib.util.spec_from_file_location('codex_policy_tests', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
print(unittest.defaultTestLoader.loadTestsFromModule(module).countTestCases())
EOF
  )
  assert_eq "$expected" "$loaded" "python test count"
}

while IFS= read -r codex_case; do
  eval "test_codex_policy_${codex_case#*.test_}() { codex_policy_case $codex_case; }"
done < <(codex_policy_cases)
unset codex_case
