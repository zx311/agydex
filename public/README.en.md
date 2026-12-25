# AgyDex

[中文](../README.md) · **English** · [Delegation guide (Chinese)](delegation.md)

AgyDex connects **Antigravity and Codex** on Windows using your existing local client sign-ins. Split work by model strengths or available quota and adjust assignments anytime—the client you chat with acts as the **delegator**, and the other side acts as the **executor**.

## 🤝 What It Can Do

| Direction (Delegator → Executor) | Common Tasks | Safety Boundaries |
| :--- | :--- | :--- |
| **Antigravity → Codex** | Q&A, code analysis, design proposals, code/doc reviews; built-in `sub-codex` blind reviews; code edits and targeted tests after your approval. | Read-only by default. Edits and tests require explicit approval and run in an isolated copy first unless you allow direct workspace edits. |
| **Codex → Antigravity** | Q&A, code analysis, architecture design, cross-reviews; code edits and targeted verification after your approval. | Read-only by default. Automatically blocks `.env*`, private keys, credentials, and paths outside the project; edits and verification require explicit approval and default to an isolated copy. |

## 💬 How to Use

No tool names or flags to memorize—just state **who does what, what may be edited, and what "done" looks like** in **Antigravity** or **Codex**:

| Scenario | Example Prompt |
| :--- | :--- |
| **Split design & implementation** | Design the interface first, then have Codex implement it and run related unit tests in a scratch copy. Show me the diff before merging. |
| **Direct workspace edits** | Allow AGY to edit the export module directly in this workspace and run targeted checks. Leave other modules untouched; you handle full tests. |
| **Independent blind review** | Send `sub-codex` to review these changes independently. List only evidence-backed issues and repro steps; do not edit files. |
| **Docs & plain text** | Ask AGY to polish these release notes while preserving every date, number, and link, and return the full text. |
| **Reassign mid-task** | Take over the remaining steps yourself. Verify what's already done and reuse any valid test results. |
| **Sessions & dashboard** | Open the AgyDex dashboard / Reset the Codex delegated session for this project / Run a one-off high-effort review without touching the current session. |

> See the [Delegation guide (Chinese)](delegation.md) for permission guardrails, multi-step verification, session isolation, background waiting, and quota handoff details.

## ✨ Key Features

- **Flexible delegation with final verification**: The delegator frames goals and acceptance checks, reports progress between steps, and verifies the final result. If the executor hits a quota limit, the delegator can take over within your permissions.
- **Continuous yet isolated context**: Follow-ups in the same conversation reuse context and read project rules on demand, while switching conversations or access scopes stays strictly isolated.
- **Background waiting & safe recovery**: Long tasks run in the background (up to 20 minutes by default) and wait automatically without busy polling; dropped waits leave running work intact and recover safely without duplicate runs.
- **Zero-dependency setup**: Requires only Node.js `>= 22.14.0`—no `npm install`, just two commands to check your environment and configure both clients.
- **Local dashboard**: Inspect full cross-agent transcripts, live running status, model and context usage, settings, and session bindings visually.

![Delegated Sub-Conversations Dashboard](dashboard-transcripts-en.png)

## 🚀 Quick Start

### 1. Prerequisites

- **OS**: Windows 10 / 11
- **Node.js**: `22.14.0` or later
- **Official CLIs**: Official **Codex CLI** (signed in with ChatGPT) and/or **Antigravity CLI (`agy`)** installed and logged in
- **Git (optional)**: Adds automatic change summaries to follow-up turns; everything works fine without it

### 2. Download & Install

