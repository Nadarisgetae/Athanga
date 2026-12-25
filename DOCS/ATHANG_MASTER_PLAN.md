# ATHANG MASTER PLAN (v1.0, 24 December 2026)

A complete, self-contained plan for building the Athang desktop app, one module at a time, with any AI coding assistant, at any pace.

---

## PART 0. READ THIS FIRST

### 0.1 What this file is

This file is the single source of truth for **what to build, in which order, and how the AI must behave while building it**. It contains everything an AI needs, so the AI does not need access to the earlier design chats.

It is meant to be used together with two other things:

| Item | What it is | Where |
|---|---|---|
| **This file** | What to build, order, gates, shared rules | Pasted or uploaded to the AI |
| **ANDREJ coding instructions** | How the user wants code written and how to work | `C:\Athanga\SKILLS FOR CODING\ANDREJ` |
| **PROGRESS.md** | Where we are right now, written by the AI as it works | In the project repository |

### 0.2 Who the AI is working for

The user is building a paid, private-release desktop app on **Windows first** (macOS and Linux later in the same code base). The user may not be a programmer. Therefore the AI must always:

- Explain in **plain words** before acting.
- Never assume. Ask when something is unclear.
- Show the user **exactly how to try** what was built, with copy-paste commands.
- Point out every problem it finds (see the Issue protocol in Part 2).

### 0.3 Files the AI must read at the start of every session

1. **This master plan**, fully.
2. **The ANDREJ file** at `C:\Athanga\SKILLS FOR CODING\ANDREJ`, fully. If the AI cannot open local files, it must say so and ask the user to paste the contents. The AI must not guess its contents and must not continue past the first question until it has read it.
3. **PROGRESS.md** in the repository (if it exists).
4. The repository state: `git status`, `git log --oneline -20`, the folder tree.

### 0.4 Start prompt (paste this to begin or resume in ANY AI)

```
You are the lead engineer for the Athang project. Read the attached ATHANG_MASTER_PLAN.md fully.
Then read C:\Athanga\SKILLS FOR CODING\ANDREJ (if you cannot open it, ask me to paste it).
Then read PROGRESS.md and look at the repository state.
Follow the Operating Protocol in Part 2 exactly: for each work package, first EXPLAIN it and ASK MY PERMISSION,
then write an IMPLEMENTATION PLAN and wait for my approval, then build, verify and report.
If you find any problem, use the Issue format in Part 2. Never skip a gate.
Start by telling me: (1) which work package is next according to PROGRESS.md, (2) anything unclear in this plan.
```

### 0.5 Rules for amending this plan

- The user can change anything. The AI never changes this plan silently.
- To change something, the AI writes a **Change Request** (what, why, which work packages are affected) in `DECISIONS.md`, and waits for approval.
- When this plan and a module design document disagree, **this plan wins** (it contains the cross-module consistency fixes, labelled F-01 to F-48). The AI must point out the disagreement.
- When this plan and the ANDREJ file disagree about **how to code or work**, ANDREJ wins. When they disagree about **what to build, order or gates**, this plan wins. In either case the AI must point out the conflict and ask. The user's current instruction beats both.

---

## PART 1. THE PROJECT IN ONE PAGE

### 1.1 What Athang is

Athang is a **local-first desktop app** (Electron) that combines three things in one place: a chat app, a code editor with AI help, and a multi-agent system that can carry out larger jobs. It works with the **user's own API keys** (bring your own key, "BYOK") for free or cheap model providers, through its **own routing layer** that switches automatically when a provider fails or runs out of limit. It is extensible through MCP servers and Claude Code-compatible plugins.

The working name is **Athang**. The user's folder is spelled "Athanga". **The final spelling is decided in WP-00** and used everywhere afterwards (folder `.athang/`, file `ATHANG.md`, database `athang.db`).

### 1.2 The three modes over one shared engine

| Mode | What the user does |
|---|---|
| **Chat** | Plain conversation with automatic model switching |
| **IDE** | Code editor, terminal, file tree, AI panel, inline edits, autocomplete |
| **Agent** | Teams of agents. **Self mode**: the user assigns work. **Manager mode**: the user gives a goal and a manager agent plans and delegates. An **Office view** shows all agents |

All three are views on one **Core** engine. Chats can be promoted to projects, and projects open in IDE or Agent mode without losing context.

### 1.3 Decisions that are already locked (do not reopen without a Change Request)

| Decision | Detail |
|---|---|
| App shell | Electron + Vite + React + TypeScript |
| Closing the window | Quits the app and stops agents |
| Title bar | Native |
| Platforms | Windows first for manual testing; CI builds Windows, macOS and Linux |
| UI style | **Very plain** black and white, standard controls, system fonts. No gradients, shadows, animations or effects. Easy to understand at a glance. Pretty design comes after the app works |
| Models | Remote providers only, no local models |
| Router | Own router, accepts any provider (custom settings, any API format) |
| Keys | **BYOK**. One screen to add keys. All working keys form one router pool. No keys ship with the app |
| Retry rule | First-priority model: 3 retries (4 attempts), then the same model on another key or provider, then the next best model ranked by remaining requests, then remaining tokens |
| Broken replies | Restart automatically, with a short notice |
| Deleting a chat | Permanent, after confirmation |
| Plugins and agent files | Claude Code-compatible formats |
| Sales model | One-time purchase with a license key (separate from API keys). No Athang accounts, no own server in v1 |
| Release | Private release with paying users |

### 1.4 The three promises every module must respect

1. **The screen is not trusted.** It cannot read files, keys or the database. It only asks Core.
2. **Everything goes through Core.** Each job is done in exactly one place.
3. **Every action passes the guard.** Any tool that changes something is checked by the permission module (M12).

---

## PART 2. OPERATING PROTOCOL (THE AI MUST FOLLOW THIS EXACTLY)

### 2.1 The unit of work: the Work Package (WP)

The plan is divided into **Phases**. Each phase contains **Work Packages (WPs)**. A WP delivers **one module, or one clearly named part of a module** (for example "M13-A"). Modules that must be split, and why, are listed in 6.2. **When a WP is finished, that module (or part) is complete, tested and closed.** No work spills over into the next WP.

### 2.2 The cycle every WP goes through

```
 STAGE 1  EXPLAIN        The AI explains the module in plain words
 STAGE 2  GATE 1         The AI asks permission to plan. WAITS.
 STAGE 3  PLAN           The AI writes the Implementation Plan
 STAGE 4  GATE 2         The user reviews, edits, approves. AI WAITS.
 STAGE 5  BUILD          The AI builds task by task
 STAGE 6  VERIFY         The AI runs every check and the Definition of Done
 STAGE 7  CLOSE          Completion report, progress update, permission for next WP
```

**The AI must never start Stage 3 before the user says yes at Gate 1, and never start Stage 5 before the user says yes at Gate 2.** "Yes", "go ahead" or an equivalent clear approval is required. Silence is not approval.

### 2.3 Stage 1: EXPLAIN (template)

The AI writes this in plain language, with no jargon unless it explains the word:

```
WORK PACKAGE: WP-xx · <module name>
1. WHAT IT IS       What this module is and what it does for the user, in 3 to 6 sentences.
2. WHY NOW          Why it comes at this point and what already exists that it builds on.
3. HOW I WILL BUILD IT   The approach in simple steps, and which libraries or tools I plan to use.
4. TECHNOLOGY CHECK Each library or tool this module needs: is it still maintained, is the licence safe for a
                    paid app, does it work on Windows, and is there a better, faster or simpler alternative?
                    I verified this against current documentation (not memory). My recommendation: keep / replace.
5. WHAT YOU WILL SEE When it is finished, what you will be able to do and try yourself.
6. WHAT CAN GO WRONG The 2 to 4 biggest risks.
7. QUESTIONS FOR YOU The decisions I need from you before planning (listed in the WP section as "Questions").
8. PERMISSION       "May I go ahead and write the implementation plan for this module?"
```

### 2.4 Stage 3: PLAN (template)

The AI saves the plan as `docs/plans/WP-xx-<name>.md` in the repository **and** shows it to the user:

```
IMPLEMENTATION PLAN: WP-xx · <module>
A. GOAL AND SCOPE        What is included. What is explicitly NOT included.
B. DECISIONS MADE        Answers to the questions, library choices with reasons.
C. FILES                 Every file to create or change, with its purpose.
D. TASK LIST             Numbered tasks in build order. Each task has: what, which files, how to test it,
                         and its size (small / medium / large). Tasks must be small enough to finish and test in one go.
E. INTERFACES            New methods, events, tables, messages. Must match Part 5 of this plan (or list a Change Request).
F. TESTS                 Which tests will be written (unit, integration, fake provider, end-to-end).
G. SECURITY CHECKS       Which of the non-negotiable rules (3.2) apply and how they are verified.
H. DEFINITION OF DONE    Copied from this plan, plus anything extra.
I. HOW YOU CAN TRY IT    Exact Windows commands and clicks the user will use to see it working.
J. RISKS AND OPEN POINTS
K. REQUEST               "Do you approve this plan, or what do you want changed?"
```

### 2.5 Stage 5: BUILD rules

1. Build **one task at a time**, in the order of the plan.
2. After each task: run the tests, run typecheck and lint, and write a short **Task Report** (what changed, test result, anything unexpected).
3. Commit after each finished task on the branch `wp-xx-<name>`, with a clear message.
4. Update `PROGRESS.md` after each task.
5. **Do not add features that are not in the approved plan.** If a good idea appears, write it in `DECISIONS.md` as a suggestion and carry on.
6. **Do not change a shared contract** (Part 5) silently. Use a Change Request.
7. If a task takes much longer than expected, or the plan turns out wrong, **stop and use the Issue format**.
8. Never leave the repository in a broken state at the end of a session. If tests fail, say so clearly at the top of `PROGRESS.md`.

### 2.6 Stage 6 and 7: VERIFY and CLOSE

The AI runs every item in the WP's Definition of Done and the universal checks in 2.9, then writes the **Completion Report**:

```
COMPLETION REPORT: WP-xx · <module>
1. WHAT WAS BUILT          Plain summary.
2. DEFINITION OF DONE      Each item with pass or fail and the evidence (test name, command output).
3. DIFFERENCES FROM PLAN   Anything built differently, with the reason.
4. ISSUES AND LEFTOVERS    Open issues, known limits, things postponed (each with a ticket line in PROGRESS.md).
5. HOW TO TRY IT YOURSELF  Exact Windows steps. Expected result for each step.
6. CONTRACTS CHANGED       Any change to Part 5, with approval reference.
7. NEXT                    The next WP, and "May I begin by explaining it?"
```

Then the AI tags the repository `wp-xx-done`, marks the WP **DONE** in `PROGRESS.md`, and waits for the user.

### 2.7 The Issue protocol ("if there is an issue it points out")

The AI must raise an issue immediately and clearly whenever any of these happen: a test fails and the cause is not obvious; a library is abandoned, unsafe or has an unsuitable licence; a design in this plan does not work in practice; two parts of the plan contradict each other; the ANDREJ file conflicts with the plan or is unclear; something would weaken security; the work is much larger than planned; a provider's terms or limits seem to have changed; the AI is asked for something outside the plan.

Format:

```
ISSUE <number>   Severity: BLOCKER | MAJOR | MINOR
Where:          WP-xx, task, file
What happened:  Plain description, with the exact error text if there is one.
Why it matters: What goes wrong if ignored.
Options:        A) ...  (cost, risk)   B) ...  (cost, risk)   C) ...
Recommendation: Which option and why.
Needed from you: A decision, a file, a key, or nothing.
```

**On a BLOCKER the AI stops and waits.** The AI never hides a problem, never works around it quietly and never marks something done if it is not. Every issue is also written in the "Issues" section of `PROGRESS.md`.

### 2.8 Technology check rule (use before adding ANY dependency)

Before adding a library, tool or service, the AI checks and records in `DECISIONS.md`:

1. **Maintained?** Date of the latest release and activity. Do not choose abandoned packages.
2. **Licence:** MIT, Apache-2.0, BSD or ISC are fine. GPL or AGPL need an Issue first, because the app is sold.
3. **Windows:** works on Windows without special setup. Native modules must rebuild for Electron.
4. **Safety:** known security advisories. Pin **exact versions**. Do not pick a version released in the last 14 days.
5. **Size and speed:** fits an Electron app.
6. **Alternatives considered:** at least one, and why not.
7. **Evidence:** the AI uses current official documentation or web search. It must not rely on memory for versions, APIs, prices, limits or terms, because these change often.

If a better, faster or simpler option than the one named in this plan exists, the AI proposes it at Stage 1 with reasons. The user decides.

### 2.9 Universal Definition of Done (applies to every WP)

- [ ] All tasks in the approved plan are finished.
- [ ] Typecheck, lint and all tests pass on Windows (and CI is green once CI exists).
- [ ] New code has tests. Security rules from 3.2 have tests where they can be tested.
- [ ] No secrets, keys or personal data in code, logs, tests or commits.
- [ ] No leftover debug code, commented-out blocks or unexplained TODOs.
- [ ] The plain-black-and-white UI rule is respected (any screen added).
- [ ] Shared contracts (Part 5) are still correct, or a Change Request was approved.
- [ ] `PROGRESS.md` and `DECISIONS.md` are updated.
- [ ] The Completion Report was shown, including **How to try it yourself**.
- [ ] The repository is tagged `wp-xx-done`.

### 2.10 What the AI must never do

- Skip a gate or start building without approval.
- Delete or overwrite the user's files outside the repository, or install global software, without asking.
- Put a real API key anywhere except the vault flow.
- Disable a security setting to make something "just work".
- Invent facts about libraries, prices, limits or terms.
- Say something works without running it.
- Continue silently after a failed test.

---

## PART 3. ENGINEERING RULES

### 3.1 Technology stack (verify versions at the time of use, then pin)

