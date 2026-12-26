---
name: ai-impl
description: >-
  Delegate approved implementation stages in a session started with the ai
  launcher. Use impl to run the configured implementers in an allowed Git
  checkout, then review and verify the recorded changes.
---

# Delegating approved stages through impl

The `ai` launcher sets `AI_COORDINATOR` (codex or agy), `AI_COORDINATOR_MODEL`, `AI_COORDINATOR_EFFORT` and `AI_IMPL_CHAIN`.
The launcher takes `--coordinator-model` (codex: sol, astra or agy: neon, carbon), `--coordinator-effort` (default high) and `--coordinator-mode` (auto, accept-edits, default, plan; default auto). Codex supports the first three modes; `default` is read-only with approvals.
Run `ai` with no arguments for the help.
The launcher also reads defaults per repo or `--profile NAME` from `~/.config/ai-impl/profiles.json`. `ai --dry-run` shows where each value came from.
Select a desktop account for the coordinator with `--coordinator-subscription ID` or the profile key `coordinator_subscription`.
`impl` runs one headless implementer round per call. It enforces the repo roots, the lock, snapshots, the git and file denies and quota fallback.
You own the plan, the prompts, the picks and the review.

## How the chain and picks fit

- The chain says which routes may run and their effort caps. A route is a bare backend or a backend with a named desktop account.
  `ai --coordinator codex --implementor codex:high,opencode`
- The picks give the order for one stage. Use the exact account ID from the chain.
  `impl run p.md --pick codex:sol:high --pick opencode:mid:high`
- On resume, pass `--pick` values again or use `impl resume <stage> fb.md --saved-picks` to reuse the last recorded picks in order. The current chain and effort caps apply. Pass `--allow` again for any extra permissions.
- A pick outside the chain exits 8.

## Routes and what they guarantee

Every implementation pick uses an impl round. The round records its patch and
summary in a private stage directory, applies effort limits and configured
fallbacks, and checks for conflicts before publication. Use the `ai` dry run
and `impl check` to inspect the resolved routes.

## Roles

- You, the coordinator, plan, coordinate and review.
- You write no implementation, except few-line fixes.
- Implementers are listed in preference order in `AI_IMPL_ROUTES_JSON` for named chains and in `AI_IMPL_CHAIN` for legacy chains.
## Gate

1. The user approves a file-by-file plan before the first stage runs.
2. Run `impl check --repo <absolute repo path>` once per session. It checks the same repo prerequisites as `impl run`, including an initial commit.
   - Exit 3: the repository is outside the configured workspace roots. Stop and tell the user.
   - Exit 2: the repo has no commit, a tool is missing (jq, Python 3.9+), the rules or limits are bad, the state dir is a problem, or a chain entry has no adapter. These win over exit 4.
   - Else exit 4: a backend's credentials are missing. Exit 2: a backend's own tool or config is missing.
   - No usable route always exits non-zero: 4 when only credentials are missing, otherwise 2 (also for an empty chain).
   - `python:` shows the Python impl uses. `state:` shows the state dir; it must be writable, and it and the repo must not contain each other.
   - `volume:` says whether the state dir is on the repo's volume. If not, each round copies the repo (`copy fallback: slower, uses disk`). Tell the user.
   - Each `== backend ==` section ends with a `readiness:` line and a `transport:` line. The `transport:` line says how the backend runs and what that guarantees. The `usable:` line lists the routes that work. Tell the user about the others. Picks on usable backends still work.
3. Right after the user approves the plan, record its stages, one title per stage, in plan order:
   `impl plan set "<stage 1 title>" "<stage 2 title>" ...`
   - The app shows them as tasks. Stage n is task n.
   - An argument that starts with `-` is refused (exit 2). Put `--` before a title that starts with `-`. `plan set` and `plan done` take no `--repo`.
   - If the plan changes, run `impl plan set` again with the full list. A task keeps its done mark only when its number and title are unchanged.
   - Without `AI_PLAN_FILE` (no app), it prints a note and records nothing.
   - If the plan file is unreadable, `impl plan set` moves it to `plan.json.corrupt.*`, warns with that path and writes the new plan.

## One stage per run

Pass `--task <n>` to `impl run` for stage n. `resume` keeps the stage's task.

For a small change made directly, run `impl plan done <n>` after it passes verification. That is the record of the review outcome.

Write the prompt file outside the repo, such as a session scratch directory or
another allowed temporary directory. A file inside the repo appears in the round copy.