Download the latest Windows release archive `agydex-vX.Y.Z-windows.zip` (not GitHub's `Source code` archive) from [GitHub Releases](https://github.com/zx311/agydex/releases/latest) and extract it. Open PowerShell in the extracted folder and run:

```powershell
node setup.mjs doctor
node setup.mjs init
```

Once the check passes, **reopen Codex and Antigravity** and you are ready to go.

> Configuration and session data are stored in `%LOCALAPPDATA%\AgyDex\config.local.json`. Setup pins your current Node 22+ executable path automatically, so switching Node versions later with tools like `nvm` won't break either client.

## 🖥️ Local Dashboard

The first time you delegate a task, AgyDex returns a local dashboard link. You can also say "Open the AgyDex dashboard" in chat at any time.

| Tab | What You Can Do |
| :--- | :--- |
| **Delegations** | View full cross-agent transcripts, live running status, models used, reasoning effort, and context usage. |
| **Settings** | Switch default models and reasoning effort, configure dashboard launch behavior, and edit cross-project preferences. |
| **Sessions** | Inspect project session bindings and reset a project's delegated context in one click. |
| **Environment & Version** | Check your AgyDex version, look for updates and apply one-click updates (for both Release ZIP and Git source installs), inspect dependencies, and clear stale locks. |
| **Logs** | View run timestamps and statuses (metadata only—**prompts and replies are never saved**). |

**Model selection**: Both clients use their own defaults unless you select an override. Choose Codex models and reasoning effort separately. For Antigravity, select the complete entry from `agy models` and use the effort level built into that option when present. Opening the Settings view checks the model catalogs and retries automatically if loading fails; refreshing keeps your selection. Restore automatic selection and save to clear global overrides. Existing session overrides still take priority.

## 🔒 Privacy & Security

- **Local bridge, loopback only**: The bridge runs locally and the dashboard listens only on `127.0.0.1` (delegated tasks and relevant files are still sent by each official client to its model service).
- **No credential access**: Never reads or forwards `OPENAI_API_KEY`, `GOOGLE_API_KEY`, or other API key environment variables, and never copies account credentials.
- **Path validation & sandboxing**: The bridge validates submitted paths and blocks sensitive files; AGY adds a runtime guard, while Codex runtime reads are governed by its own sandbox.
- **No transcript bodies stored**: Bridge logs and session bindings keep metadata only, never your prompt text or model responses.

## 🔄 Update, Rollback & Uninstall

In the dashboard under **Settings → Environment & Version**, click **Check for updates** and then click the one-click update button when a new release is available (Release ZIP installs verify the official Ed25519 signature automatically; Git source installs run a safe `git pull --ff-only` and sync the AGY plugin—reopen Codex, Antigravity, and any standalone dashboard afterward).

For Release ZIP installs, you can also run these commands manually in PowerShell (close Codex, Antigravity, and any standalone dashboard before updating or rolling back; Git source installs can also update directly with `git pull` in the repo folder):

```powershell
$agydex = Join-Path $env:LOCALAPPDATA 'AgyDex\install\launcher.mjs'

# Check current version / check for updates
node --experimental-strip-types $agydex setup version
node --experimental-strip-types $agydex setup update

# Install update (verifies release signature; reopen both clients afterward)
node --experimental-strip-types $agydex setup update --apply

# Roll back to the previous version
node --experimental-strip-types $agydex setup rollback

# Uninstall both client integrations
node --experimental-strip-types $agydex setup uninstall

# Open the dashboard manually
node --experimental-strip-types $agydex dashboard
```

## ❓ FAQ

**1. The dashboard says disconnected after I start a new chat.**

The dashboard shuts down with the previous chat session. Just say "Open the AgyDex dashboard" in your new chat, or launch it manually in PowerShell:

```powershell
$agydex = Join-Path $env:LOCALAPPDATA 'AgyDex\install\launcher.mjs'
node --experimental-strip-types $agydex dashboard
```

(If you installed from source, run `node dashboard.mjs` inside the repository folder.)

**2. Codex hits sandbox or permission errors when editing files on Windows.**

The offline sandbox can restrict loopback access. Run checks that require local services on the host.

This usually happens when the project folder is not owned by your current Windows user. Run PowerShell as Administrator to restore ownership and reset inherited permissions:

```powershell
icacls "<project-dir>" /setowner "<your-username>" /T /C
icacls "<project-dir>" /reset /T /C
```

**3. How do I set up a dedicated directory for Codex `app-server`?**

The default setup works for most users. If you want an isolated directory for `app-server`, click **Configure isolated home & sign in** in the dashboard Settings, or run `node setup.mjs app-server` and follow the prompts.

## 🛠️ Development & Running from Source

Install from source, open the dashboard, or run the full offline test suite (fully mocked locally, **0 model quota**):

```powershell
node setup.mjs init
node dashboard.mjs
npm test
```

## 📄 License

Licensed under the [MIT License](../LICENSE).
