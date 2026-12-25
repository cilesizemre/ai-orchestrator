# shellcheck shell=bash disable=SC2034

# Resolve the provider's selected native data directory for this attempt.
# SUBSCRIPTION_SETTINGS is the private snapshot loaded and validated by core.
subscription_directory() {
  local key=$1 fallback=$2 id=$3 builtin_id=$4 selected resolved
  if jq -e --arg key "$key" '.env | has($key)' <<< "$SUBSCRIPTION_SETTINGS" >/dev/null; then
    if ! selected=$(jq -er --arg key "$key" \
      '.env[$key] | select(length > 0 and (explode | all(. >= 32 and . != 127)))' <<< "$SUBSCRIPTION_SETTINGS"); then
      SUBSCRIPTION_BIND_PROBLEM=invalid_profile
      return 2
    fi
  elif [ "$id" = "$builtin_id" ]; then
    selected=$fallback
  else
    SUBSCRIPTION_BIND_PROBLEM=native_profile_required
    return 2
  fi

  case $selected in
    /*) ;;
    \~/*) selected="$HOME/${selected:2}" ;;
    *) SUBSCRIPTION_BIND_PROBLEM=invalid_profile; return 2 ;;
  esac
  # Freeze the effective path for this attempt and persist only its digest for resume.
  if ! resolved=$(printf '%s' "$selected" | python3 -I -B -c '
import hashlib, os, sys
from pathlib import Path

path = str(Path(sys.stdin.read()).resolve())
print(path)
print(hashlib.sha256(os.fsencode(path)).hexdigest())
'); then
    SUBSCRIPTION_BIND_PROBLEM=invalid_profile
    return 2
  fi
  SUBSCRIPTION_DIRECTORY=${resolved%$'\n'*}
  SUBSCRIPTION_DIRECTORY_KEY=$key
  SUBSCRIPTION_CONTEXT_KEY=${resolved##*$'\n'}
}
