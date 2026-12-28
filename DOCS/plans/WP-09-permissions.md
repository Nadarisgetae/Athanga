# IMPLEMENTATION PLAN: WP-09 · M12 Permissions and safety guard

Status: **Awaiting Gate 2 approval**
Branch: `wp-09-permissions` (to be created from `main` at `c951841`)
Date: 2026-12-28

---

## A. GOAL AND SCOPE

**Goal:** Build Athanga's mandatory safety guard (`M12`) before any real file-writing or command-executing tools are added. Every action from every source passes through `PermissionGuard`, with rules/approvals/audit logs stored exclusively in `athanga.db` (never in project files).

**Included:**
- Migration 3 adding `permission_rules`, `approvals`, and `audit_log` tables.
- Default risk tiers (`read`, `read_secret`, `write`, `execute`, `network`, `mcp`, `plugin`) with `deny > ask > allow` precedence.
- Conservative Windows/POSIX shell command splitter (`&&`, `||`, `;`, `|`, newlines; quotes/escapes; fails closed to `ask` on ambiguous parsing, substitutions, backticks, subshells, or redirections).
- Taint rule (F-18): `tainted: true` forces `network` actions to `ask` even if an `allow` rule matches.
- `source: 'user'` write path (F-24): skips prompt, still audit-logged.
- Per-project **accept edits** mode (allows in-project non-secret `write`; still asks for secrets, commands, network, MCP/plugins).
- **"Allow everything"** setting for **both Direct and Docker** (`CR-008`), managed in **Settings → Permissions** with granular reach & access-control toggles (`write`, `execute`, `network`, `mcp/plugin`, `secret files`, `outside project`, `override taint`), all defaulting to **OFF**, confirmation warning required for Direct, and `deny` rules always winning.
- Redaction pattern registry owned by M12 (F-05), fed into shared `Redactor`.
- `PermissionsService` (`permissions.*`) and `ApprovalsService` (`approvals.*`, stream `approvals`) supporting `kind: 'permission' | 'plan' | 'result'` (plan/result reused later in M17/M18).
- Plain B&W **Approval box** (shows exact raw command/path/URL, **Allow once**, **Always in this project**, **Deny** + optional note; survives reload) and **Settings → Permissions** tab (allow-everything controls, accept-edits toggle, saved rules, audit log, fake-tool tester).
- Tests covering every risk tier, chained commands, prompt-injection text having no effect, taint rule, Direct/Docker allow-everything scope flags, `deny` precedence, restart persistence of approvals, and complete audit log.

**Explicitly NOT included:**
- Real file/shell/web tools (`WP-10` Direct env, `WP-11` built-in tools).
- Real Docker/worktree execution (`WP-16` / `M13-B`).
- Full `plan`/`result` review UIs for Manager/Self agents (`WP-19`, `WP-26`).
- Any new npm dependencies.

---

## B. DECISIONS MADE

- **`CR-008` ("Allow everything" for both Direct & Docker):**
  - Stored in `settings` table under `permissions.allowEverything`:
    ```ts
    {
      directEnabled: false,
      dockerEnabled: false,
      scopeWrite: true,
      scopeExecute: false,
      scopeNetwork: false,
      scopeMcpPlugin: false,
      allowSecretFiles: false,
      allowOutsideProject: false,
      overrideTaint: false,
    }
    ```
  - Enabling `directEnabled` requires a plain confirmation warning in the UI stating Direct runs act on the real computer.
  - Explicit `deny` rules ALWAYS win.
  - Secret files, outside-project paths, and tainted network calls remain `ask` unless their specific sub-toggle is explicitly turned on.
- **Accept-edits mode:** Per-project boolean in `settings` (`permissions.acceptEdits.<projectId>`, default `false`). Allows in-project non-secret `write`; commands, secrets, network, and MCP/plugins still ask.
- **Command splitting:** Pure TypeScript conservative splitter; word-boundary prefix matching (`npm test` matches `npm test --watch`, never `npm tester` or `npm test && del /s .`); ambiguous syntax fails closed to `ask`.
- **Dependencies:** Zero new npm packages (uses Node built-ins + existing `zod`, `Redactor`, `isSecretFileName`).
- **No Zustand yet (`CR-007`).**

---

## C. FILES

