// age public-key encryption (X25519) + SHA-256. The plaintext dump is always deleted, also when encryption fails.
import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { Decrypter, Encrypter } from 'age-encryption';

export class EncryptionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EncryptionError';
  }
}

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export async function sha256File(path) {
  return sha256(await readFile(path));
}

/** Encrypts `plainPath` to `outPath` for `recipient`, then removes the plaintext (always). Returns the ciphertext. */
export async function encryptFile(plainPath, outPath, recipient) {
  try {
    if (!/^age1[0-9a-z]{58}$/.test(recipient)) throw new EncryptionError('invalid age recipient');
    const e = new Encrypter();
    try {
      e.addRecipient(recipient);
    } catch {
      throw new EncryptionError('invalid age recipient');
    }
    const plain = await readFile(plainPath);
    const cipher = await e.encrypt(plain);
    plain.fill(0);
    await writeFile(outPath, cipher);
    return Buffer.from(cipher);
  } catch (err) {
    await rm(outPath, { force: true });
    if (err instanceof EncryptionError) throw err;
    throw new EncryptionError(`encryption failed: ${err instanceof Error ? err.name : 'error'}`);
  } finally {
    await rm(plainPath, { force: true });
  }
}

/** For restore drills: decrypt a ciphertext buffer with an age identity (AGE-SECRET-KEY-1...). */
export async function decryptBuffer(cipher, identity) {
  const d = new Decrypter();
  try {
    d.addIdentity(identity);
  } catch {
    throw new EncryptionError('invalid age identity');
  }
  try {
    return Buffer.from(await d.decrypt(new Uint8Array(cipher), 'uint8array'));
  } catch {
    throw new EncryptionError('decryption failed (wrong key or damaged file)');
  }
}
