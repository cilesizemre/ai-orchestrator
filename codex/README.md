# Codex implementer broker

`implementer.py` uses Python 3.9 or newer with no pip dependencies. It is tested
with Codex CLI 0.172.0. Set `CODEX_BIN` to select the executable; authentication
uses the existing `CODEX_HOME` and requires ChatGPT sign-in. Credentials are not
copied into a child account or passed through API-key environment variables.

The native agent runs read-only without approval grants. Inherited MCP servers
are discovered through `config/read`, disabled in a fresh server process, and
verified disabled before starting a thread. Hooks, plugins, apps, browser tools
and subagents are disabled. An unsupported configuration fails closed. MCP
names containing characters outside letters, digits, underscores and hyphens
must be disabled in the existing configuration first.

The adapter supplies project rules and disables Codex's automatic project
instruction loading. Codex still loads the global `~/.codex/AGENTS.md` or
`AGENTS.override.md` from its home. The developer instructions assign the
implementer role and override coordinator and delegation instructions there.

Three client-executed tools handle repository work:

- `impl_read_file` returns UTF-8 content and its SHA-256.
- `impl_write_file` creates a file with `expected_sha256: null`, or replaces an
  existing file only when the SHA-256 still matches. It creates missing parent
  directories, preserves existing mode bits, and rejects symlinks, hardlinks,
  traversal, agent settings, Git metadata and Unity `.meta` files. It has no
  deletion or moving operation.
- `impl_command` takes an argv array and never invokes a shell. Read commands
  and explicitly approved project commands run in a fresh named Codex sandbox
  profile extending `:workspace`, with protected configuration paths read-only
  and command network access disabled. Output is bounded to 4 MiB, retaining
  its final 64 KB; timeout is 120 seconds. Shell wrappers, inline interpreter
  code, destructive executables and Git mutations are denied. Explicitly
  permitted `node --test`, `python3 -m pytest`, and `python3 -m unittest` are
  supported. Approved project test/build programs are trusted executable code;
  their filesystem effects remain restricted by the sandbox.

Command sandbox protections use exact paths. The broker scans existing
directories before the first command, skipping unreadable folders and directory
symlinks. Read-only commands reuse the list. After an approved project program
runs, the next command refreshes the list to protect any new nested agent or Git
paths. Direct model writes reject protected path components before creation.

The helper always writes JSON to stdout. Its interface is:

```
python3 codex/implementer.py check --codex /absolute/path/to/codex [--repo DIR]
python3 codex/implementer.py catalog --codex PATH [--repo DIR]
python3 codex/implementer.py usage --codex PATH [--repo DIR] [--json]
python3 codex/implementer.py resolve --codex PATH --model ID --effort EFFORT [--repo DIR]
python3 codex/implementer.py run --codex PATH --repo DIR --model ID --effort EFFORT \
  --prompt FILE --rules FILE [--session ID] [--allow PATTERN] [--timeout SECONDS]
```

The caller must set the trusted Git environment from `git_trusted_env` in
`lib/core-lib.sh`. The impl adapter does this. The helper copies only those Git
variables into the Codex processes. It fails when they are missing.

`resolve` returns `{model, effort, supported_efforts}` using the live account
catalog. It chooses the exact effort when available, then the nearest stronger
effort, then the nearest weaker one. The caller can set a cap with
`AI_IMPL_LIMITS`. Codex's native `ultra` requires an explicit `ultra` request to
the helper.

`usage` returns `{rateLimits, rateLimitsByLimitId, ordinaryUsageAllowed}` without
account identifiers or reset-credit operations. An exhausted ordinary allowance
alone does not prevent a turn when credits may still permit work.

`run` emits `codex_event` records after private account/config preflight, followed
by exactly one `codex_result`. The result includes `complete`, `status`, `session`,
`model`, `effort`, `report`, `tokens`, `commands` and `error`. A disconnect or
timeout keeps the session, model, report and token counts received so far.
Token counts use the change in the cumulative total during the turn. On resume,
the prior turn's replayed total supplies the baseline. Without that snapshot the
round's token counts are unavailable. Codex 0.172.0 restores saved dynamic tools
on resume and does not expose a tool inventory through app-server.

`commands` records each broker command's argv, actual exit code, and any
rejection or failure. A null exit code means no completed subprocess result is
available. A structured `usageLimitExceeded` failure is classified as quota.
Exit 0 is success, 1 is a completed failed/quota turn, 2 is a tooling/protocol
failure, 4 is missing ChatGPT authentication, and 6 is an unexpected model/provider.

`IMPL_ROUND_TIMEOUT` sets the round limit in seconds. The helper defaults to
7,200 seconds and accepts `--timeout` for direct calls. On timeout, disconnect,
SIGTERM or SIGINT, the helper attempts to interrupt the active turn and closes
the process groups it started.