The implementer never sees this conversation. The prompt holds:
- the goal and the context it needs;
- the exact files and the changes in each;
- acceptance criteria;
- constraints: the project rules that matter (paste them, do not assume the child reads them), no .meta files, no git state changes, no deleting or moving files, no code comments except one short line for a regex, no comments copied from reference code;
- what to report: each file changed and why, anything not done, open questions, risks.

## Choosing picks

- A pick is `BACKEND[@ACCOUNT]:MODEL:EFFORT`. Effort is `low`, `medium`, `high`, `xhigh` or `max`.
- The exact route must appear in the configured chain (else exit 8). Give picks in chain order.
  - In a named chain, impl refuses picks out of chain order and duplicate picks (exit 8). A legacy chain checks neither.
- Give a fallback pick on another configured account or backend in the same command when available.
  `impl run p.md --pick opencode:mid:high --pick agy:neon:high`
- Run `impl usage` before each stage. Do not lead with a backend that is nearly out.
  - It shows each route in the chain with its own account, for example `codex@work:`. Pass a route or a backend to see only that one.
- A named account's pre-launch command and environment apply to the implementer too. impl runs the pre-launch command before the pick's check in a real run. `impl check` and `--dry-run` only report it. If it fails, the pick is not ready and the next pick runs.
  - impl does not pass account environment keys that it manages, such as `HOME`, `PATH`, `GIT_*` and API keys. `impl check` lists the keys it drops.
- Quality comes first; cost is secondary. Pick a model capable of doing the stage correctly and completely.
  - Use the strongest reasoning for architecture, ambiguous investigations, root-cause analysis, important APIs/data models, and reviews.
  - The reviewer's capability must be at least the implementer's. If that cannot be guaranteed, do not delegate implementation.
  - Use faster models only for mechanical, clearly specified work whose result is easy to verify.
  - Mechanical work (renames, boilerplate, small UI wiring): the light tier.
  - Real logic, cross-file changes, gameplay or state code: the strong tier.
  - Hard or subtle work, or a round that already failed: the top tier.
- Before each run, state the pick and a one-line reason.
- Scores live in config/model-ranks.tsv (Artificial Analysis Intelligence Index). They are shown in the summary; no pick is refused for its score.
- `IMPL_ROUND_TIMEOUT` sets a per-adapter limit in seconds (positive whole number, default 7200). agy also receives the limit rounded up to whole minutes. Codex has five extra seconds to save its result before impl sends TERM. impl sends KILL if the process group remains after five seconds. A timeout normally exits 5 with reason `child_incomplete` and saves the available session and output. It skips quota fallback.

### Effort limits

- The user can cap each route with `ai --implementor codex:medium,opencode:high`. The role text shows the cap for each route.
- Pick within those limits.
- If a pick exceeds its route's limit, `impl` lowers the effort to fit and prints `effort: <requested> -> <used> (limit)` and `limit: <effort>` in the summary.
- If a model has no variant within the limit, `impl` skips that pick with a `fallback:` line and tries the next pick.
- Some models always run one fixed effort. If that effort is above the limit, `impl` skips the pick: `fallback: <backend> <model> runs fixed effort <x>, above limit <cap> -> next`.
- If `impl` cannot tell which effort a model runs, it skips the pick under a limit: `fallback: <backend> <model> effort cannot be checked against limit <cap> -> next`. The skip reason is `effort_unverifiable`.
- The user may allow such models with `+fixed`: `ai --implementor opencode:high+fixed`. The role text then says `opencode high (fixed-effort models allowed)`. The pick runs, and the summary has the note `effort: not checked against limit high (fixed effort allowed)`.
- Round `summary.json` has `effort.kind`: `known`, `fixed` or `unknown`. `effort.fixed_allowed` is true when the limit has `+fixed`.

### opencode (OpenCode Go plan)

| Alias | Model | Requests / 5 h (Go $10) | Effort -> variant | Score |
|-------|-------|-------------------------|-------------------|-------|
| `light` | minimax-m3 | ~3210 | always the default | 19 |
| `mid` | glm-5.3 | ~2640 | low->low, medium/high->high, xhigh/max->max | 32 (max), 23 (low) |
| `strong` | qwen3.8-max | ~162 | low->low, medium->medium, high/xhigh/max->xhigh | 34 |
| `max` | kimi-k3 | ~98 | always max | unranked (only low is published: 17) |

