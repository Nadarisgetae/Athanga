# Technical Architecture Consolidation

This tab checks all 28 module designs against each other. It lists what is missing, what clashes, what is done twice, where data takes a wrong path and what must be built first. It is written so that you can follow it with the module tabs open next to it and no technical background.

## Summary at a glance

The designs fit together well in outline: the layers are clean and there is no real circular dependency. But **48 gaps** need a decision. None needs a redesign. Most are one missing small piece, one missing sentence or one missing table.

| Kind | Count | \[MUST\] | \[WHEN\] | \[NOTE\] |
| --- | --- | --- | --- | --- |
| A. Missing dependencies | 12 | 2 | 8 | 2 |
| B. Conflicting interfaces | 13 | 2 | 8 | 3 |
| C. Duplicated responsibilities | 8 | 0 | 3 | 5 |
| D. Data-flow problems | 8 | 1 | 4 | 3 |
| E. Build-order problems | 7 | 2 | 2 | 3 |
| **Total** | **48** | **7** | **25** | **16** |

**The seven \[MUST\] findings, in plain words:**

1. **F-01:** Main and Core need their own private link (for keys, quitting, browser logins and updates).
2. **F-02:** Core must not trust folder paths sent by the screen.
3. **F-13:** The reply events need `retry` and `reset` so retries do not leave old text behind.
4. **F-14:** The context builder must work for agent runs as well as chats.
5. **F-34:** Write down which data is replayed from memory, which from the database and which is lost.
6. **F-42:** Build the shared contracts and helpers before any module.
7. **F-43:** Build a minimal permission guard before any tool that changes things.

The corrected build order is in Part 6 and every open choice is in Part 7.

## Part 0: How to use this tab

### What this tab is for

Each module was designed one at a time. That is good for detail, but one module can quietly assume something another module does not provide. This tab collects those gaps in one place, says how to fix each, and says which module tab to change.

### The three labels

| Label | Meaning | When to deal with it |
| --- | --- | --- |
| **\[MUST\]** | Building will go wrong without this | Before writing any code |
| **\[WHEN\]** | Real problem, but it only bites when that module is built | Before building the module named |
| **\[NOTE\]** | Naming or small clean-up | Whenever convenient |

### How to check, step by step

1. Read **Part 1** to see the whole app in one picture.
2. Read **Part 2** to see what each module needs and who needs it.
3. Go through **Part 3**, one finding at a time. Each finding names the modules involved. Open those tabs and find the sentence it talks about.
4. Decide yes or no on each fix. Tell me, and I will edit the module tabs.
5. Use **Part 4** as the single list of who owns which data, method names and messages.
6. Read **Part 5** to follow real examples from start to end.
7. Use **Part 6** for the corrected build order and **Part 7** for open decisions.
8. Tick every box in **Part 8** before coding starts.

### Words used in this tab

| Word | Plain meaning |
| --- | --- |
| **Main** | The small program that opens the window and talks to Windows (M1) |
| **Renderer / UI** | The screen you see. It never touches files or keys directly |
| **Core** | The app’s brain. A separate program that does all real work (M2) |
| **Port / channel** | A private pipe two programs use to send messages |
| **Service** | One module’s part of Core, such as chat or vault |
| **Event stream** | A numbered feed of updates, such as new reply text |
| **Gateway / router** | The part that talks to AI providers and picks a model (M5) |
| **Pool** | All working keys the router can choose from |
| **API key** | A user’s own key for a provider such as Groq |
| **License key** | The key that unlocks Athanga itself (M24). Not an API key |
| **BYOK** | Bring your own key |
| **Vault** | Encrypted storage for keys (M4) |
| **Tool** | One action the AI can take, such as read a file (M8) |
| **MCP** | A standard way to plug in outside tools (M9) |
| **Plugin / skill** | A folder of extra abilities (M10) |
| **Scope** | A level where something is switched on or off (M11) |
| **Environment** | Where work happens: direct, worktree or Docker (M13) |
| **Snapshot** | A saved copy of the files before the AI changes them (M13) |
| **Run** | One agent doing one job |
| **Checkpoint** | A saved point in a run so it can resume (M15) |
| **Task** | One piece of work in a plan (M17, M18) |
| **Approval** | A question waiting for your answer |
| **Migration** | A numbered change to the database layout (M3) |
| **FIM** | Fill-in-the-middle: a model that completes code at the cursor (M7) |
| **Taint** | A mark that a run has read content that cannot be trusted |

## Part 1: The whole app in one picture

Think of a house. **Main** is the front door and the walls. **Core** is the working rooms. The **screen** is a window you look through, and it never gets to touch the furniture.

```
  YOU
   |
+--+-------------------+        +-----------------------------+
|  SCREEN (Renderer)   |        |  MAIN (M1)                  |
|  Chat, IDE, Office,  |        |  window, folder dialog,     |
|  Settings            |        |  keychain access, updates   |
+--+-------------------+        +------+----------------------+
   | private port (M2)                 | control channel (F-01)
   v                                   v
+--------------------------------------------------------------+
|  CORE (one separate program)                                 |
|                                                              |
|  Chat M20 | Runtime M15 | Teams M17/M18 | Terminal M14       |
|  Context M6 | Tools M8 | MCP M9 | Plugins M10                |
|  Scopes M11 | Permissions M12 | Environments M13             |
|  GATEWAY M5  -> providers   Vault M4   License M24           |
|  Database M3 (SQLite)        Logs, Redactor                  |
+--------------------------------------------------------------+
        |                |                  |
   AI providers     your project      MCP servers,
   (your keys)      folders, git      plugin scripts, Docker
```

### Three promises the whole design relies on

1. **The screen is not trusted.** It cannot read files, keys or the database. It can only ask Core.
2. **Everything goes through Core.** There is one place where each job is done.
3. **Every action passes the guard.** Any tool that changes something is checked by M12.

Most findings in Part 3 are places where one of these promises is not yet fully backed by a design.

### The seven layers

A module may use modules in its own layer or below it, never above. This keeps the app from tangling.

| Layer | Modules |
| --- | --- |
| 0. Shared contracts and helpers | Message types, error codes, event types, redactor, backoff, process helper. Tests from M27 |
| 1. Foundation | M1 Shell, M2 Core, M3 Database, M4 Vault |
| 2. Intelligence | M5 Gateway, M6 Context |
| 3. Tools and safety | M8 Tools, M9 MCP, M10 Plugins, M11 Scopes, M12 Permissions, M13 Environments |
| 4. Running | M14 Terminal, M15 Agent runtime |
| 5. Orchestration | M16 Agent files, M17 Manager, M18 Self mode |
| 6. Screens | M7 Autocomplete, M19 Office, M20 Chat, M21 IDE, M22 Workspace, M23 Settings |
| 7. Product | M24 Licensing, M25 Distribution, M26 Privacy, M27 Quality, M28 Legal |

