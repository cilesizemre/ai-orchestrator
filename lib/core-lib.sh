# shellcheck shell=bash disable=SC2034

STATE_ROOT="${AI_ORCHESTRATOR_STATE_ROOT:-$HOME/.local/state/ai-impl}"
ROOTS_FILE="${AI_ORCHESTRATOR_ROOTS_FILE:-$HOME/.config/deepseek-impl/roots}"
REPO=""
ALLOWED_BY=""
LOCK_DIR=""
LOCK_CREATED=0
LOCK_CMD=""
LOCK_STAGE=""
LOCK_STARTED=""
LOCK_SELF_START=""
LOCK_HOST=""
LOCK_VERDICT=""
LOCK_REASON=""
LOCK_GRACE=10
RECLAIM_DIR=""
RECLAIM_HELD=0
DRY_TMP=""
ADAPTER_TMP=""
OWNER_PID=""
OWNER_PID_START=""
OWNER_HOST=""
OWNER_CMD=""
OWNER_STAGE=""
OWNER_STARTED=""
USER_UMASK=$(umask)
PRIVATE_UMASK=077

die() { local code=$1; shift; printf '%s: %s\n' "$PROG" "$*" >&2; exit "$code"; }
warn() { printf '%s: %s\n' "$PROG" "$*" >&2; }

release_reclaim() {
  [ "$RECLAIM_HELD" = 1 ] || return 0
  rmdir "$RECLAIM_DIR" 2>/dev/null || true
  RECLAIM_HELD=0
}

cleanup() {
  release_reclaim
  if [ -n "$DRY_TMP" ]; then rm -rf "$DRY_TMP"; fi
  if [ -n "$ADAPTER_TMP" ]; then rm -f "$ADAPTER_TMP"; fi
  if [ "$LOCK_CREATED" = 1 ] && [ -n "$LOCK_DIR" ]; then
    rm -f "$LOCK_DIR"/owner "$LOCK_DIR"/owner.* 2>/dev/null || true
    rmdir "$LOCK_DIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

GIT_SAFE_CONFIG="core.fsmonitor=false core.hooksPath=/dev/null diff.external= core.pager=cat credential.helper= protocol.ext.allow=never"
NETWORK_ENV_KEYS="HTTP_PROXY http_proxy HTTPS_PROXY https_proxy ALL_PROXY all_proxy NO_PROXY no_proxy SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS"
IGNORED_LIST_MAX=50

network_child_env() {
  local key
  NETWORK_CHILD_ENV=()
  for key in $NETWORK_ENV_KEYS; do
    if [ -n "${!key:-}" ]; then
      NETWORK_CHILD_ENV+=( "$key=${!key}" )
    fi
  done
}

active_network_env_names() {
  local key out=""
  for key in $NETWORK_ENV_KEYS; do
    if [ -n "${!key:-}" ]; then
      out="${out:+$out, }$key"
    fi
  done
  printf '%s\n' "$out"
}

isolate_git_config() {
  local n=${GIT_CONFIG_COUNT:-0} kv
  case $n in ''|*[!0-9]*) n=0 ;; esac
  for kv in $GIT_SAFE_CONFIG; do
    export "GIT_CONFIG_KEY_$n=${kv%%=*}" "GIT_CONFIG_VALUE_$n=${kv#*=}"
    n=$((n + 1))
  done
  export GIT_CONFIG_COUNT=$n
}

git_trusted_env() {
  local n=0 kv
  GIT_TRUSTED_ENV=()
  for kv in $GIT_SAFE_CONFIG; do
    GIT_TRUSTED_ENV+=( "GIT_CONFIG_KEY_$n=${kv%%=*}" "GIT_CONFIG_VALUE_$n=${kv#*=}" )
    n=$((n + 1))
  done
  GIT_TRUSTED_ENV+=( "GIT_CONFIG_COUNT=$n" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 )
}

need_jq() { command -v jq >/dev/null 2>&1 || die 2 "jq not found (brew install jq)"; }

jq_redact() { jq -L "$IMPL_HOME/lib" "$@"; }

redact_text() {
  jq_redact -Rr 'include "redact"; redact' 2>/dev/null || echo "(redaction failed; read the raw file)"
}

private_dir() {
  local dir=$1
  if [ ! -d "$dir" ]; then
    ( umask "$USER_UMASK" && mkdir -p "$(dirname "$dir")" ) || return 1
    mkdir -m 700 "$dir" 2>/dev/null || [ -d "$dir" ] || return 1
  fi
  [ -O "$dir" ] || return 0
  chmod go-rwx "$dir" || warn "cannot make $dir private"
}

