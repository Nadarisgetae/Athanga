import { TASK_QUALITY_FLOOR, type ModelCatalogEntry, type TaskClass } from '@athanga/shared';
import { useEffect, useState } from 'react';
import { isModelBelowQualityFloor } from '../model-utils.js';
import type { RendererRpcClient } from '../rpc-client.js';

export interface GatewayConfigData {
  priorityModels: Partial<Record<TaskClass, string>>;
  retries: number;
  firstByteTimeoutMs: number;
  stallTimeoutMs: number;
  maxTotalWaitMs: number;
  defaults: {
    retries: number;
    firstByteTimeoutMs: number;
    stallTimeoutMs: number;
    maxTotalWaitMs: number;
  };
}

export interface ModelsPanelProps {
  client: RendererRpcClient | null;
  catalog: ModelCatalogEntry[];
  config: GatewayConfigData | null;
  onRefresh: () => Promise<void>;
  onNotice: (msg: string | null) => void;
}

const TASKS: readonly TaskClass[] = ['plan', 'code', 'fast', 'summarize'];

export function ModelsPanel({ client, catalog, config, onRefresh, onNotice }: ModelsPanelProps) {
  const [retries, setRetries] = useState('3');
  const [firstByte, setFirstByte] = useState('20000');
  const [stall, setStall] = useState('15000');
  const [maxTotal, setMaxTotal] = useState('300000');
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!config) return;
    setRetries(String(config.retries));
    setFirstByte(String(config.firstByteTimeoutMs));
    setStall(String(config.stallTimeoutMs));
    setMaxTotal(String(config.maxTotalWaitMs));
  }, [config]);

  const chatModels = catalog.filter((m) => m.purposes.includes('chat'));

  const handlePriorityChange = async (task: TaskClass, value: string) => {
    if (!client || !config) return;
    const nextPriority = { ...config.priorityModels };
    if (value) {
      nextPriority[task] = value;
    } else {
      delete nextPriority[task];
    }
    try {
      await client.request('gateway.setConfig', { priorityModels: nextPriority });
      setSaveMessage(`Saved priority for ${task} (applied live).`);
      onNotice(null);
      await onRefresh();
    } catch (err) {
      onNotice(`Could not save priority model: ${formatErr(err)}`);
    }
  };

  const handleSaveSetting = async (
    field: 'retries' | 'firstByteTimeoutMs' | 'stallTimeoutMs' | 'maxTotalWaitMs',
    raw: string,
  ) => {
    if (!client) return;
    const num = Number(raw);
    if (!Number.isFinite(num) || !Number.isInteger(num)) {
      onNotice(`Invalid value for ${field}: enter a whole number.`);
      return;
    }
    try {
      await client.request('gateway.setConfig', { [field]: num });
      setSaveMessage(`Saved ${field} = ${num} (applied live without restart).`);
      onNotice(null);
      await onRefresh();
    } catch (err) {
      onNotice(`Invalid setting (${field}): ${formatErr(err)}`);
    }
  };

  const handleResetSetting = async (
    field: 'retries' | 'firstByteTimeoutMs' | 'stallTimeoutMs' | 'maxTotalWaitMs',
  ) => {
    if (!client || !config) return;
    try {
      await client.request('gateway.setConfig', { [field]: config.defaults[field] });
      setSaveMessage(`Reset ${field} to default (${config.defaults[field]}).`);
      onNotice(null);
      await onRefresh();
    } catch (err) {
      onNotice(`Could not reset ${field}: ${formatErr(err)}`);
    }
  };

  return (
    <section>
      <h1>Models</h1>
      <p className="note">
        Choose a first-priority model for each task. Fallback routing still follows the pool order
        and remaining limits. All catalog models are shown below; models below the recommended
        quality floor display a warning.
      </p>

      <fieldset className="form-box">
        <legend>First-priority model by task</legend>
        {TASKS.map((task) => {
          const selectedSpec = config?.priorityModels[task] ?? '';
          const selectedEntry = chatModels.find((m) => `${m.provider}/${m.model}` === selectedSpec);
          const belowFloor = selectedEntry
            ? isModelBelowQualityFloor(selectedEntry.quality, task)
            : false;

          return (
            <div key={task} className="model-row">
              <label>
                <strong>{task}</strong> (recommended: {TASK_QUALITY_FLOOR[task]}){' '}
                <select
                  value={selectedSpec}
                  aria-label={`Priority model for ${task}`}
                  onChange={(e) => void handlePriorityChange(task, e.target.value)}
                >
                  <option value="">Auto (best remaining limit)</option>
                  {chatModels.map((m) => {
                    const spec = `${m.provider}/${m.model}`;
                    return (
                      <option key={spec} value={spec}>
                        {m.name} [{spec}] ({m.quality})
                      </option>
                    );
                  })}
                </select>
              </label>
              {belowFloor && selectedEntry && (
                <p className="warning-text" data-testid={`quality-warning-${task}`}>
                  Warning: {selectedEntry.name} has quality &quot;{selectedEntry.quality}&quot;,
                  which is below the recommended &quot;{TASK_QUALITY_FLOOR[task]}&quot; level for{' '}
                  {task}.
                </p>
              )}
            </div>
          );
        })}
      </fieldset>

      <fieldset className="form-box">
        <legend>Retries and timeouts (applied live)</legend>

        <div className="form-row">
          <label>
            Retries (0–10, default {config?.defaults.retries ?? 3}){' '}
            <input
              type="number"
              value={retries}
              onChange={(e) => setRetries(e.target.value)}
              aria-label="Retries"
            />
          </label>
          <button type="button" onClick={() => void handleSaveSetting('retries', retries)}>
            Save
          </button>
          <button type="button" onClick={() => void handleResetSetting('retries')}>
            Reset
          </button>
        </div>

        <div className="form-row">
          <label>
            First-byte timeout ms (1000–120000, default{' '}
            {config?.defaults.firstByteTimeoutMs ?? 20000}){' '}
            <input
              type="number"
              value={firstByte}
              onChange={(e) => setFirstByte(e.target.value)}
              aria-label="First-byte timeout ms"
            />
          </label>
          <button
            type="button"
            onClick={() => void handleSaveSetting('firstByteTimeoutMs', firstByte)}
          >
            Save
          </button>
          <button type="button" onClick={() => void handleResetSetting('firstByteTimeoutMs')}>
            Reset
          </button>
        </div>

        <div className="form-row">
          <label>
            Stall timeout ms (1000–120000, default {config?.defaults.stallTimeoutMs ?? 15000}){' '}
            <input
              type="number"
              value={stall}
              onChange={(e) => setStall(e.target.value)}
              aria-label="Stall timeout ms"
            />
          </label>
          <button type="button" onClick={() => void handleSaveSetting('stallTimeoutMs', stall)}>
            Save
          </button>
          <button type="button" onClick={() => void handleResetSetting('stallTimeoutMs')}>
            Reset
          </button>
        </div>

        <div className="form-row">
          <label>
            Max total wait ms (5000–1800000, default {config?.defaults.maxTotalWaitMs ?? 300000}){' '}
            <input
              type="number"
              value={maxTotal}
              onChange={(e) => setMaxTotal(e.target.value)}
              aria-label="Max total wait ms"
            />
          </label>
          <button type="button" onClick={() => void handleSaveSetting('maxTotalWaitMs', maxTotal)}>
            Save
          </button>
          <button type="button" onClick={() => void handleResetSetting('maxTotalWaitMs')}>
            Reset
          </button>
        </div>

        {saveMessage && <p data-testid="models-save-message">{saveMessage}</p>}
      </fieldset>
    </section>
  );
}

function formatErr(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}
