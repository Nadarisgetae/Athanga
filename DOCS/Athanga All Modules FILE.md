# Athanga M1: Platform Shell Design

Draft for review · 21 December 2026

## Scope

M1 is the desktop container: windows, process startup, the security boundary, the preload bridge and cross-platform builds. It holds no product logic. That belongs to the Core daemon (M2).

**In scope:** app lifecycle, window management, launching and supervising Core, security settings, OS integration (menus, dialogs, deep links), and dev and build tooling.

**Out of scope:** the RPC protocol (M2), database (M3), key storage (M4), and signing and auto-update (M25).

## Processes

| Process | Job | Trust |
| --- | --- | --- |
| Main | Windows, lifecycle, OS dialogs, spawns and watches Core | Trusted, kept thin |
| Preload | Tiny typed bridge | Trusted, minimal |
| Renderer | React UI only | Untrusted |
| Core | All logic, run as an Electron `utilityProcess` | Trusted |

The renderer treats model output, MCP results and web content as hostile, so a successful injection must not reach Node.

**Connecting UI to Core:** main creates a `MessageChannelMain` and gives one port to Core and one to preload. Traffic then flows without passing through main, and no network port is open. M2 adds a socket transport with a token for the headless CLI, using the same message types. This refines the module map, which assumed a token handshake for the desktop app too.

## Security baseline

- `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`.
- Serve the UI from a custom `app://` protocol instead of `file://`.
- Strict CSP: no remote scripts, no `eval`, and `connect-src` limited to the app itself. Provider calls happen in Core.
- Block in-app navigation and new windows. External `https` links open in the system browser after validation.
- Deny all web permission requests unless explicitly allowed.
- Validate the sender and the payload schema (Zod) on every IPC call.
- Set Electron fuses in release builds: disable `RunAsNode` and Node CLI inspect arguments, and enable ASAR integrity where supported.

Monaco workers and the PixiJS office view must be tested under this CSP early. PixiJS needs its no-`eval` build path.

## Preload bridge

Only shell-level functions are exposed. Everything else goes over the Core port.

```ts
interface AthangaShell {
  platform: 'win32' | 'darwin' | 'linux';
  connectCore(): void; // delivers a MessagePort to the page
  pickFolder(): Promise<string | null>;
  openExternal(url: string): Promise<void>;
  window: { minimize(): void; toggleMaximize(): void; close(): void };
  onDeepLink(cb: (url: string) => void): () => void;
}
```

Raw `ipcRenderer` is never exposed.

## Lifecycle

1. Take the single-instance lock. A second launch focuses the first window.
2. Start Core and wait for its ready message, with a timeout.
3. Open the window, restore its size and position, and hand over the port.
4. If Core crashes, restart it with backoff, at most 3 times in a minute, then show an error screen with logs.
5. On quit, ask Core to checkpoint running agents and stop child processes, then force exit after a timeout.

The first version uses one main window. Closing it quits the app, except on macOS. Keeping agents running in the tray can come later.

## Tooling and packaging

| Area | Proposal |
| --- | --- |
| Dev and bundling | electron-vite, with hot reload |
| Packaging | electron-builder |
| Monorepo | pnpm workspaces and Turborepo |
| Targets | Windows x64 (NSIS), macOS arm64 and x64 (DMG), Linux x64 (AppImage and deb) |
| Versions | Latest stable Electron, pinned at scaffold and upgraded regularly |

Native modules such as `node-pty` and `better-sqlite3` must be rebuilt for Electron, so CI builds on all three operating systems from the first week.

```
apps/desktop/src/
  main/       lifecycle, windows, core supervisor, security
  preload/    bridge
  renderer/   React app
packages/
  core/       utility process entry
  shared/     types and Zod schemas
```

## Done when

- The app starts and shows a window on all three operating systems.
- A ping goes from the UI to Core and back over the port.
- Killing Core triggers a restart and the UI reconnects.
- Automated tests confirm the renderer has no `require` or `process`, and that navigation and new windows are blocked.
- CI produces installable unsigned builds for every target.

## Decisions

- Closing the window quits the app and stops agents.
- The title bar is native.
- Windows comes first for manual testing. CI still builds all three systems.

## UI style for v1 (all modules)

The UI is deliberately crude until the app works. Use black, white and plain standard colors, system fonts and ordinary controls. No gradients, shadows, animations or other effects. Every screen must be easy to understand at a glance. Visual design comes later.

# M2: Core daemon design

Core is one Node/TypeScript process that owns all logic, and the UI is only its client. In v1 it starts and stops with the app.

## Responsibilities

- Load the other modules as services and route requests to them.
- Stream events to the UI: model tokens, agent steps, logs.
- Handle cancellation, errors and clean shutdown.

`packages/core` must not import Electron. A small entry file adapts it to `utilityProcess`, so a CLI can reuse it later. Things only Electron can do, such as `safeStorage` for M4, are passed in through an interface.

## Transport

```ts
interface Transport {
  send(msg: Message): void;
  onMessage(cb: (msg: unknown) => void): void;
  onClose(cb: () => void): void;
}
```

v1 has two: `MessagePort` for the app and an in-memory pair for tests. The socket transport with a token waits for the CLI.

The page cannot receive a port through `contextBridge`, so preload forwards it with `window.postMessage`.

## Protocol

The proposal is a small RPC layer of our own with Zod schemas in `packages/shared`, instead of tRPC. We need only a few message types and full control of streaming.

| Message | Direction | Fields |
| --- | --- | --- |
| `hello` | Both | protocol version |
| `request` | UI to Core | id, method, params |
| `response` | Core to UI | id, result or error |
| `cancel` | UI to Core | id |
| `event` | Core to UI | stream, seq, type, data |

Each method is declared once, and both sides get its types:

```ts
export const ping = method('system.ping', {
  params: z.object({ text: z.string() }),
  result: z.object({ text: z.string(), uptimeMs: z.number() }),
});
```

## Services

```ts
interface Service {
  name: string; // 'chat', 'gateway', ...
  register(router: Router, bus: EventBus): void;
  stop(): Promise<void>;
}
```

Every later module plugs in this way. Services receive their dependencies at startup and do not reach into each other’s internals.

## Streaming, errors and recovery

- A long job returns a `streamId` at once, then sends events on that stream.
- Token events are batched about every 50 ms so the UI stays responsive.
- Each stream numbers its events. After a reload, the UI asks for events after the last number it saw.
- Core keeps recent events in memory until M3 stores them. A Core crash therefore loses unsaved events in v1.
- Cancel triggers an `AbortSignal` that services must honor.
- Errors carry a code, a safe message and a `retryable` flag. Stack traces and secrets stay in Core logs.
- If Core restarts, pending requests fail with `CORE_RESTARTED`. Nothing that changes data is retried automatically.

## Logging

Core writes rotating JSON log files and redacts API keys. Prompts and code are not logged by default.

## First version

Build only the transport, router, event bus, `system.ping`, a `system.countdown` demo stream and logging. The test screen is plain: a text box, two buttons and a list of events, in black and white.

## Done when