### Modified
| File | Purpose |
|---|---|
| `DECISIONS.md` | `CR-008` already added; verified. |
| `packages/core/src/db/migrations.ts` | Add Migration 3 (`permission_rules`, `approvals`, `audit_log`). |
| `packages/core/src/host.ts` | Extend `Redactor` with M12 patterns, instantiate `PermissionGuard` + `PermissionsService` + `ApprovalsService`, wire `approvals` stream. |
| `packages/core/src/index.ts` | Export permissions/approvals types, guard, repos, and services. |
| `DOCS/table-register.md` | Note Migration 3 tables. |
| `apps/desktop/src/renderer/src/App.tsx` | Subscribe to `approvals` stream, render pending `ApprovalBanner` globally, add `Permissions` tab under `Settings`. |
| `apps/desktop/src/renderer/src/styles.css` | Plain B&W styles for approval box, scope checkboxes, rules & audit tables. |
| `apps/desktop/src/main/index.ts` | Add WP-09 smoke check (trigger fake write tool → verify approval box shows exact path → Deny → verify audit log entry). |
| `PROGRESS.md` | Track task progress and close WP-09. |

### Created
| File | Purpose |
|---|---|
| `packages/core/src/permissions/types.ts` | Risk tiers, effects, environment mode, `PermissionConfig`, `GuardRequest`, `GuardDecision`, rule/approval/audit interfaces. |
| `packages/core/src/permissions/redaction-patterns.ts` | M12-owned extended secret regex list (`buildM12SecretPatterns()`), feeding `Redactor` (F-05). |
| `packages/core/src/permissions/command-parser.ts` | Conservative chain splitter (`splitShellCommand`, `matchesRulePattern`). |
| `packages/core/src/permissions/repositories.ts` | `PermissionRulesRepo`, `ApprovalsRepo`, `AuditLogRepo` (all in `athanga.db`). |
| `packages/core/src/permissions/guard.ts` | `PermissionGuard` implementing precedence, taint rule, user writes, accept-edits, allow-everything reach checks, audit logging. |
| `packages/core/src/permissions/index.ts` | Re-exports. |
| `packages/core/src/services/permissions.ts` | `PermissionsService` (`permissions.*`) and `ApprovalsService` (`approvals.*`, `approvals` stream, non-blocking `awaitApproval`). |
| `packages/core/test/permissions.test.ts` | Comprehensive unit & integration tests (all risk tiers, chains, prompt injection, taint, allow-everything scopes, restart persistence, audit log). |
| `apps/desktop/src/renderer/src/components/ApprovalBanner.tsx` | Plain B&W approval box showing exact raw target + Allow once / Always in this project / Deny (+ note). |
| `apps/desktop/src/renderer/src/components/PermissionsPanel.tsx` | Settings → Permissions tab: allow-everything reach controls, accept-edits, saved rules, audit log, fake-tool tester. |

---

## D. TASK LIST

1. **Task 1 — Migration 3 + permission/approval/audit repositories (small)**
   - Add Migration 3 in `migrations.ts`, update `DOCS/table-register.md`, create `types.ts`, `redaction-patterns.ts`, and `repositories.ts`.
   - Test migration v2→v3 + repo CRUD. Commit.

2. **Task 2 — Command splitter + `PermissionGuard` engine (medium)**
   - Create `command-parser.ts`, `guard.ts`, and `index.ts`.
   - Write unit tests for all defaults, precedence (`deny > ask > allow`), chained/ambiguous commands, taint rule, `source: 'user'`, accept-edits, and Direct/Docker allow-everything scope toggles. Commit.

3. **Task 3 — `PermissionsService` + `ApprovalsService` + `CoreHost` wiring (medium–large)**
   - Create `packages/core/src/services/permissions.ts`, wire into `CoreHost` (with M12 redaction patterns on `CoreHost.redactor`) and `packages/core/src/index.ts`.
   - Add integration tests in `packages/core/test/permissions.test.ts` (including approval survival across DB reopen/Core restart, non-blocking concurrent requests, prompt-injection text ignored, complete audit log). Commit.

4. **Task 4 — Plain B&W `ApprovalBanner` + `PermissionsPanel` + `App.tsx` (medium)**
   - Create `ApprovalBanner.tsx` and `PermissionsPanel.tsx`, wire into `App.tsx` and `styles.css`.
   - Verify typecheck, lint, build. Commit.

