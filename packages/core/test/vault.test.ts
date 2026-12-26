import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor, newId, type ProtocolMessage, type ResponseMessage } from '@athanga/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { runMigrations } from '../src/db/migrations.js';
import { ProviderKeysRepo, ThreadsRepo } from '../src/db/repositories.js';
import { CoreHost } from '../src/host.js';
import { createMemoryTransportPair } from '../src/transport.js';
import type { VaultCipher } from '../src/vault/cipher.js';
import { PasswordCipher } from '../src/vault/password-cipher.js';
import { VaultStore } from '../src/vault/vault-store.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'athanga-vault-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createFakeOsCipher(failDecrypt = false): VaultCipher {
  return {
    backend: 'safeStorage',
    async encrypt(plaintext: string) {
      return `ENC:${Buffer.from(plaintext, 'utf8').toString('base64')}`;
    },
    async decrypt(ciphertext: string) {
      if (failDecrypt) {
        throw new Error('DECRYPT_FAILED');
      }
      if (!ciphertext.startsWith('ENC:')) {
        throw new Error('BAD_BLOB');
      }
      return Buffer.from(ciphertext.slice(4), 'base64').toString('utf8');
    },
  };
}

async function sendRpc(
  client: ReturnType<typeof createMemoryTransportPair>[1],
  method: string,
  params: unknown,
): Promise<ResponseMessage> {
  const id = newId();
  return new Promise<ResponseMessage>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 3_000);
    const off = client.onMessage((raw) => {
      const m = raw as ProtocolMessage;
      if (m.kind === 'response' && m.id === id) {
        clearTimeout(timer);
        off();
        resolve(m);
      }
    });
    client.send({ kind: 'request', id, method, params });
  });
}

describe('VaultStore (safeStorage fake cipher)', () => {
  it('supports multiple providers & keys, defaults to chat, keeps secrets out of disk files, and survives restart', async () => {
    const dir = makeTempDir();
    const db1 = openDatabase(dir);
    runMigrations(db1.db, db1.backupsDir);
    const redactor = new Redactor();

    const store1 = new VaultStore({
      dataDir: dir,
      keysRepo: new ProviderKeysRepo(db1.db),
      redactor,
      safeStorageCipher: createFakeOsCipher(),
    });

    const secret1 = 'custom_personal_token_1111';
    const secret2 = 'gsk_fake_work_secret_2222';
    const secret3 = 'AIzaFakeGeminiSecret_3333';

    const k1 = await store1.addKey({ provider: 'groq', label: 'personal', key: secret1 });
    const k2 = await store1.addKey({
      provider: 'groq',
      label: 'work',
      key: secret2,
      purposes: ['chat', 'completion'],
    });
    const k3 = await store1.addKey({ provider: 'gemini', label: 'main', key: secret3 });

    expect(k1.purposes).toEqual(['chat']);
    expect(k1.last4).toBe('1111');
    expect(k2.purposes).toEqual(['chat', 'completion']);
    expect(k3.provider).toBe('gemini');
    expect(JSON.stringify(k1)).not.toContain(secret1);

    // Redactor must scrub saved secrets immediately.
    expect(redactor.redactString(`leak=${secret1}`)).toBe('leak=[REDACTED]');

    // Raw vault.json and athanga.db must not contain any plaintext secret.
    const vaultRaw = readFileSync(join(dir, 'vault.json'), 'utf8');
    const dbRaw = readFileSync(join(dir, 'athanga.db'), 'latin1');
    for (const secret of [secret1, secret2, secret3]) {
      expect(vaultRaw).not.toContain(secret);
      expect(dbRaw).not.toContain(secret);
    }

    db1.close();

    // Simulate app restart.
    const db2 = openDatabase(dir);
    const redactor2 = new Redactor();
    const store2 = new VaultStore({
      dataDir: dir,
      keysRepo: new ProviderKeysRepo(db2.db),
      redactor: redactor2,
      safeStorageCipher: createFakeOsCipher(),
    });

    const listed = await store2.listKeys();
    expect(listed.map((k) => k.label)).toEqual(['personal', 'work', 'main']);
    expect(listed.every((k) => !k.needsReentry)).toBe(true);
    expect(await store2.getSecret(k1.id)).toBe(secret1);
    expect(redactor2.redactString(`again=${secret2}`)).toBe('again=[REDACTED]');

    // Delete removes from vault.json, provider_keys, and Redactor.
    store2.deleteKey(k1.id);
    expect((await store2.listKeys()).map((k) => k.id)).toEqual([k2.id, k3.id]);
    expect(redactor2.redactString(secret1)).not.toBe('[REDACTED]');
    expect(
      JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')).entries[k1.id],
    ).toBeUndefined();

    db2.close();
  });

  it('marks undecryptable entries as needsReentry without crashing', async () => {
    const dir = makeTempDir();
    const db = openDatabase(dir);
    runMigrations(db.db, db.backupsDir);

    const writer = new VaultStore({
      dataDir: dir,
      keysRepo: new ProviderKeysRepo(db.db),
      redactor: new Redactor(),
      safeStorageCipher: createFakeOsCipher(false),
    });
    const added = await writer.addKey({ provider: 'groq', label: 'old', key: 'gsk_secret_9999' });

    const reader = new VaultStore({
      dataDir: dir,
      keysRepo: new ProviderKeysRepo(db.db),
      redactor: new Redactor(),
      safeStorageCipher: createFakeOsCipher(true),
    });
    const listed = await reader.listKeys();
    expect(listed[0]?.id).toBe(added.id);
    expect(listed[0]?.needsReentry).toBe(true);
    db.close();
  });

  it('switches cleanly to password backend when OS keyring reports VAULT_UNAVAILABLE', async () => {
    const dir = makeTempDir();
    const db = openDatabase(dir);
    runMigrations(db.db, db.backupsDir);
    const unavailableCipher: VaultCipher = {
      backend: 'safeStorage',
      async encrypt() {
        throw new Error('VAULT_UNAVAILABLE');
      },
      async decrypt() {
        throw new Error('VAULT_UNAVAILABLE');
      },
    };

    const store = new VaultStore({
      dataDir: dir,
      keysRepo: new ProviderKeysRepo(db.db),
      redactor: new Redactor(),
      safeStorageCipher: unavailableCipher,
    });

    await expect(
      store.addKey({ provider: 'groq', label: 'p', key: 'gsk_test_0000' }),
    ).rejects.toThrow(/password/i);
    expect(store.getStatus()).toEqual({
      backend: 'password',
      locked: true,
      needsPasswordSetup: true,
    });
    db.close();
  });
});