Two places look like they break this rule, and both are fine:

- **M5 and M6 look circular.** M6 calls the gateway to write summaries, and M5 takes a “build the request” function. M5 never imports M6. The caller hands over the function, so the arrows only point one way.
- **M5 and M24.** The gateway must check the license before each call. That is a layer 2 module calling layer 7. Fix: M24 is a small interface (`license.canRun()`) in layer 1, and only the payment screens live in layer 7. See F-10.

## Part 2: Every module at a glance

“Needs” means the module cannot work without it. “Used by” means who calls it. “Step” refers to the corrected build order in Part 6.

| Module | Needs | Used by | Owns | Step |
| --- | --- | --- | --- | --- |
| **M1** Platform shell | M2 (to start Core) | Everything on screen | Window, preload bridge, main side of the control channel, folder-dialog grants | 1 |
| **M2** Core daemon | M1 port, shared types | All modules | Message protocol, event streams, logging, Core side of the control channel | 1 |
| **M3** Persistence | M2 | M4 (key info), M5, M6, M11, M12, M15, M17, M18, M20, M22 | Database file, migrations, the table register | 1 |
| **M4** Key vault | M1 control channel, M3 | M5, M9, M24 | `vault.json`, key ids, `getSecret` | 2 |
| **M5** Model Gateway | M4, M3, M24 check | M6, M7, M15, M20, M21 | Adapters, catalog, router, health, usage rows | 2 and 3 |
| **M6** Context engine | M3, M5 (summaries), M10 (skills), M22 (SPEC) | M15, M20, M21 | `context.build`, summaries, memory, index | 3 |
| **M7** Autocomplete | M5 `complete`, M21 editor | M21 | FIM requests, cache | 6 |
| **M8** Tool registry | M12, M11, M13 | M9, M10, M15, M20, M21 | Tool type, registry, built-in tools | 4 |
| **M9** MCP client | M8, M4, M11, M12, process helper | M8, M15 | Server connections, lifecycle, approvals of commands | 4 |
| **M10** Plugin host | M8, M9, M6, M11, M16 | M6, M15, M16 | Installed plugins, manifest loading, hooks | 4 basic, 7 full |
| **M11** Scope resolver | M3 | M8, M15, M16, M23 | Scope rules, `scopes.resolve` | 4 |
| **M12** Permissions | M3, M2 events | M8, M9, M10, M15, M21 | Permission rules, audit log, approvals table, secret patterns | 4 |
| **M13** Environments | Process helper, Git service | M8, M14, M15, M17, M21 | Direct, worktree, Docker, snapshots, Git service | 4 and 5 |
| **M14** Terminal | M13, M2 | M8 (command capture), M21 | PTY sessions | 5 |
| **M15** Agent runtime | M5, M6, M8, M11, M12, M13, M3 | M17, M18, M19 | Runs, states, limits, checkpoints | 5 |
| **M16** Agent files | M11, M10 | M15, M17, M18 | Agent and team file formats | 5 |
| **M17** Manager mode | M15, M16, M13, task system | M19, M22 | Planner, review loop, shared board | 7 |
| **M18** Self mode | M15, M16, M13 | M17, M19 | Task system, self-mode screen | 5 and 6 |
| **M19** Office view | M2 events | None | Office screen only | 7 |
| **M20** Chat mode | M5, M6, M3, M2 | M22 | Chat service, chat screen | 3 |
| **M21** IDE mode | M13, M14, M7, M5, M12, M8 | M22 | Editor screen, file service for the UI | 6 |
| **M22** Workspace | M3, M6, M13, M21, M17, M18 | None | Projects, SPEC.md, promote flow | 7 |
| **M23** Settings | Every module it shows | None | Settings screens only | 2 to 6 |
| **M24** Licensing | M4 | M5, M25 | License provider interface | 8 |
| **M25** Distribution | M1, M24, M27 | None | Installers, signing, updates | 8 |
| **M26** Privacy | M2 logs, redactor | None | Diagnostics export | 8 |
| **M27** Quality and CI | None | All | Tests, fake providers, CI | 0 onward |
| **M28** Legal | Reads all | M24 to M26 | Terms review, licenses, policies | Start early, finish 8 |

## Part 3: Findings

Each finding has an id (F-01 and so on), the modules it touches, what is wrong, the proposed fix and the tab to change. Findings are grouped in five kinds: missing dependencies (A), conflicting interfaces (B), duplicated responsibilities (C), data-flow problems (D) and build-order problems (E).

### A. Missing dependencies

Something one module relies on is not designed anywhere.

**F-01 \[MUST\] The link between Main and Core is not defined**

- **Modules:** M1, M2, M4, M9, M22, M25.
- **Problem:** M2 defines only the pipe between the screen and Core. But several jobs need Main and Core to talk. M4 needs Main to encrypt and decrypt keys, because `safeStorage` works only in Main. M1 must tell Core to save work before quitting. M9 needs Main to open the browser for a login. M25 must ask Core whether agents are running before it restarts for an update. M1 must tell Core where the data folder is.
- **Fix:** Add a second, small **control channel** between Main and Core, separate from the screen’s port. Messages: `ready`, `paths`, `encrypt`, `decrypt`, `openExternal`, `shutdown`, `activeRuns`, `folderGrant`. The screen can never use it.
- **Change in:** M2 (new section “Control channel”), M1 (list who sends what), M4 (point to it).

**F-02 \[MUST\] Core trusts folder paths coming from the screen**

- **Modules:** M1, M2, M21, M22.
- **Problem:** M1 says the screen is untrusted, but M22 lets the screen send Core a folder to open as a project. A hijacked screen could name any folder on the computer.
- **Fix:** The folder dialog runs in Main. When you pick a folder, Main gives Core a **grant** for that exact path over the control channel. Core opens project folders only if they have a grant or are already saved in the database.
- **Change in:** M1, M22, M21 (“Open folder”).

**F-03 \[WHEN\] No shared way to start and stop programs**

- **Modules:** M8 (`Bash`), M9 (stdio servers), M10 (hooks), M13 (Docker, worktrees), M14 (PTY).
- **Problem:** Five modules each start child programs, and each needs a time limit, cancel, stopping the whole process tree and a cleaned environment. On Windows, stopping a tree is awkward. Five copies will behave differently.
- **Fix:** One `ProcessManager` helper in Core, with `spawn`, `killTree` and `cleanEnv`. All five modules use it. Environments (M13) build on it.
- **Change in:** M2 (list helpers), M8, M9, M10, M13, M14.

