import type { EventMessage, ModelCatalogEntry } from '@athanga/shared';
import { memo, useEffect, useRef, useState } from 'react';
import type { RendererRpcClient } from '../rpc-client.js';
import { SafeMarkdown } from './SafeMarkdown.js';

export interface ChatThreadItem {
  id: string;
  title: string;
  mode: string;
  updatedAt?: string | undefined;
}

export type ChatMessagePart =
  | { type: 'text'; text: string }
  | { type: 'image'; path: string; mimeType: string }
  | { type: 'toolCall'; id: string; name: string; input: unknown }
  | { type: 'toolResult'; id: string; content: string; untrusted: boolean };

export interface ChatMessageRecord {
  id: string;
  threadId: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  parts: ChatMessagePart[];
  model: string | null;
  status: 'streaming' | 'done' | 'cancelled' | 'failed';
  createdAt: string;
  updatedAt: string;
}

export type DraftAttachment =
  | { kind: 'text'; name: string; content: string }
  | {
      kind: 'image';
      name: string;
      mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
      dataBase64: string;
    };

const MAX_ATTACHMENTS = 5;
const MAX_TEXT_CHARS = 200_000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

interface SlashCommandItem {
  trigger: string;
  namespacedTrigger: string;
  pluginId: string;
  pluginName: string;
  name: string;
  description: string;
  hasShellSyntax: boolean;
  shadowedByBuiltin: boolean;
  ambiguousWith: string[];
}

const BUILTIN_SLASH_COMMANDS: ReadonlyArray<{ trigger: string; description: string }> = [
  { trigger: '/help', description: 'Show available commands' },
  { trigger: '/new', description: 'Start a new chat thread' },
  { trigger: '/clear', description: 'Clear current view' },
  { trigger: '/model', description: 'Switch chat model' },
  { trigger: '/status', description: 'Show connection status' },
  { trigger: '/plugin', description: 'Plugin management (see Settings → Extensions in WP-15)' },
  { trigger: '/settings', description: 'Open Settings' },
];

interface ComposerProps {
  client: RendererRpcClient | null;
  disabled: boolean;
  isGenerating: boolean;
  onSend: (text: string, attachments: DraftAttachment[]) => Promise<void>;
  onStop: () => void;
  onNotice: (msg: string | null) => void;
}

/**
 * Isolated composer component so typing stays responsive while long replies stream.
 */
