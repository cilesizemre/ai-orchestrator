#!/bin/bash
set -uo pipefail

if [ "${AI_IMPL_CHILD:-}" != 1 ]; then
  cat >/dev/null 2>&1 || true
  exit 0
fi

input=$(cat 2>/dev/null || true)
PATH_KEYS='["TargetFile","Path","AbsolutePath","FilePath","File","path","file_path","target_file"]'

deny() {
  printf '{"decision":"deny","reason":"impl child: %s"}\n' "$1"
  exit 0
}

field() { jq -r "$1 | strings" <<< "$input" 2>/dev/null || true; }

IFS= read -r -d '' JQ_CHECK_CMD <<'EOF' || true
def dollar_err: "run_command with a dollar sign expansion is not allowed (put a literal dollar sign in single quotes)";

def brace_err: "run_command with brace expansion or a brace group is not allowed (quote the braces)";

def expands_dollar($ends): .chars[.i] == "$" and ((.chars[.i + 1] // "") | IN($ends[]) | not);

def expands_brace: .chars[.i] == "{" and (.chars[.i:] | join("") | test("^\\{[A-Za-z0-9_/-]*\\}") | not);

def split_parts:
  { i: 0, n: length, chars: split(""), quote: "", esc: false, cur: "", parts: [], chained: false, err: null }
  | until(.i >= .n or .err != null;
      .chars[.i] as $c
      | if .quote == "'" then
          if $c == "'" then .quote = "" | .cur += $c | .i += 1
          else .cur += $c | .i += 1
          end
        elif .quote == "\"" then
          if .esc then .esc = false | .cur += $c | .i += 1
          elif $c == "\\" then .esc = true | .cur += $c | .i += 1
          elif $c == "\"" then .quote = "" | .cur += $c | .i += 1
          elif expands_dollar(["\"", " ", "\t"]) then .err = dollar_err
          else .cur += $c | .i += 1
          end
        else
          if .esc then .esc = false | .cur += $c | .i += 1
          elif $c == "\\" then .esc = true | .cur += $c | .i += 1
          elif expands_dollar(["", " ", "\t"]) then .err = dollar_err
          elif expands_brace then .err = brace_err
          elif $c == "'" or $c == "\"" then .quote = $c | .cur += $c | .i += 1
          elif $c == "(" or $c == ")" then .err = "run_command with subshell or grouping is not allowed"
          elif $c == "&" then
            (.chars[.i + 1] // "") as $nxt | (.chars[.i + 2] // "") as $nxt2
            | if $nxt == "&" then
                if $nxt2 == "&" then .err = "run_command with invalid operator is not allowed"
                else .parts += [.cur] | .cur = "" | .chained = true | .i += 2
                end
              else .err = "run_command with background operator is not allowed"
              end
          elif $c == "|" then
            (.chars[.i + 1] // "") as $nxt | (.chars[.i + 2] // "") as $nxt2
            | if $nxt == "|" then
                if $nxt2 == "|" then .err = "run_command with invalid operator is not allowed"
                else .parts += [.cur] | .cur = "" | .chained = true | .i += 2
                end
              elif $nxt == "&" then .err = "run_command with background operator is not allowed"
              else .parts += [.cur] | .cur = "" | .chained = true | .i += 1
              end
          elif $c == ";" then
            .parts += [.cur] | .cur = "" | .chained = true | .i += 1
          else .cur += $c | .i += 1
          end
        end)
  | if .err != null then .
    elif .esc or .quote != "" then . + { err: "run_command with unclosed quote is not allowed" }
    else . + { parts: (.parts + [.cur]) }
    end;

def tokenize:
  { i: 0, n: length, chars: split(""), quote: "", esc: false, has: false, cur: "", toks: [] }
  | until(.i >= .n;
      .chars[.i] as $c
      | if .quote == "'" then
          if $c == "'" then .quote = "" | .i += 1
          else .cur += $c | .i += 1
          end
        elif .quote == "\"" then
          if .esc then
            .esc = false
            | .cur += (if ($c == "\"" or $c == "\\" or $c == "$" or $c == "`") then $c else "\\" + $c end)
            | .i += 1
          elif $c == "\\" then .esc = true | .i += 1
          elif $c == "\"" then .quote = "" | .i += 1
          else .cur += $c | .i += 1
          end
        else
          if .esc then .esc = false | .has = true | .cur += $c | .i += 1
          elif $c == "\\" then .esc = true | .has = true | .i += 1
          elif $c == "'" or $c == "\"" then .quote = $c | .has = true | .i += 1
          elif $c == " " or $c == "\t" then
            (if .has then .toks += [.cur] | .cur = "" | .has = false else . end) | .i += 1
          else .has = true | .cur += $c | .i += 1
          end
        end)
  | if .has then .toks + [.cur] else .toks end;

def cmd_rules($list):
  [ ($list // [])[] | strings
    | capture("^command\\((?<cmd>.+)\\)$")?
    | .cmd
    | [ splits("[ \t]+") ]
    | map(select(length > 0))
    | select(length > 0 and .[0] != "*") ];

def prefix_match($toks; $rule):
  ($toks | length) >= ($rule | length)
  and all(range(0; ($rule | length)); $toks[.] == $rule[.]);

def exact_rules($patterns):
  [ ($patterns // [])[] | strings
    | select(endswith("*") | not)
    | [ splits("[ \t]+") ]
    | map(select(length > 0))
    | select(length > 0) ];

def allowed($toks; $allow; $exact):
  any($allow[]; prefix_match($toks; .)) or any($exact[]; . == $toks);

def past_exact($toks; $allow; $exact):
  (allowed($toks; $allow; $exact) | not) and any($exact[]; prefix_match($toks; .));

def git_subcommand($toks):
  if (($toks | length) > 1) and (($toks[0] | split("/") | last) == "git") then
    ([$toks[1:][] | select(startswith("-") | not)] | first) // null
  else null
  end;

def is_risky_flags($toks):
  # rg/git flags that write files or run commands, and find actions that execute, delete or print to files.
  any($toks[]; test("^--(output|pre|pre-glob|hostname-bin|ext-diff|textconv)(=|$)|^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$"));

def is_risky_git($toks):
  if (($toks | length) > 0) and (($toks[0] | split("/") | last) == "git") then
    { i: 1, n: ($toks | length), risky: false, sub: null, idx: 1 }
    | until(.i >= .n or .risky or .sub != null;
        $toks[.i] as $w
        | if ($w | test("^(-[cC]|--(config-env|exec-path|git-dir|work-tree|namespace))")) then
            .risky = true | .i += 1
          elif ($w | startswith("-")) then .i += 1
          else .sub = $w | .idx = .i
          end)
    | .risky or (.sub == "difftool") or (.sub == "config")
      or (.sub == "submodule" and any($toks[.idx:][]; . == "foreach"))
  else false
  end;

def is_denied_by_settings($toks; $deny):
  ($toks[0] | split("/") | last) as $base
  | (if $base != $toks[0] then [$base] + $toks[1:] else null end) as $base_toks
  | git_subcommand($toks) as $gsub
  | (if $gsub != null then ["git", $gsub] else null end) as $git_toks
  | any($deny[]; prefix_match($toks; .)
      or ($base_toks != null and prefix_match($base_toks; .))
      or ($git_toks != null and prefix_match($git_toks; .)));

def check_part($part; $chained; $has_settings; $allow; $deny; $exact):
  ($part | tokenize) as $toks
  | if ($toks | length) == 0 then
      if $chained then "run_command with an empty chained part is not allowed" else null end
    elif is_risky_flags($toks) then
      "run_command with --output, --pre, --hostname-bin, --ext-diff, --textconv or a find -exec/-delete/-fprint action is not allowed"
    elif ($toks[0] | contains("=")) then
      "run_command with an environment assignment is not allowed"
    elif is_risky_git($toks) then
      "git difftool, config, submodule foreach and -c/-C style options are not allowed"
    elif $has_settings == 1 and is_denied_by_settings($toks; $deny) then
      "run_command part is denied by settings"
    elif $has_settings == 1 and past_exact($toks; $allow; $exact) then
      "run_command must match an exact --allow pattern exactly"
    elif $chained then
      if $has_settings != 1 then
        "run_command with chained or piped parts requires impl settings"
      elif (allowed($toks; $allow; $exact) | not) then
        "run_command chained part is not in the allow list"
      else null
      end
    else null
    end;

($line | split_parts) as $sp
| if $sp.err != null then $sp.err
  else
    cmd_rules($settings.permissions.allow) as $allow
    | cmd_rules($settings.permissions.deny) as $deny
    | exact_rules($settings.allowPatterns) as $exact
    | ([ $sp.parts[] | check_part(.; $sp.chained; $has_settings; $allow; $deny; $exact) | strings ] | first) // ""
  end
EOF

check_command() {
  local line has_settings=0 settings_json="{}" reason
  line=$(field '.toolCall.args.CommandLine // empty')
  [ -n "$line" ] || exit 0
  case $line in
    *'>'*|*'<'*|*'`'*|*"\$("*|*$'\n'*|*$'\r'*)
      deny "run_command with redirects, command substitution or newlines is not allowed" ;;
  esac
  if [ -n "${AI_IMPL_SETTINGS:-}" ]; then
    if [ ! -f "$AI_IMPL_SETTINGS" ] || ! settings_json=$(jq -c 'objects' "$AI_IMPL_SETTINGS" 2>/dev/null) || [ -z "$settings_json" ]; then
      deny "cannot read impl settings file"
    fi
    has_settings=1
  fi
  if ! reason=$(jq -n -r --arg line "$line" --argjson has_settings "$has_settings" --argjson settings "$settings_json" "$JQ_CHECK_CMD" 2>/dev/null); then
    deny "cannot parse command line"
  fi
  if [ -n "$reason" ]; then
    deny "$reason"
  fi
  exit 0
}

physical_dir() { CDPATH='' cd -P -- "$1" 2>/dev/null && pwd -P; }

resolved_path() {
  local path=$1 dir rest=""
  case /$path/ in */../*) return 1 ;; esac
  [ ! -L "$path" ] || return 1
  if [ -d "$path" ]; then
    dir=$path
  else
    dir=$(dirname -- "$path")
    rest=$(basename -- "$path")
  fi
  while [ ! -d "$dir" ]; do
    [ ! -L "$dir" ] || return 1
    rest="$(basename -- "$dir")/$rest"
    dir=$(dirname -- "$dir")
  done
  dir=$(physical_dir "$dir") || return 1
  printf '%s/%s\n' "${dir%/}" "$rest"
}

PROTECTED=""

load_protected() {
  [ -n "${AI_IMPL_PROTECTED:-}" ] && [ -f "$AI_IMPL_PROTECTED" ] && [ -r "$AI_IMPL_PROTECTED" ] ||
    deny "cannot read the protected path list"
  PROTECTED=$(tr '[:upper:]' '[:lower:]' < "$AI_IMPL_PROTECTED" | grep -v '^[[:space:]]*$')
  [ -n "$PROTECTED" ] || deny "the protected path list is empty"
}

protected_part() {
  local lower name
  lower=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  while IFS= read -r name; do
    case "/$lower/" in */"$name"/*) return 0 ;; esac
  done <<< "$PROTECTED"
  return 1
}

check_write_path() {
  local path=$1 cwd=$2 ws=$3 real
  case $path in /*) ;; *) path="$cwd/$path" ;; esac
  real=$(resolved_path "$path") || deny "file path is a symlink, has .. parts or cannot be resolved"
  case $real in "$ws"|"$ws"/*) ;; *) deny "file writes outside the workspace are not allowed" ;; esac
  if protected_part "${real#"$ws"}"; then
    deny "writes to protected paths are not allowed ($(printf '%s\n' "$PROTECTED" | paste -sd ',' - | sed 's/,/, /g'))"
  fi
}

check_write() {
  local cwd workspace ws paths path
  load_protected
  workspace=$(field '.workspacePaths[0]? // .cwd // empty')
  cwd=$(field '.cwd // empty')
  cwd=${cwd:-$workspace}
  [ -n "$workspace" ] || deny "no workspace in the hook input"
  ws=$(physical_dir "$workspace") || deny "workspace cannot be resolved"
  cwd=$(physical_dir "$cwd") || deny "cwd cannot be resolved"
  if ! jq -e --argjson keys "$PATH_KEYS" '
      [ .toolCall.args | objects | to_entries[] | select(.key as $k | $keys | index($k)) | .value ]
      | length > 0 and all(type == "string" and length > 0 and (test("[\\n\\r]") | not))' <<< "$input" >/dev/null 2>&1; then
    deny "file tool without a readable path"
  fi
  paths=$(jq -r --argjson keys "$PATH_KEYS" \
    '.toolCall.args | to_entries[] | select(.key as $k | $keys | index($k)) | .value' <<< "$input" 2>/dev/null) ||
    deny "file tool without a readable path"
  while IFS= read -r path; do
    check_write_path "$path" "$cwd" "$ws"
  done <<< "$paths"
  exit 0
}

name=$(field '.toolCall.name // empty')

case $name in
  run_command) check_command ;;
  edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content) check_write ;;
  read_file|manage_task|update_steps|view_file|list_dir|find_by_name|grep_search) exit 0 ;;
  command_status|wait|finish) exit 0 ;;
esac

deny "tool $(printf '%s' "${name:-unknown}" | LC_ALL=C tr -c 'A-Za-z0-9_.-' '?') is not allowed"
