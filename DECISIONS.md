# DECISIONS

## Change requests

### CR-001 · 2026-12-24
- **Requested by:** User
- **What:** Final product name is **`Athanga`** (`.athanga/`, `ATHANGA.md`, `athanga.db`, `AthangaShell`, installer `Athanga`).
- **Why:** Resolves F-11 (earlier drafts alternated between `Athang` and `Athanga`).
- **Affects:** All WPs (WP-00 onward).
- **Status:** approved

### CR-002 · 2026-12-25
- **Requested by:** User
- **What:** Keep **3 retries** on each failure type (including daily-limit errors) before switching to another key/provider with the same model.
- **Why:** User preference over Master Plan default of skipping retries on daily limits / waits > 30s.
- **Affects:** WP-05 (`M5` Model Gateway).
- **Status:** approved

### CR-003 · 2026-12-25
- **Requested by:** User
- **What:** Enable **AI-written chat titles** (`yes`).
- **Why:** User preference over Master Plan default (off by default).
- **Affects:** WP-08 (`M20-A`), WP-30 (`M23-C`).
- **Status:** approved

### CR-004 · 2026-12-25
- **Requested by:** User
- **What:** **No paywalls, no free trial, no in-app licensing.** Sales happen outside the app; the app itself has no lock or license check.
- **Why:** User wants Athanga itself to be free of paywalls and trial gates.
- **Affects:** Removes `WP-31` (`M24`), `license.canRun()`, `LICENSE_INVALID` error code, `license` event stream, `license` RPC namespace, update-period gating in `WP-33`, and payment-provider item in Part 8. Legal docs (`WP-35` / `M28`) simplify accordingly.
- **Status:** approved

### CR-005 · 2026-12-26
- **Requested by:** User (architecture review for WP-02)
- **What:**
  - Add optional `coreInstanceId` (UUID) on `hello` message schema so the renderer distinguishes a reload (same ID → replay) from a Core restart (new ID → drop `seq`, fail pending calls with `CORE_RESTARTED`).
  - Add `REPLAY_GAP` to `ERROR_CODES` when `afterSeq` falls behind the count/byte-bounded replay ring buffer.
- **Why:** Prevents silent event loss on replay and false replays across Core restarts.
- **Affects:** `packages/shared`, `packages/core`, `apps/desktop` (`WP-02`).
- **Status:** approved

### CR-006 · 2026-12-26
- **Requested by:** User (WP-05 3-layer universal dialect architecture)
- **What:**
  - Add optional `{ type: 'reasoning', delta: string }` event variant to `gatewayEventSchema`.
  - On `401` after 3 retries (`CR-002`), place key in temporary **`auth_paused`** cooldown (15 min) instead of permanently disabling `enabled` in SQLite.
  - Defer native AWS Bedrock (SigV4 + binary eventstream) behind the `DialectPlugin` slot.
- **Affects:** `packages/shared`, `packages/gateway`, `packages/core` (`WP-05`).
- **Status:** approved

### CR-007 · 2026-12-28
- **Requested by:** User (WP-06 Gate 1 conditions)
- **What:**
  - Add `vault.setEnabled` and `vault.reorder` RPC methods (owner `M4`).
  - Add `gateway.getConfig` and `gateway.setConfig` RPC methods (owner `M5`) backed by SQLite `settings` keys: `models.priority`, `gateway.retries`, `gateway.firstByteTimeoutMs`, `gateway.stallTimeoutMs`, `gateway.maxTotalWaitMs`, and reserved `limits.maxParallelRuns` (default `2`, `F-23`).
  - Add `System test` tab in the Settings shell keeping `Ping`, `Countdown`, `Threads`, and `Pick folder` accessible until Chat/IDE replace them.
  - Keep plain React state/hooks (**no Zustand yet**); revisit `zustand@5.1.0` if multi-screen shared state grows in `WP-08` / `WP-23`.
  - Show all catalog models in first-priority dropdowns with a plain inline warning (never hidden) when below the task's quality floor.
- **Affects:** `packages/gateway`, `packages/core`, `apps/desktop` (`WP-06`).
- **Status:** approved