describe('PasswordCipher & password vault fallback', () => {
  it('supports setPassword, unlock, wrong-password rejection, tamper/AAD rejection, and reset', async () => {
    const dir = makeTempDir();
    const db = openDatabase(dir);
    runMigrations(db.db, db.backupsDir);
    const threads = new ThreadsRepo(db.db, db.attachmentsDir);
    threads.create({ title: 'Keep across reset' });

    const store1 = new VaultStore({
      dataDir: dir,
      keysRepo: new ProviderKeysRepo(db.db),
      redactor: new Redactor(),
      safeStorageCipher: null,
    });

    expect(store1.getStatus()).toEqual({
      backend: 'password',
      locked: true,
      needsPasswordSetup: true,
    });
    await store1.setPassword('correct-horse-battery');
    const k1 = await store1.addKey({
      provider: 'openai',
      label: 'key-1',
      key: 'sk-fake-password-vault-1111',
    });
    const k2 = await store1.addKey({
      provider: 'openai',
      label: 'key-2',
      key: 'sk-fake-password-vault-2222',
    });
    store1.lock();
    expect(store1.getStatus().locked).toBe(true);

    // Wrong password rejected.
    await expect(store1.unlock('wrong-password')).rejects.toThrow(/incorrect/i);

    // Correct password unlocks and decrypts.
    await store1.unlock('correct-horse-battery');
    expect(await store1.getSecret(k1.id)).toBe('sk-fake-password-vault-1111');

    // Swapping ciphertext from key-1 to key-2 must fail GCM AAD check.
    const vaultJsonPath = join(dir, 'vault.json');
    const tampered = JSON.parse(readFileSync(vaultJsonPath, 'utf8')) as {
      entries: Record<string, string>;
    };
    tampered.entries[k2.id] = tampered.entries[k1.id] ?? '';
    writeFileSync(vaultJsonPath, JSON.stringify(tampered), 'utf8');

    const store2 = new VaultStore({
      dataDir: dir,
      keysRepo: new ProviderKeysRepo(db.db),
      redactor: new Redactor(),
      safeStorageCipher: null,
      passwordCipher: new PasswordCipher(),
    });
    await store2.unlock('correct-horse-battery');
    const listed = await store2.listKeys();
    expect(listed.find((k) => k.id === k2.id)?.needsReentry).toBe(true);
    expect(listed.find((k) => k.id === k1.id)?.needsReentry).toBe(false);

    // Reset wipes vault entries + provider_keys, keeps threads.
    store2.reset();
    expect(existsSync(vaultJsonPath)).toBe(true);
    expect(await store2.listKeys()).toHaveLength(0);
    expect(threads.list().map((t) => t.title)).toEqual(['Keep across reset']);

    db.close();
  });
});

describe('VaultService RPC boundary', () => {
  it('never exposes getSecret over RPC and returns only last4 metadata', async () => {
    const dir = makeTempDir();
    const host = new CoreHost({
      controlPort: {
        send() {},
        onMessage(cb) {
          cb({ kind: 'paths', dataDir: dir, logsDir: join(dir, 'logs') });
        },
      },
    });
    const [coreEnd, clientEnd] = createMemoryTransportPair();
    host.attachTransport(coreEnd);

    await sendRpc(clientEnd, 'vault.setPassword', { password: 'test-vault-password' });
    const secret = 'sk-never-returned-to-ui-7777';
    const added = await sendRpc(clientEnd, 'vault.add', {
      provider: 'openrouter',
      label: 'personal',
      key: secret,
    });
    expect(added.ok).toBe(true);
    expect(JSON.stringify(added)).not.toContain(secret);

    const listed = await sendRpc(clientEnd, 'vault.list', {});
    expect(listed.ok).toBe(true);
    expect(JSON.stringify(listed)).not.toContain(secret);

    const readSecret = await sendRpc(clientEnd, 'vault.getSecret', { keyId: 'any' });
    expect(readSecret.ok).toBe(false);
    if (!readSecret.ok) {
      expect(readSecret.error.code).toBe('NOT_FOUND');
    }

    await host.shutdown();
  });
});
