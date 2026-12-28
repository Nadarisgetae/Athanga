import { useState } from 'react';
import type { RendererRpcClient } from '../rpc-client.js';

export interface ApprovalItem {
  id: string;
  kind: 'permission' | 'plan' | 'result';
  status: 'pending' | 'allow_once' | 'allow_always' | 'deny';
  projectId: string | null;
  runId: string | null;
  toolName: string;
  riskTier: 'read' | 'read_secret' | 'write' | 'execute' | 'network' | 'mcp' | 'plugin';
  target: string;
  inputSummary: string;
  rulePattern: string | null;
  decisionNote: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface ApprovalBannerProps {
  client: RendererRpcClient | null;
  approvals: ApprovalItem[];
  onAnswered: () => Promise<void>;
  onNotice: (msg: string | null) => void;
}

/**
 * Plain black-and-white approval box rendered whenever pending approvals exist (M12, WP-09).
 * Shows the EXACT raw command, path, or URL (never the AI's summary).
 */
export function ApprovalBanner({ client, approvals, onAnswered, onNotice }: ApprovalBannerProps) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [patterns, setPatterns] = useState<Record<string, string>>({});

  if (approvals.length === 0) {
    return null;
  }

  const answer = async (item: ApprovalItem, decision: 'allow_once' | 'allow_always' | 'deny') => {
    if (!client) return;
    try {
      const note = (notes[item.id] ?? '').trim();
      const pattern = (patterns[item.id] ?? item.rulePattern ?? item.target).trim();
      await client.request('approvals.answer', {
        id: item.id,
        decision,
        ...(decision === 'allow_always' && pattern ? { pattern } : {}),
        ...(decision === 'deny' && note ? { note } : {}),
      });
      onNotice(null);
      await onAnswered();
    } catch (err) {
      onNotice(`Approval error: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    }
  };

  return (
    <section
      className="approval-banner"
      role="alertdialog"
      aria-label="Pending approvals"
      data-testid="approval-banner"
    >
      <strong>Approval required ({approvals.length} pending)</strong>
      {approvals.map((item) => (
        <div key={item.id} className="approval-item" data-approval-id={item.id}>
          <div className="note">
            Tool: <strong>{item.toolName}</strong> | Risk: <strong>{item.riskTier}</strong> | Kind:{' '}
            <strong>{item.kind}</strong>
            {item.projectId ? ` | Project: ${item.projectId}` : ' | Global'}
          </div>
          <div className="approval-target" data-testid="approval-target">
            {item.target}
          </div>
          <div className="form-row">
            <label>
              Rule pattern (for Always){' '}
              <input
                type="text"
                value={patterns[item.id] ?? item.rulePattern ?? item.target}
                onChange={(e) => setPatterns((p) => ({ ...p, [item.id]: e.target.value }))}
                aria-label="Approval rule pattern"
              />
            </label>
            <label>
              Note (for Deny){' '}
              <input
                type="text"
                value={notes[item.id] ?? ''}
                onChange={(e) => setNotes((p) => ({ ...p, [item.id]: e.target.value }))}
                placeholder="optional note sent to AI"
                aria-label="Deny note"
              />
            </label>
          </div>
          <div className="actions">
            <button type="button" onClick={() => void answer(item, 'allow_once')}>
              Allow once
            </button>
            <button type="button" onClick={() => void answer(item, 'allow_always')}>
              Always in this project
            </button>
            <button type="button" onClick={() => void answer(item, 'deny')}>
              Deny
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