**F-04 \[WHEN\] No shared Git service**

- **Modules:** M8 (`Git` tool), M13 (worktrees, snapshots), M17 (merging), M21 (git panel), M22 (`git init`), M10 (install from git address).
- **Problem:** Six places run git commands. Nobody checks that git is installed, and each would handle errors differently.
- **Fix:** One `GitService` owned by M13. It checks at startup that git exists and says plainly if not. Everyone else calls it.
- **Change in:** M13 (owner), M8, M21, M22, M10.

**F-05 \[WHEN\] Secret removal is described in four places**

- **Modules:** M2 (logs), M4 (rules), M12 (tool results), M26 (exported reports).
- **Problem:** Four modules promise to remove keys from text. Four separate versions will miss different things.
- **Fix:** One `Redactor` in the shared layer. M4 supplies the list of known secret values to it (never to anyone else). M12 owns the list of key patterns. M2, M12 and M26 all call it.
- **Change in:** M12 (owner), M4, M2, M26.

**F-06 \[WHEN\] Pending approvals have no storage**

- **Modules:** M12, M17, M18, M19.
- **Problem:** M12 says a waiting approval survives a reload, but M3 has no table for it. M17 and M18 add more kinds of questions (approve a plan, accept a result).
- **Fix:** One `approvals` table and one `approvals` service. Each row has a `kind` (`permission`, `plan` or `result`), the run it belongs to, the details and the answer. The screen shows one list.
- **Change in:** M3 (table register), M12 (owner), M17, M18.

**F-07 \[WHEN\] Tables that other modules need are missing from M3**

- **Modules:** M3 and every module that saves data.
- **Problem:** M3 lists settings, projects, threads, messages, runs, run events, checkpoints and usage. But other tabs also need `providers`, `provider_keys` (labels and order, never the secret), `summaries` (M6), `scope_rules` (M11), `permission_rules` and `audit_log` (M12), `approvals` (F-06), `tasks` and `board_entries` (M17, M18), `plugin_installs` (M10) and `mcp_servers` (M9). The `usage` table has no key id (see F-35).
- **Fix:** Part 4 has the full table register with an owner for each. Each module adds its own migration when it is built. M3 keeps the register as an index.
- **Change in:** M3.

**F-08 \[WHEN\] The `.athanga/` folder is described in five tabs, with no single definition**

- **Modules:** M3, M6, M11, M16, M22, M23.
- **Problem:** `config.json`, `agents/`, `teams/`, `memory/` and `SPEC.md` are each mentioned somewhere. Nobody defines what is inside `config.json`, what is safe to commit, or which settings a project may override.
- **Fix:** Part 4 defines the folder layout. `config.json` gets one schema in the shared layer, with a `version` field, listing exactly which settings a project may override (models, scopes and limits only, per M23).
- **Change in:** M3, M11, M23.

**F-09 \[WHEN\] No way to ask the gateway what is left**

- **Modules:** M5, M17, M23.
- **Problem:** M17 promises a rough count of requests and what providers have left, and M23 shows a usage screen. M5 only offers `chat` and `complete`.
- **Fix:** Add `gateway.status()`: for each key, its state, remaining requests and tokens (and whether they are reported or estimated), and cooldown end. M17 and M23 call it.
- **Change in:** M5.

**F-10 \[WHEN\] The license check has no home**

- **Modules:** M5, M15, M24.
- **Problem:** M24 says new AI requests stop when a license is not valid. M5 never checks the license, and M15 has no state for a run stopped for that reason.
- **Fix:** M24 provides a small `license.canRun()` interface in the foundation layer. The gateway calls it before each provider call and returns the error `LICENSE_INVALID`. Runs pause with that reason. The payment screens stay in the product layer.
- **Change in:** M5, M15 (new pause reason), M24.

**F-11 \[NOTE\] ~~The product name is spelled two ways~~ — DECIDED: `Athanga`**

- **Modules:** All.
- **Problem:** The project file is called “athanga\_main\_idea”, while earlier drafts said “Athang”.
- **Decision:** The product name is **`Athanga`**. Use `.athanga/`, `ATHANGA.md`, `athanga.db`, `AthangaShell` and `Athanga` in the installer.
- **Status:** Standardized in both docs.

**F-12 \[NOTE\] A screen-to-app link feature has no user**

- **Modules:** M1.
- **Problem:** The bridge in M1 includes `onDeepLink`, but no module uses it. M9 logins will use a short-lived local address instead.
- **Fix:** Remove `onDeepLink` from the first version. Add it back when something needs it.
- **Change in:** M1.

### B. Conflicting interfaces

Two modules talk to each other but disagree on the shape of the conversation.

**F-13 \[MUST\] Retries are visible to the screen but the events cannot show them**

- **Modules:** M5, M3, M20.
- **Problem:** M5 discards a partial reply before each retry, and M20 shows “retry 2 of 3”. But M5’s event list has no retry event, and M3 saves partial text about once a second. Old partial text could stay in the database or on screen.
- **Fix:** Add to M5’s events: `retry {attempt, max, reason}`, `reset` (clear the partial text) and `switched {from, to}`. The chat service empties the saved partial reply on `reset`, and the screen clears its text.
- **Change in:** M5, M20, M3 (saving rule).

**F-14 \[MUST\] The context builder only understands chats, but agents have no chat**

- **Modules:** M6, M15, M20.
- **Problem:** M6 builds from a `threadId`. M15 runs have no thread. Their messages live in run events.
- **Fix:** `context.build(source, options)` where `source` is `{thread: id}` or `{run: id}`. Both return an ordered message list. M6 does not care where it came from.
- **Change in:** M6, M15.

**F-15 \[WHEN\] The model catalog is described differently in three tabs**

- **Modules:** M5, M6, M7.
- **Problem:** M5 lists context size, tools, vision, JSON mode and limits. But its router also needs a **quality level** (“minimum level for the task”), M7 needs a `fim` flag, and M6 needs to know how to count tokens for the model.
- **Fix:** One catalog entry shape in Part 4, with all of these fields.
- **Change in:** M5.

**F-16 \[WHEN\] “Which model” is asked in three different ways**

- **Modules:** M5, M16, M20, M23.
- **Problem:** M5 takes `task` and an optional `model`. M16 agent files have `task` and `model`. M20 offers “Auto” or a chosen model. M23 sets a first-priority model per task. The order of precedence is not written.
- **Fix:** One rule: a `model` given for this call comes first. Otherwise the agent’s `model`. Otherwise the first-priority model set for the task in M23. After the first choice, `task` sets the quality floor for fallbacks.
- **Change in:** M5, M16, M20, M23.

**F-17 \[WHEN\] Tool inputs are described in two formats**

