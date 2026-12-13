# Contributing to ai-orchestrator

For a bug, open an issue with a minimal reproduction in a disposable Git repository. For changes to provider routing, permissions or workspace recovery, describe the proposed behavior and failure cases before starting a large patch. Follow [the security policy](SECURITY.md) for sensitive reports.

## Where to work

- `bin/` and `lib/` handle CLI commands, stage state and workspace recovery. Add shell tests in `tests/test_*.sh` using [the test helpers](tests/lib.sh).
- `adapters/` and `codex/` connect providers. Use stub CLIs and synthetic responses. Read the [Codex broker rules](codex/README.md) before changing command permissions.
- `app/server/`, `app/electron/` and `app/web/` implement the desktop app. Keep shared types in `app/shared/`. Add tests under `app/tests/`.

## Local checks

Use the [macOS prerequisites](README.md#quick-start-on-macos) and run commands from the checkout root. You can test without installing the app or signing in. Fetch the locked desktop dependencies once with `npm --prefix app ci`. This step needs network access on a fresh machine.

Run the checks for the components you changed. The last command builds the desktop app and opens Electron windows in a graphical macOS session. It explicitly disables live Codex tests, which use account quota.

```sh
tests/run.sh -j 4
npm --prefix app run typecheck
npm --prefix app test -- --maxWorkers=1
RUN_LIVE_CODEX=0 npm --prefix app run e2e
```

To reproduce a single CLI case, pass a test name or substring, for example `tests/run.sh test_workspace_success_publishes_only_child_delta`.

## Pull requests

Keep the patch focused. Explain the behavior before and after, add a regression test for a fix, and list what you ran and what you skipped. If a stage can fail midway, check what happens to existing edits and how the user recovers. Update the relevant guide for user-visible changes.

Review the diff for private paths, account details and credentials. Create fixtures from scratch. Keep real transcripts, stage directories, provider responses and local settings out of commits and attachments.