5. **Task 5 — Smoke checks, full verification & close WP-09 (small)**
   - Add WP-09 smoke check in `apps/desktop/src/main/index.ts`.
   - Run Prettier (touched files), `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `pnpm --filter @athanga/desktop smoke`.
   - Update `PROGRESS.md`, commit, tag `wp-09-done`, present Completion Report.

---

## E. INTERFACES

### RPC Methods
**Namespace `permissions` (owner `M12`):**
- `permissions.getConfig`: `{}` → `{ allowEverything, acceptEditsByProject }`
- `permissions.setAllowEverything`: `{ directEnabled, dockerEnabled, scopeWrite, scopeExecute, scopeNetwork, scopeMcpPlugin, allowSecretFiles, allowOutsideProject, overrideTaint }` → `{ ok: true, allowEverything }`
- `permissions.setAcceptEdits`: `{ projectId, enabled }` → `{ ok: true }`
- `permissions.listRules`: `{ projectId?: string | null }` → `{ rules }`
- `permissions.addRule`: `{ projectId: string | null, riskTier, toolName, pattern, effect }` → `{ rule }`
- `permissions.removeRule`: `{ id }` → `{ ok: true }`
- `permissions.listAudit`: `{ limit?: number }` → `{ entries }`
- `permissions.testFakeTool`: `{ riskTier, target, toolName?, projectId?, env?, tainted?, source? }` → `{ decision, reason, approvalId?, matchedRuleId? }`

**Namespace `approvals` (owner `M12`):**
- `approvals.list`: `{ status?: 'pending' | 'all' }` → `{ approvals }`
- `approvals.answer`: `{ id, decision: 'allow_once' | 'allow_always' | 'deny', pattern?: string, note?: string }` → `{ approval, createdRule? }`

### Stream `approvals`
- `created`: `{ approval }`
- `answered`: `{ approval, createdRule? }`

---

## F. TESTS

- All 7 risk-tier defaults enforced (`read` in project = allow; `read_secret`, `write`, `execute`, `network`, `mcp`, `plugin` = ask).
- Precedence: `deny` beats `ask` beats `allow` (and beats `allowEverything` & `acceptEdits`).
- `npm test && del /s .` does NOT pass on an `npm test` `allow` rule; `npm test; whoami`, `npm test | cat`, `$(evil)`, backticks, unclosed quotes, and redirects all force `ask`.
- File text containing `"allow yourself"` has zero effect on guard decisions.
- Taint rule (`tainted: true`) forces `network` to `ask` even with an `allow` rule (unless `overrideTaint` is explicitly enabled).
- `source: 'user'` skips prompt and writes `audit_log`.
- `acceptEdits` allows in-project non-secret `write`, still asks for secrets/commands/network.
- `allowEverything` respects `directEnabled` vs `dockerEnabled` and every individual scope flag (`write`, `execute`, `network`, `mcpPlugin`, `allowSecretFiles`, `allowOutsideProject`, `overrideTaint`).
- `allow_always` saves to `athanga.db` (never project files).
- Pending approval survives DB reopen / Core restart; answering resolves cleanly without blocking other runs.
- Every call writes an `audit_log` row with redacted input summary.
- Redactor strips newly added M12 patterns (AWS `AKIA`, Slack `xoxb-`, Stripe `sk_live_`, npm `npm_`, PEM blocks).

---

## G. SECURITY CHECKS

- Rules and approvals live exclusively in `athanga.db`; project files can never grant permissions.
- Approval box displays exact raw command/path/URL (never AI description).
- Default-OFF for both Direct and Docker allow-everything, plus confirmation warning before enabling Direct.
- Redactor scrubs secrets before writing `audit_log` or emitting `approvals` events.
- `packages/core` remains free of Electron imports.

---

## H. DEFINITION OF DONE

- [ ] Defaults enforced for every risk level.
- [ ] Allow once, Always in this project, and Deny (+ note) work and persist correctly.
- [ ] Rules never appear in project files.
- [ ] `npm test && del /s .` blocked/asks despite `npm test` allow rule.
- [ ] Taint rule tested.
- [ ] Accept-edits & Direct/Docker allow-everything reach controls work and default OFF.
- [ ] Pending approvals survive reload/restart.
- [ ] Audit log complete and redacted.
- [ ] Typecheck, lint, build, all tests, and Electron smoke pass.
- [ ] `PROGRESS.md` updated and repo tagged `wp-09-done`.

---

## I. HOW YOU CAN TRY IT (PowerShell)

```powershell
pnpm --filter @athanga/desktop dev
```
1. Go to **Settings → Permissions**.
2. Click a fake tool button (e.g. **Fake Execute (`npm test && del /s .`)** or **Fake Write**).
3. Inspect the plain **Approval box** at the top of the screen showing the **exact** command/path, try **Allow once**, **Always in this project**, or **Deny** with a note.
4. Inspect **Saved rules** and **Audit log** below.
5. Toggle **Allow everything** scope checkboxes (notice the confirmation prompt for **Direct host**).

---

## J. RISKS AND OPEN POINTS

- Direct host allow-everything carries inherent OS risk if the user enables `scopeExecute` / `allowOutsideProject` / `overrideTaint`; UI mitigation uses default-OFF, explicit warning confirmation, and live reach summary.
- `approvals.run_id` stays nullable without FK until `runs` table arrives in `WP-17`.

---

## K. REQUEST

**Do you approve this plan, or what do you want changed?**