- **Modules:** M2, M8, M9, M5.
- **Problem:** M2 uses Zod for its messages. M8, MCP and the model APIs all use JSON Schema for tools.
- **Fix:** Tools use JSON Schema only. Zod is for Athanga’s own messages. Built-in tools may be written in Zod and converted once. One `ToolDefinition` type in the shared layer.
- **Change in:** M8, M2.

**F-18 \[WHEN\] M12 needs to know a run read untrusted content, but nothing tracks it**

- **Modules:** M8, M12, M15.
- **Problem:** M12 says that after an agent reads web or MCP content, network actions ask again. But a tool result in M8 has no field saying it is untrusted, and M15 keeps no run-level mark.
- **Fix:** Add `untrusted: boolean` to every tool result (true for `WebFetch`, MCP tools and file contents from outside the project). M15 sets a `tainted` flag on the run when it sees one. M12 receives the flag with each request.
- **Change in:** M8, M15, M12.

**F-19 \[WHEN\] The environment interface cannot open a terminal or say where its root is**

- **Modules:** M13, M14, M21.
- **Problem:** M13’s interface has `exec`, `files`, `diff` and `dispose`. M14 needs an interactive terminal, which Docker provides differently. M21 needs to know which folder to show.
- **Fix:** Add `openShell(options)` and `root` to the interface. In Docker, the shell runs inside the container. The editor shows the environment’s root, and in v1 IDE mode always uses Direct.
- **Change in:** M13, M14, M21.

**F-20 \[WHEN\] The Office view needs a feed that does not exist**

- **Modules:** M2, M15, M19.
- **Problem:** M2 streams are per job. M19 needs the state of all agents at once.
- **Fix:** Fixed stream names (Part 4), including `agents` (a summary of every run) and `approvals` (all pending questions).
- **Change in:** M2, M15, M19.

**F-21 \[NOTE\] How to cancel a stream is not said**

- **Modules:** M2.
- **Problem:** M2’s `cancel` names a request id. A long job returns a stream id.
- **Fix:** The stream id is the id of the request that started it, so `cancel(id)` works for both.
- **Change in:** M2.

**F-22 \[WHEN\] Three modules each decide which tools an agent may use**

- **Modules:** M11, M12, M16.
- **Problem:** M11 says what is available. M16’s `tools` field says what an agent may use. M12 says what may run. The order is never written, and M11 says an agent’s setting lives in its agent file, which is the same as M16’s field.
- **Fix:** One order: M11 resolves what is available, M16’s `tools` can only narrow it (it is the agent-level scope entry), then M12 decides run, ask or refuse. No layer can widen the one before it.
- **Change in:** M11, M16, M12.

**F-23 \[NOTE\] The number of agents running at once is set in three places**

- **Modules:** M16, M17, M18.
- **Problem:** M16 has `maxParallel`, M17 starts with 2, M18 defaults to 2.
- **Fix:** One global setting `limits.maxParallelRuns` (default 2). A team file can only lower it.
- **Change in:** M16, M17, M18, M23.

**F-24 \[WHEN\] An inline edit you request still hits the permission guard**

- **Modules:** M12, M13, M21.
- **Problem:** M12 asks before any file change. In M21 you select code and ask for a change, then accept the diff. Asking permission after you already clicked Accept would be silly.
- **Fix:** Edits you accept in the editor use the same write path with `source: user`. No permission prompt, but a snapshot is still taken and the action is still written to the audit log.
- **Change in:** M12, M21.

**F-25 \[NOTE\] Method names are not registered anywhere**

- **Modules:** All.
- **Problem:** Names like `system.ping`, `threads.list`, `vault.add`, `scopes.resolve` and `terminal.open` appear in separate tabs. Two modules could choose the same name.
- **Fix:** Part 4 lists every namespace and its single owner.
- **Change in:** M2.

### C. Duplicated responsibilities

Two modules do the same job, or use the same word for different things.

**F-26 \[NOTE\] “Checkpoint” means two different things**

- **Modules:** M13, M15.
- **Problem:** M13 saves a copy of the files before changes and calls it a checkpoint. M15 saves the state of a run and also calls it a checkpoint.
- **Fix:** M13’s copy is a **snapshot**. M15’s saved state is a **checkpoint**, and each checkpoint stores the id of the snapshot taken at that moment, so resuming a run and rolling back files go together.
- **Change in:** M13, M15, M17 (wording).

**F-27 \[NOTE\] “Approval” means three different things**

- **Modules:** M12, M17, M18, M21.
- **Problem:** M12 approvals are permission questions. M17 and M18 also use approve for plans and results. M21 has Accept for a diff.
- **Fix:** Call them by kind, as in F-06: a **permission** question, a **plan or result review**, and a **diff accept**. Only the first two go in the approvals list. A diff accept is your own action (see F-24).
- **Change in:** M12, M17, M18, M21, M19.

**F-28 \[WHEN\] Token counting is done in three places**

- **Modules:** M5, M6, M15.
- **Problem:** M6 estimates tokens before a call, M5 gets real counts back, and M15 enforces a token cap.
- **Fix:** One `tokens` helper in the shared layer: it estimates, and replaces the estimate with the provider’s real number when it arrives. M15 and M23 read the same numbers.
- **Change in:** M6 (owner), M5, M15.

**F-29 \[WHEN\] Two modules watch the same folder**

- **Modules:** M6 (index), M21 (file tree and open files).
- **Problem:** Two watchers on a large folder waste resources and can disagree.
- **Fix:** One `FileWatcher` service in Core. Both subscribe. It ignores `.git` and `node_modules`.
- **Change in:** M6, M21.

**F-30 \[NOTE\] Restart-with-pause logic is written three times**

- **Modules:** M1 (Core restart), M5 (request retries), M9 (server restart).
- **Problem:** Each defines its own waiting and giving up.
- **Fix:** One `backoff` helper. Each module keeps its own numbers (3 per minute, 1-2-4 seconds, 3 times).
- **Change in:** M2 (helper list).

**F-31 \[NOTE\] Instruction files can be read by several modules**

- **Modules:** M6, M10, M22.
- **Problem:** `ATHANGA.md`, `CLAUDE.md`, `SPEC.md` and plugin skills all end up in the request. If each module reads them on its own, they may repeat or conflict.
- **Fix:** Only M6 reads and merges them. M10 registers skills with M6. M22 writes `SPEC.md` and M6 reads it.
- **Change in:** M10, M22.

**F-32 \[WHEN\] File reading and path checks exist in three places**

- **Modules:** M6 (indexer), M8 (file tools), M21 (the screen’s file service).
- **Problem:** Each needs “stay inside the project”, symlink handling and large-file limits.
- **Fix:** Everything reads and writes through the environment’s `files` object (M13). The path check lives there once.
- **Change in:** M8, M13, M21, M6.