const ChatComposer = memo(function ChatComposer({
  client,
  disabled,
  isGenerating,
  onSend,
  onStop,
  onNotice,
}: ComposerProps) {
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [pluginCommands, setPluginCommands] = useState<SlashCommandItem[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const slashOpen = draft.startsWith('/') && !draft.includes(' ') && !draft.includes('\n');

  useEffect(() => {
    if (!slashOpen || !client) return;
    let active = true;
    void client
      .request<{ commands: SlashCommandItem[] }>('plugins.commands', {})
      .then((res) => {
        if (active) setPluginCommands(res.result.commands);
      })
      .catch(() => {
        if (active) setPluginCommands([]);
      });
    return () => {
      active = false;
    };
  }, [slashOpen, client]);

  const matchingBuiltins = slashOpen
    ? BUILTIN_SLASH_COMMANDS.filter((c) => c.trigger.startsWith(draft.toLowerCase()))
    : [];
  const matchingPlugins = slashOpen
    ? pluginCommands.filter(
        (c) =>
          c.trigger.toLowerCase().startsWith(draft.toLowerCase()) ||
          c.namespacedTrigger.toLowerCase().startsWith(draft.toLowerCase()),
      )
    : [];

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const next: DraftAttachment[] = [...attachments];
    for (const file of Array.from(fileList)) {
      if (next.length >= MAX_ATTACHMENTS) {
        onNotice(`Maximum ${MAX_ATTACHMENTS} attachments per message.`);
        break;
      }
      if (ALLOWED_IMAGE_TYPES.has(file.type)) {
        if (file.size > MAX_IMAGE_BYTES) {
          onNotice(`Image "${file.name}" exceeds the 4 MB limit.`);
          continue;
        }
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ''));
          reader.onerror = () => reject(new Error('Failed to read image'));
          reader.readAsDataURL(file);
        });
        next.push({
          kind: 'image',
          name: file.name,
          mimeType: file.type as 'image/png' | 'image/jpeg' | 'image/webp',
          dataBase64: dataUrl,
        });
      } else {
        const text = await file.text();
        if (text.length > MAX_TEXT_CHARS) {
          onNotice(`Text file "${file.name}" exceeds ${MAX_TEXT_CHARS} characters.`);
          continue;
        }
        next.push({ kind: 'text', name: file.name, content: text });
      }
    }
    setAttachments(next);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const submit = async () => {
    if (isGenerating || disabled) return;
    if (draft.trim().length === 0 && attachments.length === 0) return;
    let textToSend = draft;
    const attsToSend = attachments;
    if (client && textToSend.startsWith('/')) {
      const sp = textToSend.indexOf(' ');
      const trigger = sp === -1 ? textToSend.trim() : textToSend.slice(0, sp).trim();
      const argsText = sp === -1 ? '' : textToSend.slice(sp + 1);
      const isBuiltin = BUILTIN_SLASH_COMMANDS.some((b) => b.trigger === trigger.toLowerCase());
      const looksLikePath = /^\/[^/\s]+\//.test(trigger);
      if (!isBuiltin && !looksLikePath) {
        try {
          const expanded = await client.request<{
            text: string;
            warnings: string[];
          }>('plugins.expandCommand', { trigger, argsText });
          textToSend = expanded.result.text;
          if (expanded.result.warnings.length > 0) {
            onNotice(expanded.result.warnings.join(' '));
          }
        } catch (err) {
          onNotice(formatErr(err));
          return;
        }
      }
    }
    const restoreText = draft;
    setDraft('');
    setAttachments([]);
    try {
      await onSend(textToSend, attsToSend);
    } catch {
      // Restore draft if send fails validation (e.g. missing vision model).
      setDraft(restoreText);
      setAttachments(attsToSend);
    }
  };

  return (
    <div className="chat-composer">
      {slashOpen && (matchingBuiltins.length > 0 || matchingPlugins.length > 0) && (
        <div
          role="listbox"
          aria-label="Slash commands"
          style={{
            border: '1px solid #000',
            background: '#fff',
            marginBottom: '6px',
            maxHeight: '180px',
            overflowY: 'auto',
          }}
        >
          {matchingBuiltins.map((c) => (
            <button
              key={c.trigger}
              type="button"
              role="option"
              style={{
                display: 'block',
                width: '100%',
                textAlign: 'left',
                border: 'none',
                borderBottom: '1px solid #ddd',
                background: '#fff',
                padding: '4px 8px',
                cursor: 'pointer',
              }}
              onClick={() => setDraft(`${c.trigger} `)}
            >
              <strong>{c.trigger}</strong> — {c.description}
            </button>
          ))}
          {matchingPlugins.map((c) => (
            <button
              key={c.namespacedTrigger}
              type="button"
              role="option"
              style={{
                display: 'block',
                width: '100%',
                textAlign: 'left',
                border: 'none',
                borderBottom: '1px solid #ddd',
                background: '#fff',
                padding: '4px 8px',
                cursor: 'pointer',
              }}
              onClick={() => setDraft(`${c.trigger} `)}
            >
              <strong>{c.trigger}</strong> — {c.description}
              {c.shadowedByBuiltin ? ' (built-in wins short name)' : ''}
              {c.hasShellSyntax ? ' [shell syntax not executed]' : ''}
            </button>
          ))}
        </div>
      )}
      {attachments.length > 0 && (
        <div className="attachment-list">
          {attachments.map((att, idx) => (
            <span key={`${att.name}-${idx}`} className="attachment-chip">
              {att.kind === 'image' ? 'Image' : 'File'}: {att.name}{' '}
              <button
                type="button"
                className="link-button"
                onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
              >
                remove
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="composer-row">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          accept=".txt,.md,.ts,.tsx,.js,.jsx,.json,.py,.css,.html,.yml,.yaml,.csv,.log,.png,.jpg,.jpeg,.webp"
          onChange={(e) => void handleFiles(e.target.files)}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={disabled || isGenerating}
        >
          Attach
        </button>
        <textarea
          className="composer-input"
          rows={2}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void submit();
            }
          }}
          placeholder="Message Athanga (Enter to send, Shift+Enter for newline)"
          aria-label="Chat message"
          disabled={disabled}
        />
        {isGenerating ? (
          <button type="button" onClick={onStop}>
            Stop
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void submit()}
            disabled={disabled || (draft.trim().length === 0 && attachments.length === 0)}
          >
            Send
          </button>
        )}
      </div>
    </div>
  );
});