### CR-008 · 2026-12-28
- **Requested by:** User (WP-09 Gate 1)
- **What:** Offer the **"Allow everything"** setting for **both Direct (host) and Docker** environments (instead of Docker only), with its reach and access control managed explicitly in **Settings → Permissions** (separate toggles for `write`, `execute`, `network`, `mcp/plugin`, `secret files`, `outside project`, and `override taint`). Both default to **OFF**; enabling Direct requires explicit confirmation with a plain-text warning; explicit `deny` rules always win.
- **Why:** User wants full control over both Direct and Docker permissions from Settings rather than locking the option to Docker only.
- **Security note:** Direct host allow-everything removes the per-action human check on the real computer (commands can reach files/network outside the project). Default-OFF, granular scope toggles, secret/outside/taint sub-toggles defaulting to OFF, and `deny`-always-wins mitigate accidental over-granting.
- **Affects:** `WP-09` (`M12`), `WP-16` (`M13-B`), `WP-30` (`M23-C`).
- **Status:** approved

### CR-009 · 2026-12-29
- **Requested by:** User (WP-14 Gate 1 correction)
- **What:** Supersedes `CR-004` regarding licensing: **Athanga WILL be sold via a one-time license key (`WP-31` / `M24` restored to the roadmap)**, with no free trial / no subscription. Third-party plugin licenses therefore matter before bundling or distributing. No third-party plugins are bundled in the repo or installer (original test fixtures only).
- **Why:** User corrected the earlier `CR-004` direction.
- **Affects:** Restores `WP-31` (`M24`), affects `WP-33` and `WP-35` license checks, and applies commercial-license review to all bundled dependencies and plugins.
- **Status:** approved

### WP-15 note · 2026-12-29
- `projects.list` is added as **read-only** (`{ id, name, path, trust }`) in WP-15 so the Scopes matrix can populate its project dropdown. **M22 (`WP-28` Workspace and transfer) will extend `projects.*`** with full CRUD and project trust management.

### CR-010 · 2026-12-29 (tightens CR-008)
- **Requested by:** User (WP-16 Gate 1 & Gate 2 confirmation)
- **What:** **CONFIRMS** keeping `CR-008` ("Allow everything" available for both Direct and Docker) with tightened guardrails: default **OFF**, scoped **per project** (never global), **refused in untrusted projects**, visible banner while active, automatic snapshot hook before every step while enabled (wired in `WP-17`), explicit `deny` rules always win, audit log kept, and **taint always asks** (no `overrideTaint` bypass when tainted).
- **Affects:** `M12` (`PermissionGuard`), `M13` (`WP-16`), `M15` (`WP-17`), desktop UI banner.
- **Status:** approved