**F-33 \[NOTE\] Small AI jobs quietly use up free requests**

- **Modules:** M6 (summaries), M17 (planning), M20 (chat titles).
- **Problem:** Titles and summaries each cost a request. With free limits this adds up, and M17’s estimate must count them.
- **Fix:** Chat titles default to the first 40 characters of your message, with an optional switch for AI titles. Summaries and planning count in `gateway.status()` estimates.
- **Change in:** M20, M17, M23.

### D. Data-flow problems

Data goes into the wrong place, comes back stale or is left behind.

**F-34 \[MUST\] Three different “replay” rules**

- **Modules:** M2, M3, M15.
- **Problem:** M2 says Core keeps recent events in memory and replays them after a reload. M3 says a reload should show saved message text instead. M15 stores run events in the database. All three are true for different data, but only one is written down.
- **Fix:** Three clear cases. **Chat replies:** reload the saved message. **Agent runs:** replay from the `run_events` table. **Short-lived output** (terminal, logs): a memory buffer, lost on a Core crash.
- **Change in:** M2 (replay section), M3, M15.

**F-35 \[WHEN\] Usage rows cannot tell keys apart**

- **Modules:** M3, M4, M5, M23.
- **Problem:** After Change #1 there can be several keys per provider, but the `usage` table only has provider and model. Failed attempts also need to be recorded.
- **Fix:** `usage` gets `key_id`, `attempt`, `outcome` (ok, rate limit, error, timeout) and `latency`. Remaining limits per key come from this table plus response headers.
- **Change in:** M3, M5, M23.

**F-36 \[WHEN\] What happens to related data when something is deleted**

- **Modules:** M3, M6, M13, M20, M22.
- **Problem:** Deleting a chat is permanent, but messages, summaries and attachments must go with it. Removing a project (M22) keeps files, but snapshots and worktrees (M13) are left behind.
- **Fix:** Deleting a chat removes its messages, summaries and attachments, not runs. Removing a project asks whether to also delete its snapshots and worktrees, with yes as the default. Both are written as a cleanup list in M3.
- **Change in:** M3, M13, M22.

**F-37 \[WHEN\] “Untrusted until you approve” is repeated but never stored**

- **Modules:** M9, M10, M11, M16, M22.
- **Problem:** Each tab says a downloaded project cannot turn on runnable things until you approve. Where the approval is kept is never said, and it must not be inside the project.
- **Fix:** A `trust` column on `projects` in the database (`untrusted`, `trusted`) set when you first open a folder. In an untrusted project, project config, `.mcp.json`, plugins and agent files can only add limits, and nothing runs until you approve.
- **Change in:** M3, M9, M10, M11, M16, M22.

**F-38 \[NOTE\] No overall time limit for one request**

- **Modules:** M5, M15, M20.
- **Problem:** Each provider can take about 87 seconds, and the router can try several. Total waiting could reach many minutes with no end.
- **Fix:** `maxTotalWait` per request (default 5 minutes). After that the request fails with `ALL_PROVIDERS_FAILED` and a list of what was tried.
- **Change in:** M5.

**F-39 \[NOTE\] Autocomplete and chat could compete for the same key**

- **Modules:** M4, M5, M7.
- **Problem:** A code-completion key may be a different service from a chat key. A shared pool could send the wrong kind of request.
- **Fix:** Each key has `purposes` (chat, completion). The router only uses a key for a purpose it has.
- **Change in:** M4, M5, M7.

**F-40 \[NOTE\] A typed key passes through the screen once**

- **Modules:** M1, M4, M23.
- **Problem:** The module map said keys never reach the screen. In fact you type the key into it before sending it to Core.
- **Fix:** State it plainly: the screen sees a key only while you type it. It is sent once, never stored in the screen, never logged and never sent back. The input is a password box.
- **Change in:** M4, M23.

**F-41 \[WHEN\] One open decision touches three modules**

- **Modules:** M8, M10, M14.
- **Problem:** Whether the AI’s commands use Git Bash or PowerShell on Windows decides how `Bash` works (M8), whether hook scripts run (M10) and the default terminal (M14).
- **Fix:** Decide once. Proposed: Git Bash if installed, otherwise PowerShell. Hook scripts need Git Bash and show a clear message when it is missing.
- **Change in:** M8, M10, M14.

### E. Build-order problems

Something is planned before the thing it depends on.

**F-42 \[MUST\] Shared pieces must come before the modules**

- **Modules:** All.
- **Problem:** Message types, error codes, event types, `ToolDefinition`, the catalog shape, the redactor, backoff and the process helper are used by many modules. If each module invents its own, they will not fit.
- **Fix:** A **Step 0** that writes these in `packages/shared` and `packages/core/helpers` before M2.
- **Change in:** Build order (Part 6).

**F-43 \[MUST\] The permission guard must exist before any tool that changes things**

- **Modules:** M8, M12.
- **Problem:** The old order builds M8, M9, M11 and M12 together. Write and run tools must never exist without the guard, even for a day.
- **Fix:** First build a minimal M12: ask for everything, the approvals table and an approval box. Only then add `Write`, `Edit` and `Bash`.
- **Change in:** Build order (Part 6), M8.

**F-44 \[WHEN\] Tools need an environment earlier than planned**

- **Modules:** M8, M13.
- **Problem:** `Read`, `Write` and `Bash` run inside an environment, but M13 was scheduled after M8.
- **Fix:** Build **Direct** (no snapshots) in the tools step. Worktrees, snapshots and Docker follow in the agent step.
- **Change in:** Build order (Part 6), M13.

**F-45 \[NOTE\] The terminal is built too early or too late**

- **Modules:** M14, M21.
- **Problem:** The old order builds M14 with agents, but only the editor needs it.
- **Fix:** Build M14 immediately before M21.
- **Change in:** Build order (Part 6).

**F-46 \[WHEN\] The settings screens arrive in pieces**

- **Modules:** M23, M5, M27.
- **Problem:** Chat needs the keys screen long before the extension screens exist. The fake provider server (M27) must also exist before M5 can be tested.
- **Fix:** M23 is built in slices: Keys and Models with chat, Extensions, Scopes and Permissions with tools, Usage last. The fake server is built together with M5.
- **Change in:** M23, M27, Build order.

**F-47 \[NOTE\] The database cannot all be created on day one**

- **Modules:** M3 and all.
- **Problem:** M3 describes tables for modules that do not exist yet.
- **Fix:** Numbered migrations, one per module as it is built. The first creates `settings`, `projects`, `threads`, `messages`, `providers`, `provider_keys` and `usage`.
- **Change in:** M3.

**F-48 \[NOTE\] Some slow work is not code**

