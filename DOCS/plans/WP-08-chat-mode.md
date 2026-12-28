# IMPLEMENTATION PLAN: WP-08 · M20-A Chat mode (text) — Milestone 1

Status: **Awaiting Gate 2 approval**
Branch: `wp-08-chat-mode` (to be created from `main` at `9e2f9a0`)
Date: 2026-12-28

---

## A. GOAL AND SCOPE

**Goal:** Deliver the first usable Athanga screen (**Milestone 1**): a plain black-and-white **Chat** view wired end-to-end through `ChatService` (`M20`), `ContextEngine` (`M6-A`), `ModelGateway` (`M5`), `VaultStore` (`M4`), and SQLite persistence (`M3`).

**Included:**
- `ChatService` (`chat.*` namespace, owner `M20`) with `chat.send`, `chat.stop`, `chat.regenerate`, `chat.editAndResend`.
- Streaming over `thread:<id>` with `TextBatcher` (50 ms), periodic SQLite partial saves (~1 s), clearing partial text on `reset` (F-13), plain status events (`retry`, `switched`, `reset`), and final status persistence (`done` / `cancelled` / `failed`).
- One-time AI-written chat titles after a new chat's first reply (`CR-003`), with immediate 40-char fallback before generation and silent fallback if title generation fails.
- Attachments: UTF-8 text files (`.txt`, `.md`, `.ts`, `.js`, `.json`, `.py`, `.css`, `.html`, `.yml`, `.yaml`, `.csv`, `.log`, size-capped 200 KB each, max 5) and images (`.png`, `.jpg`, `.jpeg`, `.webp`, size-capped 4 MB each; saved under `<dataDir>/attachments/` and allowed only when a vision-capable model is available/selected).
- Safe Markdown renderer (`react-markdown@10.1.0` + `remark-gfm@4.0.1`): no raw HTML execution, remote images blocked (plain placeholder), code blocks with **Copy**, external `https://` links only after confirmation showing the full URL.
- Plain B&W UI opening on **Chat** by default, with a **Settings** switch preserving `Keys & providers`, `Models`, and `System test`.
- Thread list: new, rename, search, permanent delete with confirmation.
- Model picker: **Auto** or explicit first-priority model (M5 fallbacks still apply).
- Decoupled `<Composer>` input state so typing stays smooth while long replies stream.
- Reload loads saved messages from SQLite (not replayed streaming tokens, F-34).
- Automated tests (including `fake-provider` streaming, stop during reply & retry, failover, reload, delete, XSS/raw HTML, remote image block) + updated Electron smoke checks.