need_workspace_tools() {
  python3 -I -B -c 'import sys; sys.exit(sys.version_info < (3, 9))' 2>/dev/null || die 2 "Python 3.9 or newer is required"
}

valid_id() {
  case $1 in ''|.*|*[!A-Za-z0-9._-]*) return 1 ;; esac
  return 0
}

valid_subscription_context() {
  local LC_ALL=C
  [[ $1 =~ ^[A-Za-z0-9._-]{1,128}$ ]]
}

add_note() {
  [ -n "$1" ] || return 0
  if [ -n "${O_NOTES:-}" ]; then O_NOTES="$O_NOTES"$'\n'"$1"; else O_NOTES=$1; fi
}

protected_names() {
  local name
  [ -r "$IMPL_HOME/config/protected-paths" ] || return 1
  while IFS= read -r name || [ -n "$name" ]; do
    [ -z "$name" ] || printf '%s\n' "$name"
  done < "$IMPL_HOME/config/protected-paths"
}

stream_scan() {
  local out
  STREAM_BAD=0 STREAM_CUT=0 STREAM_FIRST_BAD=""
  # shellcheck disable=SC2016
  out=$(jq_redact -R -n -r 'include "redact";
    [ inputs | select(test("\\S")) ] as $lines
    | [ $lines[] | . as $l | try (fromjson | empty) catch $l ] as $bad
    | ($bad | length),
      (if ($bad | length) > 0 and ($bad | last) == ($lines | last) and ($lines | last | test("^\\s*\\{")) then 1 else 0 end),
      ($bad | first // "" | redact | gsub("[\\r\\n\\t]+"; " ") | .[0:120])' "$1" 2>/dev/null) || return 0
  { IFS= read -r STREAM_BAD; IFS= read -r STREAM_CUT; IFS= read -r STREAM_FIRST_BAD; } <<< "$out" || true
  case $STREAM_BAD in ''|*[!0-9]*) STREAM_BAD=0 ;; esac
}

stream_bad_note() {
  [ "$STREAM_BAD" -gt 0 ] || return 0
  add_note "ERROR: $STREAM_BAD unparsable lines in child.out (first: $STREAM_FIRST_BAD)"
}

check_pick_allowed() {
  local chain
  chain=$(printf '%s' "${AI_IMPL_CHAIN:-}" | tr -d '[:space:]')
  case ",$chain," in
    *",$1,"*) return 0 ;;
  esac
  die 8 "backend $1 is not in this session's chain (AI_IMPL_CHAIN='${AI_IMPL_CHAIN:-}')"
}

select_implementer_route() {
  # On a bare target, include named routes so a single candidate can be inferred.
  # The wire validator rejects chains that mix bare and named routes of one backend.
  # shellcheck disable=SC2016
  jq -r --arg backend "$1" --arg id "$2" '
    [.routes | to_entries[] | select(.value.backend == $backend
      and ($id == "" or .value.subscriptionId == $id))]
    | if length == 0 then "missing"
      elif length > 1 then "ambiguous"
      else .[0] | "\(.key) \(.value.subscriptionId // "")"
      end
  ' <<< "$IMPLEMENTER_ROUTES"
}

quota_from_failure() {
  [ "$1" = 1 ] || return 1
  grep -Eiq -- "$3" <<< "$2"
}

resolve_repo() {
  local d=$1 top
  [ -d "$d" ] || die 3 "not a directory: $d"
  top=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null) || die 3 "not inside a git repo: $d"
  REPO=$(cd "$top" && pwd -P) || die 3 "cannot resolve repo path: $top"
}

git_common_dir() {
  local dir
  dir=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  (cd "$dir" && pwd -P)
}

