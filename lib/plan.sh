# shellcheck shell=bash disable=SC2016

PLAN_UNSET_NOTE="plan: not recorded (AI_PLAN_FILE is not set)"

plan_usage() {
  cat <<EOF
Usage:
  impl plan set [--] <title> [<title> ...]
  impl plan done [--] <id> [<id> ...]
  impl plan show

Records the approved plan's stages in AI_PLAN_FILE for the app.
set gives the tasks ids 1..N in order. A task keeps its done mark
when its id and title are unchanged.
set moves an unreadable plan to AI_PLAN_FILE.corrupt.* first.
done marks tasks as done. show prints the plan.
An argument that starts with - is refused (exit 2) unless it comes after --.
Without AI_PLAN_FILE nothing is recorded.
EOF
}

plan_enabled() {
  [ -n "${AI_PLAN_FILE:-}" ] || return 1
  case $AI_PLAN_FILE in /*) ;; *) die 2 "AI_PLAN_FILE is not an absolute path: $AI_PLAN_FILE" ;; esac
  need_jq
}

plan_valid() {
  jq -e '.tasks | type == "array"' "$AI_PLAN_FILE" >/dev/null 2>&1
}

plan_read() {
  [ -f "$AI_PLAN_FILE" ] || die 2 "no plan recorded"
  plan_valid || die 2 "cannot read the plan: $AI_PLAN_FILE"
}

plan_has_task() {
  jq -e --arg id "$1" 'any(.tasks[]; .id == $id)' "$AI_PLAN_FILE" >/dev/null
}

plan_print() {
  if [ ! -f "$AI_PLAN_FILE" ]; then echo "no plan recorded"; return 0; fi
  plan_valid || die 2 "cannot read the plan: $AI_PLAN_FILE"
  jq -r '.tasks[] | "[\(if .done == true then "x" else " " end)] \(.id) \(.title)"' "$AI_PLAN_FILE"
}

plan_lock() {
  local dir
  dir=$(dirname "$AI_PLAN_FILE")
  mkdir -p "$dir" || die 2 "cannot create $dir"
  command -v python3 >/dev/null 2>&1 || die 2 "impl plan needs python3"
  exec 9<"$dir" || die 2 "cannot open $dir"
  python3 -I -c 'import fcntl, signal, sys; signal.signal(signal.SIGALRM, lambda *_: sys.exit(1)); signal.alarm(10); fcntl.flock(9, fcntl.LOCK_EX)' \
    || die 2 "the plan is busy, try again: $AI_PLAN_FILE"
}

plan_keep_corrupt() {
  local backup
  if [ ! -f "$AI_PLAN_FILE" ] || plan_valid; then return 0; fi
  backup=$(mktemp "$AI_PLAN_FILE.corrupt.XXXXXX") || die 2 "cannot back up the plan: $AI_PLAN_FILE"
  mv "$AI_PLAN_FILE" "$backup" || die 2 "cannot back up the plan: $AI_PLAN_FILE"
  warn "the plan was unreadable; kept it as $backup"
}

plan_write() {
  local filter=$1 dir tmp
  shift
  dir=$(dirname "$AI_PLAN_FILE")
  tmp=$(mktemp "$dir/.plan.json.XXXXXX") || die 2 "cannot create a temp file in $dir"
  if jq -n --arg now "$(summary_now)" "$@" "$filter" > "$tmp"; then
    mv "$tmp" "$AI_PLAN_FILE" || { rm -f "$tmp"; die 2 "cannot write $AI_PLAN_FILE"; }
  else
    rm -f "$tmp"
    die 2 "cannot write $AI_PLAN_FILE"
  fi
}

plan_previous() {
  if [ -f "$AI_PLAN_FILE" ]; then
    jq -c '.' "$AI_PLAN_FILE"
  else
    echo '{"tasks":[]}'
  fi
}

plan_operands() {
  local arg ended=0
  PLAN_ARGS=()
  for arg in "$@"; do
    if [ "$ended" = 0 ]; then
      case $arg in
        --) ended=1; continue ;;
        -*) die 2 "unknown option: $arg (put -- before a value that starts with -)" ;;
      esac
    fi
    PLAN_ARGS+=("$arg")
  done
  [ "${#PLAN_ARGS[@]}" -gt 0 ] || { plan_usage >&2; exit 2; }
}

plan_set() {
  local title i=0 args=()
  plan_operands "$@"
  set -- "${PLAN_ARGS[@]}"
  for title in "$@"; do
    case $title in *[![:space:]]*) ;; *) die 2 "task titles must not be empty" ;; esac
    args+=(--arg "t$i" "$title")
    i=$((i + 1))
  done
  plan_enabled || { echo "$PLAN_UNSET_NOTE"; exit 0; }
  plan_lock
  plan_keep_corrupt
  plan_write '
    {
      schema: 1,
      tasks: [range(0; $n | tonumber) as $i
        | ($i + 1 | tostring) as $id
        | $ARGS.named["t\($i)"] as $title
        | {id: $id, title: $title,
           done: any($prev.tasks[]; .id == $id and .title == $title and .done == true)}],
      updated_at: $now
    }' --argjson prev "$(plan_previous)" --arg n "$i" "${args[@]}"
  plan_print
}

plan_done() {
  local id i=0 args=()
  plan_operands "$@"
  set -- "${PLAN_ARGS[@]}"
  for id in "$@"; do
    valid_id "$id" || die 2 "bad task id: $id"
    args+=(--arg "d$i" "$id")
    i=$((i + 1))
  done
  plan_enabled || { echo "$PLAN_UNSET_NOTE"; exit 0; }
  plan_lock
  plan_read
  for id in "$@"; do
    plan_has_task "$id" || die 2 "task $id is not in the plan"
  done
  plan_write '
    [range(0; $n | tonumber) as $i | $ARGS.named["d\($i)"]] as $ids
    | $plan
    | .tasks |= map(.id as $id | if any($ids[]; . == $id) then .done = true else . end)
    | .updated_at = $now' --argjson plan "$(jq -c '.' "$AI_PLAN_FILE")" --arg n "$i" "${args[@]}"
  plan_print
}

plan_show() {
  [ $# -eq 0 ] || { plan_usage >&2; exit 2; }
  plan_enabled || { echo "no plan recorded"; exit 0; }
  plan_print
}

plan_check_task() {
  valid_id "$1" || die 2 "bad task id: $1"
  plan_enabled || return 0
  [ -f "$AI_PLAN_FILE" ] || return 0
  plan_valid || die 2 "cannot read the plan: $AI_PLAN_FILE"
  plan_has_task "$1" || die 2 "task $1 is not in the plan"
}

cmd_plan() {
  local sub=${1:-}
  case ${2:-} in -h|--help) plan_usage; exit 0 ;; esac
  case $sub in
    set) shift; plan_set "$@" ;;
    'done') shift; plan_done "$@" ;;
    show) shift; plan_show "$@" ;;
    -h|--help) plan_usage; exit 0 ;;
    '') plan_usage >&2; exit 2 ;;
    *) plan_usage >&2; die 2 "unknown plan command: $sub" ;;
  esac
}