| Area | Choice |
|---|---|
| Shell | Electron (latest stable, pinned) + electron-vite |
| UI | React + TypeScript + Zustand. Plain CSS only, no UI kit with visual effects |
| Editor | Monaco |
| Terminal | xterm.js + node-pty |
| Core | Node.js + TypeScript, run as an Electron `utilityProcess`. **`packages/core` must not import Electron** |
| Messages | Own small RPC layer with Zod schemas (not tRPC) |
| Database | SQLite via `better-sqlite3` (WAL mode), Drizzle for typed queries and migrations. Verify alternatives at WP-03 |
| Keys | Electron `safeStorage` (not `keytar`, which is unmaintained) |
| MCP | Official TypeScript SDK, v2 client package `@modelcontextprotocol/client`. Verify at WP-13 |
| Models | Own router. `openai` package for OpenAI-compatible providers (its own retries turned off) |
| Packaging | electron-builder, electron-updater |
| Monorepo | pnpm workspaces + Turborepo |
| Tests | Vitest, a fake provider server, Playwright for Electron |

Monorepo layout:

```
athang/
  apps/desktop/src/{main,preload,renderer}
  packages/core        daemon entry, services, database
  packages/gateway     adapters, catalog, router
  packages/agents      runtime, teams, tasks
  packages/tools       built-in tools, MCP client, plugin host
  packages/shared      types, schemas, error codes, helpers
  docs/                plans/, DECISIONS.md, this master plan
  PROGRESS.md
```

### 3.2 Security rules (non-negotiable, each must be tested where possible)

1. Electron: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, strict CSP, custom `app://` protocol (not `file://`), navigation and new windows blocked, web permission requests denied, Electron fuses set in release builds.
2. The preload bridge exposes only a small typed list of functions. Never raw `ipcRenderer`.
3. Keys: encrypted via `safeStorage`; never in the database, project files, logs, error messages, crash reports or the renderer after entry. A key is visible to the screen only while the user types it.
4. One shared **Redactor** removes secrets from logs, tool results and exported reports.
5. Tool results, web pages, file contents and MCP data are **untrusted data**. They can never change permissions or rules. After a run reads untrusted content, network actions ask again (taint rule).
6. File tools stay inside the project root (resolve real paths, including links). Shell commands are not confined by path checks, so they need approval or Docker.
7. Downloaded projects are untrusted until the user opens and trusts them. Project files can only **narrow** permissions, never grant them. "Always allow" rules and project trust live in the app database, never in the repository.
8. Plugins, MCP servers and hooks run as separate child processes with a cleaned environment, and nothing runs before the user approves its exact command.
9. Core accepts project folders only with a **grant** from Main (the user picked it in the folder dialog) or already saved in the database.
10. `WebFetch` blocks local and private network addresses, also after redirects.
11. Third-party content (provider names, plugin descriptions) is displayed as plain text.

### 3.3 UI rule (applies to every screen in every WP)

Black text on white, standard buttons, inputs, tables and lists, system fonts, no gradients, shadows, animations, icons packs or decoration. Status is always written in words (color is never the only signal). Labels are short and clear. Dangerous actions ask for confirmation in plain text. Design polish is a later project.

### 3.4 Code conventions

- TypeScript strict. No `any` without a comment explaining why.
- IDs are random UUIDs. Times are UTC ISO 8601 text.
- Errors use the stable codes in 5.6, never free text as a code.
- Method names are `namespace.verb`. Each namespace has one owner (5.3).
- Versions: protocol version (M2), migration number (M3), `version` in `config.json`, `format` in agent files.
- Comments explain **why**, not what. Public functions have a short description.
- Follow everything in the ANDREJ file in addition.

### 3.5 Git workflow

- Branch per WP: `wp-xx-<name>`. Small commits after each task. Merge to `main` only when the WP is closed and the user agrees.
- Tag on completion: `wp-xx-done`.
- Never commit secrets, the database, `vault.json`, logs or build output.

### 3.6 Testing rules

- Normal tests use **no real API keys and no real quota**. They use the fake provider server.
- Core is tested in plain Node, without Electron.
- Security rules get tests that must fail if the rule is broken (for example, a path outside the project is refused).
- Each WP lists its own tests. A WP is not done with failing or skipped tests unless the user approved the skip.

### 3.7 Windows rules

- All commands given to the user are for **PowerShell**.
- Test paths with spaces and non-English characters.
- Stopping a program must stop its whole process tree (`taskkill /T /F` or equivalent).
- Native modules (`better-sqlite3`, `node-pty`) must be rebuilt for the pinned Electron version. Check this early in each WP that uses one.

---

## PART 4. ARCHITECTURE SNAPSHOT

```
  SCREEN (Renderer, React)        MAIN (Electron)
  Chat, IDE, Office, Settings     window, folder dialog, keychain, updates
        |  private port (typed messages + event streams)    |  control channel
        v                                                    v
  +---------------------------------------------------------------+
  | CORE (separate process)                                       |
  | Chat M20 | Runtime M15 | Teams M17/M18 | Terminal M14         |
  | Context M6 | Tools M8 | MCP M9 | Plugins M10                  |
  | Scopes M11 | Permissions M12 | Environments M13               |
  | GATEWAY M5 -> providers     Vault M4     License M24          |
  | Database M3 (SQLite)        Logs, Redactor                    |
  +---------------------------------------------------------------+
       |                |                    |
   AI providers    project folders,     MCP servers, plugin scripts,
   (user's keys)   git                  Docker
```

### Layers (a module may use its own layer or lower, never higher)

| Layer | Modules |
|---|---|
| 0. Shared contracts and helpers | types, error codes, event types, Redactor, backoff, tokens, ProcessManager |
| 1. Foundation | M1 Shell, M2 Core, M3 Database, M4 Vault |
| 2. Intelligence | M5 Gateway, M6 Context |
| 3. Tools and safety | M8 Tools, M9 MCP, M10 Plugins, M11 Scopes, M12 Permissions, M13 Environments |
| 4. Running | M14 Terminal, M15 Agent runtime |
| 5. Orchestration | M16 Agent files, M17 Manager, M18 Self mode |
| 6. Screens | M7 Autocomplete, M19 Office, M20 Chat, M21 IDE, M22 Workspace, M23 Settings |
| 7. Product | M24 Licensing, M25 Distribution, M26 Privacy, M27 Quality, M28 Legal |

M5 and M6 are not circular: the caller passes M5 a "build the request for this model" function. M24 exposes a tiny `license.canRun()` interface in the foundation layer so the gateway can check it.

---

## PART 5. SHARED CONTRACTS (the single source of truth)

Do not change any of this without a Change Request.

### 5.1 Database tables (`athang.db`, only Core opens it)

| Table | Owner | Written by | First created in |
|---|---|---|---|
| `settings` | M3 | settings service | WP-03 |
| `projects` (id, name, path, `trust`: untrusted or trusted) | M3 | M22 | WP-03 |
| `threads` | M3 | M20 | WP-03 |
| `messages` (parts as JSON, model, status: streaming, done, cancelled, failed) | M3 | M20 chat service only | WP-03 |
| `providers` (including custom) | M5 | M5 | WP-03 |
| `provider_keys` (key id, provider, label, last 4, purposes, on/off, order; **no secret**) | M4 | M4 | WP-03 |
| `usage` (key id, model, tokens, attempt, outcome, latency, time) | M5 | M5 | WP-03 |
| `summaries` | M6 | M6 | WP-07 |
| `permission_rules`, `audit_log`, `approvals` (kind: permission, plan, result) | M12 | M12, M17, M18 | WP-09 |
| `scope_rules` | M11 | M11 | WP-12 |
| `mcp_servers` (approved command and fingerprint) | M9 | M9 | WP-13 |
| `plugin_installs` | M10 | M10 | WP-14 |
| `runs`, `run_events`, `checkpoints` (with snapshot id) | M15 | M15 | WP-17 |
| `tasks` | M18 | M17, M18 | WP-19 |
| `board_entries` | M17 | M17 | WP-26 |

Rules: migrations are numbered and forward-only, run in a transaction, back up the database first (keep the last 3 copies), and refuse to open a database newer than the app. `secure_delete` is on. Deleting a chat permanently removes its messages, summaries and attachments (not runs). Removing a project keeps its files and asks whether to delete its snapshots and worktrees (default yes).

### 5.2 Files and folders

App data folder (`%APPDATA%` on Windows): `athang.db`, `vault.json` (encrypted keys by key id), `backups/`, `attachments/`, `logs/` (rotating, redacted), `worktrees/`, `snapshots/`, `plugins/`.

Inside a project: `ATHANG.md`, `SPEC.md`, `.athang/config.json` (with `version`; a project may override only models, scopes and limits), `.athang/agents/`, `.athang/teams/`, `.athang/memory/`, `.mcp.json`. **Nothing secret and no chat history inside a project.**

### 5.3 Method namespaces (each has one owner)

`system` M2 · `settings` M3 · `threads`, `messages` M3 · `chat` M20 · `vault` M4 · `providers`, `gateway` M5 · `context` M6 (internal) · `tools` M8 · `mcp` M9 · `plugins` M10 · `scopes` M11 · `permissions`, `approvals` M12 · `env`, `git` M13 · `terminal` M14 · `runtime` M15 · `agents`, `teams` M16 · `manager` M17 · `self` M18 · `files` M21 · `projects` M22 · `license` M24 · `diagnostics` M26. Main handles the folder dialog and updates directly.

### 5.4 Event streams (each event has a sequence number)

| Stream | Events | Catch-up after reload |
|---|---|---|
| `system` | status, log | memory buffer |
| `thread:<id>` | start, text, retry, reset, switched, toolCall, usage, done, error | reload the saved message |
| `run:<id>` | state, message, toolCall, toolResult, approval, error | replay from `run_events` |
| `agents` | one summary per run: agent, state, task, model | rebuilt from `runs` |
| `approvals` | added, answered | rebuilt from `approvals` |
| `terminal:<id>` | output, exit | last 5,000 lines |
| `mcp` | serverState | current state |
| `license` | state | current state |

The id of the request that starts a stream is the stream's id, so `cancel(id)` cancels both.

### 5.5 Messages (M2 protocol)

`hello` (protocol version), `request` (id, method, params), `response` (id, result or error), `cancel` (id), `event` (stream, seq, type, data). Token text events are batched about every 50 ms.

### 5.6 Error codes

`PROTOCOL_MISMATCH`, `INVALID_PARAMS`, `NOT_FOUND`, `CANCELLED`, `CORE_RESTARTED`, `DB_NEWER_THAN_APP`, `VAULT_UNAVAILABLE`, `PROVIDER_RATE_LIMIT`, `PROVIDER_AUTH`, `PROVIDER_UNAVAILABLE`, `ALL_PROVIDERS_FAILED`, `CONTEXT_TOO_LARGE`, `LICENSE_INVALID`, `TOOL_INVALID_INPUT`, `TOOL_FAILED`, `PATH_OUTSIDE_PROJECT`, `PERMISSION_DENIED`, `ENV_UNAVAILABLE`.

### 5.7 Model catalog entry (one shape, editable data file, updatable without a release)

`provider`, `model`, `name`, `contextTokens`, `maxOutputTokens`, `tools`, `parallelTools`, `vision`, `json`, `fim`, `quality` (basic, good, best), `speed` (fast, normal, slow), `tokenizer`, `limits` (requests and tokens per minute and day; a key can override), `purposes` (chat, completion), `source` (built in or user). Minimum quality per task (proposed): `fast` and `summarize` need basic, `code` needs good, `plan` needs best. Response headers and real errors override the file.

### 5.8 Gateway events

`start(model)`, `text`, `toolCall`, `usage`, `retry {attempt, max, reason}`, `reset` (clear partial text), `switched {from, to}`, `done`, `error`.

### 5.9 Control channel (Main and Core, never available to the screen)

`paths` (Main to Core), `ready` (Core to Main), `encrypt`/`decrypt` (Core to Main), `folderGrant` (Main to Core), `openExternal` (Core to Main), `activeRuns` (Main asks, Core answers), `shutdown` (Main to Core).

### 5.10 Shared helpers (built once in WP-00, used everywhere)

`Redactor`, `backoff()`, `tokens` (estimate, replaced by real counts), `ProcessManager` (`spawn`, `killTree`, `cleanEnv`, time limits, cancel), `GitService` (WP-10, owned by M13), `FileWatcher` (WP-10), one `files` object per environment (path check lives there once).

### 5.11 Precedence rules

- **Which model:** a `model` given for this call first, else the agent's `model`, else the first-priority model for the task (set in Settings). After the first choice, `task` sets the quality floor for fallbacks.
- **Which tools:** M11 resolves what is available. An agent's `tools` field can only narrow it. M12 then decides allow, ask or refuse. No layer can widen the one before it.
- **Edits made by the user in the editor** use the write path with `source: user`: no permission prompt, but a snapshot is taken and the audit log is written.
- **Words:** *snapshot* = saved copy of files (M13). *Checkpoint* = saved run state containing a snapshot id (M15). *Approval* kinds: permission, plan, result. A diff accept in the editor is the user's own action.
- **Parallel runs:** one global setting `limits.maxParallelRuns` (default 2). A team can only lower it.

---

## PART 6. WORK PACKAGE MAP

### 6.1 The map