- **Modules:** M24, M25, M28.
- **Problem:** The payment provider approval, the Windows signing certificate and the review of provider terms take weeks and do not wait for the code.
- **Fix:** Start them during Step 2. The provider terms matter most, because they decide whether several keys per provider are allowed.
- **Change in:** Build order (Part 6).

## Part 4: Single lists of truth

These lists give each thing exactly one owner. When two modules seem to own the same thing, this part decides. Items marked “proposed” are new and need your yes.

### 4.1 Database tables

One database file, `athanga.db`. Only Core opens it. A module writes only its own tables, except where “written by” says otherwise.

| Table | Owner | Written by | Read by | Created at step |
| --- | --- | --- | --- | --- |
| `settings` | M3 | Settings service | All | 1 |
| `projects` (id, name, path, `trust`) | M3 | M22 | M6, M13, M15, M20 | 1 |
| `threads` | M3 | M20 | M6, M22 | 1 |
| `messages` | M3 | M20 chat service only | M6, M20 | 1 |
| `providers` (including custom ones) | M5 | M5 | M5, M23 | 1 |
| `provider_keys` (key id, provider, label, last 4, purposes, on or off, order; **no secret**) | M4 | M4 | M5, M23 | 1 |
| `usage` (key id, model, tokens, attempt, outcome, latency, time) | M5 | M5 | M5, M17, M23 | 1 |
| `summaries` | M6 | M6 | M6 | 3 |
| `scope_rules` | M11 | M11 | M11, M23 | 4 |
| `permission_rules` | M12 | M12 | M12, M23 | 4 |
| `audit_log` | M12 | M12 for every tool call | M23, M26 | 4 |
| `approvals` (kind: permission, plan, result) | M12 | M12, M17, M18 | The approvals list, M19 | 4 |
| `mcp_servers` (approved command and its fingerprint) | M9 | M9 | M9, M23 | 4 |
| `plugin_installs` | M10 | M10 | M6, M11, M16 | 4 |
| `runs` | M15 | M15 | M17, M18, M19 | 5 |
| `run_events` | M15 | M15 | M6, M19 | 5 |
| `checkpoints` (with snapshot id) | M15 | M15 | M15 | 5 |
| `tasks` | M18 | M17, M18 | M19 | 5 |
| `board_entries` | M17 | M17 | M17 agents | 7 |

### 4.2 Files and folders

**In the app data folder** (`%APPDATA%` on Windows):

| Item | Owner | Holds |
| --- | --- | --- |
| `athanga.db` | M3 | All tables above |
| `vault.json` | M4 | Encrypted keys, one entry per key id |
| `backups/` | M3 | The last 3 copies before a migration |
| `attachments/` | M3 | Large files attached to chats |
| `logs/` | M2 | Rotating logs, redacted |
| `worktrees/` | M13 | Separate copies for agents |
| `snapshots/` | M13 | Saved file copies |
| `plugins/` | M10 | Installed plugins at their exact version |

**In each project:**

| Item | Owner | Commit to git? |
| --- | --- | --- |
| `ATHANGA.md` | M6 reads | Yes |
| `SPEC.md` | M22 writes, M6 reads | Yes, after the secret check |
| `.athanga/config.json` (with `version`) | M11, M23 | Yes |
| `.athanga/agents/`, `.athanga/teams/` | M16 | Yes |
| `.athanga/memory/` | M6 | Yes, if you want to share notes |
| `.mcp.json` | M9 | Yes, but nothing runs without your approval |

Nothing secret and no chat history goes in a project. Permission “always” rules and project trust stay in the database for the same reason.

### 4.3 Method namespaces

A method name is `namespace.verb`. Each namespace has one owner.

| Namespace | Owner | Examples |
| --- | --- | --- |
| `system` | M2 | `ping`, `countdown` |
| `settings` | M3 | `get`, `set` |
| `threads`, `messages` | M3 | `create`, `list`, `rename`, `delete` |
| `chat` | M20 | `send`, `stop`, `regenerate` |
| `vault` | M4 | `add`, `list`, `delete` |
| `providers`, `gateway` | M5 | `providers.add`, `providers.test`, `gateway.status` |
| `context` | M6 | Internal only, no screen access |
| `tools` | M8 | `list`, `setEnabled` |
| `mcp` | M9 | `list`, `start`, `stop`, `approve` |
| `plugins` | M10 | `install`, `remove`, `list` |
| `scopes` | M11 | `resolve`, `set` |
| `permissions`, `approvals` | M12 | `approvals.list`, `approvals.answer` |
| `env`, `git` | M13 | `env.list`, `git.status` |
| `terminal` | M14 | `open`, `write`, `resize`, `close`, `share` |
| `runtime` | M15 | `start`, `pause`, `resume`, `cancel` |
| `agents`, `teams` | M16 | `list`, `save`, `validate` |
| `manager` | M17 | `start`, `answerPlan` |
| `self` | M18 | `assign`, `chain`, `message` |
| `files` | M21 | `open`, `save`, `search`, `watch` |
| `projects` | M22 | `list`, `open`, `promote`, `remove` |
| `license` | M24 | `activate`, `status` |
| `diagnostics` | M26 | `export` |

Main handles updates (M25) and the folder dialog directly and does not use this list.

### 4.4 Event streams

The screen subscribes to a stream by name. Every event has a number so that reloads can catch up (see F-34).

| Stream | Events | Owner | Catch-up after reload |
| --- | --- | --- | --- |
| `system` | `status`, `log` | M2 | Memory buffer |
| `thread:<id>` | `start`, `text`, `retry`, `reset`, `switched`, `toolCall`, `usage`, `done`, `error` | M20 | Reload saved message |
| `run:<id>` | `state`, `message`, `toolCall`, `toolResult`, `approval`, `error` | M15 | Replay from `run_events` |
| `agents` | One summary per run: agent, state, task, model | M15 | Rebuilt from `runs` |
| `approvals` | `added`, `answered` | M12 | Rebuilt from `approvals` |
| `terminal:<id>` | `output`, `exit` | M14 | Last 5,000 lines |
| `mcp` | `serverState` | M9 | Current state |
| `license` | `state` | M24 | Current state |

### 4.5 Model catalog entry (one shape)

| Field | Meaning | Used by |
| --- | --- | --- |
| `provider`, `model`, `name` | Where and what | M5 |
| `contextTokens`, `maxOutputTokens` | Size limits | M5, M6 |
| `tools`, `parallelTools`, `vision`, `json`, `fim` | What it can do | M5, M7, M8 |
| `quality` | `basic`, `good` or `best` | M5 |
| `speed` | `fast`, `normal` or `slow` | M5 |
| `tokenizer` | How to count tokens | M6 |
| `limits` | Default requests and tokens per minute and day. Each key can override | M5 |
| `purposes` | `chat`, `completion` | M5, M7 |
| `source` | Built in or added by the user | M23 |

