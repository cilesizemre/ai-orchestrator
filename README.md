# ai-orchestrator

You delegate a fix to a coding agent and keep editing. What happens if you both save the same file?

ai-orchestrator is a macOS desktop app and CLI that runs each implementation round in a private copy of your checkout. A successful round can apply changes automatically when the affected files still match their starting state. If your edits conflict, the orchestrator keeps your files in place and saves the agent's proposed changes separately for review.

Choose a coordinator to plan and review work, then select implementers in fallback order. You can start in the current checkout or a new Git worktree, track each stage, and recover interrupted changes from the desktop or CLI.

## Try a conflict without signing in

From this project's Git checkout, run the [conflict test](tests/test_workspace.sh#L241) with the [CLI prerequisites](#quick-start-on-macos). It uses a temporary repository and a stub agent. You can run it before installing the app.

```sh
tests/run.sh test_workspace_conflict_preserves_editor_and_candidate
```

A passing test prints `PASS test_workspace_conflict_preserves_editor_and_candidate`. It checks that concurrent saves to `README` and a newly created file preserve both versions, that no part of the agent's patch reaches the checkout, and that a retry cannot start another round while the conflict remains.

> [!WARNING]
> Use only trusted projects. Implementation rounds copy untracked and ignored files, including local secrets you may have excluded from Git. Move secrets outside the checkout first. Prompts, code and tool output can reach the providers you select. Read the [security policy](SECURITY.md) before starting a session.

## Quick start on macOS

The CLI requires Git, Bash, Python 3.9 or newer and jq. The desktop build also needs Node.js 22.12 or newer and npm. This release was tested on Apple silicon.

If you already use ai-orchestrator, quit it and back up the [app data directory](app/README.md#data-directory) before installing. The installer replaces the app in `~/Applications`. On first launch, settings migration can remove unsupported provider entries. For a separate test profile, see the [desktop guide](app/README.md#run).

From the root of a Git checkout, build and install the app locally with an ad hoc signature.

```sh
npm --prefix app ci
./install.sh --app
```

**Keep the checkout in place.** The installer links `ai`, `impl` and `ai-orchestrator` under `~/.local/bin` and links the orchestration skill back to this checkout. It also installs Antigravity hooks in `~/.gemini/config`. For a CLI-only installation, run `./install.sh --no-app` instead of the two commands above. To remove the app and managed links, quit the app and run `./install.sh --uninstall --app`.

Open **ai-orchestrator** in `~/Applications`. In **New Session**, select a disposable Git repository with an initial commit. Try Codex for both roles. The app bundles a compatible Codex CLI and uses your ChatGPT login. If needed, follow the sign-in command in **Settings → General → Check setup**.

## Providers

| Provider | Roles | Setup |
| --- | --- | --- |
| Codex | Coordinator and implementer | ChatGPT login. For terminal use, install the Codex CLI and run `codex login`. |
| Antigravity | Coordinator and implementer | The `agy` CLI and a native Antigravity login. |
| OpenCode Go | Implementer | The `opencode` CLI and a native Go login. |
| DeepSeek | Implementer | A DeepSeek API key in macOS Keychain and the Claude Code CLI as a transport to DeepSeek's API. |

Select accounts in **Settings → Subscriptions**. For DeepSeek, use a dedicated config directory. The default CLI route expects `~/.claude-deepseek/settings.json` (`{}` is valid) and the `deepseek-api-key` Keychain service. Version 0.1 omits Claude as a standalone provider.

## CLI quick start

Add `~/.local/bin` to `PATH`. The desktop app manages the workspace allowlist when you add a repository. For CLI-only setup, put one absolute trusted path per line in `~/.config/deepseek-impl/roots` or specify a different file with `AI_ORCHESTRATOR_ROOTS_FILE`.

In an allowed Git repository with an initial commit, preview the team first. The second command starts a real session.

```sh
ai --coordinator codex --implementer codex:high --dry-run
ai --coordinator codex --implementer codex:high
```

Run `impl status` to find a stage and its next action. Use `impl changes <stage>` to see recorded changes or `impl workspace <stage> show` to inspect a retained workspace. See `ai --help` and `impl --help` for the full command list.

## Guides and contributions

- [Desktop setup, data locations and troubleshooting](app/README.md)
- [Implementation stages and recovery](skill/ai-impl/SKILL.md)
- [Codex implementer permissions](codex/README.md)
- [Contributing and running tests](CONTRIBUTING.md)
- [Reporting a security issue privately](SECURITY.md)

The desktop app and CLI are licensed under [MIT](LICENSE). Dependencies retain their own licenses.