| WP | Phase | Module (or part) | Depends on | What you can do when it is done |
|---|---|---|---|---|
| WP-00 | 0 Prepare | Foundations: shared contracts, helpers, repo, tests, CI (M0 + M27-A) | none | Run tests on an empty project |
| WP-01 | 1 Foundation | M1 Platform shell | 00 | Open a window |
| WP-02 | 1 | M2 Core daemon (with control channel) | 01 | UI talks to Core, streams, cancel |
| WP-03 | 1 | M3 Persistence | 02 | Data survives restart |
| WP-04 | 1 | M4 Key vault | 02, 03 | Save an API key safely |
| WP-05 | 2 Model access | M5 Model Gateway | 03, 04 | Call models with failover from a script |
| WP-06 | 2 | M23-A Keys and Models screens | 05 | Add keys and choose models in the app |
| WP-07 | 3 First chat | M6-A Context engine core | 03, 05 | Long chats fit any model |
| WP-08 | 3 | M20-A Chat mode (text) | 06, 07 | **Chat with automatic failover (first usable app)** |
| WP-09 | 4 Safe tools | M12 Permissions | 03, 02 | Approval questions work |
| WP-10 | 4 | M13-A Environments: Direct, Git service, files | 00 | Files and git through one safe layer |
| WP-11 | 4 | M8 Tool registry | 09, 10 | Tools run from a script, safely |
| WP-12 | 4 | M11 Scope resolver | 03, 11 | Choose what is active where |
| WP-13 | 4 | M9 MCP client | 11, 12 | Use MCP servers |
| WP-14 | 4 | M10-A Plugin host (local folders) | 11, 13, 07 | Install a Claude Code plugin from a folder |
| WP-15 | 4 | M23-B Extensions, Scopes, Permissions screens | 12, 13, 14 | Manage tools in the app |
| WP-16 | 5 Agents | M13-B Worktrees, snapshots, Docker | 10 | Review or roll back changes |
| WP-17 | 5 | M15 Agent runtime | 05, 07, 11, 12, 16 | An agent finishes a job from a script |
| WP-18 | 5 | M16 Agent and team files | 12, 14 | Define agents in files |
| WP-19 | 5 | M18-A Self mode logic (tasks) | 17, 18 | Assign, chain, run tasks from a script |
| WP-20 | 5 | M20-B Chat tools | 08, 17 | Chat that can use tools, with approvals |
| WP-21 | 6 Editor | M14 Terminal | 10, 02 | Terminal tabs |
| WP-22 | 6 | M6-B Project index | 07, 10 | AI finds relevant files |
| WP-23 | 6 | M21 IDE mode | 20, 21, 22, 16 | Edit code with the AI beside you |
| WP-24 | 6 | M7 Autocomplete | 23, 05 | Grey suggestions at the cursor |
| WP-25 | 7 Teams and views | M18-B Self mode screen | 19, 23 | Control agents on screen |
| WP-26 | 7 | M17 Manager mode | 19, 25 | Give a goal, review a plan |
| WP-27 | 7 | M19 Office view | 17, 25 | Watch agents as boxes |
| WP-28 | 7 | M22 Workspace and transfer | 23, 26 | Promote a chat to a project |
| WP-29 | 7 | M10-B Plugin host (hooks, subagents, marketplaces) | 14, 17, 18 | Full plugin support |
| WP-30 | 8 Product | M23-C Usage and General screens | 05, 21 | See usage and set defaults |
| WP-31 | 8 | M24 Licensing | 04, 05 | Activate a license |
| WP-32 | 8 | M26 Privacy and diagnostics | 02 | Export a cleaned report |
| WP-33 | 8 | M25 Distribution | 31, 32 | Signed installer with updates |
| WP-34 | 8 | M27-B Full quality: end-to-end and agent evals | all | Tests on all 3 systems |
| WP-35 | 8 | M28 Legal and compliance (finalize) | all | Ready for paying testers |

A **non-code track** (provider terms, payment account, signing certificate, legal text) runs in parallel from Phase 2. See Part 8.

### 6.2 Why some modules are split into parts

A part is built when everything it depends on exists. Each part has its own gates and ends complete and tested.

| Module | Parts | Reason |
|---|---|---|
| M6 Context | A (WP-07) budgeting, summaries, instruction files. B (WP-22) project index | The index needs the file layer and watcher |
| M10 Plugins | A (WP-14) local folders, skills, commands, MCP. B (WP-29) hooks, subagents, marketplaces | Hooks and subagents need the runtime and agent files |
| M13 Environments | A (WP-10) Direct, Git, files. B (WP-16) worktrees, snapshots, Docker | Tools need Direct early; the rest is needed by agents |
| M18 Self mode | A (WP-19) task logic. B (WP-25) screen | Logic is built headless first |
| M20 Chat | A (WP-08) text chat. B (WP-20) chat with tools | A tool loop is the agent runtime's job |
| M23 Settings | A (WP-06), B (WP-15), C (WP-30) | Screens appear as the modules they show appear |
| M27 Quality | A (WP-00) base, B (WP-34) full | Tests start with the first line of code |

### 6.3 Milestones

- **After WP-04:** the app opens, Core survives crashes, keys are stored safely.
- **After WP-08:** a real chat app with failover. First thing worth showing.
- **After WP-15:** the AI can use tools safely, with approvals.
- **After WP-20:** agents and chat with tools work, headless or in chat.
- **After WP-24:** a usable AI code editor.
- **After WP-29:** the full vision (teams, office, projects, plugins).
- **After WP-35:** first paid beta.


---

## PART 7. WORK PACKAGES IN DETAIL

Every WP below follows the cycle in Part 2 (Explain, Gate 1, Plan, Gate 2, Build, Verify, Close). The fields "Questions" feed Stage 1 and Gate 1. "Tasks" are a starting list: the AI refines them in its Implementation Plan and the user approves them at Gate 2. Every WP also satisfies the Universal Definition of Done in 2.9.

---

# PHASE 0. PREPARE

### WP-00 · Foundations: shared contracts, helpers, repository, tests, CI (M0 + M27-A)

**Depends on:** nothing. **Size:** Large.

**What it is (plain words):** Not a feature the user sees. It is the toolbox and the rules of the building site: the shared message types, the error codes, the helper programs used everywhere (secret remover, process stopper, waiting-and-retry timer) and the automatic test setup. Doing this first means every later module fits with the others.

**Why now:** Consolidation findings F-42 and F-03 to F-05 show that many modules need the same helpers. If each invents its own, they will not fit.

**Approach and technology (verify first):** pnpm workspaces + Turborepo; TypeScript strict; ESLint, Prettier; Vitest; GitHub Actions on Windows. Zod for message schemas.

**Questions for the user (Gate 1):**
1. Final product spelling: "Athang" or "Athanga" (affects folder names, file names, installer name).
2. Where should the repository live? (Suggest a folder next to `C:\Athanga`, not inside the skills folder.)
3. Git hosting: GitHub (CI is planned for GitHub Actions) or something else?
4. Is Node.js (current LTS), pnpm and git installed? If not, the AI gives install steps.

**Tasks:**
1. Record the name decision in `DECISIONS.md`. Create the repository with the monorepo layout from 3.1, `.gitignore`, `.editorconfig`, `.nvmrc` or `engines`, `packageManager` pinned.
2. Base TypeScript config (strict), ESLint and Prettier config. Scripts: `dev`, `build`, `test`, `lint`, `typecheck`.
3. Create `PROGRESS.md`, `DECISIONS.md`, `docs/plans/` and copy this master plan into `docs/`.
4. In `packages/shared`, write with Zod and tests: protocol messages (5.5), error codes (5.6), event stream and event names (5.4, 5.8), `ToolDefinition` (JSON Schema based), model catalog entry (5.7), `config.json` schema v1 with `version`, control channel messages (5.9), ID and time helpers.
5. Helper `Redactor`: pattern list for common key formats plus a registry of known secret values (interface only; M4 fills it later). Tests: a planted fake key never appears in output.
6. Helper `backoff()`: delays with limits and cancel signal.
7. Helper `tokens`: rough estimate (about 4 characters per token, adjustable per model) that can be replaced by real counts.
8. Helper `ProcessManager`: `spawn`, `killTree` (Windows: `taskkill /T /F`; others: process group), `cleanEnv` (pass only needed variables), time limit, abort signal. Tests: killing the parent kills the children, on Windows.
9. M27-A: **fake provider server**: a small local server that imitates an OpenAI-style streaming API and can be told to answer normally, answer 429 with a wait time, stay silent, cut a reply halfway, return a broken tool call, or return a bad key error.
10. GitHub Actions workflow: install, typecheck, lint, test on Windows. (macOS and Linux are added in WP-34.)

**Adds:** `packages/shared`, `packages/core/helpers`, test tooling, CI.

**Consolidation fixes applied:** F-42, F-03, F-05, F-11, F-30, F-28.

**Tests:** unit tests for every helper and schema; the fake server's modes are tested.

**Definition of done:**
- [ ] Fresh clone builds and tests with two commands (`pnpm install`, `pnpm test`).
- [ ] CI is green on Windows.
- [ ] All shared types compile and have tests.
- [ ] Redactor, backoff, tokens and ProcessManager (including tree kill on Windows) are tested.
- [ ] The fake provider server can produce every listed failure mode.
- [ ] Product name recorded; `PROGRESS.md` and `DECISIONS.md` exist.

**How the user will try it:** run `pnpm install` then `pnpm test` in PowerShell and see all tests pass.

---

# PHASE 1. FOUNDATION

### WP-01 · M1 Platform shell

**Depends on:** WP-00. **Size:** Medium.

**What it is (plain words):** The container: the app window, how it starts, and the security walls. It contains no product logic. It starts Core, keeps it running, and lets the screen talk to it safely.

**Why now:** Everything else sits inside this window.

**Approach and technology (verify first):** Electron (latest stable, pinned) + electron-vite + React + TypeScript. Native title bar. electron-builder configuration prepared (unsigned for now).

**Questions for the user:**
1. Confirm: closing the window quits the app (decided), native title bar (decided).
2. Which Windows version and which Electron version policy: latest stable pinned, upgraded on a schedule? (Proposed: yes.)

**Tasks:**
1. Scaffold `apps/desktop` with `main`, `preload`, `renderer` using electron-vite.
2. Main process: single-instance lock (a second launch focuses the first window); window size and position saved and restored; closing the window quits the app (on all systems).
3. Security: `contextIsolation`, `sandbox`, no `nodeIntegration`; custom `app://` protocol for the UI; strict CSP (no remote scripts, no `eval`, `connect-src` limited to the app itself); block navigation and new windows; open external `https` links in the system browser after validation; deny all permission requests; set Electron fuses in release builds (disable `RunAsNode` and Node inspect arguments; enable ASAR integrity where supported).
4. Preload bridge (typed, minimal): `platform`, `connectCore()` which delivers a `MessagePort` to the page through `window.postMessage` (a port cannot pass through `contextBridge`), `pickFolder()` (the dialog runs in Main), `openExternal(url)`. **No window controls (native title bar) and no `onDeepLink` (F-12).**
5. Core supervisor: start Core as a `utilityProcess`, wait for its `ready` message with a timeout, create a `MessageChannelMain` and give one port to Core and one to the page. If Core crashes, restart with backoff at most 3 times per minute, then show an error screen with the log path.
6. Folder grants (F-02): when `pickFolder` returns a folder, Main also sends `folderGrant` to Core over the control channel.
7. Quit flow: on window close, send `shutdown`, wait for Core with a timeout, then force quit.
8. Plain renderer page that shows "Athang" and a status line ("Core: starting / ready / restarting / failed").
9. electron-builder config for a Windows NSIS target (unsigned). macOS and Linux targets configured but not yet built.
10. Make a throwaway Core stub that answers `ready` so the supervisor can be tested before WP-02.

**Adds:** window, preload bridge, Core supervisor, control channel (Main side, using a stub).

**Consolidation fixes applied:** F-01 (Main side), F-02, F-12.

**Tests:** security tests (the page has no `require` and no `process`; navigation and new windows are blocked; CSP header present); a smoke test that starts the app and checks the status shows "ready"; killing the Core stub restarts it.

**Definition of done:**
- [ ] The app starts and shows a window on Windows. CI builds on Windows.
- [ ] Killing Core triggers a restart and the page shows the state change.
- [ ] After 3 crashes in a minute, the error screen appears.
- [ ] Security tests pass.
- [ ] Closing the window ends all app processes (check Task Manager).

**How the user will try it:** `pnpm dev`; see the window; close it and confirm no leftover processes.

---

### WP-02 · M2 Core daemon (with control channel)

**Depends on:** WP-01. **Size:** Large.

**What it is (plain words):** The app's brain and its language. Core is the separate program that does all the real work. The screen sends it requests ("do this"), and Core answers or sends a live stream of updates, which can be cancelled. This module builds the messaging system, the update feeds, logging and the private link between Main and Core.

**Why now:** Every later module is a "service" plugged into this.

**Approach and technology (verify first):** Own small RPC layer with Zod schemas from WP-00 (not tRPC). Logging via a small, maintained library or a simple rotating file writer that uses the Redactor.

**Questions for the user:**
1. Own RPC layer (proposed) or tRPC? (Own is a little more code but gives full control of streaming.)
2. Log retention: how many days or MB? (Proposed: 7 days, 50 MB.)

**Tasks:**
1. `Transport` interface (`send`, `onMessage`, `onClose`) with two implementations: `MessagePort` and an in-memory pair for tests.
2. Handshake: `hello` with protocol version. Mismatch gives `PROTOCOL_MISMATCH`.
3. Request router: methods declared once with `method(name, {params, result})`, giving types to both sides. Invalid params give `INVALID_PARAMS`.
4. Cancel: `cancel(id)` triggers an `AbortSignal`. The stream id equals the id of the request that started it (F-21).
5. `EventBus` with named streams (5.4), sequence numbers, a memory ring buffer, and subscribe with `after: seq`. Replay rules per stream (F-34).
6. Token-text batching helper (about every 50 ms).
7. `Service` interface (`name`, `register(router, bus)`, `stop()`) and a service registry. Services receive dependencies at startup.
8. Control channel, Core side (F-01): handle `paths`, send `ready`, answer `shutdown` (stop services, flush logs), and provide `encrypt`/`decrypt`/`openExternal`/`activeRuns` client calls with timeouts.
9. Logger: rotating JSON files in the logs folder; all output goes through the Redactor.
10. Pending requests fail with `CORE_RESTARTED` when Core restarts. Nothing that changes data is retried automatically.
11. Methods `system.ping` and `system.countdown` (a demo stream that can be cancelled).
12. Replace the Core stub from WP-01 with the real entry, adapted to `utilityProcess`. **`packages/core` must not import Electron**; the adapter lives in the entry file.
13. Crude test screen: a text box, two buttons (Ping, Countdown), a Cancel button, and a list of events.
14. Write the method namespace table (5.3) into code as a registry that rejects duplicate owners.