- Use `light` for mechanical work, `mid`+`high` for moderate work, `strong`+`medium` for real reasoning, `max`+`max` for hard work.
- `light` and `max` have no variants. Under an opencode limit, `max` runs only when the limit is `max`. `light` runs only when the limit has `+fixed`.
- Any other live Go model name works, without a provider prefix.
- deepseek-* Go models are blocked by the account region. Do not plan on them.
- No quota API. Quota shows up only as a failed round with an OpenCode `APIError`: status 429 or 402, or a rate-limit, usage-limit or balance message. Any other error, such as a full disk, is a plain failure.

### agy (Gemini plan through Antigravity)

| Alias | Model | Efforts that exist | Quota group |
|-------|-------|--------------------|-------------|
| `neon` | gemini-4-neon | low, medium, high, xhigh | Gemini Models |
| `hydrogen` | gemini-4-hydrogen | low, medium, high, xhigh | Gemini Models |
| `carbon` | gemini-4-carbon | low, medium, high | Gemini Models |
| `argon` | gemini-4-argon | low, medium, high | Gemini Models |
| `flash` | gemini-3.8-flash | low, medium, high | Gemini Models |
| `opus` | claude-opus-5-5 | low, medium, high | Claude and GPT models |
| `sonnet` | claude-sonnet-5-5 | low, medium, high | Claude and GPT models |
| `gpt-oss` | gpt-oss-120b | medium | Claude and GPT models |

- Effort picks the variant with the same name, else the nearest stronger one, else the nearest weaker one.
- A full id from `agy models` also works. Orchestrator models are refused.
- `flash` suits mechanical work. `neon` is the strongest Gemini. `neon` and `carbon` are ranked; the others are unranked, use them where they have done well before.
- The two quota groups are separate. When Gemini is out, `agy:sonnet` or `agy:opus` may still run.
- impl reads `/usage` once before the round and skips a pick whose group is empty.
- Only an explicit "authentication required" reply means auth is missing (exit 4). A timeout or an unreadable reply is `quota: unknown`, not an auth problem. The round still runs, and the summary shows `WARNING: quota: unknown (...)`.
- impl reads the model agy started from its `init` event. It compares the ids without the effort suffix (`-low` to `-max`). A different model is exit 6. It does not see a model that answered later in the round.
- If agy reports no model, the summary says `models: unconfirmed` with a WARNING, and the round can stay `ok`.

### codex (existing ChatGPT account)

- `sol` = `gpt-6.2-sol`; `astra` = `gpt-6.2-astra`. Both expose low, medium, high, xhigh and max in the orchestrator. Model and effort are separate values; model IDs have no appended effort suffix.
- Reuses the current ChatGPT login in `CODEX_HOME` (normally `~/.codex`). Run `codex login status`; if needed, `codex login` and choose ChatGPT. The orchestrator refuses API-key authentication for Codex and does not copy or rewrite credentials.
- `CODEX_BIN` can select a specific installed CLI. Account model access and supported effort values are checked at runtime. Missing tooling or unsupported capabilities fail with an actionable error rather than bypassing the sandbox.
- Children use Codex App Server with a read-only native sandbox. Writes and explicitly allowed project commands use the orchestrator's broker tools; deletion/moves, protected agent settings and repo escapes are refused.
- Under a Codex coordinator, every implementation pick, including Codex itself, goes through `impl`; native Codex subagents are not this implementer chain. If the coordinator's sandbox blocks `impl` from accessing network or state, request approval for that specific `impl` command.
- Usage follows the ChatGPT account's Codex limits. Token usage is reported separately from API billing; do not report an API-equivalent estimate as an actual subscription charge.

### deepseek (DeepSeek API, paid per token)

- `pro` = deepseek-v4-pro[1m], `flash` = deepseek-flash[1m].
- Efforts low, medium, high, max. `xhigh` runs as max.
- `flash`+`medium` for mechanical work, `flash`+`high` for moderate work, `pro`+`high` for real reasoning, `pro`+`max` for hard work.
- Needs the key in the Keychain service `deepseek-api-key`. Only DeepSeek's own API error counts as quota: status 402 (empty balance) or 429, or a result or stderr line that starts with `API Error: 402`, `API Error: 429` or `Insufficient Balance`. A report that quotes such an error is a plain failure.
- The child reads only a checked copy of its config dir's `settings.json`. Allowed fields: `permissions.deny`, `permissions.ask`, an empty `permissions.allow`, `includeCoAuthoredBy` and `$schema`. Any other field (hooks, env, apiKeyHelper and the like) or a wrong type makes `impl check` fail and stops the run, with the field named.

