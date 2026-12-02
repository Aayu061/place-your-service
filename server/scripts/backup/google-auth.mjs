// One-time Google sign-in for the backup account (OAuth "Desktop app" client, loopback redirect).
// Usage: BACKUP_GOOGLE_CLIENT_ID=... BACKUP_GOOGLE_CLIENT_SECRET=... node server/scripts/backup/google-auth.mjs [out-file]
//   * opens a local page; you sign in with the BACKUP Google account and allow "See, edit, create and delete only
//     the specific Google Drive files you use with this app" (scope drive.file: the worker can only see files it made);
//   * writes the refresh token to out-file (default ./.backup-google-token, git-ignored) and prints nothing secret.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const clientId = process.env.BACKUP_GOOGLE_CLIENT_ID;
const clientSecret = process.env.BACKUP_GOOGLE_CLIENT_SECRET;
const out = process.argv[2] ?? '.backup-google-token';
if (!clientId || !clientSecret) {
  console.error('Set BACKUP_GOOGLE_CLIENT_ID and BACKUP_GOOGLE_CLIENT_SECRET first.');
  process.exit(2);
}
const state = randomBytes(16).toString('hex');
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname !== '/callback') return res.writeHead(404).end();
  if (url.searchParams.get('state') !== state || !url.searchParams.get('code')) {
    res.writeHead(400).end('Sign-in did not match. Close this tab and run the helper again.');
    return;
  }
  const { port } = server.address();
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: url.searchParams.get('code'),
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: `http://127.0.0.1:${port}/callback`,
      grant_type: 'authorization_code',
    }).toString(),
  });
  const body = await tokenRes.json().catch(() => ({}));
  if (!body.refresh_token) {
    res.writeHead(500).end('No refresh token received. Remove the app at myaccount.google.com/permissions and try again.');
    console.error(`Google did not return a refresh token (${body.error ?? tokenRes.status}).`);
    server.close();
    process.exitCode = 1;
    return;
  }
  await writeFile(out, `${body.refresh_token}\n`, { mode: 0o600 });
  // With the drive.file scope the worker only sees files this app created, so the app creates the private root folder.
  const folderRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { Authorization: `Bearer ${body.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'ESS-PYS-Backups', mimeType: 'application/vnd.google-apps.folder', appProperties: { essPysBackup: 'v1' } }),
  });
  const folder = await folderRes.json().catch(() => ({}));
  res.writeHead(200, { 'Content-Type': 'text/plain' }).end('Done. You can close this tab.');
  console.log(`Refresh token saved to ${out}. Put its contents into BACKUP_GOOGLE_REFRESH_TOKEN, then delete the file.`);
  if (folder.id) console.log(`Private folder "ESS-PYS-Backups" created. BACKUP_GOOGLE_FOLDER_ID=${folder.id}`);
  else console.error('The backup folder could not be created; run the helper again.');
  server.close();
});
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  auth.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `http://127.0.0.1:${port}/callback`,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/drive.file',
    access_type: 'offline',
    prompt: 'consent',
    state,
  }).toString();
  console.log('Open this address in your browser and sign in with the BACKUP Google account:');
  console.log(auth.toString());
});
