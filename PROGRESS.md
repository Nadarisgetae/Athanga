# PROGRESS

Last updated: 2026-12-31
Repository state: clean (AC-1 DONE, 159/159 tests + Electron smoke PASS, tagged `ac-1-done` on `ac-1-keys-api-details`)

## Current position
Current WP: AC-1 · Keys and API details (LimitTracker)
Stage: COMPLETE (awaiting user permission to merge/push, then begin WP-18)
Current task: none
Next step for the AI: Wait for user permission to merge `ac-1-keys-api-details` into `main`, push to `origin` (with `ac-1-done`), and begin Stage 1 (EXPLAIN) for WP-18.
Waiting for the user: permission to merge/push AC-1 and start WP-18

## Work packages
| WP | Module | Status | Tag | Date | Notes |
|---|---|---|---|---|---|
| WP-00 | Foundations (M0 + M27-A) | DONE | `wp-00-done` | 2026-12-25 | 28/28 tests pass; merged & pushed. |
| WP-01 | M1 Platform shell | DONE | `wp-01-done` | 2026-12-26 | 40/40 unit tests, smoke PASS, fuses verified; merged & pushed. |
| WP-02 | M2 Core daemon | DONE | `wp-02-done` | 2026-12-26 | 53/53 unit tests, smoke PASS; merged & pushed. |
| WP-03 | M3 Persistence | DONE | `wp-03-done` | 2026-12-26 | 61/61 unit tests, smoke PASS; merged & pushed. |
| WP-04 | M4 Key vault | DONE | `wp-04-done` | 2026-12-26 | 66/66 unit tests, real Windows DPAPI smoke PASS; merged & pushed. |
| WP-05 | M5 Model Gateway | DONE | `wp-05-done` | 2026-12-28 | 86/86 tests, 4 dialects, CR-002/CR-006, demo-fake.mjs & Electron smoke PASS; merged & pushed. |
| WP-06 | M23-A Settings: Keys & Models | DONE | `wp-06-done` | 2026-12-28 | 89/89 tests, 3-tab Settings UI, live retry/timeout config, all-models warning, Electron smoke PASS; merged & pushed. |
| WP-07 | M6-A Context engine core | DONE | `wp-07-done` | 2026-12-28 | 97/97 tests, Migration 2 `summaries`, rolling summary + invalidation, trust gate, caps, deny-list, `CONTEXT_TOO_LARGE` switch, demo & smoke PASS; merged & pushed. |
| WP-08 | M20-A Chat mode (text) | DONE | `wp-08-done` | 2026-12-28 | 104/104 tests, `ChatService`, `SafeMarkdown`, Chat default view, attachments, `CR-003` AI titles, Electron smoke PASS; merged & pushed. |
| WP-09 | M12 Permissions & safety guard | DONE | `wp-09-done` | 2026-12-28 | 109/109 tests, Migration 3 (`permission_rules`, `approvals`, `audit_log`), command splitter, taint rule, `CR-008` Direct/Docker allow-everything reach controls, approval box, Electron smoke PASS; merged & pushed. |
| WP-10 | M13-A Environments: Direct, Git, files | DONE | `wp-10-done` | 2026-12-28 | 114/114 tests, `Environment`/`DirectEnvironment`, `resolveInsideRoot`, `GitService`, `FileWatcherService`, folder grants, `env.*`/`git.*` RPCs, demo & smoke PASS; merged & pushed. |
| WP-11 | M8 Tool registry | DONE | `wp-11-done` | 2026-12-28 | 118/118 tests, `ToolRegistry`, 9 Claude Code–compatible tools, `@vscode/ripgrep@1.18.0`, SSRF guard, Git Bash (`-c`) / PowerShell fallback, 16k trim, demo & smoke PASS; merged & pushed. |
| WP-12 | M11 Scope resolver | DONE | `wp-12-done` | 2026-12-28 | 122/122 tests, Migration 4 `scope_rules`, `ScopeResolver`, cached `ProjectConfigLoader` (64 KB cap + watcher invalidation), untrusted narrowing, live `ToolRegistry` gating, Electron smoke PASS; merged & pushed. |
| WP-13 | M9 MCP client | DONE | `wp-13-done` | 2026-12-29 | 125/125 tests, Migration 5 `mcp_servers`, `@modelcontextprotocol/client@2.4.0` (Streamable HTTP + legacy HTTP+SSE + stdio verified), triple gate, fingerprint approval, OAuth PKCE, vault `oauthTokens`, 8 KB redacted stderr, Electron smoke PASS. |
| WP-14 | M10-A Plugin host (local folders) | DONE | `wp-14-done` | 2026-12-29 | 128/128 tests, Migration 6 `plugin_installs`, `yaml@2.9.1`, staging+hash+move, grant-gated inspect, read-only `Skill` tool, shell syntax blocked, dual MCP config, `/` menu in `ChatPanel`, `demo-plugins.mjs` & Electron smoke PASS; merged & pushed. |
| WP-15 | M23-B Settings: Extensions, Scopes & Permissions | DONE | `wp-15-done` | 2026-12-29 | 140/140 tests, `ExtensionsPanel`, `ScopesPanel` (collapsible grouped matrix w/ nested tools + exact `scopes.resolve` reason), `PermissionsPanel` (200-row audit paging + Core filter), read-only `projects.list`, `seed-demo-project.mjs`, live stream patching, real Electron smoke PASS; merged & pushed. |
| WP-16 | M13-B Environments: worktrees, snapshots, Docker | DONE | `wp-16-done` | 2026-12-30 | 144/144 tests, `CR-010`/`CR-011`, Migration 7 (`worktrees`, `snapshots`), shadow-git snapshots (CRLF/binary/spaces byte-exact, caps, WP-07 deny list, pre-rollback undo), worktrees (dirty merge refusal, conflict report), policy engine, **Docker backend built, not verified on real Docker**, `demo-worktree-snapshot.mjs` & Electron smoke PASS; merged & pushed. |
| WP-17 | M15 Agent runtime | DONE | `wp-17-done` | 2026-12-30 | 150/150 tests, `CR-012` (`packages/core/src/runtime/`), Migration 8 (`runs`, `run_events`, `checkpoints`), `RunConversationSource` (`F-14`, trimming only), `LoopDetector` (incl. `A,B,A,B`), crash recovery (`result_unknown`, expired approvals), cancel, quota/license pauses, subagent caps, redaction & 32 KB event cap, `demo-agent-runtime.mjs` & Electron smoke PASS; merged & pushed. |
| AC-1 | M4/M5/M23 Keys & API details (`LimitTracker`) | DONE | `ac-1-done` | 2026-12-31 | 159/159 tests, Migration 9 (`key_groups`, `limit_reports`, `usage`/`provider_keys` additive cols), DST-aware UTC/Pacific resets, Groq RPD/TPM mapping, drift, proposed shared groups, `keys.*` RPCs, `freeModelsOnly`, 3-level monochrome UI (both tabs kept per Q1), 24 h hourly table, 5-min OpenRouter poll, Electron smoke PASS. |
| WP-31 | M24 Licensing | TODO | — | 2026-12-29 | Restored per `CR-009`: one-time license key (no free trial / no subscription). |