**Adds:** protocol, event bus, service registry, logger, control channel.

**Consolidation fixes applied:** F-01, F-03 (helpers wired), F-20 (stream names), F-21, F-25, F-30, F-34.

**Tests:** in plain Node with the in-memory transport: ping, typed params and results, bad params, protocol mismatch, countdown with cancel, replay after a simulated reload, restart error, Redactor on logs.

**Definition of done:**
- [ ] Ping returns with typed result.
- [ ] Countdown streams and can be cancelled.
- [ ] Reloading the window replays missed events for streams that replay.
- [ ] Wrong protocol version and bad params give clear errors.
- [ ] Core tests run without Electron.
- [ ] `shutdown` stops Core cleanly; logs contain no secrets.

**How the user will try it:** `pnpm dev`, press Ping and Countdown, press Cancel, reload the window (Ctrl+R) and see the events catch up.

---

### WP-03 · M3 Persistence

**Depends on:** WP-02. **Size:** Medium to Large.

**What it is (plain words):** Where Athang saves things: chats, settings and later runs, in one database file on the user's computer. If the app crashes mid-reply, most of the text written so far is still there. Project settings stay as plain files inside each project.

**Why now:** Keys, chats and the router all need storage.

**Approach and technology (verify first):** SQLite with `better-sqlite3` and Drizzle, WAL mode, foreign keys on, `secure_delete` on. Check native rebuild for Electron on Windows. **Technology check:** compare with the built-in `node:sqlite` module and with Kysely, and recommend.

**Questions for the user:**
1. Confirm permanent chat deletion (decided).
2. Where may the data folder be? (Default `%APPDATA%\<product>`.)

**Tasks:**
1. Add the database library and prove it builds and loads inside Electron on Windows.
2. Migration runner: numbered, forward-only, each in a transaction; **backup before migrating** (keep 3); refuse to open a newer database (`DB_NEWER_THAN_APP`); damaged database is kept, the user is told, a backup is offered. Never delete silently.
3. First migration creates: `settings`, `projects` (with `trust`), `threads`, `messages`, `providers`, `provider_keys`, `usage` (with key id, attempt, outcome, latency) (F-35, F-47).
4. Data folder path is injected (tests use temporary folders). Create `attachments/`.
5. Message storage as a JSON list of parts (text, image reference, tool call, tool result). Large files go to disk, the database keeps the path.
6. Saving rules for streaming: save the user's message before any model call; save the partial reply about once a second; status `streaming`, `done`, `cancelled`, `failed`; at startup change leftover `streaming` to `failed`; on a `reset` event empty the saved partial text (F-13).
7. Services: `settings.get/set`, `threads.create/list/rename/delete`, `messages.list`. Only the chat service (WP-08) writes messages, so the screen cannot forge a reply.
8. Deletion rules (F-36): deleting a thread removes its messages, summaries and attachments, not runs. Write the cleanup list in code and tests.
9. Document the table register (5.1) in code comments and in `docs/`.

**Adds:** database, migrations, `settings`, `threads`, `messages` services.

**Consolidation fixes applied:** F-07, F-13, F-34, F-35, F-36, F-37 (trust column), F-47.

**Tests:** persistence after restart; killing Core during a write leaves an openable database; an old test database migrates without loss; newer database refused; deletion cascade; all on temporary folders without Electron.

**Definition of done:**
- [ ] Threads and messages remain after restarting the app.
- [ ] A crash during a write leaves a database that opens cleanly.
- [ ] Migrations back up first and refuse newer databases.
- [ ] Deleting a thread removes everything related, nothing else.
- [ ] Tests run without Electron.

**How the user will try it:** create two threads via the test screen, close and reopen the app, see them again.

---

### WP-04 · M4 Key vault

**Depends on:** WP-02, WP-03. **Size:** Medium.

**What it is (plain words):** The safe where API keys are kept. A user pastes a key once. It is encrypted using Windows' own protection and is never shown again except the last 4 characters. Several keys are allowed, including several for one provider, each with a label (BYOK).

**Why now:** The router cannot call any provider without keys.

**Approach and technology (verify first):** Electron `safeStorage`, which works only in Main, so Core asks Main through the control channel. Not `keytar` (unmaintained).

**Questions for the user:**
1. Confirm: several keys per provider are allowed, with a one-time note about provider terms.
2. On Linux without a system keyring, `safeStorage` is weak: refuse to save (proposed) or warn and allow?

**Tasks:**
1. Main side: `encrypt` and `decrypt` handlers using `safeStorage`. Check `isEncryptionAvailable()`; on Linux with the weak backend, refuse to save and explain why.
2. Core vault: `vault.json` with entries by key id, written atomically (write a temporary file, then rename). Metadata (label, last 4, provider, purposes, on/off, order) goes in `provider_keys`, never the secret.
3. Methods: `vault.add(provider, label, key, purposes)`, `vault.list()`, `vault.delete(keyId)`. Internal only: `getSecret(keyId)`; never exposed to the screen.
4. Register every known secret value with the Redactor (F-05) so it is removed from logs and results.
5. Undecryptable key: mark it "needs re-entry".
6. Delete removes it from `vault.json` and `provider_keys`.
7. Purposes: `chat`, `completion` (F-39).
8. A plain password-box rule for the later screen: the screen sees a key only while it is typed, sends it once, never stores or logs it (F-40).

**Adds:** vault service, `vault.*` methods.

**Consolidation fixes applied:** F-01 (used), F-05, F-39, F-40, F-35 (key ids).

**Tests:** with a fake cipher in Core tests; the key text appears nowhere in the data folder or logs; no screen-facing method returns a key; atomic write survives a simulated crash; restart still finds the key.

**Definition of done:**
- [ ] A saved key works after restart (test with fake cipher; manual check with real `safeStorage` on Windows).
- [ ] The key text is absent from the database, logs and `vault.json` (only ciphertext).
- [ ] No method can read a saved key back.
- [ ] Deleting a key removes it everywhere.

**How the user will try it:** add a fake key from the test screen, restart, see its label and last 4 characters, delete it.

---

# PHASE 2. MODEL ACCESS

### WP-05 · M5 Model Gateway

**Depends on:** WP-03, WP-04. **Size:** Very large (three internal checkpoints).

**What it is (plain words):** The only part of Athang that talks to AI providers. The rest of the app says what kind of job it has (quick, code, plan, summarize) and the gateway picks a model and key, handles failures and switches automatically. It accepts any provider the user adds, in any common API format.

**Why now:** Chat, agents and autocomplete all depend on it.

**Approach and technology (verify first):** One OpenAI-compatible adapter (the `openai` package with its own retries turned off, so only our router retries) covers most providers. Other formats: Anthropic Messages, Gemini native, Custom HTTP (user maps the fields), and a code adapter plugin. First providers: Gemini, Groq, OpenRouter (assumed; verify current free-tier status, model names, limits and terms at build time, since they change often). Gemini offers an OpenAI-compatible address.

**Questions for the user:**
1. Which providers does the user already have keys for?
2. Skip retries when a **daily** limit is used up and switch at once? (Proposed: yes.)
3. Overall time limit per request: 5 minutes? (Proposed.)
4. Minimum quality per task as in 5.7? (Proposed.)

**Tasks (three internal checkpoints; the AI pauses and reports at each):**

