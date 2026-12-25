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

## Technology checks
*(Populated in WP-00 Task 2 after live npm registry verification of exact versions, publish dates <= 2026-12-11, licenses, and `pnpm audit`.)*

## Suggestions parked for later
- Consider upgrading local Node.js from `v25.1.0` to **Node 26 LTS** before `WP-03` (`better-sqlite3`) and `WP-21` (`node-pty`).
- Consider adding Turborepo only if multi-package build/test times become noticeably slow.
- `DOCS/ATHANG_MASTER_PLAN.md` still reflects pre-decision wording for CR-001..CR-004; sync it when convenient if desired.