**Explicitly NOT included:**
- Per-chat agent tools & approvals (arrives after M8–M12 in WP-20 / M20-B).
- Licensing stub (Master Plan task #10 removed per `CR-004`).
- Project file picker / `@file` mentions in chat (WP-22 / WP-23).
- Visual polish / animations / themes (plain B&W v1 rule §3.3).

---

## B. DECISIONS MADE

- **Chat titles (`CR-003` + Gate 1 #1):** Set immediate fallback title from first 40 characters on the first message when title is `'New chat'`. After the first assistant reply finishes, make one best-effort `task: 'fast'` title call (`<= 60` chars, cleaned of quotes/newlines) and publish `{ type: 'title', title }` on `thread:<id>`. On any error/rate limit, silently keep the 40-char fallback.
- **Attachments (Gate 1 #2):** Plain text files (UTF-8, max 200 KB) and images (PNG/JPEG/WEBP, max 4 MB stored inside `<dataDir>/attachments/`). Images require a vision-capable model (`model.vision === true`); otherwise return a clear plain error message.
- **Default screen (Gate 1 #3):** App opens on **Chat** by default. Sidebar links to **Settings** (`Keys & providers` | `Models` | `System test`). When no API keys exist yet, Chat displays a short 3-step notice linking to **Settings**.
- **Dependencies added (exact pinned, verified §2.8):**
  - `react-markdown@10.1.0` (MIT, released 2025-03-07, React 19 compatible, renders native React AST — no `dangerouslySetInnerHTML`, no raw HTML by default).
  - `remark-gfm@4.0.1` (MIT, released 2025-02-10, GFM tables/strikethrough/task lists).
  - Recorded in `DECISIONS.md`.
- **No Zustand yet (`CR-007`):** Standard React state/hooks remain sufficient; Composer state is isolated in its own component so streaming never lags typing.
- **Note on `react-markdown` v10:** No `className` prop on `<ReactMarkdown>`; wrap in `<div className="markdown">`.

---

## C. FILES

### Modified
| File | Purpose |
|---|---|
| `DECISIONS.md` | Record §2.8 technology check for `react-markdown@10.1.0` and `remark-gfm@4.0.1`. |
| `apps/desktop/package.json` | Add exact-pinned `react-markdown` and `remark-gfm`. |
| `packages/core/src/db/repositories.ts` | Add `MessagesRepo.getById()` and `MessagesRepo.deleteFrom()` (transactionally deletes target + subsequent messages and invalidates summaries if covered). |
| `packages/core/src/host.ts` | Register `ChatService` (`M20`), pass `attachmentsDir`, abort active chats on shutdown. |
| `packages/core/src/index.ts` | Export `ChatService` and related RPC method definitions. |
| `apps/desktop/src/renderer/src/rpc-client.ts` | Add `subscribeFresh(stream)` (subscribes without `afterSeq` per F-34). |
| `apps/desktop/src/renderer/src/App.tsx` | Top-level `Chat` (default) vs `Settings` shell reusing `KeysPanel`, `ModelsPanel`, and `System test`. |
| `apps/desktop/src/renderer/src/styles.css` | Plain B&W layout styles for Chat sidebar, messages, status line, markdown, code copy button, composer. |
| `apps/desktop/src/main/index.ts` | Update `runSmokeChecks()` to navigate into `Settings` for existing checks and add WP-08 checks (default Chat view, raw HTML safety, remote image block). |
| `PROGRESS.md` | Track task progress and close WP-08. |

### Created
| File | Purpose |
|---|---|
| `packages/core/src/services/chat.ts` | `ChatService` (`chat.send`, `chat.stop`, `chat.regenerate`, `chat.editAndResend`), attachment saving/validation, `TextBatcher`, 1 s SQLite partial save, F-13 `reset` clear, `CR-003` AI title. |
| `packages/core/test/chat.test.ts` | Integration tests against `fake-provider` (streaming, stop during reply, stop during retry wait, failover + reset/switched, regenerate, editAndResend, vision check, AI title + fallback, reload state, thread delete). |
| `apps/desktop/src/renderer/src/components/SafeMarkdown.tsx` | Safe Markdown renderer (`react-markdown` + `remark-gfm`), blocks remote images, confirms `https://` links, code blocks with Copy button. |
| `apps/desktop/src/renderer/src/components/ChatPanel.tsx` | Full Chat screen (thread list + search, rename/delete, model picker, messages, status line, regenerate, edit & resend, isolated Composer + Attach). |
| `apps/desktop/test/safe-markdown.test.ts` | Unit tests verifying raw HTML is not executed, `javascript:` links blocked, remote `<img>` URLs blocked, and code Copy helper works. |

---

## D. TASK LIST

1. **Task 1 — Install `react-markdown` + `remark-gfm` & update `DECISIONS.md` (small)**
   - Install exact-pinned `react-markdown@10.1.0` and `remark-gfm@4.0.1` in `apps/desktop` (`BypassSandbox: true` per Windows pnpm rule).
   - Record technology check in `DECISIONS.md`.
   - Verify build & typecheck. Commit.

2. **Task 2 — `MessagesRepo` helpers + `ChatService` (`M20`) + `CoreHost` wiring (large)**
   - Add `getById()` and `deleteFrom()` to `MessagesRepo`.
   - Implement `packages/core/src/services/chat.ts` (`chat.send`, `chat.stop`, `chat.regenerate`, `chat.editAndResend`, attachment handling, `TextBatcher`, 1 s partial save, `reset` clear, `CR-003` AI title with 40-char fallback).
   - Wire into `CoreHost` and `packages/core/src/index.ts`.
   - Write & run `packages/core/test/chat.test.ts` against `fake-provider`. Commit.

3. **Task 3 — `SafeMarkdown` component + unit tests (small)**
   - Create `apps/desktop/src/renderer/src/components/SafeMarkdown.tsx`.
   - Create `apps/desktop/test/safe-markdown.test.ts` (verify raw HTML escaped/not executed, remote images blocked, `javascript:` links blocked, `https://` links require confirmation).
   - Verify typecheck, lint, test. Commit.

4. **Task 4 — `ChatPanel` + `App.tsx` shell + `styles.css` + `rpc-client.ts` (large)**
   - Add `subscribeFresh()` in `rpc-client.ts`.
   - Create `ChatPanel.tsx` (thread list, search, new/rename/delete, model picker, streaming view, status lines, regenerate, edit & resend, isolated `<Composer>` with attachments & Send/Stop).
   - Update `App.tsx` (default `Chat` view + `Settings` view) and `styles.css`.
   - Verify typecheck, lint, build. Commit.

5. **Task 5 — Electron smoke check update, full verification & close WP-08 (medium)**
   - Update `apps/desktop/src/main/index.ts` smoke checks for `Chat` default screen + `Settings` tab navigation + safe Markdown checks.
   - Run Prettier (touched files), `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `pnpm --filter @athanga/desktop smoke`.
   - Update `PROGRESS.md`, commit, tag `wp-08-done`, present Completion Report with real-key Milestone 1 try-it steps.

---

## E. INTERFACES

### RPC Methods (namespace `chat`, owner `M20`)
- `chat.send`: `{ threadId, text, attachments?: AttachmentInput[], model?: string }` → `{ requestId, userMessageId, assistantMessageId }`
- `chat.stop`: `{ threadId }` → `{ stopped: boolean }`
- `chat.regenerate`: `{ threadId, model?: string }` → `{ requestId, assistantMessageId }`
- `chat.editAndResend`: `{ threadId, messageId, text, model?: string }` → `{ requestId, userMessageId, assistantMessageId }`

### Attachment Input
```ts
z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('text'),
    name: z.string().min(1).max(200),
    content: z.string().max(200_000),
  }),
  z.strictObject({
    kind: z.literal('image'),
    name: z.string().min(1).max(200),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    dataBase64: z.string().min(1).max(6_000_000), // ~4 MB binary
  }),
])
```

### Events on stream `thread:<id>`
- `start`: `{ messageId, provider, model }`
- `text`: `{ messageId, delta }` (batched via `TextBatcher`, 50 ms)
- `reasoning`: `{ messageId, delta }`
- `retry`: `{ messageId, attempt, max, reason }`
- `reset`: `{ messageId }`
- `switched`: `{ messageId, from, to }`
- `title`: `{ title }`
- `done`: `{ messageId, model }`
- `error`: `{ messageId, code, message }`

---

## F. TESTS

| Test | File | Covers |
|---|---|---|
| Send & stream reply against `fake-provider`, saved to SQLite | `packages/core/test/chat.test.ts` | Streaming + persistence |
| Stop during active reply | `packages/core/test/chat.test.ts` | Abort during stream |
| Stop during retry wait | `packages/core/test/chat.test.ts` | Abort during backoff |
| Provider failure emits `retry`, `reset`, `switched`, clears partial text | `packages/core/test/chat.test.ts` | F-13 failover |
| `regenerate` & `editAndResend` replace trailing messages & clear stale summary | `packages/core/test/chat.test.ts` | Edit/regenerate |
| Image attachment rejected without vision model; accepted with vision | `packages/core/test/chat.test.ts` | Gate 1 #2 |
| AI title generated once on new chat; falls back to 40 chars on error | `packages/core/test/chat.test.ts` | `CR-003` + F-33 |
| Very long chat (100+ msgs) replies on small model via `ContextEngine` | `packages/core/test/chat.test.ts` | DoD |
| Thread delete removes messages, summary, and attachment file | `packages/core/test/chat.test.ts` | F-36 |
| Raw HTML not executed, remote images blocked, `javascript:` links blocked | `apps/desktop/test/safe-markdown.test.ts` | Safety rules |
| Electron smoke: default Chat screen, Settings checks, reload shows saved text | `apps/desktop/src/main/index.ts` | E2E + F-34 |

---

## G. SECURITY CHECKS

- **Rule 1 / XSS:** `react-markdown` without `rehype-raw` renders raw HTML as escaped text. Custom `img` blocks all remote URLs (prevents tracking/data exfiltration). Custom `a` allows `https://` only and confirms with the full URL before calling `openExternal`.
- **Rule 2 / boundary:** Renderer never writes messages directly (`messages.list` remains read-only); image attachments are passed as validated base64 to Core and written only inside `<dataDir>/attachments/` with UUID filenames (no user path traversal).
- **Rule 3 / secrets:** `Redactor` guards error messages; API keys never appear in chat messages or logs.
- **Rule 11:** Third-party provider/model names and streamed text displayed safely.