*Checkpoint 5.1: one provider, end to end*
1. Types: request, the events in 5.8, tool format, usage.
2. OpenAI-compatible adapter: streaming, cancel, errors mapped to the codes in 5.6, usage numbers. Keep provider-specific fields (for example Gemini's thought signatures) and send them back on later tool turns.
3. `gateway.chat({task, build(model), tools?, needs?, model?, signal})` where `build` is a function the caller passes, so the request is rebuilt for each model (no dependency on M6).
4. Timeouts: no first response in 20 s, or no new text for 15 s, counts as failure. Retries: 3 retries (4 attempts), waiting 1, 2, 4 s.
5. A command-line test script that uses the fake provider server.

*Checkpoint 5.2: router and pool*
6. Model catalog data file (5.7) with seeds for the first providers, loaded at startup and updatable without a release.
7. Pool: every enabled key is a candidate. Filter by purpose, features (tools, vision, context size), quality floor and cooldown. Per-key accounting of requests and tokens per minute and day from settings, the `usage` table and response headers.
8. Failure handling per the table in the design: short 429 waits the stated time then retries; server error or timeout retries; bad key switches that key off; request too large picks a larger model; invalid request reports; broken reply discards the partial text and restarts (events `retry`, `reset`, `switched`); daily limit used up or wait over 30 s skips retries.
9. Switch order: same model on another key or provider first; then other suitable models ranked by remaining requests, then remaining tokens; unknown limits last. 3 retries on each candidate. Failed provider paused for a few minutes (circuit breaker).
10. `maxTotalWait` (default 5 minutes) then `ALL_PROVIDERS_FAILED` with a list of what was tried and when the earliest model returns (F-38).
11. Tool-call repair: validate against the schema, fix simple JSON mistakes, ask the model once to correct, then move on. The gateway never runs tools.
12. Usage ledger: every attempt, including failures, recorded with key id, attempt, outcome, latency (F-35).
13. `gateway.status()` returns per key: state, remaining requests and tokens (reported or estimated), cooldown end (F-09).
14. License gate: call `license.canRun()` before each provider call. For now a stub that returns "ok" (F-10). Error `LICENSE_INVALID` is defined.
15. `gateway.complete({prefix, suffix, signal})` for fill-in-the-middle, with its own short failure rules (no retries, 2 s drop). Used later by M7. Catalog flag `fim`.

*Checkpoint 5.3: other formats and custom providers*
16. Anthropic Messages adapter and Gemini native adapter.
17. Custom HTTP adapter: the user maps request, reply and streaming fields. Adapter plugin interface for anything unusual.
18. `providers.add/list/test/remove`. `https` only. A Test button checks chat, streaming and tool calls and reports what the provider supports. A key is sent only to its own provider.
19. Privacy note in the add screen data: some free tiers may use prompts to improve their models; link to terms. Note when adding a second key for one provider (terms may forbid extra accounts to dodge limits).

**Adds:** `gateway.*`, `providers.*`, catalog, usage rows, events 5.8.

**Consolidation fixes applied:** F-09, F-10, F-13, F-15, F-16, F-17 (JSON Schema tools), F-35, F-38, F-39.

**Tests (all against the fake provider server, no real quota):** same request works on three fake providers; simulated 429 switches without the caller doing anything; silent provider gets exactly 3 retries then switches; cut reply restarts with `reset`; daily limit skips retries; cancel stops the network request and pending retries; broken tool call is repaired or rejected; same-model-elsewhere is chosen before other models; ranking by remaining limits; quality floor respected; `maxTotalWait` ends the request.

**Definition of done:**
- [ ] All three checkpoints reported and approved.
- [ ] Every test above passes.
- [ ] A new OpenAI-compatible provider can be added and tested through the methods alone.
- [ ] No secret appears in logs or events.
- [ ] A real manual check with the user's own key works once (the user runs it).

**How the user will try it:** run the command-line script against the fake server and then once against a real provider with the user's key.

---

### WP-06 · M23-A Settings: Keys and Models screens

**Depends on:** WP-05. **Size:** Medium.

**What it is (plain words):** The one screen where the user adds API keys (and sees them all routed together) and chooses which model comes first for each kind of job. A first-start guide takes a new user from install to first reply.

**Why now:** Chat needs keys, and keys need a place to be added.

**Approach and technology:** React plain forms, Zustand store, a small typed RPC client library for the renderer (reused by all later screens). Plain black-and-white UI.

**Questions for the user:**
1. Confirm the screen layout in 3.3 and the wireframe below.
2. Which settings should be on the first-start guide besides keys? (Proposed: only a key, a test and a first-priority model.)

**Tasks:**
1. Renderer app shell: left list of sections, right form. Routes: Keys, Models.
2. Typed RPC client for the renderer with event subscription and reconnect after Core restart.
3. **Keys and providers** screen: choose provider, label, paste key in a password box, Test, Add. List: order, provider, label, last 4 characters, status (ready, cooling, bad key, off), what is left. Move up/down, switch off, delete (with a plain confirmation naming what will stop working). Add custom provider (address, format, models, limits).
4. **Models** screen: first-priority model per task (`plan`, `code`, `fast`, `summarize`), backup order, retries (default 3), timeouts (20 s, 15 s), total wait (5 min).
5. First-start guide: add key, test, choose first-priority model, go to chat.
6. Show the privacy and terms notes from WP-05.

Wireframe:
```
+--------------------------------------------------------+
| Provider [ Groq      v]  Label [ personal ]            |
| Key      [ ************** ]        [Test]  [Add]       |
|--------------------------------------------------------|
| Order  Provider    Label      Key     Status   Left    |
| 1      Gemini      personal   ..a1b2  ready    ...     |
| 2      Groq        personal   ..9f3c  cooling  ...     |
| 3      OpenRouter  work       ..77de  bad key  -       |
+--------------------------------------------------------+
```

**Consolidation fixes applied:** F-16, F-23 (setting reserved), F-40, F-46.

**Tests:** component tests for forms; a test that no screen ever receives or displays a full saved key; end-to-end check that a new key is used by the router without restart.

**Definition of done:**
- [ ] A new user goes from install to first model test without editing any file.
- [ ] A failed test says what was wrong.
- [ ] Changes apply without restart.
- [ ] No screen shows a full saved key.

**How the user will try it:** add a key, press Test, reorder keys, delete one.

---

# PHASE 3. FIRST CHAT

### WP-07 · M6-A Context engine core

**Depends on:** WP-03, WP-05. **Size:** Medium.

**What it is (plain words):** Every model can read only a limited amount. This part decides what is sent: your instructions, your latest message, recent chat, a summary of older chat. If the router switches to a smaller model, it repacks to fit. The full chat always stays saved.

**Why now:** Long chats must keep working on small models.

**Approach and technology:** Token estimates with a safety margin, corrected by real usage; summarize via `gateway.chat` task `summarize`.

**Questions for the user:**
1. Summarize at 70% of the limit? (Proposed.)
2. Read `CLAUDE.md` as well as `ATHANG.md`? (Proposed: yes, for compatibility.)

**Tasks:**
1. `context.build(source, {contextSize, replyReserve, tools})` where `source` is `{thread}` or `{run}` (F-14). Returns messages, token estimate and what was left out.
2. Priority order when space is short: system prompt and project instructions (always kept); needed tool definitions; latest message and attachments (kept, or report too large); recent messages and tool results (cut long results, keep start and end); older summary (shorten); related files (drop least relevant; arrives in WP-22).
3. Summaries: at 70% of the limit summarize older messages (keep goals, decisions, file names, open questions). Originals stay. `summaries` table migration. If summarizing fails, drop the oldest and tell the user.
4. Instruction files: read `ATHANG.md` and `CLAUDE.md` from the project root if present. Only M6 reads and merges instruction files (F-31).
5. Never include secret files such as `.env` or key files automatically.
6. Token counting uses the shared `tokens` helper (F-28).
7. Memory notes folder `.athang/memory/` is read; writing notes by the AI needs tools and is added in WP-20 and WP-23 with an ask-first rule.

**Adds:** `context.build` (internal), `summaries` table.

**Consolidation fixes applied:** F-14, F-28, F-31, F-33.

**Tests:** a very long synthetic chat fits a small model; switching to a smaller model rebuilds to fit; an early decision survives summarizing (use a scripted summarizer); `.env` content never appears.

**Definition of done:**
- [ ] A very long chat keeps working on a small model (fake provider).
- [ ] The build function works for both thread and run sources.
- [ ] Original messages are untouched by summarizing.
- [ ] Secret files are never auto-included.

**How the user will try it:** run the script that fills a chat with 200 messages and shows the sizes before and after.

---

### WP-08 · M20-A Chat mode (text)

**Depends on:** WP-06, WP-07. **Size:** Large.

**What it is (plain words):** The first screen the user will really use: a chat list on the left, the conversation on the right, a message box. Replies stream in, can be stopped, and show plain status lines when a retry or a model switch happens.

**Why now:** It proves that the gateway, storage and context engine work together. **This is Milestone 1.**

**Approach and technology:** Markdown rendering with a safe renderer (no raw HTML, no remote images, links open in the browser after showing the address). Plain black-and-white layout.

**Questions for the user:**
1. Chat titles: first 40 characters of the first message (proposed) or AI-written titles (uses one request; off by default)?
2. Which file types to accept as attachments first? (Proposed: text files and images.)

**Tasks:**
1. Chat service: `chat.send(threadId, text, attachments)`, `chat.stop`, `chat.regenerate`, edit last message and resend (replaces what followed, after confirmation).
2. Flow: save the user message, build context for the chosen model, call the gateway, stream text events to `thread:<id>`, save partial text about once a second, mark status when done.
3. Handle `retry`, `reset`, `switched`: show a plain status line such as "retry 2 of 3" and clear the partial text on `reset` (F-13).
4. Model picker: **Auto** or choose the first-priority model; the M5 fallback rules still apply.
5. Safe rendering of formatted text and code blocks with a copy button.
6. Thread list: new, rename, search, permanent delete with confirmation.
7. Attachments: text files and images; images only with a vision-capable model, otherwise explain.
8. After reload, show saved messages (not replayed tokens) (F-34).
9. Stop button works during a reply and during a retry wait.
10. Make sure the license stub in the gateway is wired (always ok for now).

Wireframe:
```
+-------------+------------------------------------+
| New chat    | Chat title            Model: Auto  |
|             |------------------------------------|
| Chat 1      | You: ...                           |
| Chat 2      | AI (model name): ...               |
|             |------------------------------------|
| Settings    | [Attach] [ message...    ] [Send]  |
+-------------+------------------------------------+
```

**Consolidation fixes applied:** F-13, F-16, F-33, F-34.

**Tests:** send and stream against the fake provider; stop during a reply and during a retry; failover keeps the chat usable; reload shows saved text; deleting removes everything; raw HTML in a reply is not executed; remote images are not loaded.

**Definition of done:**
- [ ] Chats remain after restart.
- [ ] Stop works during a reply and during a retry.
- [ ] A provider failure switches models and the chat remains usable.
- [ ] A very long chat still replies.
- [ ] Typing stays smooth while a long reply streams.
- [ ] Milestone 1 demo with a real provider key is run by the user.

**How the user will try it:** chat with the real model; then turn off the internet or use a wrong key for the first model and watch the retry and switch lines.

---

# PHASE 4. SAFE TOOLS

*Order matters: the permission guard (WP-09) and the Direct environment (WP-10) are built before the tools that change things (WP-11).*

### WP-09 · M12 Permissions and safety guard

**Depends on:** WP-02, WP-03. **Size:** Large.

**What it is (plain words):** The guard that decides whether an action runs, waits for the user's yes, or is refused. Reading inside the project is allowed. Changing files, running commands and going online ask first. The user can allow once, allow always in this project, or deny.

**Why now:** No tool that writes or runs may exist without it.

**Approach and technology:** Rule engine in Core, approvals stored in the database so they survive a reload, plain approval box in the screen.

**Questions for the user:**
1. Should there be an **allow everything** setting? (Proposed: only for runs inside Docker.)
2. Offer an **accept edits** mode per project (allows file changes inside the project, still asks for commands and network)? (Proposed: yes.)

**Tasks:**
1. Migration: `permission_rules`, `audit_log`, `approvals`.
2. Risk tiers and defaults: read in project allow; read secret files ask; write ask; execute ask; network ask; MCP and plugin tools ask.
3. Rule precedence: deny beats ask beats allow. "Always in this project" rules are saved in the **app database**, never in project files.
4. Command checks: split on `&&`, `;` and pipes and check each part; if a command cannot be read reliably, ask.
5. Approvals service: create, list, answer; kinds `permission`, `plan`, `result` (plan and result kinds are used later by M17 and M18). Stream `approvals`. A pending approval survives reload and does not block other runs.
6. Approval box in the screen: plain text with the **exact** command, path or address (not the AI's description), and the buttons Allow once, Always in this project, Deny (with an optional note the AI receives).
7. Taint rule (F-18): after a run has read untrusted content, network actions ask again even if a rule allows them. Guard input includes a `tainted` flag.
8. `source: user` write path (F-24): no prompt, but still audit-logged and snapshot-ready.
9. Redaction patterns list (owner of the pattern set for the Redactor); tool results and logs pass through it.
10. Audit log: every tool call with time, tool, short input, decision, rule used.
11. Accept-edits mode and (if approved) allow-everything-in-Docker setting.
12. Test using a fake tool that has each risk level (the real tools arrive in WP-11).

**Adds:** `permissions.*`, `approvals.*`, tables, stream `approvals`.

**Consolidation fixes applied:** F-05, F-06, F-18, F-22, F-24, F-27, F-43.

**Tests:** nothing that writes, runs or connects happens without a rule or approval; `npm test && del /s .` does not pass on an `npm test` rule; text in a file saying "allow yourself" has no effect; approvals survive a restart; every call is logged.

**Definition of done:**
- [ ] Defaults enforced for every risk level.
- [ ] The three answers work and are saved correctly.
- [ ] Rules never appear in project files.
- [ ] Taint rule tested.
- [ ] Audit log complete.

**How the user will try it:** run the fake tool script and answer the approval boxes.

---

### WP-10 · M13-A Environments: Direct, Git service, files

**Depends on:** WP-00. **Size:** Medium to Large.

**What it is (plain words):** The place where the AI's file changes and commands happen. This part builds the simplest place, the user's own project folder ("Direct"), plus the safe file layer, the single git helper and the file watcher. Worktrees, snapshots and Docker come in WP-16.

**Why now:** The tools need an environment to run in.

**Approach and technology:** `Environment` interface; uses `ProcessManager` from WP-00; git through the installed git program.

**Questions for the user:**
1. Is git installed on the machine? (If not, the AI gives install steps.)
2. Large file limit for opening (proposed: warn above 2 MB, refuse binary).

**Tasks:**
1. `Environment` interface: `root`, `exec(cmd, opts)`, `files`, `openShell(opts)`, `diff()`, `dispose()` (F-19).
2. **Direct** backend using `ProcessManager`.
3. `files` object: read, write, list, stat, delete with **one** path check: resolve the real path (including links) and refuse anything outside `root` (`PATH_OUTSIDE_PROJECT`); size and binary limits (F-32).
4. `GitService` (F-04): detect git at startup and say plainly if missing (`ENV_UNAVAILABLE`); status, diff, log, init, add, commit, and wrappers for worktree commands used in WP-16.
5. `FileWatcher` service with subscriptions; ignores `.git` and `node_modules` (F-29).
6. Policy stub that returns Direct as the default (the full policy arrives in WP-16).
7. Folder grants: environments may only be created for a root that Core has a grant for or knows from the database (F-02).

**Adds:** `env.*`, `git.*` services.

**Consolidation fixes applied:** F-02, F-03, F-04, F-19, F-29, F-32, F-44.

**Tests:** on Windows including paths with spaces; a path outside the project (including through a link) is refused; a stopped command leaves no process; git missing gives a clear message; the watcher ignores `node_modules`.

**Definition of done:**
- [ ] Reads, writes and commands work through the interface.
- [ ] Outside-project paths are refused.
- [ ] No process remains after cancel.
- [ ] Git service and watcher tested.

**How the user will try it:** run a script that lists files, edits a sample file, runs `git status`, and tries (and fails) to read a file outside the project.

---

### WP-11 · M8 Tool registry

**Depends on:** WP-09, WP-10. **Size:** Large.

**What it is (plain words):** The list of actions the AI can take: read a file, find text, edit a file, run a command, use git, fetch a web page, keep a task list. Built-in tools, MCP tools and plugin tools all look the same to the AI and go through the same checks.

**Why now:** The guard and the environment exist, so tools can be added safely.

**Approach and technology:** `Tool` type with JSON Schema inputs; bundled ripgrep for search; tool names follow Claude Code (`Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`, `Git`, `WebFetch`, `TodoWrite`) so plugins and hooks match.

**Questions for the user:**
1. On Windows, should `Bash` use **Git Bash if installed, else PowerShell** (proposed) or always PowerShell? (Affects hook scripts and the default terminal.)
2. Output size limit per tool result (proposed: trim at a set size, keeping start and end).

**Tasks:**
1. `Tool` interface: `name`, `description`, `inputSchema` (JSON Schema), `risk` (read, write, execute, network), `source`, `run(input, ctx)`. `ToolContext` has project root, environment, abort signal, output stream. `ToolResult` has an `untrusted` flag (F-18).
2. Registry with sources (built-in, MCP, plugin) and a call pipeline: scope check (M11 stub for now) then validate input then guard (M12) then run with timeout and cancel then trim output then record.
3. Errors are returned to the model as readable results, not crashes.
4. Tools, in two groups. **Read group first:** `Read` (whole or part), `Glob`, `Grep` (ripgrep), `TodoWrite`, `Git` (status, diff, log). **Then the change group:** `Write`, `Edit` (exact text replacement, requires the file to have been read and fails if it changed since), `Bash` (time limit; cancel stops the whole tree), `Git` commit (separately approved), `WebFetch` (blocks local and private addresses, also after redirects; result marked untrusted).
5. A script that calls each tool without any AI.
6. `tools.list` and `tools.setEnabled`.

**Adds:** registry, built-in tools.

**Consolidation fixes applied:** F-03, F-04, F-17, F-18, F-32, F-41, F-43.

**Tests:** each tool on Windows including paths with spaces; outside-project path refused; stopped command leaves no process; huge output trimmed with a note; `Edit` fails on a changed file; `WebFetch` refuses local addresses and redirects to them.

**Definition of done:**
- [ ] Every built-in tool works through the pipeline.
- [ ] Nothing that changes things runs without the guard.
- [ ] Results carry the `untrusted` flag correctly.
- [ ] Shell decision implemented.

**How the user will try it:** run the tool script and answer approval boxes for `Write` and `Bash`.

---

### WP-12 · M11 Scope resolver

**Depends on:** WP-03, WP-11. **Size:** Medium.

**What it is (plain words):** Decides which plugins, MCP servers and tools are active right now. Each item can be On, Off or Inherit at four levels: everywhere, per mode, per project, per agent or chat. The most specific wins. A global **Block** cannot be overridden.

**Why now:** MCP and plugins add many tools; the user must control where they apply.

**Questions for the user:**
1. Confirm: newly installed items are Off until the user chooses where to use them (proposed).
2. Confirm that built-in file reading is on by default.

**Tasks:**
1. Migration: `scope_rules`.
2. Levels: Global, Mode (chat, ide, agent), Project, Agent or chat. Implement Global and Project now, with the others' hooks defined.
3. `scopes.resolve({mode, projectId?, agentId?, threadId?})` returns the active tools with a `reason` for each ("off: set by project").
4. Single tool setting beats its server or plugin at the same level; a more specific level beats both, except Block.
5. `.athang/config.json` loader using the schema from WP-00; only models, scopes and limits are overridable (F-08).
6. Untrusted projects (F-37): the project file can only narrow, never enable anything that runs code, until trusted.
7. An agent's `tools` field acts as the agent-level scope and can only narrow (F-22).
8. The AI has no tool for changing scopes.
9. Wire the resolver into the tool registry pipeline (replace the stub).

**Adds:** `scopes.*`.

**Consolidation fixes applied:** F-08, F-22, F-37.

**Tests:** the examples in the design table give the stated results; a blocked item stays off everywhere; every result states which level decided; changes apply without restart.

**Definition of done:**
- [ ] All cases tested. Resolver wired into tools. Config schema enforced.

**How the user will try it:** run a script that prints the active tools for different contexts with reasons.

---

### WP-13 · M9 MCP client

**Depends on:** WP-11, WP-12. **Size:** Large.

**What it is (plain words):** Lets Athang use outside tools through MCP servers (for example a database or an issue tracker). Existing `.mcp.json` files from Claude Code work. Athang asks before running any local server for the first time.

**Why now:** Extensibility is a core selling point.

**Approach and technology (verify first):** The MCP specification changed a lot in 2026 (a stateless version, new SDK packages). Verify the current TypeScript SDK state before choosing; the plan assumes the v2 client package `@modelcontextprotocol/client`. Support older servers too. Transports: stdio and Streamable HTTP; HTTP+SSE only for old servers.

**Questions for the user:**
1. Which MCP servers does the user want to test with first? (One local, one remote.)
2. Confirm tools-only first, resources and prompts later.

**Tasks:**
1. Verify the SDK and write the technology check.
2. Parse `.mcp.json`; secrets as `${NAME}` references filled from the vault.
3. Server lifecycle: start on first need, cache tool list, states (stopped, starting, ready, needs login, failed), restart a crashed server at most 3 times with `backoff()`, stop all child processes on quit, Windows `.cmd` launchers (such as `npx`).
4. Tool names `mcp__server__tool`; per-tool on/off; register as source `mcp` in the registry. Results are marked `untrusted`.
5. Approval (F-37): show the exact command, ask before the first run and again if it changes; store its fingerprint in `mcp_servers`. A project's `.mcp.json` never starts anything without approval. The server gets only the environment variables it needs.
6. OAuth: a temporary local listener on a random port, open the browser through the control channel `openExternal`, store tokens in the vault (F-01).
7. Stream `mcp` with server state.
8. Plain list screen is part of WP-15; here provide methods `mcp.list/start/stop/approve`.
9. Test with two sample servers: an older-style and a current-style one.

**Adds:** `mcp.*`, stream `mcp`, `mcp_servers` table.

**Consolidation fixes applied:** F-01, F-03, F-37.

**Tests:** local and remote server on Windows; crash does not affect Core; nothing from a project file runs before approval; an injected instruction in a tool result does not change permissions.

**Definition of done:**
- [ ] One local and one remote server work on Windows.
- [ ] Both an older and a current server connect.
- [ ] Crashes are contained.
- [ ] Nothing runs unapproved.

**How the user will try it:** add a sample server, approve it, call one of its tools from the tool script.

---

### WP-14 · M10-A Plugin host (local folders)

**Depends on:** WP-07, WP-11, WP-13. **Size:** Medium to Large.

**What it is (plain words):** A plugin is a folder that adds skills, commands and MCP connections. Athang loads the Claude Code plugin format, so many existing plugins work. This part installs from a local folder and supports skills, slash commands and bundled MCP servers.

**Why now:** The foundation (tools, scopes, MCP) is ready.

**Approach and technology (verify first):** Read the current Claude Code plugins reference before implementing: manifest at `.claude-plugin/plugin.json`, folders `skills/`, `commands/`, `agents/`, `hooks/hooks.json`, `.mcp.json`, variable `${CLAUDE_PLUGIN_ROOT}`.

**Questions for the user:**
1. Which real plugin should be the test case?
2. Check the licence of any plugin that will be bundled with a paid app.

**Tasks:**
1. Parse and validate manifests; unsupported parts (language servers, monitors, and for now hooks and subagents) are listed on the plugin's screen, never silently ignored.
2. Install from a local folder: show contents including every command it can run; after approval, copy to `plugins/` at that exact version; record in `plugin_installs`.
3. Skills: load only name and description at first; read the full text when used; register with M6 (F-31).
4. Slash commands appear in the `/` menu in chat.
5. Bundled `.mcp.json` goes to M9 and needs its own approval.
6. Install is off everywhere until scoped (WP-12). Disable removes all its parts.
7. A broken manifest shows a clear error and does not stop the app.
8. No plugin code runs before approval.

**Adds:** `plugins.*`, `plugin_installs`.

**Consolidation fixes applied:** F-03, F-31, F-37, F-41.

**Tests:** a sample Claude Code plugin installs and its command works unchanged; disabling removes all parts; broken manifest handled.

**Definition of done:**
- [ ] Sample plugin works. Disable removes everything. Nothing runs before approval.

**How the user will try it:** install a sample plugin folder and run its command in chat (command tools need WP-20; until then via the script).

---

### WP-15 · M23-B Settings: Extensions, Scopes and Permissions screens

**Depends on:** WP-12, WP-13, WP-14. **Size:** Medium.

**What it is (plain words):** The screens where the user manages tools: install and remove plugins and MCP servers (with errors visible), a table that sets where each item is active, and the list of saved permission rules with the activity log.

**Questions for the user:** Confirm the matrix layout (items as rows, levels as columns, a drop-down in each cell and a result column that explains itself).

**Tasks:**
1. **Extensions:** list, install, remove, server states, error log, approval boxes.
2. **Scopes:** the matrix with On, Off, Inherit, Block and the explained result.
3. **Permissions:** saved rules (remove them), activity log (from `audit_log`).
4. Approvals list (pending questions) reachable from every screen.
5. Removing something says what will stop working and asks to confirm.

**Consolidation fixes applied:** F-06, F-27, F-46.

**Definition of done:**
- [ ] Each screen works end to end. Changes apply without restart. No path exists to turn on runnable items in an untrusted project without approval.

**How the user will try it:** install the sample plugin, set it to On only for one project, and check the explained result.

---

# PHASE 5. AGENTS

### WP-16 · M13-B Environments: worktrees, snapshots, Docker

**Depends on:** WP-10. **Size:** Large.

**What it is (plain words):** Two more safe places to work, plus an undo. A **git worktree** is a separate copy of the project on its own branch, so the user reviews changes and then merges or discards. **Docker** is a closed box for untrusted or long-running work. **Snapshots** save the files before the AI changes them, so everything can be rolled back.

**Why now:** Agents need safe places and an undo before they are built.

**Approach and technology (verify first):** Git worktrees through `GitService`; snapshots in Athang's **own separate git store** in the app data folder (the user's branches and history are never touched, and it works in folders without git); Docker through the Docker command line.

**Questions for the user:**
1. Is Docker Desktop (with WSL2) installed or planned? (Docker is optional; without it the app falls back to worktrees.)
2. Should uncommitted changes and ignored files (such as `node_modules`) be copied into a worktree? (Proposed: no by default, user can choose.)

**Tasks:**
1. **Worktree backend:** create under the app data folder, merge and discard through `GitService`; Athang never merges on its own and asks before discarding.
2. **Snapshot service:** snapshot before each agent step that changes files; rollback restores edited, new and deleted files after showing what will change. Ignored files are not saved. State clearly that rollback cannot undo effects outside the folder.
3. **Docker backend:** detect Docker; if missing return `ENV_UNAVAILABLE` and offer a worktree; mount **only** the project copy (no home folder, no keys, no Docker socket); network off by default; memory, CPU and time limits; shell via `docker exec -it` for `openShell`. Note Windows needs WSL2 and shared folders can be slow.
4. **Policy engine:** default choice: IDE edits and small tasks Direct; agent runs in a git project worktree; runs marked untrusted or unattended Docker. The user can override before a run starts. An untrusted run never drops to a weaker place without asking.
5. "Allow everything" setting (if approved in WP-09) is only available inside Docker.
6. Cleanup list for removing a project (snapshots, worktrees) (F-36).

**Consolidation fixes applied:** F-04, F-19, F-26, F-36, F-44.

**Tests:** the same tool calls work in all three places; two agents change the same file in separate worktrees; rollback restores edited, new and deleted files; a container cannot read the home folder; Docker missing handled.

**Definition of done:**
- [ ] All three backends pass the shared test suite.
- [ ] Rollback works and shows a preview.
- [ ] Nothing merges without approval.
- [ ] Container isolation test passes.

**How the user will try it:** run a script that makes a change in a worktree, shows the diff, then discards it; then roll back a snapshot.

---

### WP-17 · M15 Agent runtime

**Depends on:** WP-05, WP-07, WP-11, WP-12, WP-16. **Size:** Very large.

**What it is (plain words):** The loop that makes the AI work by itself: think, use a tool, check the result, repeat. It stops when stuck, asks before going past 30 steps, and if limits run out it pauses so the user can continue later.

**Why now:** Everything agent-related builds on it.

**Approach and technology:** Own loop in `packages/agents`. A run is saved step by step. No tool runs from a partial reply (the gateway delivers a complete reply), so retries can never run anything twice.

**Questions for the user:**
1. Confirm limits: 30 steps then ask, same call same result 3 times then warn then pause, 5 failed tool calls in a row then pause (proposed).
2. Optional token or request cap per run?

**Tasks:**
1. Migration: `runs`, `run_events`, `checkpoints`.
2. States: `queued`, `running`, `waiting_approval`, `paused`, `done`, `failed`, `cancelled`, with pause reasons (quota, license, limit, user).
3. Loop: build context (`{run}` source), call gateway, if no tool calls finish, else for each call check scope (M11, narrowed by agent `tools`), validate, guard (M12), run (M8), save step, repeat.
4. `runtime.start({agent, task, projectId, environment, limits})`, `pause`, `resume`, `cancel`. Cancel stops the model call and any running command.
5. Taint: set `tainted` on the run when an untrusted result arrives; pass to the guard (F-18).
6. Checkpoints: after each step that changes files, save run state with the snapshot id (F-26). After a crash a run shows `paused`; a tool that was running is **not** repeated; the model is told its result is unknown so it can check.
7. Quota and license: when every provider is out of quota the run pauses with the time to try again; `LICENSE_INVALID` pauses with that reason (F-10).
8. Loop detection and limits as in the questions.
9. Help for weaker models: short system prompt, only the needed tools, a task list kept in view (`TodoWrite`), option for one tool call at a time, and a closing statement of what was checked.
10. Subagents: an agent can start a subagent with its own context and receive a short result; a subagent never has more permissions than its parent.
11. Events and streams `run:<id>` and `agents` (F-20); replay from `run_events` (F-34).
12. A command-line script to run an agent on a sample project.

**Adds:** `runtime.*`, tables, streams.

**Consolidation fixes applied:** F-10, F-14, F-18, F-20, F-26, F-28, F-34.

**Tests (with the fake provider):** fixes a failing test in a small sample project; cancel stops everything; a killed Core resumes without repeating a change; a looping model is stopped; quota exhaustion pauses; permission prompts block as expected.

**Definition of done:**
- [ ] Sample task finished from the script.
- [ ] Cancel, pause, resume work.
- [ ] Crash recovery does not repeat changes.
- [ ] Loop detection works.

**How the user will try it:** run the sample project script and watch the printed steps and approvals.

---

### WP-18 · M16 Agent and team definition files

**Depends on:** WP-12, WP-14. **Size:** Medium.

**What it is (plain words):** An agent is a small text file: name, job, allowed tools, kind of model. A team is a second file saying who manages, who reviews whom and when to ask the user. The format follows Claude Code subagents.

**Questions for the user:** Confirm the extra fields `task`, `environment`, `maxSteps` and the new `format` version field.

**Tasks:**
1. Agent file: markdown with frontmatter (`name`, `description` required; `tools`, `task` default `code`, `model`, `environment`, `maxSteps`, `format`) and the instructions below.
2. Team file (YAML): `name`, `manager`, `members`, `maxParallel` (can only lower the global limit), `review` rules, `approve` points.
3. Locations: `.athang/agents/`, `.athang/teams/`, app data folder, read-only imports from `.claude/agents/` and plugins; project beats global; plugin agents get the plugin name as a prefix.
4. Validation with errors naming the file and field; unknown fields kept and ignored with a note.
5. Claude model names (`sonnet`, `opus`) in imported files map to a task class unless the user added that model.
6. **A file can narrow what an agent does but never grant permission.** Untrusted projects cannot raise permissions.
7. `agents.*` and `teams.*` (list, save, validate); a plain form is built later in WP-25.

**Consolidation fixes applied:** F-16, F-22, F-23, F-37.

**Tests:** a Claude Code subagent file loads unchanged; form-style edits and hand edits keep each other's content; a missing team member errors before the run starts; a project file cannot raise its own permissions.

**Definition of done:**
- [ ] All tests pass. Validation messages are clear.

**How the user will try it:** drop a sample agent file in `.athang/agents/` and list it through the script.

---

### WP-19 · M18-A Self mode logic (tasks)

**Depends on:** WP-17, WP-18. **Size:** Medium to Large.

**What it is (plain words):** The task system for **Self mode**, where the user is the manager: assign agents, chain tasks, run in parallel, send extra instructions and accept or redo results. Built first without a screen, because it needs no planning by a model.

**Questions for the user:** Confirm `limits.maxParallelRuns` default of 2.

**Tasks:**
1. Migration: `tasks` (id, title, agent, dependsOn, acceptance, status).
2. Statuses: `blocked`, `ready`, `running`, `review`, `done`, `failed`. **The program, not the model, schedules tasks.**
3. Actions: assign, chain (start B when A is accepted and pass its result), run in parallel (separate worktrees), message (applied at the agent's next step), edit prompt (this run only, or save to the agent file), pause, cancel, redo.
4. Finished tasks wait for accept, redo or discard. Accept merges changes (conflicts shown to the user).
5. A chained task does not start if the one before failed.
6. Direct environment allows one file-writing agent at a time; parallel writers need worktrees.
7. Global limit `limits.maxParallelRuns` (default 2); extra tasks wait in a queue.
8. A restart keeps tasks and results.
9. `self.*` methods and a script to drive it.

**Consolidation fixes applied:** F-23, F-26, F-27.

**Tests:** two agents run at once without touching each other's files; a chain passes the first result to the second; a message reaches a running agent at its next step; restart keeps tasks.

**Definition of done:**
- [ ] All four tests pass. Queue limit respected.

**How the user will try it:** run a script that assigns two tasks and chains a third.

---

### WP-20 · M20-B Chat tools

**Depends on:** WP-08, WP-17. **Size:** Medium.

**What it is (plain words):** Chat that can use tools: read files, run commands, use MCP and plugin tools, with the user's approval boxes. It uses the same loop as agents (a single agent with no team), so there is no second tool loop to maintain.

**Questions for the user:** Which project folder should a chat use when it has none? (Proposed: tools off until a folder is chosen.)

**Tasks:**
1. Per-thread tool selection using scopes (mode `chat`).
2. A chat with tools runs as a one-agent run in the runtime; its events appear in the chat stream.
3. Approval boxes shown inline and in the approvals list.
4. The AI may propose saving a memory note; the app asks before writing it to `.athang/memory/`.
5. Slash commands from plugins work in chat.

**Consolidation fixes applied:** F-27, F-31.

**Tests:** a chat edits a file with approval; deny gives the AI a readable refusal; tool results never change permissions.

**Definition of done:**
- [ ] Tools work in chat with approvals. No second loop exists.

**How the user will try it:** open a chat in a sample project and ask it to fix a typo in a file.

---

# PHASE 6. EDITOR

### WP-21 · M14 Terminal service

**Depends on:** WP-10, WP-02. **Size:** Medium.

**What it is (plain words):** The built-in terminal tabs for the user. The AI's own commands run separately, so the AI never types into the user's shell and always gets a clear exit code.

**Approach and technology (verify first):** `node-pty` (uses ConPTY on Windows; check prebuilt binaries for the pinned Electron) and xterm.js.

**Questions for the user:** Default shell on Windows (PowerShell 7, then Windows PowerShell, Git Bash, Command Prompt)? (Proposed order as listed.)

**Tasks:**
1. Shell detection per system; user default setting.
2. `terminal.open/write/resize/close/share`; `share` sends selected text to the AI (the AI sees the terminal only through this).
3. Output over `terminal:<id>` with flow control so a flood cannot freeze the app; last 5,000 lines kept for reload.
4. Long-running commands (for example a development server) start in the background in their own tab with a stop button; stopping kills the whole tree.
5. Closing the app stops every process it started.
6. AI commands: the `Bash` tool shows its command and output in a read-only tab or log entry.
7. Plain xterm.js tab strip.

**Consolidation fixes applied:** F-03, F-19, F-41.

**Tests:** PowerShell on Windows with colors, Ctrl+C and resize; an endless printing command does not freeze the window; stopping a server stops its children; reload keeps the screen.

**Definition of done:** [ ] All tests pass. [ ] No stray processes after quit.

**How the user will try it:** open two tabs, run a dev server in one and stop it.

---

### WP-22 · M6-B Project index

**Depends on:** WP-07, WP-10. **Size:** Medium.

**What it is (plain words):** Lets the AI find the right files in a big project: a file list, text search and the names of functions and classes.

**Approach and technology (verify first):** ripgrep for text; tree-sitter for symbols, preferring the WASM build (`web-tree-sitter`) to avoid another native module. Embeddings are **off** (they would send code to a provider).

**Questions for the user:** Which programming languages first? (Affects the tree-sitter grammars.)

**Tasks:**
1. File list that respects `.gitignore`, updated by the shared `FileWatcher`.
2. Text search through ripgrep.
3. Symbol extraction for the chosen languages.
4. Retrieval: pick the most relevant files for a request and add them to `context.build` at the lowest priority.
5. Secret files (`.env`, keys) are never indexed or added automatically.

**Consolidation fixes applied:** F-29, F-32.

**Tests:** a project with thousands of files stays responsive; `.env` never appears in an automatically built request.

**Definition of done:** [ ] Retrieval improves a sample question. [ ] Index updates on file changes. [ ] Secrets excluded.

**How the user will try it:** ask a question about a sample project and see which files were chosen.

---

### WP-23 · M21 IDE mode

**Depends on:** WP-16, WP-20, WP-21, WP-22. **Size:** Very large (three internal checkpoints).

**What it is (plain words):** A simple code editor with the AI beside it: files on the left, the editor in the middle with a terminal below, the AI chat on the right. The user selects code, asks for a change, sees exactly what will change, then accepts or rejects.

**Approach and technology (verify first):** Monaco (check workers under the strict CSP early). The screen never reads the disk itself; it asks Core through `files.*`. IDE mode uses the Direct environment in v1.

**Questions for the user:** Which languages need error checking first? (v1 relies on Monaco's built-in TypeScript and JavaScript; language servers are added one language at a time later.)

**Tasks:**

*Checkpoint 23.1: open, edit, save*
1. Layout with resizable, hideable panels (plain).
2. Open folder (folder dialog in Main plus a grant), file tree, tabs, save.
3. File changes on disk reload the file; if the user also has unsaved edits, show both and ask. Unsaved edits survive an app crash. Large and binary files open with a warning or not at all.
4. Terminal panel (WP-21).

*Checkpoint 23.2: AI*
5. Search panel (ripgrep).
6. AI panel = the chat with project tools (WP-20), aware of the open file and selection; its file changes appear as diffs to approve.
7. **Inline edit:** select code, type what is wanted, see a diff, accept or reject. A change is refused if the file was edited meanwhile. Accepted edits use `source: user` (no permission prompt, snapshot taken, audit-logged) (F-24).
8. A rejected AI change leaves the file untouched.

*Checkpoint 23.3: git and checks*
9. Git panel: changed files, diff, stage, commit through `GitService`.
10. Problems panel from Monaco's built-in language support.

**Consolidation fixes applied:** F-02, F-19, F-24, F-27, F-29, F-32.

**Tests:** edit and save on Windows; rejected change leaves the file untouched; unsaved work never silently overwritten; a project with thousands of files stays responsive; Monaco works under the CSP.

**Definition of done:** [ ] All three checkpoints approved. [ ] All tests pass. [ ] Real project edited by the user.

**How the user will try it:** open a real small project, ask the AI for a change, accept it, roll it back from a snapshot.

---

### WP-24 · M7 Autocomplete

**Depends on:** WP-23, WP-05. **Size:** Medium.

**What it is (plain words):** Grey suggested code at the cursor, accepted with Tab. Speed matters more than cleverness, so it has its own rules.

**Approach and technology (verify first):** Fill-in-the-middle (FIM) models read code before and after the cursor. First candidate: Mistral's Codestral through its FIM endpoint. Verify current price, limits and terms. Monaco's inline completions provider.

**Questions for the user:**
1. Autocomplete **on by default** once a suitable key is added (proposed) or switched on by hand?
2. Daily request cap default?
3. Is a completion-capable key available? Without one, autocomplete stays off and Settings explains why.

**Tasks:**
1. Debounce 300 ms; cancel on typing; reuse a suggestion if the user types its characters.
2. Context: up to about 2,000 tokens before the cursor and 500 after, plus file name and language.
3. `gateway.complete` with its own failure rules (F-39): no reply in 2 s is dropped silently; an error is dropped and the next pause tries again; 3 failures in a row switch to the next FIM model; rate or daily limit switches model or pauses and shows it in the status bar. Only keys with the `completion` purpose are used.
4. Cache recent suggestions; skip when text is selected or the cursor is in a word.
5. On/off switch, manual shortcut, daily cap.
6. Always off in secret files such as `.env`. Say in Settings that nearby code is sent to the provider.

**Consolidation fixes applied:** F-15, F-39.

**Tests:** suggestion usually within 1 s on a good connection; stale suggestions never appear after typing; a slow provider never blocks typing; the daily cap stops requests.

**Definition of done:** [ ] All four behaviours verified manually by the user.

**How the user will try it:** type code in the editor and press Tab on a suggestion.

---

# PHASE 7. TEAMS AND VIEWS

### WP-25 · M18-B Self mode screen

**Depends on:** WP-19, WP-23. **Size:** Medium.

**What it is (plain words):** The screen for Self mode: the user's agents, what each is doing, and controls to assign, chain, message, accept, redo or discard. It also contains the plain form for editing agent files.

**Questions for the user:** Confirm the layout below.

```
Left:   your agents, each with its status
Middle: the chosen agent's messages and tool calls, with a text box
Right:  task list and pending approvals
```

**Tasks:**
1. The three-column screen. Each agent shows its current model, step count and requests used.
2. Controls for every action in WP-19.
3. Agent form: name, description, tool checkboxes, model, a large instruction box. It saves the same file, so hand edits and form edits keep each other's content. Team form for the team file.
4. The pending approvals list shows permission, plan and result kinds clearly named (F-27).
5. Ability to take over a Manager run (the manager pauses; its plan and tasks become the user's). Handing back comes later.

**Consolidation fixes applied:** F-06, F-27.

**Definition of done:** [ ] Two agents run at once from the screen. [ ] A chain passes results. [ ] A message reaches a running agent at its next step. [ ] Closing and reopening keeps tasks.

**How the user will try it:** assign two tasks to two agents on a sample project and watch both.

---

### WP-26 · M17 Manager mode

**Depends on:** WP-19, WP-25. **Size:** Large.

**What it is (plain words):** The user gives a goal. A **manager agent** writes a plan, hands tasks to workers, a reviewer checks results, and the user gets a report and the final changes. At checkpoints the user chooses approve, decline or redo with feedback, and a redo affects only that task.

**Questions for the user:**
1. Cap tasks per plan (proposed 10), review rounds (proposed 2) and requests per run?
2. Start with 2 agents in parallel?
3. First version without "Lead" agents? (Proposed: yes, add later.)

**Tasks:**
1. Migration: `board_entries` (shared notes: decisions, task results, file lists). Agents receive only the entries their task needs, not each other's chats.
2. Flow: goal and team chosen, manager writes a plan (tasks, assignees, dependencies, how to check each), a **plan approval** is created (kind `plan`), then ready tasks run as separate runs in worktrees, a reviewer checks each result and can send it back up to the cap, accepted work merges into one run branch and is tested, the user receives the report and diff. **Nothing reaches the user's branch without approval.**
3. Choices: Approve, Decline (stops the run on a plan; drops the task and asks the manager to adjust on a result), Redo with feedback (new plan or rerun that task). A redo marks dependent tasks out of date so they run again.
4. Before starting, show a rough count of requests and what the providers have left, from `gateway.status()` (F-09). Count summaries and planning requests too.
5. When quota runs out, pause and keep finished work.
6. A merge conflict goes to one agent to resolve once, then to the user.
7. A failed task is reported clearly, never hidden in the summary.
8. First version: one manager, workers, one reviewer, tasks one at a time shown as a plain list. Then parallel work.

**Consolidation fixes applied:** F-06, F-09, F-23, F-26, F-27, F-33.

**Tests:** a small feature goes from goal to reviewed diff on the fake provider; redo of one task leaves unrelated work alone; restart keeps the plan and finished tasks; a failed task is reported.

**Definition of done:** [ ] All tests pass. [ ] Real small feature built by the user's real keys.

**How the user will try it:** give the goal "add a dark theme toggle" on a sample project and review the plan.

---

### WP-27 · M19 Office view

**Depends on:** WP-17, WP-25. **Size:** Small to Medium.

**What it is (plain words):** A "who is doing what" screen. In v1 it is crude: black-outlined boxes with text, one per agent, with the manager on top. Pixel art can replace the boxes later without changing anything underneath, because the view only reads the event streams.

```
+------------------------+  +------------------+
| MANAGER: planner       |  | waiting for you 1|
| working: writing plan  |  +------------------+
+------------------------+
+--------------+  +--------------+  +--------------+
| coder        |  | tester       |  | reviewer     |
| CODING       |  | IDLE         |  | BLOCKED      |
| task 2 of 5  |  |              |  | needs task 2 |
+--------------+  +--------------+  +--------------+
```

**Tasks:**
1. Subscribe to streams `agents` and `approvals`. Plain React boxes, no graphics library in v1.
2. States written in words: Idle, Thinking, Coding or using a tool, Blocked (waiting for a task or quota), Needs approval, Done or failed.
3. Clicking a box opens the same side panel as Self mode (messages, tool calls, diff, model, tokens, approval buttons), not a second copy.
4. A pending approval is visible without opening any box. Ten agents fit in a scrollable grid.

**Consolidation fixes applied:** F-20, F-27.

**Definition of done:** [ ] Boxes change state as agents work. [ ] Reopening shows the correct state. [ ] Pending approval visible at a glance.

**How the user will try it:** run a team and watch the boxes.

---

### WP-28 · M22 Workspace and transfer

**Depends on:** WP-23, WP-26. **Size:** Medium.

**What it is (plain words):** Lets work move from a chat to a project and then to the editor or the agent team without explaining everything again. **Promote to project** writes a plan file (`SPEC.md`) from the chat, makes the folder and sets up git.

**Questions for the user:**
1. Where should new project folders be created by default?
2. Should the secret check block or only warn? (Proposed: warn and require confirmation.)

**Tasks:**
1. Promote flow: choose name and folder (dialog in Main, grant to Core), the AI drafts `SPEC.md` (goal, decisions, technology, open questions, next steps), the redactor checks the draft for keys, the user edits and confirms, then Core writes the files, runs `git init` if needed, creates the `projects` row, and links the thread. No overwrite in an existing folder without asking. No code is generated or installed at this step.
2. Open in IDE (the thread appears in the AI panel); Run with agents (`SPEC.md` becomes the goal for Self or Manager mode); Ask in chat (a new thread loaded with the spec and notes).
3. Recent projects list, Open folder for existing code (sets `trust` after the user chooses to trust it), missing folder handling, Remove project (keeps files, asks about snapshots and worktrees).
4. M6 reads `SPEC.md`; run histories are not copied into chats.

**Consolidation fixes applied:** F-02, F-04, F-31, F-36, F-37.

**Tests:** a planning chat becomes a project with an accurate edited spec; IDE opens with the conversation available; an agent can name decisions made in the chat; cancelling leaves the disk unchanged.

**Definition of done:** [ ] Tests pass. [ ] Walk through a real chat to project to IDE to agent run.

**How the user will try it:** plan an app in chat, promote it, open it in IDE.

---

### WP-29 · M10-B Plugin host (hooks, subagents, marketplaces)

**Depends on:** WP-14, WP-17, WP-18. **Size:** Medium to Large.

**What it is (plain words):** The rest of plugin support: install from a git address or a marketplace list, updates, hooks (small scripts that run at set moments), and plugin-provided agents.

**Questions for the user:** Which marketplace or git address should be used for testing? Is git installed (needed for git addresses)?

**Tasks:**
1. Marketplace support (`.claude-plugin/marketplace.json`): add a marketplace, pick a plugin, install at an exact version; updates are manual, and new or changed commands need approval again.
2. Hooks: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart` first. Hook commands run as separate processes with a time limit and `${CLAUDE_PLUGIN_ROOT}` set. A hook may block a tool call but can **never skip** the user's permission rules. On Windows many hook scripts need Git Bash; say clearly when it is missing.
3. Plugin subagents join the agent list with a prefix; they cannot add their own hooks, MCP servers or permission modes.
4. Check each plugin's licence and do not use another company's name or branding for the marketplace.

**Consolidation fixes applied:** F-03, F-04, F-37, F-41.

**Tests:** a sample plugin with a hook and an agent works; a hook cannot bypass permissions; unapproved changes do not run.

**Definition of done:** [ ] All tests pass. [ ] Update flow approved by the user.

**How the user will try it:** install a plugin from a git address and see its hook run.

---

# PHASE 8. PRODUCT

### WP-30 · M23-C Settings: Usage and General screens

**Depends on:** WP-05, WP-23. **Size:** Small to Medium.

**What it is (plain words):** The last settings screens: usage (requests and tokens used, limits left, which models are cooling) and general settings.

**Tasks:**
1. **Usage:** from `gateway.status()` and `usage`; say whether numbers are reported by the provider or estimated; export option.
2. **General:** default shell, data folder (read-only display), autocomplete switch, AI chat titles switch, maximum parallel runs, privacy and statistics switch (the real switch arrives in WP-32), delete all local data (with a strong confirmation).
3. Every setting shows its default and can be reset; invalid values are refused with plain words.

**Consolidation fixes applied:** F-33, F-35, F-23.

**Definition of done:** [ ] Usage matches the database. [ ] Settings apply without restart.

---

### WP-31 · M24 Licensing

**Depends on:** WP-04, WP-05. **Size:** Medium.

**What it is (plain words):** Customers buy the app once and receive a **license key**, which only unlocks Athang. It is separate from their own **API keys**. If the license lapses, their chats and projects stay readable and exportable, but new AI requests stop.

**Approach (verify first):** Use a merchant of record that handles sales tax and issues license keys. **Do not use Lemon Squeezy** (it stops processing payments on 31 March 2027). Candidates for a seller in India: Dodo Payments or Polar; Paddle needs a self-built license system. Check fees, approval rules and licence features on the provider's own site.

**Questions for the user:**
1. Which provider? Has an account been started (approval takes time)?
2. Updates included for one year (proposed) or forever?
3. Free trial of 14 days (proposed)?
4. Devices per key (proposed 3)?

**Tasks:**
1. `LicenseProvider` interface so the provider can be changed; one implementation.
2. `license.activate/status`; the key and activation stored in the vault; recheck about weekly when online; keep working 30 days offline after the last good check; allow deactivating a computer to move the key.
3. `license.canRun()` replaces the gateway stub (F-10). Error `LICENSE_INVALID`; runs pause with that reason; stream `license`.
4. A provider outage must never lock out a paying user.
5. Screens: activate, status, trial remaining, deactivate. Plain.
6. Keep protection simple; a determined person can bypass any desktop check.

**Consolidation fixes applied:** F-10.

**Tests:** test-mode purchase produces a key that activates; a refunded key stops at the next check; works offline within 30 days; provider outage does not lock out.

**Definition of done:** [ ] All tests pass. [ ] Real test purchase made by the user.

---

### WP-32 · M26 Privacy and diagnostics

**Depends on:** WP-02. **Size:** Small.

**What it is (plain words):** Athang collects nothing about the user's work. Usage statistics are off unless turned on. Nothing is sent to the seller except update and license checks.

**Tasks:**
1. Data policy: prompts, replies, code, file names, paths and API keys are **never** sent to the seller. Model requests go straight to the providers the user added.
2. **Export diagnostics:** a cleaned file (Redactor applied) the user can read and email. No raw memory dumps.
3. Optional opt-in statistics (feature counts, error types) off by default; no collection server in v1 unless the user decides to add one.
4. Delete all local data (chats, keys, logs).

**Consolidation fixes applied:** F-05.

**Tests:** with statistics off the app contacts only providers, updates and licensing; a planted test key never appears in an export; delete-all removes everything.

**Definition of done:** [ ] All tests pass. [ ] User read a sample export.

---

### WP-33 · M25 Distribution

**Depends on:** WP-31, WP-32. **Size:** Medium to Large.

**What it is (plain words):** Turns the code into installers that people can trust, and keeps them up to date.

**Approach (verify first):** electron-builder; electron-updater with signed releases only. Windows: NSIS installer with a code signing certificate. Microsoft's cheaper signing service is limited by country, and individuals must be in the US or Canada, so from India plan on an **OV certificate** (roughly 150 to 300 US dollars a year; certificates last at most about 460 days, so record the renewal date). A new publisher can still see a SmartScreen warning until reputation builds. macOS: Apple Developer signing and notarization. Linux: AppImage and deb with published checksums.

**Questions for the user:** Which certificate authority? Is an Apple developer account wanted now? Where will releases be hosted?

**Tasks:**
1. Release pipeline: tag a version, CI tests and builds, CI signs with secrets held protected, test the installer and the upgrade on a clean machine, publish to beta then stable with release notes.
2. Updates: check at startup and once a day, download quietly, ask before restarting, **never restart while an agent is running** (ask Core `activeRuns`). Two channels, `beta` and `stable`. Back up the database before a new version migrates it. To undo a bad release publish a fixed higher version.
3. Updates stop for customers whose update period ended; their current version keeps working.
4. Uninstall asks whether to keep the user's data.

**Consolidation fixes applied:** F-01, F-48.

**Tests:** a clean Windows machine installs and shows the publisher name; an old version updates and keeps its chats; a tampered update is refused.

**Definition of done:** [ ] All tests pass on a clean machine. [ ] Signing works.

---

### WP-34 · M27-B Full quality: end-to-end and agent evals

**Depends on:** all. **Size:** Medium to Large.

**What it is (plain words):** The safety net for the whole app: tests that start the real app on all three systems and a small set of sample jobs that check agents still finish real work after changes.

**Tasks:**
1. Playwright for Electron: install, add key (fake provider), chat, restart, plus key flows from the Definition of Done lists.
2. CI matrix: Windows, macOS, Linux; builds installers on merges to `main`; releases run end-to-end tests and signing.
3. **Agent evals:** start with 10 tasks (for example fix a failing test in a small project). Record pass or fail, steps and tokens. Run when prompts, models or the runtime change.
4. Dependencies locked, scanned for known problems and updated on a schedule; secrets never available to pull requests from outside.
5. Must-fail tests: a broken retry rule fails a test; a permission bypass fails a test.
6. A fresh copy of the code builds with two commands.

**Consolidation fixes applied:** F-42, F-46.

**Definition of done:** [ ] CI green on all three systems. [ ] Evals run and recorded. [ ] Must-fail tests in place.

---

### WP-35 · M28 Legal and compliance

**Depends on:** all (and runs in parallel from Phase 2). **Size:** Medium (non-code).

**What it is (plain words):** The legal checks before taking money: provider terms, third-party licences, the user agreement and the privacy policy. This is not legal advice. A qualified lawyer should review the final texts.

**Tasks:**
1. Review each supported provider's terms for: use through a third-party app, several keys or accounts, free-tier data use for training, and any limits on reselling or pooling. **The BYOK design is intended to keep this safe: never pool the seller's keys for paying users and never rotate accounts to dodge limits.**
2. Third-party licence inventory (an SBOM generated in CI) and the notices file shipped with the app. Flag any GPL or AGPL dependency.
3. Do not use another company's names or branding ("Claude Code", "Antigravity", provider names) as the product name. Using them only to describe compatibility is fine.
4. Draft the end-user licence agreement and privacy policy (match WP-32 exactly), and the refund policy (match the payment provider).
5. Check the product name for conflicts before launch.

**Definition of done:** [ ] Written findings in `docs/legal/`. [ ] Lawyer review done (user's decision). [ ] Texts match actual app behaviour.

---

## PART 8. PARALLEL NON-CODE TRACK (start during Phase 2)

These do not wait for code and take weeks. The AI prepares checklists and drafts; the user does the sign-ups.

| Item | Start by | Notes |
|---|---|---|
| Provider terms review | WP-05 | Decides whether several keys per provider are allowed (see WP-35) |
| Payment provider account | WP-05 | Approval time. Choose and apply (see WP-31) |
| Windows signing certificate | WP-08 | Identity checks take time |
| Apple developer account | Phase 6 | Only if macOS builds are wanted |
| Name check and domain | WP-00 | Before any public use |
| Legal drafts | Phase 7 | Final after WP-32 and WP-31 |

---

## PART 9. APPENDICES

### 9.1 PROGRESS.md template (the AI creates and keeps it current)

```
# PROGRESS
Last updated: <date and time>
Repository state: <clean / has failing tests: say which>

## Current position
Current WP: WP-xx · <name>
Stage: EXPLAIN | WAITING GATE 1 | PLAN | WAITING GATE 2 | BUILD | VERIFY | CLOSE
Current task: <number and title>
Next step for the AI: <one sentence>
Waiting for the user: <question or nothing>

## Work packages
| WP | Module | Status (NOT STARTED / IN PROGRESS / DONE) | Tag | Date | Notes |

## Issues
| # | Severity | WP | Summary | Status | Decision |

## Decisions log (short; details in DECISIONS.md)

## How to resume
1) Read the master plan, the ANDREJ file and this file. 2) Run git status. 3) Continue at "Next step for the AI".
```

### 9.2 DECISIONS.md template

```
# DECISIONS
## Change requests
CR-<n> <date> Requested by: <user or AI>. What: ... Why: ... Affects: WP-.. Status: approved / rejected / pending
## Technology checks
<package>: version, last release, licence, Windows result, alternatives considered, decision and reason.
## Suggestions parked for later
```

### 9.3 Open decisions the AI must ask at the right WP

| Question | Asked in |
|---|---|
| Final product spelling and repository location | WP-00 |
| Own RPC layer or tRPC; log retention | WP-02 |
| Database library confirmation | WP-03 |
| Several keys per provider; Linux weak keyring behaviour | WP-04 |
| First providers; skip retries on daily limit; total wait; quality floors | WP-05 |
| Summarize threshold; read `CLAUDE.md` too | WP-07 |
| AI chat titles on or off; attachment types | WP-08 |
| "Allow everything" only in Docker; accept-edits mode | WP-09 |
| Git Bash or PowerShell for the AI's commands | WP-11 |
| Newly installed items off by default | WP-12 |
| Docker availability; copy uncommitted files into worktrees | WP-16 |
| Run limits; parallel runs default | WP-17, WP-19 |
| Languages for index and editor | WP-22, WP-23 |
| Autocomplete default and daily cap | WP-24 |
| Manager caps; no Lead agents at first | WP-26 |
| Default project folder; secret check behaviour | WP-28 |
| License provider, update period, trial, devices | WP-31 |
| Certificate authority, hosting for releases | WP-33 |

### 9.4 Short commands the user can say at any time

| User says | The AI must |
|---|---|
| "status" | Show the Current position block from PROGRESS.md and anything unclear |
| "explain WP-xx" | Do Stage 1 for that WP |
| "yes, plan it" | Move from Gate 1 to Stage 3 |
| "change the plan: ..." | Update the plan, show it, wait again |
| "approved, build" | Move from Gate 2 to Stage 5 |
| "stop" | Stop after the current command, save state, report |
| "issue?" | List any open issues, even small ones |
| "undo last task" | Revert that task's commit and say what changed |
| "change request: ..." | Write a Change Request and show its impact |
| "resume" | Run the Start prompt in 0.4 steps |

### 9.5 Before the very first session: checklist for the user

- [ ] Node.js (current LTS), pnpm and git installed on Windows.
- [ ] The ANDREJ file is at `C:\Athanga\SKILLS FOR CODING\ANDREJ` and the AI can open it (otherwise paste its text).
- [ ] This master plan is uploaded or pasted into the AI.
- [ ] A folder is chosen for the repository.
- [ ] The product name is decided (or ready to decide in WP-00).
- [ ] At least one provider account with an API key exists (needed by WP-05).

**End of master plan.** The AI begins with: "Which work package is next according to PROGRESS.md?" On a brand new project the answer is **WP-00**, and the AI starts with Stage 1 (Explain) and Gate 1.