export interface ChatPanelProps {
  client: RendererRpcClient | null;
  portReady: boolean;
  threads: ChatThreadItem[];
  catalog: ModelCatalogEntry[];
  hasKeys: boolean;
  latestThreadEvent: EventMessage | null;
  onRefreshThreads: () => Promise<void>;
  onNotice: (msg: string | null) => void;
  onGoToSettings: () => void;
}

function getMessageText(msg: ChatMessageRecord): string {
  return msg.parts
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

export function ChatPanel({
  client,
  portReady,
  threads,
  catalog,
  hasKeys,
  latestThreadEvent,
  onRefreshThreads,
  onNotice,
  onGoToSettings,
}: ChatPanelProps) {
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedModel, setSelectedModel] = useState(''); // '' = Auto
  const [messages, setMessages] = useState<ChatMessageRecord[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [statusLine, setStatusLine] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const chatModels = catalog.filter((m) => m.purposes.includes('chat'));

  // Select the most recent thread when threads load for the first time.
  useEffect(() => {
    if (!selectedThreadId && threads.length > 0 && threads[0]) {
      setSelectedThreadId(threads[0].id);
    } else if (selectedThreadId && !threads.some((t) => t.id === selectedThreadId)) {
      setSelectedThreadId(threads[0]?.id ?? null);
    }
  }, [selectedThreadId, threads]);

  // Load saved messages from SQLite & subscribe fresh for live deltas (F-34).
  useEffect(() => {
    if (!client || !portReady || !selectedThreadId) {
      setMessages([]);
      setStatusLine(null);
      setIsGenerating(false);
      return;
    }

    let cancelled = false;
    setStatusLine(null);
    setEditingId(null);

    void (async () => {
      try {
        const res = await client.request<{ messages: ChatMessageRecord[] }>('messages.list', {
          threadId: selectedThreadId,
        });
        if (cancelled) return;
        setMessages(res.result.messages);
        setIsGenerating(res.result.messages.some((m) => m.status === 'streaming'));
        await client.subscribeFresh(`thread:${selectedThreadId}`);
      } catch (err) {
        if (!cancelled) {
          onNotice(`Could not load chat: ${formatErr(err)}`);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [client, portReady, selectedThreadId, onNotice]);

  // Apply live thread events from Core.
  useEffect(() => {
    if (!latestThreadEvent || !selectedThreadId) return;
    if (latestThreadEvent.stream !== `thread:${selectedThreadId}`) return;
    const data = (latestThreadEvent.data ?? {}) as Record<string, unknown>;
    const messageId = typeof data['messageId'] === 'string' ? data['messageId'] : null;

    switch (latestThreadEvent.type) {
      case 'start': {
        const label = `${String(data['provider'] ?? '')}/${String(data['model'] ?? '')}`;
        setIsGenerating(true);
        setStatusLine(`Streaming from ${label}`);
        if (messageId) {
          setMessages((prev) =>
            prev.map((m) => (m.id === messageId ? { ...m, model: label, status: 'streaming' } : m)),
          );
        }
        break;
      }
      case 'text': {
        const delta = String(data['delta'] ?? '');
        if (messageId && delta.length > 0) {
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== messageId) return m;
              const existing = getMessageText(m);
              return { ...m, parts: [{ type: 'text', text: existing + delta }] };
            }),
          );
        }
        break;
      }
      case 'retry': {
        const attempt = Number(data['attempt'] ?? 1);
        const max = Number(data['max'] ?? 3);
        const reason = String(data['reason'] ?? '');
        setStatusLine(`retry ${attempt} of ${max} (${reason})`);
        break;
      }
      case 'reset': {
        setStatusLine('Retrying — cleared partial reply');
        if (messageId) {
          setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, parts: [] } : m)));
        }
        break;
      }
      case 'switched': {
        const from = String(data['from'] ?? '');
        const to = String(data['to'] ?? '');
        setStatusLine(`Switched from ${from} to ${to}`);
        break;
      }
      case 'done': {
        setIsGenerating(false);
        setStatusLine(null);
        if (messageId) {
          setMessages((prev) =>
            prev.map((m) => (m.id === messageId ? { ...m, status: 'done' } : m)),
          );
        }
        break;
      }
      case 'error': {
        const code = String(data['code'] ?? 'ERROR');
        const msg = String(data['message'] ?? 'Request failed');
        setIsGenerating(false);
        setStatusLine(code === 'CANCELLED' ? 'Stopped.' : `Error (${code}): ${msg}`);
        if (messageId) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId
                ? { ...m, status: code === 'CANCELLED' ? 'cancelled' : 'failed' }
                : m,
            ),
          );
        }
        break;
      }
      case 'title': {
        void onRefreshThreads();
        break;
      }
    }
  }, [latestThreadEvent, selectedThreadId, onRefreshThreads]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [messages.length]);

  const handleNewChat = async (): Promise<string | null> => {
    if (!client) return null;
    try {
      const res = await client.request<ChatThreadItem>('threads.create', { title: 'New chat' });
      await onRefreshThreads();
      setSelectedThreadId(res.result.id);
      setMessages([]);
      setStatusLine(null);
      return res.result.id;
    } catch (err) {
      onNotice(`Could not create chat: ${formatErr(err)}`);
      return null;
    }
  };

  const handleRenameThread = async (thread: ChatThreadItem) => {
    if (!client) return;
    const next = window.prompt('Rename chat:', thread.title)?.trim();
    if (!next || next === thread.title) return;
    try {
      await client.request('threads.rename', { id: thread.id, title: next });
      await onRefreshThreads();
    } catch (err) {
      onNotice(`Could not rename chat: ${formatErr(err)}`);
    }
  };

  const handleDeleteThread = async (thread: ChatThreadItem) => {
    if (!client) return;
    const ok = window.confirm(
      `Permanently delete "${thread.title}"? Messages, summaries, and attachments will be removed. This cannot be undone.`,
    );
    if (!ok) return;
    try {
      await client.request('threads.delete', { id: thread.id });
      if (selectedThreadId === thread.id) {
        setSelectedThreadId(null);
      }
      await onRefreshThreads();
    } catch (err) {
      onNotice(`Could not delete chat: ${formatErr(err)}`);
    }
  };

  const reloadThreadMessages = async (threadId: string) => {
    if (!client) return;
    const res = await client.request<{ messages: ChatMessageRecord[] }>('messages.list', {
      threadId,
    });
    setMessages(res.result.messages);
  };

  const handleSend = async (text: string, attachments: DraftAttachment[]) => {
    if (!client) return;
    let targetId = selectedThreadId;
    if (!targetId) {
      targetId = await handleNewChat();
      if (!targetId) return;
      await client.subscribeFresh(`thread:${targetId}`);
    }
    onNotice(null);
    setStatusLine('Starting...');
    setIsGenerating(true);
    try {
      await client.request('chat.send', {
        threadId: targetId,
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(selectedModel ? { model: selectedModel } : {}),
      });
      await reloadThreadMessages(targetId);
      await onRefreshThreads();
    } catch (err) {
      setIsGenerating(false);
      setStatusLine(null);
      onNotice(`Send failed: ${formatErr(err)}`);
      throw err;
    }
  };

  const handleStop = () => {
    if (!client || !selectedThreadId) return;
    void client.request('chat.stop', { threadId: selectedThreadId });
  };

  const handleRegenerate = async () => {
    if (!client || !selectedThreadId || isGenerating) return;
    setIsGenerating(true);
    setStatusLine('Regenerating...');
    try {
      await client.request('chat.regenerate', {
        threadId: selectedThreadId,
        ...(selectedModel ? { model: selectedModel } : {}),
      });
      await reloadThreadMessages(selectedThreadId);
    } catch (err) {
      setIsGenerating(false);
      setStatusLine(null);
      onNotice(`Regenerate failed: ${formatErr(err)}`);
    }
  };

  const handleConfirmEditAndResend = async () => {
    if (!client || !selectedThreadId || !editingId || editingText.trim().length === 0) return;
    const ok = window.confirm('Replace this message and everything after it, then resend?');
    if (!ok) return;
    setIsGenerating(true);
    setStatusLine('Resending...');
    try {
      await client.request('chat.editAndResend', {
        threadId: selectedThreadId,
        messageId: editingId,
        text: editingText.trim(),
        ...(selectedModel ? { model: selectedModel } : {}),
      });
      setEditingId(null);
      setEditingText('');
      await reloadThreadMessages(selectedThreadId);
    } catch (err) {
      setIsGenerating(false);
      setStatusLine(null);
      onNotice(`Edit failed: ${formatErr(err)}`);
    }
  };

  const filteredThreads = threads.filter((t) =>
    t.title.toLowerCase().includes(searchQuery.trim().toLowerCase()),
  );
  const activeThread = threads.find((t) => t.id === selectedThreadId) ?? null;
  const lastUserMsgId = [...messages].reverse().find((m) => m.role === 'user')?.id ?? null;
  const lastAssistantMsgId =
    [...messages].reverse().find((m) => m.role === 'assistant')?.id ?? null;

  return (
    <div className="chat-layout" data-testid="chat-screen">
      <aside className="chat-threads" aria-label="Chats">
        <button
          type="button"
          className="new-chat-btn"
          onClick={() => void handleNewChat()}
          disabled={!portReady}
        >
          New chat
        </button>
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search chats"
          aria-label="Search chats"
        />
        <ul className="thread-list" data-testid="chat-thread-list">
          {filteredThreads.length === 0 ? (
            <li className="note">No chats yet.</li>
          ) : (
            filteredThreads.map((t) => (
              <li
                key={t.id}
                className={t.id === selectedThreadId ? 'thread-item active' : 'thread-item'}
                data-chat-thread-title={t.title}
              >
                <button
                  type="button"
                  className="thread-select"
                  onClick={() => setSelectedThreadId(t.id)}
                >
                  {t.title}
                </button>
                <span className="thread-actions">
                  <button
                    type="button"
                    aria-label={`Rename ${t.title}`}
                    onClick={() => void handleRenameThread(t)}
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${t.title}`}
                    onClick={() => void handleDeleteThread(t)}
                  >
                    Delete
                  </button>
                </span>
              </li>
            ))
          )}
        </ul>
      </aside>

      <section className="chat-main">
        <header className="chat-header">
          <strong data-testid="active-chat-title">{activeThread?.title ?? 'New chat'}</strong>
          <label>
            Model:{' '}
            <select
              value={selectedModel}
              aria-label="Chat model"
              onChange={(e) => setSelectedModel(e.target.value)}
            >
              <option value="">Auto</option>
              {chatModels.map((m) => {
                const spec = `${m.provider}/${m.model}`;
                return (
                  <option key={spec} value={spec}>
                    {m.name} [{spec}]
                  </option>
                );
              })}
            </select>
          </label>
        </header>

        {!hasKeys && (
          <div className="guide-box" data-testid="chat-no-keys-guide">
            <strong>No API keys yet.</strong> To start chatting:{' '}
            <button type="button" className="link-button" onClick={onGoToSettings}>
              open Settings
            </button>
            , add a provider key, press <strong>Test</strong>, then come back here.
          </div>
        )}

        <div className="chat-messages" data-testid="chat-messages">
          {messages.length === 0 ? (
            <p className="note">Start a conversation below.</p>
          ) : (
            messages.map((msg) => {
              const text = getMessageText(msg);
              const imageParts = msg.parts.filter(
                (p): p is { type: 'image'; path: string; mimeType: string } => p.type === 'image',
              );
              const isEditing = editingId === msg.id;

              return (
                <article key={msg.id} className={`chat-msg chat-msg-${msg.role}`}>
                  <div className="chat-msg-meta">
                    <strong>
                      {msg.role === 'user' ? 'You' : `AI${msg.model ? ` (${msg.model})` : ''}`}
                    </strong>
                    {msg.status !== 'done' && <span className="status-tag">{msg.status}</span>}
                    {msg.id === lastUserMsgId && !isGenerating && !isEditing && (
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => {
                          setEditingId(msg.id);
                          setEditingText(text);
                        }}
                      >
                        Edit &amp; resend
                      </button>
                    )}
                    {msg.id === lastAssistantMsgId && !isGenerating && (
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => void handleRegenerate()}
                      >
                        Regenerate
                      </button>
                    )}
                  </div>

                  {isEditing ? (
                    <div className="edit-box">
                      <textarea
                        rows={3}
                        value={editingText}
                        onChange={(e) => setEditingText(e.target.value)}
                      />
                      <div className="actions">
                        <button type="button" onClick={() => void handleConfirmEditAndResend()}>
                          Resend
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingId(null);
                            setEditingText('');
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {msg.role === 'assistant' ? (
                        <SafeMarkdown text={text || (msg.status === 'streaming' ? '...' : '')} />
                      ) : (
                        <div className="plain-user-text">{text}</div>
                      )}
                      {imageParts.map((img, i) => (
                        <p key={`${img.path}-${i}`} className="note">
                          [Attached image: {img.mimeType}]
                        </p>
                      ))}
                    </>
                  )}
                </article>
              );
            })
          )}
          <div ref={bottomRef} />
        </div>

        {statusLine && (
          <div className="chat-status-line" role="status" data-testid="chat-status-line">
            {statusLine}
          </div>
        )}

        <ChatComposer
          client={client}
          disabled={!portReady}
          isGenerating={isGenerating}
          onSend={handleSend}
          onStop={handleStop}
          onNotice={onNotice}
        />
      </section>
    </div>
  );
}

function formatErr(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}
