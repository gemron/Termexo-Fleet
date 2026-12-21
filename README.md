<p align="center">
  <img src="apps/desktop-ui/public/fleet-mark.svg" width="96" alt="Termexo Fleet logo">
</p>

<h1 align="center">Termexo Fleet</h1>

<p align="center"><strong>Local-first AI Coding Fleet Commander for Termexo</strong></p>

<p align="center">
  <strong>English</strong> · <a href="./README.cn.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/gemron/Termexo-Fleet/releases"><img alt="Version 0.1.3" src="https://img.shields.io/badge/version-0.1.3-3ec691"></a>
  <img alt="Platforms" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D4">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white">
  <img alt="Rust" src="https://img.shields.io/badge/Rust-Workspace-DEA584?logo=rust&logoColor=black">
  <img alt="Angular 22" src="https://img.shields.io/badge/Angular-22-DD0031?logo=angular">
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-58c7a0">
</p>

<p align="center">
  <a href="https://www.termexo.com/#fleet">Website Showcase</a> ·
  <a href="https://github.com/gemron/Termexo-Fleet/releases">Downloads</a> ·
  <a href="./docs/preview/PREVIEW.md">Product Preview Dossier</a> ·
  <a href="https://github.com/gemron/Termexo">Termexo Workbench</a>
</p>

---

