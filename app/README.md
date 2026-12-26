# ai-orchestrator desktop app

macOS Electron app for starting and monitoring AI coding sessions. See the [quick start](../README.md#quick-start-on-macos) for requirements.

## Build

```sh
npm --prefix app ci
npm --prefix app run build
npm --prefix app run package
```

`npm --prefix app run package` produces a locally signed macOS app bundle at `app/release/mac-arm64/ai-orchestrator.app` (`app/release/mac/` on Intel). The ad hoc signature enables macOS notifications without requiring an Apple signing certificate.
`npm --prefix app run install-app` installs that bundle in `~/Applications` and uses `python3` on `PATH` for atomic replacement.

## Run

After running `./install.sh` from the repo root:

- `ai-orchestrator` opens `~/Applications/ai-orchestrator.app` if it exists. Else it opens the bundle in `app/release/mac*/` (`mac-arm64` on Apple silicon, `mac` on Intel). Else it starts the dev build with `npm --prefix app run start`.
- `ai-orchestrator --browser` starts the local loopback server (`127.0.0.1`) and opens the UI in the default browser.
- `npm --prefix app run dev` builds and launches Electron directly.

**Check for Updates…** looks for a newer commit in your local source checkout. If the commit the app was built from is no longer in the checkout's history, for example after an amend or a rebase, it still offers the update and says that the checkout has diverged. After you approve the update, the app builds that commit with `npm ci` in a disposable checkout and verifies the packaged commit before installing it.

Codex can be selected as coordinator through the **Codex · ChatGPT** subscription and added to the ordered implementer list. It reuses your current ChatGPT login in `CODEX_HOME` (normally `~/.codex`); the app does not store another copy of your credentials. The pinned ACP adapter includes a compatible Codex binary. API-key authentication is refused for this backend. Model availability and reasoning effort are validated against the signed-in account.

**Settings → Subscriptions** manages accounts for all providers. Set `CODEX_HOME` in a Codex subscription's environment to select a different ChatGPT login. In the Team Picker, add enabled implementer accounts in the order you want them tried. For example, add a Codex account and an OpenCode Go account. Each account has its own model allowlist and effort cap, and the stage trace records the account used for each attempt. Older backend-only teams continue to open with their existing defaults.

To try the app without replacing an existing install, run `npm --prefix app ci` from the checkout root and start a separate local profile. This still uses your normal provider logins.

```sh
profile="$(mktemp -d)" || exit 1
AI_ORCHESTRATOR_HOME="$PWD" \
AI_ORCHESTRATOR_ROOTS_FILE="$profile/roots" \
AI_ORCHESTRATOR_DATA_DIR="$profile/data" \
AI_ORCHESTRATOR_STATE_ROOT="$profile/stages" \
npm --prefix app run dev -- --user-data-dir="$profile/electron"
```

The Codex coordinator supports automatic approval review, workspace access, and read-only with approvals. A separate Codex planning mode is not exposed. Implementer limits and fallbacks use the same `impl` pipeline as the CLI.

## Stage status

Open **Tasks** in the session summary to see the CLI plan and each task’s status. Select a linked stage to jump to its card in chat. Stages are linked by the task ID supplied to `impl run --task`.

Stage cards follow the CLI record, including when an implementer runs in the background. After you stop a coordinator turn, an active CLI round can continue. The card shows when the stage is interrupted and gives the next CLI command when a workspace needs recovery.

Select **Logs** on a stage card to see round status, notes, and redacted stderr from `impl logs`. The latest round opens first. Use **Round** to inspect an earlier attempt. The viewer follows an active round until it ends or you close the log. The **Protocol** tab in the session summary shows ACP events.

For a kept workspace, **Show changes** lists the current private checkout’s changed paths and any recorded conflicts. It also displays the round’s saved diff when available. **Publish** and **Discard** ask you to confirm the checkout and round, then show the CLI result. If a publish was interrupted and left a journal, run the recovery command shown on the card before resolving the workspace.

The app rechecks the confirmed round before starting the CLI. The CLI takes the repository lock and resolves the latest round. If another terminal replaces the kept round between that check and lock acquisition, the CLI can act on the replacement round.

**Settings → Notifications** enables **Stage needs you** by default. Turn on **Stage finished** to get alerts when stages publish successfully. The **Files** tab groups applied and unapplied changes. The cost summary shows each pricing basis on its own line.

## Repository tools

Open **Stages** from the repository row in the sidebar or from Settings. The page includes CLI stages for the selected checkout, its lock status, and the next command for each stage. **Prune old stages** shows the candidates and estimated space before you confirm. The app refreshes the list after pruning.

Use **Settings → General → Check setup** to see repository prerequisites and implementer readiness. The first-run card opens a check for the selected repo and team. **Settings → Subscriptions** also offers individual tests for OpenCode and DeepSeek.

**Settings → Usage** shows round and token totals by backend and model. Select a starting date and an optional repository. The repository filter includes its linked worktrees and stages recorded before a worktree was removed when the stage has a saved repository identity. Each dollar subtotal retains the CLI’s billing basis. Incomplete subtotals are marked as lower bounds.

**New Session** uses `ai --dry-run` to apply launcher profile defaults and label their source. Enter a profile name to apply a named profile. The team picker shows the full `ai` command, warnings, and routes. The coordinator chooses implementer picks for each stage. When a backend has an effort cap, **Allow fixed-effort models** adds `+fixed` to that cap.

## Tests

```sh
npm --prefix app run typecheck
npm --prefix app test
npm --prefix app run e2e
```

Run the opt-in live Codex tests with the currently signed-in ChatGPT account:

```sh
RUN_LIVE_CODEX=1 npm --prefix app run e2e -- tests/e2e/codex-live.spec.ts
```

These tests use temporary repositories, app data and stage state. They exercise the CLI coordinator, implementation and resume, then desktop delegation and conversation reload. They invoke real models and use the account's allowance. Set `CODEX_E2E_APP` to the packaged app's `Contents/MacOS/ai-orchestrator` executable to test the packaged runtime as well.

## Data directory

- App state (sessions, event logs, `settings.json`): `~/Library/Application Support/ai-orchestrator/`
  - Override with `AI_ORCHESTRATOR_DATA_DIR`.
- `impl` stage state: `~/.local/state/ai-impl/`
  - Override with `AI_ORCHESTRATOR_STATE_ROOT`.
- Allowed workspace roots: `~/.config/deepseek-impl/roots`

Only one ai-orchestrator can use a data directory at a time. A second app launch focuses the open window. Browser mode exits with an error when the directory is in use.

## Troubleshooting

- **agy coordinator is not logged in:** run `agy acp --login`.
- **Codex is not signed in with ChatGPT:** run `codex login`, choose ChatGPT, then retry. An existing API-key login is not changed automatically. For a custom home, run the login command with the same `CODEX_HOME` as the app.
- **`ai-orchestrator home not found`:** run `./install.sh` from the repo root so `~/.local/bin/impl` points into this repo, or set `AI_ORCHESTRATOR_HOME`.
- If no repositories are listed, use **Choose a folder** in New Session on desktop. You can also choose a folder anytime with **Choose folder…** in the New Session repository dropdown, or manage allowed folders under **Settings → General → Workspace folders**. To add a folder manually, enter one absolute workspace folder per line in the roots file shown in New Session, then select **Refresh repositories**. Allow a repository’s parent folder to create worktrees next to it. A plain non-Git folder can run a coordinator session, but worktrees and `impl` stages require a Git repository.
- **Another ai-orchestrator is already using the data folder:** quit the other one, or set `AI_ORCHESTRATOR_DATA_DIR` to another folder. If none is running, delete the `server.lock` file that the message names.
- **A file link opened Finder instead of the file:** links open documents and images directly. Other files, apps and folders are only shown in Finder.
