# PROGRESS

Last updated: 2026-12-25
Repository state: clean (WP-00 DONE, all 28 tests passing, tagged `wp-00-done`)

## Current position
Current WP: WP-01 · M1 Platform shell (not started yet)
Stage: WAITING TO START (WP-00 closed)
Current task: none
Next step for the AI: Wait for user permission to begin Stage 1 (EXPLAIN) for WP-01 (and whether to merge/push WP-00 to GitHub).
Waiting for the user: permission to merge/push WP-00 and begin explaining WP-01

## Work packages
| WP | Module | Status | Tag | Date | Notes |
|---|---|---|---|---|---|
| WP-00 | Foundations (M0 + M27-A) | DONE | `wp-00-done` | 2026-12-25 | 28/28 tests pass; `typecheck`, `lint`, `format:check`, `build`, `audit` clean. GitHub Actions CI file added (not yet pushed). |
| WP-31 | M24 Licensing | REMOVED | — | 2026-12-25 | Removed per CR-004 (no paywalls / no free trial) |

## Issues
| # | Severity | WP | Summary | Status | Decision |
|---|---|---|---|---|---|
| 1 | MINOR | WP-00 | Local Node is `v25.1.0` (non-LTS); Active LTS is Node 26 | OPEN | `.nvmrc` & CI use Node 26; upgrade locally recommended before WP-03 |
| 2 | MINOR | WP-00 | `typescript@7` breaks `typescript-eslint` peer range | RESOLVED | Pin `typescript` `6.0.x` released <= 2026-12-11 |
| 3 | MINOR | WP-00 | Master Plan table typos (`WP-10` uses DB, `WP-30` lists WP-21 instead of WP-23) | OPEN | Tracked; confirm at those WPs |

## Decisions log (short; details in DECISIONS.md)
- CR-001: Product name is `Athanga`.
- CR-002: Keep 3 retries on each failure type (including daily limit) before switching.
- CR-003: AI-written chat titles enabled.
- CR-004: No paywalls, no free trial, no in-app licensing (`M24`/`WP-31` removed).

## How to resume
1) Read `DOCS/ATHANG_MASTER_PLAN.md`, `SKILLS FOR CODING/ANDREJ`, and this file.
2) Run `git status` and `git log --oneline -20`.
3) Continue at "Next step for the AI".