check_allowed() {
  local line root
  [ -f "$ROOTS_FILE" ] || die 3 "allowlist missing: $ROOTS_FILE (run: ai roots add <dir>)"
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    case $line in ''|'#'*) continue ;; esac
    # shellcheck disable=SC2088
    case $line in '~'|'~/'*) line="$HOME${line:1}" ;; esac
    while [ "${#line}" -gt 1 ] && [ "${line%/}" != "$line" ]; do line=${line%/}; done
    case $line in /*) ;; *) warn "ignoring non-absolute root: $line"; continue ;; esac
    if [ "$line" = / ]; then warn "ignoring root '/'"; continue; fi
    root=$line
    if [ -d "$line" ]; then root=$(cd "$line" && pwd -P) || continue; fi
    if [ "$REPO" = "$root" ]; then ALLOWED_BY=$root; return 0; fi
    case $REPO in "$root"/*) ALLOWED_BY=$root; return 0 ;; esac
  done < "$ROOTS_FILE"
  die 3 "repo not allowed: $REPO is not under any root in $ROOTS_FILE (run: ai roots add $REPO)"
}

has_commit() {
  git -C "$REPO" rev-parse --verify -q 'HEAD^{commit}' >/dev/null
}

require_commit() {
  has_commit || die 2 "repo has no commits; make an initial commit first"
}

proc_start() {
  local line
  case $1 in ''|*[!0-9]*) return 0 ;; esac
  line=$(TZ=UTC LC_ALL=C ps -o stat= -o lstart= -p "$1" 2>/dev/null || true)
  printf '%s\n' "$line" | awk 'NF && $1 !~ /^Z/ { $1 = ""; sub(/^ +/, ""); print; exit }'
}

squeeze() { printf '%s\n' "$1" | awk '{ $1 = $1; print }'; }

path_mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null; }

path_age() {
  local mtime
  mtime=$(path_mtime "$1") || return 1
  case $mtime in ''|*[!0-9]*) return 1 ;; esac
  echo $(( $(date +%s) - mtime ))
}

read_lock_owner() {
  local key value
  OWNER_PID="" OWNER_PID_START="" OWNER_HOST="" OWNER_CMD="" OWNER_STAGE="" OWNER_STARTED=""
  [ -f "$LOCK_DIR/owner" ] || return 0
  while IFS=' ' read -r key value || [ -n "$key" ]; do
    case $key in
      pid) OWNER_PID=$value ;;
      pid_start) OWNER_PID_START=$value ;;
      host) OWNER_HOST=$value ;;
      command) OWNER_CMD=$value ;;
      stage) OWNER_STAGE=$value ;;
      started) OWNER_STARTED=$value ;;
    esac
  done 2>/dev/null < "$LOCK_DIR/owner" || true
  case $OWNER_PID in ''|*[!0-9]*) OWNER_PID="" ;; esac
}

owner_command() { printf '%s\n' "$OWNER_CMD"; }

owner_desc() {
  local desc=$OWNER_CMD
  [ -z "$OWNER_STAGE" ] || desc="${desc:+$desc }stage $OWNER_STAGE"
  desc="${desc:+$desc, }pid $OWNER_PID"
  [ -z "$OWNER_STARTED" ] || desc="$desc, started $OWNER_STARTED"
  printf '%s\n' "$desc"
}

judge_lock() {
  local age now
  LOCK_VERDICT=held
  LOCK_REASON="another impl run holds the lock: $LOCK_DIR"
  if [ ! -d "$LOCK_DIR" ]; then LOCK_VERDICT=gone; return 0; fi
  if [ -e "$LOCK_DIR/owner" ] && [ ! -r "$LOCK_DIR/owner" ]; then
    LOCK_REASON="another impl run holds the lock: $LOCK_DIR (its owner file is unreadable)"
    return 0
  fi
  read_lock_owner
  if [ -z "$OWNER_PID" ]; then
    LOCK_REASON="another impl run holds the lock: $LOCK_DIR (no owner file)"
    age=$(path_age "$LOCK_DIR") || return 0
    [ "$age" -lt "$LOCK_GRACE" ] || LOCK_VERDICT=stale
    return 0
  fi
  if [ -n "$OWNER_HOST" ] && [ "$OWNER_HOST" != "$LOCK_HOST" ]; then
    LOCK_REASON="another impl run on host $OWNER_HOST holds the lock: $(owner_desc)"
    return 0
  fi
  LOCK_REASON="another impl run holds the lock: $(owner_desc)"
  [ -n "$LOCK_SELF_START" ] || return 0
  now=$(proc_start "$OWNER_PID")
  if [ -z "$now" ]; then LOCK_VERDICT=stale; return 0; fi
  [ -z "$OWNER_PID_START" ] || [ "$(squeeze "$OWNER_PID_START")" = "$now" ] || LOCK_VERDICT=stale
}

take_reclaim() {
  local i age healed=0
  RECLAIM_DIR="$LOCK_DIR.reclaim"
  for ((i = 0; i < 50; i++)); do
    if mkdir "$RECLAIM_DIR" 2>/dev/null; then
      RECLAIM_HELD=1
      return 0
    fi
    age=$(path_age "$RECLAIM_DIR") || age=0
    if [ "$healed" = 0 ] && [ "$age" -ge "$LOCK_GRACE" ]; then
      rmdir "$RECLAIM_DIR" 2>/dev/null || true
      healed=1
      continue
    fi
    sleep 0.1
  done
  return 1
}

stale_warning() {
  local when=${OWNER_STARTED:-$OWNER_PID_START}
  if [ -z "$OWNER_PID" ]; then
    printf 'WARNING: removed a stale lock with no owner file: %s\n' "$LOCK_DIR" >&2
  elif [ -n "$when" ]; then
    printf 'WARNING: removed a stale lock from pid %s (started %s)\n' "$OWNER_PID" "$when" >&2
  else
    printf 'WARNING: removed a stale lock from pid %s\n' "$OWNER_PID" >&2
  fi
}

reclaim_lock() {
  local moved
  take_reclaim || die 7 "another impl run is removing the stale lock $LOCK_DIR; try again"
  judge_lock
  case $LOCK_VERDICT in
    gone) return 0 ;;
    stale) ;;
    *) release_reclaim; die 7 "$LOCK_REASON" ;;
  esac
  moved="$LOCK_DIR.stale.$(date +%s).$$"
  if ! mv "$LOCK_DIR" "$moved" 2>/dev/null; then
    release_reclaim
    die 2 "cannot move the stale lock $LOCK_DIR away"
  fi
  stale_warning
  rm -rf "$moved" || warn "cannot remove $moved"
}

settle_lock() {
  judge_lock
  [ "$1" = 1 ] || die 7 "$LOCK_REASON"
  case $LOCK_VERDICT in
    gone) return 0 ;;
    stale) reclaim_lock; return 0 ;;
  esac
  die 7 "$LOCK_REASON"
}

make_lock_dir() {
  local gd=$1 last=$2 err
  err=$(mkdir "$LOCK_DIR" 2>&1) && return 0
  if [ -w "$gd" ]; then
    [ ! -d "$LOCK_DIR" ] || return 1
    [ "$last" = 1 ] || [ -e "$LOCK_DIR" ] || [ -L "$LOCK_DIR" ] || return 1
  fi
  die 2 "cannot create the lock $LOCK_DIR: ${err##*: }"
}

write_lock_owner() {
  local tmp
  tmp=$(mktemp "$LOCK_DIR/owner.XXXXXX") || return 1
  {
    printf 'pid %s\n' "$$"
    printf 'pid_start %s\n' "$LOCK_SELF_START"
    printf 'host %s\n' "$LOCK_HOST"
    printf 'command %s\n' "$LOCK_CMD"
    if [ -n "$LOCK_STAGE" ]; then printf 'stage %s\n' "$LOCK_STAGE"; fi
    printf 'started %s\n' "$LOCK_STARTED"
  } > "$tmp" && mv -f "$tmp" "$LOCK_DIR/owner"
}

set_lock_stage() {
  LOCK_STAGE=$1
  [ "$LOCK_CREATED" = 1 ] || return 0
  write_lock_owner || warn "cannot update the lock owner file in $LOCK_DIR"
}

lock_host() { scutil --get LocalHostName 2>/dev/null || hostname 2>/dev/null || true; }

take_lock() {
  local gd
  LOCK_CMD=$1 LOCK_STAGE=${2:-}
  gd=$(git -C "$REPO" rev-parse --absolute-git-dir) || die 2 "cannot find git dir of $REPO"
  LOCK_DIR="$gd/ai-impl.lock"
  LOCK_HOST=$(lock_host)
  LOCK_SELF_START=$(proc_start "$$")
  LOCK_STARTED=$(date '+%Y-%m-%d %H:%M:%S')
  if ! make_lock_dir "$gd" 0; then
    settle_lock 1
    if ! make_lock_dir "$gd" 1; then
      release_reclaim
      settle_lock 0
    fi
  fi
  LOCK_CREATED=1
  release_reclaim
  write_lock_owner || die 2 "cannot write the lock owner file in $LOCK_DIR"
}

guard_hash() {
  local f=$1 h
  if [ -L "$f" ]; then
    printf 'link:%s\n' "$(readlink "$f")"
  elif [ -d "$f" ]; then
    echo dir
  elif [ ! -e "$f" ]; then
    echo absent
  elif h=$(shasum -a 1 < "$f" 2>/dev/null); then
    printf '%s\n' "${h%% *}"
  else
    echo unreadable
  fi
}

guard_line() {
  local top=$1 path=$2 shown=$2
  case $path in "$top"/*) shown=${path#"$top"/} ;; esac
  printf '%s\t%s\n' "$shown" "$(guard_hash "$path")"
}

git_guard_state() {
  local top dirs common gd rel f
  top=$(cd "$1" && pwd -P) || top=$1
  if ! dirs=$(git -C "$top" rev-parse --path-format=absolute --git-common-dir --absolute-git-dir 2>/dev/null); then
    printf '.git\tunreadable\n'
    return 0
  fi
  common=${dirs%%$'\n'*}
  gd=${dirs#*$'\n'}
  for rel in config config.worktree info/exclude info/attributes hooks objects/info/alternates; do
    guard_line "$top" "$common/$rel"
  done
  for f in "$common"/hooks/* "$common"/hooks/.[!.]*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    guard_line "$top" "$f"
  done
  [ "$gd" = "$common" ] || { guard_line "$top" "$gd/config.worktree"; guard_line "$top" "$gd/commondir"; }
}

guard_changes() {
  awk -F '\t' -v B="$1" '
    FILENAME == B { b[$1] = $2; next }
    { a[$1] = $2; if (!($1 in b) || b[$1] != $2) print $1 }
    END { for (k in b) if (!(k in a)) print k }
  ' "$1" "$2" | LC_ALL=C sort
}

ignored_section() {
  local rdir=$1 n
  [ -s "$rdir/ignored.changed" ] || return 0
  echo "Changed ignored files (not published, copies in $rdir/ignored):"
  sed -n "1,${IGNORED_LIST_MAX}s/^/  /p" "$rdir/ignored.changed"
  n=$(wc -l < "$rdir/ignored.changed" | tr -d ' ')
  if [ "$n" -gt "$IGNORED_LIST_MAX" ]; then echo "... $((n - IGNORED_LIST_MAX)) more"; fi
}

stored_changes() {
  local title=$1 dir=$2 patch="$2/changes.patch"
  printf '\n--- %s ---\n' "$title"
  if [ -s "$dir/changes.txt" ]; then
    cat "$dir/changes.txt"
    awk '/\.meta$/ { print "WARNING: .meta touched: " substr($0, 3) }' "$dir/changes.txt"
  elif [ -s "$patch" ]; then
    git -c core.quotepath=false apply --stat -- "$patch"
  else
    echo "(no recorded changes)"
  fi
}

abs_prompt() {
  local p=$1
  [ -f "$p" ] || die 2 "prompt file not found: $p"
  [ -s "$p" ] || die 2 "prompt file is empty: $p"
  printf '%s/%s\n' "$(cd "$(dirname "$p")" && pwd -P)" "$(basename "$p")"
}

child_settings_build() {
  local err
  # shellcheck disable=SC2016
  if err=$(jq -s -c '
    def must($ok; $msg): if $ok then . else error($msg) end;
    def strings_only($f): must(type == "array" and all(.[]; type == "string"); "\($f) must be an array of strings");
    def known($p; $ks): (keys - $ks) as $x | must($x == []; "unsupported field: \($p)\($x[0])");
    must(length == 1; "settings must hold one JSON object") | .[0]
    | must(type == "object"; "settings must be a JSON object")
    | known(""; ["$schema", "permissions", "includeCoAuthoredBy"])
    | if has("$schema") then ."$schema" |= must(type == "string"; "$schema must be a string") else . end
    | if has("includeCoAuthoredBy") then .includeCoAuthoredBy |= must(type == "boolean"; "includeCoAuthoredBy must be true or false") else . end
    | if has("permissions") then .permissions |= (
        must(type == "object"; "permissions must be a JSON object")
        | known("permissions."; ["allow", "deny", "ask"])
        | if has("allow") then must(.allow == []; "permissions.allow must be empty (it widens permissions)") | del(.allow) else . end
        | if has("deny") then .deny |= strings_only("permissions.deny") else . end
        | if has("ask") then .ask |= strings_only("permissions.ask") else . end)
      else . end' "$1" 2>&1 >"$2"); then
    return 0
  fi
  case $err in
    "jq: error (at "*) printf '%s\n' "$err" | sed -n '1s/^jq: error (at [^)]*): //p' ;;
    *) echo "unreadable or not valid JSON" ;;
  esac
  return 1
}

denial_notes() {
  local lines
  # shellcheck disable=SC2016
  lines=$(jq_redact -r 'include "redact"; [ (.permission_denials // [])[]
    | "blocked: \(.tool_name // "tool") \((.tool_input.command // .tool_input.file_path // .tool_input.path // "") | tostring | redact | gsub("[\r\n]+"; " ") | .[0:120])" ]
    | unique | .[]' <<< "$1" 2>/dev/null) || lines=""
  [ -n "$lines" ] || return 0
  printf '%s\nWARNING: the child hit blocked actions; review them\n' "$lines"
}