### CR-011 · 2026-12-29
- **Requested by:** User (WP-16 Gate 1 #10)
- **What:** Add **Migration 7** tables **`worktrees`** and **`snapshots`** (owner `M13`) in `athanga.db` so worktree and snapshot metadata survive restarts, link to `project_id` for `F-36` cleanup, and support startup leftover checks.
- **Affects:** `packages/core/src/db/migrations.ts`, `packages/core/src/env/`.
- **Status:** approved

### CR-012 · 2026-12-30
- **Requested by:** User (WP-17 Gate 1 Q3)
- **What:** Build the `M15` Agent runtime in **`packages/core/src/runtime/`** instead of a separate `packages/agents/` workspace package, matching `mcp/`, `plugins/`, `env/`, `scopes/`, and `permissions/` with zero circular dependencies.
- **Revisit point:** **`WP-26`** (re-evaluate extracting `packages/agents` if runtime grows significantly).
- **Affects:** `packages/core/src/runtime/`.
- **Status:** approved

### AC-1 note · 2026-12-31
- **Migration 9 (`ac1_keys_and_limit_tracker`):** Purely additive columns on `usage` (`tokens_estimated`, `request_kind`) and `provider_keys` (`group_id`, `tier`, `limit_overrides_json`), plus new tables `key_groups` and `limit_reports`.
- **UI & behavior choices (Q0–Q6):** Both `Keys & providers` and `Keys & API details` tabs kept side-by-side until review; typed manual limits (`Set by you`); 5-minute OpenRouter `GET /api/v1/key` poll while page is open; global `Use free models only` switch (default OFF); plain 24 h hourly table (no charts in v1); auto-detected shared-limit groups proposed for user confirmation (never grouped silently).
- **Affects:** `packages/shared`, `packages/gateway`, `packages/core`, `packages/fake-provider`, `apps/desktop`.
- **Status:** approved

## Technology checks
Verified against `registry.npmjs.org` on **2026-12-25** (14-day cutoff: **2026-12-11**). `pnpm audit`: no known vulnerabilities.

| Package | Pinned version | Release date | License | Windows result | Alternatives considered | Decision and reason |
|---|---|---|---|---|---|---|
| `typescript` | `6.0.3` | 2026-04-16 | Apache-2.0 | Pure JS, verified | `typescript@7.1.2` (native Go rewrite, 2026-12-17) | Pin `6.0.3`: >14 days old and matches `typescript-eslint` peer `>=4.8.4 <6.1.0` without dual-compiler hacks. |
| `zod` | `4.6.7` | 2026-10-12 | MIT | Pure JS, verified | Valibot / manual guards | Keep `zod@4.6.7`: matches Master Plan protocol/schema design. |
| `vitest` | `5.1.2` | 2026-11-25 | MIT | Verified | Jest / `node:test` | Keep `vitest@5.1.2`: TS-native, fast, matches Master Plan. |
| `eslint` | `10.16.0` | 2026-11-27 | MIT | Verified | `eslint@9.39.5` (deprecated warning during install), Biome | Pin `10.16.0`: active release, >14 days old (`10.17.0` is on the 14-day edge). |
| `@eslint/js` | `10.0.1` | 2026-02-06 | MIT | Verified | Inline rules | Pair `10.0.1` with `eslint@10.16.0`. |
| `typescript-eslint` | `8.75.0` | 2026-12-07 | MIT | Verified | `oxlint` | Pin `8.75.0`: >14 days old (`8.77.0` too recent); supports `eslint@10` and `typescript@6.0.x`. |
| `prettier` | `3.10.2` | 2026-12-03 | MIT | Verified | Biome | Pin `3.10.2`: >14 days old (`3.10.3` released 2026-12-14). |
| `eslint-config-prettier` | `10.2.0` | 2026-12-08 | MIT | Verified | Manual rule disables | Pin `10.2.0`: >14 days old; disables conflicting ESLint rules. |
| `@types/node` | `26.6.12` | 2026-12-10 | MIT | Verified | `@types/node@24.x` | Pin `26.6.12`: matches Node 26 Active LTS in `.nvmrc` and CI. |
| Turborepo | *(skipped)* | — | — | — | Plain `pnpm` workspaces | Skipped for simplicity (ANDREJ #2); add later if builds get slow. |

### WP-01 packages (verified `2026-12-26`, cutoff `2026-12-12`)
| Package | Pinned version | Release date | License | Notes |
|---|---|---|---|---|
| `electron` | `45.7.0` | 2026-12-09 | MIT | Stable since 2026-10-20; bundles Node `24.22.0`, Chromium 156, V8 15.6. |
| `electron-vite` | `6.0.0` | 2026-10-14 | MIT | Multi-entry main/preload/renderer build & HMR (`vite ^8`). |
| `vite` | `8.4.2` | 2026-12-08 | MIT | Bundler paired with `electron-vite@6`. |
| `@vitejs/plugin-react` | `6.3.1` | 2026-12-02 | MIT | React JSX / Fast Refresh (`vite ^8`). |
| `react` / `react-dom` | `19.2.9` | 2026-10-14 | MIT | UI library. |
| `@types/react` / `@types/react-dom` | `19.3.3` / `19.3.0` | 2026-11-25 / 2026-09-09 | MIT | React types. |
| `electron-builder` | `26.18.1` | 2026-10-26 | MIT | Dev-only packager. `pnpm audit` reports 25 transitive advisories in `tar`/`minimatch`/`semver` under `app-builder-lib` (0 in runtime deps). Revisit at `WP-33`. |
| `@electron/fuses` | `2.1.3` | 2026-06-29 | MIT | Release-build Electron security fuses. |

### WP-05 packages (verified `2026-12-26`, cutoff `2026-12-12`)
| Package | Pinned version | Release date | License | Notes |
|---|---|---|---|---|
| `jsonrepair` | `3.15.0` | 2026-07-03 | ISC | Fixes common malformed LLM JSON in tool-call arguments. |
| `ajv` | `8.20.0` | 2026-04-24 | MIT | Validates tool-call arguments against JSON Schema (`F-17`). |
| `openai` / `@anthropic-ai/sdk` | *(skipped)* | — | — | Using plain `fetch` + shared SSE parser across all dialects so vendor fields like Gemini `extra_content.google.thought_signature` are never stripped. |

### WP-08 packages (verified `2026-12-28`, cutoff `2026-12-14`)
| Package | Pinned version | Release date | License | Notes |
|---|---|---|---|---|
| `react-markdown` | `10.1.0` | 2025-03-07 | MIT | React 19 compatible; renders Markdown to native React AST (no raw HTML, no `dangerouslySetInnerHTML`). Wrap in a container div (`className` prop removed in v10). |
| `remark-gfm` | `4.0.1` | 2025-02-10 | MIT | Official GFM plugin for `react-markdown@10` (tables, strikethrough, task lists). |
| `marked` + `DOMPurify` | *(skipped)* | — | — | Rejected in favor of native React AST rendering (no HTML string round-trip). |

### WP-11 packages (verified `2026-12-28`, cutoff `2026-12-14`)
| Package | Pinned version | Release date | License | Notes |
|---|---|---|---|---|
| `@vscode/ripgrep` | `1.18.0` | 2026-05-07 | MIT | VS Code ripgrep wrapper; precompiled platform binaries via `optionalDependencies`, zero postinstall scripts. **WP-33 reminder:** add to `asarUnpack` in `electron-builder`. |
| `ajv` | `8.20.0` | 2026-04-24 | MIT | Tool input JSON Schema validation in `ToolRegistry` (`F-17`), matching `@athanga/gateway`. |

### WP-13 packages (verified `2026-12-29`, cutoff `2026-12-15`)
| Package | Pinned version | Release date | License | Notes |
|---|---|---|---|---|
| `@modelcontextprotocol/client` | `2.4.0` | 2026-10-23 | Apache-2.0 | Official modular SDK v2 client (`zod ^4.2.0`, `cross-spawn`, `pkce-challenge`, `eventsource`, `jose`). `2.6.0` (2026-12-17) excluded by 14-day rule; `2.4.0` avoids `2.5.0`'s unused `@opentelemetry/api` while keeping `2.3.0`'s redirect fix. |
| `@modelcontextprotocol/core` | `2.4.0` | 2026-10-23 | Apache-2.0 | Transitive core schema/protocol dependency of `@modelcontextprotocol/client@2.4.0`. |

### WP-14 packages (verified `2026-12-29`, cutoff `2026-12-15`)
| Package | Pinned version | Release date | License | Notes |
|---|---|---|---|---|
| `yaml` | `2.9.1` | 2026-09-11 | ISC | Maintained YAML parser for `SKILL.md` / `commands/*.md` frontmatter; 0 runtime dependencies, `686 KB` unpacked. `GHSA-48c2-rrv3-qjmp` / `CVE-2026-33532` (deep nesting stack overflow) patched in `2.8.3+`. Input capped at 16 KB with `maxAliasCount: 25` and `RangeError`/`YAMLParseError` caught cleanly. |

## Suggestions parked for later
- Consider upgrading local Node.js from `v25.1.0` to **Node 26 LTS** before `WP-03` (`better-sqlite3`) and `WP-21` (`node-pty`).
- Consider adding Turborepo only if multi-package build/test times become noticeably slow.
- `DOCS/ATHANG_MASTER_PLAN.md` still reflects pre-decision wording for CR-001..CR-004; sync it when convenient if desired.
- **oRPC** (reported stable v1.17.4, v2 in beta as of Dec 2026; not independently re-verified on npm): closer fit than tRPC for Electron `MessagePort` streaming; revisit if our custom Zod RPC router grows significantly.
- **Pino** (10.4.0, MIT): swappable behind our `Logger` interface if throughput needs grow (main-thread destination avoids worker-thread transports).
