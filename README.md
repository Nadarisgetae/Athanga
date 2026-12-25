# Athanga

A local-first desktop AI workspace for Windows (with cross-platform CI planned for macOS and Linux) combining three modes over one shared engine:

- **Chat** — conversation with automatic retry and failover across your own API keys
- **IDE** — code editor, terminal, file tree, inline edits, and autocomplete
- **Agent** — single agents, self-managed parallel tasks, a manager mode, and an office view

Athanga is **bring your own key (BYOK)**: you connect your own provider API keys in one pool, and there are no built-in paywalls, accounts, or required backend servers.

---

## Architecture at a glance

```text
Renderer (React UI, untrusted)      Main (Electron shell, thin)
         │  MessagePort (typed RPC)         │  private control channel
         └──────────────┬───────────────────┘
                        ▼
               Core (utilityProcess, no Electron imports)
               Gateway · Context · Tools · MCP · Plugins
               Scopes · Permissions · Environments · SQLite · Vault
```

- **Untrusted UI:** the renderer cannot read files, keys, or the database directly.
- **Single engine:** Chat, IDE, and Agent modes share one Core process and one tool/permission pipeline.
- **Safety by construction:** scope check → agent tool narrowing → permission guard → isolated environment.

---

## Current status

See [PROGRESS.md](PROGRESS.md) for the live tracker and [DECISIONS.md](DECISIONS.md) for Change Requests and verified dependency choices.

| Phase                      | Status              | Summary                                                                                                        |
| -------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------- |
| **WP-00 · Foundations**    | Done (`wp-00-done`) | Monorepo, shared Zod contracts, `Redactor`, `backoff`, `tokens`, `ProcessManager`, `fake-provider`, Windows CI |
| **WP-01 · Platform shell** | Next                | Electron window, strict security baseline, preload bridge, Core supervisor                                     |
| WP-02 – WP-35              | Planned             | Core RPC, SQLite, Vault, Model Gateway, Chat, Safe Tools, Agents, IDE, Teams, Release                          |

_(Note: In-app licensing / `M24` was removed per `CR-004` — no paywalls or free trials inside the app.)_

---

## Repository layout

```text
packages/
  shared/          @athanga/shared (browser-safe contracts & pure helpers)
                   @athanga/shared/process (Node-only ProcessManager)
  fake-provider/   Local OpenAI-compatible SSE test server (6 failure modes)
DOCS/
  ATHANG_MASTER_PLAN.md              Complete build plan and gates
  Athang  Architecture Consolidation.md   Cross-module architecture audit
  Athanga All Modules FILE.md        Detailed module specs
  plans/                             Per-WP implementation plans
SKILLS FOR CODING/
  ANDREJ                             Project coding guidelines
PROGRESS.md                          Live build status
DECISIONS.md                         Change Requests & tech checks
```

---

## Prerequisites

- **Windows** (primary dev and manual test target)
- **Node.js** `>= 24.0.0` (Active LTS **Node 26** is pinned in `.nvmrc` and CI)
- **pnpm** `11.8.0`
- **Git**

---

## Quick start

Run in PowerShell from the repository root:

```powershell
pnpm install
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
```

All tests run locally against `@athanga/fake-provider` with **no real API keys and no network quota**.

---

## Key decisions

- **Product name:** `Athanga` (`.athanga/`, `ATHANGA.md`, `athanga.db`) — `CR-001`
- **Retries:** 3 retries per failure type (including daily limits) before switching to another key/provider with the same model — `CR-002`
- **AI chat titles:** enabled — `CR-003`
- **No paywalls / no free trials / no in-app licensing** — `CR-004`
- **Plain v1 UI:** black and white, standard controls, system fonts until core workflows work

---

## Workflow

Every Work Package follows a gated cycle defined in [DOCS/ATHANG_MASTER_PLAN.md](DOCS/ATHANG_MASTER_PLAN.md):

`EXPLAIN → Gate 1 → PLAN → Gate 2 → BUILD (task-by-task commits) → VERIFY → CLOSE (git tag wp-xx-done)`

Coding guidelines live in [SKILLS FOR CODING/ANDREJ](SKILLS%20FOR%20CODING/ANDREJ).