Proposed minimum quality per task: `fast` and `summarize` need `basic`, `code` needs `good`, `plan` needs `best`. A model below the floor is skipped even if it has the most requests left.

### 4.6 Error codes

One list in the shared layer. A code is stable text, not a sentence.

| Code | Meaning |
| --- | --- |
| `PROTOCOL_MISMATCH`, `INVALID_PARAMS`, `NOT_FOUND`, `CANCELLED` | Basic message problems |
| `CORE_RESTARTED` | Core restarted while a request was waiting |
| `DB_NEWER_THAN_APP`, `VAULT_UNAVAILABLE` | Storage problems |
| `PROVIDER_RATE_LIMIT`, `PROVIDER_AUTH`, `PROVIDER_UNAVAILABLE` | One provider problem |
| `ALL_PROVIDERS_FAILED`, `CONTEXT_TOO_LARGE` | The router cannot continue |
| `LICENSE_INVALID` | M24 gate |
| `TOOL_INVALID_INPUT`, `TOOL_FAILED`, `PATH_OUTSIDE_PROJECT` | Tool problems |
| `PERMISSION_DENIED` | The guard or you said no |
| `ENV_UNAVAILABLE` | Docker or git missing |

### 4.7 Conventions

- **Ids:** random UUIDs.
- **Times:** UTC text in ISO 8601 form.
- **Versions:** protocol version (M2), migration number (M3), `version` in `config.json`, and a new `format` field in agent files (proposed for M16).
- **Words:** use snapshot, checkpoint and approval as defined in F-26 and F-27.

### 4.8 Control channel messages (proposed, F-01)

| Message | From, to | Purpose |
| --- | --- | --- |
| `paths` | Main to Core | Data folder, log folder |
| `ready` | Core to Main | Core finished starting |
| `encrypt`, `decrypt` | Core to Main | Key protection (M4) |
| `folderGrant` | Main to Core | You chose this folder (F-02) |
| `openExternal` | Core to Main | Open a login or link in your browser |
| `activeRuns` | Main to Core, answer back | Are agents running? (updates) |
| `shutdown` | Main to Core | Save and stop |

## Part 5: Six walk-throughs

These follow real actions from start to end. Use them to check that no step is missing. A module name in brackets shows who does the step.

### Walk-through A: First start and first reply

1. You start the app. Main takes the single-instance lock. \[M1\]
2. Main starts Core and sends it the folders. \[M1, M2, F-01\]
3. Core opens the database, backs it up if a migration is needed and migrates. \[M3\]
4. Main opens the window and gives the screen a private port. \[M1\]
5. The screen says hello with the protocol version. \[M2\]
6. There are no keys, so it opens **Keys and providers**. \[M23\]
7. You paste a key. The screen sends it once. Core asks Main to encrypt it, saves it in `vault.json` and records its label and last 4 characters in `provider_keys`. \[M4, F-40\]
8. You press Test. The gateway makes a tiny call. \[M5\]
9. You pick your first-priority model and start a chat. \[M23, M20\]

### Walk-through B: One chat message, with a failing provider

1. You press Send. The chat service saves your message. \[M20, M3\]
2. The gateway checks the license. \[M5, M24, F-10\]
3. The router picks your first-priority model and a working key. \[M5\]
4. The context engine builds the request to fit that model. \[M6\]
5. Reply text streams to the screen and is saved about once a second. \[M5, M2, M3\]
6. The provider goes silent for 20 seconds. The router sends `retry` and `reset`, the screen and the saved partial text clear, and it tries again, up to 3 times. \[M5, F-13\]
7. It still fails. The router tries the same model on another key or provider, then the next best model by remaining requests and tokens. \[M5, F-09\]
8. A reply arrives and finishes. Every attempt is written to `usage`. \[M5, F-35\]
9. If the chat is now over 70% of the model’s limit, older messages are summarized in the background. \[M6\]
10. The saved message is marked `done`. \[M3\]

### Walk-through C: An agent wants to edit a file

1. The runtime builds the request and receives a complete reply with a tool call. \[M15, M6, M5\]
2. The scope check runs: what M11 allows, narrowed by the agent’s `tools`. \[M11, M16, F-22\]
3. The input is checked against the tool’s schema. \[M8\]
4. The guard says “ask”. An approval row is created and the run shows `waiting_approval`. \[M12, F-06\]
5. The screen shows the exact path and change. You choose Allow once. \[M12, M19\]
6. A snapshot is taken. \[M13\]
7. The environment writes the file after its path check. \[M13, F-32\]
8. The result is marked trusted or untrusted. The audit log gets a row. \[M8, M12, F-18\]
9. A checkpoint is saved with the snapshot id, and the loop continues. \[M15, F-26\]

### Walk-through D: A Manager run

1. You enter a goal and choose a team. \[M17, M16\]
2. The manager agent writes a plan as a run. \[M15\]
3. A plan approval is created. You approve, decline or redo with feedback. \[M17, M12\]
4. Tasks are created and each worker gets a worktree. \[M18, M13\]
5. Workers run as separate runs, and each file change goes through Walk-through C. \[M15\]
6. A reviewer checks each result and may send it back, at most 2 times. \[M17\]
7. Accepted work is merged into a run branch and tested. \[M13 git service, M17\]
8. You receive the report and diff. Nothing reaches your branch without approval. \[M17\]

### Walk-through E: Promote a chat to a project

1. You choose Promote to project. The folder dialog runs in Main. Core receives a grant. \[M22, M1, F-02\]
2. The gateway drafts `SPEC.md` from the chat. \[M22, M5, M6\]
3. The redactor checks the draft for keys. \[F-05\]
4. You edit and confirm. \[M22\]
5. Core writes the files, runs `git init` and creates the `projects` row. \[M22, M13\]
6. The thread is linked to the project and the project opens in IDE or agent mode. \[M22, M21\]

### Walk-through F: Closing the app and updating

1. You close the window. Main sends `shutdown`. \[M1, F-01\]
2. Core cancels model calls, saves run checkpoints and stops all child processes. \[M15, F-03\]
3. Core closes the database and exits. Main quits. \[M3, M1\]
4. For an update, Main first asks `activeRuns` and waits if agents are working. \[M25\]

## Part 6: Corrected build order

The earlier order was close. The changes come from findings F-42 to F-48. Each step ends with something you can run and check.

