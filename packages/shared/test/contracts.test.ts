import { describe, expect, it } from 'vitest';
import {
  ERROR_CODES,
  METHOD_NAMESPACES,
  PROTOCOL_VERSION,
  STATIC_STREAM_NAMES,
  TASK_QUALITY_FLOOR,
  appErrorPayloadSchema,
  controlMessageSchema,
  gatewayEventSchema,
  isoUtcSchema,
  modelCatalogEntrySchema,
  newId,
  nowIso,
  projectConfigV1Schema,
  protocolMessageSchema,
  streamNameSchema,
  toolDefinitionSchema,
  toolResultSchema,
  uuidSchema,
} from '../src/index.js';

describe('shared contracts', () => {
  it('generates valid UUIDs and UTC ISO timestamps', () => {
    expect(uuidSchema.safeParse(newId()).success).toBe(true);
    expect(isoUtcSchema.safeParse(nowIso()).success).toBe(true);
    expect(isoUtcSchema.safeParse('2026-12-25T10:00:00+05:30').success).toBe(false);
  });

  it('excludes removed licensing contracts per CR-004', () => {
    expect((ERROR_CODES as readonly string[]).includes('LICENSE_INVALID')).toBe(false);
    expect((STATIC_STREAM_NAMES as readonly string[]).includes('license')).toBe(false);
    expect('license' in METHOD_NAMESPACES).toBe(false);
  });

  it('validates error payloads strictly', () => {
    expect(
      appErrorPayloadSchema.safeParse({
        code: 'INVALID_PARAMS',
        message: 'Bad input',
        retryable: false,
      }).success,
    ).toBe(true);
    expect(
      appErrorPayloadSchema.safeParse({
        code: 'FREE_TEXT_CODE',
        message: 'Bad',
        retryable: false,
      }).success,
    ).toBe(false);
  });

  it('validates protocol messages', () => {
    const id = newId();
    expect(
      protocolMessageSchema.safeParse({ kind: 'hello', protocolVersion: PROTOCOL_VERSION }).success,
    ).toBe(true);
    expect(
      protocolMessageSchema.safeParse({
        kind: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        coreInstanceId: id,
      }).success,
    ).toBe(true);
    expect((ERROR_CODES as readonly string[]).includes('REPLAY_GAP')).toBe(true);
    expect(
      protocolMessageSchema.safeParse({
        kind: 'request',
        id,
        method: 'system.ping',
        params: { text: 'hi' },
      }).success,
    ).toBe(true);
    expect(
      protocolMessageSchema.safeParse({
        kind: 'request',
        id,
        method: 'badMethodName',
        params: {},
      }).success,
    ).toBe(false);
    expect(
      protocolMessageSchema.safeParse({
        kind: 'response',
        id,
        ok: true,
        result: { pong: true },
      }).success,
    ).toBe(true);
    expect(protocolMessageSchema.safeParse({ kind: 'cancel', id }).success).toBe(true);
    expect(
      protocolMessageSchema.safeParse({
        kind: 'event',
        stream: 'system',
        seq: 0,
        type: 'status',
        data: { ready: true },
      }).success,
    ).toBe(true);
  });

  it('validates stream names and gateway events', () => {
    expect(streamNameSchema.safeParse('system').success).toBe(true);
    expect(streamNameSchema.safeParse('thread:abc').success).toBe(true);
    expect(streamNameSchema.safeParse('run:123').success).toBe(true);
    expect(streamNameSchema.safeParse('terminal:1').success).toBe(true);
    expect(streamNameSchema.safeParse('thread:').success).toBe(false);
    expect(streamNameSchema.safeParse('license').success).toBe(false);

    expect(
      gatewayEventSchema.safeParse({ type: 'retry', attempt: 2, max: 3, reason: 'timeout' })
        .success,
    ).toBe(true);
    expect(gatewayEventSchema.safeParse({ type: 'reasoning', delta: 'thinking...' }).success).toBe(
      true,
    );
    expect(gatewayEventSchema.safeParse({ type: 'reset' }).success).toBe(true);
    expect(
      gatewayEventSchema.safeParse({ type: 'switched', from: 'a/m1', to: 'b/m2' }).success,
    ).toBe(true);
    expect(gatewayEventSchema.safeParse({ type: 'unknown' }).success).toBe(false);
  });

  it('validates tool definitions and untrusted flag', () => {
    expect(
      toolDefinitionSchema.safeParse({
        name: 'Read',
        description: 'Reads a file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        risk: 'read',
        source: 'builtin',
      }).success,
    ).toBe(true);
    expect(
      toolResultSchema.safeParse({ ok: true, content: 'hello', untrusted: false }).success,
    ).toBe(true);
    expect(toolResultSchema.safeParse({ ok: true, content: 'hello' }).success).toBe(false);
  });

  it('validates model catalog entries and quality floors', () => {
    expect(TASK_QUALITY_FLOOR.plan).toBe('best');
    expect(
      modelCatalogEntrySchema.safeParse({
        provider: 'fake',
        model: 'test-model',
        name: 'Test Model',
        contextTokens: 32000,
        maxOutputTokens: 4096,
        tools: true,
        parallelTools: false,
        vision: false,
        json: true,
        fim: false,
        quality: 'good',
        speed: 'fast',
        tokenizer: 'cl100k',
        limits: { rpm: 30, rpd: 1000 },
        purposes: ['chat'],
        source: 'builtin',
      }).success,
    ).toBe(true);
  });

  it('rejects secrets and permission overrides in project config.json', () => {
    const valid = projectConfigV1Schema.safeParse({
      version: 1,
      models: { priority: { code: 'provider/model' } },
      scopes: { mcp__github: 'off' },
      limits: { maxParallelRuns: 2 },
    });
    expect(valid.success).toBe(true);

    expect(
      projectConfigV1Schema.safeParse({ version: 1, permissions: { allowAll: true } }).success,
    ).toBe(false);
    expect(projectConfigV1Schema.safeParse({ version: 1, apiKey: 'sk-123456' }).success).toBe(
      false,
    );
    expect(projectConfigV1Schema.safeParse({ version: 2 }).success).toBe(false);
  });

  it('validates control channel messages and restricts openExternal to https', () => {
    const id = newId();
    expect(
      controlMessageSchema.safeParse({
        kind: 'paths',
        dataDir: 'C:\\data',
        logsDir: 'C:\\logs',
      }).success,
    ).toBe(true);
    expect(controlMessageSchema.safeParse({ kind: 'folderGrant', path: 'C:\\proj' }).success).toBe(
      true,
    );
    expect(
      controlMessageSchema.safeParse({ kind: 'openExternal', id, url: 'https://example.com' })
        .success,
    ).toBe(true);
    expect(
      controlMessageSchema.safeParse({ kind: 'openExternal', id, url: 'file:///C:/Windows' })
        .success,
    ).toBe(false);
    expect(
      controlMessageSchema.safeParse({ kind: 'openExternal', id, url: 'http://example.com' })
        .success,
    ).toBe(false);
  });
});