## Running

```
impl run <prompt-file> --pick B:M:E [--pick ...] [--repo DIR] [--allow PATTERN] [--task N] [--dry-run [--json]]
impl resume <stage-id> <feedback-file> {--pick B:M:E [--pick ...] | --saved-picks} [--allow PATTERN] [--repo DIR] [--dry-run [--json]]
impl changes <stage-id> [--live] [--repo DIR]
impl workspace <stage-id> show|publish|discard|recover [--repo DIR]
impl workspace <stage-id> publish|discard --force [--repo DIR]
impl status [<stage-id>] [--repo DIR] [--json]
impl logs <stage-id> [--round N] [--follow] [--raw] [--repo DIR]
impl stages [--repo DIR | --all] [--json]
impl prune --older-than <N>d [--repo DIR | --all] [--dry-run] [--refs]
impl check [--repo DIR]
impl usage [BACKEND | BACKEND@ACCOUNT]
impl usage [BACKEND] [--repo DIR [--include-worktrees] | --all] [--since YYYY-MM-DD] [--json]
impl plan set [--] "<title>" ["<title>" ...]
impl plan done [--] <n> [<n> ...]
impl plan show
```

- Unsure which pick will run? Add `--dry-run` first. It runs the checks, takes no lock and writes nothing.
  - If a live run holds the lock, the dry run exits 7 with `reason: lock_held` and `result: blocked by the lock`, as the real command would.
- Record the `stage_id` from the summary. `resume`, `changes`, `workspace` and `status` take it.
- After a crash or refusal: run `impl status`. It shows the stage, the lock and the safe next command.
  - With no stage id it lists the repo's last 10 stages, newest first. `--json` gives the same fields.
  - `impl resume` in its next command uses the picks and `--allow` patterns of the stage's last run or resume. Write the feedback file first. `--json` lists them in `picks` and `allow`.
  - It suggests `impl resume` only when an earlier round's work is still in the tree. When every round was dropped (quota or discard), it suggests `impl run`.
  - It suggests review (`impl changes`) only when the last round was published.
  - If a kept workspace's repo is gone, it suggests `impl workspace <stage-id> discard`.
- To look at an earlier failure: run `impl logs <stage>`. Use `--raw` only when needed. Raw logs may hold secrets.
- Cleanup: `impl stages` lists stages with their size. `impl prune --older-than 30d --dry-run` shows what would go; run it without `--dry-run` to remove them. It never removes running stages, kept workspaces or stages with an unfinished publish. It removes a stage whose round never started. It also removes a stage whose repo no longer exists, even with a kept workspace, and says `repo no longer exists`.
- `impl plan` takes everything as arguments. It needs no repo, repo lock or chain. Plan calls that run at the same time wait for each other (up to 10 s, then exit 2).
- A round can take many minutes.
  - agy: one plain command that starts with the word `impl`. No `cd`, `&&`, pipes or redirects; they are refused. Do not use the full path. Pass `--repo <absolute repo path>` to `run`, `check`, `status`, `stages`, `prune` and `usage`. `resume`, `changes`, `workspace` and `logs` take the stage id; they also accept `--repo`, which must be the stage's repo (else exit 2). `plan` takes no `--repo`. Set BypassSandbox to true: impl needs the network, the Keychain and ~/.local/state. If the command moves to the background, wait with command_status. Never start it a second time. Keep `&`, `|`, `;`, `<`, `>`, backticks and backslashes out of plan titles; the guard refuses them.
- One run per repo at a time. `run`, `resume` and `workspace publish|discard|recover` take the repo lock.
  - `status`, `changes` and `workspace show` only read. They work while another stage runs.
  - `changes` and `workspace show` print `NOTE: stage <id> is changing now` while a publish, discard or recover of that stage runs. Run them again when it ends.
  - A live owner means wait. impl exits 7 and names its command, stage, pid and start time.
  - impl removes a lock whose owner died, with a WARNING, and goes on.
  - A lock held on another host stays. impl exits 7 and names the host.
  - Exit 2 with `cannot create the lock` is a filesystem error, such as a read-only `.git`. Tell the user.
