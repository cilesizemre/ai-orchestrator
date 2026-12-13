def redact_auth_headers:
  gsub("(?<k>authorization\"?\\s*[:=]\\s*\"?)(?:(?:bearer|basic|token|digest)\\s+)?[^\\s\"',;]+"; "\(.k)[redacted]"; "i")
  | gsub("(?<k>bearer\\s+)[A-Za-z0-9._~+/=-]{8,}"; "\(.k)[redacted]"; "i");

def redact_secret_flags:
  "--(?:[a-z0-9]+-)*(?:token|api-key|apikey|password|passwd|secret)" as $flag
  | gsub("(?<k>\"\($flag)\"\\s*,\\s*\")(?:[^\"\\\\]|\\\\.)*\""; "\(.k)[redacted]\""; "i")
  | gsub("(?<k>\($flag)(?:=|\\s+))(?:\"[^\"]*\"|'[^']*'|[^\\s\"',;]+)"; "\(.k)[redacted]"; "i");

def redact_secret_assignments:
  gsub("(?<![A-Za-z0-9_-])(?<k>[A-Za-z0-9_]*(?:token|secret|password|passwd|api_key|apikey|auth)[A-Za-z0-9_]*=)(?:\"[^\"]*\"|'[^']*'|[^\\s\"',;&]+)"; "\(.k)[redacted]"; "i");

def redact_url_credentials:
  gsub("(?<k>[A-Za-z][A-Za-z0-9+.-]*://)[^:/@\\s]+:[^@\\s/]+@"; "\(.k)[redacted]@");

def redact_secret_fields:
  "(?<![A-Za-z0-9_-])\"?(?:[A-Za-z0-9_-]*(?:token(?![A-Za-z])|secret|password|passwd|api_key|apikey|api-key)|[A-Za-z0-9_-]+auth(?![A-Za-z])|auth[_-])[A-Za-z0-9_-]*\"?\\s*:\\s*" as $key
  | gsub("(?<k>\($key)\")(?:[^\"\\\\]|\\\\.)*\""; "\(.k)[redacted]\""; "i")
  | gsub("(?<k>\($key)')[^']*'"; "\(.k)[redacted]'"; "i")
  | gsub("(?<k>\($key))[^\\s\"',;&]+"; "\(.k)[redacted]"; "i");

def redact_known_tokens:
  gsub("(?<![A-Za-z0-9])sk[-_][A-Za-z0-9_-]{8,}"; "[redacted]")
  | gsub("gh[po]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+"; "[redacted]")
  | gsub("xox[abp]-[A-Za-z0-9-]+"; "[redacted]")
  | gsub("AKIA[0-9A-Z]{16}"; "[redacted]");

def redact_long_runs:
  gsub("[0-9A-Fa-f]{40,}"; "[redacted]")
  | gsub("(?<![A-Za-z0-9+_-])(?=[A-Za-z+_-]*[0-9])(?=[0-9+_-]*[A-Za-z])[A-Za-z0-9+_-]{40,}={0,2}"; "[redacted]");

def redact:
  redact_auth_headers
  | redact_secret_flags
  | redact_secret_assignments
  | redact_url_credentials
  | redact_secret_fields
  | redact_known_tokens
  | redact_long_runs;