- Ping returns from Core, with typed params and result.
- The countdown streams events and can be cancelled.
- Reloading the window replays missed events.
- A wrong protocol version or bad params give a clear error.
- Core’s tests run in plain Node without Electron.

# M3: Persistence design

Athanga saves app data in one SQLite database and project settings as plain files inside each project. Only Core reads or writes them.

## What is saved where

| Data | Place |
| --- | --- |
| Chats, runs, usage, app settings | `athanga.db` in the app data folder (`%APPDATA%` on Windows) |
| Project config, agent definitions, memory notes | `.athanga/` in the project |
| API keys | The key vault (M4), never the database or project files |
| Logs | `logs/` in the app data folder |

Chat history stays out of the project folder, so it cannot be committed to git by accident.

## Library

The proposal is `better-sqlite3` with Drizzle for typed queries and migrations. SQLite runs in WAL mode with foreign keys on. Electron passes the data folder path to Core, so tests can use a temporary one.

## Tables

| Table | Holds | Added with |
| --- | --- | --- |
| `settings` | key and value | M3 |
| `projects` | id, name, folder path | M3 |
| `threads` | id, title, mode, optional project | M3 |
| `messages` | thread, role, content parts, model, status | M3 |
| `runs` | agent run and its state | M15 |
| `run_events` | run, number, type, data | M15 |
| `checkpoints` | resumable run state | M15 |
| `usage` | provider, model, tokens, time | M5 |

Ids are UUIDs and times are stored in UTC. Message content is a JSON list of parts (text, image reference, tool call, tool result), so new types need no new columns. Large files are saved on disk, and the database keeps only their path.

## Saving while streaming

- Save the user’s message before calling a model.
- Save the partial reply about once a second, not on every token.
- Mark each reply `streaming`, `done`, `cancelled` or `failed`.
- At startup, change any leftover `streaming` reply to `failed`.

This replaces replaying individual tokens after a Core crash: the UI reloads the saved text instead.

## Migrations and safety

- Numbered migrations run at startup, inside a transaction.
- Back up the database before migrating and keep the last 3 copies.
- If the database is newer than the app, refuse to open it and say why.
- If it is damaged, keep the file, tell the user and offer a backup. Never delete it silently.

## Service methods

`settings.get`, `settings.set`, `threads.create`, `threads.list`, `threads.rename`, `threads.delete`, `messages.list`.

The chat service writes messages itself, so the UI cannot forge a model reply.

## Done when

- Threads and messages are still there after restarting the app.
- Killing Core during a write leaves a database that opens cleanly.
- An old test database migrates without losing data.
- The tests run on a temporary folder, without Electron.

## Deleting chats

Deleting a chat removes it permanently, after a confirmation. There is no trash. SQLite `secure_delete` is on so removed text is overwritten. Older migration backups can still hold it until they are replaced.

# M4: Key vault design

The vault stores API keys encrypted with the operating system’s protection, using Electron `safeStorage`. A saved key is never shown again.

## How it works

`safeStorage` runs only in the main process, not in Core’s utility process. Core therefore asks main to encrypt and decrypt over their private channel. Main does nothing else with keys.

1. You paste a key in Settings.
2. The UI sends it once to Core.
3. Main encrypts it, and Core writes the result to `vault.json` in the app data folder.
4. When the gateway needs it, Core has main decrypt it and keeps it in memory only.

We use `safeStorage` rather than `keytar`, which is no longer maintained.

## Interface

| Method | Callable from UI | Returns |
| --- | --- | --- |
| `vault.add(provider, label, key)` | Yes | key id |
| `vault.list()` | Yes | key id, provider, label, last 4 characters, date added |
| `vault.delete(keyId)` | Yes | ok |
| `getSecret(keyId)` | No, Core services only | the key |

Athanga is **bring your own key**: each user adds their own API keys, and no keys ship with the app. You can add several providers, and several keys per provider, each with a label. MCP login tokens (M9) use the same vault.

## Rules

- Keys never go into the database, project files, logs, error messages or crash reports.
- The logger removes known key values from all output.
- `vault.json` is written to a temporary file first, then renamed, so a crash cannot half-write it.
- If a key cannot be decrypted, ask the user to enter it again.

## Limits

| System | Protection |
| --- | --- |
| Windows | DPAPI. Protects from other user accounts, not from other programs running as you. |
| macOS | Keychain. |
| Linux | The system keyring. Without one, `safeStorage` falls back to weak protection, so Athanga refuses to save and explains why. |

## First version

One plain settings screen: a provider list, a password box, Save and Delete. Testing whether a key works comes with the gateway (M5).

## Done when

- A saved key still works after a restart.
- The key text appears nowhere in the app data folder or the logs.
- No UI method can read a saved key back.
- Deleting a key removes it from `vault.json`.

# M5: Model Gateway design

The gateway is the only part of Athanga that talks to model providers. Other modules ask for a kind of work, and it picks a model, handles failures and reports what was used.

## Flow of a request

1. A module asks for a task class, such as `fast` or `code`, with its needs (tools, vision, context size).
2. The router starts with your first-priority model for that class.
3. The adapter calls its provider and streams the reply in one common format.
4. If it fails, the router retries 3 times, then switches as described under failure handling.
5. Every attempt is recorded in the usage log.

```ts
gateway.chat({
  task: 'plan' | 'code' | 'fast' | 'summarize',
  build: (model) => messages, tools?, needs?, model?, signal
}): AsyncIterable<GatewayEvent>
// events: start(model) | text | toolCall | usage | switched | done | error
```

`autocomplete` is added with M7.

## Providers: connect any API

You add a provider in Settings with a name, address, key, format, models and limits. No new release is needed.