- `--allow "flutter analyze*"` lets the child run a project command. Add only commands the user allows. The built-in denies still win.
- Allow only project tools (analyzers, tests). An allowed command can still read outside the repo through `$VAR` expansion.
- A pattern with a trailing `*` allows that command with any arguments. A pattern without `*` allows only that exact command. DeepSeek, opencode and agy read it this way: DeepSeek through Claude Code permission rules, opencode as a shell glob, agy through its child guard.
- Codex reads it differently:
  - It matches the pattern with fnmatch against the whole command line. Wildcards work anywhere in the pattern.
  - Paths such as `./script`, programs inside the repo, shells, `env`, `xargs` and the other built-in denies stay denied, even with `--allow`.
  - `node` runs only as `node --test`. `python` and `python3` run only with `-m pytest` or `-m unittest`. They still need `--allow`, and inline code is denied.
  - Shell syntax in arguments is denied. `--allow` cannot add git commands beyond `status`, `diff`, `log` and `show`.

## Permission modes

- The coordinator runs in the mode chosen at start (`ai --coordinator-mode`, or the app's mode select; default auto). Never bypassPermissions.
- impl children keep their own modes: DeepSeek `acceptEdits`, agy `accept-edits`, plus the allow and deny lists.
- Codex children keep native tools read-only and use orchestrator broker tools for permitted writes and project commands. They do not inherit the coordinator's broader approval mode.
- Headless children cannot ask. Anything not allowed is denied and shows as `blocked:` or `denied:` in the summary. Add `--allow` for a project command the user allows.
- The agy child guard allows chained commands (`&&`, `||`, `|`, `;`) only when every part passes the guard and the settings allow/deny rules; redirects, `$(...)`, backticks and newlines remain denied.

## Reading the summary

Header lines: `stage_id`, `round`, `backend`, `model`, `effort` (with the variant used), `child_exit`, `status` (ok, failed, quota or foreign), `provider_status`, `reason`, `models` (the models that really ran; `unconfirmed` when the backend did not report them).
Then come notes, the report, child stderr on failure, changes this round, changes for the whole stage, `patch:` and `state:`.

- `status: foreign`: a model that is not the backend's ran. This wins over every other result. The round never falls back, even on quota.
- `provider_status`: the backend's own result (ok, failed or quota). It shows only when it differs from `status`.
- `reason`: one stable word for why the run ended. It is also in the stage `summary.json`.
  - `ok`; `child_failed`; `child_incomplete` (the child output is incomplete); `resume_mismatch` (the resume did not continue the session).
  - `child_incomplete`: the child started, but impl read no final event (startup only, a cut stream, a killed child). Resume the stage. impl continues the session when it recorded its id. `child_failed`: the final event says failure, or the child never started.
  - A line in `child.out` that is not JSON fails the round. The note `ERROR: N unparsable lines in child.out (first: ...)` shows the first one.
  - `credentials_missing`: no pick had credentials, or they were lost during the round.
  - `foreign_model`: a model that is not the backend's ran.
  - `all_quota`: every pick hit its quota.
  - `no_usable_pick`: no round could run, for mixed reasons (quota, not ready, credentials).
  - `workspace_kept`: impl could not finalize the private workspace.
  - `workspace_discarded`: `impl workspace <stage-id> discard` dropped the last round. Nothing from it is in the repo.
  - `lock_held` (dry run only): a live run holds the repo lock.
  - `interrupted`: a signal stopped impl during the round, or impl died before it recorded the end. The workspace is kept.
  - `workspace_setup_failed`: impl could not make the private copy, for example on a full disk. The round never ran (exit 2). Fix the cause, then run `impl run` again.
- `score`: the pick's score from `config/model-ranks.tsv`, or `unranked`; information only.
- `fallback: ...`: a pick was skipped (not ready, no quota) or hit its quota. Report it. An indented line under a `precheck quota` fallback gives the reset time.
- `blocked: ...` and `denied: ...` (agy): the child hit a refused action. Check what it wanted and whether the work is complete.
- `WARNING: ...`: .meta touched, denied actions, model not confirmed, an empty report, quota unknown, a file impl could not copy into the private workspace, or a git config change in the private checkout (it is not published). Look at each one.
- `ERROR: ...`: a foreign model, a resume that did not continue the session, `child output is incomplete`, a publish conflict, or a private workspace impl could not finalize. Tell the user.
- `Changed ignored files (not published, copies in <dir>):` files the round changed in git-ignored paths. impl does not publish them. Copies are in `<dir>`. Generated dirs are skipped: Unity's Library, Temp, Logs, obj, UserSettings, Build(s), .vs, .idea and generated .csproj/.sln, plus node_modules, dist, release, test-results, playwright-report, .vite, .vitest-cache, .next, .turbo and coverage. Read the list. If one matters, such as `.env`, tell the user.
- `summary.json` per round has `disposition`: `published`, `discarded`, `retained` or `refused`. `resolved` says `workspace publish` or `workspace discard` when the user settled a kept workspace.
- The stage `summary.json` has `final_status` and `published` (true when the last round was published).
  - `final_status` is `ok` only when the last round was published.
  - `kept`: the last round's workspace is kept (`workspace_kept`, exit 9). Settle it with `impl workspace`.
  - `discarded`: `impl workspace discard` dropped the last round (`workspace_discarded`). The exit code stays the round's.
  - Others: `failed`, `quota`, `foreign` and `not ready` (no usable pick). An empty or unreadable file shows as `unknown` in `impl status` and `impl stages`.
- Cost: opencode `est_go_usage_usd` (burn against the Go monthly cap); deepseek `est_deepseek_cost_usd` (at peak prices, an upper bound). If any model has no known price, the total is `unknown` (null in `summary.json`); then use `est_go_usage_priced_usd` / `est_deepseek_priced_usd` (a lower bound) and the `*_complete: false` flag; agy and codex a `tokens:` line only.
  - For spend over time, run `impl usage --repo . --since <YYYY-MM-DD>`. The default is the last 7 days. It adds up rounds per backend and model, then shows live quota.
  - Each money total keeps its basis: `estimate_go_cap`, `estimate_deepseek_peak` or `api_equivalent_not_billed`. Never add totals of different bases. `(lower bound)` means a round had no known price. For OpenCode and DeepSeek, a resumed session counts once, at its latest round.
- `summary.json` is written per round and per stage for tools; read the text summary above. A stage's `skipped[].detail` holds the precheck message, such as the reset time.
- Each pick that did not make the final round is in `skipped[]` or in the rounds. `skipped[].reason` is one of `not_ready`, `credentials_missing`, `resolve_failed`, `no_variant_within_limit`, `effort_unverifiable`, `precheck_quota`, `precheck_failed` or `quota`.

| Exit | Meaning | What to do |
|------|---------|------------|
| 0 | ok | Verify. |
| 1 | internal error in impl | Read stderr. Run `impl status`. Tell the user. |
| 2 | usage or tooling problem, or a provider this release does not support (such as Claude) | Fix the command, or tell the user what is missing. |
| 3 | repo not allowed | Stop. Tell the user. |
| 4 | credentials missing, before or during the round | Tell the user which backend. Use another one meanwhile. |
| 5 | child failed, or its output is incomplete | Read the notes, stderr and partial changes. Resume with feedback or another pick. |
| 6 | impl saw a model that is not the expected one (a model it could not see is only a WARNING) | Stop. Tell the user. The changes are not published. They stay in `<state>/checkout` as untrusted. `impl workspace <stage-id> show` lists them. |
| 7 | lock held by a live run, or by a run on another host (a dry run says `lock_held`) | Wait for that run to end, then retry. Do not remove the lock yourself. impl removes a lock whose owner died. |
| 8 | Pick does not fit the configured chain: a route outside it, picks out of chain order or a duplicate pick (named chains only), an ambiguous account, or a model the account does not allow | Pick an exact route from the chain, in chain order. |
| 9 | every pick out of quota (`all_quota`), or a private workspace is kept (`workspace_kept`, or `impl resume` refused a kept workspace), or an unfinished publish blocks the stage | See below. |
| 129, 130, 143 | impl was stopped by HUP, INT (Ctrl-C) or TERM (`interrupted`) | Tell the user. The workspace is kept. Run `impl workspace <stage-id> show`. |

On 4, 5, 6, 9, 129, 130 and 143 the summary is still printed. If impl cannot write a `summary.json`, it warns on stderr (`WARNING: could not write ...`), still prints the summary and keeps the round's exit code.

- To stop a run, send TERM to the pid that `impl status` shows. impl sends TERM to the child, and KILL after 5 s. Then it writes the summaries and exits 143. Ctrl-C works the same way and exits 130.
- If impl itself is killed hard (KILL), the child notices within a few seconds and stops too. The round then has no summary; `impl status` shows it as interrupted.
When no round could run: exit 9 only if every pick hit quota. Otherwise exit 4 if a pick lacks credentials, else 2.

## Private workspace

- Each round runs in a private copy of the repo at `<state>/checkout`. impl clones it from the user's tree. The copy has the user's uncommitted, staged, untracked and ignored files, including node_modules and build dirs.
- The user can keep working in the repo during a round. impl never takes their edits.
- When the round ends, impl compares the copy with the round's starting copy (`round-N/baseline`).
  - Not quota: impl publishes only the child's changes into the repo. Changed ignored files are not published.
  - Quota: impl discards the copy.
- Each round's patch is `round-N/changes.patch` (`round-N/reverted.patch` on quota). It is the exact record. `<state>/changes.patch` is the stage's net patch; it is built best effort.
  - If impl cannot update the stage patch, it writes `<state>/changes.patch.incomplete`. `impl changes` then warns. Use the round patches.
  - If impl cannot record a kept round, it warns and writes `round-N/evidence-incomplete` with the reason.
  - `impl changes <stage-id> --live` checks the current allowlist and takes the repo lock. It compares current files on paths in the saved stage patch to their baselines and writes `<state>/changes.live.patch`. Use the saved patches for stages that lack complete published evidence.
- impl writes no refs, config or hooks into the user's `.git`. The copy has its own `.git`.
- Protected paths are in `config/protected-paths` (`.git`, `.claude`, `.codex`, `.gemini`, `.opencode`, `.agents`, `.agent`, `_agents`, `_agent`, `.aws`, `.mcp.json`, `opencode.json`, `opencode.jsonc`, `.cursor`). Every backend denies writes to them at any depth.
  - Publish checks every changed path again, in any letter case. If one is protected, impl publishes nothing from the round. The state is `refused`, exit 9, and the notes name the paths.
  - `impl workspace publish` refuses it too. Show the paths to the user. Copy what they want by hand, or discard the round.
- A stage made before private workspaces cannot be resumed (exit 2). Start a new `impl run`. `impl changes` still shows its patch.
- A round can keep its workspace: `retained`, `refused`, or `interrupted` (impl stopped before it finished the round). `impl resume` refuses the stage then (exit 9). Settle it with `impl workspace`:
  - `impl workspace <stage-id> show` lists the round, its state, outcome, conflicts, paths and changed files. It changes nothing.
  - `impl workspace <stage-id> publish` publishes the round into the repo with the same conflict check. On a conflict it exits 9 and keeps the workspace.
  - `impl workspace <stage-id> discard` drops the round. Its diff goes to `round-N/reverted.patch` and copies to `round-N/reverted/`.
  - If impl cannot save that diff or those copies, discard keeps the workspace. It exits 9 and the state is `refused`.
  - `impl workspace <stage-id> discard --force` drops it anyway. It warns what was not saved and writes `round-N/evidence-incomplete`. Use it only when the user agrees.
  - If the repo no longer exists, discard still works and takes no lock. publish, show and recover exit 2 (`repo no longer exists`).
  - Both write `round-N/resolved`. Then `impl resume` works again.
  - publish refuses a round whose outcome is `quota` (exit 9). Discard it. `publish --force` publishes it anyway; use it only when the user says so.
  - publish warns when the round ran a foreign model or was interrupted. Publish those only when the user says so.
- A publish that was cut short leaves `round-N/journal`. It holds the user's originals and a manifest. `impl status` and `impl workspace <stage-id> show` then show `journal: unfinished publish`.
  - publish, discard and resume refuse (exit 9) and name `impl workspace <stage-id> recover`.
  - `impl workspace <stage-id> recover` puts each original back and removes each file the publish placed. It removes a placed file only if its bytes are still the same.
  - If a file changed since then, recover stops (exit 9). It changes nothing more and lists each path it could not restore. Fix that path with the user, then run recover again.
  - After recover the round is kept as before. Then publish or discard it as usual.
  - A journal with no manifest comes from an older impl. recover refuses and lists its files. Put them back by hand with the user.
- The state dir and the repo must not contain each other. `run` and `resume` refuse that (exit 2). `impl check` shows it on its `state:` line.

A round is ok only when the child shows it finished. DeepSeek needs a `result` object with subtype `success` and `is_error` false. opencode needs its last step to end with a `step_finish` whose reason is `stop`. Anything less is `failed` with `ERROR: child output is incomplete`, and the changes stay for review.

## Quota fallback

A round that failed with the backend's own quota or rate-limit error gets status `quota`. Any other failure, such as a full disk or a report that quotes an API error, gets `failed`; impl publishes its changes for review. On `quota` impl:
1. discards that round's private copy. Its diff goes to `round-N/reverted.patch`, copies of its files to `round-N/reverted/`, and changed ignored files to `round-N/ignored/`. The round never touched the user's repo. If impl cannot save them, it keeps the copy and stops with exit 9;
2. keeps the user's work and the earlier rounds;
3. runs the next pick as a new round. In `run` it gets the same prompt. In `resume`, the same backend continues its session unless a discarded round used that session; any other case gets a new session with the round-1 prompt, a "Previous rounds" note and your feedback.
   - The note says "ran on another implementer", or "ran in another session" for the same backend.
   - There is no note when no earlier round's work is left in the tree.

Exit 9 has two cases.
- All picks out of quota: nothing from those rounds is left. Tell the user the reset times from `impl usage`.
  - If no round of the stage is left in the tree, run `impl run` again later with the original prompt. That makes a new stage.
  - Use `resume` only when an earlier non-quota round's work is still there. Its prompt tells the child that work is in the tree.
- The private workspace could not be finalized. Nothing from the round was published. The child's work stays in `<state>/checkout`, and `round-N/changes.patch` holds its diff.
  - Disposition `retained`: the user changed a file the child also changed. `round-N/conflicts` lists the paths.
  - Disposition `refused`: the notes say why. Examples: a submodule commit, a new symlink that leaves the repo or points into .git, an immutable or ACL-protected target, or a copy impl could not remove.
  - `impl resume` refuses the stage while the workspace is kept. Run `impl workspace <stage-id> show` and decide with the user.
  - To keep the work: with the user, make each conflicting file in the repo match `round-N/baseline` again (save the user's edit elsewhere first). Then run `impl workspace <stage-id> publish`.
  - To drop it: run `impl workspace <stage-id> discard`.
  - Then resume as usual. After a discard the child starts a new session with the round-1 prompt and your feedback.
- A discard that fails is the same case: the fallback line says `stopped, could not discard the private workspace`.
  - The notes say `could not save the discarded changes` when impl could not save the round's diff or copies. Fix the cause (for example an unreadable file) and run `impl workspace <stage-id> discard` again.
  - If the user accepts losing what was not saved, run `impl workspace <stage-id> discard --force`.

## Verify without trusting the report

- Read `<state>/changes.patch` for the stage, or `round-N/changes.patch` for one round. Compare it to the plan line by line.
- Read every new file in full.
- Read the changed ignored files the summary lists, in `round-N/ignored/`.
- Check `git status` for anything the summary did not explain. Edits the user made during the stage show there too; they are not the implementer's.
- Check that the diff adds no comment lines.
- Run the project's own checks yourself.
  - Unity: compile through Unity MCP. Under agy, `unity-mcp` is available only in projects that set it up. With no Unity MCP, say that the compile was not verified. Never run headless Unity.
  - Others: the analyzer or tests the user allows.
- After Unity imports the changes, look at every `WARNING: .meta touched` file.
- Agent-tool stages have no impl snapshot. Note `git status` and the diff before you delegate, so you have a base.

## Below the bar

- Write itemized feedback to a new file outside the repo. Each item names the file, the defect and the expected fix.
- Make it stand alone. A new backend gets only the round-1 prompt and this file.
- Run `impl resume <stage-id> <feedback-file> --pick ... --pick ...` or use `--saved-picks` to retry the last pick list.
  - The same backend as the last real round continues its session.
  - Another backend starts fresh with the round-1 prompt, a "Previous rounds" note and the feedback. The note is left out when no earlier round's work is in the tree.
- Raise the model or the effort when a round missed things.
- Max 3 rounds per stage. Then escalate: a stronger pick, then you write it yourself.
- Agent-tool stages: feedback through SendMessage or a fresh agent. Escalate sonnet -> opus. Then write it yourself.

## After each stage

- Do not start the next stage until verification passes.
- Give the user a short status: what was delegated; backend, model and effort, and why; rounds and fallbacks; what was rejected and why; cost lines; what you could not verify.
- Never commit or push unless the user asks.
- The user's uncommitted work from before the stage is not the implementer's. The stage diff leaves it out. Do not review it as the implementer's or revert it.
