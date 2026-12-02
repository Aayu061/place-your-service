// Google Drive v3 over plain fetch (no SDK): OAuth refresh-token exchange, folders, resumable upload,
// download, list, delete. `fetchImpl` is injectable for tests. No token or file content is ever logged.

export class DriveError extends Error {
  /** @param {string} message @param {{ auth?: boolean, retryable?: boolean, status?: number }} [o] */
  constructor(message, o = {}) {
    super(message);
    this.name = 'DriveError';
    this.auth = Boolean(o.auth);
    this.retryable = Boolean(o.retryable);
    this.status = o.status ?? null;
  }
}

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const TOKEN = 'https://oauth2.googleapis.com/token';
const FOLDER = 'application/vnd.google-apps.folder';
export const APP_MARKER = { key: 'essPysBackup', value: 'v1' };

const q = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

export function createDrive({ clientId, clientSecret, refreshToken, fetchImpl = fetch, retries = 3, retryDelayMs = 1500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  let accessToken = null;
  let tokenExpiresAt = 0;

  async function token() {
    if (accessToken && Date.now() < tokenExpiresAt - 60_000) return accessToken;
    let res;
    try {
      res = await fetchImpl(TOKEN, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }).toString(),
      });
    } catch {
      throw new DriveError('Google sign-in could not be reached', { retryable: true });
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) {
      // invalid_grant = refresh token expired/revoked: the owner must run google-auth.mjs again.
      throw new DriveError(`Google sign-in refused (${body.error ?? res.status}); re-run google-auth.mjs if the token expired`, { auth: true, status: res.status });
    }
    accessToken = body.access_token;
    tokenExpiresAt = Date.now() + Number(body.expires_in ?? 3600) * 1000;
    return accessToken;
  }

  async function call(url, init = {}, { raw = false } = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const res = await fetchImpl(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${await token()}` } });
        if (res.status === 401) {
          accessToken = null;
          throw new DriveError('Google Drive refused the token', { auth: true, retryable: attempt < retries, status: 401 });
        }
        if (res.status === 429 || res.status >= 500) throw new DriveError(`Google Drive busy (${res.status})`, { retryable: true, status: res.status });
        if (!res.ok) throw new DriveError(`Google Drive error ${res.status}`, { status: res.status });
        if (raw) return res;
        return res.status === 204 ? null : await res.json();
      } catch (err) {
        lastErr = err instanceof DriveError ? err : new DriveError('Google Drive could not be reached', { retryable: true });
        if (!lastErr.retryable || attempt === retries) throw lastErr;
        await sleep(retryDelayMs * attempt);
      }
    }
    throw lastErr;
  }

  async function list(query, fields = 'id,name,size,createdTime,appProperties,parents,md5Checksum') {
    const out = [];
    let pageToken;
    do {
      const params = new URLSearchParams({ q: query, fields: `nextPageToken,files(${fields})`, pageSize: '1000', spaces: 'drive' });
      if (pageToken) params.set('pageToken', pageToken);
      const page = await call(`${API}/files?${params}`);
      out.push(...(page.files ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  async function findOrCreateFolder(name, parentId) {
    const found = await list(`name = ${q(name)} and ${q(parentId)} in parents and mimeType = '${FOLDER}' and trashed = false`, 'id,name');
    if (found[0]) return found[0].id;
    const created = await call(`${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER, parents: [parentId], appProperties: { [APP_MARKER.key]: APP_MARKER.value } }),
    });
    return created.id;
  }

  /** Resumable upload (works for any size). appProperties carry the marker + checksum used by retention and duplicate checks. */
  async function upload({ name, parentId, data, mimeType = 'application/octet-stream', appProperties = {} }) {
    const start = await call(
      `${UPLOAD}/files?uploadType=resumable&fields=id`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mimeType, 'X-Upload-Content-Length': String(data.length) },
        body: JSON.stringify({ name, parents: [parentId], appProperties: { [APP_MARKER.key]: APP_MARKER.value, ...appProperties } }),
      },
      { raw: true },
    );
    const session = start.headers.get('location');
    if (!session) throw new DriveError('Google Drive did not start the upload');
    const done = await call(session, { method: 'PUT', headers: { 'Content-Type': mimeType, 'Content-Length': String(data.length) }, body: data });
    if (!done?.id) throw new DriveError('Google Drive upload finished without a file id');
    return done.id;
  }

  async function download(fileId) {
    const res = await call(`${API}/files/${encodeURIComponent(fileId)}?alt=media`, {}, { raw: true });
    return Buffer.from(await res.arrayBuffer());
  }

  async function remove(fileId) {
    await call(`${API}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
  }

  return { token, list, findOrCreateFolder, upload, download, remove };
}