---

## H. DEFINITION OF DONE

- [ ] Chats remain after restart.
- [ ] Stop works during a reply and during a retry wait.
- [ ] A provider failure switches models and keeps the chat usable (clearing partial text on `reset`).
- [ ] A very long chat still replies.
- [ ] Raw HTML in a reply is not executed; remote images are not loaded; links confirm before opening.
- [ ] Typing stays smooth while a long reply streams (isolated Composer + 50 ms batching).
- [ ] Reload shows saved messages from SQLite (not replayed tokens).
- [ ] Typecheck, lint, build, all tests, and Electron smoke pass.
- [ ] `PROGRESS.md` updated and repo tagged `wp-08-done`.
- [ ] Milestone 1 try-it guide provided so user can test with a real provider key.

---

## I. HOW YOU CAN TRY IT (PowerShell)

```powershell
pnpm --filter @athanga/desktop dev
```
1. Open **Settings → Keys & providers**, add a real key (e.g. Groq or OpenRouter), and click **Test**.
2. Switch to **Chat**, send a message asking for a code snippet and a table, test the **Copy** button.
3. Click **Stop** during a reply.
4. Set a wrong key as first priority (or turn off internet briefly) and send a message to watch the plain `retry` and `switched` status lines.
5. Reload/restart the app and verify the chat stays saved.

---

## J. RISKS AND OPEN POINTS

- **Milestone 1 manual check:** Automated tests verify everything with `fake-provider`; the final DoD item ("Milestone 1 demo with a real provider key") will be run by you after WP-08 closes.
- **Attachment size in IPC:** Images up to 4 MB base64 (~5.3 MB string) travel once over `MessagePort` during `chat.send` and are stored on disk immediately. Acceptable for v1; streaming uploads can wait if ever needed.

---

## K. REQUEST

**Do you approve this plan, or what do you want changed?**
