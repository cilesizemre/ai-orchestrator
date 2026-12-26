# ai-orchestrator

**Multiple AI coding agents. One command center.**

Use the macOS app or CLI to choose a coordinator, set the order of coding agents, and review their changes in one session. Codex or Antigravity can plan and review the work. If an implementer hits its quota, the next one can take over in a fresh copy of your checkout.

[Install on macOS](#quick-start-on-macos) · [Try it without signing in](#try-a-conflict-without-signing-in) · [Supported providers](#providers)

![Codex coordinates a search fix. Antigravity hits its quota and OpenCode Go takes over. The Files panel shows which changes were applied.](docs/media/demo.gif)

*Demo with simulated agents and a real Git repository. The first attempt’s draft is discarded. The second adds a guard for blank searches and a regression test. Both tests pass.*

## How it works

1. **Choose a team.** Pick a coordinator and order the implementers. Start in the current checkout or a new Git worktree.
2. **Keep editing.** Each implementation round runs in a separate copy. A successful round can apply its patch automatically if the affected files still match their starting state.
3. **Review the result.** Inspect the plan, attempts and file diffs. If you and the agent change the same file, your edit stays in place and the entire patch is kept for review.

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

Select accounts in **Settings → Subscriptions**. An account's pre-launch command and environment apply in both roles. impl runs the pre-launch command before each implementer attempt and drops environment keys it manages, such as `PATH` and API keys. For DeepSeek, use a dedicated config directory. The default CLI route expects `~/.claude-deepseek/settings.json` (`{}` is valid) and the `deepseek-api-key` Keychain service. Version 0.1 omits Claude as a standalone provider.

![Demo session showing the Codex coordinator, the fallback from Antigravity to OpenCode Go, and the applied and discarded files](docs/media/showcase.png)

## CLI quick start

Add `~/.local/bin` to `PATH`. The desktop app manages the workspace allowlist when you add a repository. For CLI-only setup, put one absolute trusted path per line in `~/.config/deepseek-impl/roots` or specify a different file with `AI_ORCHESTRATOR_ROOTS_FILE`.

In an allowed Git repository with an initial commit, check readiness or preview the team first. The third command starts a real session.

```sh
ai --coordinator codex --implementer codex:high --check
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
