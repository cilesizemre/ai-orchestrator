#!/bin/bash

pr_load() {
  # shellcheck source=/dev/null
  . "$REPO/lib/project-rules.sh" || fail "cannot load lib/project-rules.sh"
  declare -F project_rules_file >/dev/null || fail "project_rules_file is not defined"
  PR_REPO="$TEST_TMP/repo"
  mkdir -p "$PR_REPO"
}

pr_build() {
  project_rules_file "$PR_REPO" "$TEST_TMP/project-rules.md" || fail "project_rules_file failed"
  PR_OUT=$(cat "$TEST_TMP/project-rules.md")
}

pr_count() { grep -cxF -- "$1" <<<"$PR_OUT" || true; }

test_project_rules_order_and_headings() {
  pr_load
  printf 'gemini rule\n' >"$PR_REPO/GEMINI.md"
  printf 'claude rule\n' >"$PR_REPO/CLAUDE.md"
  printf 'agents rule' >"$PR_REPO/AGENTS.md"
  pr_build
  assert_eq "# Project instructions

## CLAUDE.md

claude rule

## AGENTS.md

agents rule

## GEMINI.md

gemini rule" "$PR_OUT" "rules"
}

test_project_rules_none() {
  pr_load
  pr_build
  assert_file "$TEST_TMP/project-rules.md"
  assert_eq "" "$PR_OUT" "no files"
}

test_project_rules_import() {
  pr_load
  mkdir -p "$PR_REPO/.example/ai"
  printf 'intro\n@.example/ai/AGENTS.md\noutro\n' >"$PR_REPO/CLAUDE.md"
  printf 'App ID is com.example.demo.\n' >"$PR_REPO/.example/ai/AGENTS.md"
  pr_build
  grep -qF "intro
App ID is com.example.demo.
outro" "$TEST_TMP/project-rules.md" || fail "import not inlined: $PR_OUT"
  if grep -q '^@' <<<"$PR_OUT"; then fail "import line left: $PR_OUT"; fi
}

test_project_rules_nested_import() {
  pr_load
  mkdir -p "$PR_REPO/docs/b"
  printf '@docs/a.md\n' >"$PR_REPO/CLAUDE.md"
  printf 'level one\n@b/c.md\n' >"$PR_REPO/docs/a.md"
  printf 'level two\n@../../d.md\n' >"$PR_REPO/docs/b/c.md"
  printf 'level three\n@e.md\n' >"$PR_REPO/d.md"
  printf 'level four\n' >"$PR_REPO/e.md"
  pr_build
  assert_eq 1 "$(pr_count 'level one')" "depth 1"
  assert_eq 1 "$(pr_count 'level two')" "depth 2"
  assert_eq 1 "$(pr_count 'level three')" "depth 3"
  assert_eq 0 "$(pr_count 'level four')" "depth 4"
  assert_eq 1 "$(pr_count '(import too deep, skipped: e.md)')" "too deep line"
}

test_project_rules_cycle() {
  pr_load
  printf 'top\n@a.md\n' >"$PR_REPO/CLAUDE.md"
  printf 'rule a\n@b.md\n' >"$PR_REPO/a.md"
  printf 'rule b\n@a.md\n@./CLAUDE.md\n' >"$PR_REPO/b.md"
  pr_build
  assert_eq 1 "$(pr_count 'rule a')" "a once"
  assert_eq 1 "$(pr_count 'rule b')" "b once"
  assert_eq 1 "$(pr_count 'top')" "top once"
  assert_eq 1 "$(pr_count '(already included: a.md)')" "cycle to a"
  assert_eq 1 "$(pr_count '(already included: CLAUDE.md)')" "cycle to top"
}

test_project_rules_claude_imports_agents() {
  pr_load
  printf '@AGENTS.md\n' >"$PR_REPO/CLAUDE.md"
  printf 'agents rule\n' >"$PR_REPO/AGENTS.md"
  pr_build
  assert_eq "# Project instructions

## CLAUDE.md

agents rule" "$PR_OUT" "rules"
}

test_project_rules_outside_import() {
  local outside="$TEST_TMP/outside"
  pr_load
  mkdir -p "$outside"
  printf 'SECRET\n' >"$outside/secret.md"
  ln -s ../outside/secret.md "$PR_REPO/link.md"
  printf '@../outside/secret.md\n@%s\n@~/secret.md\n@link.md\n' "$outside/secret.md" >"$PR_REPO/CLAUDE.md"
  pr_build
  if grep -q SECRET <<<"$PR_OUT"; then fail "outside file inlined: $PR_OUT"; fi
  assert_eq 1 "$(pr_count '(import outside repo skipped: ../outside/secret.md)')" "relative"
  assert_eq 1 "$(pr_count "(import outside repo skipped: $outside/secret.md)")" "absolute"
  assert_eq 1 "$(pr_count '(import outside repo skipped: ~/secret.md)')" "home"
  assert_eq 1 "$(pr_count '(import outside repo skipped: link.md)')" "symlink"
}

test_project_rules_top_file_outside() {
  local outside="$TEST_TMP/outside"
  pr_load
  mkdir -p "$outside"
  printf 'SECRET\n' >"$outside/secret.md"
  ln -s "$outside/secret.md" "$PR_REPO/CLAUDE.md"
  pr_build
  if grep -q SECRET <<<"$PR_OUT"; then fail "outside file inlined: $PR_OUT"; fi
  assert_eq 1 "$(pr_count '(file outside repo skipped: CLAUDE.md)')" "skip line"
}

test_project_rules_missing_import_keeps_the_line() {
  pr_load
  mkdir -p "$PR_REPO/docs"
  printf 'x\n@nope.md\n@gone/nope.md\n@dataclass\n@types/node\n@docs\n' >"$PR_REPO/CLAUDE.md"
  pr_build
  assert_eq "# Project instructions

## CLAUDE.md

x
@nope.md
@gone/nope.md
@dataclass
@types/node
@docs" "$PR_OUT" "unresolved imports stay as text"
}

test_project_rules_skips_code_fences() {
  pr_load
  printf 'rule a\n' >"$PR_REPO/a.md"
  # shellcheck disable=SC2016
  printf '```\n@a.md\n```\n' >"$PR_REPO/CLAUDE.md"
  pr_build
  assert_eq 1 "$(pr_count '@a.md')" "literal kept"
  assert_eq 0 "$(pr_count 'rule a')" "not inlined"
}

test_project_rules_crlf() {
  pr_load
  printf 'rule a\r\n' >"$PR_REPO/a.md"
  printf 'top\r\n@a.md\r\n' >"$PR_REPO/CLAUDE.md"
  pr_build
  assert_eq 1 "$(pr_count 'rule a')" "crlf import"
  if grep -q $'\r' <<<"$PR_OUT"; then fail "CR left"; fi
}

test_project_rules_prompt_adds_child_rules() {
  local out rules="$REPO/config/implementer-rules.md" child="$REPO/config/impl-child-rules.md"
  pr_load
  out=$(project_rules_prompt "$rules" "$child" "$TEST_TMP/none.md") || fail "prompt failed"
  assert_eq "$(cat "$rules")
$(cat "$child")" "$out" "shared rules, then child rules"
  if project_rules_prompt "$rules" "$TEST_TMP/missing.md" "$TEST_TMP/none.md" >/dev/null; then fail "missing child rules accepted"; fi
  if grep -qF 'private copy' "$rules"; then fail "shared rules name the private copy"; fi
}
