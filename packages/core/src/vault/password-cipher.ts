import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import type { ScryptParams, VaultCipher } from './cipher.js';

const DEFAULT_SCRYPT_N = 16_384;
const DEFAULT_SCRYPT_R = 8;
const DEFAULT_SCRYPT_P = 1;
const DEFAULT_KEYLEN = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SALT_BYTES = 16;
const VERIFIER_ID = '__verifier__';
const VERIFIER_PLAINTEXT = 'athanga-vault-v1';

interface AesBlob {
  iv: string;
  tag: string;
  data: string;
}

function deriveKey(password: string, params: ScryptParams): Promise<Buffer> {
  const salt = Buffer.from(params.salt, 'base64');
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      password,
      salt,
      params.keylen,
      { N: params.n, r: params.r, p: params.p, maxmem: 64 * 1024 * 1024 },
      (err, key) => {
        if (err) {
          reject(err);
        } else {
          resolve(key);
        }
      },
    );
  });
}

function encryptWithKey(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const blob: AesBlob = {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  };
  return JSON.stringify(blob);
}

function decryptWithKey(key: Buffer, serialized: string, aad: string): string {
  const blob = JSON.parse(serialized) as AesBlob;
  if (!blob.iv || !blob.tag || typeof blob.data !== 'string') {
    throw new Error('Invalid encrypted vault blob');
  }
  const iv = Buffer.from(blob.iv, 'base64');
  const tag = Buffer.from(blob.tag, 'base64');
  const ciphertext = Buffer.from(blob.data, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plain.toString('utf8');
}

/**
 * Software password vault fallback (`scrypt` + `AES-256-GCM`) used on Linux systems
 * without a real OS keyring (`basic_text`). Each entry binds `keyId` as GCM AAD so
 * ciphertext cannot be swapped across entries.
 */
export class PasswordCipher implements VaultCipher {
  readonly backend = 'password' as const;
  private derivedKey: Buffer | null = null;

  isUnlocked(): boolean {
    return this.derivedKey !== null;
  }

  /** Creates fresh scrypt params + verifier blob for a newly set vault password. */
  async initialize(password: string): Promise<{ kdf: ScryptParams; verifier: string }> {
    if (password.length < 1) {
      throw new Error('Vault password cannot be empty');
    }
    const kdf: ScryptParams = {
      algo: 'scrypt',
      salt: randomBytes(SALT_BYTES).toString('base64'),
      n: DEFAULT_SCRYPT_N,
      r: DEFAULT_SCRYPT_R,
      p: DEFAULT_SCRYPT_P,
      keylen: DEFAULT_KEYLEN,
    };
    const key = await deriveKey(password, kdf);
    const verifier = encryptWithKey(key, VERIFIER_PLAINTEXT, VERIFIER_ID);
    this.lock();
    this.derivedKey = key;
    return { kdf, verifier };
  }

  /** Derives the vault key and checks the verifier blob; returns false on wrong password. */
  async unlock(password: string, kdf: ScryptParams, verifier: string): Promise<boolean> {
    const key = await deriveKey(password, kdf);
    try {
      const check = decryptWithKey(key, verifier, VERIFIER_ID);
      if (check !== VERIFIER_PLAINTEXT) {
        key.fill(0);
        return false;
      }
    } catch {
      key.fill(0);
      return false;
    }
    this.lock();
    this.derivedKey = key;
    return true;
  }

  /** Zeroes and drops the in-memory derived key. */
  lock(): void {
    if (this.derivedKey) {
      this.derivedKey.fill(0);
      this.derivedKey = null;
    }
  }

  async encrypt(plaintext: string, keyId: string): Promise<string> {
    if (!this.derivedKey) {
      throw new Error('Vault is locked');
    }
    return encryptWithKey(this.derivedKey, plaintext, keyId);
  }

  async decrypt(ciphertext: string, keyId: string): Promise<string> {
    if (!this.derivedKey) {
      throw new Error('Vault is locked');
    }
    return decryptWithKey(this.derivedKey, ciphertext, keyId);
  }
}