**Orchestrate one or more [Termexo](https://github.com/gemron/Termexo) desktops as a unified, zero-black-box AI engineering fleet.**

Describe a goal once. **Termexo Fleet** grades task complexity (`L1–L4`), picks the right machine, account, and model across your connected Termexo nodes, lets parent agents autonomously spawn isolated sub-agents in Git Worktrees, recovers automatically from rate limits or provider failures, and tracks cost savings in a local SQLite ledger — while every single agent runs visibly inside real Termexo terminals and task boards.

[![Termexo Fleet Mission Control](./docs/preview/screenshots/01-mission-deck.png)](./docs/preview/PREVIEW.md)

| Zero Black-Box Execution | Difficulty-Aware `L1–L4` Routing | Autonomous Sub-Agent Swarm |
| --- | --- | --- |
| Every task and sub-agent runs inside a real Termexo PTY terminal & task board. Inspect live output or reply anytime from the slide-over drawer. | Match lightweight edits to fast low-cost models (`L1`), core features to `L2/L3`, and force cross-family heterogeneous audits on `L4`. | Built-in reverse MCP (`:7425/mcp`) lets agents submit parallel DAGs and spawn worktree-isolated child agents under strict guardrails. |

---

## Product video

<a href="https://www.termexo.com/#fleet-promo"><img src="./docs/promo/termexo-fleet-promo-cover.png" alt="Watch the 45-second Termexo Fleet product tour" width="520"></a>

[Watch the 45-second tour](https://www.termexo.com/#fleet-promo) · [Open MP4](https://www.termexo.com/assets/termexo-fleet-promo.mp4)

## Why Termexo Fleet?

Running multiple coding agents (Claude Code, Codex CLI, OpenCode, Pi Agent, Grok Build, Antigravity) across several accounts and machines quickly creates four operational bottlenecks:

1. **Overpaying on simple work** — Sending README tweaks or unit test scaffolding to flagship reasoning models burns top-tier quota unnecessarily.
2. **Manual failover & baby-sitting** — When one provider hits `429` rate limits, `402` balance exhaustion, or expired login, tasks stall until you manually switch accounts.
3. **Single-model blind spots** — Letting the same model family write and review critical concurrency or security changes misses systematic biases.
4. **Black-box orchestrators** — Headless multi-agent scripts hide live terminal state, making approvals, diffs, and mid-flight intervention painful.

**Termexo Fleet solves all four** by keeping Termexo as the transparent execution plane and adding an intelligent Rust control plane on top.

---

## Difficulty Routing (`L1–L4`) & Cost Efficiency

Termexo Fleet scores every incoming task (or respects an explicit override) across four tiers and three policy modes (`cost`, `balanced`, `quality`):

| Tier | Intent & Typical Workload | Routing Behavior | Relative Cost Unit |
| :---: | --- | --- | :---: |
| **`L1` Flash** | Typos, comments, docs, formatting, read-only repo scans | Prefers lowest-cost fast slots (e.g., DeepSeek Flash / Haiku / Mini) | `1 u` |
| **`L2` Standard** | Feature modules, bug fixes, unit & integration test suites | Balances speed, quality, and node concurrency headroom | `3 u` |
| **`L3` Deep** | Architecture refactors, concurrency/deadlock fixes, migrations | Selects top reasoning slots (e.g., Claude Opus / GPT-5.4) | `8 u` |
| **`L4` Cross-Review** | Security audits, merge gates, critical diff verification | **Automatically excludes the upstream author's model family** (e.g., Claude author → Codex reviewer) | `8 u` |

- **Self-Healing Failover**: Terminal output is continuously classified for `429 RateLimited`, `402/422 ApiError`, `AuthExpired`, and `WaitingApproval`. Failing slots enter a 5-minute cooldown while tasks automatically re-route to healthy slots and escalate difficulty (`L1 → L2 → L3`) on retry.
- **Live route forecast** shows the expected tier, node, workspace and model while you type. Expand the preview to inspect the account. Fleet rechecks availability at dispatch.

---

## Autonomous Sub-Agents & Reverse MCP (`127.0.0.1:7425/mcp`)

Termexo Fleet runs a local Streamable HTTP MCP server protected by a per-installation Bearer token stored in your OS Keyring. When a mission enables a Fleet MCP profile (injected cleanly at task level via Termexo's `mcpProfileIds`), parent agents gain 7 orchestration tools:

| Reverse MCP Tool | Purpose | Guardrail / Behavior |
| --- | --- | --- |
| `fleet_list_nodes` | Discover online Termexo nodes, OS tags, workspaces, and capacity | Authenticated via `parent_token` |
| `fleet_submit_plan` | Planner submits a multi-stage DAG (`dependsOnKeys`, tags, `L1–L4`) | Validates DAG acyclicity (Kahn's algorithm) before dispatching Stage 1 |
| `fleet_spawn_subagent` | Spawn a child agent for a scoped sub-goal | Enforces `maxDepth`, `maxConcurrency`, `maxSubagents`, duplicate-goal lock & Git Worktree isolation |
| `fleet_list_subagents` | Inspect all child agents under the current parent | Returns status, assigned node/model, branch, and error summary |
| `fleet_wait_subagents` | Block until selected child agents finish (bounded timeout) | Returns `resultSummary` and `git diff --stat` per sub-agent |
| `fleet_message_subagent` | Send follow-up instructions to a child's live Termexo terminal | Writes directly to the child PTY |
| `fleet_cancel_subagent` | Stop and cancel a runaway or obsolete child agent | Stops Termexo task and releases slot concurrency |

---

## Use Cases (Individuals & Engineering Teams)

| Scenario | Recommended Workflow | How Termexo Fleet Helps |
| --- | --- | --- |
| **Daily dev cost optimization** | Direct / Auto Difficulty (`balanced` or `cost`) | Routes routine edits to `L1/L2` and reserves `L3` for hard reasoning — saving 40%–60% vs. all-`L3` usage, verified in the Execution Ledger. |
| **High-stakes feature + audit** | Three-Stage Quality Pipeline (`Implement → Verify → L4 Review`) | Chains implementation, test verification, and mandatory cross-family `L4` security review with automatic upstream handoff context. |
| **Cross-platform multi-machine builds** | Planner DAG (`#windows` + `#macos` tags) | Connects your Windows workstation and LAN/Tailscale Mac Studio; routes backend work to `#windows` and iOS/macOS builds to `#macos` in parallel. |
| **Unattended overnight refactors** | Autonomous Swarm + Worktree Isolation + Alerts | Isolates each sub-agent in its own Git Worktree branch, auto-fails over on `429` limits, and alerts Feishu / WeCom / Slack / WeChat on completion or approval prompts. |

---

## Architecture

```mermaid
flowchart LR
    User["Developer / Commander"] --> UI["Termexo Fleet Desktop<br/>Angular 22 + Tailwind 4 + Tauri 2"]
    UI --> Core["Rust Control Plane<br/>Router · Orchestrator · SQLite · OS Keyring"]
    Core -->|"Forward MCP (Streamable HTTP + Bearer)"| NodeWin["Windows Workstation<br/>Termexo Local :7421"]
    Core -->|"Opt-in LAN / Tailscale VPN"| NodeMac["Mac Studio Builder<br/>Termexo LAN :7421"]
    NodeWin -.->|"Reverse MCP :7425/mcp<br/>fleet_submit_plan / fleet_spawn_subagent"| Core
    NodeMac -.->|"Live Terminal & Task Board Sync"| Core
    Core --> Alerts["Alerts<br/>Feishu / WeCom / Slack Webhook + Termexo WeChat"]
```

### Rust Workspace & Frontend Structure

```text
Termexo-Fleet/
├── crates/
│   ├── fleet-protocol/      # Domain models, analytics, probe & notification contracts
│   ├── fleet-connector/     # Streamable HTTP Termexo MCP client, probe & signal classifier
│   ├── fleet-router/        # L1-L4 evaluator, cross-node tag router & L4 cross-family filter
│   ├── fleet-orchestrator/  # DAG Kahn validator, guardrails, upstream handoff & Git Worktrees
│   └── fleet-mcp-server/    # Axum reverse MCP server with Bearer authentication
├── src-tauri/               # Tauri 2 runtime, SQLite ledger, OS Keyring & alert dispatcher
├── apps/desktop-ui/         # Angular 22 Mission Control UI (6 views + Ctrl+K + Terminal Drawer)
└── docs/preview/            # Product preview dossier & 2x Retina screenshots
```

---

## Interface Tour

The screenshots use preview data. Press `N` to resume a draft, `/` to search the current page, `Ctrl+K` to find a workspace by path and `?` for keyboard help. Use `Ctrl+F` inside the terminal drawer to find text, then `Enter` or `Shift+Enter` to move between matches.

| Connect a node | Assign work across machines |
| :---: | :---: |
| ![Connection setup](./docs/preview/screenshots/09-connect.png) | ![Multi-node assignments](./docs/preview/screenshots/10-multi-node.png) |

| Terminal search and replies | Agent tree and execution limits |
| :---: | :---: |
| ![Live Terminal Drawer](./docs/preview/screenshots/02-terminal-drawer.png) | ![Swarm Tree](./docs/preview/screenshots/03-swarm-tree.png) |

| Route simulation and accounts | Nodes and workspaces |
| :---: | :---: |
| ![Routing Ladder](./docs/preview/screenshots/04-routing-ladder.png) | ![Nodes and workspaces](./docs/preview/screenshots/05-fleet-topology.png) |

| Run history and metrics | Global Command Palette (`Ctrl+K`) |
| :---: | :---: |
| ![Run statistics](./docs/preview/screenshots/06-analytics-notify.png) | ![Command Palette](./docs/preview/screenshots/07-command-palette.png) |

---

## Security & Local-First Guarantees

- **Zero Cloud Lock-in**: All state (`termexo-fleet.db`), execution records, and routing policies live locally on your disk.
- **OS Keyring Secret Storage**: Termexo node Access Tokens and Fleet's reverse MCP Bearer token are stored in Windows Credential Manager / macOS Keychain / Linux Secret Service — never written in plaintext to SQLite or config files.
- **Controlled LAN / VPN Access**: Termexo's opt-in LAN mode (`allowLan: false` by default) enforces Bearer auth plus strict RFC1918 & Tailscale (`100.64.0.0/10`) Host validation to prevent DNS rebinding and block public exposure.

---

## Quick Start

### Option 1: Launch via npm (Windows, macOS & Linux)
Requires Node.js `18.18+`:

```bash
# Run directly
npx termexo-fleet@latest

# Or install globally
npm install --global termexo-fleet
termexo-fleet
```

### Option 2: Download Desktop Installers
Download from **[GitHub Releases](https://github.com/gemron/Termexo-Fleet/releases)**:
- **Windows (x64)**: `Termexo-Fleet_<version>_x64-setup.exe` (NSIS) / `.msi`
- **macOS (Apple Silicon & Intel)**: `Termexo-Fleet_<version>_macos-arm64.dmg` / `macos-x64.dmg`
- **Linux (x64)**: `.deb` (Debian/Ubuntu), `.rpm` (Fedora/RHEL), `.AppImage`

> Release & GitHub Actions publishing workflow documentation: [docs/releases.md](./docs/releases.md).

### Option 3: Run from Source

```bash
# Install frontend dependencies
npm --prefix apps/desktop-ui install

# Launch full Tauri 2 desktop app in dev mode
npm run tauri:dev

# Run frontend build & Vitest suite
npm run build
npm test

# Run Rust workspace tests (Windows MSVC toolchain)
scripts\cargo-msvc.cmd test --workspace --lib --bins

# Build production Windows installers (.exe & .msi)
npm run tauri:build
```

### Connect Your First Termexo Node (3 Steps)
1. In **Termexo**, open **Settings → AI Control (MCP)**, enable the local server, and copy its Access Token.
2. In **Termexo Fleet**, click **+ 连接 Termexo**, choose Local, LAN, or Tailscale, and enter the address and token or paste a Termexo MCP configuration. Click **测试连接**, check the workspaces and permissions, then click **保存并连接**.
3. *(Optional)* Open **MCP 接入** in the sidebar, select the local or remote option, and choose **复制 JSON**. Paste the result into Termexo **Settings → MCP Profile**. Keep the copied configuration private because it includes the full token.

---

### Run a mission on multiple machines

1. Open a project and verify the agent on each Termexo node. Use an address reachable from the controller. A loopback address connects to the controller itself unless you have configured port forwarding.
2. Select **多机协作** in **任务工作台**. Enter a shared goal and select the machines. Check each project path. Fleet suggests a workspace when its name matches uniquely. Choose the workspace yourself for other names or duplicate matches.
3. Each node receives the shared goal and its own instructions. Leave the instructions blank to run the same check everywhere. **Fleet does not synchronize files or merge changes.** Check that the revisions match before comparing test results.
4. Open **查看审批** to review a command on its original terminal. When a disconnected node returns, use **同步节点** and **重试此项** to resume just its assignment.
5. Click **复制汇总** to copy the results or **复用分工** to prepare another run. Reusing a mission only fills in the draft.

See the [multi-node test procedure in Chinese](./docs/multi-node-check.md).

---

## License

MIT — built in the open alongside [Termexo](https://github.com/gemron/Termexo).