| Format | Covers |
| --- | --- |
| OpenAI-compatible | Most providers, including Groq, OpenRouter and [Gemini](https://ai.google.dev/gemini-api/docs/openai) |
| Anthropic Messages | Claude and services that copy its API |
| Gemini native | Gemini features the compatible address lacks |
| Custom HTTP | Other JSON APIs: you map the request, reply and streaming fields |
| Adapter plugin | Anything too unusual to map, written as code |

A **Test** button checks a new provider for chat, streaming and tool calls. Only `https` addresses are accepted, and a key is sent only to its own provider. Unknown features are treated as unsupported.

Adapters keep provider-specific fields, such as Gemini’s thought signatures, and send them back on later tool turns.

## Model catalog

A JSON file lists each model: provider, id, context size, tools, vision, JSON mode and rate limits. You can edit it without a new release. Limits change often, so response headers and real errors override the file.

## Failure handling

A failed attempt is retried on the same model and provider up to 3 times (4 attempts in total), waiting 1, 2 and 4 seconds. A failure means any of these:

- No first response within 20 seconds.
- No new text for 15 seconds during a reply.
- A broken connection or server error.
- A short rate limit (429). The router waits the time the provider asks.

A partial reply is discarded before each retry, and a short notice appears. The timings are settings.

Some errors skip the retries because they cannot succeed: a bad key, an invalid request, a request too large, or a used-up daily limit (or any wait over 30 seconds).

### Choosing the next provider

1. The same model at another provider comes first.
2. After that, other models that meet the task’s needs and minimum quality level.
3. These are ranked by requests left today, then tokens left.
4. Each gets the same 3 retries, then the router moves down the list.

Remaining limits come from your settings, the usage log and provider response headers. Providers with unknown limits go last. A failed provider is paused for a few minutes, so the next request does not wait on it again.

If every option fails, the error lists what was tried and when to try again.

## Tool-call repair

The gateway checks each tool call against its schema. It fixes simple JSON mistakes, then asks the model once to correct it, then moves on. It never runs tools itself.

## Privacy

Only providers you added a key for receive data. Some free tiers may use prompts to improve their models, so the settings screen links to each provider’s terms.

## Build in two steps

1. One OpenAI-compatible provider, streaming chat, cancel, timeouts and the 3 retries, tested from a small command-line script.
2. More providers, switching by remaining limits, usage records and tool-call repair.
3. The other formats, custom HTTP and adapter plugins.

## Done when

- A new OpenAI-compatible provider can be added and tested from Settings alone.
- A provider that stays silent or cuts a reply gets exactly 3 retries before the switch.
- The switch picks the same model elsewhere, then the model with the most limit left.
- Cancel stops the network request and any pending retry.
- Broken tool calls from a fake provider are repaired or rejected cleanly.
- Automated tests run against fake providers and use no real quota.

## Waiting time

A silent provider can take about 87 seconds before the switch (four 20-second waits plus 7 seconds of pauses). The screen shows the retry count, and you can cancel or switch by hand.

## One pool for all your keys

Every key you add joins one pool, and the router picks from all of them. You do not switch providers by hand.

With several keys for one provider, the order is: 3 retries on the current key, then the same model on another key or provider, then the next best model. Limits are tracked per key. A bad key is switched off alone, and the others keep working.

Some providers share limits across an account or forbid using extra accounts to get around limits. Athanga notes this when you add a second key.

# M6: Context engine design

The context engine decides what each model call contains, so it fits the model’s size limit and keeps what matters.

## Building a request

Space for the reply is reserved first. The rest is filled in this order:

| Priority | Part | If space runs short |
| --- | --- | --- |
| 1 | System prompt and project instructions | Always kept |
| 2 | Definitions of allowed tools | Send only the tools needed |
| 3 | Your latest message and attachments | Always kept, or report that it is too large |
| 4 | Recent messages and tool results | Cut long tool results, keeping start and end |
| 5 | Summary of older messages | Shorten |
| 6 | Related project files | Drop the least relevant |

The router can switch to a smaller model, so the request is rebuilt for each model. In M5, `gateway.chat` therefore receives a build function in place of a fixed message list.

```ts
context.build(threadId, { contextSize, replyReserve, tools }): Promise<BuiltContext>
// BuiltContext: messages, tokenEstimate, leftOut
```

Token counts are estimates with a safety margin, corrected using the usage that providers report.

## Summarizing long chats

- At about 70% of the limit, older messages are summarized using the `summarize` task.
- The summary keeps goals, decisions, file names and open questions.
- Original messages stay in the database. Only what is sent to the model changes.
- If summarizing fails, the oldest messages are left out and the screen says so.

Summaries go in a new `summaries` table and are deleted with their chat.

## Project memory

`ATHANGA.md` in the project holds your instructions. `CLAUDE.md` is also read for compatibility. Notes and decisions go in `.athanga/memory/`, and the AI asks before saving one.

## Project index

- A file list that respects `.gitignore`.
- Text search with ripgrep.
- Function and class names with tree-sitter.
- Updates when files change.

Secret files such as `.env` and keys are never indexed or added automatically. Remote embeddings are left for later and off by default, because they send code to a provider.

## Build in two steps

1. Before chat mode: token budget, trimming, summaries and instruction files.
2. Before agent and IDE modes: the project index.

## Done when

- A very long chat keeps working on a small model.
- Switching to a smaller model rebuilds the request to fit.
- A decision from early in a chat survives summarizing.
- `.env` contents never appear in an automatically built request.

# M7: Autocomplete design

Autocomplete shows grey suggested code at the cursor, and Tab accepts it. Speed matters more than cleverness, so it has its own rules.

## How it works

1. You pause typing for 300 ms.
2. Athanga collects the code before and after the cursor, the file name and the language.
3. The gateway asks a fast completion model.
4. The suggestion appears in the Monaco editor. Tab accepts it and Esc dismisses it.

Typing again cancels the running request. If you type the suggested characters, the rest stays visible without a new call.

## Models

Fill-in-the-middle (FIM) models read the code on both sides of the cursor. The first one to support is Mistral’s [Codestral](https://docs.mistral.ai/mistral-vibe/using-fim-api), through its FIM endpoint. Check its current price, limits and terms before relying on it.

The gateway gets a second call, `gateway.complete({ prefix, suffix, signal })`, and the catalog marks which models support FIM. Without a FIM key, autocomplete stays off and Settings explains why. A chat model can be tried as an option, but expect weaker and slower results.

## Different failure rules

The 3-retry rule from M5 does not apply here, because a late suggestion is useless.

| Case | Action |
| --- | --- |
| No reply in 2 seconds | Drop it silently |
| Error or broken reply | Drop it. The next pause tries again. |
| 3 failures in a row | Use the next FIM model, if any |
| Rate or daily limit | Switch model or pause, and show it in the status bar |

## Saving quota

- Send at most about 2,000 tokens before the cursor and 500 after.
- Cache recent suggestions.
- Skip when text is selected or the cursor is in the middle of a word.
- Offer an on/off switch, a manual shortcut and a daily request cap.

Autocomplete is always off in secret files such as `.env`. Nearby code is sent to the provider, and Settings says so.

## When to build it

After the editor exists (M21). Nothing is shown to the user before that, apart from testing `gateway.complete` from a script.

## Done when

- A suggestion usually appears within 1 second of pausing, on a good connection.
- Old suggestions never appear after you have typed something else.
- A slow or failing provider never blocks typing.
- The daily cap stops further requests.

## Decision for you

Should autocomplete be on by default once a FIM key is added (proposed), or switched on by hand?

# M8: Tool registry design

A tool is one action the AI can take, such as reading a file or running a command. Built-in, MCP and plugin tools all go through this one registry.

## Tool shape

```ts
interface Tool {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  risk: 'read' | 'write' | 'execute' | 'network';
  source: 'builtin' | 'mcp' | 'plugin';
  run(input: unknown, ctx: ToolContext): Promise<ToolResult>;
}
// ToolContext: project root, environment (M13), AbortSignal, output stream
```

## How a call runs

1. Check the tool is allowed in this scope (M11).
2. Validate the input against its schema.
3. Ask the permission guard (M12).
4. Run it with a timeout and a cancel signal.
5. Trim long output and record the call.

Errors go back to the model as a result it can read and fix, not as a crash. Until M12 is built, anything other than reading asks you first.

## Built-in tools

| Tool | Does | Risk |
| --- | --- | --- |
| `Read` | Read a file, or part of it | read |
| `Glob`, `Grep` | Find files and text | read |
| `Write`, `Edit` | Create a file or change exact text | write |
| `Bash` | Run a command | execute |
| `Git` | Status, diff, log; commit separately approved | read or write |
| `WebFetch` | Get a web page | network |
| `TodoWrite` | Keep the agent’s task list | read |

The names follow Claude Code so its plugins and hooks can match them. A browser tool comes later.

## Safety rules

- File tools work only inside the project folder. Paths are fully resolved first, including links.
- `Edit` and overwriting require the file to have been read, and fail if it changed since.
- Commands have a time limit, and cancel stops the whole process tree.
- `WebFetch` blocks local and private network addresses, also after redirects.
- Web pages and file contents are data. They cannot grant permissions.

A path check does not confine a shell command. That needs approval (M12) or Docker (M13).

## First version

`Read`, `Glob`, `Grep`, `Write`, `Edit` and `Bash`, tested from a script without any AI. Then `Git`, `WebFetch` and `TodoWrite`.

## Done when

- Each tool works on Windows, including paths with spaces.
- A path outside the project is refused.
- A stopped command leaves no process running.
- A very large output is trimmed and says so.

## Decision for you

On Windows, should `Bash` use Git Bash when installed, with PowerShell as the fallback (proposed), or always PowerShell?

# M9: MCP client design

The MCP client connects Athanga to MCP servers and adds their tools to the registry (M8), where they follow the same permission rules as built-in tools.

## Protocol version

Use the official TypeScript SDK’s [v2 client package](https://blog.modelcontextprotocol.io/posts/sdk-betas-2026-07-28/), `@modelcontextprotocol/client`. The [2026-07-28 specification](https://blog.modelcontextprotocol.io/) made the protocol stateless. Many servers still use the older style, so Athanga must work with both.

This updates the module map, which named the old package.

## Connections

| Transport | Use |
| --- | --- |
| stdio | A server started as a program on your computer |
| Streamable HTTP | A remote server |
| HTTP+SSE | Older servers only. It is deprecated. |

## Configuration

Athanga reads the `.mcp.json` format that Claude Code uses, so existing setups work.

```json
{ "mcpServers": {
  "files": { "command": "npx", "args": ["-y", "some-mcp-server"] },
  "tracker": { "type": "http", "url": "https://example.com/mcp" }
} }
```

Secrets are references such as `${TRACKER_TOKEN}`, filled from the key vault. Login (OAuth) tokens are stored there too.

## Server lifecycle

- Start a server when one of its tools is first needed, and cache its tool list.
- Show each server as stopped, starting, ready, needs login or failed, with its error log.
- Restart a crashed server up to 3 times, then stop and report it.
- Stop all servers and their child processes on quit.
- On Windows, handle `npx` and other `.cmd` launchers.

## Tools

Names take the form `mcp__server__tool`, so two servers cannot clash. You can switch off single tools, which matters because every tool definition uses up a small model’s space.

## Safety

- A local server is a program with your user’s access. Athanga shows the exact command and asks before the first run, and again if it changes.
- A project’s `.mcp.json` never starts anything without that approval.
- A server’s descriptions and results are untrusted data.
- A server receives only the environment variables it needs.

## First version

stdio and Streamable HTTP, tools only, with a plain list screen to add, start, stop and view errors. Then OAuth, resources and prompts.

## Done when

- One local and one remote server work on Windows.
- Both an older and a current server connect.
- A crashing server does not affect Core.
- Nothing from a project file runs before you approve it.

# M10: Plugin host design

A plugin is a folder that bundles extra abilities. Athanga loads the Claude Code plugin format, so many existing plugins can be used.

## Format

This follows the [Claude Code plugins reference](https://code.claude.com/docs/en/plugins-reference.md).

| Part | Location | Athanga hands it to |
| --- | --- | --- |
| Manifest | `.claude-plugin/plugin.json` | Plugin host |
| Skills and commands | `skills/`, `commands/` | Context engine (M6) and `/` menu |
| Subagents | `agents/` | Agent runtime (M15) |
| Hooks | `hooks/hooks.json` | Tool registry (M8) and runtime |
| MCP servers | `.mcp.json` | MCP client (M9) |
| Language servers and monitors | As in the reference | Not supported at first |

Anything unsupported is listed on the plugin’s screen, so nothing fails silently.

## Install and update

1. Add a marketplace: a git address or folder containing `.claude-plugin/marketplace.json`.
2. Pick a plugin, or install one directly from a folder or git address.
3. Athanga shows what it contains, including every command it can run.
4. After you approve, a copy is saved in the app data folder at that exact version.
5. Updates are manual. New or changed commands need approval again.

You choose where each plugin is active: global, mode, project or agent (M11). This needs git on the computer for git addresses.

## Running

- Only a skill’s name and description are loaded at first. The full text is read when it is used, which saves space on small models.
- Hook commands run as separate processes with a time limit and `${CLAUDE_PLUGIN_ROOT}` set.
- Start with the `PreToolUse`, `PostToolUse`, `UserPromptSubmit` and `SessionStart` hooks.
- A hook may block a tool call. It can never skip your permission rules.
- Subagents from plugins cannot add their own hooks, MCP servers or permission modes.

## Safety

Plugin scripts run with your user’s access. Separate processes protect the app from crashes, but they are not a security sandbox. Install only plugins you trust.

On Windows, many hook scripts need Git Bash. Athanga says when it is missing.

Check each plugin’s license before bundling it with a paid app, and do not use another company’s name or branding for your own marketplace.

## Build in two steps

1. Load a local folder: skills, commands and MCP servers.
2. Hooks, subagents, marketplaces and updates.

## Done when

- A sample Claude Code plugin installs and its command works unchanged.
- Disabling a plugin removes all its parts.
- A broken manifest shows a clear error and does not stop the app.
- No plugin code runs before approval.

# M11: Scope resolver design

The scope resolver answers one question: which plugins, MCP servers and tools are active right now?

## Levels

**Global → Mode (chat, IDE, agent) → Project → Agent or chat**

Each item at each level is **On**, **Off** or **Inherit**. The most specific level that says On or Off wins. You can also **Block** an item globally, and no lower level can turn it back on.

| Item | Global | Chat mode | Project | Result in chat |
| --- | --- | --- | --- | --- |
| GitHub server | On | Inherit | Off | Off |
| Shell tool | On | Off | Inherit | Off |
| Untrusted plugin | Block | Inherit | On | Off |

A single tool setting beats the setting of its server or plugin at the same level. A more specific level beats both, except for Block.

Built-in file reading is on by default. Newly installed items are off until you choose where to use them.

## Where settings are saved

| Level | Place |
| --- | --- |
| Global and mode | App database |
| Project | `.athanga/config.json` |
| Chat | App database |
| Agent | The agent’s definition file (M16) |

## Interface

```ts
scopes.resolve({ mode, projectId?, agentId?, threadId? }): {
  tools: ToolRef[];
  reasons: Record<string, string>; // 'off: set by project'
}
```

The result is fixed for one model call, so a change applies from the next step. The registry checks it again before running a tool.

## Safety

- A scope decides what is **available**. The permission guard (M12) still decides what may **run**.
- Settings from a downloaded project cannot turn on anything that runs code until you approve it.
- The AI has no tool for changing scopes.

## Screen

A plain table: items as rows, levels as columns, and a drop-down in each cell. The last column shows the result and the reason.

## First version

Global and project levels. Mode, chat and agent levels follow when those parts exist.

## Done when

- The examples in the table give those results.
- A blocked item stays off everywhere.
- Every result can say which level decided it.
- Changes apply without restarting the app.

# M12: Permission and safety guard design

The guard decides whether a tool call runs, waits for your approval or is refused. Every call from every source goes through it.

## Defaults

| Action | Default |
| --- | --- |
| Read or search inside the project | Allow |
| Read a secret file such as `.env` | Ask |
| Create or edit files | Ask |
| Run a command | Ask |
| Network access | Ask |
| MCP and plugin tools | Ask |

You can switch a project to **accept edits**, which allows file changes inside it but still asks for commands and network access.

## Your answers

- **Allow once**
- **Always in this project**, for that exact command or a pattern you confirm, such as `npm test`
- **Deny**, with an optional note that the AI receives

A deny rule beats ask, and ask beats allow. Your “always” rules are saved in the app database, never in project files, so a downloaded project cannot give itself permission.

Commands joined with `&&`, `;` or pipes are checked part by part. If a command cannot be read reliably, the guard asks.

## Untrusted content

Web pages, files and MCP results can contain instructions aimed at the AI. Athanga cannot reliably detect them, so it limits what they can do:

- Tool results never change rules or permissions.
- After an agent reads web or MCP content, network actions ask again, even if a rule allows them.
- The approval box shows the exact command, path or address, not the AI’s description of it.
- Known keys and token patterns are removed from results and logs.

A command running directly on your computer can use the network and reach other files. Real limits need Docker (M13).

## Waiting and records

A pending approval stays open until you answer, and reappears after a reload. Other agents keep working. Every call is recorded in an `audit_log` table with the time, tool, short input, decision and the rule used.

## First version

Defaults, the three answers, saved rules and the audit log. The approval box is plain text with three buttons.

## Done when

- Nothing that writes, runs or connects happens without a rule or your approval.
- `npm test && del /s .` does not pass on an `npm test` rule.
- Text in a file telling the AI to allow itself has no effect.
- Every call appears in the log.

## Decision for you

Should there be an **allow everything** setting? The proposal is to offer it only for runs inside Docker.

# M13: Execution environments design

This module decides where the AI’s file changes and commands happen. Tools use one interface, whichever place is chosen.

## Three places

| Place | What it is | Protects | Does not protect | Use for |
| --- | --- | --- | --- | --- |
| Direct | Your project folder | Nothing beyond approvals and checkpoints | Files, network | Small edits you watch |
| Git worktree | A second copy on its own branch | Your working files from edits | Commands can still reach anything | Parallel agents, large changes |
| Docker | A container with a copy of the project | Your computer, mostly | What you mount or allow | Untrusted code, installs, long runs |

```ts
interface Environment {
  root: string;
  exec(cmd: string, opts: ExecOptions): Process;
  files: FileAccess;
  diff(): Promise<Change[]>;
  dispose(): Promise<void>;
}
```

## Default choice

- IDE edits and single small tasks: Direct.
- Agent runs in a git project: worktree.
- Runs you mark untrusted or unattended: Docker.

You can override the choice before a run starts. If Docker is missing, Athanga says so and offers a worktree. An untrusted run never drops to a weaker place without asking.

## Worktree and Docker rules

- Worktrees are kept in the app data folder. Uncommitted changes and ignored files, such as `node_modules`, are not copied unless you choose.
- You review the diff, then **merge** or **discard**. Athanga never merges on its own, and asks before discarding.
- Docker gets only the project copy: no home folder, no API keys and no Docker socket.
- Container network is off by default, with limits on memory, CPU and time.
- On Windows, Docker needs WSL2, and shared folders can be slow.

## Checkpoints

Before each agent step that changes files, Athanga saves a snapshot in its own separate git store. Your branches and history are not touched, and it works in folders without git. **Roll back** restores the files to any snapshot, after showing what will change.

Rollback cannot undo effects outside the folder, such as a database change or a published package. Ignored files are not saved.

## Build in three steps

1. Direct with checkpoints.
2. Worktrees.
3. Docker.

## Done when

- The same tool calls work in all three.
- Two agents can change the same file in separate worktrees.
- Rollback restores edited, new and deleted files.
- A container cannot read your home folder.

# M14: Terminal service design

The terminal service runs the shells you type in and shows the commands the AI runs.

## Two kinds of session

|  | Your terminal | AI command |
| --- | --- | --- |
| Runs as | An interactive shell (`node-pty`) | A separate process with captured output |
| Input | You | The command only, with no typing |
| Result | Screen output | Output, exit code and duration |
| Shown as | A normal tab | A read-only tab or log entry |

Keeping them apart means the AI never types into your shell, and it always gets a clear exit code. Both use the current environment (M13).

## Parts

- `node-pty` runs in Core. On Windows it uses ConPTY.
- `xterm.js` draws the terminal in the UI.
- Output travels over the M2 event stream, with flow control so a flood cannot freeze the app.
- The last 5,000 lines of each session are kept in memory, so a reload restores the screen.

## Shells

| System | Found in this order |
| --- | --- |
| Windows | PowerShell 7, Windows PowerShell, Git Bash, Command Prompt |
| macOS and Linux | Your default shell, then bash |

You can set your own default.

## Interface

`terminal.open`, `terminal.write`, `terminal.resize`, `terminal.close`, plus `terminal.share` to send selected text to the AI.

## Rules

- The AI sees your terminal only when you share text from it.
- A command that waits for input or runs too long is stopped, and the AI is told why.
- Long-running commands, such as a development server, start in the background with their own tab and a stop button.
- Closing the app stops every process it started.

## First version

Terminal tabs with open, type, resize and close, in plain black and white. Command capture for the AI comes with M8’s `Bash` tool.

## Done when

- PowerShell works on Windows, including colors, Ctrl+C and resizing.
- A command that prints endlessly does not freeze the window.
- Stopping a server also stops its child processes.
- Terminal programs still work after a window reload.

# M15: Agent runtime design

The runtime drives one agent: it asks the model what to do, runs the tool, shows the result to the model and repeats until the task is done.

## The loop

1. Build the request (M6).
2. Call the gateway (M5) and wait for the complete reply.
3. If there are no tool calls, finish.
4. For each call, check scope and permission (M11, M12), then run it (M8).
5. Save the step, then go back to 1.

No tool runs from a partial reply, so the router’s restarts cannot run anything twice.

```ts
runtime.start({ agent, task, projectId, environment, limits }): RunId
runtime.pause(id); runtime.resume(id); runtime.cancel(id);
```

## States

`queued`, `running`, `waiting_approval`, `paused`, `done`, `failed`, `cancelled`.

## Limits

| Limit | Default |
| --- | --- |
| Steps per run | 30, then ask to continue |
| Same call with the same result | 3 times, then warn the model, then pause |
| Failed tool calls in a row | 5, then pause |
| Tokens or requests | Optional cap per run |

All are settings.

## Saving and resuming

Each step is written to `runs`, `run_events` and `checkpoints` (M3). After a crash, the run shows as paused. If a tool was running at the time, Athanga does not repeat it. It tells the model the result is unknown so it can check.

If every provider is out of quota, the run pauses with the time to try again instead of failing.

## Help for weaker models

- A short system prompt and only the needed tools.
- A task list (`TodoWrite`) kept in view.
- One tool call at a time for models that handle several badly.
- Before finishing, the agent states what it checked, such as test results.

## Subagents

An agent can start a subagent with its own context and receive a short result. A subagent never has more permissions than its parent. Teams and managers are covered in M17.

## First version

One agent, run from a plain command-line script, with approvals, cancel and limits. No agent screen yet.

## Done when

- It can fix a failing test in a small sample project.
- Cancel stops the model call and any running command.
- A killed Core can resume the run without repeating a change.
- A model stuck in a loop is stopped.

# M16: Agent definition format design

An agent is a text file that says what it does, which tools it may use and which kind of model it needs. A team is a second file that says how agents work together.

## Agent file

The format follows Claude Code subagents: settings at the top, instructions below.

```markdown
---
name: code-reviewer
description: Reviews changes for bugs
tools: Read, Grep, Glob, Git
task: code
environment: worktree
maxSteps: 20
---
You review the diff and report real problems, with file and line.
Do not edit files.
```

| Field | Meaning | If missing |
| --- | --- | --- |
| `name`, `description` | Required | The file is rejected |
| `tools` | Tools it may use | All that its scope allows |
| `task` | M5 task class | `code` |
| `model` | A specific first-priority model | The router’s choice |
| `environment` | M13 place | The default rule |
| `maxSteps` | Step limit | The M15 setting |

`task`, `environment` and `maxSteps` are Athanga additions. Claude model names such as `sonnet` or `opus` in imported files map to a task class, unless you have added that model.

A file can narrow what an agent may do. It can never grant permission.

## Team file

```yaml
name: feature-team
manager: planner
members: [coder, tester, code-reviewer]
maxParallel: 2
review:
  - after: coder
    by: code-reviewer
    maxRounds: 2
approve: [plan, final]
```

`approve` lists the points where the team waits for you. M17 defines how teams run.

## Where files live

| Place | Used for |
| --- | --- |
| `.athanga/agents/`, `.athanga/teams/` | This project |
| App data folder | All your projects |
| `.claude/agents/`, plugins | Imported, read only |

If two have the same name, the project’s wins. Plugin agents carry the plugin’s name as a prefix.

## Editing

A plain form with name, description, tool checkboxes, model and a large text box. It saves the same file, so you can also edit it by hand. A visual graph builder comes later.

## Checks

Files are validated when loaded. Errors name the file and field. Unknown fields are kept and ignored, with a note.

## Done when

- A Claude Code subagent file loads unchanged.
- Form edits and hand edits keep each other’s content.
- A missing team member gives a clear error before the run starts.
- A project file cannot raise its own permissions.

# M17: Manager mode design

You give a goal. A manager agent plans the work, hands tasks to other agents, checks the results and reports back.

## Flow

1. You enter a goal and pick a team.
2. The manager writes a plan: tasks, who does each, what depends on what and how to check it.
3. You **approve**, **decline** or ask to **redo** it with feedback.
4. Ready tasks run, each as its own M15 run in a worktree.
5. A reviewer checks each result and can send it back up to 2 times.
6. Accepted work is merged into one run branch and tested.
7. You get a final report and diff. Nothing reaches your branch without approval.

## Your three choices

| Choice | On the plan | On a result |
| --- | --- | --- |
| Approve | Start work | Accept it |
| Decline | Stop the run | Drop the task and ask the manager to adjust the plan |
| Redo with feedback | Write a new plan | Run that task again |

A redo affects only that task. Tasks that used its result are marked out of date and run again.

## Tasks and shared notes

```ts
interface Task {
  id: string; title: string; agent: string;
  dependsOn: string[]; acceptance: string;
  status: 'blocked' | 'ready' | 'running' | 'review' | 'done' | 'failed';
}
```

Agents share a board of decisions, task results and file lists. They receive the entries their task needs, not each other’s full chats. This saves quota.

The program, not the model, schedules tasks and updates statuses.

## Quota and limits

- Before starting, show a rough count of requests and what your providers have left.
- Start with 2 agents in parallel.
- Cap tasks per plan (10), review rounds (2) and requests per run.
- When quota runs out, pause and keep the finished work.

A merge conflict goes to one agent to resolve once, then to you.

## First version

One manager with workers and one reviewer, tasks run one at a time, shown as a plain list with status and buttons. Parallel work, then Lead agents, come after.

## Done when

- A small feature goes from goal to reviewed diff.
- Redoing one task leaves unrelated work alone.
- A restart keeps the plan and finished tasks.
- A failed task is reported, not hidden in the summary.

# M18: Self mode design

In Self mode you are the manager. You pick agents, give them tasks, chain them and step in whenever you like. It uses the same tasks, runtime and shared notes as Manager mode (M17), with you making the choices.

## What you can do

| Action | What happens |
| --- | --- |
| Assign | Give an agent a task, which starts an M15 run |
| Chain | Start task B when task A is accepted, passing its result |
| Run in parallel | Each agent gets its own worktree |
| Message | Add an instruction, applied at the agent’s next step |
| Edit prompt | Change its instructions, applied from the next step |
| Pause, cancel, redo | Control one agent without affecting the others |

A prompt edit changes only the current run unless you choose **Save to agent file**.

## Screen

Plain and simple:

- **Left:** your agents, each with its status.
- **Middle:** the chosen agent’s messages and tool calls, with a text box.
- **Right:** the task list and pending approvals.

Each agent shows its current model, step count and requests used.

## Rules

- Direct mode allows only one agent that writes files at a time. Parallel writers need worktrees.
- A finished task waits for you to accept, redo or discard it.
- Accepting merges its changes. Conflicts are shown to you.
- A chained task does not start if the one before it failed.
- The default limit is 2 running agents, to protect quota. Others wait in a queue.

## Switching modes

You can take over a Manager run: the manager pauses, and its plan and tasks become yours to run. Handing back to the manager comes later.

## Build order

Build Self mode **before** Manager mode. It needs no planning by a model, so it tests the task system on its own. This matches the module map’s build order.

## First version

A list of agents, assign, watch, cancel and approve, one running agent at a time. Then chains and parallel runs.

## Done when

- Two agents run at once without touching each other’s files.
- A chain passes the first result to the second agent.
- A message reaches a running agent at its next step.
- Closing and reopening the app keeps tasks and results.

# M19: Office view design

The office shows your agents and what each is doing. In v1 it is deliberately crude: black-outlined boxes with text, and no pixel art or animation.

## Layout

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

The manager is on top, any leads below in wider boxes, then workers. Each box shows name, state, current task and model.

## States

| State | Comes from |
| --- | --- |
| Idle | No running task |
| Thinking | Model call in progress |
| Coding or using a tool | Tool call running |
| Blocked | Waiting for another task or for quota |
| Needs approval | `waiting_approval` |
| Done or failed | Run result |

State is written in words, so color is never the only signal.

## Clicking a box

A side panel shows the live messages, tool calls, diff, model, tokens used and approval buttons. These are the same parts as the Self mode screen (M18), not a second copy.

## How it stays simple

The view only reads the event stream (M2) and saved runs. It has no logic of its own, so it can be redrawn later with PixiJS and sprites without changing anything underneath. v1 uses ordinary React and adds no graphics library.

## Done when

- Boxes change state as agents work.
- Reopening the view shows the correct current state.
- A pending approval is visible without opening any box.
- Ten agents fit in a scrollable grid.

# M20: Chat mode design

Chat mode is plain conversation, and the first screen you can really use. It proves that the gateway, storage and context engine work together.

## Screen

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

Black and white, standard controls, no effects. While a reply streams, **Send** becomes **Stop**.

## Sending a message

1. `chat.send(threadId, text, attachments)` saves your message.
2. The context engine builds the request.
3. The gateway streams the reply to the screen.
4. The text is saved as it arrives (M3).
5. A new chat gets a title from its first message.

## Features

- Formatted text and code blocks with a copy button.
- **Auto** model, or pick your first-priority model. It still follows the M5 fallback rules.
- Plain status lines, such as “retry 2 of 3” or “switched to another model”.
- Regenerate the last reply, or edit your last message and resend. This replaces what followed, after a confirmation.
- Rename, search and permanently delete chats.
- Attach text files and images. Images need a model with vision.

## Safety

- Model output is shown as text and formatting only. Raw HTML and scripts are never run.
- Remote images are not loaded, because their address can leak your data.
- Links open in your browser after you see the address.
- Keys never appear in chat.

## Build in three steps

1. Chat list, send, streaming, stop and saving.
2. Model picker, status lines, regenerate and attachments.
3. Per-chat tools with approvals, after M8 to M12.

## Done when

- Chats remain after a restart.
- Stop works during a reply and during a retry.
- A provider failure switches models and keeps the chat usable.
- A very long chat still replies.
- Typing stays smooth while a long reply streams.

# M21: IDE mode design

IDE mode is a simple code editor with the AI beside it. It reuses the chat, terminal, tools and autocomplete already designed.

## Screen

```
+---------+----------------------------+-------------+
| Files   | app.ts x | utils.ts        | AI chat     |
| Search  |----------------------------|             |
| Git     |   editor (Monaco)          |             |
|         |----------------------------|             |
|         |   Terminal | Problems      | [message]   |
+---------+----------------------------+-------------+
```

Panels can be resized and hidden. Black and white, apart from the normal code colors.

## Parts

| Part | Built with |
| --- | --- |
| Editor | Monaco |
| File tree and search | Core file service and ripgrep |
| Terminal | M14 |
| Git panel | Changed files, diff, stage, commit |
| AI panel | Chat (M20) with project tools |
| Autocomplete | M7 |

The UI never reads the disk itself. It asks Core to open, save and watch files.

## AI editing

- **Inline edit:** select code, type what you want, see the change as a diff, then accept or reject.
- **AI panel:** it knows the open file and selection. Its file changes appear as diffs to approve.
- A change is refused if the file was edited in the meantime, and can be requested again.
- A checkpoint (M13) is taken before changes are applied.

## Files

- If a file changes on disk, reload it. If you also have unsaved edits, show both and ask.
- Unsaved edits survive an app crash.
- Large and binary files open with a warning or not at all.

## Errors and code help

Start with Monaco’s built-in TypeScript and JavaScript support, which sees less of the project than a language server. Add language servers later, one language at a time. Which languages matter most to you?

## Build in three steps

1. Open a folder, file tree, tabs, save and terminal.
2. Search, AI panel, inline edit and diffs.
3. Git panel, autocomplete and language servers.

## Done when

- You can edit and save a real project on Windows.
- A rejected AI change leaves the file untouched.
- Unsaved work is never silently overwritten.
- A project with thousands of files stays responsive.

# M22: Workspace and transfer design

This module lets work move from a chat to a project, then into IDE or agent mode, without explaining everything again.

## Words used

| Term | Meaning |
| --- | --- |
| Thread | One conversation, which may have no folder |
| Project | A folder with `.athanga/` settings, usually under git |
| Run | One agent task and its history |
| Artifact | A saved plan, spec or other output |

A project can have many threads and runs.

## Promote to project

1. In a chat, choose **Promote to project**.
2. Pick a name, and a new or existing folder.
3. The AI drafts `SPEC.md`: goal, decisions, technology choices, open questions and next steps.
4. You read and edit the draft, then confirm.
5. Athanga writes the files, runs `git init` if needed and attaches the thread to the project.

In an existing folder, nothing is overwritten without asking. No code is generated or installed at this step. The chat history stays in the database, not in the folder.

## Moving between modes

| Action | What carries over |
| --- | --- |
| Open in IDE | The folder, with the thread in the AI panel |
| Run with agents | `SPEC.md` becomes the goal for Manager or Self mode |
| Ask in chat | A new thread with the project’s spec and notes |

The context engine (M6) reads `SPEC.md`, project notes and a summary of the thread. Full run histories are not copied into chats.

## Projects

- A recent projects list, and **Open folder** for code you already have.
- If a folder is moved or missing, ask for its new place. History is kept.
- **Remove project** takes it off the list and keeps the files.
- Deleting a thread stays permanent, and does not delete files.

## Before writing

`SPEC.md` may be committed and shared, so Athanga checks the draft for keys and tokens and warns you.

## Done when

- A planning chat becomes a project with an accurate, edited spec.
- IDE mode opens with that conversation available.
- An agent can name the decisions made in the chat.
- Cancelling leaves the disk unchanged.

# M23: Settings and extension manager design

One plain window where you set up providers, models, extensions and permissions. It only shows and changes what other modules own.

## Sections

| Section | What you do there | Owned by |
| --- | --- | --- |
| Providers | Add a provider and key, test it, delete it | M4, M5 |
| Models | Set the first-priority model for each task, order the backups, set retries and timeouts | M5 |
| Extensions | Install and remove plugins and MCP servers, view errors | M9, M10 |
| Scopes | Choose where each item is active | M11 |
| Permissions | See and remove saved rules, read the activity log | M12 |
| Usage | Requests and tokens used, limits left, cooling models | M5 |
| General | Default shell, data folder, autocomplete switch | Various |

## Keys and providers screen

This is the one place where you add your own keys.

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

Every working key goes into one router pool (M5). You can add a custom provider, move a key up or down, switch it off or delete it.

## First start

1. Add at least one provider and key.
2. Test it.
3. Choose your first-priority model.
4. Start chatting.

Everything else can wait.

## Rules

- Each setting shows its default and can be reset.
- Invalid values are refused with a plain explanation.
- Saved keys show only the last 4 characters.
- Removing a provider or extension says what will stop working, then asks you to confirm.
- Usage figures say whether they are reported by the provider or estimated.
- Projects can override only what is safe: models, scopes and limits. Keys and permission rules stay on your computer.

## Screen

A list of sections on the left and a form on the right. Standard inputs, tables and buttons, in black and white.

## Build order

Providers and Models come with chat mode. Extensions, Scopes and Permissions come with the tool modules. Usage follows once there is data to show.

## Done when

- A new user can go from install to first reply without editing a file.
- Changes apply without a restart.
- A failed provider test says what was wrong.
- No screen ever shows a full saved key.

# M24: Licensing and accounts design

Customers buy the app once and receive a **license key**, which only unlocks Athanga. It is separate from their **API keys**: Athanga is bring your own key, so each user adds their own provider keys (M4, M23) and you sell no model access. There are no Athanga accounts and no server of your own in v1.

## Payment provider

Use a **merchant of record**: it sells on your behalf and handles sales tax. It should also issue license keys.

| Option | Note |
| --- | --- |
| [Dodo Payments](https://www.evendeals.com/blog/lemon-squeezy-alternatives) (proposed if you sell from India) | Supports Indian sellers, with license keys built in |
| [Polar](https://www.whatsthestack.com/guides/polar-vs-dodo-payments-vs-creem-vs-paddle) | Also has license keys and pays out to India |
| Paddle | Takes payments, but you [build the license system](https://medium.com/@muharremyurtsever/best-lemon-squeezy-alternatives-in-2026-before-it-stops-processing-payments-on-march-31-2027-3074a9bc6dea) |

The module map also named Lemon Squeezy, which [stops processing payments on 31 March 2027](https://solobuild.io/articles/lemon-squeezy-shutting-down-what-to-do), so do not use it. Check fees, approval rules and license features on the provider’s own site before choosing.

## How it works

1. You buy and receive a key.
2. Enter it in Athanga, which activates this computer with the provider.
3. The key and activation are stored in the vault (M4).
4. Athanga rechecks about once a week when online.
5. Offline, it keeps working for 30 days after the last good check.

A key works on 3 computers, and you can deactivate one to move it. Athanga sends only the key and a device name.

Core checks the license through one small `LicenseProvider` interface, so the provider can be changed.

## When a license is not valid

Your chats and projects stay readable and exportable. New AI requests stop, and the screen explains why.

A determined person can bypass a check inside a desktop app. Keep it simple and do not build heavy protection.

## Build order

Set up the provider account early, because approval takes time. Add the check to the app shortly before the first paid release.

## Done when

- Buying in test mode produces a key that activates.
- A refunded key stops working at the next check.
- The app works offline within 30 days.
- A provider outage does not lock out a paying user.

## Decisions for you

- Does one purchase include updates forever, or for one year (proposed)?
- Should there be a free trial? The proposal is 14 days.

# Change #1: Bring your own key

## Instructions

1. Athanga is a bring-your-own-key (BYOK) system.
2. There is a screen where the user adds their keys.
3. All added keys are routed together.
4. Add this to whichever modules need it.

## What changed

| Module | Change |
| --- | --- |
| M4 Key vault | Several keys are allowed, including more than one per provider, each with a label |
| M5 Model Gateway | All working keys form one router pool |
| M23 Settings | New **Keys and providers** screen to add, test, order, switch off and delete keys |
| M24 Licensing | Makes clear that the license key is separate from the user’s API keys |

## Routing order

1. The first-priority model on its current key, with 3 retries.
2. The same model on another key or provider.
3. The next best model, ranked by requests and tokens left.

Account or daily limits, bad keys and invalid requests can skip retries, as M5 describes.

## Done when

- A user can add keys from one screen without editing files.
- A new key is used by the router without a restart.
- One failing key does not stop the others.
- No saved key is ever shown in full.

# M25: Distribution design

This module turns the code into installers that users can trust and keeps them up to date.

## Installers

| System | Format | Signing |
| --- | --- | --- |
| Windows (first) | NSIS installer | Code signing certificate |
| macOS | DMG | Apple Developer signing and notarization |
| Linux | AppImage and deb | Published checksums |

## Windows signing

Microsoft’s cheaper signing service is [limited by country](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options): individuals must be in the US or Canada. From India, plan on an **OV certificate** from a certificate authority, about $150 to $300 a year. New publishers can still see a SmartScreen warning until reputation builds. Certificates last at most about 460 days, so record the renewal date.

## Updates

- Use `electron-updater`, with signed releases only.
- Check at startup and once a day. Download quietly, then ask before restarting.
- Never restart while an agent is running.
- Two channels: `beta` for testers and `stable`, released to stable only after testing.
- Back up the database before a new version migrates it (M3).
- To undo a bad release, publish a fixed, higher version.

Updates stop for customers whose update period has ended (M24). Their current version keeps working.

## Release steps

1. Tag a version. CI tests and builds it.
2. CI signs with keys held in protected secrets.
3. Test the installer and the upgrade on a clean machine.
4. Publish to beta, then stable with release notes.

## Done when

- A clean Windows machine installs the app and shows your publisher name.
- An old version updates and keeps its chats.
- A tampered update is refused.
- Uninstall asks whether to keep your data.

# M26: Telemetry and privacy design

Athanga collects nothing about your work. Usage statistics are off unless you turn them on.

## What may be sent

| Data | Default |
| --- | --- |
| Update check: app version and system | On, needed for updates |
| License check: key and device name | On, needed for the license |
| Anonymous feature counts and error types | Off |
| Crash reports | Saved locally, sent only when you choose |

Prompts, replies, code, file names, paths and API keys are **never** sent to you. Model requests go straight from the user’s computer to the providers they added.

## Crash reports

- Saved in the app data folder, with keys and user paths removed.
- You can read the exact report before sending it.
- Raw memory dumps are not sent, because they can contain keys.

## Settings

One screen with a switch for statistics, a list of what each item contains, a button to open the logs and a button to delete all local data.

## First version

Local logs and an **Export diagnostics** button that makes a cleaned file you can email. No collection server. Add one later only if you need it.

## Done when

- With statistics off, the app contacts only your providers, the servers you set up, updates and licensing.
- A test key planted in an error never appears in an exported report.
- Delete all data removes chats, keys and logs.

# M27: Quality and CI design

This module shows that each part works and keeps working after changes. It starts with the first line of code.

## Tests

| Kind | Tool | Checks |
| --- | --- | --- |
| Types and style | TypeScript strict, ESLint, Prettier | Every change |
| Unit and integration | Vitest | Core, router, tools, permissions, database |
| Fake providers | A small local test server | 429s, silence, broken streams, bad tool calls |
| End to end | Playwright with Electron | Install, chat, restart |
| Agent evals | Sample tasks in small projects | Whether agents still finish real work |

Normal tests use no real keys or quota. A few live provider checks run by hand.

## CI

- Each pull request runs types, lint, unit and integration tests on Windows.
- Merges to `main` also run on macOS and Linux and build installers.
- Releases run end-to-end tests and signing (M25).
- Secrets are never available to pull requests from outside.

Dependencies are locked, scanned for known problems and updated on a schedule.

## Agent evals

Start with 10 tasks, such as fixing a failing test. Record pass or fail, steps and tokens. Run them when prompts, models or the runtime change.

## First version

Type checks, lint, Vitest and the fake provider, running on GitHub Actions. Add end-to-end tests once chat works.

## Done when

- A broken retry rule fails a test.
- A permission bypass fails a test.
- A fresh copy of the code builds with two commands.

