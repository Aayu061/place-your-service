// The staging-only guard shared by the scripts that write to the STAGING database (run-staging-sql-test.cjs,
// staging-concurrency-submit-intake.cjs).
//
// A URL passes only if the connection pg will actually open goes to the staging project:
//   * direct connection:  host exactly db.<staging ref>.supabase.co, user exactly postgres, port 5432 (or none);
//   * Supabase pooler:    host exactly aws-<n>-<region>.pooler.supabase.com (shared by every project, so the project is
//                         named by the user), user exactly postgres.<staging ref>, port 5432 or 6543 (or none).
// Anything else is refused: an unparseable URL, another protocol, ANY query string or fragment (pg copies query parameters
// such as ?host= / ?port= / ?user= onto the connection, so they could point the connection somewhere else), a URL in which
// the live ref appears anywhere, or a host / user / port that pg's own parser reads differently from the URL.
// Refusal reasons are fixed texts: they never contain the URL, the user, the password or the host.
const path = require('path');

const STAGING_REF = 'eqhnaarawjbnjikajfpz';
const LIVE_REF = 'jvccvdxfilzlncbgiplk';

const DIRECT_HOST = `db.${STAGING_REF}.supabase.co`;
const DIRECT_USER = 'postgres';
const POOLER_HOST_RE = /^aws-\d+-[a-z]{2}-[a-z]+-\d+\.pooler\.supabase\.com$/;
const POOLER_USER = `postgres.${STAGING_REF}`;

// The same connection-string parser pg uses (resolved from pg's own location, so it is the copy pg loads).
function pgParse(url) {
  const pgDir = path.dirname(require.resolve('pg/package.json'));
  const { parse } = require(require.resolve('pg-connection-string', { paths: [pgDir] }));
  return parse(url);
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return null; }
}

// Pure. Returns { ok: true, kind: 'direct' | 'pooler', port: '5432' | '6543' } or { ok: false, reason }.
function checkStagingUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return { ok: false, reason: 'missing' };
  const decoded = safeDecode(url);
  if (decoded === null) return { ok: false, reason: 'malformed (bad percent-encoding)' };
  if (url.includes(LIVE_REF) || decoded.includes(LIVE_REF)) return { ok: false, reason: 'names the live project' };

  let u;
  try { u = new URL(url); } catch { return { ok: false, reason: 'malformed (not a URL)' }; }
  if (u.protocol !== 'postgresql:' && u.protocol !== 'postgres:') return { ok: false, reason: 'not a postgres URL' };
  if (u.search !== '' || url.includes('?')) return { ok: false, reason: 'has a query string (not allowed)' };
  if (u.hash !== '' || url.includes('#')) return { ok: false, reason: 'has a fragment (not allowed)' };

  const host = u.hostname;
  const user = safeDecode(u.username);
  const port = u.port === '' ? '5432' : u.port;
  const database = safeDecode(u.pathname.replace(/^\//, ''));
  if (user === null || database === null) return { ok: false, reason: 'malformed (bad percent-encoding)' };

  // pg must read exactly the same host, user, port and database.
  let cfg;
  try { cfg = pgParse(url); } catch { return { ok: false, reason: 'malformed (pg cannot parse it)' }; }
  if (String(cfg.host || '') !== host || String(cfg.user || '') !== user
      || String(cfg.port || '5432') !== port || String(cfg.database || '') !== database) {
    return { ok: false, reason: 'pg reads a different host, user, port or database than the URL shows' };
  }

  if (host === DIRECT_HOST) {
    if (user !== DIRECT_USER) return { ok: false, reason: 'direct staging host with an unexpected user' };
    if (port !== '5432') return { ok: false, reason: 'direct staging host on an unexpected port' };
    return { ok: true, kind: 'direct', port };
  }
  if (POOLER_HOST_RE.test(host)) {
    if (user !== POOLER_USER) return { ok: false, reason: 'pooler user is not the staging project user' };
    if (port !== '5432' && port !== '6543') return { ok: false, reason: 'pooler on an unexpected port' };
    return { ok: true, kind: 'pooler', port };
  }
  return { ok: false, reason: 'unrecognised host (not the staging direct host or a Supabase pooler)' };
}

function isStagingUrl(url) {
  return checkStagingUrl(url).ok;
}

module.exports = { STAGING_REF, LIVE_REF, checkStagingUrl, isStagingUrl };