| Step | Build | Why now | You can then |
| --- | --- | --- | --- |
| **0. Contracts and tools** | Message types, error codes, event types, `ToolDefinition`, catalog shape and config schema in `packages/shared`. Helpers: redactor, backoff, tokens, process manager. Repository, lint, tests and CI on Windows (M27). Decide the product name (F-11) | Every later module uses them (F-42) | Run tests on an empty app |
| **1. Shell and brain** | M1, M2 with the control channel, M3 first migration | Everything sits on this | Open a window, ping Core, restart Core, keep data |
| **2. Keys and router, one provider** | M4, M5 first part, a plain Keys screen (M23), the fake provider server (M27). Start the slow work in F-48 | Keys must exist before models | Add a key, test it, call one model from a script |
| **3. First chat** | M5 rest (several providers, pool, retries, `gateway.status`), M6 first part, M20 first two steps, M23 Models | The first usable app | **Chat with automatic failover** |
| **4. Safe tools** | Minimal M12 and the approvals table, M13 Direct, M8 (read tools first, then write and run), M11 global and project levels, M9, M10 local folders, M20 chat tools, M23 extension and permission screens | The guard comes before the tools (F-43, F-44) | Let the AI read and change files, with questions |
| **5. Agents, no screen** | M13 worktrees, snapshots and Docker, M15, M16, M18 task logic | The engine for all agent work | Run an agent from a script, stop it, resume it |
| **6. Editor** | M14, M21, M7, git panel | Needs terminal and environments | Edit code with AI beside you |
| **7. Teams and views** | M18 screen, M17, M19, M22, M10 hooks, subagents and marketplaces | Needs everything above | Run teams, watch the office, turn chats into projects |
| **8. Product** | M24, M25, M26, M28 finished, M23 Usage, end-to-end tests on all three systems (M27) | Needs a stable app | Release to testers |

### Milestones

- **After step 1:** the app opens, and Core survives crashes.
- **After step 3:** a real, useful chat app. This is the first point to show someone.
- **After step 4:** the AI can work on files safely.
- **After step 6:** you can replace a simple editor for small jobs.
- **After step 8:** a first paid beta.

## Part 7: Decisions

### 7.1 Already decided

| Decision | Where |
| --- | --- |
| Product name is `Athanga` (`.athanga/`, `ATHANGA.md`, `athanga.db`, `AthangaShell`) | F-11 |
| Closing the window quits the app | M1 |
| Native title bar | M1 |
| Windows first for manual testing, all three in CI | M1 |
| Very plain black-and-white UI until the app works | All |
| Chat delete is permanent, with a confirmation | M3 |
| Own router, any provider through custom settings | M5 |
| 3 retries, then the same model elsewhere, then the best model by remaining limits | M5 |
| A broken reply restarts automatically | M5 |
| Bring your own key, one screen, all keys in one pool | Change #1 |
| Claude Code compatible plugins and agent files | M10, M16 |
| One purchase and a license key, no accounts | M24 |

### 7.2 Still open

| Question | Proposed answer | Finding or module |
| --- | --- | --- |
| Windows command shell for the AI<br>yes we want that | Git Bash if installed, else PowerShell | F-41, M8 |
| Skip retries when a daily limit is used up - 3 time retry on each faype of filure for now before we chnage to another provider with same model | Yes, switch at once | M5 |
| Autocomplete on by default after adding a key - yes | Yes | M7 |
| An “allow everything” setting -yes | Only inside Docker | M12 |
| Updates included with a purchase | One year | M24 |
| Free tria | 14 days -ne | M24 |
| AI-written chat titles yes | Off by default | F-33 |
| Languages to support in the editor first | Your answer needed | M21 |
| Agents running at once | 2 | F-23 |
| Quality floors for each task | As in 4.5 | F-15 |
| All of F-01 to F-48 | Yes or no on each | Part 3 |

## Part 8: Edit list and final check

### 8.1 What to change in each module tab

After you decide, these edits bring all tabs into line. I can make them for you.

| Tab | Edits (finding ids) |
| --- | --- |
| M1 | F-01, F-02, F-11, F-12 |
| M2 | F-01 control channel, F-03 and F-30 helper list, F-20 streams, F-21 cancel, F-25 namespaces, F-34 replay wording |
| M3 | F-06, F-07, F-13 saving rule, F-34, F-35, F-36, F-37, F-47 |
| M4 | F-01, F-05, F-35, F-39, F-40 |
| M5 | F-09, F-10, F-13, F-15, F-16, F-35, F-38, F-39 |
| M6 | F-14, F-28, F-29, F-32 |
| M7 | F-15, F-39 |
| M8 | F-03, F-04, F-17, F-18, F-32, F-41, F-43 |
| M9 | F-01 (browser login), F-03, F-37 |
| M10 | F-03, F-04, F-31, F-37, F-41 |
| M11 | F-08, F-22, F-37 |
| M12 | F-05, F-06, F-18, F-22, F-24, F-27 |
| M13 | F-03, F-04, F-19, F-26, F-32, F-36, F-44 |
| M14 | F-03, F-19, F-41 |
| M15 | F-10, F-14, F-18, F-20, F-26, F-28, F-34 |
| M16 | F-16, F-22, F-23, F-37, new `format` field |
| M17 | F-09, F-23, F-26, F-27, F-33 |
| M18 | F-23, F-27 |
| M19 | F-20, F-27 |
| M20 | F-13, F-16, F-33 |
| M21 | F-02, F-19, F-24, F-27, F-29, F-32 |
| M22 | F-02, F-04, F-31, F-36, F-37 |
| M23 | F-08, F-16, F-23, F-33, F-35, F-40, F-46 |
| M24 | F-10 |
| M25 | F-01 |
| M26 | F-05 |
| M27 | F-42, F-46 |
| M28 | F-48 |

### 8.2 Final check before coding

Tick each box. When all are ticked, the designs agree with each other well enough to start.

- [x] Product name decided (F-11): `Athanga`.
- [ ] All seven \[MUST\] findings answered: F-01, F-02, F-13, F-14, F-34, F-42, F-43.
- [ ] The \[WHEN\] findings for step 1 and 2 answered: F-03, F-05, F-07, F-08, F-35, F-39.
- [ ] Part 4 lists accepted as the single source of truth (tables, files, methods, streams, catalog, errors).
- [ ] Module tabs edited according to 8.1, at least for steps 0 to 3.
- [ ] Open decisions in 7.2 answered, or accepted as proposed.
- [ ] You can follow Walk-throughs A, B and C from start to end without finding a missing step.
- [ ] Windows is available for testing, with Node.js and git installed.

### 8.3 If you find a new problem later

1. Write its module numbers and one sentence on what clashes.
2. Decide which module should own the answer, using Part 4.
3. Add a finding to Part 3 with the next number, and a line in 8.1.
4. Change only the module that owns the answer. The others point to it.
