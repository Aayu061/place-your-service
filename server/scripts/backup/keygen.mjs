// Create the backup encryption key pair (age, X25519).
// Usage: node server/scripts/backup/keygen.mjs <path-for-the-PRIVATE-key-file>
//   * writes the PRIVATE key (AGE-SECRET-KEY-1...) to that path, never to the screen;
//   * prints ONLY the PUBLIC key (age1...), which goes into BACKUP_AGE_RECIPIENT.
// Keep the private key OFFLINE (password manager + a printed copy). Never put it in Google Drive or GitHub.
// Losing it makes every backup unreadable.
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { generateIdentity, identityToRecipient } from 'age-encryption';

const out = process.argv[2];
if (!out) {
  console.error('Usage: node keygen.mjs <path-for-the-private-key-file>');
  process.exit(2);
}
if (existsSync(out)) {
  console.error('That file already exists; refusing to overwrite a key.');
  process.exit(2);
}
const identity = await generateIdentity();
const recipient = await identityToRecipient(identity);
await writeFile(out, `# ESS-PYS backup private key, created ${new Date().toISOString()}\n# public key: ${recipient}\n${identity}\n`, { mode: 0o600, flag: 'wx' });
console.log(`Private key saved to ${out} (keep it offline).`);
console.log(`Public key for BACKUP_AGE_RECIPIENT: ${recipient}`);
