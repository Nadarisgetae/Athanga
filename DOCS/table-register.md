# Athanga Database Table Register

Single file: `athanga.db` in `%APPDATA%\Athanga\` (opened only by Core).
Forward-only numbered migrations run inside a transaction after an atomic `VACUUM INTO` backup (keep last 3).
`WAL`, `foreign_keys = ON`, and `secure_delete = ON` are enabled on every open.

| Table | Owner | Written by | Created in |
|---|---|---|---|
| `schema_migrations` | M3 | Migration runner | WP-03 |
| `settings` | M3 | `settings.set` | WP-03 |
| `projects` (`trust`: `untrusted`/`trusted`) | M3 | M22 | WP-03 |
| `threads` | M3 | M20 / `threads.*` | WP-03 |
| `messages` (`parts_json`, `status`) | M3 | M20 chat service only | WP-03 |
| `providers` | M5 | M5 | WP-03 |
| `provider_keys` (metadata only, **no secrets**) | M4 | M4 | WP-03 |
| `usage` (`key_id`, `attempt`, `outcome`, `latency_ms`) | M5 | M5 | WP-03 |
| `summaries` (`thread_id`-scoped; `run_id` deferred to WP-17) | M6 | M6 | WP-07 |
| `permission_rules`, `audit_log`, `approvals` (`kind`: `permission`/`plan`/`result`) | M12 | M12, M17, M18 | WP-09 |
| `scope_rules` | M11 | M11 | WP-12 |
| `mcp_servers` | M9 | M9 | WP-13 |
| `plugin_installs` | M10 | M10 | WP-14 |
| `runs`, `run_events`, `checkpoints` | M15 | M15 | WP-17 |
| `tasks` | M18 | M17, M18 | WP-19 |
| `board_entries` | M17 | M17 | WP-26 |

**Delete thread cleanup (`DELETE_THREAD_CLEANUP`):** permanently removes `messages` (`ON DELETE CASCADE`), `summaries` (`ON DELETE CASCADE`), and attachment files strictly inside `<dataDir>/attachments/`. Does **not** remove `runs`.
