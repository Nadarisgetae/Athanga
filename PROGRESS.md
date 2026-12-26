# PROGRESS

Last updated: 2026-12-26
Repository state: clean (WP-02 Task 3 done)

## Current position
Current WP: WP-02 · M2 Core daemon (with control channel)
Stage: BUILD
Current task: 4 — Build `Router`, `Service`, `ControlChannel`, `SystemService`, and `CoreHost`
Next step for the AI: Implement core RPC orchestration, control channel client, and unit tests.
Waiting for the user: nothing

## Work packages
| WP | Module | Status | Tag | Date | Notes |
|---|---|---|---|---|---|
| WP-00 | Foundations (M0 + M27-A) | DONE | `wp-00-done` | 2026-12-25 | 28/28 tests pass; merged to `main` and pushed to GitHub. |
| WP-01 | M1 Platform shell | DONE | `wp-01-done` | 2026-12-26 | 40/40 unit tests, smoke PASS, fuses verified; merged to `main`. |
| WP-02 | M2 Core daemon | IN PROGRESS | — | 2026-12-26 | Branch `wp-02-core-daemon`; CR-005 adopted. |
| WP-31 | M24 Licensing | REMOVED | — | 2026-12-25 | Removed per CR-004 (no paywalls / no free trial) |

## Issues
| # | Severity | WP | Summary | Status | Decision |
|---|---|---|---|---|---|
| 1 | MINOR | WP-00 | Local Node is `v25.1.0` (non-LTS); Active LTS is Node 26 | OPEN | `.nvmrc` & CI use Node 26; upgrade locally recommended before WP-03 |
| 2 | MINOR | WP-00 | `typescript@7` breaks `typescript-eslint` peer range | RESOLVED | Pin `typescript` `6.0.x` released <= 2026-12-11 |
| 3 | MINOR | WP-00 | Master Plan table typos (`WP-10` uses DB, `WP-30` lists WP-21 instead of WP-23) | OPEN | Tracked; confirm at those WPs |
| 4 | MINOR | WP-01 | `pnpm audit`: 25 advisories (21 high, 4 moderate) in dev-only `electron-builder` deps (`tar`, `minimatch`, `semver`); 0 runtime deps | OPEN | Recheck patched `electron-builder` at `WP-33`; do not blindly force major bumps |

## Decisions log (short; details in DECISIONS.md)
- CR-001: Product name is `Athanga`.
- CR-002: Keep 3 retries on each failure type (including daily limit) before switching.
- CR-003: AI-written chat titles enabled.
- CR-004: No paywalls, no free trial, no in-app licensing (`M24`/`WP-31` removed).

## How to resume
1) Read `DOCS/ATHANG_MASTER_PLAN.md`, `SKILLS FOR CODING/ANDREJ`, and this file.
2) Run `git status` and `git log --oneline -20`.
3) Continue at "Next step for the AI".