## Issues
| # | Severity | WP | Summary | Status | Decision |
|---|---|---|---|---|---|
| 1 | MINOR | WP-00 | Local Node is `v25.1.0` (non-LTS); Active LTS is Node 26 | OPEN | `.nvmrc` & CI use Node 26; upgrade locally recommended before WP-03 |
| 2 | MINOR | WP-00 | `typescript@7` breaks `typescript-eslint` peer range | RESOLVED | Pin `typescript` `6.0.x` released <= 2026-12-11 |
| 3 | MINOR | WP-00 | Master Plan table typos (`WP-10` uses DB, `WP-30` lists WP-21 instead of WP-23) | OPEN | Tracked; confirm at those WPs |
| 4 | MINOR | WP-01 | `pnpm audit`: 25 advisories (21 high, 4 moderate) in dev-only `electron-builder` deps (`tar`, `minimatch`, `semver`); 0 runtime deps | OPEN | Recheck patched `electron-builder` at `WP-33`; do not blindly force major bumps |
| 5 | MINOR | WP-02 | Windows `git` checkout converts untouched files to CRLF, causing `prettier --check .` to warn on them | OPEN | Fix with `.gitattributes` (`* text=auto eol=lf`) in a small separate change when approved |

## Decisions log (short; details in DECISIONS.md)
- CR-001: Product name is `Athanga`.
- CR-002: Keep 3 retries on each failure type (including daily limit) before switching.
- CR-003: AI-written chat titles enabled.
- CR-004: No paywalls, no free trial, no in-app licensing (`M24`/`WP-31` removed).
- CR-005: `coreInstanceId` UUID on `hello`, `REPLAY_GAP`, count+byte bounded EventBus, flush batcher before terminal event, detach on port close.
- CR-006: `reasoning` delta event, temporary 15-min `auth_paused` on `401` after 3 retries, AWS Bedrock deferred behind `registerDialect()`.
- CR-007: `vault.setEnabled`, `vault.reorder`, `gateway.getConfig`/`setConfig`, `settings` keys, `System test` tab, no Zustand yet, show all catalog models with below-floor warning.
- CR-008: "Allow everything" offered for both Direct and Docker (default OFF), with granular reach & access control managed in Settings → Permissions; explicit `deny` always wins.
- CR-009: Supersedes `CR-004` — Athanga WILL be sold via a one-time license key (`WP-31`/`M24` restored; no free trial / no subscription). Third-party plugin licenses matter; no third-party plugins bundled.
- CR-010: Confirms `CR-008` with tightened guardrails — default OFF, per project, never on untrusted projects, visible banner while ON, snapshot-before-step hook, `deny` wins, audit kept, taint always asks (no `overrideTaint`).
- CR-011: Migration 7 adds `worktrees` and `snapshots` tables (owner `M13`) for persistence, `F-36` cleanup, and startup leftover checks.
- CR-012: Agent runtime (`M15`) placed in `packages/core/src/runtime/` instead of a separate `packages/agents/` package (revisit at `WP-26`).
- AC-1 note: Both `Keys & providers` and `Keys & API details` tabs kept side-by-side until user review; manual limits, 5-min OpenRouter poll, global `Use free models only` (OFF default), 24 h hourly table (no charts), proposed shared groups (confirm/decline).

## How to resume
1) Read `DOCS/ATHANG_MASTER_PLAN.md`, `SKILLS FOR CODING/ANDREJ`, and this file.
2) Run `git status` and `git log --oneline -20`.
3) Continue at "Next step for the AI".
