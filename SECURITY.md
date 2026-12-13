# Security policy

## Report a vulnerability privately

On this repository's **Security** tab, choose **Report a vulnerability**. If that option is unavailable, open an issue asking for a private reporting channel without describing the problem. Wait for a private channel before sharing details. Keep vulnerability reports and proposed fixes out of public issues and pull requests.

In the private report, include the affected version or commit, macOS version, provider and role, required permissions, observed impact and minimal steps using synthetic data. Remove credentials, private code, account identifiers and personal paths. If a secret has been exposed, revoke or rotate it with its provider.

## Running sessions safely

- Allow only trusted workspace roots. Project instructions can influence agents, and approved build and test commands execute project code. Inspect changes from unfamiliar contributors before running them.
- Implementation rounds copy working files, including untracked and ignored files. Keep secrets outside the checkout. A successful round can apply edits automatically. Save your work first and review the resulting diff.
- Prompts, code and tool output can reach the selected provider. Check every account in the fallback chain before allowing a task to use it. Permission controls vary by provider and role. The [Codex broker policy](codex/README.md) applies to the Codex implementer.
- Protect the [app and stage data directories](app/README.md#data-directory). They can contain session events, local settings, patches and retained checkouts. Inspect even redacted logs before sharing excerpts.
- Keep browser mode on loopback. A launch URL can contain an access token. Avoid sharing that URL, cookies or screenshots of the address bar.
